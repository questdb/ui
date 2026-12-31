// @vitest-environment jsdom
import React from "react"
import { waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { expect, it, vi } from "vitest"
import {
  mockAgent,
  openAgentChat,
  savedReply,
  startAgentTurn,
} from "./support/mockAgent"
import {
  getAllByHook,
  getByHook,
  queryByHook,
  sendMessage,
} from "./support/chatHarness"
import { AIStatusIndicator } from "../../../src/components/AIStatusIndicator"
import type { AgentUpdate } from "../../../src/utils/localAgent/protocol"

const text = (
  value: string,
  messageId: string | null = "reply",
): AgentUpdate => ({ kind: "message_chunk", messageId, text: value })

const warning = (
  title: string,
  description: string | null = null,
): AgentUpdate => ({ kind: "notice", severity: "warning", title, description })

it.each<{
  name: string
  agent?: { id: string; label: string; cwd: string }
  updates: AgentUpdate[]
  more: AgentUpdate[]
  stopReason?: string
  title: string
  // The answer as it is saved and copied.
  answer: string | null
  // What each part of the reopened reply shows, in order.
  shown: string[]
}>([
  {
    name: "before any answer text",
    updates: [],
    more: [],
    stopReason: "max_tokens",
    title: "The agent reached its output limit",
    answer: null,
    shown: ["The agent reached its output limit"],
  },
  {
    name: "inside an ongoing SQL reply",
    updates: [text("```sql\nSELECT 42 AS"), warning("Sample warning")],
    more: [text(" answer;\n```")],
    title: "Sample warning",
    answer: "```sql\nSELECT 42 AS answer;\n```",
    shown: ["SELECT 42 AS answer;", "Sample warning"],
  },
  {
    name: "when Gemini restarts an interrupted SQL reply",
    agent: { id: "gemini", label: "Gemini CLI", cwd: "/tmp" },
    updates: [
      text("```sql\nSELECT 42;", null),
      warning(
        "Gemini CLI is retrying the response",
        "The previous response was interrupted.",
      ),
    ],
    more: [text("New", "gemini-retry-1"), text(" response", "gemini-retry-1")],
    title: "Gemini CLI is retrying the response",
    answer: "New response",
    shown: [
      "SELECT 42;",
      "The previous response was interrupted.",
      "New response",
    ],
  },
])(
  "renders persisted local-agent history $name",
  async ({ agent: info, updates, more, stopReason, title, answer, shown }) => {
    // Given an agent that thinks, and gives a notice during its answer
    const agent = mockAgent(info)
    const { prompt, unmount } = await startAgentTurn(
      agent,
      "Show a sample query",
    )
    agent.update({ kind: "thought_chunk", text: "Preparing a sample." })
    await waitFor(() =>
      expect(getByHook("assistant-mode-thinking")).toBeVisible(),
    )
    agent.update(...updates)
    if (updates.length > 0) {
      expect(getByHook("chat-notice")).toHaveTextContent(title)
      expect(queryByHook("chat-response-copy")).not.toBeInTheDocument()
    }

    // When it goes on with the message or starts a new one, and ends
    agent.update(...more)
    agent.endTurn(stopReason)
    await waitFor(() => expect(getByHook("chat-notice")).toBeVisible())
    await waitFor(() =>
      expect(queryByHook("chat-response-copy") !== null).toBe(answer !== null),
    )

    // Then only the current answer is saved as the reply, with one notice
    await userEvent.click(getByHook("chat-window-close"))
    unmount()
    const saved = await savedReply(prompt.conversationId)
    expect(saved?.content).toBe(answer)
    expect(
      saved?.operationHistory?.filter(
        (entry) => entry.transcriptBlock?.kind === "notice",
      ),
    ).toHaveLength(1)

    // And the reopened chat shows both, and copies the answer
    await openAgentChat()
    await waitFor(() => expect(getByHook("chat-notice")).toBeVisible())
    expect(getByHook("chat-notice")).toHaveAttribute("role", "alert")
    expect(getByHook("chat-notice")).toHaveTextContent(title)
    const parts = getAllByHook("chat-response-content")
    expect(parts.map((part) => part.textContent)).toEqual(
      shown.map((part) => expect.stringContaining(part) as string),
    )
    if (answer) {
      vi.stubGlobal("isSecureContext", true)
      await userEvent.setup().click(getByHook("chat-response-copy"))
      await waitFor(async () =>
        expect(await navigator.clipboard.readText()).toBe(answer),
      )
    }
    await userEvent.click(getByHook("assistant-mode-processing-collapsed"))
    expect(getByHook("assistant-mode-thinking")).toBeVisible()
    expect(fetch).not.toHaveBeenCalled()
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
    const agent = mockAgent()
    await startAgentTurn(agent, "Show a sample query", <AIStatusIndicator />)
    await sendMessage("Explain it")
    expect(getByHook("chat-queued-message")).toBeVisible()

    // When the reply ends
    agent.update(text("The answer is", "first"))
    agent.endTurn(stopReason)

    // Then the queued message follows it
    await waitFor(() => expect(agent.prompts()).toHaveLength(2))
    expect(queryByHook("chat-queued-message")).not.toBeInTheDocument()

    // When its reply ends the same way while the chat is closed
    await userEvent.click(getByHook("chat-window-close"))
    await waitFor(() =>
      expect(getByHook("ai-status-text")).toHaveTextContent("Working..."),
    )
    agent.update(text("It selects", "second"))
    agent.endTurn(stopReason)

    // Then the indicator says how it ended
    await waitFor(() =>
      expect(getByHook("ai-status-text")).toHaveTextContent(shown),
    )
  },
)
