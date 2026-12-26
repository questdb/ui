import { describe, expect, it, vi } from "vitest"
import { AIOperationStatus } from "../../providers/AIStatusProvider"
import type { MCPBridgeClient } from "../mcp/MCPBridgeClient"
import { EXPECTED_MCP_VERSION } from "../mcp/protocolVersion"
import type { ToolCallMessage } from "../mcp/types"
import type {
  AgentInboundMessage,
  AgentInfo,
  AgentOutboundMessage,
  AgentQuestionMessage,
} from "./protocol"
import {
  LocalAgentChannel,
  isCurrentLocalAgentChannel,
  registerLocalAgentChannel,
  unregisterLocalAgentChannel,
  type ToolRequestTurn,
} from "./localAgentChannel"

vi.mock("../../modules/ConsoleEventTracker", () => ({
  trackEvent: () => Promise.resolve(),
}))

const connect = (
  info: AgentInfo = {
    id: "claude",
    label: "Claude Code",
    cwd: "/tmp/workspace",
  },
) => {
  const sent: AgentInboundMessage[] = []
  let connected = true
  let deliver: (msg: AgentOutboundMessage) => void = () => undefined
  const statusListeners = new Set<() => void>()
  const client = {
    on: (event: "agentMessage" | "status", handler: typeof deliver) => {
      if (event === "status") {
        const listener = handler as unknown as () => void
        statusListeners.add(listener)
        return () => statusListeners.delete(listener)
      }
      deliver = handler
      return () => undefined
    },
    canSendAgentMessage: () => connected,
    sendAgentMessage: (msg: AgentInboundMessage) => {
      if (!connected) return false
      sent.push(msg)
      return true
    },
  } as unknown as MCPBridgeClient
  const onNotebookRead = vi.fn()
  const onSessionReset = vi.fn()
  const channel = new LocalAgentChannel(client, {
    info,
    onNotebookRead,
    onSessionReset,
  })
  return {
    channel,
    client,
    onNotebookRead,
    onSessionReset,
    sent,
    deliver: (msg: AgentOutboundMessage) => deliver(msg),
    setConnected: (value: boolean) => {
      connected = value
      for (const listener of Array.from(statusListeners)) listener()
    },
    statusListeners,
  }
}

it("replaces one-off CLI download instructions from an older bridge", () => {
  const { channel, deliver } = connect()
  deliver({
    v: "0.5.0",
    type: "agent_status",
    state: "error",
    error: "Sign in: run `npx @anthropic-ai/claude-code` in your terminal.",
    config: null,
    commands: [],
    acceptsImages: false,
  })
  expect(channel.getSnapshot().error).toBe(
    "Open Claude Code in your terminal and sign in, then try again.",
  )
})

it("identifies the registered channel by instance, not by agent name", () => {
  const { channel } = connect()
  const { channel: other } = connect()
  expect(other.info.id).toBe(channel.info.id)
  registerLocalAgentChannel(channel)
  try {
    expect(isCurrentLocalAgentChannel(channel)).toBe(true)
    expect(isCurrentLocalAgentChannel(other)).toBe(false)
    expect(isCurrentLocalAgentChannel(null)).toBe(false)
  } finally {
    unregisterLocalAgentChannel(channel)
  }
  expect(isCurrentLocalAgentChannel(channel)).toBe(false)
})

it("keeps an agent's session across a renamed launcher, per agent and workspace", () => {
  const launcher = { id: "custom-ab12cd34", label: "Analyst", cwd: "/work" }
  const marker = (info: AgentInfo) => connect(info).channel.sessionId
  // The bridge resumes the same session for a new --agent-name, so the
  // console must not resend the history that session already has.
  expect(marker({ ...launcher, label: "Reviewer" })).toBe(marker(launcher))
  expect(marker({ ...launcher, cwd: "/other" })).not.toBe(marker(launcher))
  expect(marker({ ...launcher, id: "custom-ef56ab78" })).not.toBe(
    marker(launcher),
  )
})

const question = (requestId: string): AgentQuestionMessage => ({
  v: EXPECTED_MCP_VERSION,
  type: "agent_question",
  requestId,
  conversationId: "c1",
  message: "Which database?",
  fields: [],
})

const startTurn = (
  channel: LocalAgentChannel,
  signal?: AbortSignal,
  conversationId = "c1",
) => {
  const onUpdate = vi.fn()
  const onToolStatus = vi.fn()
  const onSessionReplaced = vi.fn()
  const turn = channel.prompt({
    conversationId,
    text: "Show trades",
    notebookRead: null,
    signal,
    onSessionReplaced,
    onUpdate,
    onToolStatus,
  })
  return { turn, onUpdate, onToolStatus, onSessionReplaced }
}

const turnEnd = (turnId: string): AgentOutboundMessage => ({
  v: EXPECTED_MCP_VERSION,
  type: "agent_turn_end",
  conversationId: "c1",
  turnId,
  result: { outcome: "completed", stopReason: "end_turn", usage: null },
})

// The agent has the turn's message now.
const dispatched = (turnId: string): AgentOutboundMessage => ({
  v: EXPECTED_MCP_VERSION,
  type: "agent_update",
  conversationId: "c1",
  turnId,
  update: { kind: "dispatched" },
})

it("records a notebook baseline only when the agent gets the prompt", async () => {
  const { channel, onNotebookRead, sent, deliver, setConnected } = connect()
  const send = (readSeq: number) =>
    channel.prompt({
      conversationId: "c1",
      text: "Summarize the notebook",
      notebookRead: { bufferId: 1, readSeq },
      onUpdate: vi.fn(),
      onToolStatus: vi.fn(),
    })
  const turn = send(2)
  const [prompt] = sent
  if (prompt?.type !== "agent_prompt") throw new Error("Expected a prompt")
  deliver(dispatched(prompt.turnId))
  deliver(turnEnd(prompt.turnId))
  await expect(turn).resolves.toMatchObject({ outcome: "completed" })

  setConnected(false)
  await expect(send(3)).resolves.toMatchObject({ outcome: "failed" })
  expect(sent).toHaveLength(1)
  expect(onNotebookRead.mock.calls).toEqual([
    ["c1", { bufferId: 1, readSeq: 2 }],
  ])
})

const update = (turnId: string): AgentOutboundMessage => ({
  v: EXPECTED_MCP_VERSION,
  type: "agent_update",
  conversationId: "c1",
  turnId,
  update: { kind: "thought_chunk", text: "Reading" },
})

const failedEnd = (turnId: string): AgentOutboundMessage => ({
  v: EXPECTED_MCP_VERSION,
  type: "agent_turn_end",
  conversationId: "c1",
  turnId,
  result: {
    outcome: "failed",
    error: "The agent is still answering the previous message.",
  },
})

it.each([
  ["it has the message", [dispatched], 1, 0],
  ["a failure after that", [dispatched, failedEnd], 1, 0],
  ["a failure without that", [failedEnd], 0, 0],
  ["output and its end after that", [dispatched, update, turnEnd], 1, 1],
])(
  "counts a prompt as delivered only when the agent has it, and shows no step for that: %s",
  async (_, replies, accepted, updates) => {
    // Given a prompt written to the bridge
    const { channel, sent, deliver } = connect()
    const onAccepted = vi.fn()
    const onUpdate = vi.fn()
    const turn = channel.prompt({
      conversationId: "c1",
      text: "Show trades",
      notebookRead: null,
      onAccepted,
      onUpdate,
      onToolStatus: vi.fn(),
    })
    const [prompt] = sent
    if (prompt?.type !== "agent_prompt") throw new Error("Expected a prompt")
    const acceptedOnWrite = onAccepted.mock.calls.length

    // When the bridge replies
    for (const reply of replies) deliver(reply(prompt.turnId))
    if (replies.at(-1) !== dispatched) await turn

    // Then
    expect(acceptedOnWrite).toBe(0)
    expect(onAccepted).toHaveBeenCalledTimes(accepted)
    expect(onUpdate).toHaveBeenCalledTimes(updates)
  },
)

it("counts a stopped prompt as delivered when the agent gets it after the grace", async () => {
  vi.useFakeTimers()
  const { channel, sent, deliver } = connect()
  try {
    // Given a prompt the user stopped before the bridge reported its turn
    const controller = new AbortController()
    const onAccepted = vi.fn()
    const turn = channel.prompt({
      conversationId: "c1",
      text: "Show trades",
      notebookRead: null,
      signal: controller.signal,
      onAccepted,
      onUpdate: vi.fn(),
      onToolStatus: vi.fn(),
    })
    const [prompt] = sent
    if (prompt?.type !== "agent_prompt") throw new Error("Expected a prompt")
    controller.abort()
    await vi.advanceTimersByTimeAsync(5000)
    await expect(turn).resolves.toMatchObject({ stopReason: "cancelled" })
    const acceptedByGrace = onAccepted.mock.calls.length

    // When the bridge says that the agent has the stopped prompt
    deliver(dispatched(prompt.turnId))

    // Then it counts: the local grace alone did not
    expect(acceptedByGrace).toBe(0)
    expect(onAccepted).toHaveBeenCalledOnce()
  } finally {
    channel.dispose()
    vi.useRealTimers()
  }
})

const runningTurnOf = (captured: ToolRequestTurn | undefined) => {
  if (captured?.stopped !== false) throw new Error("Expected a running turn")
  return captured
}

it("binds a progress reporter to the channel's current turn", async () => {
  const { channel, client, sent, deliver } = connect()
  const { client: otherClient } = connect()
  expect(channel.captureToolRequest(client, "c1")).toBeUndefined()
  const first = startTurn(channel)
  const [firstPrompt] = sent
  if (firstPrompt?.type !== "agent_prompt") throw new Error("Expected a prompt")
  expect(channel.captureToolRequest(otherClient, "c1")).toBeUndefined()
  const reportFirst = runningTurnOf(
    channel.captureToolRequest(client, "c1"),
  ).setStatus
  const status = AIOperationStatus.InspectingNotebook
  reportFirst(status)
  expect(first.onToolStatus).toHaveBeenCalledOnce()
  deliver(turnEnd(firstPrompt.turnId))
  await first.turn

  const next = startTurn(channel)
  const secondPrompt = sent.at(-1)
  if (secondPrompt?.type !== "agent_prompt")
    throw new Error("Expected a prompt")
  reportFirst(status)
  expect(next.onToolStatus).not.toHaveBeenCalled()
  expect(first.onToolStatus).toHaveBeenCalledOnce()
  runningTurnOf(channel.captureToolRequest(client, "c1")).setStatus(status)
  expect(next.onToolStatus).toHaveBeenCalledWith(status, undefined)
  deliver(turnEnd(secondPrompt.turnId))
  await next.turn
})

it("cancels a notebook request captured for the stopped turn", async () => {
  const { channel, client, deliver, sent } = connect()
  const controller = new AbortController()
  const { turn, onToolStatus } = startTurn(channel, controller.signal)
  const [prompt] = sent
  if (prompt?.type !== "agent_prompt") throw new Error("Expected a prompt")

  const owned = runningTurnOf(channel.captureToolRequest(client, "c1"))
  expect(owned.signal.aborted).toBe(false)
  const onAbort = vi.fn()
  owned.signal.addEventListener("abort", onAbort)
  controller.abort()
  expect(owned.signal.aborted).toBe(true)
  expect(onAbort).toHaveBeenCalledOnce()
  // Its progress no longer shows: the user stopped the turn.
  owned.setStatus(AIOperationStatus.InspectingNotebook)
  expect(onToolStatus).not.toHaveBeenCalled()
  deliver(turnEnd(prompt.turnId))
  await turn
})

it("refuses notebook requests that reach a stopped turn until the agent ends it", async () => {
  vi.useFakeTimers()
  const { channel, client, deliver, sent } = connect()
  try {
    const controller = new AbortController()
    const { turn } = startTurn(channel, controller.signal)
    const [prompt] = sent
    if (prompt?.type !== "agent_prompt") throw new Error("Expected a prompt")
    controller.abort()

    // In transit when Stop was sent.
    expect(channel.captureToolRequest(client, "c1")).toEqual({ stopped: true })

    // The local grace ended before the agent confirmed the cancel.
    await vi.advanceTimersByTimeAsync(5000)
    await turn
    expect(channel.captureToolRequest(client, "c1")).toEqual({ stopped: true })

    deliver(turnEnd(prompt.turnId))
    expect(channel.captureToolRequest(client, "c1")).toBeUndefined()
  } finally {
    vi.useRealTimers()
  }
})

// A turn whose answer shows the agent's suggest_query.
const startSuggestingTurn = (
  channel: LocalAgentChannel,
  signal?: AbortSignal,
) => {
  const onSuggestedQuery = vi.fn()
  const turn = channel.prompt({
    conversationId: "c1",
    text: "Fix the query",
    notebookRead: null,
    signal,
    onUpdate: vi.fn(),
    onToolStatus: vi.fn(),
    onSuggestedQuery,
  })
  return { turn, onSuggestedQuery }
}

it("shows a suggested query only in the answer of the turn its call belongs to, while that turn runs", async () => {
  // Given a call captured for a running turn whose answer takes suggestions
  const { channel, client, sent, deliver } = connect()
  const controller = new AbortController()
  const first = startSuggestingTurn(channel, controller.signal)
  const [prompt] = sent
  if (prompt?.type !== "agent_prompt") throw new Error("Expected a prompt")
  const suggest = runningTurnOf(
    channel.captureToolRequest(client, "c1"),
  ).onSuggestedQuery

  // When the call suggests a query, again once the user stopped the turn,
  // and again while the next turn runs
  suggest?.("SELECT 1")
  controller.abort()
  suggest?.("SELECT 2")
  deliver(turnEnd(prompt.turnId))
  await first.turn
  const next = startSuggestingTurn(channel)
  suggest?.("SELECT 3")

  // Then only the query suggested while its turn ran shows, in its answer
  expect(first.onSuggestedQuery.mock.calls).toEqual([["SELECT 1"]])
  expect(next.onSuggestedQuery).not.toHaveBeenCalled()
})

it("offers no suggestion to a call whose turn takes none", () => {
  // Given a running turn whose prompt takes no suggestions
  const { channel, client } = connect()
  startTurn(channel)

  // Then a call captured for it has nowhere to show one
  expect(
    runningTurnOf(channel.captureToolRequest(client, "c1")).onSuggestedQuery,
  ).toBeUndefined()
})

it("shows the suggestion of a message that waited for a stopped turn in that message's answer", async () => {
  // Given a message sent right after Stop, while the agent ends that turn
  const { channel, client, sent, deliver } = connect()
  const controller = new AbortController()
  startTurn(channel, controller.signal)
  const [stopped] = sent
  if (stopped?.type !== "agent_prompt") throw new Error("Expected a prompt")
  controller.abort()
  const waiting = startSuggestingTurn(channel)

  // When the agent ends the stopped turn, and a call of the message's turn
  // suggests a query
  deliver(turnEnd(stopped.turnId))
  await vi.waitFor(() =>
    expect(sent.filter(({ type }) => type === "agent_prompt")).toHaveLength(2),
  )
  runningTurnOf(channel.captureToolRequest(client, "c1")).onSuggestedQuery?.(
    "SELECT 1",
  )

  // Then the message's answer shows it
  expect(waiting.onSuggestedQuery.mock.calls).toEqual([["SELECT 1"]])
})

it.each([1000, 6000])(
  "replays Stop on reconnect at %i ms and clears it on matching end",
  async (reconnectAt) => {
    vi.useFakeTimers()
    const { channel, sent, deliver, setConnected } = connect()
    try {
      const controller = new AbortController()
      const { turn } = startTurn(channel, controller.signal)
      const settled = vi.fn()
      void turn.then(settled)
      const [prompt] = sent
      if (prompt?.type !== "agent_prompt") throw new Error("Expected a prompt")
      controller.abort()
      setConnected(false)
      await vi.advanceTimersByTimeAsync(reconnectAt)
      expect(settled).toHaveBeenCalledTimes(reconnectAt < 5000 ? 0 : 1)
      deliver(turnEnd("older-turn"))
      setConnected(true)
      channel.resume()
      expect(sent.map((message) => message.type)).toEqual([
        "agent_prompt",
        "agent_cancel",
        "agent_cancel",
      ])
      await vi.advanceTimersByTimeAsync(Math.max(0, 5000 - reconnectAt))
      await expect(turn).resolves.toMatchObject({ stopReason: "cancelled" })
      deliver(turnEnd(prompt.turnId))
      channel.resume()
      expect(sent).toHaveLength(3)
    } finally {
      channel.dispose()
      vi.useRealTimers()
    }
  },
)

it.each([false, true])(
  "retires Stop when the next prompt is sent (reconnect first: %s)",
  async (reconnectFirst) => {
    vi.useFakeTimers()
    const { channel, sent, deliver, setConnected } = connect()
    try {
      const controller = new AbortController()
      const stopped = startTurn(channel, controller.signal)
      const [first] = sent
      if (first?.type !== "agent_prompt") throw new Error("Expected a prompt")
      const pending = question("stopped-question")
      deliver(pending)
      expect(channel.getSnapshot().questions).toEqual([pending])
      controller.abort()
      await vi.advanceTimersByTimeAsync(5000)
      await expect(stopped.turn).resolves.toMatchObject({
        stopReason: "cancelled",
      })
      expect(channel.getSnapshot().questions).toEqual([])
      if (reconnectFirst) {
        setConnected(false)
        await expect(startTurn(channel).turn).resolves.toMatchObject({
          outcome: "failed",
        })
        setConnected(true)
        channel.resume()
      }

      const next = startTurn(channel)
      const second = sent.at(-1)
      if (second?.type !== "agent_prompt")
        throw new Error("Expected a follow-up prompt")
      channel.resume()
      expect(sent.map((message) => message.type)).toEqual([
        "agent_prompt",
        "agent_cancel",
        ...(reconnectFirst ? ["agent_cancel"] : []),
        "agent_prompt",
      ])

      // Until the bridge reports the next turn running, a question is the
      // stopped turn's: the bridge rejects the next prompt while that runs.
      deliver({
        v: first.v,
        type: "agent_update",
        conversationId: "c1",
        turnId: second.turnId,
        update: { kind: "thought_chunk", text: "Reading" },
      })
      const nextQuestion = question("next-question")
      deliver(nextQuestion)
      deliver(turnEnd(first.turnId))
      deliver({
        v: first.v,
        type: "agent_question_closed",
        requestId: pending.requestId,
      })
      expect(channel.getSnapshot().questions).toEqual([nextQuestion])
      expect(
        channel.answerQuestion("next-question", { database: "questdb" }),
      ).toBe(true)
      expect(next.onUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "question_record" }),
      )
      deliver(turnEnd(second.turnId))
      await expect(next.turn).resolves.toMatchObject({ stopReason: "end_turn" })
    } finally {
      channel.dispose()
      vi.useRealTimers()
    }
  },
)

// The bridge sends these with the conversation ID and no turn ID. A new such
// message in the protocol must be added to `refusesUntagged`.
type UntaggedMessageType<M> = M extends { type: infer T }
  ? "conversationId" extends keyof M
    ? "turnId" extends keyof M
      ? never
      : T
    : never
  : never

let lateQuestions = 0
// Whether the channel keeps the message from the conversation's next turn:
// a tool call is refused, a question is not shown.
const refusesUntagged: Record<
  UntaggedMessageType<AgentOutboundMessage | ToolCallMessage>,
  (bridge: ReturnType<typeof connect>) => boolean
> = {
  tool_call: ({ channel, client }) =>
    channel.captureToolRequest(client, "c1")?.stopped === true,
  agent_question: ({ channel, deliver }) => {
    const asked = question(`late-${++lateQuestions}`)
    deliver(asked)
    return !channel.getSnapshot().questions.includes(asked)
  },
}

const thought = (turnId: string): AgentOutboundMessage => ({
  v: EXPECTED_MCP_VERSION,
  type: "agent_update",
  conversationId: "c1",
  turnId,
  update: { kind: "thought_chunk", text: "Reading" },
})

// Stops a turn, lets the local grace end it, and writes the next prompt
// before the agent has ended the stopped turn.
const sendAfterUnconfirmedStop = async (
  bridge: ReturnType<typeof connect>,
  whileStopping?: (stoppedTurnId: string) => void,
) => {
  const controller = new AbortController()
  const stopped = startTurn(bridge.channel, controller.signal)
  const stoppedPrompt = bridge.sent.at(-1)
  controller.abort()
  if (stoppedPrompt?.type === "agent_prompt") {
    whileStopping?.(stoppedPrompt.turnId)
  }
  await vi.advanceTimersByTimeAsync(5000)
  await expect(stopped.turn).resolves.toMatchObject({ stopReason: "cancelled" })
  const next = startTurn(bridge.channel)
  const nextPrompt = bridge.sent.at(-1)
  if (
    stoppedPrompt?.type !== "agent_prompt" ||
    nextPrompt?.type !== "agent_prompt" ||
    nextPrompt === stoppedPrompt
  ) {
    throw new Error("Expected two prompts")
  }
  return {
    stoppedTurnId: stoppedPrompt.turnId,
    nextTurnId: nextPrompt.turnId,
    next,
  }
}

describe.each(
  Object.keys(refusesUntagged) as Array<keyof typeof refusesUntagged>,
)("a stopped turn's %s, which names no turn", (type) => {
  it("is refused after the next prompt until the agent ends the stopped turn", async () => {
    vi.useFakeTimers()
    const bridge = connect()
    try {
      // Given the next prompt went out before the agent ended the stopped turn
      const { stoppedTurnId } = await sendAfterUnconfirmedStop(bridge)

      // When the agent still sends the message, then ends the stopped turn
      const refusedBeforeEnd = refusesUntagged[type](bridge)
      bridge.deliver(turnEnd(stoppedTurnId))

      // Then only the message sent after the end reaches the next turn
      expect(refusedBeforeEnd).toBe(true)
      expect(refusesUntagged[type](bridge)).toBe(false)
    } finally {
      bridge.channel.dispose()
      vi.useRealTimers()
    }
  })

  it("is refused after the bridge rejects the next prompt", async () => {
    vi.useFakeTimers()
    const bridge = connect()
    try {
      // Given the next prompt went out before the agent ended the stopped turn
      const { nextTurnId, next } = await sendAfterUnconfirmedStop(bridge)

      // When the bridge rejects it, and the stopped turn sends the message
      bridge.deliver({
        v: EXPECTED_MCP_VERSION,
        type: "agent_turn_end",
        conversationId: "c1",
        turnId: nextTurnId,
        result: {
          outcome: "failed",
          error: "The agent is still answering the previous message.",
        },
      })
      await expect(next.turn).resolves.toMatchObject({ outcome: "failed" })

      // Then the channel refuses it
      expect(refusesUntagged[type](bridge)).toBe(true)
    } finally {
      bridge.channel.dispose()
      vi.useRealTimers()
    }
  })

  it("reaches the next turn once the bridge sends that turn's first update", async () => {
    vi.useFakeTimers()
    const bridge = connect()
    try {
      // Given the next prompt went out before the agent ended the stopped turn
      const { nextTurnId, next } = await sendAfterUnconfirmedStop(bridge)

      // When the bridge reports the next turn running
      bridge.deliver(thought(nextTurnId))

      // Then the stopped turn has ended, and the message is the next turn's
      expect(next.onUpdate).toHaveBeenCalledWith({
        kind: "thought_chunk",
        text: "Reading",
      })
      expect(refusesUntagged[type](bridge)).toBe(false)
    } finally {
      bridge.channel.dispose()
      vi.useRealTimers()
    }
  })

  it("stays refused after a late update of the stopped turn itself", async () => {
    vi.useFakeTimers()
    const bridge = connect()
    try {
      // Given the stopped turn streamed once more before the grace ended
      await sendAfterUnconfirmedStop(bridge, (stoppedTurnId) =>
        bridge.deliver(thought(stoppedTurnId)),
      )

      // When it sends the message after the next prompt
      const refused = refusesUntagged[type](bridge)

      // Then the channel refuses it: the stopped turn has not ended
      expect(refused).toBe(true)
    } finally {
      bridge.channel.dispose()
      vi.useRealTimers()
    }
  })
})

it.each([
  [
    "the agent still runs a stopped turn",
    true,
    "Claude Code is still stopping the previous answer. Send your message again in a moment.",
  ],
  [
    "no stopped turn runs",
    false,
    "The agent is still answering the previous message.",
  ],
])(
  "explains a prompt the bridge refuses when %s",
  async (_, stopFirst, error) => {
    vi.useFakeTimers()
    const bridge = connect()
    try {
      // Given a prompt written to the bridge
      const next = stopFirst
        ? (await sendAfterUnconfirmedStop(bridge)).next
        : startTurn(bridge.channel)
      const prompt = bridge.sent.at(-1)
      if (prompt?.type !== "agent_prompt") throw new Error("Expected a prompt")

      // When the bridge refuses it
      bridge.deliver(failedEnd(prompt.turnId))

      // Then
      await expect(next.turn).resolves.toEqual({ outcome: "failed", error })
    } finally {
      bridge.channel.dispose()
      vi.useRealTimers()
    }
  },
)

it("hands a stopped turn the agent has not ended to the channel that replaces it", async () => {
  vi.useFakeTimers()
  const bridge = connect()
  const replacement = connect()
  try {
    // Given the bridge rejected the next prompt: the stopped turn still runs
    const { stoppedTurnId, nextTurnId, next } =
      await sendAfterUnconfirmedStop(bridge)
    bridge.deliver({
      v: EXPECTED_MCP_VERSION,
      type: "agent_turn_end",
      conversationId: "c1",
      turnId: nextTurnId,
      result: { outcome: "failed", error: "Still answering" },
    })
    await next.turn

    // When a new channel replaces it, and the bridge reconnects
    const left = bridge.channel.unfinishedTurns()
    bridge.channel.dispose()
    replacement.channel.stopTurnsLeftBy(left)
    replacement.channel.resume()

    // Then the new channel cancels the stopped turn, also on reconnect, and
    // refuses its tool calls until the agent ends it
    expect(left).toEqual(new Map([["c1", stoppedTurnId]]))
    const cancel = {
      v: EXPECTED_MCP_VERSION,
      type: "agent_cancel",
      conversationId: "c1",
      turnId: stoppedTurnId,
    }
    expect(replacement.sent).toEqual([cancel, cancel])
    const { channel, client } = replacement
    expect(channel.captureToolRequest(client, "c1")).toEqual({ stopped: true })
    replacement.deliver(turnEnd(stoppedTurnId))
    expect(channel.captureToolRequest(client, "c1")).toBeUndefined()
  } finally {
    bridge.channel.dispose()
    replacement.channel.dispose()
    vi.useRealTimers()
  }
})

it("sends turnId on agent_cancel and clears a stale stopped turn when a later turn completes without output", async () => {
  vi.useFakeTimers()
  const bridge = connect()
  try {
    // Given a stopped turn whose cancel was never acknowledged before a follow-up prompt
    const { stoppedTurnId, nextTurnId, next } =
      await sendAfterUnconfirmedStop(bridge)
    expect(bridge.sent).toContainEqual({
      v: EXPECTED_MCP_VERSION,
      type: "agent_cancel",
      conversationId: "c1",
      turnId: stoppedTurnId,
    })

    // When the agent gets the follow-up and completes it without output
    bridge.deliver(dispatched(nextTurnId))
    bridge.deliver(turnEnd(nextTurnId))
    await expect(next.turn).resolves.toMatchObject({
      outcome: "completed",
      stopReason: "end_turn",
    })

    // Then the stale stopped turn is cleared and the next turn is not wedged
    startTurn(bridge.channel)
    expect(
      bridge.channel.captureToolRequest(bridge.client, "c1")?.stopped,
    ).toBe(false)
    const asked = question("after-clean-end")
    bridge.deliver(asked)
    expect(bridge.channel.getSnapshot().questions).toEqual([asked])
  } finally {
    bridge.channel.dispose()
    vi.useRealTimers()
  }
})

it("preserves an earlier stopped turn when a steered follow-up is stopped before its refusal arrives", async () => {
  vi.useFakeTimers()
  const bridge = connect()
  try {
    // Given T1 was stopped and outlived the 5s grace with an uncalled accept callback
    const stopT1 = new AbortController()
    const onT1Accepted = vi.fn()
    const t1 = bridge.channel.prompt({
      conversationId: "c1",
      text: "First turn",
      notebookRead: { bufferId: 7, readSeq: 3 },
      signal: stopT1.signal,
      onAccepted: onT1Accepted,
      onUpdate: vi.fn(),
      onToolStatus: vi.fn(),
    })
    const [p1] = bridge.sent
    if (p1?.type !== "agent_prompt") throw new Error("Expected prompt 1")
    stopT1.abort()
    await vi.advanceTimersByTimeAsync(5000)
    await expect(t1).resolves.toMatchObject({ stopReason: "cancelled" })

    // When T2 is sent and stopped before the bridge refuses T2, then T3 is refused while T1 still runs
    const stopT2 = new AbortController()
    const t2 = startTurn(bridge.channel, stopT2.signal)
    const p2 = bridge.sent.at(-1)
    if (p2?.type !== "agent_prompt") throw new Error("Expected prompt 2")
    stopT2.abort()
    bridge.deliver(failedEnd(p2.turnId))
    await t2.turn

    expect(bridge.channel.captureToolRequest(bridge.client, "c1")).toEqual({
      stopped: true,
    })

    const t3 = startTurn(bridge.channel)
    const p3 = bridge.sent.at(-1)
    if (p3?.type !== "agent_prompt") throw new Error("Expected prompt 3")
    bridge.deliver(failedEnd(p3.turnId))

    // Then T3 is still classified as refused-while-stopping, and T1's late dispatch still invokes its accept callback
    await expect(t3.turn).resolves.toEqual({
      outcome: "failed",
      error:
        "Claude Code is still stopping the previous answer. Send your message again in a moment.",
    })
    expect(onT1Accepted).not.toHaveBeenCalled()
    expect(bridge.onNotebookRead).not.toHaveBeenCalled()

    bridge.deliver(dispatched(p1.turnId))
    bridge.deliver(turnEnd(p1.turnId))
    expect(onT1Accepted).toHaveBeenCalledOnce()
    expect(bridge.onNotebookRead).toHaveBeenCalledWith("c1", {
      bufferId: 7,
      readSeq: 3,
    })
    expect(
      bridge.channel.captureToolRequest(bridge.client, "c1"),
    ).toBeUndefined()
  } finally {
    bridge.channel.dispose()
    vi.useRealTimers()
  }
})

it("does not replay a Stop after the channel is disposed", async () => {
  vi.useFakeTimers()
  const { channel, sent } = connect()
  try {
    const controller = new AbortController()
    const { turn } = startTurn(channel, controller.signal)
    controller.abort()
    await vi.advanceTimersByTimeAsync(5000)
    await expect(turn).resolves.toMatchObject({ stopReason: "cancelled" })

    channel.dispose()
    channel.resume()
    expect(sent.map((message) => message.type)).toEqual([
      "agent_prompt",
      "agent_cancel",
    ])
  } finally {
    vi.useRealTimers()
  }
})

it("does not send a deferred follow-up through a disposed channel", async () => {
  const { channel, sent } = connect()
  const controller = new AbortController()
  const stopped = startTurn(channel, controller.signal)
  controller.abort()
  const next = startTurn(channel)

  channel.dispose()

  await expect(stopped.turn).resolves.toMatchObject({ outcome: "failed" })
  expect(sent.map((message) => message.type)).toEqual([
    "agent_prompt",
    "agent_cancel",
  ])
  await expect(next.turn).resolves.toMatchObject({ outcome: "failed" })
})

it("settles a follow-up immediately when cancelled while the previous turn is still stopping", async () => {
  vi.useFakeTimers()
  const bridge = connect()
  try {
    // Given a stopped turn still unwinding within its 5 s cancel grace
    const stopFirst = new AbortController()
    const first = startTurn(bridge.channel, stopFirst.signal)
    const [firstPrompt] = bridge.sent
    if (firstPrompt?.type !== "agent_prompt")
      throw new Error("Expected a prompt")
    stopFirst.abort()

    const stopFollowUp = new AbortController()
    const onSent = vi.fn()
    const followUp = bridge.channel.prompt({
      conversationId: "c1",
      text: "Follow-up",
      notebookRead: null,
      signal: stopFollowUp.signal,
      onSent,
      onUpdate: vi.fn(),
      onToolStatus: vi.fn(),
    })
    let settled = false
    void followUp.then(() => {
      settled = true
    })
    await vi.advanceTimersByTimeAsync(200)
    expect(settled).toBe(false)

    // When the user cancels the follow-up before the stopped turn ends
    stopFollowUp.abort()
    await vi.advanceTimersByTimeAsync(0)

    // Then the follow-up settles immediately without sending a prompt or waiting on grace
    expect(settled).toBe(true)
    await expect(followUp).resolves.toEqual({
      outcome: "completed",
      stopReason: "cancelled",
      usage: null,
    })
    expect(onSent).not.toHaveBeenCalled()
    expect(bridge.statusListeners.size).toBe(0)

    // And a later follow-up still cleans up its stopping abort listener and sends once T1 ends
    const stopThird = new AbortController()
    const removeSpy = vi.spyOn(stopThird.signal, "removeEventListener")
    const onThirdSent = vi.fn()
    const third = bridge.channel.prompt({
      conversationId: "c1",
      text: "Third",
      notebookRead: null,
      signal: stopThird.signal,
      onSent: onThirdSent,
      onUpdate: vi.fn(),
      onToolStatus: vi.fn(),
    })
    bridge.deliver(turnEnd(firstPrompt.turnId))
    await expect(first.turn).resolves.toMatchObject({ stopReason: "end_turn" })
    await vi.advanceTimersByTimeAsync(0)
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function))
    expect(onThirdSent).toHaveBeenCalledOnce()
    expect(
      bridge.sent.filter((message) => message.type === "agent_prompt"),
    ).toHaveLength(2)
    const thirdPrompt = bridge.sent.at(-1)
    if (thirdPrompt?.type !== "agent_prompt")
      throw new Error("Expected third prompt")
    bridge.deliver(turnEnd(thirdPrompt.turnId))
    await expect(third).resolves.toMatchObject({ stopReason: "end_turn" })
  } finally {
    bridge.channel.dispose()
    vi.useRealTimers()
  }
})

describe("a follow-up waiting on a stopped turn while the bridge reconnects", () => {
  // Stops a turn, sends a follow-up, and drops the transport before the
  // local grace ends.
  const waitThroughReconnect = async () => {
    const bridge = connect()
    const controller = new AbortController()
    const stopped = startTurn(bridge.channel, controller.signal)
    controller.abort()
    const followUpController = new AbortController()
    const followUp = startTurn(bridge.channel, followUpController.signal)
    const settled = vi.fn()
    void followUp.turn.then(settled)
    bridge.setConnected(false)
    await vi.advanceTimersByTimeAsync(5000)
    await expect(stopped.turn).resolves.toMatchObject({
      stopReason: "cancelled",
    })
    return { bridge, followUp, settled, stopFollowUp: followUpController }
  }

  it("is sent once the transport is back", async () => {
    vi.useFakeTimers()
    const { bridge, followUp, settled } = await waitThroughReconnect()
    try {
      // When the grace has ended while the bridge reconnects, then it is back
      const sentWhileReconnecting = bridge.sent.map(({ type }) => type)
      const settledWhileReconnecting = settled.mock.calls.length
      bridge.setConnected(true)
      await vi.advanceTimersByTimeAsync(0)

      // Then the follow-up waited for the transport, and goes out on it
      expect(sentWhileReconnecting).toEqual(["agent_prompt", "agent_cancel"])
      expect(settledWhileReconnecting).toBe(0)
      expect(bridge.sent.map(({ type }) => type)).toEqual([
        "agent_prompt",
        "agent_cancel",
        "agent_prompt",
      ])
      const prompt = bridge.sent.at(-1)
      if (prompt?.type !== "agent_prompt") throw new Error("Expected a prompt")
      bridge.deliver(turnEnd(prompt.turnId))
      await expect(followUp.turn).resolves.toMatchObject({
        stopReason: "end_turn",
      })
      expect(bridge.statusListeners.size).toBe(0)
    } finally {
      bridge.channel.dispose()
      vi.useRealTimers()
    }
  })

  it.each(["the user stops it", "the channel is released"])(
    "ends without being sent when %s",
    async (ending) => {
      vi.useFakeTimers()
      const { bridge, followUp, stopFollowUp } = await waitThroughReconnect()
      try {
        // When
        if (ending === "the user stops it") stopFollowUp.abort()
        else bridge.channel.dispose()

        // Then
        await expect(followUp.turn).resolves.toEqual(
          ending === "the user stops it"
            ? { outcome: "completed", stopReason: "cancelled", usage: null }
            : {
                outcome: "failed",
                error: "The connection to Claude Code was lost.",
                connectionLost: true,
              },
        )
        expect(bridge.sent.map(({ type }) => type)).toEqual([
          "agent_prompt",
          "agent_cancel",
        ])
        expect(bridge.statusListeners.size).toBe(0)
      } finally {
        bridge.channel.dispose()
        vi.useRealTimers()
      }
    },
  )
})

describe("LocalAgentChannel questions", () => {
  it("keeps the agent's questions until they are answered or the agent stops waiting", () => {
    // Given
    const { channel, sent, deliver } = connect()
    startTurn(channel)
    deliver(question("q1"))
    deliver(question("q2"))

    // When
    channel.answerQuestion("q1", { database: "questdb" })
    deliver({
      v: EXPECTED_MCP_VERSION,
      type: "agent_question_closed",
      requestId: "q2",
    })

    // Then
    expect(sent).toHaveLength(2)
    expect(sent[1]).toMatchObject({
      type: "agent_question_answer",
      requestId: "q1",
      answers: { database: "questdb" },
    })
    expect(channel.getSnapshot().questions).toEqual([])
  })

  it("keeps an undelivered answer pending so the user can retry after reconnecting", () => {
    // Given
    const { channel, deliver, sent, setConnected } = connect()
    startTurn(channel)
    const pending = question("q1")
    deliver(pending)
    setConnected(false)

    // When
    const firstAttempt = channel.answerQuestion("q1", { database: "questdb" })

    // Then
    expect(channel.getSnapshot().questions).toEqual([pending])
    expect(firstAttempt).toBe(false)
    expect(sent).toHaveLength(1)

    setConnected(true)
    expect(channel.answerQuestion("q1", { database: "questdb" })).toBe(true)
    expect(sent).toHaveLength(2)
    expect(channel.getSnapshot().questions).toHaveLength(0)
  })

  it("clears only the ending turn's questions and ignores questions without a live turn", async () => {
    const { channel, deliver, sent } = connect()
    const { turn } = startTurn(channel)
    startTurn(channel, undefined, "c2")
    const [prompt] = sent
    if (prompt?.type !== "agent_prompt") throw new Error("Expected a prompt")
    const first = question("q1")
    const other = { ...question("q2"), conversationId: "c2" }
    deliver(first)
    deliver(other)
    expect(channel.getSnapshot().questions).toEqual([first, other])

    deliver(turnEnd(prompt.turnId))
    await expect(turn).resolves.toMatchObject({ stopReason: "end_turn" })
    expect(channel.getSnapshot().questions).toEqual([other])
    deliver(question("late-question"))
    expect(channel.getSnapshot().questions).toEqual([other])
    expect(channel.answerQuestion("late-question", null)).toBe(false)
    channel.dispose()
    expect(channel.getSnapshot().questions).toEqual([])
  })

  it("adds the question and the answer to the reply of the turn that asked", () => {
    // Given a running turn that asked a question
    const { channel, deliver } = connect()
    const onUpdate = vi.fn()
    void channel.prompt({
      conversationId: "c1",
      text: "Set up the database",
      notebookRead: null,
      onUpdate,
      onToolStatus: vi.fn(),
    })
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000)
    deliver({
      ...question("q1"),
      fields: [
        {
          id: "database",
          kind: "choice",
          title: null,
          prompt: null,
          options: [{ value: "questdb", label: "QuestDB", description: null }],
          multiple: false,
          required: true,
          otherFieldId: null,
        },
      ],
    })

    // When
    now.mockReturnValue(61_000)
    channel.answerQuestion("q1", { database: "questdb" })
    now.mockRestore()

    // Then
    expect(onUpdate).toHaveBeenCalledWith({
      kind: "question_record",
      record: {
        questions: [{ question: "Which database?", answer: "QuestDB" }],
        skipped: false,
        askedAt: 1_000,
      },
    })
  })
})

describe("LocalAgentChannel session reset notifications", () => {
  const agentStatus = (
    state: "starting" | "ready" | "error",
    error: string | null = null,
  ): AgentOutboundMessage => ({
    v: EXPECTED_MCP_VERSION,
    type: "agent_status",
    state,
    error,
    config: null,
    commands: [],
    acceptsImages: false,
  })

  const needsHistoryEnd = (
    conversationId: string,
    turnId: string,
  ): AgentOutboundMessage => ({
    v: EXPECTED_MCP_VERSION,
    type: "agent_turn_end",
    conversationId,
    turnId,
    result: {
      outcome: "failed",
      error:
        "The agent started a new session. Retry with the earlier conversation.",
      needsHistory: true,
    },
  })

  it("resets the conversation on needsHistory for active or stopped turns, not ordinary failures", async () => {
    vi.useFakeTimers()
    const { channel, sent, deliver, onSessionReset } = connect()
    try {
      // Given an active turn in c1, a stopped turn past grace in c2, and an active turn in c3
      const activeC1 = startTurn(channel, undefined, "c1")
      const p1 = sent.at(-1)
      const stopC2 = new AbortController()
      const stoppedC2 = startTurn(channel, stopC2.signal, "c2")
      const p2 = sent.at(-1)
      stopC2.abort()
      await vi.advanceTimersByTimeAsync(5000)
      await expect(stoppedC2.turn).resolves.toMatchObject({
        stopReason: "cancelled",
      })
      const activeC3 = startTurn(channel, undefined, "c3")
      const p3 = sent.at(-1)
      if (
        p1?.type !== "agent_prompt" ||
        p2?.type !== "agent_prompt" ||
        p3?.type !== "agent_prompt"
      ) {
        throw new Error("Expected three prompts")
      }

      // When c1 and c2 end with needsHistory, c3 ends with an ordinary failure, and an unknown turn reports needsHistory
      deliver(needsHistoryEnd("c1", p1.turnId))
      deliver(needsHistoryEnd("c2", p2.turnId))
      deliver({
        v: EXPECTED_MCP_VERSION,
        type: "agent_turn_end",
        conversationId: "c3",
        turnId: p3.turnId,
        result: { outcome: "failed", error: "Temporary error" },
      })
      deliver(needsHistoryEnd("c3", "unknown-turn"))
      await activeC1.turn
      await activeC3.turn

      // Then only c1 and c2 trigger a per-conversation reset
      expect(onSessionReset.mock.calls).toEqual([["c1"], ["c2"]])
      expect(
        [activeC1, stoppedC2, activeC3].map(
          ({ onSessionReplaced }) => onSessionReplaced.mock.calls.length,
        ),
      ).toEqual([1, 1, 0])
    } finally {
      channel.dispose()
      vi.useRealTimers()
    }
  })

  it("resets all sessions on connected restart() and when agent_status leaves ready or enters error, not on ready-to-ready updates", () => {
    // Given a channel starting up and reaching ready
    const { channel, sent, deliver, setConnected, onSessionReset } = connect()

    // When startup completes and ready-to-ready updates arrive (as on a resumed reconnect)
    deliver(agentStatus("starting"))
    deliver(agentStatus("ready"))
    deliver(agentStatus("ready"))
    expect(onSessionReset).not.toHaveBeenCalled()

    // When the live agent restarts (ready -> starting) or crashes (ready -> error)
    deliver(agentStatus("starting"))
    deliver(agentStatus("ready"))
    deliver(agentStatus("error", "Agent exited"))
    deliver(agentStatus("error", "Agent exited"))
    deliver(agentStatus("starting"))
    deliver(agentStatus("ready"))
    expect(onSessionReset.mock.calls).toEqual([[], []])

    // When restart() is invoked while connected, while offline, and after dispose
    channel.restart()
    setConnected(false)
    channel.restart()
    setConnected(true)
    channel.dispose()
    channel.restart()

    // Then only the live connected restart() sends agent_restart and triggers a global reset
    expect(sent.filter((frame) => frame.type === "agent_restart")).toHaveLength(
      1,
    )
    expect(onSessionReset.mock.calls).toEqual([[], [], []])
  })
})
