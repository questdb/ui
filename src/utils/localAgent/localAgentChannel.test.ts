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
import { LocalAgentChannel, type ToolRequestTurn } from "./localAgentChannel"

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
  }
}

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
    const { channel, sent, deliver, onNotebookRead } = connect()
    const onAccepted = vi.fn()
    const onUpdate = vi.fn()
    const notebookRead = { bufferId: 1, readSeq: 2 }
    const turn = channel.prompt({
      conversationId: "c1",
      text: "Show trades",
      notebookRead,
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
    expect(onNotebookRead.mock.calls).toEqual(
      accepted ? [["c1", notebookRead]] : [],
    )
    expect(onUpdate).toHaveBeenCalledTimes(updates)
  },
)

it.each([
  ["had it before Stop", "before", 1],
  ["got it as the user pressed Stop", "after", 1],
  ["did not get it", "never", 0],
] as const)(
  "sends the next prompt once it is known that the agent %s, and leaves the wait for its end to the bridge",
  async (_, gotIt, accepted) => {
    // Given a prompt the user stops
    const { channel, sent, deliver } = connect()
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
    const types = () => sent.map(({ type }) => type)
    if (gotIt === "before") deliver(dispatched(prompt.turnId))
    controller.abort()

    // When the user sends the next one, and the bridge says what became of the
    // stopped one
    const next = startTurn(channel)
    if (gotIt !== "before") {
      await new Promise((resolve) => setTimeout(resolve))
      expect(types()).toEqual(["agent_prompt", "agent_cancel"])
      deliver(
        gotIt === "after"
          ? dispatched(prompt.turnId)
          : {
              v: EXPECTED_MCP_VERSION,
              type: "agent_turn_end",
              conversationId: "c1",
              turnId: prompt.turnId,
              result: {
                outcome: "completed",
                stopReason: "cancelled",
                usage: null,
                dispatched: false,
              },
            },
      )
    }
    await expect(turn).resolves.toMatchObject({ stopReason: "cancelled" })

    // Then the next prompt goes out, after the Stop
    await vi.waitFor(() =>
      expect(types()).toEqual(["agent_prompt", "agent_cancel", "agent_prompt"]),
    )
    expect(onAccepted).toHaveBeenCalledTimes(accepted)

    // And it is answered once the bridge has let it go on
    const second = sent.at(-1)
    if (second?.type !== "agent_prompt") throw new Error("Expected a prompt")
    if (gotIt !== "never") deliver(turnEnd(prompt.turnId))
    deliver(dispatched(second.turnId))
    deliver(turnEnd(second.turnId))
    await expect(next.turn).resolves.toMatchObject({ stopReason: "end_turn" })
  },
)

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

it.each([
  ["the agent had it", true, "before"],
  ["the agent did not have it", false, "before"],
  ["the agent had it and the socket was closed", true, "after"],
] as const)(
  "replays Stop on reconnect until the agent ends the message: %s",
  async (_, isDispatched, stop) => {
    // Given a message the user stops around a reconnect
    const { channel, sent, deliver, setConnected } = connect()
    const controller = new AbortController()
    const { turn } = startTurn(channel, controller.signal)
    const settled = vi.fn()
    void turn.then(settled)
    const [prompt] = sent
    if (prompt?.type !== "agent_prompt") throw new Error("Expected a prompt")
    if (isDispatched) deliver(dispatched(prompt.turnId))
    if (stop === "before") controller.abort()
    setConnected(false)
    if (stop === "after") controller.abort()
    deliver(turnEnd("older-turn"))
    await new Promise((resolve) => setTimeout(resolve))
    // The next message must not overtake a Stop that was not written
    expect(settled).toHaveBeenCalledTimes(
      isDispatched && stop === "before" ? 1 : 0,
    )

    // When the bridge is back
    setConnected(true)
    channel.resume()

    // Then it gets the Stop (again), and no more once the turn has ended
    const cancels = stop === "before" ? 2 : 1
    const types = [
      "agent_prompt",
      ...Array.from({ length: cancels }, () => "agent_cancel"),
    ]
    expect(sent.map(({ type }) => type)).toEqual(types)
    deliver(turnEnd(prompt.turnId))
    await turn
    channel.resume()
    expect(sent.map(({ type }) => type)).toEqual(types)
  },
)

it("tells the bridge the last frame it handled, and which turns have no end yet", async () => {
  // Given a turn that ended, one that runs, and a stopped one with the next
  // message behind it
  const bridge = connect()
  const { channel, sent, deliver } = bridge
  expect(channel.resumeState()).toEqual({ lastSeq: 0, turns: [] })
  const ended = startTurn(channel, undefined, "c0")
  const running = startTurn(channel, undefined, "c2")
  const [first, second] = sent
  if (first?.type !== "agent_prompt" || second?.type !== "agent_prompt")
    throw new Error("Expected two prompts")
  const { stoppedTurnId, nextTurnId } = await sendWhileStopping(bridge)

  // When frames arrive with a number, without one, and for no known turn
  const numbered = (
    seq: number,
    msg: AgentOutboundMessage,
    conversationId = "c1",
  ) => deliver({ ...msg, seq, conversationId } as AgentOutboundMessage)
  numbered(4, turnEnd(first.turnId), "c0")
  await ended.turn
  numbered(5, update("unknown"))
  deliver(question("q"))

  // Then
  expect(channel.resumeState()).toEqual({
    lastSeq: 5,
    turns: [
      { conversationId: "c1", turnId: stoppedTurnId, cancelled: true },
      { conversationId: "c2", turnId: second.turnId },
      { conversationId: "c1", turnId: nextTurnId },
    ],
  })
  channel.dispose()
  await running.turn
})

it("keeps asking the bridge on reconnect to stop a message the next one waits behind", async () => {
  // Given a stopped message, and the next one written behind it
  const bridge = connect()
  const { stoppedTurnId, nextTurnId } = await sendWhileStopping(bridge)

  // When the bridge reconnects: the first Stop can have been lost with the
  // old socket
  bridge.channel.resume()

  // Then only the stopped message is cancelled again
  expect(
    bridge.sent.map((msg) => [msg.type, "turnId" in msg ? msg.turnId : null]),
  ).toEqual([
    ["agent_prompt", stoppedTurnId],
    ["agent_cancel", stoppedTurnId],
    ["agent_prompt", nextTurnId],
    ["agent_cancel", stoppedTurnId],
  ])
})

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

// Stops a turn the agent has, and writes the next prompt before the agent has
// ended the stopped turn.
const sendWhileStopping = async (
  bridge: ReturnType<typeof connect>,
  {
    whileStopping,
    signal,
  }: {
    whileStopping?: (stoppedTurnId: string) => void
    signal?: AbortSignal
  } = {},
) => {
  const controller = new AbortController()
  const stopped = startTurn(bridge.channel, controller.signal)
  const stoppedPrompt = bridge.sent.at(-1)
  if (stoppedPrompt?.type !== "agent_prompt")
    throw new Error("Expected a prompt")
  bridge.deliver(dispatched(stoppedPrompt.turnId))
  controller.abort()
  whileStopping?.(stoppedPrompt.turnId)
  await expect(stopped.turn).resolves.toMatchObject({ stopReason: "cancelled" })
  const next = startTurn(bridge.channel, signal)
  const nextPrompt = bridge.sent.at(-1)
  if (nextPrompt?.type !== "agent_prompt" || nextPrompt === stoppedPrompt)
    throw new Error("Expected two prompts")
  return {
    stoppedTurnId: stoppedPrompt.turnId,
    nextTurnId: nextPrompt.turnId,
    next,
  }
}

describe.each(
  Object.keys(refusesUntagged) as Array<keyof typeof refusesUntagged>,
)("a stopped turn's %s, which names no turn", (type) => {
  it.each<{
    when: string
    refused: boolean
    lateUpdate?: boolean
    stopsNext?: boolean
    frames?: (stopped: string, next: string) => AgentOutboundMessage[]
  }>([
    { when: "before the agent ends that turn", refused: true },
    {
      when: "after the agent ended that turn",
      refused: false,
      frames: (stopped) => [turnEnd(stopped)],
    },
    {
      when: "after the next turn's first update",
      refused: false,
      frames: (_, next) => [update(next)],
    },
    {
      when: "after a late update of that turn",
      refused: true,
      lateUpdate: true,
    },
    {
      when: "after the next prompt failed",
      refused: true,
      frames: (_, next) => [failedEnd(next)],
    },
    {
      when: "after the user stopped the next one too",
      refused: true,
      stopsNext: true,
      frames: (_, next) => [turnEnd(next)],
    },
  ])(
    "is kept from the next turn: $refused, $when",
    async ({ refused, lateUpdate, stopsNext, frames }) => {
      // Given the next prompt went out before the agent ended the stopped turn
      const bridge = connect()
      const stopNext = new AbortController()
      const { stoppedTurnId, nextTurnId } = await sendWhileStopping(bridge, {
        whileStopping: (turnId) => {
          if (lateUpdate) bridge.deliver(update(turnId))
        },
        signal: stopNext.signal,
      })

      // When
      if (stopsNext) stopNext.abort()
      for (const frame of frames?.(stoppedTurnId, nextTurnId) ?? [])
        bridge.deliver(frame)

      // Then
      expect(refusesUntagged[type](bridge)).toBe(refused)
      bridge.channel.dispose()
    },
  )
})

it("hands a stopped turn and the message waiting behind it to the channel that replaces it", async () => {
  const bridge = connect()
  const replacement = connect()
  // Given a prompt that the bridge holds until the agent ends the stopped turn
  const { stoppedTurnId, nextTurnId, next } = await sendWhileStopping(bridge)

  // When a new channel replaces it, and the bridge reconnects
  const left = bridge.channel.unfinishedTurns()
  bridge.channel.dispose()
  await expect(next.turn).resolves.toMatchObject({ connectionLost: true })
  replacement.channel.stopTurnsLeftBy(left)
  replacement.channel.resume()

  // Then the new channel cancels both, also on reconnect, and refuses tool
  // calls until the agent ends the stopped turn
  const cancels = [stoppedTurnId, nextTurnId].map((turnId) => ({
    v: EXPECTED_MCP_VERSION,
    type: "agent_cancel",
    conversationId: "c1",
    turnId,
  }))
  expect(replacement.sent).toEqual([...cancels, ...cancels])
  const { channel, client } = replacement
  replacement.deliver(turnEnd(nextTurnId))
  expect(channel.captureToolRequest(client, "c1")).toEqual({ stopped: true })
  replacement.deliver(turnEnd(stoppedTurnId))
  expect(channel.captureToolRequest(client, "c1")).toBeUndefined()
  channel.dispose()
})

it("stops both a stopped turn and the message waiting behind it when the user disconnects", async () => {
  // Given a prompt that the bridge holds until the agent ends the stopped turn
  const bridge = connect()
  const { stoppedTurnId, nextTurnId } = await sendWhileStopping(bridge)
  bridge.sent.length = 0

  // When
  bridge.channel.cancelUnfinishedTurns()

  // Then
  expect(bridge.sent).toEqual([
    expect.objectContaining({ type: "agent_cancel", turnId: stoppedTurnId }),
    expect.objectContaining({ type: "agent_cancel", turnId: nextTurnId }),
  ])
  bridge.channel.dispose()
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
  // Given a follow-up behind a stopped turn that the agent may not have
  const { channel, sent } = connect()
  const stopFirst = new AbortController()
  startTurn(channel, stopFirst.signal)
  stopFirst.abort()
  const stopFollowUp = new AbortController()
  const followUp = startTurn(channel, stopFollowUp.signal)
  const settled = vi.fn()
  void followUp.turn.then(settled)
  await new Promise((resolve) => setTimeout(resolve))
  expect(settled).not.toHaveBeenCalled()

  // When the user cancels the follow-up before the bridge answers
  stopFollowUp.abort()

  // Then the follow-up settles without sending a prompt
  await expect(followUp.turn).resolves.toEqual({
    outcome: "completed",
    stopReason: "cancelled",
    usage: null,
  })
  expect(sent.map(({ type }) => type)).toEqual(["agent_prompt", "agent_cancel"])
  channel.dispose()
})

it("sends a follow-up waiting on a stopped turn once the bridge reconnects", async () => {
  // Given a turn the agent has, stopped while the bridge reconnects, and a
  // follow-up
  const { channel, sent, deliver, setConnected } = connect()
  const controller = new AbortController()
  startTurn(channel, controller.signal)
  const [prompt] = sent
  if (prompt?.type !== "agent_prompt") throw new Error("Expected a prompt")
  deliver(dispatched(prompt.turnId))
  setConnected(false)
  controller.abort()
  const followUp = startTurn(channel)
  const settled = vi.fn()
  void followUp.turn.then(settled)
  await new Promise((resolve) => setTimeout(resolve))
  expect(settled).not.toHaveBeenCalled()
  expect(sent.map(({ type }) => type)).toEqual(["agent_prompt"])

  // When the bridge is back
  setConnected(true)
  channel.resume()

  // Then the follow-up goes out after the Stop
  await vi.waitFor(() =>
    expect(sent.map(({ type }) => type)).toEqual([
      "agent_prompt",
      "agent_cancel",
      "agent_prompt",
    ]),
  )
  const next = sent.at(-1)
  if (next?.type !== "agent_prompt") throw new Error("Expected a prompt")
  deliver(turnEnd(next.turnId))
  await expect(followUp.turn).resolves.toMatchObject({ stopReason: "end_turn" })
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

  it("clears only the stopped or ending turn's questions and ignores questions without a live turn", async () => {
    const { channel, deliver, sent } = connect()
    const { turn } = startTurn(channel)
    startTurn(channel, undefined, "c2")
    const stop = new AbortController()
    startTurn(channel, stop.signal, "c3")
    const [prompt] = sent
    if (prompt?.type !== "agent_prompt") throw new Error("Expected a prompt")
    const first = question("q1")
    const other = { ...question("q2"), conversationId: "c2" }
    const stopped = { ...question("q3"), conversationId: "c3" }
    for (const asked of [first, other, stopped]) deliver(asked)
    expect(channel.getSnapshot().questions).toEqual([first, other, stopped])

    stop.abort()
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
})

describe("LocalAgentChannel session reset notifications", () => {
  const agentStatus = (
    state: "starting" | "ready" | "error",
    error: string | null = null,
  ): Extract<AgentOutboundMessage, { type: "agent_status" }> => ({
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
    const { channel, sent, deliver, onSessionReset } = connect()
    try {
      // Given an active turn in c1, a stopped turn in c2, and an active turn in c3
      for (const conversationId of ["c1", "c2", "c3"]) {
        channel.recordReceived(conversationId, {
          sessionId: channel.sessionId,
          messageIds: [`${conversationId}-m1`],
          replacesLostSession: false,
        })
      }
      const activeC1 = startTurn(channel, undefined, "c1")
      const p1 = sent.at(-1)
      const stopC2 = new AbortController()
      const stoppedC2 = startTurn(channel, stopC2.signal, "c2")
      const p2 = sent.at(-1)
      stopC2.abort()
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

      // Then only c1 and c2 trigger a per-conversation reset and clear recorded receipts
      expect(onSessionReset.mock.calls).toEqual([["c1"], ["c2"]])
      expect(
        [activeC1, stoppedC2, activeC3].map(
          ({ onSessionReplaced }) => onSessionReplaced.mock.calls.length,
        ),
      ).toEqual([1, 1, 0])
      expect(channel.receivedMessages("c1")).toBeUndefined()
      expect(channel.receivedMessages("c2")).toBeUndefined()
      expect(channel.receivedMessages("c3")).toEqual(
        new Map([["c3-m1", "whole"]]),
      )
    } finally {
      channel.dispose()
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

  it("preserves startup and turn diagnostics that mention npx verbatim", async () => {
    // Given a connected local agent channel
    const { channel, sent, deliver } = connect()
    const startupError =
      'Failed to start MCP server "postgres": spawn npx ENOENT'
    const turnError =
      'MCP server "github" (npx -y @modelcontextprotocol/server-github) authentication failed: bad credentials'

    // When an agent_status error and a failed agent_turn_end both mention npx
    deliver(agentStatus("error", startupError))
    const { turn } = startTurn(channel)
    const prompt = sent.find((frame) => frame.type === "agent_prompt")
    if (prompt?.type !== "agent_prompt") throw new Error("Expected prompt")
    deliver({
      v: EXPECTED_MCP_VERSION,
      type: "agent_turn_end",
      conversationId: prompt.conversationId,
      turnId: prompt.turnId,
      result: { outcome: "failed", error: turnError },
    })

    // Then both diagnostics reach the UI unchanged
    expect(channel.getSnapshot().error).toBe(startupError)
    await expect(turn).resolves.toEqual({ outcome: "failed", error: turnError })
    channel.dispose()
  })

  it("tracks needsConnectRestart only on error status frames that set it", () => {
    // Given a connected local agent channel
    const { channel, deliver } = connect()

    // When an env-key error sets needsConnectRestart
    deliver({
      ...agentStatus("error", "Check GEMINI_API_KEY, then restart connect."),
      needsConnectRestart: true,
    })

    // Then the snapshot exposes needsConnectRestart: true
    expect(channel.getSnapshot().needsConnectRestart).toBe(true)

    // When a later non-error or recoverable error arrives
    deliver({
      ...agentStatus("ready"),
      needsConnectRestart: true,
    })
    expect(channel.getSnapshot().needsConnectRestart).toBe(false)

    deliver(agentStatus("error", "Sign in and try again."))
    expect(channel.getSnapshot().needsConnectRestart).toBe(false)
    channel.dispose()
  })
})
