// @vitest-environment jsdom
import React from "react"
import { act, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { expect, it, vi } from "vitest"
import {
  fixtures,
  getAllByHook,
  getByHook,
  openChat,
  queryByHook,
  renderChat,
  sendMessage,
  waitForAgentPrompt,
} from "./support/chatHarness"
import { AIStatusIndicator } from "../../../src/components/AIStatusIndicator"
import { aiConversationStore } from "../../../src/store/aiConversations"
import {
  LocalAgentChannel,
  registerLocalAgentChannel,
  unregisterLocalAgentChannel,
} from "../../../src/utils/localAgent/localAgentChannel"
import type {
  AgentInboundMessage,
  AgentOutboundMessage,
} from "../../../src/utils/localAgent/protocol"
import type { MCPBridgeClient } from "../../../src/utils/mcp/MCPBridgeClient"

const bridge = vi.hoisted(() => ({ channel: null as LocalAgentChannel | null }))
vi.mock("../../../src/utils/localAgent/LocalAgentContext", async (load) => ({
  ...(await load<
    typeof import("../../../src/utils/localAgent/LocalAgentContext")
  >()),
  useLocalAgent: () => bridge.channel?.getSnapshot() ?? null,
  useLocalAgentChannel: () => bridge.channel,
}))

const partialSQL = "```sql\nSELECT 42;"
const markdownExample = "```markdown\n**Sample formatting**\n```"

it.each([
  { name: "before any answer text", partial: "", stopReason: "max_tokens" },
  {
    name: "inside an ongoing SQL reply",
    partial: "```sql\nSELECT 42 AS",
    suffix: " answer;\n```",
    midstreamNotice: { title: "Sample warning", description: null },
    stopReason: "end_turn",
  },
  {
    name: "when Gemini restarts an interrupted SQL reply",
    partial: partialSQL,
    suffix: "New response",
    midstreamNotice: {
      title: "Gemini CLI is retrying the response",
      description: "The previous response was interrupted.",
    },
    retry: true,
    stopReason: "end_turn",
  },
  {
    name: "after truncated SQL",
    partial: partialSQL,
    stopReason: "max_tokens",
  },
  {
    name: "with an ordinary Markdown example",
    partial: markdownExample,
    stopReason: "end_turn",
  },
  {
    name: "after a delayed housekeeping completion",
    partial: "The sample is ready.",
    suffix: " The preview is included.",
    stopReason: "max_tokens",
  },
])(
  "renders persisted local-agent history $name",
  async ({ partial, stopReason, suffix, midstreamNotice, retry }) => {
    // Given a local agent streaming an answer
    const settings = {
      ...(JSON.parse(
        fixtures.getOpenAIConfiguredSettings()["ai.assistant.settings"],
      ) as import("../../../src/providers/LocalStorageProvider/types").AiAssistantSettings),
      selectedModel: "local-agent",
    }
    const sent: AgentInboundMessage[] = []
    let deliver!: (message: AgentOutboundMessage) => void
    const client = {
      canSendAgentMessage: () => true,
      on: (event: string, handler: typeof deliver) => {
        if (event === "agentMessage") deliver = handler
        return () => undefined
      },
      sendAgentMessage: (message: AgentInboundMessage) => {
        sent.push(message)
        return true
      },
    } as unknown as MCPBridgeClient
    const channel = new LocalAgentChannel(client, {
      info: retry
        ? { id: "gemini", label: "Gemini CLI", cwd: "/tmp" }
        : { id: "claude", label: "Mock local agent", cwd: "/tmp" },
      onNotebookRead: vi.fn(),
    })
    bridge.channel = channel
    registerLocalAgentChannel(channel)
    try {
      deliver({
        v: "0.6.0",
        type: "agent_status",
        state: "ready",
        config: null,
        error: null,
      })
      const mounted = renderChat("openai", undefined, settings)
      await openChat()
      await sendMessage("Show a sample query")
      const prompt = await waitForAgentPrompt(sent)
      const { v, conversationId, turnId } = prompt
      const ids = { v, conversationId, turnId }
      act(() => {
        deliver({
          ...ids,
          type: "agent_update",
          update: { kind: "thought_chunk", text: "Preparing a sample." },
        })
      })
      await waitFor(() =>
        expect(getByHook("assistant-mode-thinking")).toBeVisible(),
      )
      await act(async () => {
        await Promise.resolve()
        if (suffix && !midstreamNotice) {
          deliver({
            ...ids,
            type: "agent_update",
            update: {
              kind: "tool_call",
              toolCallId: "lookup",
              title: "tool_search",
              name: "tool_search",
              toolKind: null,
              status: "pending",
              content: null,
            },
          })
        }
        if (partial) {
          deliver({
            ...ids,
            type: "agent_update",
            update: {
              kind: "message_chunk",
              messageId: retry ? null : "reply",
              text: partial,
            },
          })
        }
        if (midstreamNotice) {
          deliver({
            ...ids,
            type: "agent_update",
            update: {
              kind: "notice",
              severity: "warning",
              ...midstreamNotice,
            },
          })
        } else if (suffix) {
          deliver({
            ...ids,
            type: "agent_update",
            update: {
              kind: "tool_call_update",
              toolCallId: "lookup",
              status: "completed",
              title: null,
              error: null,
              content: null,
            },
          })
        }
      })
      if (midstreamNotice) {
        expect(getByHook("chat-notice")).toHaveTextContent(
          midstreamNotice.title,
        )
        expect(queryByHook("chat-response-copy")).not.toBeInTheDocument()
      }
      // When the bridge continues the same message or starts a new attempt
      await act(() => {
        if (suffix) {
          const messageId = retry ? "gemini-retry-1" : "reply"
          for (const text of retry ? ["New", " response"] : [suffix]) {
            deliver({
              ...ids,
              type: "agent_update",
              update: { kind: "message_chunk", messageId, text },
            })
          }
        }
        deliver({
          ...ids,
          type: "agent_turn_end",
          result: { outcome: "completed", stopReason, usage: null },
        })
        return Promise.resolve()
      })

      if (partial) {
        await waitFor(() =>
          expect(getByHook("chat-response-copy")).toBeInTheDocument(),
        )
      } else {
        await waitFor(() => expect(getByHook("chat-notice")).toBeVisible())
        expect(queryByHook("chat-response-copy")).not.toBeInTheDocument()
      }
      await userEvent.click(getByHook("chat-window-close"))
      mounted.unmount()
      const saved = (
        await aiConversationStore.getMessages(conversationId)
      ).find((message) => message.role === "assistant")
      // Then only the current answer is saved as the reply and copied
      const answer = retry ? suffix : partial + (suffix ?? "")
      expect(saved?.content).toBe(answer || null)
      if (midstreamNotice || stopReason === "max_tokens") {
        expect(
          saved?.operationHistory?.filter(
            (entry) => entry.transcriptBlock?.kind === "notice",
          ),
        ).toHaveLength(1)
      }
      renderChat("openai", undefined, settings)
      await openChat()
      if (partial)
        await waitFor(() =>
          expect(getByHook("chat-response-copy")).toBeInTheDocument(),
        )

      if (midstreamNotice) {
        expect(getByHook("chat-notice")).toHaveTextContent(
          midstreamNotice.title,
        )
        expect(
          getByHook("chat-message-code-block").querySelector("pre")
            ?.textContent,
        ).toBe(retry ? "SELECT 42;" : "SELECT 42 AS answer;")
        if (retry) {
          const blocks = getAllByHook("chat-response-content")
          expect(blocks).toHaveLength(3)
          expect(blocks[0]).toHaveTextContent("SELECT 42;")
          expect(blocks[1]).toHaveTextContent(
            "The previous response was interrupted.",
          )
          expect(blocks[2]).toHaveTextContent("New response")
        }
        vi.stubGlobal("isSecureContext", true)
        const user = userEvent.setup()
        await user.click(getByHook("chat-response-copy"))
        await waitFor(async () =>
          expect(await navigator.clipboard.readText()).toBe(answer),
        )
      } else if (stopReason === "max_tokens") {
        await waitFor(() => expect(getByHook("chat-notice")).toBeVisible())
        const notice = queryByHook("chat-notice")
        expect(notice).toHaveAttribute("role", "alert")
        expect(notice).toHaveTextContent("The agent reached its output limit")
      } else {
        expect(queryByHook("chat-notice")).toBeNull()
      }
      if (suffix && !midstreamNotice) {
        expect(getByHook("chat-message-assistant")).toHaveTextContent(
          partial + suffix,
        )
      } else if (partial && !midstreamNotice) {
        const code = getByHook("chat-message-code-block").querySelector("pre")
        expect(code?.textContent).toBe(
          partial === partialSQL ? "SELECT 42;" : "**Sample formatting**",
        )
      }
      await userEvent.click(getByHook("assistant-mode-processing-collapsed"))
      expect(getByHook("assistant-mode-thinking")).toBeVisible()
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      unregisterLocalAgentChannel(channel)
      bridge.channel = null
      channel.dispose()
    }
  },
)

it.each([
  { stopReason: "end_turn", shown: "Completed" },
  { stopReason: "max_tokens", shown: "Stopped early" },
  { stopReason: "max_turn_requests", shown: "Stopped early" },
  { stopReason: "refusal", shown: "Stopped early" },
])(
  "says $shown when the agent ends its reply with $stopReason, and sends the queued message",
  async ({ stopReason, shown }) => {
    // Given an agent that answers while another message waits
    const sent: AgentInboundMessage[] = []
    let deliver!: (message: AgentOutboundMessage) => void
    const channel = new LocalAgentChannel(
      {
        canSendAgentMessage: () => true,
        on: (event: string, handler: typeof deliver) => {
          if (event === "agentMessage") deliver = handler
          return () => undefined
        },
        sendAgentMessage: (message: AgentInboundMessage) => {
          sent.push(message)
          return true
        },
      } as unknown as MCPBridgeClient,
      {
        info: { id: "claude", label: "Mock local agent", cwd: "/tmp" },
        onNotebookRead: vi.fn(),
      },
    )
    bridge.channel = channel
    registerLocalAgentChannel(channel)
    const prompts = () =>
      sent.filter((message) => message.type === "agent_prompt")
    const endReply = async (text: string) => {
      const { v, conversationId, turnId } = prompts().at(-1)!
      await act(async () => {
        deliver({
          v,
          conversationId,
          turnId,
          type: "agent_update",
          update: { kind: "message_chunk", messageId: turnId, text },
        })
        deliver({
          v,
          conversationId,
          turnId,
          type: "agent_turn_end",
          result: { outcome: "completed", stopReason, usage: null },
        })
        await Promise.resolve()
      })
    }
    try {
      deliver({
        v: "0.6.0",
        type: "agent_status",
        state: "ready",
        config: null,
        error: null,
      })
      renderChat("openai", <AIStatusIndicator />, {
        ...(JSON.parse(
          fixtures.getOpenAIConfiguredSettings()["ai.assistant.settings"],
        ) as import("../../../src/providers/LocalStorageProvider/types").AiAssistantSettings),
        selectedModel: "local-agent",
      })
      await openChat()
      await sendMessage("Show a sample query")
      await waitForAgentPrompt(sent)
      await sendMessage("Explain it")
      expect(getByHook("chat-queued-message")).toBeVisible()

      // When the reply ends
      await endReply("The answer is")

      // Then the queued message follows it
      await waitFor(() => expect(prompts()).toHaveLength(2))
      expect(queryByHook("chat-queued-message")).not.toBeInTheDocument()

      // When its reply ends the same way while the chat is closed
      await userEvent.click(getByHook("chat-window-close"))
      await waitFor(() =>
        expect(getByHook("ai-status-text")).toHaveTextContent("Working..."),
      )
      await endReply("It selects")

      // Then the indicator says how it ended
      await waitFor(() =>
        expect(getByHook("ai-status-text")).toHaveTextContent(shown),
      )
    } finally {
      unregisterLocalAgentChannel(channel)
      bridge.channel = null
      channel.dispose()
    }
  },
)
