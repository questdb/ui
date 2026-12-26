import { afterEach, describe, expect, it, vi } from "vitest"
import type { MCPBridgeClient } from "../mcp/MCPBridgeClient"
import type {
  AgentInboundMessage,
  AgentOutboundMessage,
  AgentToolContent,
  AgentTurnResult,
  AgentUpdate,
} from "./protocol"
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

const createFakeBridge = () => {
  const sent: AgentInboundMessage[] = []
  let deliver: (msg: AgentOutboundMessage) => void = () => undefined
  const client = {
    on: (_event: "agentMessage", handler: typeof deliver) => {
      deliver = handler
      return () => undefined
    },
    canSendAgentMessage: () => true,
    sendAgentMessage: (msg: AgentInboundMessage) => {
      sent.push(msg)
      return true
    },
  } as unknown as MCPBridgeClient
  const turnId = () => {
    const prompt = sent.findLast((msg) => msg.type === "agent_prompt")
    return prompt?.type === "agent_prompt" ? prompt.turnId : "none"
  }
  return {
    client,
    sent,
    deliver: (msg: AgentOutboundMessage) => deliver(msg),
    update: (update: AgentUpdate) =>
      deliver({
        v: EXPECTED_MCP_VERSION,
        type: "agent_update",
        conversationId: CONVERSATION_ID,
        turnId: turnId(),
        update,
      }),
    endTurn: (result: AgentTurnResult, forTurn = turnId()) =>
      deliver({
        v: EXPECTED_MCP_VERSION,
        type: "agent_turn_end",
        conversationId: CONVERSATION_ID,
        turnId: forTurn,
        result,
      }),
  }
}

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

const mcpToolCall = (
  toolCallId: string,
  title: string,
  name: string | null = null,
): Extract<AgentUpdate, { kind: "tool_call" }> => ({
  ...toolCall(toolCallId, title),
  name,
  toolKind: "other",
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
  vi.useRealTimers()
  if (activeChannel) unregisterLocalAgentChannel(activeChannel)
  activeChannel = null
  trackEventMock.mockClear()
  vi.unstubAllGlobals()
})

describe("runLocalAgentTurn", () => {
  it("streams the agent reply and returns it as the explanation, without the tokens it counted", async () => {
    // Given
    const bridge = createFakeBridge()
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
    expect(bridge.sent[0]).toMatchObject({
      type: "agent_prompt",
      conversationId: CONVERSATION_ID,
      prompt: [{ type: "text", text: "Chart the trades table" }],
    })
  })

  it.each([
    ["mcp.questdb_console.run_query", "execute"],
    ["Run mcp_questdb_console_2650da13_run_query", "other"],
  ])(
    "shows the console status for %s of kind %s and keeps the agent's own tools visible",
    async (title, toolKind) => {
      // Given
      const bridge = createFakeBridge()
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
      bridge.update(toolCall("t2", "tool_search 'questdb_console'"))
      bridge.update(toolCall("t3", "pwd"))
      bridge.endTurn({
        outcome: "completed",
        stopReason: "end_turn",
        usage: null,
      })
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
        [AIOperationStatus.LoadingTools, { transient: true, callId: "t2" }],
        [
          AIOperationStatus.UsingAgentTools,
          { name: "pwd", toolKind: "execute", callId: "t3" },
        ],
        [null],
      ])
    },
  )

  it.each(Object.getOwnPropertyNames(Object.prototype))(
    "shows no status while the agent prepares a QuestDB tool named %s, which the console does not have",
    async (name) => {
      // Given
      const bridge = createFakeBridge()
      const { channel } = connectChannel(bridge.client)
      activeChannel = channel

      // When
      const { turn, setStatus } = startTurn()
      bridge.update(mcpToolCall("t1", name, `mcp__questdb_console__${name}`))
      bridge.endTurn({
        outcome: "completed",
        stopReason: "end_turn",
        usage: null,
      })
      await turn

      // Then
      expect(setStatus.mock.calls).toEqual([[null]])
    },
  )

  it("shows each of Copilot's QuestDB calls once and keeps its own tools", async () => {
    // Given
    const bridge = createFakeBridge()
    const { channel } = connectChannel(bridge.client, "copilot")
    activeChannel = channel
    const { turn, setStatus } = startTurn()
    const start = (toolCallId: string, title: string, toolKind: string) =>
      bridge.update({ ...toolCall(toolCallId, title), toolKind })
    const complete = (toolCallId: string, text: string) =>
      bridge.update({
        kind: "tool_call_update",
        toolCallId,
        title: null,
        status: "completed",
        error: null,
        content: [{ type: "text", text }],
      })
    const runInConsole = (status: AIOperationStatus) => {
      const call = channel.captureToolRequest(bridge.client, CONVERSATION_ID)
      if (call?.stopped !== false) return
      call.setStatus(status, {})
      call.setStatus(status, { ended: true })
    }

    // When Copilot calls QuestDB tools, two of them at once, and then its own
    start("call_MCP_0_0", "questdb_console-get_tables", "read")
    runInConsole(AIOperationStatus.RetrievingTables)
    complete("call_MCP_0_0", "ok")
    start("call_MCP_1_0", "questdb_console-add_cell", "other")
    start("call_MCP_1_1", "questdb_console-add_cell", "other")
    runInConsole(AIOperationStatus.AddingCell)
    runInConsole(AIOperationStatus.AddingCell)
    complete("call_MCP_1_1", "ok")
    complete("call_MCP_1_0", "ok")
    start("call_TASK_0_0", "sub", "other")
    start("call_SUB_0_0", "sub cmd", "execute")
    complete("call_SUB_0_0", "<shellId: 0 completed with exit code 0>")
    complete("call_TASK_0_0", "Done.")
    bridge.endTurn({
      outcome: "completed",
      stopReason: "end_turn",
      usage: null,
    })
    await turn

    // Then
    const shownSteps = setStatus.mock.calls.flatMap(([status, args]) =>
      status === null || args?.transient || args?.ended || args?.replaces
        ? []
        : [[status, args?.name]],
    )
    expect(shownSteps).toEqual([
      [AIOperationStatus.RetrievingTables, undefined],
      [AIOperationStatus.AddingCell, undefined],
      [AIOperationStatus.AddingCell, undefined],
      [AIOperationStatus.UsingAgentTools, "sub"],
      [AIOperationStatus.UsingAgentTools, "sub cmd"],
    ])
  })

  it("keeps own tool steps, diffs, and errors visible when titles mention questdb_console", async () => {
    // Given a running turn with own edit and shell tools referencing questdb_console
    const bridge = createFakeBridge()
    activeChannel = connectChannel(bridge.client).channel
    const { turn, setStatus } = startTurn()

    // When the agent edits questdb_console.sql and greps for a QuestDB tool name
    bridge.update({
      ...toolCall("e1", "Edit questdb_console.sql"),
      toolKind: "edit",
      status: "in_progress",
    })
    bridge.update({
      kind: "tool_call_update",
      toolCallId: "e1",
      title: null,
      status: "completed",
      error: null,
      content: [
        {
          type: "diff",
          path: "/tmp/questdb_console.sql",
          oldText: "SELECT 1",
          newText: "SELECT 2",
        },
      ],
    })
    bridge.update({
      ...toolCall("c1", "grep mcp__questdb_console__run_query debug.log"),
      status: "in_progress",
    })
    bridge.update({
      kind: "tool_call_update",
      toolCallId: "c1",
      title: null,
      status: "failed",
      error: "exit status 1",
      content: [{ type: "text", text: "no matches" }],
    })
    bridge.endTurn({
      outcome: "completed",
      stopReason: "end_turn",
      usage: null,
    })
    await turn

    // Then both own steps keep their diffs, output, and error with no bogus QuestDB status
    const editStep = {
      name: "Edit questdb_console.sql",
      toolKind: "edit",
      callId: "e1",
    }
    const editWithDiff = {
      ...editStep,
      diffs: [
        {
          path: "/tmp/questdb_console.sql",
          oldText: "SELECT 1",
          newText: "SELECT 2",
        },
      ],
    }
    const grepStep = {
      name: "grep mcp__questdb_console__run_query debug.log",
      toolKind: "execute",
      callId: "c1",
    }
    const grepWithOutput = { ...grepStep, output: "no matches" }
    expect(setStatus.mock.calls).toEqual([
      [AIOperationStatus.UsingAgentTools, editStep],
      [
        AIOperationStatus.UsingAgentTools,
        { ...editWithDiff, replaces: editStep },
      ],
      [AIOperationStatus.UsingAgentTools, { ...editWithDiff, ended: true }],
      [AIOperationStatus.GeneratingResponse, { transient: true }],
      [AIOperationStatus.UsingAgentTools, grepStep],
      [
        AIOperationStatus.UsingAgentTools,
        { ...grepWithOutput, replaces: grepStep },
      ],
      [
        AIOperationStatus.UsingAgentTools,
        { ...grepWithOutput, failed: "exit status 1" },
      ],
      [AIOperationStatus.GeneratingResponse, { transient: true }],
      [null],
    ])
  })

  it("marks the agent's own tool call failed with what it reported", async () => {
    // Given
    const bridge = createFakeBridge()
    activeChannel = connectChannel(bridge.client).channel
    const { turn, setStatus } = startTurn()
    bridge.update(toolCall("t1", "yarn test"))

    // When
    bridge.update({
      kind: "tool_call_update",
      toolCallId: "t1",
      title: null,
      status: "failed",
      error: "yarn: command not found",
      content: null,
    })
    bridge.endTurn({
      outcome: "completed",
      stopReason: "end_turn",
      usage: null,
    })
    await turn

    // Then
    expect(setStatus).toHaveBeenCalledWith(AIOperationStatus.UsingAgentTools, {
      name: "yarn test",
      toolKind: "execute",
      callId: "t1",
      failed: "yarn: command not found",
    })
  })

  it("ends the agent's own tool step once the tool is done", async () => {
    // Given
    const bridge = createFakeBridge()
    activeChannel = connectChannel(bridge.client).channel
    const { turn, setStatus } = startTurn()
    bridge.update(toolCall("t1", "ls"))

    // When
    bridge.update({
      kind: "tool_call_update",
      toolCallId: "t1",
      title: null,
      status: "completed",
      error: null,
      content: null,
    })
    bridge.endTurn({
      outcome: "completed",
      stopReason: "end_turn",
      usage: null,
    })
    await turn

    // Then
    expect(setStatus).toHaveBeenCalledWith(AIOperationStatus.UsingAgentTools, {
      name: "ls",
      toolKind: "execute",
      callId: "t1",
      ended: true,
    })
  })

  it("names the agent's tool call after its title as the input streams in", async () => {
    // Given a shell call announced before its command arrived
    const bridge = createFakeBridge()
    activeChannel = connectChannel(bridge.client).channel
    const { turn, setStatus } = startTurn()
    bridge.update(toolCall("t1", "bash"))

    // When its title grows into the command
    for (const title of [
      "cd /Users",
      "cd /Users/emreberk",
      "cd /Users/emreberk",
    ]) {
      bridge.update({
        kind: "tool_call_update",
        toolCallId: "t1",
        title,
        status: "pending",
        error: null,
        content: null,
      })
    }
    bridge.endTurn({
      outcome: "completed",
      stopReason: "end_turn",
      usage: null,
    })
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
    const bridge = createFakeBridge()
    activeChannel = connectChannel(bridge.client).channel
    const { turn, setStatus } = startTurn()
    bridge.update(toolCall("t1", "Edit notes.txt"))

    // When the output streams in, then the diff
    bridge.update({
      kind: "tool_call_update",
      toolCallId: "t1",
      title: null,
      status: "in_progress",
      error: null,
      content: [{ type: "text", text: "Replaced 1 block." }],
    })
    bridge.update({
      kind: "tool_call_update",
      toolCallId: "t1",
      title: null,
      status: "completed",
      error: null,
      content: [
        { type: "diff", path: "/tmp/notes.txt", oldText: "a", newText: "b" },
      ],
    })
    bridge.endTurn({
      outcome: "completed",
      stopReason: "end_turn",
      usage: null,
    })
    await turn

    // Then each update replaces what the step showed, and the step ends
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

  it.each<{ label: string; content: AgentToolContent[] | null }>([
    { label: "null content", content: null },
    { label: "empty content", content: [] },
    {
      label: "whitespace-only text",
      content: [{ type: "text", text: "   \n" }],
    },
  ])(
    "preserves prior tool output and diffs when a follow-up update carries $label",
    async ({ content }) => {
      // Given a tool call that already reported output and a diff
      const bridge = createFakeBridge()
      activeChannel = connectChannel(bridge.client).channel
      const { turn, setStatus } = startTurn()
      bridge.update({
        ...toolCall("t1", "Edit notes.txt"),
        toolKind: "edit",
        content: [
          { type: "text", text: "Replaced 1 block." },
          { type: "diff", path: "/tmp/notes.txt", oldText: "a", newText: "b" },
        ],
      })

      // When a follow-up completion update carries no displayable content
      bridge.update({
        kind: "tool_call_update",
        toolCallId: "t1",
        title: null,
        status: "completed",
        error: null,
        content,
      })
      bridge.endTurn({
        outcome: "completed",
        stopReason: "end_turn",
        usage: null,
      })
      await turn

      // Then the step keeps its output and diffs and ends without wiping them
      const step = {
        name: "Edit notes.txt",
        toolKind: "edit",
        callId: "t1",
        output: "Replaced 1 block.",
        diffs: [{ path: "/tmp/notes.txt", oldText: "a", newText: "b" }],
      }
      expect(setStatus.mock.calls).toEqual([
        [AIOperationStatus.UsingAgentTools, step],
        [AIOperationStatus.UsingAgentTools, { ...step, ended: true }],
        [AIOperationStatus.GeneratingResponse, { transient: true }],
        [null],
      ])
    },
  )

  it.each([
    ["completed", null, { ended: true }],
    ["failed", "ENOENT", { failed: "ENOENT" }],
  ] as const)(
    "waits for parallel agent tools to finish before transitioning to GeneratingResponse when the first %s",
    async (firstStatus, firstError, firstOutcome) => {
      // Given two concurrent agent tools running in parallel
      const bridge = createFakeBridge()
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

      // When t1 settles while t2 is still running, streams progress, and finishes later
      bridge.update({
        kind: "tool_call_update",
        toolCallId: "t1",
        title: null,
        status: firstStatus,
        error: firstError,
        content: null,
      })
      bridge.update({
        kind: "tool_call_update",
        toolCallId: "t2",
        title: null,
        status: "in_progress",
        error: null,
        content: [{ type: "text", text: "running..." }],
      })

      // Then UsingAgentTools remains active with no premature GeneratingResponse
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
      bridge.update({
        kind: "tool_call_update",
        toolCallId: "t2",
        title: null,
        status: "completed",
        error: null,
        content: null,
      })
      bridge.endTurn({
        outcome: "completed",
        stopReason: "end_turn",
        usage: null,
      })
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

  it("keeps a running QuestDB tool active while parallel tools and one-shot lookups settle", async () => {
    // Given two parallel QuestDB query tools
    const bridge = createFakeBridge()
    const { channel } = connectChannel(bridge.client)
    activeChannel = channel
    const { turn, setStatus } = startTurn()
    bridge.update({
      ...mcpToolCall("q1", "mcp.questdb_console.run_query"),
      status: "in_progress",
    })
    bridge.update({
      ...mcpToolCall("q2", "mcp.questdb_console.run_query"),
      status: "in_progress",
    })
    const query1 = channel.captureToolRequest(bridge.client, CONVERSATION_ID)
    const query2 = channel.captureToolRequest(bridge.client, CONVERSATION_ID)
    const reportQuery1 =
      query1?.stopped === false ? query1.setStatus : undefined
    const reportQuery2 =
      query2?.stopped === false ? query2.setStatus : undefined
    reportQuery1?.(AIOperationStatus.RunningQuery, { content: "SELECT 1" })
    reportQuery2?.(AIOperationStatus.RunningQuery, { content: "SELECT 2" })

    // When q1 finishes and an already-completed lookup is reported while q2 still runs
    reportQuery1?.(AIOperationStatus.RunningQuery, {
      content: "SELECT 1",
      ended: true,
    })
    bridge.update({
      kind: "tool_call_update",
      toolCallId: "q1",
      title: null,
      status: "completed",
      error: null,
      content: null,
    })
    bridge.update({
      ...toolCall("lookup-1", "tool_search 'questdb_console'"),
      status: "completed",
    })

    // Then neither GeneratingResponse nor LoadingTools interrupts q2
    const callId1 = setStatus.mock.calls[2]?.[1]?.callId
    const callId2 = setStatus.mock.calls[3]?.[1]?.callId
    expect(callId1).toBeTypeOf("string")
    expect(callId2).toBeTypeOf("string")
    const beforeQ2Completes = [
      [AIOperationStatus.RunningQuery, { transient: true, callId: "q1" }],
      [AIOperationStatus.RunningQuery, { transient: true, callId: "q2" }],
      [
        AIOperationStatus.RunningQuery,
        { content: "SELECT 1", callId: callId1 },
      ],
      [
        AIOperationStatus.RunningQuery,
        { content: "SELECT 2", callId: callId2 },
      ],
      [
        AIOperationStatus.RunningQuery,
        { content: "SELECT 1", callId: callId1, ended: true },
      ],
      [
        AIOperationStatus.RunningQuery,
        { transient: true, callId: "q1", ended: true },
      ],
    ]
    expect(setStatus.mock.calls).toEqual(beforeQ2Completes)

    // When q2 completes and the turn ends
    reportQuery2?.(AIOperationStatus.RunningQuery, {
      content: "SELECT 2",
      ended: true,
    })
    bridge.update({
      kind: "tool_call_update",
      toolCallId: "q2",
      title: null,
      status: "completed",
      error: null,
      content: null,
    })
    bridge.endTurn({
      outcome: "completed",
      stopReason: "end_turn",
      usage: null,
    })
    await turn

    // Then GeneratingResponse is emitted right after q2 finishes
    expect(setStatus.mock.calls).toEqual([
      ...beforeQ2Completes,
      [
        AIOperationStatus.RunningQuery,
        { content: "SELECT 2", callId: callId2, ended: true },
      ],
      [
        AIOperationStatus.RunningQuery,
        { transient: true, callId: "q2", ended: true },
      ],
      [AIOperationStatus.GeneratingResponse, { transient: true }],
      [null],
    ])
  })

  it("reports how full the agent's context gets, and returns the latest", async () => {
    // Given
    const bridge = createFakeBridge()
    activeChannel = connectChannel(bridge.client).channel
    const { turn, streaming } = startTurn()
    const onContextUsage = vi.fn()
    Object.assign(streaming, { onContextUsage })

    // When
    bridge.update({ kind: "usage", used: 1_000, size: 10_000 })
    bridge.update({ kind: "usage", used: 9_000, size: 10_000 })
    bridge.endTurn({
      outcome: "completed",
      stopReason: "end_turn",
      usage: null,
    })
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
    const bridge = createFakeBridge()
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
    bridge.endTurn({
      outcome: "completed",
      stopReason: "end_turn",
      usage: null,
    })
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

  it("reports a notice without inserting it into an ongoing reply", async () => {
    // Given
    const bridge = createFakeBridge()
    activeChannel = connectChannel(bridge.client).channel
    const { turn, streaming } = startTurn()

    // When
    bridge.update({ kind: "message_chunk", messageId: "m1", text: "Before." })
    bridge.update({
      kind: "notice",
      severity: "warning",
      title: "Rate limit close",
      description: null,
    })
    bridge.update({ kind: "message_chunk", messageId: "m1", text: " After." })
    bridge.endTurn({
      outcome: "completed",
      stopReason: "end_turn",
      usage: null,
    })
    const result = await turn

    // Then
    const reply = (result as { explanation: string }).explanation
    expect(reply).toBe("Before. After.")
    expect(streaming.onNotice).toHaveBeenCalledWith({
      severity: "warning",
      title: "Rate limit close",
      description: null,
    })
    expect(streaming.onTextChunk.mock.calls).toEqual([["Before."], [" After."]])
  })

  it("starts a new section after an answered question even when messageId is null", async () => {
    // Given a running turn whose ACP chunks omit messageId (null)
    const bridge = createFakeBridge()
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
    bridge.endTurn({
      outcome: "completed",
      stopReason: "end_turn",
      usage: null,
    })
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

  it("keeps the same non-null messageId merged across an answered question", async () => {
    // Given a running turn that opens a fenced block, asks a question, and resumes the same messageId
    const bridge = createFakeBridge()
    const { channel } = connectChannel(bridge.client)
    activeChannel = channel
    const { turn, streaming } = startTurn()
    const onQuestionRecord = vi.fn()
    Object.assign(streaming, { onQuestionRecord })

    // When the same non-null messageId continues after the answered question
    bridge.update({
      kind: "message_chunk",
      messageId: "reply",
      text: "```sql\nSELECT 42",
    })
    bridge.deliver({
      v: EXPECTED_MCP_VERSION,
      type: "agent_question",
      conversationId: CONVERSATION_ID,
      requestId: "q1",
      message: "Which style?",
      fields: [
        {
          id: "style",
          kind: "text",
          title: null,
          prompt: "Which style?",
          required: true,
        },
      ],
    })
    channel.answerQuestion("q1", { style: "compact" })
    bridge.update({
      kind: "message_chunk",
      messageId: "reply",
      text: "\n  + 1;\n```",
    })
    bridge.endTurn({
      outcome: "completed",
      stopReason: "end_turn",
      usage: null,
    })
    const result = await turn

    // Then the code block stays intact in one section before the question record
    const expectedQuestion = "Question: Which style?\nAnswer: compact"
    expect(result).toEqual({
      sql: null,
      explanation: `\`\`\`sql\nSELECT 42\n  + 1;\n\`\`\`\n\n${expectedQuestion}`,
    })
    expect(onQuestionRecord).toHaveBeenCalledOnce()
    expect(streaming.onTextChunk.mock.calls).toEqual([
      ["```sql\nSELECT 42"],
      ["\n  + 1;\n```"],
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
      const bridge = createFakeBridge()
      activeChannel = connectChannel(bridge.client, "gemini").channel
      const { turn } = startTurn()
      const write = (text: string) =>
        bridge.update({ kind: "message_chunk", messageId, text })
      const report = (status: "in_progress" | "completed") =>
        bridge.update({
          kind: "tool_call_update",
          toolCallId: "build",
          title: null,
          status,
          error: null,
          content: null,
        })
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
      bridge.endTurn({
        outcome: "completed",
        stopReason: "end_turn",
        usage: null,
      })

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
    const bridge = createFakeBridge()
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
    const bridge = createFakeBridge()
    activeChannel = connectChannel(bridge.client).channel

    // When
    const { turn, streaming } = startTurn()
    bridge.update({ kind: "thought_chunk", text: "\n\n" })
    bridge.update({ kind: "thought_chunk", text: "\n**Plan**" })
    bridge.update({ kind: "thought_chunk", text: "\n\nRead the schema." })
    bridge.update({ kind: "message_chunk", messageId: "m1", text: "Ok." })
    bridge.update({ kind: "thought_chunk", text: "\n\nNext step." })
    bridge.update(toolCall("lookup", "tool_search 'questdb_console'"))
    bridge.update({ kind: "thought_chunk", text: "\nNow I" })
    bridge.update({
      kind: "tool_call_update",
      toolCallId: "lookup",
      title: null,
      status: "completed",
      error: null,
      content: null,
    })
    bridge.update({ kind: "thought_chunk", text: " can answer." })
    bridge.endTurn({
      outcome: "completed",
      stopReason: "end_turn",
      usage: null,
    })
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
      const bridge = createFakeBridge()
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

  it("returns the query the agent last suggested, formatted, as the answer's SQL", async () => {
    // Given a running turn
    vi.stubGlobal("localStorage", { getItem: () => null })
    const bridge = createFakeBridge()
    const { channel } = connectChannel(bridge.client)
    activeChannel = channel
    const { turn } = startTurn()
    const call = channel.captureToolRequest(bridge.client, CONVERSATION_ID)
    const suggest = call?.stopped === false ? call.onSuggestedQuery : undefined

    // When the agent suggests a query, then a better one, and ends the turn
    suggest?.("SELECT * FROM trade")
    suggest?.("SELECT * FROM trades WHERE price > 1")
    bridge.update({
      kind: "message_chunk",
      messageId: "m1",
      text: "The table is trades.",
    })
    bridge.endTurn({
      outcome: "completed",
      stopReason: "end_turn",
      usage: null,
    })

    // Then the answer suggests the last one, laid out as Accept writes it
    await expect(turn).resolves.toEqual({
      sql: "SELECT *\nFROM trades\nWHERE price > 1;",
      explanation: "The table is trades.",
    })
  })

  it("sends a cancel to the bridge and resolves as aborted when the user stops the turn", async () => {
    // Given
    const bridge = createFakeBridge()
    activeChannel = connectChannel(bridge.client).channel
    const abort = new AbortController()

    // When
    const { turn } = startTurn(abort.signal)
    abort.abort()
    bridge.endTurn({
      outcome: "completed",
      stopReason: "cancelled",
      usage: null,
    })

    // Then
    await expect(turn).resolves.toMatchObject({ type: "aborted" })
    expect(bridge.sent[1]).toMatchObject({
      type: "agent_cancel",
      conversationId: CONVERSATION_ID,
    })
  })

  it("omits LOCAL_AGENT_TURN telemetry when cancelled before sending, and emits it when cancelled after sending", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000)

    // Given a sent turn T1 that is stopping and a follow-up T2 waiting on T1
    const bridge = createFakeBridge()
    activeChannel = connectChannel(bridge.client).channel
    const stopT1 = new AbortController()
    const t1 = startTurn(stopT1.signal)
    await vi.advanceTimersByTimeAsync(100)
    stopT1.abort()

    const stopT2 = new AbortController()
    const t2 = startTurn(stopT2.signal)
    let t2Settled = false
    void t2.turn.then(() => {
      t2Settled = true
    })
    await vi.advanceTimersByTimeAsync(200)

    // When T2 is cancelled before T1 settles, and an already-aborted turn is called
    stopT2.abort()
    await vi.advanceTimersByTimeAsync(0)
    const preAborted = new AbortController()
    preAborted.abort()
    const t3 = await startTurn(preAborted.signal).turn

    // Then both unsent turns settle immediately as aborted with no LOCAL_AGENT_TURN telemetry
    expect(t2Settled).toBe(true)
    await expect(t2.turn).resolves.toMatchObject({ type: "aborted" })
    expect(t3).toMatchObject({ type: "aborted" })
    expect(trackEventMock).not.toHaveBeenCalled()

    // When T1 finishes unwinding
    await vi.advanceTimersByTimeAsync(1_300)
    bridge.endTurn({
      outcome: "completed",
      stopReason: "cancelled",
      usage: null,
    })
    await expect(t1.turn).resolves.toMatchObject({ type: "aborted" })

    // Then only T1 (which actually sent a prompt) emits LOCAL_AGENT_TURN
    expect(
      bridge.sent.filter((msg) => msg.type === "agent_prompt"),
    ).toHaveLength(1)
    expect(trackEventMock.mock.calls).toEqual([
      [
        ConsoleEvent.LOCAL_AGENT_TURN,
        { agent: "claude", outcome: "cancelled", durationMs: 1_600 },
      ],
    ])
  })

  it("sends a message written right after Stop once the agent has ended the stopped turn", async () => {
    // Given
    const bridge = createFakeBridge()
    activeChannel = connectChannel(bridge.client).channel
    const abort = new AbortController()
    const stopped = startTurn(abort.signal)
    abort.abort()

    // When
    const next = startTurn()
    await Promise.resolve()

    // Then
    expect(bridge.sent.map((msg) => msg.type)).toEqual([
      "agent_prompt",
      "agent_cancel",
    ])

    // When
    bridge.endTurn({
      outcome: "completed",
      stopReason: "cancelled",
      usage: null,
    })
    await expect(stopped.turn).resolves.toMatchObject({ type: "aborted" })
    await vi.waitFor(() => expect(bridge.sent).toHaveLength(3))
    bridge.endTurn({
      outcome: "completed",
      stopReason: "end_turn",
      usage: null,
    })

    // Then
    expect(bridge.sent[2]).toMatchObject({ type: "agent_prompt" })
    await expect(next.turn).resolves.not.toMatchObject({ type: "aborted" })
  })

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
      const bridge = createFakeBridge()
      const { channel } = connectChannel(bridge.client)
      activeChannel = channel
      const { turn } = startTurn()

      // When the console releases the channel, as it does on disconnect
      unregisterLocalAgentChannel(channel)
      channel.dispose()
      activeChannel = replaced
        ? connectChannel(createFakeBridge().client).channel
        : null

      // Then
      await expect(turn).resolves.toEqual(expected)
      vi.unstubAllGlobals()
    },
  )

  it("clears the status when a turn fails before anything streamed", async () => {
    // Given
    const bridge = createFakeBridge()
    activeChannel = connectChannel(bridge.client).channel

    // When
    const { turn, setStatus } = startTurn()
    bridge.endTurn({ outcome: "failed", error: "Sign in to Claude Code" })

    // Then
    await expect(turn).resolves.toMatchObject({
      type: "unknown",
      message: "Sign in to Claude Code",
    })
    expect(setStatus).toHaveBeenLastCalledWith(null)
  })

  it("ignores the agent's work after the user stops and the end of an older turn", async () => {
    // Given
    const bridge = createFakeBridge()
    activeChannel = connectChannel(bridge.client).channel
    const abort = new AbortController()
    const { turn, setStatus, streaming } = startTurn(abort.signal)

    // When
    abort.abort()
    bridge.update(toolCall("t1", "pwd"))
    bridge.update({ kind: "message_chunk", messageId: "m1", text: "late" })
    bridge.endTurn(
      { outcome: "completed", stopReason: "end_turn", usage: null },
      "an-older-turn",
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
  })

  it("starts the same agent again when its connection is gone, and offers no command for a custom one", async () => {
    // Given channels the console no longer uses
    vi.stubGlobal("window", {
      location: { origin: "http://localhost:9000", pathname: "/" },
    })
    const staleChannel = (info: { id: string; label: string }) =>
      new LocalAgentChannel(createFakeBridge().client, {
        info: { ...info, cwd: "/tmp/workspace" },
        onNotebookRead: vi.fn(),
      })

    // When
    activeChannel = staleChannel({ id: "codex", label: "Codex" })
    const codex = await startTurn().turn
    activeChannel = staleChannel({ id: "custom", label: "My agent" })
    const custom = await startTurn().turn
    activeChannel = null

    // Then
    expect(codex).toEqual({
      type: "network",
      message:
        "Codex is not connected. Start it again, then accept the connection:",
      command: `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect http://localhost:9000 --agent codex --workspace "/tmp/workspace"`,
    })
    expect(custom).toEqual({
      type: "network",
      message:
        "My agent is not connected. Run the connect command you started it with again, in your terminal.",
    })
    vi.unstubAllGlobals()
  })

  it("gives the connect command for this console when no coding agent is connected", async () => {
    // Given
    vi.stubGlobal("window", {
      location: { origin: "http://localhost:9000", pathname: "/" },
    })

    // When
    const { turn } = startTurn()

    // Then
    await expect(turn).resolves.toEqual({
      type: "network",
      message:
        "Your agent is not connected. Start it, then accept the connection:",
      command: `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect http://localhost:9000`,
    })
    vi.unstubAllGlobals()
  })
})
