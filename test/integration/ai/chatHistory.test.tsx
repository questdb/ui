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
  settingsWithRead,
} from "./support/chatHarness"
import { describe, expect, it } from "vitest"
import { fireEvent, waitFor, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { db } from "../../../src/store/db"
import { aiConversationStore } from "../../../src/store/aiConversations"
import type { AiAssistantSettings } from "../../../src/providers/LocalStorageProvider/types"
import {
  AIOperationStatus,
  type OperationHistory,
} from "../../../src/providers/AIStatusProvider"

describe("chat history", () => {
  it("deletes an unsent conversation on close and opens a fresh conversation", async () => {
    // Given
    renderChat()
    await openChat()
    expect(getByHook("chat-blank-state")).toBeVisible()
    await waitFor(async () => expect(await db.ai_conversations.count()).toBe(1))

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

  it("keeps a user's literal Markdown while stripping inline images from assistant history", async () => {
    const userImage = "![dot](data:image/png;base64,iVBORw0KGgo=)"
    const assistantImage = "![preview](data:image/png;base64,iVBORw0KGgo=)"
    await seedChat("Markdown discussion", {
      messages: [
        {
          id: "user",
          role: "user",
          content: `Explain ${userImage}`,
          timestamp: 1,
        },
        {
          id: "assistant",
          role: "assistant",
          content: `Here is ${assistantImage}`,
          timestamp: 2,
        },
      ],
    })
    const server = chatServer("openai", [
      fixtures.createFinalResponse("openai", "That is an inline image."),
    ])
    renderChat("openai", undefined, settingsWithRead())
    await openChat()
    await sendMessage("What was the exact Markdown syntax?")
    await screen.findByText("That is an inline image.")
    const history = JSON.stringify(server.requests[0]?.body.input)
    expect(history).toContain(userImage)
    expect(history).toContain("Here is [image: preview]")
    expect(history).not.toContain(assistantImage)
  })

  const sql = "SELECT 42 AS answer"
  it.each([
    { content: "I suggested a number.", read: true },
    { content: null, read: true },
    { content: `Try ${sql}`, read: true },
    { content: "I suggested a number.", read: false },
  ])(
    "sends the pending agent SQL once in eligible API history (reply: $content, Read: $read)",
    async ({ content, read }) => {
      // Given a saved agent suggestion, separate from the agent's reply
      await seedChat("A number", {
        currentSQL: sql,
        messages: [
          { id: "ask", role: "user", content: "Pick a number", timestamp: 1 },
          {
            id: "draft",
            role: "assistant",
            addressedToLocalAgentSessionId: "earlier-agent",
            readAccess: "granted",
            schemaAccess: "granted",
            content,
            sql,
            previousSQL: "",
            timestamp: 2,
          },
        ],
      })
      const server = chatServer("openai", [
        fixtures.createFinalResponse("openai", "Done."),
      ])
      renderChat("openai", undefined, read ? settingsWithRead() : undefined)
      await openChat()

      // When the follow-up does not repeat the query
      await sendMessage("Double it")
      await screen.findByText("Done.")

      // Then the request includes the draft only when it can replay that reply
      const input = JSON.stringify(server.requests[0].body.input)
      expect(input.match(/SELECT 42 AS answer/g) ?? []).toEqual(
        read ? [sql] : [],
      )
      if (content && read) expect(input).toContain(content)
    },
  )

  it("keeps the saved chart when an API follow-up compacts agent history", async () => {
    // Given a saved chart and enough history to trigger the 50k token threshold
    const provider = "openai-chat-completions"
    const settings = JSON.parse(
      fixtures.getCustomProviderConfiguredSettings({ contextWindow: 100_000 })[
        "ai.assistant.settings"
      ],
    ) as AiAssistantSettings
    settings.providers["test-provider"]!.read = true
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
