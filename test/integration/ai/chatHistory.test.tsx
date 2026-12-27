// @vitest-environment jsdom
import {
  renderChat,
  openChat,
  getByHook,
  queryByHook,
  seedChat,
  getAllByHook,
  chatServer,
  fixtures,
  sendMessage,
  gate,
} from "./support/chatHarness"
import React from "react"
import { Dexie } from "dexie"
import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, waitFor, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { db } from "../../../src/store/db"
import { compressMessages } from "../../../src/store/compression"
import { Button } from "../../../src/components/Button"
import { useAIQuickActions } from "../../../src/hooks/useAIQuickActions"
import {
  raw,
  table,
} from "../../../src/scenes/Schema/TableDetailsDrawer/test/catalogFixtures"
import {
  useAIConversation,
  useAIConversationActions,
} from "../../../src/providers/AIConversationProvider"
import { aiConversationStore } from "../../../src/store/aiConversations"
import type { AiAssistantSettings } from "../../../src/providers/LocalStorageProvider/types"
import {
  AIOperationStatus,
  type OperationHistory,
} from "../../../src/providers/AIStatusProvider"

describe("chat history", () => {
  it.each(["close", "delete"])(
    "keeps navigation usable after another tab chooses %s during the first reply",
    async (action) => {
      // Given an ordinary first question awaiting its answer
      const other = await seedChat("Other", { updatedAt: 1 })
      const reply = gate()
      const server = chatServer("openai", [
        async () => {
          await reply.promise
          return fixtures.createFinalResponse("openai", "At noon.")
        },
      ])
      let first!: ReturnType<typeof useAIConversation>
      let second!: ReturnType<typeof useAIConversation>
      const Capture = ({ tab }: { tab: number }) => {
        const chat = useAIConversation()
        if (tab === 1) first = chat
        else second = chat
        return null
      }
      renderChat("openai", <Capture tab={1} />)
      await openChat()
      await screen.findByText("Question about Other")
      await userEvent.click(getByHook("chat-window-new"))
      await waitFor(() => expect(getByHook("chat-blank-state")).toBeVisible())
      const id = first.chatWindowState.activeConversationId!
      try {
        await sendMessage("What time?")
        await waitFor(() => expect(server.requests).toHaveLength(1))
        // When a second drawer opens that same chat and closes or deletes it
        const view = renderChat("openai", <Capture tab={2} />)
        await openChat()
        await waitFor(() =>
          expect(second.chatWindowState.activeConversationId).toBe(id),
        )
        if (action === "close") {
          expect(getAllByHook("chat-message-user")[1]).toHaveTextContent(
            "What time?",
          )
          act(() => second.closeChatWindow())
        } else {
          await act(() => second.deleteConversation(id))
          await waitFor(() =>
            expect(first.conversationMetas.has(id)).toBe(false),
          )
        }
        view.unmount()
        if (action === "delete") {
          // Do not wait for the deleted chat's provider to finish.
          await openChat()
          await screen.findByText("Question about Other")
        }
      } finally {
        await reply.release()
      }

      // Then no delayed save resurrects a deletion or strands the first drawer
      if (action === "close") {
        await waitFor(async () =>
          expect(
            (await aiConversationStore.getMessages(id)).map(
              (m) => m.displayUserMessage ?? m.content,
            ),
          ).toEqual(["What time?", "At noon."]),
        )
      }
      if (action === "close") await act(() => first.openChatWindow(other.id))
      expect(screen.getByText("Question about Other")).toBeVisible()
      if (action === "delete") {
        expect(await aiConversationStore.getMeta(id)).toBeUndefined()
        expect(await aiConversationStore.getMessages(id)).toEqual([])
      }
    },
  )

  it.each([false, true])(
    "discards a legacy empty chat on close unless another tab saved it (sent: %s)",
    async (sent) => {
      // Given the metadata-only draft stored by the previous console
      await seedChat("Earlier", { updatedAt: 1 })
      await db.ai_conversations.add({
        id: "draft",
        conversationName: "AI Assistant",
        updatedAt: Date.now(),
        hasMessages: false,
      })
      renderChat()
      await openChat()
      await waitFor(() => expect(getByHook("chat-blank-state")).toBeVisible())

      // When the drawer closes, possibly after a first send elsewhere
      if (sent)
        await aiConversationStore.saveFirstMessage("draft", [
          { id: "q", role: "user", content: "Keep me", timestamp: Date.now() },
        ])
      await userEvent.click(getByHook("chat-window-close"))

      // Then only a still-empty draft disappears
      await waitFor(async () =>
        expect(await db.ai_conversations.count()).toBe(sent ? 2 : 1),
      )
      await openChat()
      await screen.findByText(sent ? "Keep me" : "Question about Earlier")
    },
  )

  it("keeps unsent drafts private to their drawer until the first send", async () => {
    // Given
    renderChat()
    await openChat()
    expect(getByHook("chat-blank-state")).toBeVisible()
    await userEvent.type(getByHook("chat-input-textarea"), "Draft")
    const second = renderChat()
    await openChat()
    await waitFor(() =>
      expect(getAllByHook("chat-blank-state")).toHaveLength(2),
    )
    await userEvent.click(getAllByHook("chat-window-close")[1])
    second.unmount()
    expect(await db.ai_conversations.count()).toBe(0)
    expect(getByHook("chat-input-textarea")).toHaveValue("Draft")

    // When
    await userEvent.click(getByHook("chat-window-close"))

    // Then
    expect(queryByHook("ai-chat-window")).not.toBeInTheDocument()
    await waitFor(async () => {
      expect(await db.ai_conversations.count()).toBe(0)
      expect(await db.ai_conversation_messages.count()).toBe(0)
    })
    await openChat()
    expect(getByHook("chat-blank-state")).toBeVisible()
    expect(getByHook("chat-input-textarea")).toHaveValue("")
  })

  it.each([
    { way: "New chat", title: "AI Assistant", keeps: true },
    { way: "Explain schema", title: "trades", keeps: true, sends: true },
    { way: "a chat from History", title: "Other", keeps: false },
  ])(
    "moves the unsent message to the chat opened with $way: $keeps",
    async ({ way, title, keeps, sends = false }) => {
      // Given a chat with messages and a text that was not sent
      const reply = gate()
      const server = chatServer("openai", [
        async () => {
          await reply.promise
          return fixtures.createFinalResponse("openai", "The answer.")
        },
      ])
      server.other = (request) => {
        const query = new URL(request.url).searchParams.get("query") ?? ""
        if (query.startsWith("tables()")) return Response.json(raw([table()]))
        return Response.json(raw([{ ddl: "CREATE TABLE trades (p DOUBLE);" }]))
      }
      await seedChat("Other", { updatedAt: 1 })
      await seedChat("Earlier", { updatedAt: 2 })
      const openFromHistory = async (name: string) => {
        await userEvent.click(getByHook("chat-window-history"))
        await userEvent.click(await screen.findByText(name))
        await screen.findByText(`Question about ${name}`)
      }
      const ExplainSchema = () => {
        const { handleExplainSchema } = useAIQuickActions()
        return (
          <Button
            onClick={() => void handleExplainSchema(1, "trades", "table")}
          >
            Explain schema
          </Button>
        )
      }
      renderChat("openai", <ExplainSchema />)
      await openChat()
      await screen.findByText("Question about Earlier")
      const box = getByHook("chat-input-textarea")
      await userEvent.type(box, "Unsent question")

      // When the user opens another chat
      if (way === "New chat")
        await userEvent.click(getByHook("chat-window-new"))
      else if (way === "a chat from History") await openFromHistory("Other")
      else await userEvent.click(screen.getByRole("button", { name: way }))
      await waitFor(() =>
        expect(getByHook("chat-window-title")).toHaveTextContent(title),
      )

      // Then a new chat takes over the message box, neither sent nor queued
      expect(getByHook("chat-input-textarea")).toHaveValue(
        keeps ? "Unsent question" : "",
      )
      if (keeps) expect(getByHook("chat-input-textarea")).toBe(box)
      if (way === "New chat") expect(box).toHaveFocus()
      if (sends) {
        await waitFor(() => expect(server.requests).toHaveLength(1))
        expect(box).toHaveValue("Unsent question")
        await reply.release()
        await screen.findByText("The answer.")
        await waitFor(() =>
          expect(getByHook("chat-window-history")).toBeEnabled(),
        )
        expect(getByHook("chat-input-textarea")).toBe(box)
        expect(box).toHaveValue("Unsent question")
        expect(JSON.stringify(server.requests[0].body)).not.toContain(
          "Unsent question",
        )
      }
      expect(queryByHook("chat-queued-message")).not.toBeInTheDocument()
      expect(server.requests).toHaveLength(sends ? 1 : 0)

      // And the chat it was written in has an empty box
      await openFromHistory("Earlier")
      expect(getByHook("chat-input-textarea")).toHaveValue("")
    },
  )

  it("sends nothing to the old chat when Enter is pressed before New chat has opened", async () => {
    // Given New chat, waiting until the open chat is saved
    const server = chatServer("openai", [
      fixtures.createFinalResponse("openai", "At noon."),
    ])
    const earlier = await seedChat("Earlier")
    const save = gate()
    const saveMessages =
      aiConversationStore.saveMessages.bind(aiConversationStore)
    vi.spyOn(aiConversationStore, "saveMessages").mockImplementation(
      async (...args) => {
        if (args[0] === earlier.id) await save.promise
        return saveMessages(...args)
      },
    )
    renderChat()
    await openChat()
    await screen.findByText("Question about Earlier")
    await userEvent.type(getByHook("chat-input-textarea"), "What")
    await userEvent.click(getByHook("chat-window-new"))
    try {
      // When the user types on and presses Enter
      await userEvent.type(getByHook("chat-input-textarea"), " time?{Enter}")
      expect(getByHook("chat-input-textarea")).toHaveValue("What time?")
    } finally {
      await save.release()
    }

    // Then the text waits in the new chat and is sent there
    await waitFor(() => expect(getByHook("chat-blank-state")).toBeVisible())
    expect(getByHook("chat-input-textarea")).toHaveValue("What time?")
    expect(server.requests).toHaveLength(0)
    await userEvent.type(getByHook("chat-input-textarea"), "{Enter}")
    await screen.findByText("At noon.")
    expect(JSON.stringify(server.requests[0].body.input)).not.toContain(
      "Question about Earlier",
    )
    expect(await aiConversationStore.getMessages(earlier.id)).toHaveLength(1)
  })

  it("reopens the latest stored conversation when opened before the stored list loads", async () => {
    // Given
    await seedChat("Older chat")
    await seedChat("Latest chat")
    renderChat()

    // When
    fireEvent.click(screen.getByRole("button", { name: "Open AI Assistant" }))

    // Then
    await waitFor(() =>
      expect(getByHook("chat-message-user")).toHaveTextContent(
        "Question about Latest chat",
      ),
    )
    expect(await db.ai_conversations.count()).toBe(2)
  })

  it("opens saved chats offline on a local-only selection without changing the destination", async () => {
    await seedChat("Saved local chat")
    const settings = {
      modelValueFormat: 2 as const,
      selectedModel: "local-agent",
      providers: {},
    }
    const mounted = renderChat("openai", undefined, settings)
    await screen.findByRole("button", { name: "Open AI Assistant" })
    await openChat()
    expect(getByHook("chat-message-user")).toHaveTextContent(
      "Question about Saved local chat",
    )
    expect(getByHook("chat-input-textarea")).toBeDisabled()
    await userEvent.click(getByHook("chat-window-close"))
    await openChat()
    expect(getByHook("chat-input-textarea")).toBeDisabled()
    expect(
      JSON.parse(localStorage.getItem("ai.assistant.settings") ?? "{}"),
    ).toMatchObject({ selectedModel: "local-agent" })
    expect(fetch).not.toHaveBeenCalled()
    mounted.unmount()
  })

  it("opens a saved chat whose answer holds a step without a type, as an earlier build saved a tool it did not have", async () => {
    // Given
    await seedChat("Saved chat", {
      messages: [
        {
          id: crypto.randomUUID(),
          role: "user",
          content: "List my tables",
          timestamp: 1,
        },
        {
          id: crypto.randomUUID(),
          role: "assistant",
          content: "All done here.",
          timestamp: 2,
          operationHistory: [
            { type: AIOperationStatus.Processing, timestamp: 3 },
            {
              args: { failed: "Unknown tool: constructor" },
              timestamp: 4,
              endedAt: 5,
            },
            {
              type: AIOperationStatus.GeneratingResponse,
              timestamp: 6,
              content: "All done here.",
            },
          ] as OperationHistory,
        },
      ],
    })
    renderChat()

    // When
    await openChat()

    // Then
    await waitFor(() =>
      expect(getByHook("chat-message-assistant")).toHaveTextContent(
        "All done here.",
      ),
    )
    expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument()
  })

  it("shows an image-only message without displaying the agent's workspace context", async () => {
    // Given
    await seedChat("Image-only chat", {
      messages: [
        {
          id: crypto.randomUUID(),
          role: "user",
          timestamp: Date.now(),
          content: "<workspace>Internal workspace context</workspace>",
          displayUserMessage: "",
          images: [{ mimeType: "image/png", data: "iVBORw0KGgo=" }],
        },
      ],
    })
    renderChat()

    // When
    await openChat()

    // Then
    await waitFor(() => {
      const bubble = getByHook("chat-message-user")
      expect(bubble).toContainElement(getByHook("chat-image-enlarge"))
      expect(bubble).not.toHaveTextContent(/workspace/i)
    })
  })

  const sql = "SELECT 42 AS answer"
  const provider = "openai-chat-completions"
  const compactionSettings = () => {
    const settings = JSON.parse(
      fixtures.getCustomProviderConfiguredSettings({ contextWindow: 100_000 })[
        "ai.assistant.settings"
      ],
    ) as AiAssistantSettings
    settings.providers["test-provider"]!.read = true
    return settings
  }

  it("keeps the saved chart when an API follow-up compacts agent history", async () => {
    // Given a saved chart and enough history to trigger the 50k token threshold
    const settings = compactionSettings()
    const src = "data:image/png;base64,iVBORw0KGgo="
    const chart = `![Hourly trades](${src})`
    const { id } = await seedChat("Trades", {
      messages: [
        {
          id: "user",
          role: "user",
          content: "Chart these trades: " + "12:00,100 ".repeat(18_000),
          timestamp: 1,
        },
        {
          id: "chart",
          role: "assistant",
          content: chart,
          sql: "SELECT count() FROM trades",
          timestamp: 2,
        },
      ],
    })
    const server = chatServer(provider, [
      fixtures.createFinalResponse(provider, "Chart summary"),
      fixtures.createFinalResponse(provider, "Noon."),
    ])
    const view = renderChat(provider, undefined, settings)
    await openChat()

    // When the model summarizes the chat and the reply is saved
    await sendMessage("Which hour had the most trades?")
    await waitFor(async () => {
      expect((await aiConversationStore.getMessages(id)).at(-1)?.content).toBe(
        "Noon.",
      )
    })
    view.unmount()

    // Then only the provider sees the placeholder, even after a reload
    const history = JSON.stringify(server.requests[0].body.messages)
    expect(history).toContain("[image: Hourly trades]")
    expect(history).toContain("SELECT count() FROM trades")
    expect(history).not.toContain(src)
    expect(JSON.stringify(server.requests[1].body.messages)).toContain(
      "Chart summary",
    )
    db.close()
    await db.open()
    const saved = await aiConversationStore.getMessages(id)
    expect(saved.find((m) => m.id === "chart")).toMatchObject({
      content: chart,
      isCompacted: true,
    })
    renderChat(provider, undefined, settings)
    await openChat()
    expect(
      await screen.findByRole("img", { name: "Hourly trades" }),
    ).toHaveAttribute("src", src)
  })

  it.each(["current version", "v9 upgrade"])(
    "keeps both follow-ups and the other drawer's SQL rejection across switches (%s)",
    async (seed) => {
      // Given two drawers looking at the same pending suggestion
      const chart = "![Trades](data:image/png;base64,iVBORw0KGgo=)"
      const { messages, ...meta } = await seedChat("Trades", {
        currentSQL: sql,
        messages: [
          {
            id: "question",
            role: "user",
            content: "Chart the trades",
            timestamp: 1,
          },
          {
            id: "draft",
            role: "assistant",
            content: chart,
            sql,
            previousSQL: "SELECT 1",
            timestamp: 2,
          },
        ],
      })
      if (seed === "v9 upgrade") {
        // Before the payload table and transcript revisions existed.
        await db.delete()
        const legacy = new Dexie(db.name)
        legacy.version(9).stores({
          buffers: "++id, label, position, archived, archivedAt",
          editor_settings: "++id, key",
          read_notifications: "++id, newsId",
          ai_conversations:
            "id, bufferId, tableId, updatedAt, queryKey, notebookBufferId",
          ai_conversation_messages: "conversationId",
          events: "++id, created",
          notebook_results: "[bufferId+cellId], bufferId, savedAt",
        })
        await legacy
          .table("ai_conversations")
          .put({ ...meta, hasMessages: true })
        await legacy.table("ai_conversation_messages").put({
          conversationId: meta.id,
          data: compressMessages(messages),
        })
        legacy.close()
        await db.open()
      }
      const other = await seedChat("Other", { updatedAt: 1 })
      const server = chatServer(provider, [
        fixtures.createFinalResponse(provider, "Noon."),
        fixtures.createFinalResponse(provider, "UTC."),
      ])
      let actions!: ReturnType<typeof useAIConversationActions>
      const Capture = () => {
        actions = useAIConversationActions()
        return null
      }
      const drawer = renderChat(provider, <Capture />, compactionSettings())
      await openChat()
      const saved = () => aiConversationStore.getMessages(meta.id)
      const deciding = renderChat(provider, undefined, compactionSettings())
      await openChat()
      await waitFor(() =>
        expect(getAllByHook("ai-chat-window")).toHaveLength(2),
      )
      await waitFor(() =>
        expect(getAllByHook("message-action-reject")).toHaveLength(2),
      )

      // When the other drawer rejects the suggestion before the next message
      await userEvent.click(getAllByHook("message-action-reject").at(-1)!)
      await waitFor(async () =>
        expect((await saved())[2]?.content).toContain("User rejected"),
      )
      await userEvent.click(getAllByHook("chat-window-close")[1])
      await sendMessage("Which hour is busiest?")
      await waitFor(() =>
        expect(JSON.stringify(server.requests[0].body.messages)).toContain(
          "User rejected",
        ),
      )
      await screen.findByText("Noon.")
      await waitFor(() =>
        expect(getByHook("chat-window-history")).toBeEnabled(),
      )
      const first = await saved()
      expect(first.map((m) => m.displayUserMessage ?? m.content)).toEqual([
        "Chart the trades",
        chart,
        expect.stringContaining("User rejected"),
        "Which hour is busiest?",
        "Noon.",
      ])
      vi.setSystemTime(Date.now() + 3000)
      await sendMessage("What time zone?")
      await screen.findByText("UTC.")
      await waitFor(() =>
        expect(getByHook("chat-window-history")).toBeEnabled(),
      )
      const replay = JSON.stringify(server.requests[1].body.messages)
      expect(replay).toContain("User rejected")
      await act(() => actions.openChatWindow(other.id))
      expect(screen.getByText("Question about Other")).toBeVisible()
      await act(() => actions.openChatWindow(meta.id))
      expect(screen.getByText("UTC.")).toBeVisible()

      // A real conflict on the same reply: the other tab's saved version wins
      // and the switch goes ahead (the user's decision), instead of keeping
      // the chat unsaveable and refusing every switch.
      const before = await aiConversationStore.openMessages(meta.id)
      const reply = before.at(-1)!
      await aiConversationStore.saveMessages(
        meta.id,
        [...before.slice(0, -1), { ...reply, content: "GMT." }],
        { basedOn: before },
      )
      act(() => actions.updateMessage(meta.id, reply.id, { content: "EST." }))
      await act(() => actions.openChatWindow(other.id))
      expect(screen.getByText("Question about Other")).toBeVisible()
      expect(
        await screen.findByText(
          "This chat was changed in another tab. Showing its latest saved version.",
        ),
      ).toBeVisible()
      await act(() => actions.openChatWindow(meta.id))
      expect(screen.getByText("GMT.")).toBeVisible()
      expect(screen.queryByText("EST.")).not.toBeInTheDocument()
      deciding.unmount()
      drawer.unmount()
      db.close()
      await db.open()

      // Then the decision, payload and both turns survive a storage reopen.
      const reopened = await saved()
      expect(reopened[1]).toMatchObject({ content: chart, isRejected: true })
      expect((await aiConversationStore.getMeta(meta.id))?.currentSQL).toBe(
        "SELECT 1",
      )
      expect(reopened.map((m) => m.displayUserMessage ?? m.content)).toEqual([
        ...first.map((m) => m.displayUserMessage ?? m.content),
        "What time zone?",
        "GMT.",
      ])
      expect(reopened.slice(0, first.length)).toEqual(first)
    },
  )

  it("filters stored conversations and handles clear and Escape without closing too early", async () => {
    // Given
    for (const name of [
      "Database Queries",
      "Performance Tips",
      "Schema Design",
    ])
      await seedChat(name)
    renderChat()
    await openChat()
    await userEvent.click(getByHook("chat-window-history"))
    await waitFor(() =>
      expect(getAllByHook("chat-history-item")).toHaveLength(3),
    )
    const search = getByHook("chat-history-search")

    // When
    for (const name of ["Database", "Performance", "Schema"]) {
      await userEvent.clear(search)
      await userEvent.type(search, name)
      // Then
      expect(getAllByHook("chat-history-item")).toHaveLength(1)
      expect(getByHook("chat-history-title")).toHaveTextContent(name)
    }
    await userEvent.clear(search)
    await userEvent.type(search, "e")
    expect(getAllByHook("chat-history-item")).toHaveLength(3)
    await userEvent.clear(search)
    await userEvent.type(search, "xyz123")
    expect(screen.getByText("No chats match your search")).toBeVisible()
    await userEvent.click(getByHook("chat-history-search-clear"))
    expect(search).toHaveValue("")
    expect(getAllByHook("chat-history-item")).toHaveLength(3)
    await userEvent.type(search, "Database{Escape}")
    expect(search).toHaveValue("")
    expect(getByHook("ai-chat-window")).toBeVisible()
    await userEvent.keyboard("{Escape}")
    await waitFor(() =>
      expect(queryByHook("ai-chat-window")).not.toBeInTheDocument(),
    )
  })
})
