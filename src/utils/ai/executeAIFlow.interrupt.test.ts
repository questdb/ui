// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { STEERED_ABORT_REASON } from "../../providers/AIStatusProvider"
import type { AiAssistantSettings } from "../../providers/LocalStorageProvider/types"
import type { ConversationMessage } from "../../providers/AIConversationProvider/types"
import { createUserActionDigestState } from "../../providers/AIConversationProvider/userActionDigest"
import type { MCPBridgeClient } from "../mcp/MCPBridgeClient"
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
import type { StreamingCallback } from "./aiAssistant"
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
  toolRunning = false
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

describe("an agent prompt the user stops before the agent answers", () => {
  let channel: LocalAgentChannel | null = null
  afterEach(() => {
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
    ) =>
      deliver({
        v: "0.6.0",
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
    const text = (prompt: AgentPromptMessage) =>
      prompt.prompt.map((block) => (block.type === "text" ? block.text : ""))
    return { prompts, end, text }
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
      // ends the stopped prompt before or after that
      abort.abort()
      if (editAfterStop) {
        actions.apply({
          kind: "user_updated_cell",
          bufferId: 7,
          cellId: "cell-B",
        })
      }
      if (endsBeforeNext) agent.end(agent.prompts[0], "cancelled", dispatched)
      const next = send("Second")
      if (!endsBeforeNext) agent.end(agent.prompts[0], "cancelled", dispatched)
      await vi.waitFor(() => expect(agent.prompts).toHaveLength(2))
      agent.end(agent.prompts[1], "end_turn")
      await Promise.all([stopped, next])

      // Then the next prompt tells only what the agent was not told, and the
      // chat keeps the prompt the agent got
      const nextPrompt = told
        ? `<user_events since_last_turn="true">\n  edited: [${told}]\n</user_events>\n\nSecond`
        : "Second"
      expect(agent.text(agent.prompts[0]).join("")).toContain(
        "edited: [cell-A]",
      )
      expect(agent.text(agent.prompts[1])).toEqual([nextPrompt])
      expect(
        messages.find((message) => message.displayUserMessage === "Second")
          ?.content,
      ).toBe(nextPrompt)
    },
  )
})
