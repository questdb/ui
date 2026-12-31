// @vitest-environment jsdom
import React from "react"
import { act, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { expect, it, vi } from "vitest"
import {
  chatServer,
  confirmAgentReconsent,
  fixtures,
  gate,
  getByHook,
  queryByHook,
  renderChat,
  sendMessage,
  seedChat,
} from "./support/chatHarness"
import { dispatchedFirst } from "./support/dispatchedFirst"
import Dexie from "dexie"
import { AIStatusIndicator } from "../../../src/components/AIStatusIndicator"
import { Button } from "../../../src/components/Button"
import { createQueryKey } from "../../../src/scenes/Editor/Monaco/utils"
import { db } from "../../../src/store/db"
import { aiConversationStore } from "../../../src/store/aiConversations"
import { useAIConversationActions } from "../../../src/providers/AIConversationProvider"
import { useAIStatus } from "../../../src/providers/AIStatusProvider"
import type { AiAssistantSettings } from "../../../src/providers/LocalStorageProvider/types"
import { useMCPBridge } from "../../../src/providers/MCPBridgeProvider"
import { getLocalAgentChannel } from "../../../src/utils/localAgent/localAgentChannel"
import { LOCAL_AGENT_MODEL } from "../../../src/utils/localAgent/localAgentModel"
import { writePermissions } from "../../../src/utils/mcp/mcpBridgeStorage"
import { EXPECTED_MCP_VERSION as v } from "../../../src/utils/mcp/protocolVersion"
import { MAX_RECONNECT_ATTEMPTS } from "../../../src/utils/mcp/MCPBridgeClient"
import * as notebookSnapshot from "../../../src/utils/ai/notebookSnapshot"
import {
  emitUserAction,
  signalUserEdit,
} from "../../../src/utils/notebooks/notebookAIBridge"
import { STATE_STALE_MESSAGE } from "../../../src/utils/notebooks/notebookToolMessages"
import { textOf, type ToolResultMessage } from "../../../src/utils/mcp/types"
import type {
  AgentCommand,
  AgentConfigSetting,
  AgentPromptMessage,
  AgentTurnResult,
} from "../../../src/utils/localAgent/protocol"

const sockets: MemorySocket[] = []
class MemorySocket extends EventTarget {
  static OPEN = 1
  readyState = 0
  frames: Array<{ type: string }> = []
  constructor() {
    super()
    sockets.push(this)
  }
  open() {
    this.readyState = MemorySocket.OPEN
    this.dispatchEvent(new Event("open"))
  }
  send(data: string) {
    expect(this.readyState).toBe(MemorySocket.OPEN)
    this.frames.push(JSON.parse(data) as { type: string })
  }
  close(code = 1000, reason = "") {
    this.readyState = 3
    this.dispatchEvent(new CloseEvent("close", { code, reason }))
  }
  receive = dispatchedFirst((frame: object) => {
    this.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(frame) }),
    )
  })
  prompts() {
    return this.frames.filter(
      (frame) => frame.type === "agent_prompt",
    ) as AgentPromptMessage[]
  }
}

const mockAgent = {
  id: "mock-local",
  label: "Mock local agent",
  cwd: "/tmp/mock",
}
const ack = (socket: MemorySocket, resumed = false, agent = mockAgent) =>
  socket.receive({
    v,
    type: "hello_ack",
    sessionId: "memory-session",
    seenToolCount: 0,
    resumed,
    agent,
  })
const answer = (
  socket: MemorySocket,
  text: string,
  result: AgentTurnResult = {
    outcome: "completed",
    stopReason: "end_turn",
    usage: null,
  },
) => {
  const { conversationId, turnId } = socket.prompts().at(-1)!
  const ids = { v, conversationId, turnId }
  socket.receive({
    ...ids,
    type: "agent_update",
    update: {
      kind: "message_chunk",
      messageId: "mock-reply",
      text,
    },
  })
  socket.receive({ ...ids, type: "agent_turn_end", result })
}

const reportReady = (
  socket: MemorySocket,
  {
    model,
    commands = [],
    acceptsImages = false,
    effort = null,
  }: {
    model?: string
    effort?: AgentConfigSetting | null
    commands?: AgentCommand[]
    acceptsImages?: boolean
  } = {},
) =>
  socket.receive({
    v,
    type: "agent_status",
    state: "ready",
    config: model
      ? { model: { id: "model", current: model, choices: [] }, effort }
      : null,
    error: null,
    commands,
    acceptsImages,
  })

const openLocalChat = async ({
  query = false,
  starting = false,
  withApiModel = true,
} = {}) => {
  sockets.length = 0
  vi.stubGlobal("WebSocket", MemorySocket)
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
  const bufferId = await db.buffers.add({
    label: "Sample notebook",
    value: "",
    position: 0,
    ...(!query && { notebookViewState: { cells: [] } }),
  })
  let chat!: ReturnType<typeof useAIConversationActions>
  let bridge!: ReturnType<typeof useMCPBridge>
  const Probe = () => {
    bridge = useMCPBridge()
    const { connect, disconnect, status } = bridge
    chat = useAIConversationActions()
    const { openNotebookChat, handleGlyphClick } = chat
    const { canUse } = useAIStatus()
    return (
      <>
        <Button onClick={() => connect("ws://mock.invalid", "mock-token")}>
          Connect fake bridge
        </Button>
        <Button onClick={() => disconnect()}>Disconnect fake bridge</Button>
        <Button
          onClick={() =>
            void (query
              ? handleGlyphClick({
                  bufferId,
                  queryKey: createQueryKey("SELECT 1", 0),
                })
              : openNotebookChat(bufferId))
          }
        >
          Open sample chat
        </Button>
        <output data-hook="bridge-status">{`${status}/${canUse}`}</output>
      </>
    )
  }
  const settings = JSON.parse(
    fixtures.getOpenAIConfiguredSettings()["ai.assistant.settings"],
  ) as AiAssistantSettings
  const view = renderChat(
    "openai",
    <>
      <AIStatusIndicator />
      <Probe />
    </>,
    {
      ...settings,
      selectedModel: LOCAL_AGENT_MODEL,
      ...(!withApiModel && { providers: {} }),
    },
    { bridge: true },
  )
  await userEvent.click(
    screen.getByRole("button", { name: "Connect fake bridge" }),
  )
  const [first] = sockets
  act(() => {
    first.open()
    ack(first)
    if (!starting) reportReady(first)
  })
  await confirmAgentReconsent()
  const channel = getLocalAgentChannel()
  expect(channel).not.toBeNull()
  await userEvent.click(
    screen.getByRole("button", { name: "Open sample chat" }),
  )
  await waitFor(() => expect(getByHook("chat-input-textarea")).toBeVisible())
  const reconnect = () => {
    act(() => {
      first.close(1006)
    })
    expect(getByHook("bridge-status")).toHaveTextContent("reconnecting/true")
    expect(getLocalAgentChannel()).toBe(channel)
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
    expect(sockets).toHaveLength(2)
    const second = sockets[1]
    act(() => {
      second.open()
    })
    expect(second.frames.map(({ type }) => type)).toEqual(["hello"])
    return second
  }
  const replace = async (agent = mockAgent) => {
    await userEvent.click(
      screen.getByRole("button", { name: "Connect fake bridge" }),
    )
    const replacement = sockets.at(-1)!
    act(() => {
      replacement.open()
      ack(replacement, false, agent)
      replacement.receive({
        v,
        type: "agent_status",
        state: "ready",
        config: null,
        error: null,
      })
    })
    await confirmAgentReconsent()
    return replacement
  }
  return {
    bufferId,
    first,
    channel,
    reconnect,
    replace,
    chat,
    unmount: view.unmount,
    setPermissions: (next: Parameters<typeof bridge.setPermissions>[0]) =>
      act(() => bridge.setPermissions(next)),
  }
}

const openNotebookChat = () => openLocalChat()

it("keeps a focused image-only draft on Escape until the attachment is removed", async () => {
  // Given an attachment without any typed text
  const { first } = await openNotebookChat()
  act(() => reportReady(first, { acceptsImages: true }))
  await userEvent.upload(
    getByHook("chat-attach-image-input"),
    new File(["chart"], "chart.png", { type: "image/png" }),
  )
  await screen.findByRole("img", { name: "Attachment 1" })
  await userEvent.click(getByHook("chat-input-textarea"))

  // When pressing Escape
  await userEvent.keyboard("{Escape}")

  // Then the image can still be sent or removed; empty drafts still dismiss
  expect(screen.getByRole("img", { name: "Attachment 1" })).toBeVisible()
  expect(getByHook("chat-send-button")).toBeEnabled()
  expect(first.prompts()).toHaveLength(0)
  await userEvent.click(screen.getByRole("button", { name: "Remove image 1" }))
  expect(getByHook("chat-input-textarea")).toHaveFocus()
  await userEvent.keyboard("{Escape}")
  await waitFor(() => expect(queryByHook("ai-chat-window")).toBeNull())
})

it("keeps unsent drafts on Escape after removing one of two images or closing ModelPicker", async () => {
  // Given two images and draft text in the chat composer
  const { first } = await openNotebookChat()
  act(() => reportReady(first, { acceptsImages: true }))
  await userEvent.upload(getByHook("chat-attach-image-input"), [
    new File(["chart-1"], "chart1.png", { type: "image/png" }),
    new File(["chart-2"], "chart2.png", { type: "image/png" }),
  ])
  await screen.findByRole("img", { name: "Attachment 2" })
  await userEvent.type(getByHook("chat-input-textarea"), "Compare these charts")

  // When removing the first image and pressing Escape
  await userEvent.click(screen.getByRole("button", { name: "Remove image 1" }))
  expect(getByHook("chat-input-textarea")).toHaveFocus()
  await userEvent.keyboard("{Escape}")

  // Then the drawer stays open with the remaining image and draft text
  expect(getByHook("ai-chat-window")).toBeVisible()
  expect(screen.getByRole("img", { name: "Attachment 1" })).toBeVisible()
  expect(getByHook("chat-input-textarea")).toHaveValue("Compare these charts")

  // When opening ModelPicker and pressing Escape twice
  await userEvent.click(getByHook("chat-model-picker"))
  await userEvent.keyboard("{Escape}")
  await userEvent.keyboard("{Escape}")

  // Then the drawer stays open, preserves the draft, and returns focus to the textarea
  expect(getByHook("ai-chat-window")).toBeVisible()
  expect(screen.getByRole("img", { name: "Attachment 1" })).toBeVisible()
  expect(getByHook("chat-input-textarea")).toHaveValue("Compare these charts")
  expect(getByHook("chat-input-textarea")).toHaveFocus()
})

it("preserves unsent image and text drafts across chat history and reopening the same saved chat", async () => {
  // Given a saved chat where the user attaches an image and types draft text
  const { first } = await openNotebookChat()
  act(() => reportReady(first, { acceptsImages: true }))
  await sendMessage("First turn.")
  await waitFor(() => expect(first.prompts()).toHaveLength(1))
  act(() => answer(first, "Saved reply."))
  expect(await screen.findByText("Saved reply.")).toBeVisible()

  await userEvent.upload(
    getByHook("chat-attach-image-input"),
    new File(["chart"], "chart.png", { type: "image/png" }),
  )
  await screen.findByRole("img", { name: "Attachment 1" })
  await userEvent.type(getByHook("chat-input-textarea"), "Follow-up draft")

  // When opening Chat history and returning to the same chat
  await userEvent.click(getByHook("chat-window-history"))
  await waitFor(() => expect(queryByHook("chat-input-textarea")).toBeNull())
  await userEvent.click(getByHook("chat-window-history"))

  // Then the image attachment and draft text are preserved
  expect(await screen.findByRole("img", { name: "Attachment 1" })).toBeVisible()
  expect(getByHook("chat-input-textarea")).toHaveValue("Follow-up draft")

  // When closing the AI chat window and reopening the same saved chat
  await userEvent.click(getByHook("chat-window-close"))
  await waitFor(() => expect(queryByHook("ai-chat-window")).toBeNull())
  await userEvent.click(getByHook("ai-chat-button"))

  // Then the unsent image attachment and draft text are still preserved
  expect(await screen.findByRole("img", { name: "Attachment 1" })).toBeVisible()
  expect(getByHook("chat-input-textarea")).toHaveValue("Follow-up draft")

  // When opening History and clicking New chat, the saved chat's draft does not leak into the new chat
  await userEvent.click(getByHook("chat-window-history"))
  await userEvent.click(getByHook("chat-window-new"))
  await waitFor(() => expect(getByHook("chat-input-textarea")).toHaveValue(""))
  expect(queryByHook("chat-image-attachments")).toBeNull()

  // When typing and attaching an image in the new unsent chat, then returning to it from History
  await userEvent.upload(
    getByHook("chat-attach-image-input"),
    new File(["unsent"], "unsent.png", { type: "image/png" }),
  )
  await screen.findByRole("img", { name: "Attachment 1" })
  await userEvent.type(getByHook("chat-input-textarea"), "Unsent new draft")
  await userEvent.click(getByHook("chat-window-history"))
  await waitFor(() => expect(queryByHook("chat-input-textarea")).toBeNull())
  await userEvent.click(screen.getByText("AI Assistant"))

  // Then returning to the same unsent new chat preserves both the image and draft text
  expect(await screen.findByRole("img", { name: "Attachment 1" })).toBeVisible()
  expect(getByHook("chat-input-textarea")).toHaveValue("Unsent new draft")
})

it("keeps Escape textarea refocus working after a question card mounts and clears", async () => {
  // Given a local agent chat where the agent asks a question during a turn
  const { first } = await openNotebookChat()
  await sendMessage("Check the schema.")
  await waitFor(() => expect(first.prompts()).toHaveLength(1))
  const [turn] = first.prompts()
  act(() =>
    first.receive({
      v,
      type: "agent_question",
      conversationId: turn.conversationId,
      requestId: "q-escape-refocus",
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
    }),
  )
  const questionInput = await screen.findByRole("textbox", {
    name: "Which table?",
  })

  // When the user answers the question, remounting the composer, and types a draft
  await userEvent.type(questionInput, "trades{Enter}")
  act(() => answer(first, "Done."))
  await screen.findByText("Done.")
  await userEvent.type(getByHook("chat-input-textarea"), "Unsent follow-up")

  // And opens ModelPicker and presses Escape twice
  await userEvent.click(getByHook("chat-model-picker"))
  await userEvent.keyboard("{Escape}")
  await userEvent.keyboard("{Escape}")

  // Then the drawer stays open, preserves the draft, and refocuses the textarea
  expect(getByHook("ai-chat-window")).toBeVisible()
  expect(getByHook("chat-input-textarea")).toHaveValue("Unsent follow-up")
  expect(getByHook("chat-input-textarea")).toHaveFocus()
})

it("settles a pending turn after disconnect, and says what Retry needs without an API model", async () => {
  // Given a running turn, and no API model
  const { first } = await openLocalChat({ withApiModel: false })
  await sendMessage("Describe the sample notebook.")
  await waitFor(() => expect(first.prompts()).toHaveLength(1))
  expect(screen.getByRole("button", { name: "Chat history" })).toBeDisabled()

  // When the agent disconnects
  await userEvent.click(
    screen.getByRole("button", { name: "Disconnect fake bridge" }),
  )

  // Then the turn ends with what to do. A custom agent has no command the
  // console could write.
  await screen.findByText(
    "Mock local agent is not connected. Run the connect command you started it with again, in your terminal.",
  )
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Chat history" })).toBeEnabled(),
  )
  const retry = getByHook("retry-button")
  expect(retry).toBeDisabled()
  expect(retry).toHaveAttribute("title", "Your agent is not connected")
  expect(getByHook("chat-input-textarea")).toBeDisabled()
  const note = screen.getByText(/Your agent is not connected\./)
  expect(note).toHaveTextContent(
    "Your agent is not connected. Open Assistant settings to connect an agent or configure an API model.",
  )
  await userEvent.click(
    within(note).getByRole("button", { name: "Open Assistant settings" }),
  )
  expect(
    await screen.findByRole("dialog", { name: "Assistant Settings" }),
  ).toBeVisible()
  expect(fetch).not.toHaveBeenCalled()
})

it.each([false, true])(
  "uses this tab's Read for snapshots and history when another tab changes storage (Read: %s)",
  async (read) => {
    writePermissions({ grantSchemaAccess: true, read, write: false })
    const { first, bufferId } = await openNotebookChat()
    const snapshot = vi.spyOn(notebookSnapshot, "buildSnapshot")

    writePermissions({ grantSchemaAccess: true, read: !read, write: false })
    await sendMessage("Describe the sample notebook.")
    await waitFor(() => expect(first.prompts()).toHaveLength(1))
    expect(snapshot).toHaveBeenCalledWith(bufferId, read)
    act(() => answer(first, "It is empty."))
    await screen.findByText("It is empty.")
    await waitFor(async () => {
      const saved = await aiConversationStore.getMessages(
        first.prompts()[0].conversationId,
      )
      const expected = read ? "granted" : "restricted"
      expect(saved.map((message) => message.readAccess)).toEqual([
        expected,
        expected,
      ])
    })
  },
)

const holdSnapshot = () => {
  const snapshot = gate()
  const original = notebookSnapshot.buildSnapshot
  const build = vi
    .spyOn(notebookSnapshot, "buildSnapshot")
    .mockImplementationOnce(async (id) => {
      await snapshot.promise
      return original(id)
    })
  const release = async () => {
    await snapshot.release()
    await act(async () => {
      expect(await build.mock.results[0].value).toMatchObject({ status: "ok" })
    })
  }
  return { build, release, snapshot }
}

it("shows the query preview through /effort and keeps query actions out of a fresh chat", async () => {
  const { first } = await openLocalChat({ query: true })
  act(() =>
    reportReady(first, {
      model: "mock-default",
      effort: {
        id: "effort",
        current: "high",
        choices: [
          { value: "high", name: "High", description: null, group: null },
          { value: "low", name: "Low", description: null, group: null },
        ],
      },
    }),
  )

  await sendMessage("/effort low")
  expect(getByHook("chat-command-done")).toHaveTextContent("Effort set to Low")
  expect.soft(queryByHook("chat-initial-query-box")).toBeVisible()
  expect(getByHook("button-explain-query")).toBeVisible()

  await userEvent.click(getByHook("chat-window-new"))
  await waitFor(() => expect(getByHook("chat-blank-state")).toBeVisible())

  await sendMessage("/effort low")
  expect(getByHook("chat-command-done")).toHaveTextContent("Effort set to Low")
  expect(queryByHook("button-explain-query")).not.toBeInTheDocument()
  expect(queryByHook("button-fix-query")).not.toBeInTheDocument()
  expect(getByHook("chat-window-new")).toBeDisabled()
  expect(first.prompts()).toHaveLength(0)
})

it("does not record Explain while the bridge is waiting for hello", async () => {
  // Given a query chat that lost its agent connection
  const { first, reconnect } = await openLocalChat({ query: true })
  const second = reconnect()
  await userEvent.click(getByHook("button-explain-query"))
  const feedback = await screen.findByText(/Waiting for Mock local agent/)
  expect(feedback.closest('[role="alert"]')).not.toBeNull()
  expect(first.prompts()).toHaveLength(0)
  expect(second.prompts()).toHaveLength(0)
  expect(queryByHook("chat-message-user")).not.toBeInTheDocument()
  expect(queryByHook("chat-message-error")).not.toBeInTheDocument()

  // When the quick action runs after reconnect
  act(() => ack(second, true))
  await userEvent.click(getByHook("button-explain-query"))
  await waitFor(() => expect(second.prompts()).toHaveLength(1))
  expect(JSON.stringify(second.prompts()[0].prompt)).toContain(
    "explain this SQL query",
  )
  act(() => answer(second, "This query returns one row."))
  await screen.findByText("This query returns one row.")
  await waitFor(async () => {
    const messages = await aiConversationStore.getMessages(
      second.prompts()[0].conversationId,
    )
    expect(messages.map(({ role }) => role)).toEqual(["user", "assistant"])
  })
  // Then the stored title identifies the query without an API call
  const chat = await db.ai_conversations.get(second.prompts()[0].conversationId)
  expect(chat?.conversationName).toBe("SELECT 1")
  expect(fetch).not.toHaveBeenCalled()
})

const openHistoryWithQueuedFollowUp = async () => {
  const { first, reconnect } = await openNotebookChat()
  await sendMessage("Show a sample query.")
  await waitFor(() => expect(first.prompts()).toHaveLength(1))
  const { conversationId } = first.prompts()[0]
  act(() => answer(first, "Sample query."))
  await waitFor(() => expect(getByHook("chat-window-history")).toBeEnabled())
  const second = reconnect()
  await sendMessage("Explain the sample result.")
  expect(getByHook("chat-queued-message-text")).toHaveTextContent(
    "Explain the sample result.",
  )
  await userEvent.click(getByHook("chat-window-history"))
  return { second, conversationId }
}

it.each(["chat", "history"])(
  "keeps the first notebook reply with its prompt when switching from %s during the first save",
  async (view) => {
    // Given a queued first prompt and another saved chat
    const other = await seedChat("Other sample chat")
    const otherMessages = await aiConversationStore.getMessages(other.id)
    const { bufferId, reconnect, chat } = await openNotebookChat()
    const notebook = chat.findNotebookChat(bufferId)
    if (!notebook) throw new Error("Expected a notebook chat")
    const socket = reconnect()
    const question = "Describe the sample notebook."
    const reply = "It contains a chart."
    await sendMessage(question)
    const history = () => userEvent.click(getByHook("chat-window-history"))
    if (view === "history") await history()
    const write = gate()
    const table = db.ai_conversation_messages
    const put = table.put.bind(table)
    const save = vi
      .spyOn(table, "put")
      .mockImplementationOnce((...args) =>
        Dexie.Promise.resolve(Dexie.waitFor(write.promise)).then(() =>
          put(...args),
        ),
      )
    try {
      // When the agent reconnects and the user tries to switch during the write
      act(() => ack(socket, true))
      await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
      expect(socket.prompts()).toHaveLength(0)
      if (view === "chat") {
        expect(getByHook("chat-window-history")).toBeDisabled()
        await history()
        expect(queryByHook("chat-history-list")).not.toBeInTheDocument()
      } else {
        await userEvent.click(await screen.findByText(other.conversationName))
      }
    } finally {
      await write.release()
    }
    await waitFor(() => expect(socket.prompts()).toHaveLength(1))
    expect(socket.prompts()[0].conversationId).toBe(notebook.id)
    await waitFor(async () =>
      expect(
        (await aiConversationStore.getMeta(notebook.id))?.conversationName,
      ).toBe(question),
    )
    act(() => answer(socket, reply))
    await waitFor(() => {
      // Back to chat alone no longer signals that switches are unlocked.
      expect(getByHook("chat-window-new")).toBeEnabled()
      expect(getByHook("chat-window-history")).toBeEnabled()
    })

    // Then the completed turn is durable, and ordinary switches work both ways
    expect(
      (await aiConversationStore.getMessages(notebook.id)).map(
        (m) => m.displayUserMessage ?? m.content,
      ),
    ).toEqual([question, reply])
    expect(
      (await aiConversationStore.getMeta(notebook.id))?.notebookBufferId,
    ).toBe(bufferId)
    if (view === "chat") await history()
    await userEvent.click(await screen.findByText(other.conversationName))
    await screen.findByText("Question about Other sample chat")
    expect(await aiConversationStore.getMessages(other.id)).toEqual(
      otherMessages,
    )
    await history()
    await userEvent.click(await screen.findByText(question))
    await waitFor(() => expect(screen.getByText(reply)).toBeVisible())
    expect(socket.prompts()).toHaveLength(1)
  },
)

it.each(["View chat", "Back to chat"])(
  "%s returns from chat history when the agent needs an answer",
  async (action) => {
    // Given a queued follow-up that starts while history is open
    await seedChat("Other sample chat")
    const { second, conversationId } = await openHistoryWithQueuedFollowUp()
    act(() => ack(second, true))
    await waitFor(() => expect(second.prompts()).toHaveLength(1))
    expect(second.prompts()[0].conversationId).toBe(conversationId)
    expect(queryByHook("ai-status-indicator")).toBeNull()

    // When the agent asks for input
    act(() =>
      second.receive({
        v,
        type: "agent_question",
        conversationId,
        requestId: "sample-question",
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
      }),
    )

    // Then switching chats stays locked, but either return leads to the question
    const other = screen.getByRole("button", { name: /Other sample chat/ })
    expect(other).toHaveAttribute("aria-disabled", "true")
    await userEvent.click(other)
    expect(screen.getByRole("button", { name: "New chat" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Back to chat" })).toBeVisible()
    expect(screen.getByText("Input requested")).toBeVisible()
    const back = screen.getByRole("button", { name: action })
    expect(back).toBeEnabled()
    await userEvent.click(back)
    const table = screen.getByRole("textbox", { name: "Which table?" })
    expect(table).toBeVisible()
    expect(queryByHook("ai-status-indicator")).toBeNull()
    expect(screen.getByRole("button", { name: "Chat history" })).toBeDisabled()
    await userEvent.type(table, "trades{Enter}")
    expect(second.frames.at(-1)).toEqual({
      v,
      type: "agent_question_answer",
      requestId: "sample-question",
      answers: { table: "trades" },
    })
    act(() => answer(second, "Using trades."))
    expect(await screen.findByText("Using trades.")).toBeVisible()
  },
)

it.each(["cancel", "delete"] as const)(
  "pauses a reconnecting queue during delete confirmation (%s)",
  async (decision) => {
    const { second, conversationId } = await openHistoryWithQueuedFollowUp()
    await userEvent.click(getByHook("chat-history-delete"))
    const dialog = screen.getByRole("alertdialog", {
      name: "Delete conversation",
    })
    expect(dialog).toBeVisible()

    act(() => ack(second, true))
    expect(second.prompts()).toHaveLength(0)
    if (decision === "cancel") {
      await userEvent.click(screen.getByRole("button", { name: "Cancel" }))
      await waitFor(() => expect(second.prompts()).toHaveLength(1))
      expect(second.prompts()[0].conversationId).toBe(conversationId)
      act(() => answer(second, "Sample follow-up."))
      await waitFor(async () => {
        expect(
          await aiConversationStore.getMessages(conversationId),
        ).toHaveLength(4)
      })
    } else {
      await userEvent.click(screen.getByRole("button", { name: "Delete" }))
      await waitFor(() => expect(getByHook("chat-history-empty")).toBeVisible())
      expect(await aiConversationStore.getMeta(conversationId)).toBeUndefined()
      expect(second.prompts()).toHaveLength(0)
    }
    expect(fetch).not.toHaveBeenCalled()
  },
)

it("offers retry when a reconnect cannot resume the interrupted agent turn", async () => {
  // Given a prompt that left before a second console paired
  const { first, reconnect } = await openNotebookChat()
  await sendMessage("What is two plus two?")
  await waitFor(() => expect(first.prompts()).toHaveLength(1))

  // When the same agent reports a fresh attachment
  const second = reconnect()
  act(() => {
    ack(second, false)
    reportReady(second)
  })

  // Then the lost turn settles without cancelling work in the new attachment
  await waitFor(() => expect(getByHook("retry-button")).toBeEnabled())
  expect(queryByHook("chat-stop-button")).toBeNull()
  expect(second.frames.map((frame) => frame.type)).not.toContain("agent_cancel")
})

// The bridge keeps a chat's agent session per agent and workspace. The agent
// has its earlier turns after a reconnect; an agent in another workspace gets
// them handed over.
it.each([
  {
    pairing: "a reconnect",
    agent: null,
    continuesSession: true,
    header: null,
  },
  {
    pairing: "the same agent in another workspace",
    agent: { ...mockAgent, cwd: "/tmp/other" },
    continuesSession: undefined,
    header:
      "The user talked to another assistant in this chat before switching to you. Earlier messages, oldest first:",
  },
])(
  "sends the agent its earlier turns after $pairing only when its session lacks them",
  async ({ agent, continuesSession, header }) => {
    // Given a chat turn the agent answered
    const { first, channel, reconnect, replace } = await openNotebookChat()
    const question = "What is in the sample notebook?"
    const reply = "There is a sample chart."
    await sendMessage(question)
    await waitFor(() => expect(first.prompts()).toHaveLength(1))
    const [{ conversationId }] = first.prompts()
    act(() => answer(first, reply))
    await screen.findByText(reply)
    await waitFor(async () => {
      const messages = await aiConversationStore.getMessages(conversationId)
      expect(
        messages.find((message) => message.role === "assistant"),
      ).toMatchObject({ receivedBy: [channel?.sessionId] })
    })

    // When the console pairs again and the user sends a follow-up
    let socket: MemorySocket
    if (agent) {
      socket = await replace(agent)
      expect(getLocalAgentChannel()).not.toBe(channel)
    } else {
      socket = reconnect()
      act(() => ack(socket, true))
      expect(getLocalAgentChannel()).toBe(channel)
    }
    await sendMessage("Describe its axes.")
    await waitFor(() => expect(socket.prompts()).toHaveLength(1))
    expect(socket.prompts()[0].conversationId).toBe(conversationId)
    expect(socket.prompts()[0].continuesSession).toBe(continuesSession)

    // Then the prompt carries the earlier turns only for a session without
    // them, under the header that names whose turns they were
    const sent = promptText(socket.prompts().at(-1))
    expect(sent).toMatch(/\n\nDescribe its axes\.$/)
    expect(
      sent.match(
        /<earlier_conversation>[\s\S]*<\/earlier_conversation>/,
      )?.[0] ?? null,
    ).toBe(
      header &&
        [
          "<earlier_conversation>",
          header,
          `User: ${question}`,
          `Assistant: ${reply}`,
          "There is no current canonical SQL query.",
          "</earlier_conversation>",
        ].join("\n"),
    )
    act(() => answer(socket, "It plots daily totals."))
    await screen.findByText("It plots daily totals.")
    expect(fetch).not.toHaveBeenCalled()
  },
)

it("holds a queued follow-up when the agent disconnects and confirms before sending via API", async () => {
  // Given a follow-up queued while the agent answers
  const { first } = await openNotebookChat()
  await sendMessage("Show a sample query.")
  await waitFor(() => expect(first.prompts()).toHaveLength(1))
  await sendMessage("Keep this follow-up.")
  const server = chatServer("openai", [
    fixtures.createFinalResponse("openai", "The API model answered."),
  ])

  // When the agent disconnects for good
  await userEvent.click(
    screen.getByRole("button", { name: "Disconnect fake bridge" }),
  )

  // Then Turn 1 stays retryable and nothing posts to the external API until confirmed
  await waitFor(() => expect(getByHook("retry-button")).toBeEnabled())
  expect(getByHook("retry-button")).toHaveAccessibleName(
    "Retry with GPT 5 Mini via API",
  )
  expect(server.requests).toHaveLength(0)
  expect(getByHook("chat-queued-message")).toHaveTextContent(
    "Previous reply failed and your agent is offline.",
  )

  await userEvent.click(
    screen.getByRole("button", { name: "Send with GPT 5 Mini via API" }),
  )
  await screen.findByText("The API model answered.")
  expect(server.requests).toHaveLength(1)
  expect(JSON.stringify(server.requests[0].body.input)).toContain(
    "Keep this follow-up.",
  )
  expect(queryByHook("chat-queued-message")).not.toBeInTheDocument()
})

const promptText = (prompt: AgentPromptMessage | undefined) => {
  const block = prompt?.prompt[0]
  return block?.type === "text" ? block.text : ""
}

it.each(["Control", "Meta"])(
  "offers only queueing while reconnecting, even with %s+Enter",
  async (modifier) => {
    // Given a draft that could interrupt the current answer while connected
    const { first, reconnect } = await openNotebookChat()
    await sendMessage("Describe the notebook.")
    await waitFor(() => expect(first.prompts()).toHaveLength(1))
    const { conversationId, turnId } = first.prompts()[0]
    const input = getByHook("chat-input-textarea")
    await userEvent.type(input, "Correction")
    const queue = screen.getByRole("button", { name: "Queue message" })
    expect(queue).toHaveAttribute(
      "title",
      expect.stringMatching(/Send now.*\+Enter/),
    )

    // When the bridge drops, the shortcut can only queue the draft
    const second = reconnect()
    expect(queue).toHaveAttribute("title", "Queue (Enter)")
    await userEvent.keyboard(`{${modifier}>}{Enter}{/${modifier}}`)
    expect(getByHook("chat-queued-message-text")).toHaveTextContent(
      "Correction",
    )
    const sendNow = screen.getByRole("button", { name: "Send now" })
    expect(sendNow).toBeDisabled()
    expect(sendNow).not.toHaveTextContent("↵")
    await userEvent.type(input, "Unsent draft")
    expect(getByHook("chat-send-button")).toHaveAttribute(
      "title",
      "Queue (Enter)",
    )
    expect(input).not.toHaveAccessibleDescription(/Enter/)

    // Then steering is offered again, but no interruption is replayed
    act(() => ack(second, true))
    expect(sendNow).toBeEnabled()
    expect(input).toHaveAccessibleDescription(
      /\+Enter.*queued message and this draft/,
    )
    expect(second.frames.map(({ type }) => type)).toEqual([
      "hello",
      "agent_settings",
    ])
    act(() =>
      second.receive({
        v,
        type: "agent_turn_end",
        conversationId,
        turnId,
        result: { outcome: "completed", stopReason: "end_turn", usage: null },
      }),
    )
    await waitFor(() => expect(second.prompts()).toHaveLength(1))
    expect(promptText(second.prompts()[0])).toContain("Correction")
    expect(input).toHaveValue("Unsent draft")
    act(() => answer(second, "Corrected."))
    expect(await screen.findByText("Corrected.")).toBeVisible()
  },
)

const endCancelled = (
  socket: MemorySocket,
  prompt: AgentPromptMessage,
  dispatched = true,
) =>
  act(() => {
    socket.receive({
      v,
      type: "agent_turn_end",
      conversationId: prompt.conversationId,
      turnId: prompt.turnId,
      result: {
        outcome: "completed",
        stopReason: "cancelled",
        usage: null,
        ...(!dispatched && { dispatched: false }),
      },
    })
    return Promise.resolve()
  })

it("keeps the original failed turn if a reconnect starts while Retry prepares", async () => {
  const { bufferId, first, channel, reconnect } = await openNotebookChat()
  await sendMessage("Show a sample query")
  await waitFor(() => expect(first.prompts()).toHaveLength(1))
  const [{ conversationId }] = first.prompts()
  const partial = "A sample query starts with SELECT."
  const error = "The sample answer was incomplete."
  act(() => {
    answer(first, partial, { outcome: "failed", error })
  })
  await waitFor(() => {
    expect(getByHook("retry-button")).toBeEnabled()
    expect(getByHook("chat-message-error")).toHaveTextContent(error)
    expect(screen.getByText(partial)).toBeVisible()
  })
  const original = await aiConversationStore.getMessages(conversationId)
  const { build, release, snapshot } = holdSnapshot()
  try {
    await userEvent.click(getByHook("retry-button"))
    await waitFor(() => expect(build).toHaveBeenCalledWith(bufferId, true))
    const second = reconnect()
    await release()
    const retry = getByHook("retry-button")
    expect(retry).toBeDisabled()
    await userEvent.click(retry)
    expect(second.prompts()).toHaveLength(0)
    expect(getByHook("chat-message-error")).toHaveTextContent(error)
    expect(screen.getByText(partial)).toBeVisible()
    expect(await aiConversationStore.getMessages(conversationId)).toEqual(
      original,
    )

    act(() => {
      ack(second, true)
    })
    expect(getLocalAgentChannel()).toBe(channel)
    expect(retry).toBeEnabled()
    expect(second.prompts()).toHaveLength(0)
    await userEvent.click(retry)
    await waitFor(() => expect(second.prompts()).toHaveLength(1))
    expect(second.prompts()[0].conversationId).toBe(conversationId)
    act(() => {
      answer(second, "Completed sample answer.")
    })
    await screen.findByText("Completed sample answer.")
    expect(fetch).not.toHaveBeenCalled()
  } finally {
    await snapshot.release()
  }
})

it("keeps Stop with its original chat when the bridge settles after switching", async () => {
  const { first, reconnect } = await openNotebookChat()
  const other = await seedChat("Other sample chat")
  await sendMessage("Summarize the sample notebook.")
  await waitFor(() => expect(first.prompts()).toHaveLength(1))
  const { conversationId, turnId } = first.prompts()[0]
  const partial = "The sample notebook contains a chart."
  const cancelled = "Operation has been cancelled"
  act(() =>
    first.receive({
      v,
      type: "agent_update",
      conversationId,
      turnId,
      update: {
        kind: "message_chunk",
        messageId: "sample-reply",
        text: partial,
      },
    }),
  )
  expect(await screen.findByText(partial)).toBeVisible()
  const second = reconnect()
  await userEvent.click(
    screen.getByRole("button", { name: "Stop AI generation" }),
  )
  expect(second.frames.map(({ type }) => type)).toEqual(["hello"])
  const original = await aiConversationStore.getMeta(conversationId)
  const otherMessages = await aiConversationStore.getMessages(other.id)
  const openHistory = () => userEvent.click(getByHook("chat-window-history"))
  await openHistory()
  await userEvent.click(await screen.findByText(other.conversationName))
  await waitFor(() => expect(getByHook("chat-input-textarea")).toBeVisible())
  expect(screen.queryByText(partial)).not.toBeInTheDocument()
  expect(queryByHook("chat-message-error")).not.toBeInTheDocument()
  expect(
    (await aiConversationStore.getMessages(conversationId)).at(-1),
  ).toMatchObject({
    content: partial,
    error: cancelled,
  })

  await act(() => {
    ack(second, true)
    expect(second.frames.filter(({ type }) => type === "agent_cancel")).toEqual(
      [{ v, type: "agent_cancel", conversationId, turnId }],
    )
    second.receive({
      v,
      type: "agent_turn_end",
      conversationId,
      turnId,
      result: { outcome: "completed", stopReason: "cancelled", usage: null },
    })
    return Promise.resolve()
  })
  expect(await aiConversationStore.getMessages(other.id)).toEqual(otherMessages)
  expect(queryByHook("chat-message-error")).not.toBeInTheDocument()
  await openHistory()
  await userEvent.click(await screen.findByText(original!.conversationName))
  await waitFor(() => expect(screen.getByText(partial)).toBeVisible())
  expect(getByHook("chat-message-error")).toHaveTextContent(cancelled)
  expect(getByHook("retry-button")).toBeEnabled()
  expect(fetch).not.toHaveBeenCalled()
})

const hasPrompt = (socket: MemorySocket, prompt: AgentPromptMessage) =>
  act(() =>
    socket.receive({
      v,
      type: "agent_update",
      conversationId: prompt.conversationId,
      turnId: prompt.turnId,
      update: { kind: "dispatched" },
    }),
  )

const endFailed = (socket: MemorySocket, prompt: AgentPromptMessage) =>
  act(() =>
    socket.receive({
      v,
      type: "agent_turn_end",
      conversationId: prompt.conversationId,
      turnId: prompt.turnId,
      result: { outcome: "failed", error: "The coding agent stopped." },
    }),
  )

const chatErrors = () =>
  Array.from(
    document.querySelectorAll('[data-hook="chat-message-error"]'),
    (error) => error.textContent,
  )

it("shows a message sent after Stop at work until the agent has stopped", async () => {
  // Given a stopped answer that the agent has not ended
  const { first } = await openNotebookChat()
  await sendMessage("Show a sample query.")
  await waitFor(() => expect(first.prompts()).toHaveLength(1))
  const [stopped] = first.prompts()
  hasPrompt(first, stopped)
  act(() => getByHook("chat-stop-button").click())

  // When the user sends the next message
  await sendMessage("Explain the result.")

  // Then it goes to the bridge at once, and the chat shows it without a note
  await waitFor(() => expect(first.prompts()).toHaveLength(2))
  expect(getByHook("chat-stop-button")).toBeEnabled()
  expect(chatErrors()).toEqual(["Operation has been cancelled"])

  // And it is answered once the agent has stopped
  await endCancelled(first, stopped)
  act(() => answer(first, "Sample explanation."))
  expect(await screen.findByText("Sample explanation.")).toBeVisible()
  expect(chatErrors()).toEqual(["Operation has been cancelled"])
  expect(fetch).not.toHaveBeenCalled()
})

it.each(["Retry", "a new message"])(
  "keeps a message that failed before the agent had stopped, and its notebook events, for %s",
  async (next) => {
    // Given a stopped answer that the agent has not ended
    const { bufferId, first } = await openNotebookChat()
    await sendMessage("Show a sample query.")
    await waitFor(() => expect(first.prompts()).toHaveLength(1))
    const [stopped] = first.prompts()
    hasPrompt(first, stopped)
    act(() => getByHook("chat-stop-button").click())

    // When the user deletes a cell and sends a message, which waits, and the
    // agent's process ends
    emitUserAction({
      kind: "user_deleted_cell",
      bufferId,
      cellId: "sample-cell",
    })
    await sendMessage("Explain the result.")
    await waitFor(() => expect(first.prompts()).toHaveLength(2))
    endFailed(first, stopped)
    endFailed(first, first.prompts()[1])

    // Then the chat says so, and offers Retry
    await waitFor(() =>
      expect(chatErrors()).toEqual([
        "Operation has been cancelled",
        "The coding agent stopped.Retry",
      ]),
    )
    expect(getByHook("retry-button")).toBeEnabled()

    // And the next prompt carries the deleted cell. The agent never read the
    // failed message: Retry sends it again, and a new message takes it along.
    if (next === "Retry") await userEvent.click(getByHook("retry-button"))
    else await sendMessage("So, the chart?")
    await waitFor(() => expect(first.prompts()).toHaveLength(3))
    const text = promptText(first.prompts()[2])
    expect(text).toContain("sample-cell")
    expect(text.includes("<earlier_conversation>")).toBe(next !== "Retry")
    expect(text).not.toContain("Show a sample query.")
    expect(text.split("Explain the result.")).toHaveLength(2)
    act(() => answer(first, "Sample explanation."))
    expect(await screen.findByText("Sample explanation.")).toBeVisible()
    expect(fetch).not.toHaveBeenCalled()
  },
)

const GRANTED = { grantSchemaAccess: true, read: true, write: true }
it.each([
  {
    waitsFor: "the stopped answer",
    lowered: { ...GRANTED, read: false, write: false },
    error:
      "Read permission changed. Retry to send without the earlier context.",
  },
  {
    waitsFor: "the agent to start",
    lowered: { ...GRANTED, read: false, write: false },
    error:
      "Read permission changed. Retry to send without the earlier context.",
  },
  {
    waitsFor: "the stopped answer",
    lowered: { ...GRANTED, write: false },
    error: null,
  },
])(
  "takes back a message that waits for $waitsFor when the user turns off what it may contain: $lowered",
  async ({ waitsFor, lowered, error }) => {
    // Given a message that the agent does not have yet
    writePermissions(GRANTED)
    const { first, channel, setPermissions } = await openLocalChat({
      starting: waitsFor === "the agent to start",
    })
    const sent: AgentPromptMessage[] = []
    const send = async (text: string) => {
      await sendMessage(text)
      await waitFor(() => expect(first.prompts()).toHaveLength(sent.length + 1))
      sent.push(first.prompts()[sent.length])
      return sent[sent.length - 1]
    }
    if (waitsFor === "the stopped answer") {
      hasPrompt(first, await send("Show a sample query."))
      act(() => getByHook("chat-stop-button").click())
    }
    const waiting = await send("Explain the result.")

    // When
    setPermissions(lowered)

    // Then only a message that may contain more than it is allowed to is taken
    // back, also if the connection drops now, and the chat says so
    const cancels = first.frames.filter(
      (frame) =>
        frame.type === "agent_cancel" &&
        (frame as { turnId?: string }).turnId === waiting.turnId,
    )
    expect(cancels).toHaveLength(error ? 1 : 0)
    const { conversationId, turnId } = waiting
    expect(channel!.resumeState().turns).toContainEqual({
      conversationId,
      turnId,
      ...(error && { cancelled: true }),
    })
    if (error) {
      await endCancelled(first, waiting, false)
      await waitFor(() => expect(chatErrors().at(-1)).toBe(`${error}Retry`))

      // And Retry sends it again
      const before = first.prompts().length
      await userEvent.click(getByHook("retry-button"))
      await waitFor(() => expect(first.prompts()).toHaveLength(before + 1))
      expect(promptText(first.prompts().at(-1))).toContain(
        "Explain the result.",
      )
    }
    act(() => answer(first, "Sample explanation."))
    expect(await screen.findByText("Sample explanation.")).toBeVisible()
    expect(fetch).not.toHaveBeenCalled()
  },
)

it.each(["a command", "a snapshot", "a later edit", "a newer tool read"])(
  "credits only delivered notebook revisions after a follow-up that failed: %s",
  async (next) => {
    // Given a notebook chat whose agent has the original note
    const { bufferId, first } = await openNotebookChat()
    const save = (value: string) =>
      act(async () => {
        signalUserEdit(bufferId)
        await db.buffers.update(bufferId, {
          notebookViewState: {
            cells: [{ id: "note", type: "markdown", position: 0, value }],
          },
        })
      })
    const savedNote = async () =>
      (await db.buffers.get(bufferId))?.notebookViewState?.cells[0].value
    await save("Original note")
    act(() =>
      reportReady(first, {
        commands: [{ name: "review", description: "Review", hint: null }],
      }),
    )
    await sendMessage("Inspect the note.")
    await waitFor(() => expect(first.prompts()).toHaveLength(1))
    const [stopped] = first.prompts()
    expect(promptText(stopped)).toContain("Original note")

    // When the user stops the answer and edits the note, and a follow-up fails
    // before the agent has it.
    hasPrompt(first, stopped)
    act(() => getByHook("chat-stop-button").click())
    await save("Revised note")
    await sendMessage("Check my edit.")
    await waitFor(() => expect(first.prompts()).toHaveLength(2))
    const failed = first.prompts()[1]
    expect(promptText(failed)).toContain("Revised note")
    endFailed(first, stopped)
    endFailed(first, failed)
    await screen.findByText("The coding agent stopped.")
    await sendMessage(next === "a command" ? "/review" : "Review the note.")
    await waitFor(() => expect(first.prompts()).toHaveLength(3))
    const review = first.prompts()[2]
    expect(review.conversationId).toBe(stopped.conversationId)
    if (next === "a command") expect(promptText(review)).toBe("/review")
    else expect(promptText(review)).toContain("Revised note")

    const call = async (requestId: string, value?: string) => {
      act(() =>
        first.receive({
          v,
          type: "tool_call",
          conversationId: review.conversationId,
          requestId,
          name: value ? "update_cell" : "get_notebook_state",
          arguments: {
            buffer_id: bufferId,
            ...(value && { cell_id: "note", value }),
          },
          deadlineMs: null,
        }),
      )
      return waitFor(() => {
        const result = first.frames.find(
          (frame): frame is ToolResultMessage =>
            frame.type === "tool_result" &&
            "requestId" in frame &&
            frame.requestId === requestId,
        )
        if (!result) throw new Error(`Waiting for ${requestId}`)
        return result
      })
    }
    if (next === "a later edit" || next === "a newer tool read") {
      await save("Later edit")
    }
    if (next === "a newer tool read") {
      const read = await call("read")
      expect(read.isError).toBe(false)
      expect(textOf(read.content[0])).toContain("Later edit")
    }
    if (next !== "a command") {
      act(() =>
        first.receive({
          v,
          type: "agent_update",
          conversationId: review.conversationId,
          turnId: review.turnId,
          update: { kind: "thought_chunk", text: "Reviewing" },
        }),
      )
    }

    // Then a delivered snapshot or fresh tool result permits the edit.
    // A command alone cannot replace the revision from the failed prompt.
    const edit = await call("edit", "Suggested note")
    act(() => answer(first, "Review complete."))
    await screen.findByText("Review complete.")
    if (next === "a command" || next === "a later edit") {
      expect(await savedNote()).toBe(
        next === "a command" ? "Revised note" : "Later edit",
      )
      expect(edit.isError).toBe(true)
      expect(textOf(edit.content[0])).toContain(STATE_STALE_MESSAGE)
    } else {
      expect(edit.isError).toBe(false)
      expect(await savedNote()).toBe("Suggested note")
    }
  },
)

it("cancels an active local agent turn before closing when MCPBridgeProvider unmounts", async () => {
  // Given a connected local agent running a turn
  const { first, unmount } = await openNotebookChat()
  await sendMessage("Describe the sample notebook.")
  await waitFor(() => expect(first.prompts()).toHaveLength(1))
  const [prompt] = first.prompts()

  // When the console tree containing MCPBridgeProvider unmounts
  unmount()

  // Then agent_cancel was sent before the WebSocket closed
  expect(first.readyState).toBe(3)
  expect(getLocalAgentChannel()).toBeNull()
  expect(first.frames.filter((frame) => frame.type === "agent_cancel")).toEqual(
    [
      expect.objectContaining({
        type: "agent_cancel",
        conversationId: prompt.conversationId,
        turnId: prompt.turnId,
      }),
    ],
  )
})

it("preserves local-agent Read provenance across API-model Retry and reconnect", async () => {
  // Given a chat whose only local-agent turn ran with Read, failed on
  // disconnect, and was replaced via an API-model Retry
  writePermissions({ grantSchemaAccess: true, read: true, write: false })
  const { first, replace, setPermissions } = await openNotebookChat()
  await sendMessage("Summarize trades.")
  await waitFor(() => expect(first.prompts()).toHaveLength(1))
  const { conversationId } = first.prompts()[0]
  await userEvent.click(
    screen.getByRole("button", { name: "Disconnect fake bridge" }),
  )
  await waitFor(() => expect(getByHook("retry-button")).toBeEnabled())
  const server = chatServer("openai", [
    fixtures.createFinalResponse("openai", "API retry answer."),
    fixtures.createFinalResponse("openai", "Restricted follow-up."),
  ])
  await userEvent.click(getByHook("retry-button"))
  await screen.findByText("API retry answer.")
  await waitFor(() => expect(getByHook("chat-window-history")).toBeEnabled())

  // Leave and reopen the chat so ConversationSession reloads fresh from IndexedDB
  await userEvent.click(getByHook("chat-window-new"))
  await waitFor(() => expect(getByHook("chat-blank-state")).toBeVisible())
  await userEvent.click(getByHook("chat-window-history"))
  await userEvent.click(await screen.findByText("Summarize trades."))
  await screen.findByText("API retry answer.")

  // When a fresh local-agent channel reconnects with that permission revoked
  setPermissions({ grantSchemaAccess: true, read: false, write: false })
  const replacement = await replace()
  await sendMessage("Continue from the earlier session.")
  await waitFor(() => expect(replacement.prompts()).toHaveLength(1))
  act(() => answer(replacement, "Session-derived summary."))
  await screen.findByText("Session-derived summary.")
  await waitFor(() => expect(getByHook("chat-window-history")).toBeEnabled())

  // Then conversation provenance survived Retry, stamped the local-agent
  // turn as granted, and withheld its reply from a restricted API follow-up
  const meta = await aiConversationStore.getMeta(conversationId)
  expect(meta).toMatchObject({
    localAgentHadReadAccess: true,
    localAgentHadSchemaAccess: true,
  })
  const saved = await aiConversationStore.getMessages(conversationId)
  expect(saved.at(-1)).toMatchObject({
    content: "Session-derived summary.",
    readAccess: "granted",
    schemaAccess: "granted",
  })

  await userEvent.click(getByHook("chat-model-picker"))
  const pickerMenu = within(getByHook("chat-model-picker-menu"))
  await userEvent.click(pickerMenu.getByText("OpenAI"))
  await userEvent.click(pickerMenu.getByText("GPT 5 Mini"))
  expect(getByHook("chat-model-picker")).toHaveTextContent("GPT 5 Mini")
  vi.setSystemTime(Date.now() + 3000)
  await sendMessage("What did we see earlier?")
  await waitFor(() => expect(server.requests).toHaveLength(2))
  await screen.findByText("Restricted follow-up.")
  expect(JSON.stringify(server.requests[1].body.input)).not.toContain(
    "Session-derived summary.",
  )
})

it.each([
  { successor: "an API model", drawer: "open" },
  { successor: "an API model", drawer: "closed" },
  { successor: "another agent", drawer: "open" },
  { successor: "another agent", drawer: "closed" },
])(
  "holds an idle message queued while reconnecting until the user confirms $successor, with the drawer $drawer",
  async ({ successor, drawer }) => {
    // Given an idle prompt queued while the agent is reconnecting
    const server = chatServer("openai", [
      fixtures.createFinalResponse("openai", "Confirmed reply."),
    ])
    const { reconnect, replace } = await openNotebookChat()
    let waiting = reconnect()
    await sendMessage("Analyze internal_salaries table.")
    expect(getByHook("chat-queued-message")).toHaveTextContent(
      "Waiting for Mock local agent.",
    )
    if (drawer === "closed") {
      await userEvent.click(getByHook("chat-window-close"))
      expect(queryByHook("ai-chat-window")).not.toBeInTheDocument()
    }

    // When reconnect attempts exhaust, and another agent may pair
    for (let attempt = 1; attempt <= MAX_RECONNECT_ATTEMPTS; attempt++) {
      act(() => {
        waiting.close(1006)
      })
      if (attempt < MAX_RECONNECT_ATTEMPTS) {
        act(() => {
          document.dispatchEvent(new Event("visibilitychange"))
        })
        const next = sockets.at(-1)!
        act(() => next.open())
        waiting = next
      }
    }
    expect(getLocalAgentChannel()).toBeNull()
    const replacement =
      successor === "another agent"
        ? await replace({
            id: "other-local",
            label: "Other local agent",
            cwd: "/tmp/other-workspace",
          })
        : null
    await act(async () => {
      await Promise.resolve()
    })

    // Then nothing goes to the external API or the other agent silently
    expect(server.requests).toHaveLength(0)
    expect(replacement?.prompts() ?? []).toHaveLength(0)
    if (drawer === "closed") {
      await userEvent.click(
        screen.getByRole("button", { name: "Open sample chat" }),
      )
      await waitFor(() =>
        expect(getByHook("chat-queued-message")).toBeVisible(),
      )
    }
    expect(getByHook("chat-queued-message")).toHaveTextContent(
      replacement
        ? "A different agent or workspace is connected. Send with Other local agent, edit, or remove this message."
        : "Your agent is offline.",
    )

    // And confirming sends the message to the one the button names
    await userEvent.click(
      screen.getByRole("button", {
        name: replacement
          ? "Send with Other local agent"
          : "Send with GPT 5 Mini via API",
      }),
    )
    if (replacement) {
      await waitFor(() => expect(replacement.prompts()).toHaveLength(1))
      act(() => answer(replacement, "Confirmed reply."))
    }
    await screen.findByText("Confirmed reply.")
    expect(server.requests).toHaveLength(replacement ? 0 : 1)
    expect(
      replacement
        ? promptText(replacement.prompts()[0])
        : JSON.stringify(server.requests[0].body.input),
    ).toContain("Analyze internal_salaries table.")
    expect(queryByHook("chat-queued-message")).not.toBeInTheDocument()
  },
)

it.each([
  ["beginTurn", "openSnapshot"],
  ["saveBeforeSend", "updateMeta"],
] as const)(
  "auto-dispatches a queued follow-up once after reconnect when WebSocket drops transiently during %s",
  async (_step, storage) => {
    // Given a saved local-agent chat whose follow-up pauses inside that step of its session
    writePermissions({ grantSchemaAccess: true, read: true, write: false })
    const { first, reconnect } = await openNotebookChat()
    await sendMessage("First saved question.")
    await waitFor(() => expect(first.prompts()).toHaveLength(1))
    act(() => answer(first, "First saved answer."))
    await screen.findByText("First saved answer.")
    await waitFor(() => expect(getByHook("chat-window-history")).toBeEnabled())

    const openGate = gate()
    const original = aiConversationStore[storage].bind(aiConversationStore) as (
      ...args: unknown[]
    ) => Promise<never>
    const storageSpy = vi
      .spyOn(aiConversationStore, storage)
      .mockImplementationOnce(async (...args: unknown[]) => {
        await openGate.promise
        return original(...args)
      })

    const followUp = "Follow-up sent right before disconnect."
    try {
      // When the WebSocket enters reconnecting during that step
      await sendMessage(followUp)
      await waitFor(() => expect(storageSpy).toHaveBeenCalledTimes(1))
      const second = reconnect()
      await openGate.release()

      // Then the entry waits for the agent instead of becoming held by Stop
      await waitFor(() =>
        expect(getByHook("chat-queued-message")).toHaveTextContent(
          "Waiting for Mock local agent.",
        ),
      )
      expect(getByHook("chat-queued-message")).not.toHaveTextContent(
        "Queued message held",
      )

      // And once the socket reconnects, it auto-dispatches cleanly
      act(() => ack(second, true))
      await waitFor(() => expect(second.prompts()).toHaveLength(1))
      expect(promptText(second.prompts()[0])).toContain(followUp)
      expect(queryByHook("chat-queued-message")).not.toBeInTheDocument()
      act(() => answer(second, "Reconnected answer."))
      await screen.findByText("Reconnected answer.")
      expect([first, second].map((socket) => socket.prompts().length)).toEqual([
        1, 1,
      ])
      expect(screen.getAllByText(followUp)).toHaveLength(1)
    } finally {
      await openGate.release()
    }
  },
)

it("keeps a queued agent command held when stopped via AIStatusIndicator, retried, and stopped again in ChatInput", async () => {
  // Given a paired local agent advertising /review with Turn 1 running and /review queued
  const { first } = await openNotebookChat()
  act(() =>
    reportReady(first, {
      commands: [{ name: "review", description: "Review", hint: null }],
    }),
  )
  await sendMessage("Analyze the trades table.")
  await waitFor(() => expect(first.prompts()).toHaveLength(1))
  const [turn1] = first.prompts()
  await sendMessage("/review")
  expect(getByHook("chat-queued-message-text")).toHaveTextContent("/review")

  // When the user closes the drawer and stops Turn 1 from AIStatusIndicator
  await userEvent.click(getByHook("chat-window-close"))
  expect(queryByHook("ai-chat-window")).not.toBeInTheDocument()
  await userEvent.click(getByHook("ai-status-stop"))
  await endCancelled(first, turn1)

  // And reopens the chat, retries Turn 1, and clicks Stop in ChatInput on Turn 2
  await userEvent.click(getByHook("ai-status-view-chat"))
  await waitFor(() => expect(getByHook("chat-queued-message")).toBeVisible())
  expect(getByHook("chat-queued-message")).toHaveTextContent(
    "Command held. Choose Edit to restore it, or remove it.",
  )
  const retry = await waitFor(() => {
    const button = getByHook("retry-button")
    expect(button).toBeEnabled()
    return button
  })
  await userEvent.click(retry)
  await waitFor(() => expect(first.prompts()).toHaveLength(2))
  const turn2 = first.prompts()[1]
  await userEvent.click(getByHook("chat-stop-button"))
  await endCancelled(first, turn2)

  // Then /review stays durably held instead of auto-dispatching as Turn 3
  expect(first.prompts()).toHaveLength(2)
  expect(queryByHook("chat-stop-button")).not.toBeInTheDocument()
  expect(getByHook("chat-queued-message-text")).toHaveTextContent("/review")
  expect(getByHook("chat-queued-message")).toHaveTextContent(
    "Command held. Choose Edit to restore it, or remove it.",
  )
  expect(queryByHook("chat-queued-send-now")).not.toBeInTheDocument()
  expect(fetch).not.toHaveBeenCalled()
})

it.each(["the drawer", "the floating status"] as const)(
  "keeps a message queued for the agent held after the user stops an API model's reply from %s and picks the agent again",
  async (stoppedFrom) => {
    // Given a failed agent reply and a follow-up queued while the agent reconnects
    const { first, reconnect } = await openNotebookChat()
    const pause = gate()
    const server = chatServer("openai", [
      async () => {
        await pause.promise
        return fixtures.createFinalResponse("openai", "Too late.")
      },
    ])
    await sendMessage("Analyze the trades table.")
    await waitFor(() => expect(first.prompts()).toHaveLength(1))
    act(() =>
      answer(first, "", { outcome: "failed", error: "Usage limit reached." }),
    )
    await waitFor(() => expect(getByHook("retry-button")).toBeEnabled())
    const second = reconnect()
    await sendMessage("Break down by department.")
    expect(getByHook("chat-queued-message-text")).toHaveTextContent(
      "Break down by department.",
    )

    // When the user picks an API model, retries on it, stops that reply,
    // and picks the agent again once it is back
    await userEvent.click(getByHook("chat-model-picker"))
    const apiMenu = within(getByHook("chat-model-picker-menu"))
    await userEvent.click(apiMenu.getByText("OpenAI"))
    await userEvent.click(apiMenu.getByText("GPT 5 Mini"))
    expect(getByHook("chat-queued-message")).toHaveTextContent(
      "This message was written for your agent.",
    )
    await userEvent.click(getByHook("retry-button"))
    await waitFor(() => expect(server.requests).toHaveLength(1))
    if (stoppedFrom === "the drawer") {
      await userEvent.click(getByHook("chat-stop-button"))
    } else {
      await userEvent.click(getByHook("chat-window-close"))
      await userEvent.click(getByHook("ai-status-stop"))
      await userEvent.click(getByHook("ai-status-view-chat"))
      await waitFor(() =>
        expect(getByHook("chat-queued-message")).toBeVisible(),
      )
    }
    await pause.release()
    await waitFor(() =>
      expect(queryByHook("chat-stop-button")).not.toBeInTheDocument(),
    )
    expect(getByHook("chat-input-textarea")).toHaveValue("")
    expect(getByHook("chat-queued-message")).toHaveTextContent(
      "Queued message held. Choose Edit to restore it, or remove it.",
    )

    act(() => {
      ack(second, true)
      reportReady(second)
    })
    await userEvent.click(getByHook("chat-model-picker"))
    const agentMenu = within(getByHook("chat-model-picker-menu"))
    await userEvent.click(agentMenu.getAllByText("Mock local agent").at(-1)!)
    await userEvent.click(agentMenu.getByText("Default model"))
    expect(getByHook("chat-model-picker")).toHaveTextContent("Mock local agent")
    await act(async () => {
      await Promise.resolve()
    })

    // Then the stopped message is not sent to the agent until the user edits it
    expect(first.prompts()).toHaveLength(1)
    expect(second.prompts()).toHaveLength(0)
    expect(queryByHook("chat-stop-button")).not.toBeInTheDocument()
    expect(getByHook("chat-input-textarea")).toHaveValue("")
    expect(getByHook("chat-queued-message-text")).toHaveTextContent(
      "Break down by department.",
    )
    expect(getByHook("chat-queued-message")).toHaveTextContent(
      "Queued message held. Choose Edit to restore it, or remove it.",
    )
    expect(queryByHook("chat-queued-send-now")).not.toBeInTheDocument()
    expect(server.requests).toHaveLength(1)

    await userEvent.click(screen.getByRole("button", { name: "Edit" }))
    expect(queryByHook("chat-queued-message")).not.toBeInTheDocument()
    expect(getByHook("chat-input-textarea")).toHaveValue(
      "Break down by department.",
    )
    expect(first.prompts()).toHaveLength(1)
    expect(second.prompts()).toHaveLength(0)
  },
)

it("returns a message stopped outside the drawer to the composer when another agent takes over before it opens", async () => {
  // Given a follow-up queued for the agent and the drawer closed
  const { first, replace } = await openNotebookChat()
  await sendMessage("Analyze the trades table.")
  await waitFor(() => expect(first.prompts()).toHaveLength(1))
  const [turn1] = first.prompts()
  await sendMessage("Keep this follow-up.")
  await userEvent.click(getByHook("chat-window-close"))

  // When the user stops the reply outside the drawer and the agent is gone
  // by the time they open the chat
  await userEvent.click(getByHook("ai-status-stop"))
  await endCancelled(first, turn1)
  const replacement = await replace({
    id: "other",
    label: "Other agent",
    cwd: "/tmp/other",
  })
  await userEvent.click(
    screen.getByRole("button", { name: "Open sample chat" }),
  )

  // Then nothing offers to send it, and it is a draft again
  await waitFor(() =>
    expect(getByHook("chat-input-textarea")).toHaveValue(
      "Keep this follow-up.",
    ),
  )
  expect(queryByHook("chat-queued-message")).not.toBeInTheDocument()
  expect(replacement.prompts()).toHaveLength(0)
  expect(fetch).not.toHaveBeenCalled()
})
