// @vitest-environment jsdom
import {
  renderChat,
  openChat,
  seedChat,
  sendMessage,
  chatServer,
  fixtures,
  getAllByHook,
  getByHook,
  queryByHook,
  gate,
} from "./support/chatHarness"
import React from "react"
import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import Dexie from "dexie"
import { db, type PersistedMessagePayloads } from "../../../src/store/db"
import { aiConversationStore } from "../../../src/store/aiConversations"
import * as notebookSnapshot from "../../../src/utils/ai/notebookSnapshot"
import { useAIConversation } from "../../../src/providers/AIConversationProvider"
import { monitoringTemplateId } from "../../../src/utils/monitoring/identity"
import { bufferStore, makeBuffer } from "../../../src/store/buffers"
import {
  useEditor,
  type EditorContext,
} from "../../../src/providers/EditorProvider"
import { MCPBridgeStatus } from "../../../src/scenes/Footer/MCPBridgeStatus"
import { NotebookWorkspaceBridge } from "../../../src/scenes/Editor/Notebook/NotebookWorkspaceBridge"

let editor: EditorContext | undefined
const CaptureEditor = () => {
  editor = useEditor()
  return null
}

const mountDashboardChat = async () => {
  await db.buffers.clear()
  if (!(await bufferStore.getActiveId())) {
    await db.editor_settings.add({ key: "activeBufferId", value: 0 })
  }
  const dashboard = await db.buffers.add(
    makeBuffer({
      label: "trades · monitoring",
      position: 0,
      notebookViewState: {
        cells: [{ id: "health", position: 0, value: "select 1" }],
      },
      templateId: monitoringTemplateId("table"),
      monitoring: { target: { kind: "table", name: "trades" } },
    }),
  )
  await db.buffers.add(
    makeBuffer({ label: "SQL", value: "select 2", position: 1 }),
  )
  await bufferStore.setActiveId(dashboard)
  let chat!: ReturnType<typeof useAIConversation>
  let open: (() => Promise<void>) | undefined
  const OpenNotebookChat = () => {
    chat = useAIConversation()
    open = () => chat.openNotebookChat(dashboard)
    return null
  }
  renderChat(
    "openai",
    <>
      <CaptureEditor />
      <OpenNotebookChat />
    </>,
    undefined,
    { withEditor: true },
  )
  await waitFor(() => expect(editor?.activeBuffer.id).toBe(dashboard))
  await act(async () => open!())
  await waitFor(() => expect(getByHook("ai-chat-window")).toBeVisible())
  const meta = chat.findNotebookChat(dashboard)!
  expect(await aiConversationStore.getAllMetas()).toEqual([])
  expect(meta).toMatchObject({
    notebookBufferId: dashboard,
    hasMessages: false,
  })
  return { dashboard, conversationId: meta.id }
}

it("loads attachments only once when switching to a saved notebook chat", async () => {
  // Given another chat is active and the notebook chat has a stored image
  const images = [{ mimeType: "image/png", data: "iVBORw0KGgo=" }]
  const notebook = await seedChat("Dashboard", {
    notebookBufferId: 1,
    messages: [
      {
        id: "chart",
        role: "user",
        content: "Describe it",
        images,
        timestamp: 1,
      },
    ],
  })
  await seedChat("Other")
  let chat!: ReturnType<typeof useAIConversation>
  const CaptureChat = () => {
    chat = useAIConversation()
    return null
  }
  renderChat("openai", <CaptureChat />)
  await openChat()
  await screen.findByText("Question about Other")
  await waitFor(() => expect(chat.findNotebookChat(1)?.id).toBe(notebook.id))
  const read = vi.fn((row: PersistedMessagePayloads) => row)
  db.ai_message_images.hook("reading", read)
  try {
    // When Build with AI opens the notebook chat, then targets it again
    await act(() => chat.openNotebookChat(1))
    await act(() => chat.openNotebookChat(1))

    // Then the drawer has the image and only the switch loaded it
    expect(getByHook("chat-message-user")).toContainElement(
      getByHook("chat-image-enlarge"),
    )
    expect(read.mock.calls.map(([row]) => row)).toEqual([
      { conversationId: notebook.id, messageId: "chart", images },
    ])
  } finally {
    db.ai_message_images.hook("reading").unsubscribe(read)
  }
})

describe("the first prompt in a monitoring dashboard chat", () => {
  it("allows recall and correction while the first notebook snapshot is pending", async () => {
    // Given a submitted prompt whose snapshot is still being prepared
    const server = chatServer("openai", [
      fixtures.createFinalResponse("openai", "It shows table health."),
    ])
    const { conversationId } = await mountDashboardChat()
    const snapshot = gate()
    const build = vi
      .spyOn(notebookSnapshot, "buildSnapshot")
      .mockImplementation(async () => {
        await snapshot.promise
        return null
      })
    const original = "Count trades."
    const corrected = "Count bars."
    try {
      await sendMessage(original)
      await waitFor(() => expect(build).toHaveBeenCalled())

      // When the user recalls the prompt and submits a correction
      const input = getByHook("chat-input-textarea")
      fireEvent.keyDown(input, { key: "ArrowUp" })
      expect(input).toHaveValue(original)
      fireEvent.change(input, { target: { value: corrected } })
      fireEvent.keyDown(input, { key: "Enter" })
    } finally {
      await snapshot.release()
    }

    // Then only the corrected prompt reaches the provider and saved history
    await screen.findByText("It shows table health.")
    expect(server.requests).toHaveLength(1)
    const request = JSON.stringify(server.requests[0].body.input)
    expect(request).toContain(corrected)
    expect(request).not.toContain(original)
    const history = await aiConversationStore.getMessages(conversationId)
    expect(
      history
        .filter((message) => message.role === "user")
        .map((message) => message.content),
    ).toEqual([expect.stringContaining(corrected)])
  })

  it("locks recall and Send during the first save and preserves a second draft", async () => {
    // Given an empty bound chat and a held first IndexedDB write
    const answer = gate()
    const server = chatServer("openai", [
      async () => {
        await answer.promise
        return fixtures.createFinalResponse("openai", "It shows table health.")
      },
    ])
    const { conversationId } = await mountDashboardChat()
    const write = gate()
    const put = db.ai_conversation_messages.put.bind(
      db.ai_conversation_messages,
    )
    const save = vi.spyOn(db.ai_conversation_messages, "put")
    save.mockImplementationOnce((...args) =>
      Dexie.Promise.resolve(Dexie.waitFor(write.promise)).then(() =>
        put(...args),
      ),
    )
    const firstSaves = vi.spyOn(aiConversationStore, "saveFirstMessage")
    // The snapshot reads IndexedDB, which the held write locks. Without it
    // the queue is free to pick the waiting prompt up again.
    vi.spyOn(notebookSnapshot, "buildSnapshot").mockResolvedValue(null)
    const first = "What does this dashboard show?"
    const second = "Which readings should I watch?"

    try {
      // When the user submits, tries to recall the prompt and switches models
      const input = getByHook("chat-input-textarea")
      fireEvent.change(input, { target: { value: first } })
      fireEvent.keyDown(input, { key: "Enter" })
      await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
      expect(input).toHaveValue("")
      fireEvent.keyDown(input, { key: "ArrowUp" })
      expect(input).toHaveValue("")
      await userEvent.click(getByHook("chat-model-picker"))
      await userEvent.click(
        await screen.findByRole("option", { name: "GPT 5" }),
      )
      expect(queryByHook("chat-queued-remove")).not.toBeInTheDocument()
      expect(getByHook("chat-send-button")).toHaveAttribute("aria-busy", "true")
      expect(getByHook("chat-send-button")).toBeDisabled()
      fireEvent.change(input, { target: { value: second } })
      fireEvent.keyDown(input, { key: "Enter" })

      // Then only the first prompt goes to its original model, after storage.
      expect(input).toHaveValue(second)
      expect(getByHook("chat-send-button")).toBeDisabled()
      expect(queryByHook("chat-stop-button")).not.toBeInTheDocument()
      expect(queryByHook("chat-message-user")).not.toBeInTheDocument()
      expect(server.requests).toHaveLength(0)

      await write.release()
      await waitFor(() => expect(server.requests).toHaveLength(1))
      expect(getByHook("chat-stop-button")).toBeVisible()
      expect(server.requests[0].body.model).toBe("gpt-5-mini")
      expect(getByHook("chat-message-user")).toHaveTextContent(first)
      // The stored prompt has left the queue: it is in the chat only
      expect(queryByHook("chat-queued-message")).not.toBeInTheDocument()
    } finally {
      await write.release()
      await answer.release()
    }

    await waitFor(() => {
      expect(getByHook("chat-input-textarea")).toHaveValue(second)
      expect(getByHook("chat-send-button")).toBeEnabled()
    })
    expect(server.requests).toHaveLength(1)
    expect(firstSaves).toHaveBeenCalledTimes(1)
    expect(getAllByHook("chat-message-user")).toHaveLength(1)
    expect(
      (await aiConversationStore.getMessages(conversationId))
        .filter((message) => message.role === "user")
        .map((message) => message.content),
    ).toEqual([expect.stringContaining(first)])
  })

  it("keeps the dashboard if the first prompt was sent and the reply is pending", async () => {
    // Given a new bound chat and a provider reply held at the network boundary
    const answer = gate()
    const server = chatServer("openai", [
      async () => {
        await answer.promise
        return fixtures.createFinalResponse("openai", "It shows table health.")
      },
    ])
    const { dashboard, conversationId } = await mountDashboardChat()
    const prompt = "What does this dashboard show?"
    try {
      // When the user sends the first prompt and closes the dashboard
      await sendMessage(prompt)
      await waitFor(() => expect(server.requests).toHaveLength(1))
      expect(await aiConversationStore.getMeta(conversationId)).toMatchObject({
        hasMessages: true,
      })
      const [savedPrompt, ...remaining] =
        await aiConversationStore.getMessages(conversationId)
      expect(savedPrompt?.role).toBe("user")
      expect(savedPrompt?.content).toContain(prompt)
      expect(remaining).toEqual([])
      await act(async () => editor!.closeBuffer(dashboard))

      // Then the original notebook is recoverable and the chat stays attached
      expect((await bufferStore.getById(dashboard))?.archived).toBe(true)
    } finally {
      await answer.release()
      if (server.requests.length > 0) {
        await waitFor(() =>
          expect(queryByHook("chat-stop-button")).not.toBeInTheDocument(),
        )
      }
    }
    await waitFor(async () =>
      expect(
        (await aiConversationStore.getMessages(conversationId)).map(
          (message) => message.role,
        ),
      ).toEqual(["user", "assistant"]),
    )
    expect(
      (await aiConversationStore.getMeta(conversationId))?.notebookBufferId,
    ).toBe(dashboard)
    expect(getByHook("chat-input-textarea")).toHaveValue("")
  })

  it("does not send when the first notebook message cannot be stored", async () => {
    // Given an empty bound chat and a failure at the storage boundary
    const server = chatServer("openai", [
      fixtures.createFinalResponse("openai", "Unexpected reply."),
    ])
    const { dashboard, conversationId } = await mountDashboardChat()
    vi.spyOn(db.ai_conversation_messages, "put").mockRejectedValueOnce(
      new Error("Could not save message"),
    )
    const firstSaves = vi.spyOn(aiConversationStore, "saveFirstMessage")

    // When the user tries to send
    const prompt = "What does this dashboard show?"
    await sendMessage(prompt)

    // Then the failed write keeps the prompt queued and does not start a
    // provider request
    await waitFor(() =>
      expect(document.body).toHaveTextContent("Failed to save conversation"),
    )
    await waitFor(() =>
      expect(getByHook("chat-queued-message-text")).toHaveTextContent(prompt),
    )
    expect(getByHook("chat-send-button")).toHaveAttribute("aria-busy", "false")
    expect(getByHook("chat-queued-remove")).toBeEnabled()
    expect(firstSaves).toHaveBeenCalledTimes(1)
    expect(server.requests).toHaveLength(0)
    expect(await aiConversationStore.getMessages(conversationId)).toEqual([])
    expect(await aiConversationStore.getMeta(conversationId)).toBeUndefined()

    // When the user takes the prompt back
    fireEvent.click(screen.getByRole("button", { name: "Edit" }))

    // Then it is a draft again, and still was not sent or stored
    expect(getByHook("chat-input-textarea")).toHaveValue(prompt)
    expect(getByHook("chat-send-button")).toBeEnabled()
    expect(queryByHook("chat-queued-message")).not.toBeInTheDocument()
    expect(firstSaves).toHaveBeenCalledTimes(1)
    expect(server.requests).toHaveLength(0)
    expect(await aiConversationStore.getMessages(conversationId)).toEqual([])
    await act(async () => editor!.closeBuffer(dashboard))
    expect(await bufferStore.getById(dashboard)).toBeUndefined()
  })

  it("does not start a new bound chat turn if the dashboard was already discarded", async () => {
    // Given the untouched dashboard's close finished before its chat sent a prompt
    const server = chatServer("openai", [])
    const { dashboard, conversationId } = await mountDashboardChat()
    await act(async () => editor!.closeBuffer(dashboard))
    expect(await bufferStore.getById(dashboard)).toBeUndefined()

    // When the user sends a first prompt from the still-open chat panel
    await sendMessage("What does this dashboard show?")

    // Then the chat does not persist a turn attached to the deleted ID
    await waitFor(() =>
      expect(document.body).toHaveTextContent("Failed to save conversation"),
    )
    expect(server.requests).toHaveLength(0)
    expect(await aiConversationStore.getMessages(conversationId)).toEqual([])
  })
})

// The text of the last user message in a request to the provider.
const lastUserMessage = (body: Record<string, unknown>) => {
  const message = (
    body.input as Array<{
      role?: string
      content?: string | Array<{ text: string }>
    }>
  )
    .filter((item) => item.role === "user")
    .at(-1)
  return Array.isArray(message?.content)
    ? message.content.map((part) => part.text).join("")
    : message?.content
}

describe("the AI chat's <workspace> after the agent renames the tab on screen", () => {
  it.each(["sql", "notebook"] as const)(
    "names the %s tab on screen by its new label",
    async (kind) => {
      // Given the tab "Alpha" on screen and the SQL tab "Beta"
      await db.buffers.clear()
      if (!(await bufferStore.getActiveId())) {
        await db.editor_settings.add({ key: "activeBufferId", value: 0 })
      }
      const alpha = await db.buffers.add(
        makeBuffer({
          label: "Alpha",
          position: 0,
          ...(kind === "notebook"
            ? { notebookViewState: { cells: [] } }
            : { value: "select 1" }),
        }),
      )
      const beta = await db.buffers.add(
        makeBuffer({ label: "Beta", value: "select 2", position: 1 }),
      )
      await bufferStore.setActiveId(alpha)
      const server = chatServer("openai", [
        fixtures.createToolCallResponse("openai", "rename_tab", {
          buffer_id: alpha,
          label: "Renamed",
        }),
        fixtures.createFinalResponse("openai", "Renamed it."),
        fixtures.createFinalResponse("openai", "It is called Renamed."),
      ])
      renderChat(
        "openai",
        <>
          <NotebookWorkspaceBridge />
          <CaptureEditor />
        </>,
        undefined,
        { withEditor: true },
      )
      await waitFor(() => expect(editor?.activeBuffer.id).toBe(alpha))
      await openChat()

      // When the agent renames the tab on screen, and the user asks about it
      await sendMessage("Rename this tab to Renamed")
      await waitFor(() =>
        expect(getAllByHook("chat-message-assistant").at(-1)).toHaveTextContent(
          "Renamed it.",
        ),
      )
      await waitFor(() =>
        expect(editor?.buffers.find((b) => b.id === alpha)?.label).toBe(
          "Renamed",
        ),
      )
      vi.setSystemTime(Date.now() + 3000)
      await sendMessage("What is this tab called?")
      await waitFor(() =>
        expect(getAllByHook("chat-message-assistant").at(-1)).toHaveTextContent(
          "It is called Renamed.",
        ),
      )

      // Then the agent's <workspace> names the tab on screen by its new label,
      // as its tab list does
      expect(lastUserMessage(server.requests[2].body)).toBe(
        [
          "<workspace>",
          `  active: { buffer_id: ${alpha}, label: "Renamed", kind: ${kind} }`,
          "  tabs:",
          `    - { buffer_id: ${alpha}, label: "Renamed", kind: ${kind} }`,
          `    - { buffer_id: ${beta}, label: "Beta", kind: sql }`,
          "</workspace>",
          "",
          "What is this tab called?",
        ].join("\n"),
      )
    },
  )
})

it("announces a notebook that an API model made as the AI Assistant's, without offering an agent", async () => {
  // Given an API model that creates a notebook, and no agent
  await db.buffers.clear()
  if (!(await bufferStore.getActiveId())) {
    await db.editor_settings.add({ key: "activeBufferId", value: 0 })
  }
  await bufferStore.setActiveId(
    await db.buffers.add(makeBuffer({ label: "SQL", value: "", position: 0 })),
  )
  chatServer("openai", [
    fixtures.createToolCallResponse("openai", "create_notebook", {
      label: "Trades",
    }),
    fixtures.createFinalResponse("openai", "Created it."),
  ])
  renderChat(
    "openai",
    <>
      <NotebookWorkspaceBridge />
      <MCPBridgeStatus />
    </>,
    undefined,
    { withEditor: true },
  )
  await screen.findByRole("button", { name: "Open AI Assistant" })
  await openChat()
  expect(getByHook("mcp-status-pill")).toHaveTextContent("Connect agent")

  // When
  await sendMessage("Create a notebook")

  // Then
  await waitFor(() =>
    expect(getByHook("agent-changes-popper")).toHaveTextContent(
      "New changes from the AI Assistant in Trades",
    ),
  )
  expect(getByHook("mcp-status-pill")).toHaveTextContent(/^New changes$/)
})
