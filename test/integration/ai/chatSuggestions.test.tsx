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
  settingsWithRead,
  editorAdapter,
} from "./support/chatHarness"
import React from "react"
import { describe, expect, it, vi } from "vitest"
import { act, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import Editor from "../../../src/scenes/Editor"
import { aiConversationStore } from "../../../src/store/aiConversations"
import { createQueryKey } from "../../../src/scenes/Editor/Monaco/utils"
import { db } from "../../../src/store/db"
import {
  bufferStore,
  fallbackBuffer,
  makeBuffer,
} from "../../../src/store/buffers"
import { READ_CONTEXT_WITHHELD } from "../../../src/utils/tools/agentReadPolicy"
import {
  useEditor,
  type EditorContext,
} from "../../../src/providers/EditorProvider"

// The editor's chart library reads the pixel ratio at import time.
vi.hoisted(() => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }))
})

const suggestion = (
  provider: "openai" | "anthropic",
  sql: string,
  explanation: string,
) => [
  fixtures.createToolCallResponse(provider, "suggest_query", { query: sql }),
  fixtures.createFinalResponse(provider, explanation),
]
const finishTurn = async (explanation: string) => {
  await waitFor(() =>
    expect(getAllByHook("chat-message-assistant").at(-1)).toHaveTextContent(
      explanation,
    ),
  )
  await waitFor(() =>
    expect(getAllByHook("message-action-accept")).toHaveLength(1),
  )
}

it("keeps suggestion controls available after Stop during another chat's final save", async () => {
  // Given an earlier suggestion and a completed reply waiting for storage
  await seedChat("Earlier SQL", {
    messages: [
      {
        id: "suggestion",
        role: "assistant",
        sql: "SELECT 1;",
        content: "First answer.",
        timestamp: Date.now(),
      },
    ],
  })
  const pending = gate()
  const save = aiConversationStore.saveMessages.bind(aiConversationStore)
  let waiting = false
  vi.spyOn(aiConversationStore, "saveMessages").mockImplementation(
    async (...args) => {
      if (args[1].at(-1)?.content === "Second answer.") {
        waiting = true
        await pending.promise
      }
      return save(...args)
    },
  )
  chatServer("openai", [
    fixtures.createFinalResponse("openai", "Second answer."),
  ])
  renderChat()
  await openChat()
  await finishTurn("First answer.")
  await userEvent.click(getByHook("chat-window-new"))
  await waitFor(() => expect(getByHook("chat-blank-state")).toBeVisible())

  // When Stop races the final save and the first chat is reopened
  try {
    await sendMessage("Explain timestamps")
    await waitFor(() => expect(waiting).toBe(true))
    await userEvent.click(getByHook("chat-stop-button"))
  } finally {
    await pending.release()
  }
  await waitFor(() => expect(getByHook("chat-window-history")).toBeEnabled())
  await userEvent.click(getByHook("chat-window-history"))
  await userEvent.click(
    await screen.findByText("Earlier SQL", {
      selector: '[data-hook="chat-history-item"] *',
    }),
  )

  // Then its suggestion is no longer hidden by a stale streaming flag
  await finishTurn("First answer.")
  expect(getByHook("message-action-reject")).toBeEnabled()
  expect(getByHook("inline-diff-container")).toBeVisible()
})

describe.each(["openai", "anthropic"] as const)(
  "%s follow-up suggestions",
  (provider) => {
    it("removes old decision controls while a follow-up is pending and enables only the new suggestion", async () => {
      // Given
      const next = gate()
      const server = chatServer(provider, [
        ...suggestion(
          provider,
          "SELECT symbol FROM btc_trades",
          "All symbols.",
        ),
        async () => {
          await next.promise
          return fixtures.createToolCallResponse(provider, "suggest_query", {
            query: "SELECT DISTINCT symbol FROM btc_trades",
          })
        },
        fixtures.createFinalResponse(provider, "Unique symbols."),
      ])
      renderChat(provider)
      await openChat()
      await sendMessage("Show symbols")
      await finishTurn("All symbols.")

      // When
      vi.setSystemTime(Date.now() + 3000)
      await sendMessage("Make them unique")
      await waitFor(() => expect(server.requests).toHaveLength(3))

      // Then
      expect(getAllByHook("inline-diff-container")[0]).toHaveTextContent(
        "Followed up",
      )
      expect(getAllByHook("message-action-accept")).toHaveLength(0)
      expect(getAllByHook("message-action-reject")).toHaveLength(0)
      await next.release()
      await finishTurn("Unique symbols.")
      const messages = getAllByHook("chat-message-assistant")
      expect(
        within(messages[0]).queryByRole("button", { name: "Accept" }),
      ).not.toBeInTheDocument()
      expect(
        within(messages[1]).getByRole("button", { name: "Accept" }),
      ).toBeEnabled()
      expect(
        within(messages[1]).getByRole("button", { name: "Reject" }),
      ).toBeEnabled()
      expect(messages[1]).toHaveTextContent(
        "SELECT DISTINCT symbol FROM btc_trades",
      )
    })
  },
)

it("saves Reject after another tab appends a turn but refuses a competing Accept", async () => {
  // Given a generated suggestion still open in the tab that created it
  const chat = await seedChat("SQL refinement", { messages: [] })
  chatServer("anthropic", [
    ...suggestion("anthropic", "SELECT 1", "Suggestion."),
    fixtures.createFinalResponse("anthropic", "Nothing else."),
  ])
  renderChat("anthropic")
  await openChat()
  await sendMessage("Select 1")
  const messages = () => aiConversationStore.getMessages(chat.id)
  await waitFor(async () =>
    expect((await messages()).at(-1)?.content).toBe("Suggestion."),
  )
  const decisionIndex = (await messages()).length

  // When a second tab continues the chat without touching the suggestion
  vi.setSystemTime(Date.now() + 3000)
  const other = renderChat("anthropic")
  await openChat()
  await waitFor(() =>
    expect(getAllByHook("message-action-reject")).toHaveLength(2),
  )
  await userEvent.type(getAllByHook("chat-input-textarea")[1], "Anything else?")
  await userEvent.click(getAllByHook("chat-send-button")[1])
  await waitFor(async () =>
    expect((await messages()).at(-1)?.content).toBe("Nothing else."),
  )
  const before = await aiConversationStore.openMessages(chat.id)
  other.unmount()
  await userEvent.click(getByHook("message-action-reject"))

  // Then the original tab's decision and the other tab's follow-up both persist
  const decided = (decision: "isAccepted" | "isRejected") =>
    before.map((message) =>
      message.sql ? { ...message, [decision]: true } : message,
    )
  await waitFor(async () =>
    expect((await messages())[decisionIndex]?.content).toContain(
      "User rejected",
    ),
  )
  const rejected = await messages()
  const expected = decided("isRejected")
  expect(rejected).toEqual([
    ...expected.slice(0, decisionIndex),
    expect.objectContaining({ role: "user", hideFromUI: true }),
    ...expected.slice(decisionIndex),
  ])
  await expect(
    aiConversationStore.saveMessages(chat.id, decided("isAccepted"), {
      basedOn: before,
    }),
  ).rejects.toThrow("also changed in another tab")
  expect(await messages()).toEqual(rejected)
})

it.each(["send", "retry"])(
  "preserves SQL literal whitespace in an accepted agent suggestion on API %s",
  async (action) => {
    // Given a saved agent answer without an API tool-call transcript
    const sql = "SELECT 'New  York' AS city"
    const buffer = { id: 42, label: "Query", value: "SELECT 0", position: 0 }
    editorAdapter.overrides = {
      buffers: [buffer],
      activeBuffer: buffer,
      applyAISQLChange: ({ newSQL }) => {
        buffer.value = newSQL
        return { success: true, finalQueryKey: createQueryKey(newSQL, 0) }
      },
    }
    const question = "Use the same city"
    const chat = await seedChat("Locations", {
      bufferId: buffer.id,
      queryKey: createQueryKey(buffer.value, 0),
      currentSQL: buffer.value,
      messages: [
        {
          id: "agent",
          role: "assistant",
          receivedBy: ["local"],
          content: "Here is the query.",
          sql,
          previousSQL: buffer.value,
          timestamp: Date.now(),
        },
        ...(action === "retry"
          ? [
              {
                id: "follow-up",
                role: "user" as const,
                content: question,
                timestamp: Date.now(),
              },
              {
                id: "failed",
                role: "assistant" as const,
                content: null,
                error: "Agent unavailable",
                timestamp: Date.now(),
              },
            ]
          : []),
      ],
    })
    const server = chatServer("openai", [
      fixtures.createFinalResponse("openai", "Noted."),
    ])
    const view = renderChat("openai", undefined, settingsWithRead())
    await openChat()

    // When accepting and continuing with an API model
    if (action === "retry") {
      await waitFor(() => expect(getByHook("retry-button")).toBeEnabled())
      await userEvent.click(getByHook("message-action-apply"))
    } else {
      await finishTurn("Here is the query.")
      await userEvent.click(getByHook("message-action-accept"))
    }
    await waitFor(() => expect(getByHook("diff-status-accepted")).toBeVisible())
    expect(buffer.value).toContain("'New  York'")
    const note = (await aiConversationStore.getMessages(chat.id)).find(
      (m) => m.hideFromUI,
    )
    expect(note?.content).toContain("'New  York'")
    if (action === "retry") await userEvent.click(getByHook("retry-button"))
    else await sendMessage(question)
    await waitFor(() => expect(server.requests).toHaveLength(1))

    // Then the decision precedes the request exactly once and survives reopening
    const input = JSON.stringify(server.requests[0].body)
    expect(input.split(sql)).toHaveLength(2)
    expect(input.indexOf(sql)).toBeLessThan(input.indexOf(question))
    expect(input).not.toContain("'New York'")
    await waitFor(async () =>
      expect(
        (await aiConversationStore.getMessages(chat.id)).at(-1)?.content,
      ).toBe("Noted."),
    )
    view.unmount()
    db.close()
    await db.open()
    const messages = await aiConversationStore.openMessages(chat.id)
    expect(messages.filter((m) => m.hideFromUI)).toEqual([note])
    expect(messages.map((m) => m.id)).not.toContain("failed")
  },
)

it.each(
  [
    { query: "from the editor", bound: true },
    { query: "of its own", bound: false },
  ].flatMap((chat) =>
    [
      { decision: "accept", granted: true, held: true },
      { decision: "reject", granted: true, held: true },
      { decision: "accept", granted: false, held: false },
      { decision: "reject", granted: false, held: false },
    ].map((row) => ({ ...chat, ...row })),
  ),
)(
  "gives an API model the query an agent suggested, or says that it lacks it: chat with a query $query, $decision, access granted: $granted",
  async ({ bound, decision, granted, held }) => {
    // Given an agent's suggestion, made with Read and Schema access
    const buffer = { id: 42, label: "Query", value: "SELECT 0", position: 0 }
    editorAdapter.overrides = {
      buffers: [buffer],
      activeBuffer: buffer,
      addBuffer: vi.fn().mockResolvedValue({ ...buffer, id: 43 }),
      applyAISQLChange: ({ newSQL }) => ({
        success: true,
        finalQueryKey: createQueryKey(newSQL, 0),
      }),
    }
    const access = { readAccess: "granted", schemaAccess: "granted" } as const
    await seedChat("Agent", {
      ...(bound && {
        bufferId: buffer.id,
        queryKey: createQueryKey(buffer.value, 0),
        queryKeyReadAccess: "restricted",
        queryKeySchemaAccess: "restricted",
      }),
      currentSQL: "SELECT 42",
      messages: [
        {
          id: "agent",
          role: "assistant",
          receivedBy: ["local"],
          content: "Here is a query.",
          sql: "SELECT 42",
          previousSQL: bound ? buffer.value : "",
          timestamp: Date.now(),
          ...access,
        },
      ],
    })
    const settings = settingsWithRead()
    settings.providers.openai!.read = granted
    settings.providers.openai!.grantSchemaAccess = granted
    const server = chatServer("openai", [
      fixtures.createFinalResponse("openai", "Noted."),
    ])
    renderChat("openai", undefined, settings)
    await openChat()
    await finishTurn("Here is a query.")

    // When the user decides on it and goes on with an API model
    await userEvent.click(getByHook(`message-action-${decision}`))
    await waitFor(() =>
      expect(getByHook(`diff-status-${decision}ed`)).toBeVisible(),
    )
    await sendMessage("Why that query?")
    await screen.findByText("Noted.")

    // Then the request has the query once with the decision, or the answer
    // says that the model lacks it
    const input = JSON.stringify(server.requests[0].body.input)
    expect(input.split("SELECT 42")).toHaveLength(held ? 2 : 1)
    if (held)
      expect(input).toContain(
        decision === "accept"
          ? "User accepted your SQL change. Now the query is:"
          : "Suggested SQL (the user rejected it):\\nSELECT 42",
      )
    expect(queryByHook("chat-notice")?.textContent ?? "").toMatch(
      held ? /^$/ : /can't see (all of )?your earlier conversation/,
    )
  },
)

it("shows a rejected suggestion as accepted once the user applies it", async () => {
  // Given a suggestion the user rejected
  const buffer = { id: 42, label: "Query", value: "SELECT 0", position: 0 }
  editorAdapter.overrides = {
    buffers: [buffer],
    activeBuffer: buffer,
    applyAISQLChange: ({ newSQL }) => {
      buffer.value = newSQL
      return { success: true, finalQueryKey: createQueryKey(newSQL, 0) }
    },
  }
  const chat = await seedChat("SQL refinement", {
    bufferId: buffer.id,
    queryKey: createQueryKey(buffer.value, 0),
    currentSQL: buffer.value,
    messages: [],
  })
  chatServer("openai", suggestion("openai", "SELECT 1", "Suggestion."))
  renderChat()
  await openChat()
  await sendMessage("select 1")
  await finishTurn("Suggestion.")
  await userEvent.click(getByHook("message-action-reject"))
  await waitFor(() => expect(getByHook("diff-status-rejected")).toBeVisible())

  // When they apply it after all
  await userEvent.click(getByHook("message-action-apply"))

  // Then only the last decision counts, on screen and in the saved chat
  await waitFor(() => expect(getByHook("diff-status-accepted")).toBeVisible())
  expect(queryByHook("diff-status-rejected")).toBeNull()
  expect(buffer.value).toBe("SELECT 1")
  const saved = (await aiConversationStore.getMessages(chat.id)).find(
    (message) => message.role === "assistant" && message.sql,
  )
  expect(saved).toMatchObject({ isAccepted: true })
  expect(saved).not.toHaveProperty("isRejected")
})

it("sends decisions created by Accept and Reject in later requests and persists those decisions", async () => {
  // Given
  const buffer = { id: 42, label: "Query", value: "SELECT 0", position: 0 }
  const apply = vi.fn(({ newSQL }: { newSQL: string }) => {
    buffer.value = newSQL
    return { success: true, finalQueryKey: createQueryKey(newSQL, 0) }
  })
  editorAdapter.overrides = {
    buffers: [buffer],
    activeBuffer: buffer,
    applyAISQLChange: apply,
  }
  const chat = await seedChat("SQL refinement", {
    bufferId: buffer.id,
    queryKey: createQueryKey(buffer.value, 0),
    currentSQL: buffer.value,
    messages: [],
  })
  const server = chatServer(
    "openai",
    Array.from({ length: 6 }, (_, index) =>
      suggestion("openai", `SELECT ${index + 1}`, `Suggestion ${index + 1}.`),
    ).flat(),
  )
  renderChat()
  await openChat()

  const workspace =
    '<workspace>\n  active: { buffer_id: 42, label: "Query", kind: sql }\n  tabs:\n    - { buffer_id: 42, label: "Query", kind: sql }\n</workspace>\n\n'
  const expectedHistory: Array<{
    role: "user" | "assistant"
    content: string
  }> = []

  // When
  for (let turn = 1; turn <= 6; turn++) {
    expectedHistory.push({
      role: "user",
      content:
        workspace +
        (turn === 1
          ? "Current SQL query:\n```sql\nSELECT 0\n\n```\n\nUser request: select 1"
          : `select ${turn}`),
    })
    vi.setSystemTime(Date.now() + 3000)
    await sendMessage(`select ${turn}`)
    await finishTurn(`Suggestion ${turn}.`)
    const request = server.requests[(turn - 1) * 2].body
    const messages = request.input as Array<{
      type?: string
      role?: string
      content?: string | Array<{ type: string; text: string }>
    }>
    const history = messages
      .filter(
        (message) =>
          message.type !== "function_call" &&
          message.type !== "function_call_output",
      )
      .map((message) => ({
        role: message.role,
        content: Array.isArray(message.content)
          ? message.content.map((part) => part.text).join("")
          : message.content,
      }))
    const userMessages = history.filter((message) => message.role === "user")

    // Then
    expect(history).toEqual(expectedHistory)
    expect(userMessages.at(-1)?.content).toContain(`select ${turn}`)
    expectedHistory.push({ role: "assistant", content: `Suggestion ${turn}.` })
    if (turn === 2)
      expect(getAllByHook("inline-diff-container")[0]).toHaveTextContent(
        "Followed up",
      )
    if (turn === 3)
      expect(userMessages.at(-2)?.content).toMatch(
        /User accepted[\s\S]*SELECT 2/,
      )
    if (turn === 5)
      expect(userMessages.at(-2)?.content).toContain("User rejected")
    if (turn === 6)
      expect(userMessages.at(-2)?.content).toMatch(
        /User accepted[\s\S]*SELECT 5/,
      )
    if (turn === 2 || turn === 5) {
      await userEvent.click(getByHook("message-action-accept"))
      await waitFor(() =>
        expect(
          getAllByHook("inline-diff-container")[turn - 1],
        ).toHaveTextContent("Accepted"),
      )
      expect(buffer.value).toBe(`SELECT ${turn}`)
      expectedHistory.push({
        role: "user",
        content: `User accepted your SQL change. Now the query is:\n\n\`\`\`sql\nSELECT ${turn}\n\`\`\``,
      })
      // The badge shows the conversation's stored query, which reaches the
      // chat through the store's live query, after the message is marked.
      await waitFor(() =>
        expect(getByHook("chat-context-badge")).toHaveTextContent(
          `SELECT ${turn}`,
        ),
      )
    }
    if (turn === 4) {
      await userEvent.click(getByHook("message-action-reject"))
      await waitFor(() =>
        expect(
          getAllByHook("inline-diff-container")[turn - 1],
        ).toHaveTextContent("Rejected"),
      )
      expectedHistory.push({
        role: "user",
        content:
          "User rejected your latest change. Please use the previous version as the base for future modifications.",
      })
    }
  }
  expect(apply).toHaveBeenCalledTimes(2)
  await userEvent.click(getByHook("chat-window-close"))
  const stored = await aiConversationStore.getMessages(chat.id)
  expect(
    stored
      .filter((message) => message.isAccepted)
      .map((message) => message.sql),
  ).toEqual(["SELECT 2;", "SELECT 5;"])
  expect(
    stored
      .filter((message) => message.isRejected)
      .map((message) => message.sql),
  ).toEqual(["SELECT 4;"])
  expect(
    stored
      .filter((message) => message.hideFromUI)
      .map((message) => message.content)
      .join("\n"),
  ).toMatch(
    /User accepted[\s\S]*SELECT 2[\s\S]*User rejected[\s\S]*User accepted[\s\S]*SELECT 5/,
  )
})

it.each(["accept", "reject"] as const)(
  "shows command feedback after an inline SQL %s",
  async (decision) => {
    const buffer = { id: 42, label: "Query", value: "SELECT 0", position: 0 }
    editorAdapter.overrides = {
      buffers: [buffer],
      activeBuffer: buffer,
      applyAISQLChange: () => ({
        success: true,
        finalQueryKey: createQueryKey("SELECT 1", 0),
      }),
    }
    const chat = await seedChat("SQL refinement", {
      bufferId: buffer.id,
      queryKey: createQueryKey(buffer.value, 0),
      currentSQL: buffer.value,
      messages: [],
    })
    const server = chatServer(
      "openai",
      suggestion("openai", "SELECT 1", "Suggestion 1."),
    )
    renderChat()
    await openChat()
    await sendMessage("Select 1")
    await finishTurn("Suggestion 1.")
    await sendMessage("/effort high")
    expect(getByHook("chat-command-done")).toHaveTextContent(
      "Effort set to High",
    )
    await userEvent.click(getByHook(`message-action-${decision}`))
    await waitFor(async () =>
      expect(
        (await aiConversationStore.getMessages(chat.id)).at(-1),
      ).toMatchObject({ role: "user", hideFromUI: true }),
    )

    await sendMessage("/effort default")
    const notes = getAllByHook("chat-command-done")
    expect(notes).toHaveLength(2)
    expect(notes[1]).toHaveTextContent("Effort set to Default")
    expect(
      getByHook("inline-diff-container").compareDocumentPosition(notes[1]) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(queryByHook("chat-command-error")).not.toBeInTheDocument()
    expect(server.requests).toHaveLength(2)
  },
)

it.each(["restricted", "granted"] as const)(
  "replays an applied earlier suggestion according to the original turn's %s Read scope",
  async (readAccess) => {
    // Given an earlier suggestion and an assistant with Read off
    const buffer = { id: 42, label: "Query", value: "SELECT 0", position: 0 }
    editorAdapter.overrides = {
      buffers: [buffer],
      activeBuffer: buffer,
      applyAISQLChange: vi.fn(({ newSQL }: { newSQL: string }) => {
        buffer.value = newSQL
        return { success: true, finalQueryKey: createQueryKey(newSQL, 0) }
      }),
    }
    const chat = await seedChat("Earlier suggestions", {
      bufferId: buffer.id,
      queryKey: createQueryKey(buffer.value, 0),
      currentSQL: buffer.value,
      messages: [
        {
          id: "earlier",
          role: "assistant",
          content: "Try this instead.",
          sql: "SELECT 42",
          previousSQL: buffer.value,
          isRejected: true,
          timestamp: Date.now(),
          readAccess,
        },
      ],
    })
    const server = chatServer("openai", [
      fixtures.createFinalResponse("openai", "Noted."),
    ])
    const note = "User replaced query with one of your previous suggestions."
    renderChat()
    await openChat()

    // When the user re-applies the suggestion and sends the next turn
    await userEvent.click(getByHook("message-action-apply"))
    await waitFor(async () =>
      expect(await aiConversationStore.getMessages(chat.id)).toContainEqual(
        expect.objectContaining({ readAccess, hideFromUI: true }),
      ),
    )
    await sendMessage("Next question")
    await waitFor(() => expect(server.requests).toHaveLength(1))
    const input = JSON.stringify(server.requests[0].body)

    // Then the event inherits the suggestion's scope
    if (readAccess === "restricted") {
      expect(input).toContain(note)
      expect(input).not.toContain(READ_CONTEXT_WITHHELD)
    } else {
      expect(input).not.toContain(note)
      expect(input).toContain(READ_CONTEXT_WITHHELD)
    }
  },
)

it.each(["Control", "Meta"])(
  "chooses a model with %s+Enter without accepting the pending SQL preview",
  async (modifier) => {
    // Given the editor showing a pending diff from a chat bound to no tab
    const sql = "SELECT 42;"
    const chat = await seedChat("Query", {
      currentSQL: sql,
      messages: [
        {
          id: "suggestion",
          role: "assistant",
          content: "Here it is.",
          sql,
          previousSQL: "",
          timestamp: Date.now(),
        },
      ],
    })
    const addBuffer = vi.fn(() => Promise.resolve(fallbackBuffer))
    editorAdapter.overrides = {
      addBuffer,
      activeBuffer: {
        id: 42,
        label: "AI Suggestion",
        position: 0,
        value: "",
        isPreviewBuffer: true,
        previewContent: {
          type: "diff",
          original: "",
          modified: sql,
          conversationId: chat.id,
        },
      },
    }
    const settings = settingsWithRead()
    Object.assign(settings.providers, settingsWithRead("anthropic").providers)
    renderChat("openai", <Editor />, settings)
    await openChat()
    await waitFor(() => expect(getByHook("diff-accept-button")).toBeEnabled())

    // When the user confirms a model in the focused search field
    await userEvent.click(getByHook("chat-model-picker"))
    const search = screen.getByRole("combobox", { name: "Search models" })
    await userEvent.type(search, "Claude Sonnet 4.5")
    expect(search).toHaveFocus()
    await userEvent.keyboard(`{${modifier}>}{Enter}{/${modifier}}`)

    // Then only the model changes; the editor still awaits a decision
    expect(getByHook("chat-model-picker")).toHaveTextContent(
      "Claude Sonnet 4.5",
    )
    expect(addBuffer).not.toHaveBeenCalled()
    expect(getByHook("diff-accept-button")).toBeEnabled()
    expect(getByHook("diff-reject-button")).toBeEnabled()
  },
)

it.each([
  { repeated: "right away", later: [{ sql: "SELECT 1;" }], shown: "SELECT 1" },
  {
    repeated: "after an undecided one",
    later: [{ sql: "SELECT 2;" }, { sql: "SELECT 1;" }],
    shown: "SELECT 1",
  },
  {
    repeated: "never, but another one is accepted after an undecided one",
    later: [{ sql: "SELECT 2;" }, { sql: "SELECT 3;", isAccepted: true }],
    shown: "SELECT 3",
  },
])(
  "asks for no decision in the preview of an accepted query (suggested again: $repeated)",
  async ({ later, shown }) => {
    // Given an accepted query and the suggestions after it, the shown one last
    const chat = await seedChat("Query", {
      currentSQL: shown,
      messages: [
        { sql: "SELECT 1;", previousSQL: "", isAccepted: true },
        ...later.map((message) => ({ ...message, previousSQL: "SELECT 1" })),
      ].flatMap((message, index) => [
        {
          id: `request-${index}`,
          role: "user" as const,
          content: "Suggest a query.",
          timestamp: Date.now(),
        },
        {
          id: `suggestion-${index}`,
          role: "assistant" as const,
          content: "Here it is.",
          timestamp: Date.now(),
          ...message,
        },
      ]),
    })
    editorAdapter.overrides = {
      activeBuffer: {
        id: 42,
        label: "AI Suggestion",
        position: 0,
        value: "",
        isPreviewBuffer: true,
        previewContent: {
          type: "diff",
          original: "SELECT 1",
          modified: `${shown}\n`,
          conversationId: chat.id,
        },
      },
    }

    // When the user opens its Diff preview beside the chat
    renderChat("openai", <Editor />)
    await openChat()
    await waitFor(() =>
      expect(getAllByHook("inline-diff-container")).toHaveLength(
        later.length + 1,
      ),
    )

    // Then there is nothing to accept or reject
    expect(getByHook("diff-editor-container")).toBeInTheDocument()
    expect(queryByHook("diff-accept-button")).not.toBeInTheDocument()
    expect(queryByHook("diff-reject-button")).not.toBeInTheDocument()
  },
)

describe("accepting a suggestion from a chat bound to no tab", () => {
  let editor: EditorContext | undefined
  const CaptureEditor = () => {
    editor = useEditor()
    return null
  }

  // The one SQL editor every SQL tab shares, showing the script tab. It
  // records which tab's text gets the AI highlight and the scroll.
  const showScriptTabInEditor = (context: EditorContext) => {
    const calls: string[] = []
    const model = (tab: string) => ({
      tab,
      getValue: () => "",
      getFullModelRange: () => ({}),
      getPositionAt: (offset: number) => ({
        lineNumber: 1,
        column: offset + 1,
      }),
      deltaDecorations: (_old: string[], next: unknown[]) => {
        if (next.length > 0) calls.push(`highlight ${tab}`)
        return ["ai-highlight"]
      },
      isDisposed: () => false,
      dispose: () => undefined,
    })
    let shown = model("script tab")
    context.editorRef.current = {
      getModel: () => shown,
      setModel: (next: typeof shown) => {
        shown = next
      },
      revealPositionNearTop: () => calls.push(`scroll ${shown.tab}`),
      saveViewState: () => null,
      restoreViewState: () => undefined,
      setSelection: () => undefined,
      focus: () => undefined,
    } as unknown as NonNullable<EditorContext["editorRef"]["current"]>
    context.monacoRef.current = {
      editor: {
        createModel: () => model("new tab"),
        setModelMarkers: () => undefined,
      },
    } as unknown as NonNullable<EditorContext["monacoRef"]["current"]>
    return calls
  }

  it.each([
    {
      tabs: "free",
      tabsDisabled: false,
      activeTab: "new tab",
      editorCalls: ["highlight new tab", "scroll new tab"],
    },
    {
      tabs: "locked by a running script",
      tabsDisabled: true,
      activeTab: "script tab",
      editorCalls: [],
    },
  ])(
    "highlights the query only in a tab on screen when tabs are $tabs",
    async ({ tabsDisabled, activeTab, editorCalls }) => {
      // Given a script tab in the editor and a chat bound to no tab
      await db.buffers.clear()
      if (!(await bufferStore.getActiveId())) {
        await db.editor_settings.add({ key: "activeBufferId", value: 0 })
      }
      const script = await db.buffers.add(
        makeBuffer({
          label: "Script",
          value: "insert into t values(1);\ninsert into t values(2);",
          position: 0,
        }),
      )
      await bufferStore.setActiveId(script)
      chatServer("openai", suggestion("openai", "SELECT 42", "Here it is."))
      renderChat("openai", <CaptureEditor />, undefined, { withEditor: true })
      await waitFor(() => expect(editor?.activeBuffer.id).toBe(script))
      const context = editor as EditorContext
      const calls = showScriptTabInEditor(context)
      act(() => context.setTabsDisabled(tabsDisabled))
      await openChat()
      await sendMessage("Give me a query")
      await finishTurn("Here it is.")

      // When the user accepts the suggestion
      await userEvent.click(getByHook("message-action-accept"))
      await waitFor(() =>
        expect(getAllByHook("inline-diff-container")[0]).toHaveTextContent(
          "Accepted",
        ),
      )

      // Then the query opens in a new tab that the chat now follows, and only
      // a tab on screen gets the highlight and the scroll
      const newTab = (await db.buffers.toArray()).find((b) => b.id !== script)
      expect(newTab?.value).toMatch(/^SELECT\s+42;$/)
      expect(
        (await db.ai_conversations.toArray()).map((chat) => chat.bufferId),
      ).toEqual([newTab?.id])
      expect((await bufferStore.getActiveId())?.value).toBe(
        activeTab === "new tab" ? newTab?.id : script,
      )
      expect(calls).toEqual(editorCalls)
      const events = (await db.events.toArray()).map(({ name }) => name)
      expect(events.filter((name) => name === "tab.add")).toHaveLength(1)
    },
  )
})

describe("the Diff preview of a suggestion while a script runs", () => {
  let editor: EditorContext | undefined
  const CaptureEditor = () => {
    editor = useEditor()
    return null
  }
  const previewTabs = async () =>
    (await db.buffers.toArray()).filter((buffer) => buffer.isPreviewBuffer)

  it("keeps the AI preview tab in the background until the script ends", async () => {
    // Given a script running in the active SQL tab, which locks the tabs, and
    // a suggestion in the chat
    await db.buffers.clear()
    if (!(await bufferStore.getActiveId())) {
      await db.editor_settings.add({ key: "activeBufferId", value: 0 })
    }
    const script = await db.buffers.add(
      makeBuffer({
        label: "Script",
        value: "insert into t values(1);\ninsert into t values(2);",
        position: 0,
      }),
    )
    await bufferStore.setActiveId(script)
    chatServer("openai", suggestion("openai", "SELECT 42", "Here it is."))
    renderChat("openai", <CaptureEditor />, undefined, { withEditor: true })
    await waitFor(() => expect(editor?.activeBuffer.id).toBe(script))
    act(() => (editor as EditorContext).setTabsDisabled(true))
    await openChat()
    await sendMessage("Give me a query")
    await finishTurn("Here it is.")
    const diffPreview = within(
      getAllByHook("inline-diff-container")[0],
    ).getByRole("button", { name: "Diff preview" })

    // When the user clicks Diff preview, and clicks it again once nothing
    // seems to happen
    await userEvent.click(diffPreview)
    await waitFor(async () => expect(await previewTabs()).toHaveLength(1))
    await waitFor(() =>
      expect(editor?.buffers.some((b) => b.isPreviewBuffer)).toBe(true),
    )
    await userEvent.click(diffPreview)

    // Then the script's tab stays on screen, and the suggestion waits in one
    // AI preview tab
    const [preview] = await previewTabs()
    expect(preview).toMatchObject({
      label: "AI Suggestion",
      previewContent: expect.objectContaining({
        type: "diff",
        modified: expect.stringMatching(/SELECT\s+42/) as unknown,
      }) as unknown,
    })
    expect(await previewTabs()).toHaveLength(1)
    expect(editor?.activeBuffer.id).toBe(script)
    expect((await bufferStore.getActiveId())?.value).toBe(script)

    // When the script ends and the user clicks Diff preview
    act(() => (editor as EditorContext).setTabsDisabled(false))
    await userEvent.click(diffPreview)

    // Then the AI preview tab comes on screen
    await waitFor(() => expect(editor?.activeBuffer.id).toBe(preview.id))
    expect((await bufferStore.getActiveId())?.value).toBe(preview.id)
  })
})
