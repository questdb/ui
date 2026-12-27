// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { expect, it, vi } from "vitest"
import {
  mockAgent,
  openAgentChat,
  savedReply,
  startAgentTurn,
} from "./support/mockAgent"
import {
  editorAdapter,
  getByHook,
  openChat,
  queryByHook,
  seedChat,
  sendMessage,
} from "./support/chatHarness"
import Editor from "../../../src/scenes/Editor"
import { fallbackBuffer } from "../../../src/store/buffers"
import { AIStatusIndicator } from "../../../src/components/AIStatusIndicator"
import type {
  AgentQuestionField,
  AgentUpdate,
} from "../../../src/utils/localAgent/protocol"

// The editor's chart library reads the pixel ratio at import time.
vi.hoisted(() => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }))
})

const choice: AgentQuestionField = {
  id: "style",
  kind: "choice",
  title: null,
  prompt: "Which display style?",
  options: [{ value: "compact", label: "Compact", description: null }],
  multiple: false,
  required: true,
  otherFieldId: null,
}

it.each([
  ["question", "same message"],
  ["link", "same message"],
  ["question", "new message"],
  ["link", "new message"],
])(
  "renders the answered %s separately from the %s Markdown, live and after reopening",
  async (request, resume) => {
    const open = vi.spyOn(window, "open").mockReturnValue(null)
    const agent = mockAgent()
    const { sent, update, ask, endTurn } = agent
    const { prompt, unmount } = await startAgentTurn(
      agent,
      "Show a sample query",
    )
    const { v, conversationId } = prompt
    const sameMessage = resume === "same message"
    const prefix = sameMessage ? "```sql\nSELECT 42" : "```sql\nSELECT 42;"
    const suffix = sameMessage ? "\n  + 1;\n```" : "Here is your sample."
    const stream = (text: string, messageId = "reply") =>
      update({ kind: "message_chunk", messageId, text })
    const link = request === "link"
    const url = "https://example.invalid/setup?state=sample"
    const question = link
      ? "Open the setup page at example.invalid"
      : "Which display style?"
    act(() => {
      stream(prefix)
      ask({
        requestId: "request-1",
        message: link ? `Open the setup page at ${url}` : question,
        ...(link && { url }),
        fields: link ? [] : [choice],
      })
    })

    await userEvent.click(
      getByHook(link ? "chat-link-open" : "chat-question-option"),
    )
    if (link) {
      expect(open).toHaveBeenCalledWith(url, "_blank", "noopener,noreferrer")
      expect(sent.at(-1)?.type).not.toBe("agent_question_answer")
      expect(queryByHook("chat-question-record")).not.toBeInTheDocument()
      expect(getByHook("chat-link-copy")).toBeEnabled()
      await userEvent.click(getByHook("chat-link-confirm"))
    }
    expect(sent.at(-1)).toEqual({
      v,
      type: "agent_question_answer",
      requestId: "request-1",
      answers: link ? {} : { style: "compact" },
    })

    const answer = link ? "Opened example.invalid" : "Compact"
    const expectVisibleTranscript = (resumed: boolean) => {
      const card = getByHook("chat-question-record")
      expect(card).toBeVisible()
      expect(card).toHaveTextContent(question)
      expect(card).toHaveTextContent(answer)
      expect(
        getByHook("chat-message-code-block").querySelector("pre")?.textContent,
      ).toBe(
        sameMessage
          ? resumed
            ? "SELECT 42\n  + 1;"
            : "SELECT 42"
          : "SELECT 42;",
      )
      if (resumed && !sameMessage)
        expect(screen.getByText(suffix)).toBeVisible()
    }
    await waitFor(() => expectVisibleTranscript(false))
    act(() => {
      stream(suffix, sameMessage ? "reply" : "follow-up")
      endTurn()
    })
    await waitFor(() =>
      expect(getByHook("chat-response-copy")).toBeInTheDocument(),
    )
    expectVisibleTranscript(true)
    await userEvent.click(getByHook("chat-window-close"))
    unmount()

    const record = {
      questions: [{ question, answer }],
      skipped: false,
      askedAt: expect.any(Number) as number,
      ...(link && { link: true }),
    }
    const recordText = link
      ? `${question}\n${answer}`
      : `Question: ${question}\nAnswer: ${answer}`
    await waitFor(async () => {
      const saved = await savedReply(conversationId)
      expect(saved?.operationHistory).toContainEqual(
        expect.objectContaining({
          transcriptBlock: { kind: "question", record },
        }),
      )
      expect(saved?.content).toBe(
        sameMessage
          ? `${prefix}${suffix}\n\n${recordText}`
          : `${prefix}\n\n${recordText}\n\n${suffix}`,
      )
    })

    await openAgentChat()
    await waitFor(() => expectVisibleTranscript(true))
    expect(fetch).not.toHaveBeenCalled()
  },
)

it("keeps thinking after an answered question, and keeps the reply whole while a tool ends", async () => {
  // Given an agent that runs a command, thinks, and asks a question
  const agent = mockAgent()
  const { update, ask, endTurn } = agent
  await startAgentTurn(agent, "Show a sample query")
  update(
    {
      kind: "tool_call",
      toolCallId: "build",
      title: "make build",
      name: null,
      toolKind: "execute",
      status: "in_progress",
      content: null,
    },
    { kind: "thought_chunk", text: "A sample needs a style." },
  )
  // Asked after two seconds, once more by a bridge that reconnects, and
  // answered after a minute
  for (const wait of [2_000, 20_000]) {
    vi.setSystemTime(Date.now() + wait)
    ask({
      requestId: "request-1",
      message: "Which display style?",
      fields: [choice],
    })
  }
  vi.setSystemTime(Date.now() + 40_000)
  await userEvent.click(getByHook("chat-question-option"))

  // When it goes on thinking
  update({ kind: "thought_chunk", text: "\n\nCompact it is." })

  // Then the thought after the answer is a step of its own, still running
  await waitFor(() =>
    expect(
      Array.from(
        document.querySelectorAll(
          '[data-hook="assistant-mode-thinking"] [data-state]',
        ),
        (step) => step.getAttribute("data-state"),
      ),
    ).toEqual(["done", "running"]),
  )
  expect(screen.getByText("Compact it is.")).toBeVisible()
  // And the first one does not count the wait for the user
  expect(
    document.querySelector('[data-hook="assistant-mode-thinking"]'),
  ).toHaveTextContent("Thinking(2s)")

  // When the command ends in the middle of the query the agent writes
  const reply = (text: string): AgentUpdate => ({
    kind: "message_chunk",
    messageId: "reply",
    text,
  })
  update(reply("```sql\nSELECT 42"))
  update({
    kind: "tool_call_update",
    toolCallId: "build",
    title: null,
    status: "completed",
    error: null,
    content: null,
  })
  update(reply("\n  + 1;\n```"))

  // Then one code block holds the whole query
  endTurn()
  await waitFor(() =>
    expect(getByHook("chat-response-copy")).toBeInTheDocument(),
  )
  expect(
    getByHook("chat-message-code-block").querySelector("pre")?.textContent,
  ).toBe("SELECT 42\n  + 1;")
})

it.each(["correct", "stop"])(
  "retracts a rejected selection from the reply before the user can %s",
  async (action) => {
    // Given a question with more choices than one answer can carry
    const agent = mockAgent()
    const { sent, update, ask, endTurn } = agent
    const { prompt } = await startAgentTurn(agent, "Select tables")
    const { conversationId } = prompt
    const options = Array.from({ length: 51 }, (_, i) => ({
      value: String(i + 1),
      label: `Table${String(i + 1).padStart(2, "0")}`,
      description: null,
    }))
    const askTables = () =>
      ask({
        requestId: "tables",
        message: "Which tables?",
        fields: [{ ...choice, prompt: null, multiple: true, options }],
      })
    askTables()
    const correct = action === "correct"
    const boxes = screen.getAllByRole("checkbox")
    for (const box of boxes.slice(1, correct ? 51 : 2)) fireEvent.click(box)
    if (correct) {
      expect(boxes[0]).toBeDisabled()
      fireEvent.keyDown(boxes[1], { key: "1" })
    }
    await userEvent.click(getByHook("chat-question-next"))
    expect(getByHook("chat-question-record")).toHaveTextContent("Table02")

    // When the bridge asks again, possibly after more Markdown arrived
    const title = "The answer did not reach the agent"
    const text = "Checking tables."
    act(() => {
      if (correct) update({ kind: "message_chunk", messageId: "next", text })
      update({ kind: "notice", severity: "error", title, description: null })
      askTables()
    })

    // Then the notice survives, not the answer the bridge rejected
    await waitFor(() => expect(queryByHook("chat-question-record")).toBeNull())
    expect(getByHook("chat-notice")).toHaveTextContent(title)
    if (correct) {
      expect(sent.at(-1)).toMatchObject({
        answers: { style: options.slice(1).map(({ value }) => value) },
      })
      expect(screen.getByText(text)).toBeVisible()
      await userEvent.click(screen.getByRole("checkbox", { name: "Table01" }))
      await userEvent.click(getByHook("chat-question-next"))
    } else {
      await userEvent.click(getByHook("chat-question-stop"))
    }
    endTurn(correct ? "end_turn" : "cancelled")
    const expected = correct
      ? "Checking tables.\n\nQuestion: Which tables?\nAnswer: Table01"
      : null
    await waitFor(async () => {
      const saved = await savedReply(conversationId)
      expect(saved?.content).toBe(expected)
      expect(
        saved?.operationHistory?.filter(
          (entry) => entry.transcriptBlock?.kind === "question",
        ),
      ).toHaveLength(correct ? 1 : 0)
    })
    if (correct) {
      vi.stubGlobal("isSecureContext", true)
      await userEvent.setup().click(getByHook("chat-response-copy"))
      await waitFor(async () =>
        expect(await navigator.clipboard.readText()).toBe(expected),
      )
    }
  },
)

it.each(["Control", "Meta"])(
  "advances text and custom answers with %s+Enter without accepting pending SQL",
  async (modifier) => {
    // Given a follow-up question alongside the earlier suggestion's diff
    const sql = "SELECT 42;"
    const chat = await seedChat("Query", {
      currentSQL: sql,
      messages: [
        {
          id: "suggestion",
          role: "assistant",
          content: "Try this.",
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
    const agent = mockAgent()
    const { sent, ask, endTurn } = agent
    await startAgentTurn(agent, "Choose a display style", <Editor />)
    ask({
      requestId: "request-1",
      message: "Display preferences",
      fields: [
        {
          id: "label",
          kind: "text",
          title: null,
          prompt: "What label?",
          required: true,
        },
        { ...choice, otherFieldId: "custom" },
      ],
    })
    expect(getByHook("diff-accept-button")).toBeEnabled()

    // When the same shortcut advances both kinds of question input
    const shortcut = `{${modifier}>}{Enter}{/${modifier}}`
    await userEvent.type(
      screen.getByRole("textbox", { name: "What label?" }),
      "Trades",
    )
    await userEvent.keyboard(shortcut)
    expect(addBuffer).not.toHaveBeenCalled()
    await userEvent.click(
      screen.getByRole("radio", { name: "Type your own answer" }),
    )
    await userEvent.type(
      screen.getByRole("textbox", { name: "Your own answer" }),
      "Wide",
    )
    await userEvent.keyboard(shortcut)

    // Then both drafts reach review, leaving the diff undecided
    expect(
      screen.getByRole("button", { name: "What label? Trades" }),
    ).toBeVisible()
    expect(
      screen.getByRole("button", { name: "Which display style? Wide" }),
    ).toBeVisible()
    expect(getByHook("chat-question-send")).toBeEnabled()
    expect(
      sent.some((message) => message.type === "agent_question_answer"),
    ).toBe(false)
    expect(addBuffer).not.toHaveBeenCalled()
    expect(getByHook("diff-accept-button")).toBeEnabled()
    expect(getByHook("diff-reject-button")).toBeEnabled()

    // The editor still accepts an unclaimed press of the same shortcut.
    endTurn()
    await userEvent.click(getByHook("diff-editor-container"))
    await userEvent.keyboard(shortcut)
    await waitFor(() =>
      expect(addBuffer).toHaveBeenCalledWith(
        { value: sql },
        { activate: false },
      ),
    )
    await waitFor(() => expect(queryByHook("diff-accept-button")).toBeNull())
  },
)

it("restores only the active question draft after the drawer temporarily closes", async () => {
  // Given a live form with two required answers
  const agent = mockAgent()
  const { sent, deliver, ask, endTurn } = agent
  const { prompt } = await startAgentTurn(agent, "Choose a display style")
  const { v } = prompt
  const fields: AgentQuestionField[] = [
    choice,
    {
      id: "label",
      kind: "text",
      title: "Label",
      prompt: "What label?",
      required: true,
    },
  ]
  const askAs = (requestId: string) =>
    ask({
      requestId,
      message: "Display preferences",
      fields: structuredClone(fields),
    })
  askAs("request-1")
  await userEvent.click(getByHook("chat-question-option"))
  await userEvent.type(getByHook("chat-question-text-answer"), "Sample label")
  const original = getByHook("chat-question-card")
  await userEvent.click(getByHook("chat-window-close"))
  expect(original).not.toBeInTheDocument()
  await openChat()
  expect(getByHook("chat-question-text-answer")).toHaveValue("Sample label")

  // When a reconnect replays the pending question while the card is unmounted
  await userEvent.click(getByHook("chat-window-close"))
  expect(queryByHook("chat-question-card")).not.toBeInTheDocument()
  askAs("request-1")
  await openChat()

  // Then the current tab and both answers survive without being submitted
  expect(getByHook("chat-question-text-answer")).toHaveValue("Sample label")
  await userEvent.click(getByHook("chat-question-review-tab"))
  expect(getByHook("chat-question-send")).toBeEnabled()
  expect(
    screen.getByRole("button", { name: /Which display style\? Compact/ }),
  ).toBeVisible()
  expect(sent.some((message) => message.type === "agent_question_answer")).toBe(
    false,
  )

  deliver({ v, type: "agent_question_closed", requestId: "request-1" })
  askAs("request-2")
  await userEvent.click(getByHook("chat-question-review-tab"))
  const required = "This question requires an answer."
  expect(screen.getAllByText(required)).toHaveLength(2)
  expect(getByHook("chat-question-send")).toBeDisabled()

  endTurn()
  await waitFor(() =>
    expect(queryByHook("chat-question-card")).not.toBeInTheDocument(),
  )
})

it("shows a pending question while the chat is closed, also after the user dismissed the progress", async () => {
  // Given a running agent turn, with the drawer closed and its progress
  // dismissed
  const agent = mockAgent()
  await startAgentTurn(agent, "Show a sample query", <AIStatusIndicator />)
  await userEvent.click(getByHook("chat-window-close"))
  await waitFor(() =>
    expect(getByHook("ai-status-text")).toHaveTextContent("Working..."),
  )
  await userEvent.click(
    screen.getByRole("button", { name: "Dismiss AI status" }),
  )
  expect(queryByHook("ai-status-indicator")).toBeNull()

  // When the same turn needs input
  agent.ask({
    requestId: "req-1",
    message: "Please answer.",
    fields: [choice],
  })

  // Then the indicator is back, and leads to the question
  expect(getByHook("ai-status-text")).toHaveTextContent("Input requested")
  await userEvent.click(getByHook("ai-status-view-chat"))
  await waitFor(() => expect(queryByHook("chat-question-card")).toBeVisible())
  expect(screen.getByText("Please answer.")).toBeVisible()
})

it("keeps the delivery note visible and the queue removable during an asynchronous question", async () => {
  // Given a single question whose message explains how the agent will proceed
  const agent = mockAgent()
  const { sent, prompts, update, ask, endTurn } = agent
  const { prompt } = await startAgentTurn(
    agent,
    "Analyze a table",
    <AIStatusIndicator />,
  )
  const { v, conversationId } = prompt
  const followUp = "Continue with daily totals."
  await sendMessage(followUp)
  const remove = () =>
    screen.getByRole("button", { name: "Remove queued message" })
  expect(remove()).toBeEnabled()
  const title = "Which table should I analyze?"
  const message = "Codex keeps working while you answer."
  ask({
    requestId: "req-1",
    message,
    fields: [
      {
        id: "question_0",
        kind: "choice",
        title,
        prompt: null,
        options: [{ value: "trades", label: "trades", description: null }],
        multiple: false,
        required: false,
        otherFieldId: "question_0_note",
      },
    ],
  })
  expect(screen.getByText(title)).toBeVisible()
  expect(screen.getByText(message)).toBeVisible()

  // When the agent keeps working while the drawer is closed
  await userEvent.click(getByHook("chat-window-close"))
  expect(getByHook("ai-status-text")).toHaveTextContent("Input requested")
  update({ kind: "message_chunk", messageId: null, text: "Still working." })
  expect(getByHook("ai-status-text")).toHaveTextContent("Input requested")
  await userEvent.click(screen.getByRole("button", { name: "View chat" }))

  // Then the update and question coexist, and the answer keeps its context
  expect(await screen.findByText("Still working.")).toBeVisible()
  expect(screen.getByText(title)).toBeVisible()
  expect(screen.getByText(message)).toBeVisible()
  expect(remove()).toBeVisible()
  expect(screen.getByText(followUp)).toBeVisible()
  expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument()
  expect(
    screen.queryByRole("button", { name: "Send now" }),
  ).not.toBeInTheDocument()
  expect(queryByHook("chat-input-textarea")).not.toBeInTheDocument()
  await userEvent.click(remove())
  expect(queryByHook("chat-queued-message")).not.toBeInTheDocument()
  await userEvent.click(screen.getByRole("radio", { name: "trades" }))
  expect(sent.at(-1)).toEqual({
    v,
    type: "agent_question_answer",
    requestId: "req-1",
    answers: { question_0: "trades" },
  })
  endTurn()
  await waitFor(async () => {
    expect((await savedReply(conversationId))?.content).toBe(
      `Still working.\n\n${message}\n\nQuestion: ${title}\nAnswer: trades`,
    )
  })
  await waitFor(() => expect(getByHook("chat-window-new")).toBeEnabled())
  expect(prompts()).toEqual([prompt])
})

it.each([
  ["choice", null],
  ["empty", ""],
  ["text", "SELECT price"],
  ["number", "42"],
] as const)(
  "Escape skips %s before closing chat, but not over typed text",
  async (kind, draft) => {
    const agent = mockAgent()
    const { sent, ask, endTurn } = agent
    // Given an agent's question waiting in the open chat, which takes the
    // place of the message input
    const { prompt } = await startAgentTurn(agent, "Choose a display style")
    const { v } = prompt
    ask({
      requestId: "request-1",
      message: "Display preferences",
      fields: [
        draft === null
          ? choice
          : {
              id: "value",
              kind: "text",
              prompt: "Which value?",
              title: null,
              required: true,
              numericType: kind === "number" ? "number" : undefined,
            },
      ],
    })
    await waitFor(() => expect(getByHook("chat-question-card")).toBeVisible())
    expect(getByHook("ai-chat-window")).toContainElement(
      document.activeElement as HTMLElement,
    )
    if (draft !== null) {
      const input = screen.getByRole("textbox", { name: "Which value?" })
      await userEvent.click(input)
      if (draft) await userEvent.keyboard(draft)
      fireEvent.keyDown(input, { key: "Escape", isComposing: true })
      expect(input).toHaveFocus()
      expect(input).toHaveValue(draft)
      if (draft) {
        // Text the user typed is not lost to Escape
        await userEvent.keyboard("{Escape}")
        expect(sent.map(({ type }) => type)).not.toContain(
          "agent_question_answer",
        )
        expect(input).toHaveFocus()
        expect(input).toHaveValue(draft)
        await userEvent.clear(input)
      }
    }

    // When the user presses Escape
    await userEvent.keyboard("{Escape}")

    // Then the question is skipped and the chat stays open
    expect(sent.at(-1)).toEqual({
      v,
      type: "agent_question_answer",
      requestId: "request-1",
      answers: null,
    })
    expect(getByHook("ai-chat-window")).toBeVisible()

    // When the agent ends its answer and the user presses Escape again
    endTurn()
    await waitFor(() =>
      expect(queryByHook("chat-question-card")).not.toBeInTheDocument(),
    )
    await userEvent.keyboard("{Escape}")

    // Then the chat closes
    await waitFor(() =>
      expect(queryByHook("ai-chat-window")).not.toBeInTheDocument(),
    )
  },
)
