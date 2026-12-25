// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { STEERED_ABORT_REASON } from "../../providers/AIStatusProvider"
import type { AiAssistantSettings } from "../../providers/LocalStorageProvider/types"
import type { ConversationMessage } from "../../providers/AIConversationProvider/types"
import { createUserActionDigestState } from "../../providers/AIConversationProvider/userActionDigest"
import type { MCPBridgeClient } from "../mcp/MCPBridgeClient"
import { EXPECTED_MCP_VERSION } from "../mcp/protocolVersion"
import type {
  AgentInboundMessage,
  AgentOutboundMessage,
  AgentPromptMessage,
} from "../localAgent/protocol"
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
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"
import {
  createChatFlowConfig,
  executeAIFlow,
  INTERRUPTED_TOOL_RESULT,
  type AIFlowCallbacks,
} from "./executeAIFlow"

const trackEventMock = vi.hoisted(() =>
  vi.fn<[string, Record<string, unknown>?], Promise<void>>(() =>
    Promise.resolve(),
  ),
)

vi.mock("../../modules/ConsoleEventTracker", () => ({
  trackEvent: trackEventMock,
}))

let finishTool: () => void = () => undefined
let toolRunning = false
let holdAnswer = false
let finishAnswer: () => void = () => undefined
let answerStreaming = false

// Like a provider whose tool does not listen to the abort signal: the call
// is made, the tool keeps running, and its result arrives after the stop.
vi.mock("./aiAssistant", async (importOriginal) => {
  const original = await importOriginal<typeof import("./aiAssistant")>()
  return {
    ...original,
    continueConversation: async ({
      streaming,
      abortSignal,
    }: {
      streaming: StreamingCallback
      abortSignal?: AbortSignal
    }) => {
      streaming.onBeforeStream?.()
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
  trackEventMock.mockClear()
})

describe("an answer stopped while a tool runs", () => {
  it.each([
    ["sends a message in its place", STEERED_ABORT_REASON],
    ["is stopped", undefined],
  ])(
    "leaves a transcript the provider accepts at once when the user %s",
    async (_case, reason) => {
      // Given
      const abort = new AbortController()
      const { messages, callbacks } = conversation()
      const flow = executeAIFlow(
        createChatFlowConfig({
          conversationId: "c1",
          userMessage: "List the tables",
          conversationHistory: [],
          isFirstMessage: false,
          settings: { model: "openai:gpt-5", apiKey: "key" },
          aiAssistantSettings: settings,
          questClient: {} as never,
          hasSchemaAccess: true,
          abortSignal: abort.signal,
        }),
        callbacks,
      )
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
      finishTool()
      await flow

      // Then
      expect(messages.map((message) => message.id)).toEqual(stoppedTranscript)
      expect(unansweredToolCalls(messages)).toEqual([])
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
      const flow = executeAIFlow(
        createChatFlowConfig({
          conversationId: "c1",
          userMessage: "List the tables",
          conversationHistory: [],
          isFirstMessage: false,
          settings: { model: "openai:gpt-5", apiKey: "key" },
          aiAssistantSettings: settings,
          questClient: {} as never,
          hasSchemaAccess: true,
          abortSignal: abort.signal,
        }),
        callbacks,
      )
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
    const prompts: AgentPromptMessage[] = []
    let deliver: (msg: AgentOutboundMessage) => void = () => undefined
    const client = {
      canSendAgentMessage: () => true,
      on: (_event: "agentMessage", handler: typeof deliver) => {
        deliver = handler
        return () => undefined
      },
      sendAgentMessage: (msg: AgentInboundMessage) => {
        if (msg.type === "agent_prompt") prompts.push(msg)
        return true
      },
    } as unknown as MCPBridgeClient
    channel = new LocalAgentChannel(client, {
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
      if (dispatched)
        deliver({
          v: EXPECTED_MCP_VERSION,
          type: "agent_update",
          conversationId: prompt.conversationId,
          turnId: prompt.turnId,
          update: { kind: "dispatched" },
        })
      deliver({
        v: EXPECTED_MCP_VERSION,
        type: "agent_turn_end",
        conversationId: prompt.conversationId,
        turnId: prompt.turnId,
        result: {
          outcome: "completed",
          stopReason,
          usage: null,
          ...(!dispatched && { dispatched: false }),
        },
      } as AgentOutboundMessage)
    }
    // The bridge refuses a prompt while the agent still runs a stopped turn.
    const refuse = (prompt: AgentPromptMessage) =>
      deliver({
        v: EXPECTED_MCP_VERSION,
        type: "agent_turn_end",
        conversationId: prompt.conversationId,
        turnId: prompt.turnId,
        result: { outcome: "failed", error: "A turn is still running." },
      } as AgentOutboundMessage)
    const text = (prompt: AgentPromptMessage) =>
      prompt.prompt.map((block) => (block.type === "text" ? block.text : ""))
    return { prompts, end, refuse, text }
  }

  it.each([
    {
      agent: "ends it before the next prompt",
      ends: "before the next prompt",
      dispatched: true,
      editAfterStop: false,
      told: null,
    },
    {
      agent: "ends it once the next prompt is written",
      ends: "with the next prompt",
      dispatched: true,
      editAfterStop: false,
      told: null,
    },
    {
      agent: "ends it once the next prompt, written after an edit, is",
      ends: "with the next prompt",
      dispatched: true,
      editAfterStop: true,
      told: "cell-B",
    },
    {
      agent: "never runs it, and ends it once the next prompt is written",
      ends: "with the next prompt",
      dispatched: false,
      editAfterStop: false,
      told: "cell-A",
      undelivered: ["First"],
    },
    {
      agent: "ends it after the Stop grace, before the next prompt",
      ends: "after the grace, before the next prompt",
      dispatched: true,
      editAfterStop: false,
      told: null,
    },
    {
      agent: "ends it after the Stop grace and the user resends",
      ends: "after the grace, refusing the next prompt",
      dispatched: true,
      editAfterStop: false,
      told: null,
      undelivered: ["Second"],
    },
    {
      agent: "ends it after the Stop grace and the user resends after an edit",
      ends: "after the grace, refusing the next prompt",
      dispatched: true,
      editAfterStop: true,
      told: "cell-B",
      undelivered: ["Second"],
    },
    {
      agent: "never runs it, ends it after the Stop grace and the user resends",
      ends: "after the grace, refusing the next prompt",
      dispatched: false,
      editAfterStop: false,
      told: "cell-A",
      undelivered: ["First", "Second"],
    },
  ])(
    "tells each action once when the agent $agent",
    async ({ ends, dispatched, editAfterStop, told, undelivered = [] }) => {
      // Given a cell edit the agent was not told about
      vi.useFakeTimers()
      const agent = connectAgent()
      const actions = createUserActionDigestState()
      actions.apply({
        kind: "user_updated_cell",
        bufferId: 7,
        cellId: "cell-A",
      })
      const { messages, callbacks } = conversation()
      callbacks.captureUserActionDigest = () => actions.capture()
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
      const abort = new AbortController()
      const stopped = send("First", abort.signal)
      await vi.waitFor(() => expect(agent.prompts).toHaveLength(1))

      // When the user stops the prompt and sends the next one, and the agent
      // ends the stopped prompt before or after that, within the local Stop
      // grace (5 s) or after it
      abort.abort()
      if (editAfterStop) {
        actions.apply({
          kind: "user_updated_cell",
          bufferId: 7,
          cellId: "cell-B",
        })
      }
      if (ends === "after the grace, before the next prompt") {
        await vi.advanceTimersByTimeAsync(6_000)
      }
      if (ends.endsWith("before the next prompt")) {
        agent.end(agent.prompts[0], "cancelled", dispatched)
      }
      let next = send("Second")
      if (ends === "with the next prompt") {
        agent.end(agent.prompts[0], "cancelled", dispatched)
      }
      if (ends === "after the grace, refusing the next prompt") {
        // The grace ends, the next prompt goes out, and the bridge refuses
        // it: the agent still runs the stopped prompt, which it ends later.
        await vi.advanceTimersByTimeAsync(5_000)
        expect(agent.prompts).toHaveLength(2)
        agent.refuse(agent.prompts[1])
        expect((await next).error).toMatch(/still stopping/)
        await vi.advanceTimersByTimeAsync(1_000)
        agent.end(agent.prompts[0], "cancelled", dispatched)
        next = send("Second")
      }
      const promptCount =
        ends === "after the grace, refusing the next prompt" ? 3 : 2
      await vi.waitFor(() => expect(agent.prompts).toHaveLength(promptCount))
      const nextPromptSent = agent.prompts[promptCount - 1]
      agent.end(nextPromptSent, "end_turn")
      await Promise.all([stopped, next])

      // Then the next prompt tells only what the agent was not told, with the
      // messages it did not get, and the chat keeps the prompt the user sent
      const nextPrompt = told
        ? `<user_events since_last_turn="true">\n  edited: [${told}]\n</user_events>\n\nSecond`
        : "Second"
      expect(agent.text(agent.prompts[0]).join("")).toContain(
        "edited: [cell-A]",
      )
      const handedOver = [
        "<earlier_conversation>",
        "Earlier messages in this chat that did not reach you, oldest first:",
        ...undelivered.map((message) => `User: ${message}`),
        "</earlier_conversation>\n\n",
      ].join("\n")
      expect(agent.text(nextPromptSent)).toEqual([
        undelivered.length ? handedOver + nextPrompt : nextPrompt,
      ])
      expect(
        messages.findLast((message) => message.displayUserMessage === "Second")
          ?.content,
      ).toBe(nextPrompt)
    },
  )

  it.each([
    {
      path: "waiting on an earlier user-action digest",
      withPendingDigest: true,
    },
    {
      path: "waiting on the previous turn to stop",
      withPendingDigest: false,
    },
  ])(
    "settles a cancelled follow-up immediately without LOCAL_AGENT_TURN telemetry when $path",
    async ({ withPendingDigest }) => {
      // Given a stopped local-agent turn T1 still unwinding within its 5 s cancel grace
      vi.useFakeTimers()
      vi.setSystemTime(1_000)
      const agent = connectAgent()
      const actions = createUserActionDigestState()
      if (withPendingDigest) {
        actions.apply({
          kind: "user_updated_cell",
          bufferId: 7,
          cellId: "cell-A",
        })
      }
      const { messages, callbacks } = conversation()
      if (withPendingDigest) {
        callbacks.captureUserActionDigest = () => actions.capture()
      }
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

      const localAgentTurnCalls = () =>
        trackEventMock.mock.calls.filter(
          ([event]) => event === ConsoleEvent.LOCAL_AGENT_TURN,
        )

      const abortT1 = new AbortController()
      const t1 = send("First", abortT1.signal)
      await vi.advanceTimersByTimeAsync(0)
      expect(agent.prompts).toHaveLength(1)

      await vi.advanceTimersByTimeAsync(100)
      abortT1.abort(STEERED_ABORT_REASON)

      const abortT2 = new AbortController()
      const t2 = send("Second", abortT2.signal)
      let t2Settled = false
      void t2.then(() => {
        t2Settled = true
      })
      await vi.advanceTimersByTimeAsync(200)
      expect(t2Settled).toBe(false)

      // When the user cancels T2 before T1 finishes unwinding
      abortT2.abort()
      await vi.advanceTimersByTimeAsync(0)

      // Then T2 settles immediately without waiting for T1's grace,
      // sends no prompt, and emits no LOCAL_AGENT_TURN telemetry
      expect(t2Settled).toBe(true)
      await expect(t2).resolves.toEqual({
        success: false,
        error: "Operation has been cancelled",
      })
      expect(agent.prompts).toHaveLength(1)
      expect(localAgentTurnCalls()).toEqual([])

      // When T3 queues while T1 is still unwinding and T1 then ends undelivered
      const abortT3 = new AbortController()
      const removeT3Abort = vi.spyOn(abortT3.signal, "removeEventListener")
      const t3 = send("Third", abortT3.signal)
      await vi.advanceTimersByTimeAsync(1_000)
      agent.end(agent.prompts[0], "cancelled", false)
      await t1
      await vi.advanceTimersByTimeAsync(0)

      // Then T3 cleans up its wait listener, carries any undelivered digest, and runs
      expect(removeT3Abort).toHaveBeenCalledWith("abort", expect.any(Function))
      expect(agent.prompts).toHaveLength(2)
      if (withPendingDigest) {
        expect(agent.text(agent.prompts[1]).join("")).toContain(
          "edited: [cell-A]",
        )
      }
      await vi.advanceTimersByTimeAsync(200)
      agent.end(agent.prompts[1], "end_turn")
      await t3

      // And LOCAL_AGENT_TURN records only T1 and T3 with their own bridge durations
      expect(localAgentTurnCalls()).toEqual([
        [
          ConsoleEvent.LOCAL_AGENT_TURN,
          { agent: "claude", outcome: "cancelled", durationMs: 1_300 },
        ],
        [
          ConsoleEvent.LOCAL_AGENT_TURN,
          { agent: "claude", outcome: "end_turn", durationMs: 200 },
        ],
      ])
    },
  )
})
