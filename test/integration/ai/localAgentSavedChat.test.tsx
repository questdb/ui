// @vitest-environment jsdom
import React from "react"
import { act, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { decompressSync, strFromU8 } from "fflate"
import { expect, it, vi } from "vitest"
import {
  chatServer,
  fixtures,
  getByHook,
  openChat,
  renderChat,
  sendMessage,
} from "./support/chatHarness"
import { useAIConversationActions } from "../../../src/providers/AIConversationProvider"
import { LocalAgentChatLauncher } from "../../../src/scenes/Layout/LocalAgentChatLauncher"
import { aiConversationStore } from "../../../src/store/aiConversations"
import { emitLocalAgentPairedViaLink } from "../../../src/utils/localAgent/localAgentPairing"
import type { AiAssistantSettings } from "../../../src/providers/LocalStorageProvider/types"
import type { ConversationMessage } from "../../../src/providers/AIConversationProvider/types"
import { AIOperationStatus } from "../../../src/providers/AIStatusProvider"
import { db } from "../../../src/store/db"
import {
  LocalAgentChannel,
  registerLocalAgentChannel,
  unregisterLocalAgentChannel,
} from "../../../src/utils/localAgent/localAgentChannel"
import type {
  AgentInboundMessage,
  AgentOutboundMessage,
  AgentUpdate,
} from "../../../src/utils/localAgent/protocol"
import type { MCPBridgeClient } from "../../../src/utils/mcp/MCPBridgeClient"

const bridge = vi.hoisted(() => ({ channel: null as LocalAgentChannel | null }))
vi.mock("../../../src/utils/localAgent/LocalAgentContext", async (load) => ({
  ...(await load<
    typeof import("../../../src/utils/localAgent/LocalAgentContext")
  >()),
  useLocalAgent: () => bridge.channel?.getSnapshot() ?? null,
  useLocalAgentChannel: () => bridge.channel,
  useLocalAgentTransportReady: () =>
    bridge.channel?.isTransportReady() ?? false,
}))

const localAgentSettings = {
  ...(JSON.parse(
    fixtures.getOpenAIConfiguredSettings()["ai.assistant.settings"],
  ) as AiAssistantSettings),
  selectedModel: "local-agent",
}

const mockAgent = () => {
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
    info: { id: "claude", label: "Mock local agent", cwd: "/tmp" },
    onNotebookRead: vi.fn(),
  })
  bridge.channel = channel
  registerLocalAgentChannel(channel)
  deliver({
    v: "0.6.0",
    type: "agent_status",
    state: "ready",
    config: null,
    error: null,
  })
  return {
    sent,
    deliver,
    tool: (id: string) => channel.captureToolRequest(client, id),
    dispose: () => {
      unregisterLocalAgentChannel(channel)
      bridge.channel = null
      channel.dispose()
    },
  }
}

const lines = (name: string) =>
  Array.from({ length: 40 }, (_, line) => `${name} line ${line}`).join("\n")
const OUTPUT = lines("app.log")
const OLD_TEXT = lines("old app.ts")
const NEW_TEXT = lines("new app.ts")
const IMAGE = `iVBORw0KGgo${"QUJD".repeat(256)}`
const REPLY_TEXT = "Here is the chart of the trades:"
const REPLY = `${REPLY_TEXT}\n\n![chart](data:image/png;base64,${IMAGE})`

// The chat's compressed transcript, as IndexedDB holds it.
const savedTranscript = async (conversationId: string) => {
  const row = await db.ai_conversation_messages.get(conversationId)
  return row ? strFromU8(decompressSync(row.data)) : ""
}
const occurrences = (text: string, part: string) =>
  text.split(JSON.stringify(part).slice(1, -1)).length - 1

it.each(["clean", "dirty"])(
  "keeps a paired tab's saved turn when the original %s chat reopens and switches away",
  async (state) => {
    // Given the original tab keeps the latest chat selected behind its closed drawer
    chatServer("openai", [
      fixtures.createFinalResponse("openai", "Three trades."),
    ])
    let original!: ReturnType<typeof useAIConversationActions>
    const Capture = () => {
      original = useAIConversationActions()
      return null
    }
    const first = renderChat("openai", <Capture />)
    await openChat()
    const [chat] = await aiConversationStore.getAllMetas()
    await sendMessage("Count the trades")
    await waitFor(async () =>
      expect(await savedTranscript(chat.id)).toContain("Three trades."),
    )
    await userEvent.click(getByHook("chat-window-close"))
    const local: ConversationMessage = {
      id: "local",
      role: "user",
      content: "Another question",
      timestamp: Date.now(),
      images: [{ mimeType: "image/png", data: "iVBORw0KGgo=" }],
    }
    if (state === "dirty") act(() => original.addMessage(local))

    // When a link automatically opens that chat in another tab and the agent answers
    const agent = mockAgent()
    const second = renderChat("openai", <LocalAgentChatLauncher />)
    try {
      act(emitLocalAgentPairedViaLink)
      await screen.findByText("Three trades.")
      await sendMessage("Plot the trades")
      const prompt = agent.sent.find(
        (message) => message.type === "agent_prompt",
      )
      if (!prompt) throw new Error("Expected a local agent prompt")
      const { v, conversationId, turnId } = prompt
      expect(conversationId).toBe(chat.id)
      act(() => {
        agent.deliver({
          v,
          conversationId,
          turnId,
          type: "agent_update",
          update: { kind: "message_chunk", messageId: "reply", text: REPLY },
        })
        agent.deliver({
          v,
          conversationId,
          turnId,
          type: "agent_turn_end",
          result: { outcome: "completed", stopReason: "end_turn", usage: null },
        })
      })
      await waitFor(async () =>
        expect(
          (await aiConversationStore.getMessages(chat.id)).at(-1)?.content,
        ).toBe(REPLY),
      )
    } finally {
      second.unmount()
      agent.dispose()
    }

    // Then reopening refreshes only a clean view, and leaving keeps both tabs' work
    const saved = await aiConversationStore.getMessages(chat.id)
    expect(
      saved.map((message) => message.displayUserMessage ?? message.content),
    ).toEqual(["Count the trades", "Three trades.", "Plot the trades", REPLY])
    const meta = await aiConversationStore.getMeta(chat.id)
    await openChat()
    if (state === "clean") {
      expect(await screen.findByRole("img", { name: "chart" })).toHaveAttribute(
        "src",
        `data:image/png;base64,${IMAGE}`,
      )
    } else {
      expect(screen.getByText("Another question")).toBeVisible()
    }
    await userEvent.click(screen.getByRole("button", { name: "New chat" }))
    await waitFor(() => expect(getByHook("chat-blank-state")).toBeVisible())
    first.unmount()
    db.close()
    await db.open()
    expect(await aiConversationStore.getMessages(chat.id)).toEqual(
      state === "clean" ? saved : [...saved, local],
    )
    if (state === "clean")
      expect(await aiConversationStore.getMeta(chat.id)).toEqual(meta)
  },
)

it("keeps Retry and marks only the unfinished query as interrupted after Stop and reload", async () => {
  // Given two queries in one activity group, only the first completed
  const agent = mockAgent()
  try {
    const mounted = renderChat("openai", undefined, localAgentSettings)
    await openChat()
    await sendMessage("Run two queries")
    const prompt = agent.sent.find((message) => message.type === "agent_prompt")
    if (!prompt) throw new Error("Expected a local agent prompt")
    const { v, conversationId, turnId } = prompt
    const first = agent.tool(conversationId)
    const second = agent.tool(conversationId)
    if (!first || first.stopped || !second || second.stopped)
      throw new Error("Expected live tools")
    const query = AIOperationStatus.RunningQuery
    act(() => {
      first.setStatus(query, { content: "SELECT 1" })
      first.setStatus(query, { content: "SELECT 1", ended: true })
      second.setStatus(query, { content: "SELECT 2" })
    })

    // When the user stops the agent
    await userEvent.click(getByHook("chat-stop-button"))
    const checkStopped = async () => {
      expect(getByHook("chat-message-error")).toHaveTextContent(
        "Operation has been cancelled",
      )
      expect(getByHook("retry-button")).toBeEnabled()
      expect(screen.queryByText("Stopped to send your next message")).toBeNull()
      await userEvent.click(getByHook("assistant-mode-processing-collapsed"))
      const group = getByHook("assistant-mode-running-query")
      expect(group.querySelector("[data-state]")).toHaveAttribute(
        "data-state",
        "open",
      )
      await userEvent.click(group)
      expect(screen.getByText("SELECT 1").parentElement).not.toHaveTextContent(
        "Interrupted",
      )
      expect(screen.getByText("SELECT 2").parentElement).toHaveTextContent(
        "Interrupted",
      )
    }

    // Then the unfinished call stays open, including after reopening the saved chat
    await checkStopped()
    act(() =>
      agent.deliver({
        v,
        conversationId,
        turnId,
        type: "agent_turn_end",
        result: { outcome: "completed", stopReason: "cancelled", usage: null },
      }),
    )
    await waitFor(async () =>
      expect(await savedTranscript(conversationId)).toContain(
        '"interrupted":"cancelled"',
      ),
    )
    mounted.unmount()
    renderChat("openai", undefined, localAgentSettings)
    await openChat()
    await checkStopped()
  } finally {
    agent.dispose()
  }
})

it("keeps an agent turn's image, tool output and diff out of the saved transcript, with its reply once, and reopens the chat with them", async () => {
  const { sent, deliver, dispose } = mockAgent()
  try {
    // Given
    const mounted = renderChat("openai", undefined, localAgentSettings)
    await openChat()
    await sendMessage("Chart the trades")
    const prompt = sent.find((message) => message.type === "agent_prompt")
    if (!prompt) throw new Error("Expected a local agent prompt")
    const { v, conversationId, turnId } = prompt
    const update = (agentUpdate: AgentUpdate) =>
      deliver({
        v,
        conversationId,
        turnId,
        type: "agent_update",
        update: agentUpdate,
      })

    // When
    await act(async () => {
      await Promise.resolve()
      update({
        kind: "tool_call",
        toolCallId: "run",
        title: "cat app.log",
        name: "Bash",
        toolKind: "execute",
        status: "in_progress",
        content: [{ type: "text", text: OUTPUT }],
      })
      update({
        kind: "tool_call_update",
        toolCallId: "run",
        title: null,
        status: "completed",
        error: null,
        content: null,
      })
      update({
        kind: "tool_call",
        toolCallId: "edit",
        title: "Edit src/app.ts",
        name: "Edit",
        toolKind: "edit",
        status: "in_progress",
        content: [
          {
            type: "diff",
            path: "src/app.ts",
            oldText: OLD_TEXT,
            newText: NEW_TEXT,
          },
        ],
      })
      update({
        kind: "tool_call_update",
        toolCallId: "edit",
        title: null,
        status: "completed",
        error: null,
        content: null,
      })
      update({ kind: "message_chunk", messageId: "reply", text: REPLY })
    })
    act(() => {
      deliver({
        v,
        conversationId,
        turnId,
        type: "agent_turn_end",
        result: { outcome: "completed", stopReason: "end_turn", usage: null },
      })
    })

    // Then
    await waitFor(async () =>
      expect(await savedTranscript(conversationId)).toContain(REPLY_TEXT),
    )
    const transcript = await savedTranscript(conversationId)
    for (const payload of [OUTPUT, OLD_TEXT, NEW_TEXT, IMAGE])
      expect(occurrences(transcript, payload)).toBe(0)
    expect(occurrences(transcript, REPLY_TEXT)).toBe(1)
    const answer = (JSON.parse(transcript) as ConversationMessage[]).find(
      (message) => message.role === "assistant",
    )
    const responseSteps = answer?.operationHistory?.filter(
      (step) => step.type === AIOperationStatus.GeneratingResponse,
    )
    expect(responseSteps).toEqual([
      expect.objectContaining({
        contentSlices: [{ messageId: answer?.id, start: 0, end: REPLY.length }],
      }),
    ])
    expect(responseSteps?.[0]).not.toHaveProperty("content")

    // When
    mounted.unmount()
    renderChat("openai", undefined, localAgentSettings)
    await openChat()

    // Then
    const image = await screen.findByRole("img", { name: "chart" })
    expect(image).toHaveAttribute("src", `data:image/png;base64,${IMAGE}`)
    expect(getByHook("chat-response-content")).toHaveTextContent(REPLY_TEXT)
    await userEvent.click(
      screen.getByRole("button", { name: "Show what cat app.log did" }),
    )
    expect(getByHook("agent-tool-output").textContent).toBe(OUTPUT)
    await userEvent.click(
      screen.getByRole("button", { name: "Show what Edit src/app.ts did" }),
    )
    const diff = getByHook("agent-tool-diff")
    expect(diff).toHaveTextContent("app.ts")
    expect(
      Array.from(diff.querySelectorAll("pre"), (pre) => pre.textContent),
    ).toEqual([OLD_TEXT, NEW_TEXT])
  } finally {
    dispose()
  }
})
