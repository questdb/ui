// @vitest-environment jsdom
import {
  renderChat,
  openChat,
  sendMessage,
  chatServer,
  fixtures,
  getByHook,
  getAllByHook,
  queryByHook,
  gate,
  seedChat,
} from "./support/chatHarness"
import { describe, expect, it, vi } from "vitest"
import React from "react"
import { Button } from "../../../src/components/Button"
import { screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { bufferStore } from "../../../src/store/buffers"
import { db } from "../../../src/store/db"
import { aiConversationStore } from "../../../src/store/aiConversations"
import { useAIConversationActions } from "../../../src/providers/AIConversationProvider"

// A chat whose first answer waits until the test releases it.
const slowFirstAnswer = () => {
  const first = gate()
  const server = chatServer("openai", [
    async () => {
      await first.promise
      return fixtures.createFinalResponse("openai", "The first answer.")
    },
    fixtures.createFinalResponse("openai", "The second answer."),
  ])
  return { first, server }
}

// An SSE response that stays open until the request is aborted.
const streamUntilAborted = (signal: AbortSignal) => ({
  body: new ReadableStream({
    start(controller) {
      signal.addEventListener("abort", () =>
        controller.error(new DOMException("Aborted", "AbortError")),
      )
    },
  }),
  headers: { "Content-Type": "text/event-stream" },
})

const lastRequestText = (server: ReturnType<typeof chatServer>) =>
  JSON.stringify(server.requests[server.requests.length - 1].body.input)

describe("messages written while the assistant answers", () => {
  it("keeps the input open and queues the message until the answer ends", async () => {
    // Given
    const { first, server } = slowFirstAnswer()
    renderChat()
    await openChat()
    await sendMessage("Show the latest trades.")
    await waitFor(() => expect(server.requests).toHaveLength(1))
    expect(getByHook("chat-stop-button")).toBeVisible()

    // When
    await sendMessage("Group them by symbol.")

    // Then
    expect(getByHook("chat-queued-message-text")).toHaveTextContent(
      "Group them by symbol.",
    )
    expect(getByHook("chat-input-textarea")).toHaveValue("")
    expect(server.requests).toHaveLength(1)

    // When
    vi.setSystemTime(Date.now() + 3000)
    await first.release()

    // Then
    await waitFor(() => expect(server.requests).toHaveLength(2))
    expect(lastRequestText(server)).toContain("Group them by symbol.")
    expect(queryByHook("chat-queued-message")).not.toBeInTheDocument()
    await waitFor(() =>
      expect(getAllByHook("chat-message-assistant").at(-1)).toHaveTextContent(
        "The second answer.",
      ),
    )
  })

  it.each([
    ["Send now", "Only for BTC-USD.", ""],
    ["Control", "Only for BTC-USD.", ""],
    ["Send now", "Only for BTC-USD.", "Another draft"],
    ["Control", "Only for BTC-USD.", "Another draft"],
    ["Meta", "Only for BTC-USD.", "Another draft"],
    ["Meta", "", "Another draft"],
  ])("steers with %s, queued %j, draft %j", async (action, queued, draft) => {
    // Given a first answer that streams until it is aborted, as the
    // provider's does
    const second = gate()
    const server: ReturnType<typeof chatServer> = chatServer("openai", [
      () =>
        Promise.resolve(streamUntilAborted(server.requests[0].request.signal)),
      async () => {
        await second.promise
        return fixtures.createFinalResponse("openai", "The steered answer.")
      },
    ])
    renderChat()
    await openChat()
    await sendMessage("Show the latest trades.")
    await waitFor(() => expect(server.requests).toHaveLength(1))
    if (queued) await sendMessage(queued)
    const sendNow = screen.queryByRole("button", { name: "Send now" })
    const input = screen.getByRole("textbox", {
      name: "Chat with AI assistant",
    })
    if (queued) expect(sendNow).toHaveTextContent("↵")
    if (draft) await userEvent.type(input, draft)
    if (queued && draft) {
      expect(sendNow).not.toHaveTextContent("↵")
      expect(sendNow).not.toHaveAccessibleDescription(/Enter/)
      expect(input).toHaveAccessibleDescription(
        /(?:Ctrl|⌘)\+Enter.*queued message and this draft/,
      )
    }

    // When the user sends just the queue or uses the composer's shortcut
    vi.setSystemTime(Date.now() + 3000)
    if (action === "Send now") {
      await userEvent.click(sendNow!)
    } else {
      await userEvent.click(input)
      await userEvent.keyboard(`{${action}>}{Enter}{/${action}}`)
    }
    await waitFor(() => expect(server.requests).toHaveLength(2))

    // Then the stopped answer winds down quietly without touching the new one
    expect(queryByHook("chat-notice")).not.toBeInTheDocument()
    const sent = action === "Send now" ? [queued] : [queued, draft]
    expect(lastRequestText(server)).toContain(
      sent.filter(Boolean).join("\\n\\n"),
    )
    if (action === "Send now" && draft)
      expect(lastRequestText(server)).not.toContain(draft)
    expect(input).toHaveValue(action === "Send now" ? draft : "")
    expect(queryByHook("chat-queued-message")).not.toBeInTheDocument()
    expect(getByHook("chat-stop-button")).toBeVisible()
    expect(getAllByHook("chat-message-assistant").at(-1)).toHaveTextContent(
      "Processing request",
    )
    expect(queryByHook("chat-message-error")).not.toBeInTheDocument()

    // When
    await second.release()

    // Then
    await waitFor(() =>
      expect(getAllByHook("chat-message-assistant").at(-1)).toHaveTextContent(
        "The steered answer.",
      ),
    )
    expect(queryByHook("chat-message-error")).not.toBeInTheDocument()
  })

  it("keeps a queued follow-up when the user closes and reopens the chat", async () => {
    const { first, server } = slowFirstAnswer()
    renderChat()
    await openChat()
    await sendMessage("Show the latest trades.")
    await waitFor(() => expect(server.requests).toHaveLength(1))
    await sendMessage("Group them by symbol.")
    expect(getByHook("chat-queued-message-text")).toHaveTextContent(
      "Group them by symbol.",
    )

    await userEvent.click(getByHook("chat-window-close"))
    expect(queryByHook("ai-chat-window")).not.toBeInTheDocument()
    vi.setSystemTime(Date.now() + 3000)
    await first.release()

    await waitFor(() => expect(server.requests).toHaveLength(2))
    expect(lastRequestText(server)).toContain("Group them by symbol.")
    await openChat()
    expect(queryByHook("chat-queued-message")).not.toBeInTheDocument()
  })

  it("does not stop the answer when the steering shortcut refuses a console command", async () => {
    const { first, server } = slowFirstAnswer()
    renderChat()
    await openChat()
    await sendMessage("Show the latest trades.")
    await waitFor(() => expect(server.requests).toHaveLength(1))

    await userEvent.type(getByHook("chat-input-textarea"), "/model")
    await userEvent.keyboard("{Meta>}{Enter}{/Meta}")

    try {
      expect(server.requests[0].request.signal.aborted).toBe(false)
      expect(server.requests).toHaveLength(1)
      expect(getByHook("chat-input-textarea")).toHaveValue("/model")
    } finally {
      await first.release()
    }
  })

  it("returns the queued message to the input, before the draft, when the user stops the answer", async () => {
    // Given
    const { first, server } = slowFirstAnswer()
    renderChat()
    await openChat()
    await sendMessage("Show the latest trades.")
    await waitFor(() => expect(server.requests).toHaveLength(1))
    await sendMessage("Group them by symbol.")
    await userEvent.type(getByHook("chat-input-textarea"), "Unsent draft.")

    // When
    await userEvent.click(getByHook("chat-stop-button"))

    // Then
    expect(queryByHook("chat-queued-message")).not.toBeInTheDocument()
    expect(getByHook("chat-input-textarea")).toHaveValue(
      "Group them by symbol.\n\nUnsent draft.",
    )
    expect(server.requests).toHaveLength(1)
    await first.release()
  })
})

const openHistoryChat = async (title: string) => {
  await userEvent.click(getByHook("chat-window-history"))
  await userEvent.click(
    await screen.findByText(title, {
      selector: '[data-hook="chat-history-item"] *',
    }),
  )
}

it.each([
  { tool: "running", state: "open", icon: "Not finished" },
  { tool: "finished", state: "done", icon: "Completed" },
])(
  "marks a reply as interrupted that Send now cut off with its tool $tool, also after reopening the chat",
  async ({ tool, state, icon }) => {
    // Given a reply whose tool runs, or finished before the model went on
    const toolResult = gate()
    const cutOff = tool === "running" ? undefined : gate()
    const server: ReturnType<typeof chatServer> = chatServer("openai", [
      fixtures.createToolCallResponse("openai", "get_questdb_toc", {}),
      ...(cutOff
        ? [
            async () => {
              await cutOff.promise
              return fixtures.createFinalResponse("openai", "Too late.")
            },
          ]
        : []),
      fixtures.createFinalResponse("openai", "The steered answer."),
    ])
    server.other = async () => {
      if (tool === "running") await toolResult.promise
      return Response.json({
        functions: ["sum"],
        operators: [],
        sql: [],
        concepts: [],
        schema: [],
      })
    }
    renderChat()
    await openChat()
    const expectInterrupted = () => {
      const reply = getAllByHook("chat-message-assistant")[0]
      const marks = reply.querySelectorAll(
        '[data-hook="assistant-interrupted"]',
      )
      expect(marks).toHaveLength(1)
      const docs = getByHook("assistant-mode-reviewing-docs")
      expect(docs.querySelector("[data-state]")).toHaveAttribute(
        "data-state",
        state,
      )
      expect(docs.querySelector('[role="img"]')).toHaveAccessibleName(icon)
      expect(queryByHook("chat-message-error")).not.toBeInTheDocument()
    }
    try {
      await sendMessage("Which aggregate functions can I use?")
      await waitFor(() =>
        expect(server.otherRequests.length + server.requests.length).toBe(
          tool === "running" ? 2 : 3,
        ),
      )

      // When the user sends another message right away
      await sendMessage("Only sum.")
      vi.setSystemTime(Date.now() + 3000)
      await userEvent.click(getByHook("chat-queued-send-now"))
      await waitFor(() =>
        expect(getAllByHook("chat-message-assistant").at(-1)).toHaveTextContent(
          "The steered answer.",
        ),
      )

      // Then the first reply says that it was interrupted
      expectInterrupted()

      // And so does the saved chat
      await waitFor(() => expect(getByHook("chat-window-new")).toBeEnabled())
      const [chat] = await db.ai_conversations.toArray()
      await userEvent.click(getByHook("chat-window-new"))
      await waitFor(() =>
        expect(queryByHook("chat-message-assistant")).not.toBeInTheDocument(),
      )
      await openHistoryChat(chat.conversationName)
      await waitFor(() =>
        expect(getAllByHook("chat-message-assistant")).toHaveLength(2),
      )
      expectInterrupted()
      expect(queryByHook("chat-notice")).not.toBeInTheDocument()
    } finally {
      await toolResult.release()
      await cutOff?.release()
    }
  },
)

const holdNotebookSnapshot = async () => {
  const bufferId = await db.buffers.add({
    label: "Sample notebook",
    value: "",
    position: 0,
    notebookViewState: { cells: [] },
  })
  const snapshot = gate()
  const get = bufferStore.getById
  const reads = vi.spyOn(bufferStore, "getById").mockImplementation((id) =>
    get(id).then(async (buffer) => {
      if (id === bufferId) await snapshot.promise
      return buffer
    }),
  )
  return { bufferId, snapshot, reads }
}

it("keeps a submitted first message when an empty notebook chat is closed", async () => {
  const { bufferId, snapshot, reads } = await holdNotebookSnapshot()
  const server = chatServer("openai", [
    fixtures.createFinalResponse("openai", "Here is the sample notebook."),
  ])
  let notebook!: ReturnType<typeof useAIConversationActions>
  const OpenNotebook = () => {
    notebook = useAIConversationActions()
    const { openNotebookChat } = notebook
    return (
      <Button onClick={() => void openNotebookChat(bufferId)}>
        Open notebook chat
      </Button>
    )
  }
  renderChat("openai", <OpenNotebook />)
  try {
    await userEvent.click(
      screen.getByRole("button", { name: "Open notebook chat" }),
    )
    await screen.findByPlaceholderText(
      "Ask AI about your tables, or generate a query...",
    )
    const original = notebook.findNotebookChat(bufferId)!
    await sendMessage("Summarize the sample notebook.")
    await waitFor(() => expect(reads).toHaveBeenCalledWith(bufferId))
    // Preparing an idle submission must not display the follow-up controls.
    expect(queryByHook("chat-queued-message")).not.toBeInTheDocument()
    await userEvent.click(getByHook("chat-window-close"))
    expect(queryByHook("ai-chat-window")).not.toBeInTheDocument()
    expect(notebook.findNotebookChat(bufferId)?.id).toBe(original.id)
    expect(await aiConversationStore.getMeta(original.id)).toBeUndefined()
    await snapshot.release()
    await waitFor(() => expect(server.requests).toHaveLength(1))
    expect(lastRequestText(server)).toContain("Summarize the sample notebook.")
    await waitFor(async () => {
      const transcript = await aiConversationStore.getMessages(original.id)
      expect(
        transcript.some(
          (message) => message.content === "Here is the sample notebook.",
        ),
      ).toBe(true)
    })
    await userEvent.click(
      screen.getByRole("button", { name: "Open notebook chat" }),
    )
    await screen.findByText("Here is the sample notebook.")
  } finally {
    await snapshot.release()
  }
})

it("shows Send as busy until the submitted notebook message appears and preserves the next draft", async () => {
  // Given an idle chat waiting for its notebook snapshot
  const { bufferId, snapshot, reads } = await holdNotebookSnapshot()
  await seedChat("Sample chat", { notebookBufferId: bufferId })
  const { first, server } = slowFirstAnswer()
  renderChat()
  await openChat()
  try {
    await sendMessage("Summarize the notebook.")
    await waitFor(() => expect(reads).toHaveBeenCalledWith(bufferId))
    const sending = screen.getByRole("button", { name: "Sending message" })
    expect(sending).toBeDisabled()
    expect(sending).toHaveAttribute("aria-busy", "true")

    // When Enter is pressed with another draft while Send is busy
    const input = getByHook("chat-input-textarea")
    await userEvent.type(input, "My next question{Enter}")
    expect(input).toHaveValue("My next question")
    expect(server.requests).toHaveLength(0)

    // Then only the first message goes out, and the draft can be queued normally
    await snapshot.release()
    await screen.findByText("Summarize the notebook.")
    await waitFor(() => expect(server.requests).toHaveLength(1))
    expect(lastRequestText(server)).not.toContain("My next question")
    expect(screen.getByRole("button", { name: "Queue message" })).toBeEnabled()
    expect(input).toHaveValue("My next question")
  } finally {
    await snapshot.release()
    await first.release()
  }
})

it("revalidates a queued follow-up after a chat switch during preparation", async () => {
  const { first, server } = slowFirstAnswer()
  const snapshot = gate()
  const bufferId = await db.buffers.add({
    label: "Sample notebook",
    value: "",
    position: 0,
    notebookViewState: { cells: [] },
  })
  await seedChat("Other sample chat")
  await seedChat("Original sample chat", {
    notebookBufferId: bufferId,
    messages: [
      {
        id: crypto.randomUUID(),
        role: "user",
        content: "Question about Original sample chat",
        timestamp: Date.now(),
      },
      {
        id: crypto.randomUUID(),
        role: "assistant",
        content: "Previous sample answer.",
        timestamp: Date.now(),
      },
    ],
  })
  renderChat()
  await openChat()
  await sendMessage("Show a sample.")
  await waitFor(() => expect(server.requests).toHaveLength(1))
  await sendMessage("Group the sample by symbol.")

  const get = bufferStore.getById
  const reads = vi.spyOn(bufferStore, "getById").mockImplementation((id) =>
    get(id).then(async (buffer) => {
      if (id === bufferId) await snapshot.promise
      return buffer
    }),
  )
  try {
    vi.setSystemTime(Date.now() + 3000)
    await first.release()
    await waitFor(() => expect(reads).toHaveBeenCalledWith(bufferId))
    // Closing and reopening changes the drawer without changing queue ownership.
    await userEvent.click(getByHook("chat-window-close"))
    await openChat()
    expect(reads).toHaveBeenCalledTimes(1)
    await openHistoryChat("Other sample chat")
    await screen.findByText("Question about Other sample chat")
    expect(server.requests).toHaveLength(1)
    await snapshot.release()
    expect(server.requests).toHaveLength(1)
    expect(
      getAllByHook("chat-message-user").map((node) => node.textContent),
    ).not.toContain("Group the sample by symbol.")

    await openHistoryChat("Original sample chat")
    await waitFor(() => expect(server.requests).toHaveLength(2))
    expect(lastRequestText(server)).toContain("Group the sample by symbol.")
    await screen.findByText("The second answer.")
  } finally {
    await snapshot.release()
  }
})

it("sends a queued message to the model selected in Settings during the answer", async () => {
  const { first, server } = slowFirstAnswer()
  server.other = () =>
    Response.json({
      object: "list",
      data: [
        { id: "gpt-5.4", object: "model", created: 1772000000 },
        { id: "gpt-5-mini", object: "model", created: 1754500000 },
      ],
    })
  renderChat("openai", undefined, {
    modelValueFormat: 2,
    selectedModel: "openai:gpt-5.4",
    providers: {
      openai: {
        apiKey: "mock",
        enabledModels: ["openai:gpt-5.4", "openai:gpt-5-mini"],
        grantSchemaAccess: false,
      },
    },
  })
  await openChat()
  await sendMessage("Show the latest trades.")
  await waitFor(() => expect(server.requests).toHaveLength(1))
  try {
    await sendMessage("Group them by symbol.")
    await userEvent.click(getByHook("chat-assistant-settings"))
    await userEvent.click(getByHook("ai-settings-manage-models"))
    const oldModel = await waitFor(() => {
      const row = getAllByHook("manage-models-model-row").find((item) =>
        item.textContent?.endsWith("gpt-5.4"),
      )
      expect(row).toBeDefined()
      return within(row!).getByRole("checkbox")
    })
    await userEvent.click(oldModel)
    await userEvent.click(getByHook("manage-models-save"))
    await userEvent.click(getByHook("ai-settings-save"))
    expect(getByHook("chat-model-picker")).toHaveTextContent("GPT 5 Mini")
    expect(server.requests[0].request.signal.aborted).toBe(false)
    expect(server.requests).toHaveLength(1)
    vi.setSystemTime(Date.now() + 3000)
    await first.release()
    await screen.findByText("The second answer.")
    expect(server.requests.map(({ body }) => body.model)).toEqual([
      "gpt-5.4",
      "gpt-5-mini",
    ])
    expect(lastRequestText(server)).toContain("Group them by symbol.")
    expect(queryByHook("chat-queued-message")).not.toBeInTheDocument()
  } finally {
    await first.release()
  }
})

it("holds a queued follow-up when the active API turn fails so Turn 1 stays retryable", async () => {
  // Given a running API turn and a queued follow-up
  const first = gate()
  const server = chatServer("openai", [
    async () => {
      await first.promise
      return {
        statusCode: 401,
        body: {
          type: "error",
          error: { type: "authentication_error", message: "Invalid API key" },
        },
      }
    },
    fixtures.createFinalResponse("openai", "Retried Turn 1."),
    fixtures.createFinalResponse("openai", "Follow-up answer."),
  ])
  renderChat()
  await openChat()
  await sendMessage("Create a filtered query for BTC-USD.")
  await waitFor(() => expect(server.requests).toHaveLength(1))
  await sendMessage("Now group those results by 1h.")
  expect(getByHook("chat-queued-message-text")).toHaveTextContent(
    "Now group those results by 1h.",
  )

  // When Turn 1 fails with an API error
  vi.setSystemTime(Date.now() + 3000)
  await first.release()

  // Then Turn 2 is held instead of auto-dispatching, preserving Turn 1's Retry button
  await waitFor(() => expect(getByHook("retry-button")).toBeEnabled())
  expect(server.requests).toHaveLength(1)
  expect(getByHook("chat-queued-message")).toHaveTextContent(
    "Previous reply failed.",
  )
  expect(screen.getByRole("button", { name: "Send now" })).toBeEnabled()

  // And retrying Turn 1 succeeds before the user explicitly confirms Turn 2
  vi.setSystemTime(Date.now() + 3000)
  await userEvent.click(getByHook("retry-button"))
  await screen.findByText("Retried Turn 1.")
  const sendNow = await screen.findByRole("button", { name: "Send now" })
  expect(queryByHook("retry-button")).not.toBeInTheDocument()
  expect(server.requests).toHaveLength(2)
  expect(getByHook("chat-queued-message-text")).toHaveTextContent(
    "Now group those results by 1h.",
  )
  expect(getByHook("chat-queued-message")).toHaveTextContent(
    "Queued message held. Send, edit, or remove it.",
  )
  expect(getByHook("chat-queued-message")).not.toHaveTextContent(
    "Previous reply failed",
  )

  vi.setSystemTime(Date.now() + 3000)
  await userEvent.click(sendNow)
  await screen.findByText("Follow-up answer.")
  expect(server.requests).toHaveLength(3)
  expect(lastRequestText(server)).toContain("Now group those results by 1h.")
  expect(queryByHook("chat-queued-message")).not.toBeInTheDocument()
})

it("preserves suggest_query SQL on Turn 1 when steering an API model during Round 2", async () => {
  // Given an OpenAI turn that registers suggest_query in Round 1 and streams Round 2 until steered
  const secondTurn = gate()
  const server: ReturnType<typeof chatServer> = chatServer("openai", [
    fixtures.createToolCallResponse("openai", "suggest_query", {
      query: "SELECT * FROM trades LIMIT 5;",
    }),
    () =>
      Promise.resolve(streamUntilAborted(server.requests[1].request.signal)),
    async () => {
      await secondTurn.promise
      return fixtures.createFinalResponse("openai", "Steered follow-up.")
    },
  ])
  renderChat()
  await openChat()
  await sendMessage("Show 5 trades.")
  await waitFor(() => expect(server.requests).toHaveLength(2))
  await sendMessage("Limit to BTC-USD instead.")

  // When the user steers immediately with Send now during Round 2
  vi.setSystemTime(Date.now() + 3000)
  await userEvent.click(screen.getByRole("button", { name: "Send now" }))
  await waitFor(() => expect(server.requests).toHaveLength(3))
  await secondTurn.release()
  await screen.findByText("Steered follow-up.")

  // Then Turn 1 preserves its suggested SQL and renders the diff card
  expect(getAllByHook("inline-diff-container")).toHaveLength(1)
  expect(getAllByHook("inline-diff-container")[0]).toHaveTextContent(
    "SELECT * FROM trades LIMIT 5",
  )
})

it("clears suggestedSQL from a failed attempt before retrying an API turn", async () => {
  // Given Attempt 1 calls suggest_query in Round 1, Round 2 fails with a retryable stream error, and Attempt 2 replies with plain text
  const server = chatServer("openai", [
    fixtures.createToolCallResponse("openai", "suggest_query", {
      query: "SELECT * FROM stale_attempt_1 LIMIT 5;",
    }),
    () =>
      Promise.resolve({
        body: new ReadableStream({
          start(controller) {
            controller.error(new Error("stream interrupted"))
          },
        }),
        headers: { "Content-Type": "text/event-stream" },
      }),
    fixtures.createFinalResponse("openai", "Plain text answer without SQL."),
  ])
  renderChat()
  await openChat()

  // When the user sends a prompt that retries automatically after Round 2 fails
  await sendMessage("Explain trades.")
  await screen.findByText(
    "Plain text answer without SQL.",
    {},
    { timeout: 5000 },
  )

  // Then Attempt 1's stale SQL does not leak onto Attempt 2's text-only reply
  expect(server.requests).toHaveLength(3)
  expect(queryByHook("inline-diff-container")).not.toBeInTheDocument()
})
