// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { createFakeAgentBridge } from "../../test/fakeAgentBridge"
import {
  AIOperationStatus,
  dropTransientTail,
  STEERED_ABORT_REASON,
  type OperationHistory,
} from "../../providers/AIStatusProvider"
import { mergeMessages } from "../../store/aiConversations"
import { EXPECTED_MCP_VERSION } from "../mcp/protocolVersion"
import type { AiAssistantSettings } from "../../providers/LocalStorageProvider/types"
import type { ConversationMessage } from "../../providers/AIConversationProvider/types"
import { createUserActionDigestState } from "../../providers/AIConversationProvider/userActionDigest"
import type { AgentPromptMessage } from "../localAgent/protocol"
import {
  LocalAgentChannel,
  registerLocalAgentChannel,
  unregisterLocalAgentChannel,
} from "../localAgent/localAgentChannel"
import { LOCAL_AGENT_MODEL } from "../localAgent/localAgentModel"
import {
  INCOMPLETE_REPLY_NOTE,
  priorConversationFor,
} from "../localAgent/priorConversation"
import type { StreamingCallback } from "./aiAssistant"
import { toApiMessages } from "./contextCompaction"
import {
  createChatFlowConfig,
  executeAIFlow,
  INTERRUPTED_TOOL_RESULT,
  type AIFlowCallbacks,
} from "./executeAIFlow"

vi.mock("../../modules/ConsoleEventTracker", () => ({
  trackEvent: () => Promise.resolve(),
}))

let finishTool: () => void = () => undefined
let toolRunning = false
let holdAnswer = false
let finishAnswer: () => void = () => undefined
let answerStreaming = false
let failFirstAttempt = false

// Like a provider whose tool does not listen to the abort signal: the call
// is made, the tool keeps running, and its result arrives after the stop.
vi.mock("./aiAssistant", async (importOriginal) => {
  const original = await importOriginal<typeof import("./aiAssistant")>()
  return {
    ...original,
    continueConversation: async ({
      setStatus,
      streaming,
      abortSignal,
    }: {
      setStatus: (status: AIOperationStatus) => void
      streaming: StreamingCallback
      abortSignal?: AbortSignal
    }) => {
      streaming.onBeforeStream?.()
      if (failFirstAttempt) {
        setStatus(AIOperationStatus.RetrievingTables)
        streaming.onTextChunk("Partial")
        streaming.onBeforeStream?.()
        streaming.onTextChunk("Done.")
        return { explanation: "Done.", sql: null }
      }
      streaming.onToolCall?.({
        id: "call-1",
        name: "get_tables",
        arguments: "{}",
      })
      toolRunning = true
      await new Promise<void>((resolve) => (finishTool = resolve))
      streaming.onToolResult?.({
        tool_call_id: "call-1",
        name: "get_tables",
        content: "trades",
      })
      streaming.onResponseStart?.()
      streaming.onTextChunk("Late answer")
      if (holdAnswer) {
        answerStreaming = true
        await new Promise<void>((resolve) => (finishAnswer = resolve))
      }
      return abortSignal?.aborted
        ? { type: "aborted" as const, message: "Operation was cancelled" }
        : { explanation: "Late answer", sql: null }
    },
  }
})

const settings: AiAssistantSettings = {
  modelValueFormat: 2,
  selectedModel: "openai:gpt-5",
  providers: {
    openai: {
      apiKey: "key",
      enabledModels: ["openai:gpt-5"],
      grantSchemaAccess: true,
    },
  },
}

// A conversation that applies the flow's writes like the provider does.
const conversation = () => {
  const messages: ConversationMessage[] = []
  const callbacks: AIFlowCallbacks = {
    addMessage: (message) => messages.push(message),
    updateMessage: (_conversationId, messageId, updates) => {
      const index = messages.findIndex((message) => message.id === messageId)
      if (index >= 0) messages[index] = { ...messages[index], ...updates }
    },
    removeMessages: (ids) => {
      for (const id of ids) {
        const index = messages.findIndex((message) => message.id === id)
        if (index >= 0) messages.splice(index, 1)
      }
    },
    setStatus: vi.fn(),
    setIsStreaming: vi.fn(),
    persistMessages: vi.fn(() => Promise.resolve()),
  }
  return { messages, callbacks }
}

const unansweredToolCalls = (messages: ConversationMessage[]) => {
  const answered = new Set(
    messages.flatMap((message) =>
      message.role === "tool" && message.tool_call_id
        ? [message.tool_call_id]
        : [],
    ),
  )
  return messages.flatMap((message) =>
    (message.tool_calls ?? [])
      .map((call) => call.id)
      .filter((id) => !answered.has(id)),
  )
}

afterEach(() => {
  finishTool()
  finishAnswer()
  toolRunning = false
  holdAnswer = false
  answerStreaming = false
  failFirstAttempt = false
})

const listTables = (callbacks: AIFlowCallbacks, abortSignal?: AbortSignal) =>
  executeAIFlow(
    createChatFlowConfig({
      conversationId: "c1",
      userMessage: "List the tables",
      conversationHistory: [],
      isFirstMessage: false,
      settings: { model: "openai:gpt-5", apiKey: "key" },
      aiAssistantSettings: settings,
      questClient: {} as never,
      hasSchemaAccess: true,
      abortSignal,
    }),
    callbacks,
  )

it("starts a retried answer over from the steps shown before its first attempt", async () => {
  // Given a first attempt that shows a tool step and text, then fails
  failFirstAttempt = true
  const setStatus = vi.fn<Parameters<AIFlowCallbacks["setStatus"]>, void>(
    // Like the provider: report the steps so far.
    (_status, _args, onUpdate) =>
      onUpdate?.([{ type: AIOperationStatus.Processing, timestamp: 1 }]),
  )

  // When
  await listTables({ ...conversation().callbacks, setStatus })

  // Then
  expect(setStatus).toHaveBeenCalledWith(
    AIOperationStatus.Processing,
    { truncateTo: 1 },
    expect.any(Function),
  )
})

describe("an answer stopped while a tool runs", () => {
  it.each([
    ["sends a message in its place", STEERED_ABORT_REASON],
    ["is stopped", undefined],
  ])(
    "leaves a transcript the provider accepts at once, and the status to the next answer, when the user %s",
    async (_case, reason) => {
      // Given
      const abort = new AbortController()
      const { messages, callbacks } = conversation()
      const flow = listTables(callbacks, abort.signal)
      // The call is on screen while the tool runs.
      await vi.waitFor(() => {
        expect(toolRunning).toBe(true)
        expect(unansweredToolCalls(messages)).toEqual(["call-1"])
      })

      // When
      abort.abort(reason)

      // Then
      expect(unansweredToolCalls(messages)).toEqual([])
      expect(messages).toContainEqual(
        expect.objectContaining({
          role: "tool",
          tool_call_id: "call-1",
          content: INTERRUPTED_TOOL_RESULT,
        }),
      )

      // When
      const stoppedTranscript = messages.map((message) => message.id)
      vi.mocked(callbacks.setStatus).mockClear()
      finishTool()
      await flow

      // Then
      expect(messages.map((message) => message.id)).toEqual(stoppedTranscript)
      expect(unansweredToolCalls(messages)).toEqual([])
      expect(callbacks.setStatus).not.toHaveBeenCalled()
    },
  )
})

describe("an answer stopped mid-stream after a tool call", () => {
  it.each([
    ["steered with Send now", STEERED_ABORT_REASON, "replaced"],
    ["stopped with Stop", undefined, "cancelled"],
  ] as const)(
    "marks anchor and follow-up message incomplete and replays cut-off note when %s",
    async (_label, reason, expectedInterrupted) => {
      // Given a multi-message API turn streaming partial text after a completed tool call
      holdAnswer = true
      const abort = new AbortController()
      const { messages, callbacks } = conversation()
      const flow = listTables(callbacks, abort.signal)
      await vi.waitFor(() => expect(toolRunning).toBe(true))
      finishTool()
      await vi.waitFor(() => expect(answerStreaming).toBe(true))

      // When the user interrupts the follow-up reply mid-stream
      abort.abort(reason)
      finishAnswer()
      await flow

      // Then both the turn anchor and follow-up assistant message are marked incomplete
      const assistantMessages = messages.filter(
        (message) => message.role === "assistant",
      )
      expect(assistantMessages).toHaveLength(2)
      const [anchor, followUp] = assistantMessages
      expect(anchor).toMatchObject({
        interrupted: expectedInterrupted,
        incomplete: true,
      })
      expect(followUp).toMatchObject({
        content: "Late answer",
        incomplete: true,
      })

      // And both API history and agent hand-over append the cut-off note
      expect(toApiMessages(messages).at(-1)?.content).toBe(
        `Late answer\n\n${INCOMPLETE_REPLY_NOTE}`,
      )
      expect(
        priorConversationFor(messages, "other-session", {
          canRead: true,
          canAccessSchema: true,
        }).text,
      ).toContain(`Assistant: Late answer\n${INCOMPLETE_REPLY_NOTE}`)
    },
  )
})

describe("an agent prompt the user stops before the agent answers", () => {
  let channel: LocalAgentChannel | null = null
  afterEach(() => {
    vi.useRealTimers()
    if (channel) {
      unregisterLocalAgentChannel(channel)
      channel.dispose()
    }
    channel = null
  })

  const connectAgent = () => {
    const bridge = createFakeAgentBridge()
    channel = new LocalAgentChannel(bridge.client, {
      info: { id: "claude", label: "Claude Code", cwd: "/tmp/workspace" },
      canRead: () => true,
      canAccessSchema: () => true,
      onNotebookRead: () => undefined,
    })
    registerLocalAgentChannel(channel)
    // The agent ran the prompt to its end, or until it saw the cancel. A
    // prompt stopped during setup ends without being dispatched.
    const end = (
      prompt: AgentPromptMessage,
      stopReason: string,
      dispatched = true,
    ) => {
      if (dispatched) bridge.update({ kind: "dispatched" }, prompt)
      bridge.endTurn(
        {
          outcome: "completed",
          stopReason,
          usage: null,
          ...(!dispatched && { dispatched }),
        },
        prompt,
      )
    }
    const text = (prompt: AgentPromptMessage) =>
      prompt.prompt.map((block) => (block.type === "text" ? block.text : ""))
    return { prompts: bridge.prompts, end, text }
  }

  // A chat with the agent, whose messages take the user's actions along.
  const chatWithAgent = () => {
    const actions = createUserActionDigestState()
    const { messages, callbacks } = conversation()
    callbacks.captureUserActionDigest = () => actions.capture()
    const edit = (cellId: string) =>
      actions.apply({ kind: "user_updated_cell", bufferId: 7, cellId })
    const send = (userMessage: string, abortSignal?: AbortSignal) =>
      executeAIFlow(
        createChatFlowConfig({
          conversationId: "c1",
          userMessage,
          conversationHistory: [...messages],
          isFirstMessage: false,
          settings: { model: LOCAL_AGENT_MODEL, apiKey: "" },
          localAgentChannel: channel,
          questClient: {} as never,
          hasSchemaAccess: true,
          abortSignal,
        }),
        callbacks,
      )
    return { messages, edit, send }
  }

  it.each([
    {
      agent: "ends it before the next prompt",
      endsBeforeNext: true,
      dispatched: true,
      editAfterStop: false,
      told: null,
    },
    {
      agent: "ends it once the next prompt is written",
      endsBeforeNext: false,
      dispatched: true,
      editAfterStop: false,
      told: null,
    },
    {
      agent: "ends it once the next prompt, written after an edit, is",
      endsBeforeNext: false,
      dispatched: true,
      editAfterStop: true,
      told: "cell-B",
    },
    {
      agent: "never runs it, and ends it once the next prompt is written",
      endsBeforeNext: false,
      dispatched: false,
      editAfterStop: false,
      told: "cell-A",
    },
  ])(
    "tells each action once when the agent $agent",
    async ({ endsBeforeNext, dispatched, editAfterStop, told }) => {
      // Given a cell edit the agent was not told about
      vi.useFakeTimers()
      const agent = connectAgent()
      const { messages, edit, send } = chatWithAgent()
      edit("cell-A")
      const abort = new AbortController()
      const stopped = send("First", abort.signal)
      await vi.waitFor(() => expect(agent.prompts()).toHaveLength(1))
      const [first] = agent.prompts()

      // When the user stops the prompt and sends the next one, and the agent
      // ends the stopped prompt before or after that
      abort.abort()
      if (editAfterStop) edit("cell-B")
      if (endsBeforeNext) agent.end(first, "cancelled", dispatched)
      const next = send("Second")
      if (!endsBeforeNext) agent.end(first, "cancelled", dispatched)
      await vi.waitFor(() => expect(agent.prompts()).toHaveLength(2))
      const [, second] = agent.prompts()
      agent.end(second, "end_turn")
      await Promise.all([stopped, next])

      // Then the next prompt tells only what the agent was not told, with the
      // message it did not get, and the chat keeps the prompt the user sent
      const nextPrompt = told
        ? `<user_events since_last_turn="true">\n  edited: [${told}]\n</user_events>\n\nSecond`
        : "Second"
      const handedOver = [
        "<earlier_conversation>",
        "Earlier messages in this chat that did not reach you, oldest first:",
        "User: First",
        "</earlier_conversation>\n\n",
      ].join("\n")
      expect(agent.text(first).join("")).toContain("edited: [cell-A]")
      expect(agent.text(second)).toEqual([
        dispatched ? nextPrompt : handedOver + nextPrompt,
      ])
      expect(
        messages.findLast((message) => message.displayUserMessage === "Second")
          ?.content,
      ).toBe(nextPrompt)
    },
  )

  it("settles a stopped follow-up before the agent ends the turn it waits for, and keeps the user's action for the next message", async () => {
    // Given a stopped prompt that the agent may not have, and a follow-up that
    // waits for its end
    vi.useFakeTimers()
    const agent = connectAgent()
    const { edit, send } = chatWithAgent()
    edit("cell-A")
    const abortFirst = new AbortController()
    const first = send("First", abortFirst.signal)
    await vi.waitFor(() => expect(agent.prompts()).toHaveLength(1))
    abortFirst.abort(STEERED_ABORT_REASON)
    const abortFollowUp = new AbortController()
    const followUp = send("Second", abortFollowUp.signal)
    await vi.advanceTimersByTimeAsync(200)

    // When the user stops the follow-up too
    abortFollowUp.abort()

    // Then it settles at once, unsent
    await expect(followUp).resolves.toEqual({
      success: false,
      error: "Operation has been cancelled",
    })
    expect(agent.prompts()).toHaveLength(1)

    // When the agent ends the stopped prompt without having got it
    const third = send("Third")
    agent.end(agent.prompts()[0], "cancelled", false)
    await first
    await vi.waitFor(() => expect(agent.prompts()).toHaveLength(2))

    // Then the next message tells the action
    const [, next] = agent.prompts()
    expect(agent.text(next).join("")).toContain("edited: [cell-A]")
    agent.end(next, "end_turn")
    await third
  })
})

describe("published operationHistory snapshot immutability", () => {
  let channel: LocalAgentChannel | null = null
  afterEach(() => {
    vi.useRealTimers()
    if (channel) {
      unregisterLocalAgentChannel(channel)
      channel.dispose()
    }
    channel = null
  })

  it.each<{
    mutation: string
    agentId?: string
    beforeSnapshot: (
      bridge: ReturnType<typeof createFakeAgentBridge>,
      activeChannel: LocalAgentChannel,
    ) => void
    afterSnapshot: (
      bridge: ReturnType<typeof createFakeAgentBridge>,
      activeChannel: LocalAgentChannel,
    ) => void
  }>([
    {
      mutation: "a later text chunk extends contentSlices",
      beforeSnapshot: (bridge) => {
        bridge.update({
          kind: "message_chunk",
          messageId: "m1",
          text: "First part ",
        })
      },
      afterSnapshot: (bridge) => {
        bridge.update({
          kind: "message_chunk",
          messageId: "m1",
          text: "second part.",
        })
      },
    },
    {
      mutation: "a later thinking chunk appends content",
      beforeSnapshot: (bridge) => {
        bridge.update({ kind: "thought_chunk", text: "Checking schema" })
      },
      afterSnapshot: (bridge) => {
        bridge.update({ kind: "thought_chunk", text: " and indexes." })
      },
    },
    {
      mutation: "a question record closes an open thinking step with endedAt",
      beforeSnapshot: (bridge) => {
        bridge.update({ kind: "thought_chunk", text: "Need a table name" })
      },
      afterSnapshot: (bridge, activeChannel) => {
        bridge.deliver({
          v: EXPECTED_MCP_VERSION,
          type: "agent_question",
          conversationId: "c1",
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
        activeChannel.answerQuestion("q1", { table: "trades" })
      },
    },
    {
      mutation: "retracting an earlier question shifts contentSlices",
      beforeSnapshot: (bridge, activeChannel) => {
        bridge.update({
          kind: "message_chunk",
          messageId: null,
          text: "Before",
        })
        bridge.deliver({
          v: EXPECTED_MCP_VERSION,
          type: "agent_question",
          conversationId: "c1",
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
        activeChannel.answerQuestion("q1", { table: "trades" })
        bridge.update({ kind: "message_chunk", messageId: null, text: "After" })
      },
      afterSnapshot: (bridge) => {
        bridge.deliver({
          v: EXPECTED_MCP_VERSION,
          type: "agent_question",
          conversationId: "c1",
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
      },
    },
    {
      mutation: "an interrupted retry materializes contentSlices into content",
      agentId: "gemini",
      beforeSnapshot: (bridge) => {
        bridge.update({
          kind: "message_chunk",
          messageId: null,
          text: "Partial draft",
        })
      },
      afterSnapshot: (bridge) => {
        bridge.update({
          kind: "message_chunk",
          messageId: "gemini-retry-1",
          text: "Final answer.",
        })
      },
    },
  ])(
    "keeps previously published operationHistory snapshots immutable when $mutation",
    async ({ agentId = "claude", beforeSnapshot, afterSnapshot }) => {
      // Given a streaming local-agent turn backed by stateful status entries
      vi.useFakeTimers()
      const bridge = createFakeAgentBridge()
      channel = new LocalAgentChannel(bridge.client, {
        info: { id: agentId, label: "Agent", cwd: "/tmp/workspace" },
        canRead: () => true,
        canAccessSchema: () => true,
        onNotebookRead: () => undefined,
      })
      registerLocalAgentChannel(channel)
      const { messages, callbacks } = conversation()
      let steps: OperationHistory = []
      callbacks.setStatus = (nextStatus, args, onUpdate) => {
        if (nextStatus === null) return
        const settled = dropTransientTail(steps)
        const last = settled.at(-1)
        const isDuplicate =
          !!last &&
          last.endedAt === undefined &&
          last.type === nextStatus &&
          JSON.stringify(last.args ?? null) === JSON.stringify(args ?? null)
        steps = isDuplicate
          ? settled
          : [...settled, { type: nextStatus, args, timestamp: Date.now() }]
        onUpdate?.([...steps])
      }

      const flow = executeAIFlow(
        createChatFlowConfig({
          conversationId: "c1",
          userMessage: "Run check",
          conversationHistory: [],
          isFirstMessage: true,
          settings: { model: LOCAL_AGENT_MODEL, apiKey: "" },
          localAgentChannel: channel,
          questClient: {} as never,
          hasSchemaAccess: true,
        }),
        callbacks,
      )
      await vi.waitFor(() => expect(bridge.prompts()).toHaveLength(1))
      bridge.update({ kind: "dispatched" })
      beforeSnapshot(bridge, channel)
      vi.advanceTimersByTime(50)

      // When a mid-stream save snapshots the published messages, then later
      // chunks mutate live operationHistory and another tab appends a turn
      const baseSnapshot = [...messages]
      const savedInIndexedDb = structuredClone(baseSnapshot)
      afterSnapshot(bridge, channel)
      vi.advanceTimersByTime(50)
      bridge.endTurn()
      await flow

      // Then the earlier published snapshot stayed intact and merges cleanly
      expect(baseSnapshot).toEqual(savedInIndexedDb)
      const otherTabTurn: ConversationMessage = {
        id: "other-tab-user",
        role: "user",
        content: "Concurrent edit from tab 2",
        timestamp: Date.now(),
      }
      const merged = mergeMessages(baseSnapshot, messages, [
        ...savedInIndexedDb,
        otherTabTurn,
      ])
      expect(merged).toEqual([...messages, otherTabTurn])
    },
  )
})
