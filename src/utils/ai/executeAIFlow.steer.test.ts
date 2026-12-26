import { afterEach, describe, expect, it, vi } from "vitest"
import type { MCPBridgeClient } from "../mcp/MCPBridgeClient"
import { EXPECTED_MCP_VERSION } from "../mcp/protocolVersion"
import type {
  AgentInboundMessage,
  AgentOutboundMessage,
} from "../localAgent/protocol"
import {
  LocalAgentChannel,
  registerLocalAgentChannel,
  unregisterLocalAgentChannel,
} from "../localAgent/localAgentChannel"
import { LOCAL_AGENT_MODEL } from "../localAgent/localAgentModel"
import { STEERED_ABORT_REASON } from "../../providers/AIStatusProvider"
import {
  createChatFlowConfig,
  executeAIFlow,
  type AIFlowCallbacks,
} from "./executeAIFlow"

vi.mock("../../modules/ConsoleEventTracker", () => ({
  trackEvent: () => Promise.resolve(),
}))

const CONVERSATION_ID = "conversation-1"

const connectAgent = () => {
  const sent: AgentInboundMessage[] = []
  let deliver: (msg: AgentOutboundMessage) => void = () => undefined
  const client = {
    canSendAgentMessage: () => true,
    on: (_event: "agentMessage", handler: typeof deliver) => {
      deliver = handler
      return () => undefined
    },
    sendAgentMessage: (msg: AgentInboundMessage) => {
      sent.push(msg)
      return true
    },
  } as unknown as MCPBridgeClient
  const channel = new LocalAgentChannel(client, {
    info: { id: "claude", label: "Claude Code", cwd: "/tmp/workspace" },
    onNotebookRead: vi.fn(),
  })
  registerLocalAgentChannel(channel)
  const endTurn = (conversationId: string, stopReason = "cancelled") => {
    const prompt = sent.findLast(
      (msg) =>
        msg.type === "agent_prompt" && msg.conversationId === conversationId,
    )
    const turn = {
      v: EXPECTED_MCP_VERSION,
      conversationId,
      turnId: prompt?.type === "agent_prompt" ? prompt.turnId : "none",
    }
    deliver({ ...turn, type: "agent_update", update: { kind: "dispatched" } })
    deliver({
      ...turn,
      type: "agent_turn_end",
      result: { outcome: "completed", stopReason, usage: null },
    })
  }
  // The chat's session opens on the second of two models with one name.
  const openSession = () => {
    const choices = ["anthropic/opus", "bedrock/opus"].map((value) => ({
      value,
      name: "Claude",
      description: null,
      group: null,
    }))
    const config = {
      model: { id: "model", current: "bedrock/opus", choices },
      effort: null,
    }
    deliver({
      v: EXPECTED_MCP_VERSION,
      type: "agent_status",
      state: "ready",
      config,
      error: null,
      conversationConfigs: { [CONVERSATION_ID]: config },
    })
  }
  return {
    channel,
    endTurn,
    endStoppedTurn: () => endTurn(CONVERSATION_ID),
    openSession,
  }
}

const startFlow = (
  abort: AbortController,
  conversationId = CONVERSATION_ID,
) => {
  const callbacks = {
    addMessage: vi.fn<Parameters<AIFlowCallbacks["addMessage"]>, void>(),
    updateMessage: vi.fn<Parameters<AIFlowCallbacks["updateMessage"]>, void>(),
    markReceived: vi.fn<
      Parameters<NonNullable<AIFlowCallbacks["markReceived"]>>,
      void
    >(),
    setStatus: vi.fn(),
    setIsStreaming: vi.fn(),
    persistMessages: vi.fn(() => Promise.resolve()),
  }
  const flow = executeAIFlow(
    createChatFlowConfig({
      conversationId,
      userMessage: "Show the latest trades",
      conversationHistory: [],
      isFirstMessage: false,
      settings: { model: LOCAL_AGENT_MODEL, apiKey: "" },
      localAgentChannel: channel,
      questClient: {} as never,
      hasSchemaAccess: false,
      abortSignal: abort.signal,
    }),
    callbacks,
  )
  return { flow, callbacks }
}

let channel: LocalAgentChannel | null = null

afterEach(() => {
  if (channel) unregisterLocalAgentChannel(channel)
  channel = null
})

describe("an answer replaced by a new message", () => {
  it("shows no error on an answer the user replaced with a new message", async () => {
    // Given
    const agent = connectAgent()
    channel = agent.channel
    const abort = new AbortController()
    const { flow, callbacks } = startFlow(abort)

    // When
    abort.abort(STEERED_ABORT_REASON)
    agent.endStoppedTurn()
    await flow

    // Then
    const updates = callbacks.updateMessage.mock.calls.map(
      (call) => (call as unknown[])[2] as { error?: string },
    )
    expect(updates.some((update) => update.error !== undefined)).toBe(false)
    expect(updates).toContainEqual({
      interrupted: "replaced",
      incomplete: true,
    })
  })

  it("leaves the status and streaming state to a newer answer when a stopped one ends after it started", async () => {
    // Given an answer the user stopped, and a new one sent before it ended
    const agent = connectAgent()
    channel = agent.channel
    const stopped = new AbortController()
    const first = startFlow(stopped)
    stopped.abort()
    expect(first.callbacks.setIsStreaming.mock.calls).toEqual([[false]])
    first.callbacks.setIsStreaming.mockClear()
    const second = startFlow(new AbortController())

    // When the stopped answer ends
    agent.endStoppedTurn()
    await first.flow

    // Then
    expect(first.callbacks.setIsStreaming).not.toHaveBeenCalledWith(false)
    expect(first.callbacks.setStatus).not.toHaveBeenCalledWith(null)
    expect(second.callbacks.setStatus).toHaveBeenCalled()
  })

  it("saves Stop immediately and ignores a delayed terminal notice after a newer turn", async () => {
    const agent = connectAgent()
    channel = agent.channel
    const abort = new AbortController()
    const first = startFlow(abort)
    abort.abort()
    expect(first.callbacks.setIsStreaming.mock.calls).toEqual([[false]])
    expect(first.callbacks.persistMessages.mock.calls).toEqual([
      [CONVERSATION_ID],
    ])
    const savedChanges = first.callbacks.updateMessage.mock.calls.length
    const second = startFlow(new AbortController(), "conversation-2")
    agent.endTurn("conversation-2", "end_turn")
    await second.flow
    expect(second.callbacks.setIsStreaming).toHaveBeenLastCalledWith(false)

    agent.endTurn(CONVERSATION_ID, "max_tokens")
    await first.flow
    expect(first.callbacks.setIsStreaming.mock.calls).toEqual([[false]])
    // The agent ran the stopped turn, so it has read the turn's history. The
    // notice and the rest of what it reports are dropped.
    expect(first.callbacks.updateMessage).toHaveBeenCalledTimes(savedChanges)
    const turn = first.callbacks.addMessage.mock.calls.map(([{ id }]) => id)
    expect(first.callbacks.markReceived.mock.calls).toEqual([
      [
        CONVERSATION_ID,
        {
          sessionId: agent.channel.sessionId,
          messageIds: turn,
          partialIds: [],
          replacesLostSession: false,
        },
      ],
    ])
    expect(first.callbacks.persistMessages).toHaveBeenCalledTimes(1)
  })

  it("ends the streaming state, with the cancellation, when the user only stops", async () => {
    // Given
    const agent = connectAgent()
    channel = agent.channel
    const abort = new AbortController()
    const { flow, callbacks } = startFlow(abort)

    // When
    agent.openSession()
    abort.abort()
    agent.endStoppedTurn()
    await flow

    // Then the answer keeps the name the picker shows for its model
    expect(callbacks.updateMessage).toHaveBeenCalledWith(
      CONVERSATION_ID,
      expect.anything(),
      { model: "Claude (bedrock/opus) · Claude Code" },
    )
    expect(callbacks.setIsStreaming).toHaveBeenCalledWith(false)
    expect(callbacks.updateMessage).toHaveBeenCalledWith(
      CONVERSATION_ID,
      expect.anything(),
      expect.objectContaining({
        error: "Operation has been cancelled",
        interrupted: "cancelled",
        incomplete: true,
      }),
    )
  })
})
