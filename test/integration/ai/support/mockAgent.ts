import type React from "react"
import { act } from "@testing-library/react"
import { afterEach, vi } from "vitest"
import {
  fixtures,
  openChat,
  renderChat,
  sendMessage,
  waitForAgentPrompt,
} from "./chatHarness"
import type { AiAssistantSettings } from "../../../../src/providers/LocalStorageProvider/types"
import { aiConversationStore } from "../../../../src/store/aiConversations"
import {
  LocalAgentChannel,
  registerLocalAgentChannel,
  unregisterLocalAgentChannel,
} from "../../../../src/utils/localAgent/localAgentChannel"
import type {
  AgentInboundMessage,
  AgentOutboundMessage,
  AgentQuestionMessage,
  AgentUpdate,
} from "../../../../src/utils/localAgent/protocol"
import type { MCPBridgeClient } from "../../../../src/utils/mcp/MCPBridgeClient"

// A chat with a connected local agent, without a bridge. Import this file
// before chatHarness: the chat has to load with the context below.

const bridge = vi.hoisted(() => ({ channel: null as LocalAgentChannel | null }))
vi.mock("../../../../src/utils/localAgent/LocalAgentContext", async (load) => {
  const { useSyncExternalStore } = await import("react")
  return {
    ...(await load<
      typeof import("../../../../src/utils/localAgent/LocalAgentContext")
    >()),
    useLocalAgent: () =>
      useSyncExternalStore(
        bridge.channel?.subscribe ?? (() => () => undefined),
        bridge.channel?.getSnapshot ?? (() => null),
      ),
    useLocalAgentChannel: () => bridge.channel,
  }
})

afterEach(() => {
  if (!bridge.channel) return
  unregisterLocalAgentChannel(bridge.channel)
  bridge.channel.dispose()
  bridge.channel = null
})

export const mockAgent = (
  info = { id: "claude", label: "Mock local agent", cwd: "/tmp" },
) => {
  const sent: AgentInboundMessage[] = []
  let receive!: (message: AgentOutboundMessage) => void
  const client = {
    canSendAgentMessage: () => true,
    on: (event: string, handler: typeof receive) => {
      if (event === "agentMessage") receive = handler
      return () => undefined
    },
    sendAgentMessage: (message: AgentInboundMessage) => {
      sent.push(message)
      return true
    },
  } as unknown as MCPBridgeClient
  const channel = new LocalAgentChannel(client, {
    info,
    onNotebookRead: vi.fn(),
  })
  bridge.channel = channel
  registerLocalAgentChannel(channel)
  receive({
    v: "0.6.0",
    type: "agent_status",
    state: "ready",
    config: null,
    error: null,
  })

  const deliver = (...messages: AgentOutboundMessage[]) =>
    act(() => messages.forEach(receive))
  const prompts = () => sent.filter(({ type }) => type === "agent_prompt")
  // The turn of the last message the agent got.
  const turn = () => {
    const prompt = sent.findLast((message) => message.type === "agent_prompt")
    if (!prompt) throw new Error("The agent got no message")
    const { v, conversationId, turnId } = prompt
    return { v, conversationId, turnId }
  }
  return {
    sent,
    prompts,
    deliver,
    update: (...updates: AgentUpdate[]) =>
      deliver(
        ...updates.map((update) => ({
          ...turn(),
          type: "agent_update" as const,
          update,
        })),
      ),
    ask: (
      question: Pick<
        AgentQuestionMessage,
        "requestId" | "message" | "fields" | "url"
      >,
    ) => {
      const { v, conversationId } = turn()
      deliver({ v, conversationId, type: "agent_question", ...question })
    },
    endTurn: (stopReason = "end_turn") =>
      deliver({
        ...turn(),
        type: "agent_turn_end",
        result: { outcome: "completed", stopReason, usage: null },
      }),
  }
}

export const openAgentChat = async (children?: React.ReactNode) => {
  const configured = fixtures.getOpenAIConfiguredSettings()
  const settings = {
    ...(JSON.parse(configured["ai.assistant.settings"]) as AiAssistantSettings),
    selectedModel: "local-agent",
  }
  const view = renderChat("openai", children, settings)
  await openChat()
  return view
}

// Opens a chat and sends the agent a message, which it has once this resolves.
export const startAgentTurn = async (
  { sent }: ReturnType<typeof mockAgent>,
  text: string,
  children?: React.ReactNode,
) => {
  const view = await openAgentChat(children)
  await sendMessage(text)
  return { ...view, prompt: await waitForAgentPrompt(sent) }
}

export const savedReply = async (conversationId: string) =>
  (await aiConversationStore.getMessages(conversationId)).find(
    (message) => message.role === "assistant",
  )
