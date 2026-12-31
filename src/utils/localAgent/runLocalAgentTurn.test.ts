import { afterEach, describe, expect, it, vi } from "vitest"
import type { MCPBridgeClient } from "../mcp/MCPBridgeClient"
import type { AgentUpdate } from "./protocol"
import { createFakeAgentBridge } from "../../test/fakeAgentBridge"
import { AIOperationStatus } from "../../providers/AIStatusProvider"
import type { StatusCallback } from "../ai/aiAssistant"
import {
  LocalAgentChannel,
  registerLocalAgentChannel,
  unregisterLocalAgentChannel,
} from "./localAgentChannel"
import { runLocalAgentTurn } from "./runLocalAgentTurn"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"
import { EXPECTED_MCP_VERSION } from "../mcp/protocolVersion"

const trackEventMock = vi.hoisted(() =>
  vi.fn<[string, Record<string, unknown>?], Promise<void>>(() =>
    Promise.resolve(),
  ),
)

vi.mock("../../modules/ConsoleEventTracker", () => ({
  trackEvent: trackEventMock,
}))

const CONVERSATION_ID = "conversation-1"

const connectChannel = (client: MCPBridgeClient, id = "claude") => {
  const onNotebookRead = vi.fn()
  const channel = new LocalAgentChannel(client, {
    info: { id, label: "Claude Code", cwd: "/tmp/workspace" },
    onNotebookRead,
  })
  registerLocalAgentChannel(channel)
  return { channel, onNotebookRead }
}

const toolCall = (
  toolCallId: string,
  title: string,
): Extract<AgentUpdate, { kind: "tool_call" }> => ({
  kind: "tool_call",
  toolCallId,
  title,
  name: null,
  toolKind: "execute",
  status: "pending",
  content: null,
})

const toolCallUpdate = (
  toolCallId: string,
  changes: Partial<Extract<AgentUpdate, { kind: "tool_call_update" }>> = {},
): AgentUpdate => ({
  kind: "tool_call_update",
  toolCallId,
  title: null,
  status: "completed",
  error: null,
  content: null,
  ...changes,
})

const startTurn = (abortSignal?: AbortSignal) => {
  const setStatus = vi.fn<Parameters<StatusCallback>, void>()
  const streaming = {
    onTextChunk: vi.fn(),
    onThinkingChunk: vi.fn(),
    onNotice: vi.fn(),
  }
  const turn = runLocalAgentTurn({
    channel: activeChannel,
    conversationId: CONVERSATION_ID,
    userMessage: "Chart the trades table",
    notebookRead: { bufferId: 7, readSeq: 3 },
    setStatus,
    streaming,
    abortSignal,
  })
  return { turn, setStatus, streaming }
}

let activeChannel: LocalAgentChannel | null = null

afterEach(() => {
  if (activeChannel) unregisterLocalAgentChannel(activeChannel)
  activeChannel = null
  trackEventMock.mockClear()
  vi.unstubAllGlobals()
})

describe("runLocalAgentTurn", () => {
  it("streams the agent reply and returns it as the explanation, without the tokens it counted", async () => {
    // Given
    const bridge = createFakeAgentBridge()
    const { channel, onNotebookRead } = connectChannel(bridge.client)
    activeChannel = channel

    // When
    const { turn, streaming } = startTurn()
    bridge.update({ kind: "dispatched" })
    bridge.update({ kind: "message_chunk", messageId: "m1", text: "Built " })
    bridge.update({ kind: "message_chunk", messageId: "m1", text: "it." })
    bridge.update({ kind: "message_chunk", messageId: "m2", text: "Done." })
    bridge.endTurn({
      outcome: "completed",
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 5 },
    })

    // Then
    await expect(turn).resolves.toEqual({
      sql: null,
      explanation: "Built it.\n\nDone.",
    })
    expect(streaming.onTextChunk).toHaveBeenLastCalledWith("\n\nDone.")
    expect(onNotebookRead).toHaveBeenCalledWith(CONVERSATION_ID, {
      bufferId: 7,
      readSeq: 3,
    })
    expect(bridge.lastPrompt()).toMatchObject({
      conversationId: CONVERSATION_ID,
      prompt: [{ type: "text", text: "Chart the trades table" }],
    })
  })

  it.each([
    ["mcp.questdb_console.run_query", "execute"],
    ["Run mcp_questdb_console_2650da13_run_query", "other"],
  ])(
    "shows the console status for %s of kind %s until the call ends, and keeps the agent's own tools visible",
    async (title, toolKind) => {
      // Given
      const bridge = createFakeAgentBridge()
      const { channel } = connectChannel(bridge.client)
      activeChannel = channel

      // When
      const { turn, setStatus } = startTurn()
      bridge.update({ ...toolCall("t1", title), toolKind })
      bridge.update(toolCall("guardian_assessment:1", "Guardian Review"))
      const queryTurn = channel.captureToolRequest(
        bridge.client,
        CONVERSATION_ID,
      )
      const reportQuery =
        queryTurn?.stopped === false ? queryTurn.setStatus : undefined
      reportQuery?.(AIOperationStatus.RunningQuery, { content: "SELECT 1" })
      bridge.update(
        toolCallUpdate("t1", { status: "failed", error: "User declined" }),
      )
      bridge.update({
        ...toolCall("t2", "tool_search 'questdb_console'"),
        toolKind: "search",
      })
      bridge.update(toolCall("t3", "pwd"))
      bridge.endTurn()
      await turn

      // Then
      const callId = setStatus.mock.calls[2]?.[1]?.callId
      expect(callId).toBeTypeOf("string")
      expect(setStatus.mock.calls).toEqual([
        [AIOperationStatus.RunningQuery, { transient: true, callId: "t1" }],
        [
          AIOperationStatus.ReviewingToolCall,
          { transient: true, callId: "guardian_assessment:1" },
        ],
        [AIOperationStatus.RunningQuery, { content: "SELECT 1", callId }],
        [
          AIOperationStatus.RunningQuery,
          { transient: true, callId: "t1", ended: true },
        ],
        [AIOperationStatus.LoadingTools, { transient: true, callId: "t2" }],
        [
          AIOperationStatus.UsingAgentTools,
          { name: "pwd", toolKind: "execute", callId: "t3" },
        ],
        [null],
      ])
    },
  )

  it("names the agent's tool call after its title as the input streams in", async () => {
    // Given a shell call announced before its command arrived
    const bridge = createFakeAgentBridge()
    activeChannel = connectChannel(bridge.client).channel
    const { turn, setStatus } = startTurn()
    bridge.update(toolCall("t1", "bash"))

    // When its title grows into the command
    for (const title of [
      "cd /Users",
      "cd /Users/emreberk",
      "cd /Users/emreberk",
    ]) {
      bridge.update(toolCallUpdate("t1", { title, status: "pending" }))
    }
    bridge.endTurn()
    await turn

    // Then each new title updates the step, from the one before it
    const step = (name: string) => ({
      name,
      toolKind: "execute",
      callId: "t1",
    })
    expect(setStatus.mock.calls).toEqual([
      [AIOperationStatus.UsingAgentTools, step("bash")],
      [
        AIOperationStatus.UsingAgentTools,
        { ...step("cd /Users"), replaces: step("bash") },
      ],
      [
        AIOperationStatus.UsingAgentTools,
        { ...step("cd /Users/emreberk"), replaces: step("cd /Users") },
      ],
      [null],
    ])
  })

  it("shows what the agent's own tool printed and changed, as it comes in", async () => {
    // Given
    const bridge = createFakeAgentBridge()
    activeChannel = connectChannel(bridge.client).channel
    const { turn, setStatus } = startTurn()
    bridge.update(toolCall("t1", "Edit notes.txt"))

    // When the output streams in, then the diff, then an update without either
    bridge.update(
      toolCallUpdate("t1", {
        status: "in_progress",
        content: [{ type: "text", text: "Replaced 1 block." }],
      }),
    )
    bridge.update(
      toolCallUpdate("t1", {
        status: "in_progress",
        content: [
          { type: "diff", path: "/tmp/notes.txt", oldText: "a", newText: "b" },
        ],
      }),
    )
    bridge.update(
      toolCallUpdate("t1", { content: [{ type: "text", text: "  \n" }] }),
    )
    bridge.endTurn()
    await turn

    // Then the output and the diff each replace what the step showed, and the
    // step ends with the diff
    const step = { name: "Edit notes.txt", toolKind: "execute", callId: "t1" }
    const withOutput = { ...step, output: "Replaced 1 block." }
    const withDiff = {
      ...step,
      diffs: [{ path: "/tmp/notes.txt", oldText: "a", newText: "b" }],
    }
    expect(setStatus.mock.calls).toEqual([
      [AIOperationStatus.UsingAgentTools, step],
      [AIOperationStatus.UsingAgentTools, { ...withOutput, replaces: step }],
      [
        AIOperationStatus.UsingAgentTools,
        { ...withDiff, replaces: withOutput },
      ],
      [AIOperationStatus.UsingAgentTools, { ...withDiff, ended: true }],
      [AIOperationStatus.GeneratingResponse, { transient: true }],
      [null],
    ])
  })

  it.each([
    ["completed", null, { ended: true }],
    ["failed", "ENOENT", { failed: "ENOENT" }],
  ] as const)(
    "waits for parallel agent tools to finish before transitioning to GeneratingResponse when the first %s",
    async (firstStatus, firstError, firstOutcome) => {
      // Given two concurrent agent tools running in parallel
      const bridge = createFakeAgentBridge()
      activeChannel = connectChannel(bridge.client).channel
      const { turn, setStatus } = startTurn()
      bridge.update({
        ...toolCall("t1", "Read schema.sql"),
        status: "in_progress",
      })
      bridge.update({
        ...toolCall("t2", "yarn test"),
        status: "in_progress",
      })

      // When t1 settles and a lookup is reported once it is over, while t2 is
      // still running, streams progress, and finishes later
      bridge.update(
        toolCallUpdate("t1", { status: firstStatus, error: firstError }),
      )
      bridge.update({
        ...toolCall("lookup", "tool_search 'questdb_console'"),
        toolKind: "search",
        status: "completed",
      })
      bridge.update(
        toolCallUpdate("t2", {
          status: "in_progress",
          content: [{ type: "text", text: "running..." }],
        }),
      )

      // Then UsingAgentTools remains active with no premature GeneratingResponse
      // or LoadingTools
      const step1 = {
        name: "Read schema.sql",
        toolKind: "execute",
        callId: "t1",
      }
      const step2 = { name: "yarn test", toolKind: "execute", callId: "t2" }
      const step2WithOutput = { ...step2, output: "running..." }
      expect(setStatus.mock.calls).toEqual([
        [AIOperationStatus.UsingAgentTools, step1],
        [AIOperationStatus.UsingAgentTools, step2],
        [AIOperationStatus.UsingAgentTools, { ...step1, ...firstOutcome }],
        [
          AIOperationStatus.UsingAgentTools,
          { ...step2WithOutput, replaces: step2 },
        ],
      ])

      // When t2 completes and the turn ends
      bridge.update(toolCallUpdate("t2"))
      bridge.endTurn()
      await turn

      // Then GeneratingResponse is emitted only once the last tool finishes
      expect(setStatus.mock.calls).toEqual([
        [AIOperationStatus.UsingAgentTools, step1],
        [AIOperationStatus.UsingAgentTools, step2],
        [AIOperationStatus.UsingAgentTools, { ...step1, ...firstOutcome }],
        [
          AIOperationStatus.UsingAgentTools,
          { ...step2WithOutput, replaces: step2 },
        ],
        [
          AIOperationStatus.UsingAgentTools,
          { ...step2WithOutput, ended: true },
        ],
        [AIOperationStatus.GeneratingResponse, { transient: true }],
        [null],
      ])
    },
  )

  it("reports how full the agent's context gets, and returns the latest", async () => {
    // Given
    const bridge = createFakeAgentBridge()
    activeChannel = connectChannel(bridge.client).channel
    const { turn, streaming } = startTurn()
    const onContextUsage = vi.fn()
    Object.assign(streaming, { onContextUsage })

    // When
    bridge.update({ kind: "usage", used: 1_000, size: 10_000 })
    bridge.update({ kind: "usage", used: 9_000, size: 10_000 })
    bridge.endTurn()
    const result = await turn

    // Then
    expect(onContextUsage).toHaveBeenCalledTimes(2)
    expect(result).toMatchObject({
      contextUsage: {
        used: 9_000,
        size: 10_000,
        sessionId: activeChannel.sessionId,
      },
    })
  })

  it("shows the agent's plan as one step, updated as the agent works", async () => {
    // Given
    const bridge = createFakeAgentBridge()
    activeChannel = connectChannel(bridge.client).channel
    const { turn, setStatus } = startTurn()
    const plan = (first: string, second: string) => ({
      kind: "plan" as const,
      entries: [
        { content: "Read the schema", status: first },
        { content: "Write the query", status: second },
      ],
    })

    // When
    bridge.update(plan("in_progress", "pending"))
    bridge.update(plan("completed", "in_progress"))
    bridge.endTurn()
    await turn

    // Then
    const step = (first: string, second: string) => ({
      plan: plan(first, second).entries,
      callId: "plan",
    })
    expect(setStatus.mock.calls.slice(0, 3)).toEqual([
      [AIOperationStatus.Planning, step("in_progress", "pending")],
      [
        AIOperationStatus.Planning,
        { ...step("in_progress", "pending"), ended: true },
      ],
      [
        AIOperationStatus.Planning,
        {
          ...step("completed", "in_progress"),
          replaces: step("in_progress", "pending"),
        },
      ],
    ])
  })

  it("starts a new section after an answered question even when messageId is null", async () => {
    // Given a running turn whose ACP chunks omit messageId (null)
    const bridge = createFakeAgentBridge()
    const { channel } = connectChannel(bridge.client)
    activeChannel = channel
    const { turn, streaming } = startTurn()
    const onQuestionRecord = vi.fn()
    Object.assign(streaming, { onQuestionRecord })

    // When the agent streams prose, asks a question, gets an answer, and continues with null messageId
    bridge.update({ kind: "message_chunk", messageId: null, text: "Before." })
    bridge.deliver({
      v: EXPECTED_MCP_VERSION,
      type: "agent_question",
      conversationId: CONVERSATION_ID,
      requestId: "q1",
      message: "Which table?",
      fields: [
        {
          id: "table",
          kind: "text",
          title: null,
          prompt: "Which table?",
          required: true,
        },
      ],
    })
    channel.answerQuestion("q1", { table: "trades" })
    bridge.update({ kind: "message_chunk", messageId: null, text: "After." })
    bridge.update({ kind: "message_chunk", messageId: null, text: " Done." })
    bridge.endTurn()
    const result = await turn

    // Then the post-question prose starts a new section after the question record
    const expectedQuestion = "Question: Which table?\nAnswer: trades"
    const expectedExplanation = `Before.\n\n${expectedQuestion}\n\nAfter. Done.`
    expect(result).toEqual({ sql: null, explanation: expectedExplanation })
    expect(onQuestionRecord).toHaveBeenCalledOnce()
    expect(streaming.onTextChunk.mock.calls).toEqual([
      ["Before."],
      [
        "After.",
        {
          startSection: true,
          interrupted: undefined,
          at: `Before.\n\n${expectedQuestion}\n\n`.length,
        },
      ],
      [" Done."],
    ])
  })

  it.each([
    { sender: "an agent without message IDs", messageId: null, splits: true },
    {
      sender: "Gemini after the bridge numbered its retry",
      messageId: "gemini-retry-1",
      splits: true,
    },
    { sender: "an agent's own message ID", messageId: "m1", splits: false },
  ])(
    "separates the reply's text at new steps only, for $sender",
    async ({ messageId, splits }) => {
      // Given an agent that writes while a command runs
      const bridge = createFakeAgentBridge()
      activeChannel = connectChannel(bridge.client, "gemini").channel
      const { turn } = startTurn()
      const write = (text: string) =>
        bridge.update({ kind: "message_chunk", messageId, text })
      const report = (status: "in_progress" | "completed") =>
        bridge.update(toolCallUpdate("build", { status }))
      write("Let me check.")
      bridge.update(toolCall("build", "make build"))

      // When the command goes on and ends within one sentence, and the agent
      // then thinks
      write("It ")
      report("in_progress")
      write("still ")
      report("completed")
      write("runs.")
      bridge.update({ kind: "thought_chunk", text: "Done now." })
      write("## Result")
      bridge.endTurn()

      // Then only the command's start and the thought separate the text
      await expect(turn).resolves.toMatchObject({
        explanation: ["Let me check.", "It still runs.", "## Result"].join(
          splits ? "\n\n" : "",
        ),
      })
    },
  )

  it("says why a turn stopped short, after what the agent wrote", async () => {
    // Given
    const bridge = createFakeAgentBridge()
    activeChannel = connectChannel(bridge.client).channel
    const { turn, streaming } = startTurn()

    // When
    bridge.update({
      kind: "message_chunk",
      messageId: "m1",
      text: "The answer is",
    })
    bridge.endTurn({
      outcome: "completed",
      stopReason: "max_tokens",
      usage: null,
    })
    const result = await turn

    // Then
    const reply = (result as { explanation: string }).explanation
    expect(reply).toBe("The answer is")
    expect(streaming.onNotice).toHaveBeenCalledWith(
      expect.objectContaining({ title: "The agent reached its output limit" }),
    )
  })

  it("drops the leading blank lines of each thinking block, and separates those that no message comes between", async () => {
    // Given
    const bridge = createFakeAgentBridge()
    activeChannel = connectChannel(bridge.client).channel

    // When
    const { turn, streaming } = startTurn()
    bridge.update({ kind: "thought_chunk", text: "\n\n" })
    bridge.update({ kind: "thought_chunk", text: "\n**Plan**" })
    bridge.update({ kind: "thought_chunk", text: "\n\nRead the schema." })
    bridge.update({ kind: "message_chunk", messageId: "m1", text: "Ok." })
    bridge.update({ kind: "thought_chunk", text: "\n\nNext step." })
    bridge.update({
      ...toolCall("lookup", "tool_search 'questdb_console'"),
      toolKind: "search",
    })
    bridge.update({ kind: "thought_chunk", text: "\nNow I" })
    bridge.update(toolCallUpdate("lookup"))
    bridge.update({ kind: "thought_chunk", text: " can answer." })
    bridge.endTurn()
    await turn

    // Then
    expect(streaming.onThinkingChunk.mock.calls).toEqual([
      ["**Plan**"],
      ["\n\nRead the schema."],
      ["Next step."],
      ["\n\nNow I"],
      [" can answer."],
    ])
  })

  it.each([
    ["completed", { ended: true }],
    ["failed", { failed: "" }],
  ] as const)(
    "ends the step of a tool call the agent first reports as %s",
    (status, outcome) => {
      // Given a running turn
      const bridge = createFakeAgentBridge()
      activeChannel = connectChannel(bridge.client).channel
      const { setStatus } = startTurn()

      // When the only report of a call says it is over, as Codex's of an
      // image it viewed
      bridge.update({ ...toolCall("t1", "View Image chart.png"), status })

      // Then its step ends
      expect(setStatus).toHaveBeenCalledWith(
        AIOperationStatus.UsingAgentTools,
        expect.objectContaining({ callId: "t1", ...outcome }),
      )
    },
  )

  it.each([
    {
      after: "no agent is connected",
      replaced: false,
      expected: {
        type: "network",
        message:
          "Claude Code is not connected. Start it again, then accept the connection:",
        command: `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect http://localhost:9000 --agent claude --workspace "/tmp/workspace"`,
      },
    },
    {
      after: "another agent connected",
      replaced: true,
      expected: {
        type: "unknown",
        message: "The connection to Claude Code was lost.",
      },
    },
  ])(
    "fails the running turn when its connection goes away and $after",
    async ({ replaced, expected }) => {
      // Given
      vi.stubGlobal("window", {
        location: { origin: "http://localhost:9000", pathname: "/" },
      })
      const bridge = createFakeAgentBridge()
      const { channel } = connectChannel(bridge.client)
      activeChannel = channel
      const { turn } = startTurn()

      // When the console releases the channel, as it does on disconnect
      unregisterLocalAgentChannel(channel)
      channel.dispose()
      activeChannel = replaced
        ? connectChannel(createFakeAgentBridge().client).channel
        : null

      // Then
      await expect(turn).resolves.toEqual(expected)
      vi.unstubAllGlobals()
    },
  )

  it("ignores the agent's work after the user stops and the end of an older turn, and counts the stopped one once", async () => {
    // Given
    const bridge = createFakeAgentBridge()
    activeChannel = connectChannel(bridge.client).channel
    const abort = new AbortController()
    const { turn, setStatus, streaming } = startTurn(abort.signal)

    // When
    abort.abort()
    bridge.update(toolCall("t1", "pwd"))
    bridge.update({ kind: "message_chunk", messageId: "m1", text: "late" })
    bridge.endTurn(
      { outcome: "completed", stopReason: "end_turn", usage: null },
      { ...bridge.lastPrompt(), turnId: "an-older-turn" },
    )
    bridge.endTurn({
      outcome: "completed",
      stopReason: "cancelled",
      usage: null,
    })

    // Then
    await expect(turn).resolves.toMatchObject({ type: "aborted" })
    expect(setStatus).not.toHaveBeenCalled()
    expect(streaming.onTextChunk).not.toHaveBeenCalled()
    expect(trackEventMock.mock.calls).toEqual([
      [
        ConsoleEvent.LOCAL_AGENT_TURN,
        {
          agent: "claude",
          outcome: "cancelled",
          durationMs: expect.any(Number) as number,
        },
      ],
    ])
  })
})
