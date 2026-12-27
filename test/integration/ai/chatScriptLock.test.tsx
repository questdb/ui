// @vitest-environment jsdom
import {
  renderChat,
  openChat,
  sendMessage,
  chatServer,
  fixtures,
  getByHook,
  getAllByHook,
  seedChat,
  editorAdapter,
  installFakeSqlEditor,
} from "./support/chatHarness"
import React from "react"
import { beforeEach, describe, expect, it, vi, type SpyInstance } from "vitest"
import { act, fireEvent, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "../../../src/components/Toast"
import { db } from "../../../src/store/db"
import { aiConversationStore } from "../../../src/store/aiConversations"
import { bufferStore, makeBuffer } from "../../../src/store/buffers"
import { createQueryKey } from "../../../src/scenes/Editor/Monaco/utils"
import { questExecution } from "../../../src/utils/questdb/queryExecution"
import {
  useEditor,
  type EditorContext,
} from "../../../src/providers/EditorProvider"
import { useActiveConversationMessages } from "../../../src/providers/AIConversationProvider"
import type {
  AIConversation,
  ConversationMessage,
} from "../../../src/providers/AIConversationProvider/types"
import type { ChatMessagesProps } from "../../../src/scenes/Editor/AIChatWindow/ChatMessages"
import type { ChatInputProps } from "../../../src/scenes/Editor/AIChatWindow/ChatInput"

// Every action of the AI chat that can bring a tab on screen, add a tab or
// change the SQL editor, run while a script runs in the active SQL tab (which
// locks the tabs) and with the tabs free. While the script runs, no action
// switches tabs or changes the editor showing the script; an Accept that would
// need to waits for the script to end. With the tabs free, each does what it
// did before.

let editor: EditorContext
const CaptureEditor = () => {
  editor = useEditor()
  return null
}
// What the agent gets as the conversation in its next request.
let chatMessages: ConversationMessage[] = []
const CaptureChat = () => {
  chatMessages = useActiveConversationMessages()
  return null
}

const SUGGESTION = "SELECT 42"
const SCRIPT_RUNNING =
  "A script is running. Apply the suggestion once it finishes."
const TEXT = {
  script: "select 1;\nselect 2;",
  other: "select 'other';",
  closed: "select 'closed';",
}
// The query a chat about each tab is bound to.
const QUERY = {
  script: "select 1",
  other: "select 'other'",
  closed: "select 'closed'",
}
type Tabs = { script: number; other: number; closed: number; notebook: number }
const tabOf = (text: string) =>
  text === TEXT.script
    ? "script"
    : text === TEXT.other
      ? "other"
      : text === TEXT.closed
        ? "closed"
        : text === ""
          ? "preview"
          : "new tab"

const seedTabs = async (previewOpen: boolean): Promise<Tabs> => {
  await db.buffers.clear()
  if (!(await bufferStore.getActiveId())) {
    await db.editor_settings.add({ key: "activeBufferId", value: 0 })
  }
  const add = (row: Parameters<typeof makeBuffer>[0]) =>
    db.buffers.add(makeBuffer(row))
  const tabs = {
    script: await add({ label: "Script", value: TEXT.script, position: 0 }),
    other: await add({ label: "Other", value: TEXT.other, position: 1 }),
    notebook: await add({
      label: "Notebook",
      notebookViewState: { cells: [] },
      position: 2,
    }),
    closed: await add({
      label: "Closed",
      value: TEXT.closed,
      position: -1,
      archived: true,
      archivedAt: Date.now(),
    }),
  }
  if (previewOpen) {
    await add({
      label: "AI Suggestion",
      isPreviewBuffer: true,
      previewContent: { type: "diff", original: "", modified: SUGGESTION },
      position: 3,
    })
  }
  await bufferStore.setActiveId(tabs.script)
  return tabs
}

// The tab the chat is about.
type Binding =
  | "the running tab"
  | "another tab"
  | "a closed tab"
  | "no tab"
  | "a notebook"
const bindingOf = (binding: Binding, tabs: Tabs): Partial<AIConversation> => {
  const query = (tab: keyof typeof QUERY) => ({
    bufferId: tabs[tab],
    queryKey: createQueryKey(QUERY[tab], 0),
    currentSQL: QUERY[tab],
  })
  switch (binding) {
    case "the running tab":
      return query("script")
    case "another tab":
      return query("other")
    case "a closed tab":
      return query("closed")
    case "a notebook":
      return { notebookBufferId: tabs.notebook }
    case "no tab":
      return {}
  }
}
const CHAT_TAB: Record<Binding, string> = {
  "the running tab": "script",
  "another tab": "other",
  "a closed tab": "closed",
  "no tab": "none",
  "a notebook": "none",
}

type Chat =
  | "a suggestion" // awaiting Accept or Reject
  | "an earlier suggestion" // rejected, offered by Apply to editor
  | "a code block" // an answer with a SQL code block
  | "a request about its query" // the user asked to explain the chat's query
  | "no messages" // the chat opened on its query
const messagesFor = (chat: Chat, currentSQL = ""): ConversationMessage[] => {
  const now = Date.now()
  const question: ConversationMessage = {
    id: "question",
    role: "user",
    content: "Improve it",
    timestamp: now,
  }
  const suggestion: ConversationMessage = {
    id: "suggestion",
    role: "assistant",
    content: "Try this.",
    sql: SUGGESTION,
    previousSQL: currentSQL,
    timestamp: now + 1,
  }
  switch (chat) {
    case "a suggestion":
      return [question, suggestion]
    case "an earlier suggestion":
      return [question, { ...suggestion, isRejected: true }]
    case "a code block":
      return [
        question,
        {
          id: "answer",
          role: "assistant",
          content: "Run this:\n\n```sql\nSELECT 42\n```",
          timestamp: now + 1,
        },
      ]
    case "a request about its query":
      return [
        {
          ...question,
          content: "Explain the query",
          displayType: "explain_request",
          sql: currentSQL,
        },
        {
          id: "answer",
          role: "assistant",
          content: "It selects a string.",
          timestamp: now + 1,
        },
      ]
    case "no messages":
      return []
  }
}

// What the user and the agent can see of the workspace and the chat.
type Summary = {
  // The tab on screen, stored and in the provider.
  shown: string
  // Changes to the SQL editor's screen: tab shown, text, cursor, scroll,
  // highlight, focus.
  editor: string[]
  // Open AI preview tabs, by the SQL they suggest.
  previews: string[]
  // SQL tabs added, by their text.
  newTabs: string[]
  // The tab the chat follows.
  chatTab: string
  suggestion: "pending" | "accepted" | "rejected" | "none"
  // Hidden messages to the agent, by their first sentence.
  agentNotes: string[]
  toasts: string[]
  // Queries sent to the server.
  queries: string[]
}
const unchanged = ({
  binding,
  chat,
  previewOpen = false,
}: Pick<Case, "binding" | "chat" | "previewOpen">): Summary => ({
  shown: "script",
  editor: [],
  previews: previewOpen ? [SUGGESTION] : [],
  newTabs: [],
  chatTab: CHAT_TAB[binding],
  suggestion:
    chat === "a suggestion"
      ? "pending"
      : chat === "an earlier suggestion"
        ? "rejected"
        : "none",
  agentNotes: [],
  toasts: [],
  queries: [],
})
const collapse = (text: string) => text.replace(/\s+/g, " ").trim()

type Run = {
  tabs: Tabs
  chatId: string
  changes: string[]
  toasts: SpyInstance
  queries: string[]
}
const summarize = async (run: Run): Promise<Summary> => {
  const stored = await db.buffers.toArray()
  const seeded = new Map<number | undefined, string>(
    Object.entries(run.tabs).map(([name, id]) => [id, name]),
  )
  const nameOf = (id: number | undefined) =>
    id === undefined
      ? "none"
      : (seeded.get(id) ??
        (stored.find((buffer) => buffer.id === id)?.isPreviewBuffer
          ? "preview"
          : "new tab"))
  const storedShown = nameOf(
    (await bufferStore.getActiveId())?.value as number | undefined,
  )
  const providerShown = nameOf(editor.activeBuffer.id)
  const meta = await aiConversationStore.getMeta(run.chatId)
  const suggestion = chatMessages.find(
    (message) => message.role === "assistant" && message.sql !== undefined,
  )
  return {
    shown:
      storedShown === providerShown
        ? storedShown
        : `${storedShown} (stored), ${providerShown} (provider)`,
    editor: [...run.changes],
    previews: stored
      .filter((buffer) => buffer.isPreviewBuffer && !buffer.archived)
      .map((buffer) =>
        collapse(
          buffer.previewContent?.type === "diff"
            ? buffer.previewContent.modified
            : "",
        ),
      ),
    newTabs: stored
      .filter((buffer) => !seeded.has(buffer.id) && !buffer.isPreviewBuffer)
      .map((buffer) => collapse(buffer.value)),
    chatTab: nameOf(meta?.bufferId),
    suggestion: !suggestion
      ? "none"
      : suggestion.isAccepted
        ? "accepted"
        : suggestion.isRejected
          ? "rejected"
          : "pending",
    agentNotes: chatMessages
      .filter((message) => message.hideFromUI)
      .map((message) => String(message.content).split(/[.:]/)[0]),
    toasts: run.toasts.mock.calls.map(([content]) => String(content)),
    queries: [...run.queries],
  }
}

// Every call the chat makes to the editor provider that can change the tabs,
// so that a test can wait until none is pending.
const TRACKED: Array<keyof EditorContext> = [
  "setActiveBuffer",
  "addBuffer",
  "showPreviewBuffer",
  "closePreviewBuffer",
  "highlightQuery",
  "showBufferForAI",
]
const editorCalls: Array<Promise<unknown>> = []
const settle = async () => {
  for (let seen = -1; seen !== editorCalls.length; ) {
    seen = editorCalls.length
    await act(async () => {
      await Promise.allSettled(editorCalls)
    })
  }
}

beforeEach(() => {
  editorCalls.length = 0
  chatMessages = []
  questExecution.reset()
  editorAdapter.wrap = (context) =>
    Object.fromEntries(
      TRACKED.filter((name) => typeof context[name] === "function").map(
        (name) => [
          name,
          (...args: unknown[]) => {
            const call = (
              context[name] as (...callArgs: unknown[]) => Promise<unknown>
            )(...args)
            editorCalls.push(call)
            return call
          },
        ],
      ),
    )
})

type Case = {
  name: string
  binding: Binding
  chat: Chat
  previewOpen?: boolean
  replies?: Parameters<typeof chatServer>[1]
  act: () => Promise<void>
  // What else shows that the action has finished.
  until?: () => void
  // The summary's changes against the untouched workspace, while a script runs
  // and with the tabs free.
  locked: Partial<Summary>
  free: Partial<Summary>
  // While the script runs, the action leaves everything as it was, so the
  // user does it again once the script ends; otherwise the tabs-free case
  // starts from a fresh workspace.
  repeatsAfterScript: boolean
}

const click = (hook: string) => userEvent.click(getByHook(hook))
const openInEditor = (hook: string) =>
  userEvent.click(
    within(getByHook(hook)).getByRole("button", { name: "Open in editor" }),
  )
const queryShownIn = (tab: string) => [
  `show ${tab}`,
  `focus ${tab}`,
  `scroll ${tab}`,
  `cursor ${tab}`,
  `highlight ${tab}`,
  `focus ${tab}`,
]
const suggestionAppliedTo = (tab: string) => [
  `edit ${tab}`,
  `highlight ${tab}`,
  `cursor ${tab}`,
  `scroll ${tab}`,
  `focus ${tab}`,
]
const ACCEPTED = "User accepted your SQL change"
const REPLACED = "User replaced query with one of your previous suggestions"

const accept = (binding: Binding): Case => {
  const toNewTab = binding === "no tab" || binding === "a closed tab"
  const accepted = {
    suggestion: "accepted" as const,
    agentNotes: [ACCEPTED],
    previews: [],
  }
  return {
    name: `Accept, chat about ${binding}`,
    binding,
    chat: "a suggestion",
    previewOpen: true,
    act: () => click("message-action-accept"),
    // A suggestion for an open tab waits for the script. One for no open tab
    // opens in a new tab, and the AI preview tab closes, in the background:
    // keyboard focus stays where it is.
    locked: toNewTab
      ? { ...accepted, newTabs: ["SELECT 42;"], chatTab: "new tab" }
      : { toasts: [SCRIPT_RUNNING] },
    free: toNewTab
      ? {
          ...accepted,
          newTabs: ["SELECT 42;"],
          chatTab: "new tab",
          shown: "new tab",
          editor: [
            "focus script",
            "show new tab",
            "focus new tab",
            "highlight new tab",
            "scroll new tab",
          ],
        }
      : binding === "the running tab"
        ? {
            ...accepted,
            editor: ["focus script", ...suggestionAppliedTo("script")],
          }
        : {
            ...accepted,
            shown: "other",
            editor: [
              "focus script",
              "show other",
              "focus other",
              ...suggestionAppliedTo("other"),
            ],
          },
    repeatsAfterScript: !toNewTab,
  }
}

const apply = (binding: Binding): Case => {
  const toNewTab = binding === "no tab"
  const applied = { suggestion: "accepted" as const, agentNotes: [REPLACED] }
  return {
    name: `Apply to editor, chat about ${binding}`,
    binding,
    chat: "an earlier suggestion",
    act: () => click("message-action-apply"),
    locked: toNewTab
      ? { ...applied, newTabs: ["SELECT 42;"], chatTab: "new tab" }
      : { toasts: [SCRIPT_RUNNING] },
    free: toNewTab
      ? {
          ...applied,
          newTabs: ["SELECT 42;"],
          chatTab: "new tab",
          shown: "new tab",
          editor: [
            "show new tab",
            "focus new tab",
            "highlight new tab",
            "scroll new tab",
          ],
        }
      : binding === "the running tab"
        ? { ...applied, editor: suggestionAppliedTo("script") }
        : {
            ...applied,
            shown: "other",
            editor: [
              "show other",
              "focus other",
              ...suggestionAppliedTo("other"),
            ],
          },
    repeatsAfterScript: !toNewTab,
  }
}

const showsChatQuery = {
  locked: {},
  free: { shown: "other", editor: queryShownIn("other") },
  repeatsAfterScript: true,
}

// Every action the chat's controls report, so that a new one fails to compile
// until it is listed here.
type ChatAction =
  | Extract<keyof ChatMessagesProps, `on${string}`>
  | Extract<keyof ChatInputProps, `on${string}`>
  | "contextNotebook.onClick"
  | "initial query box onOpenInEditor"
  // Send: the composer queues the message, and the chat sends it from there.
  | "setQueue"
const ACTIONS: Record<ChatAction, Case[] | { noTabEffect: string }> = {
  onAcceptChange: [
    accept("the running tab"),
    accept("another tab"),
    accept("no tab"),
    accept("a closed tab"),
  ],
  onApplyToEditor: [
    apply("the running tab"),
    apply("another tab"),
    apply("no tab"),
  ],
  onRejectChange: [
    {
      name: "Reject",
      binding: "the running tab",
      chat: "a suggestion",
      previewOpen: true,
      act: () => click("message-action-reject"),
      locked: {
        suggestion: "rejected",
        agentNotes: ["User rejected your latest change"],
        previews: [],
      },
      free: {
        suggestion: "rejected",
        agentNotes: ["User rejected your latest change"],
        previews: [],
        editor: ["focus script"],
      },
      repeatsAfterScript: false,
    },
  ],
  onOpenInEditor: [
    {
      name: "Diff preview, clicked twice before the tab list updates",
      binding: "the running tab",
      chat: "a suggestion",
      act: async () => {
        const diffPreview = within(
          getAllByHook("inline-diff-container")[0],
        ).getByRole("button", { name: "Diff preview" })
        act(() => {
          fireEvent.click(diffPreview)
          fireEvent.click(diffPreview)
        })
        await Promise.resolve()
      },
      locked: { previews: [SUGGESTION] },
      free: {
        previews: [SUGGESTION],
        shown: "preview",
        editor: ["show preview", "focus preview"],
      },
      repeatsAfterScript: false,
    },
    {
      name: "Open in editor on a code block",
      binding: "the running tab",
      chat: "a code block",
      act: () => openInEditor("chat-message-code-block"),
      locked: { newTabs: [SUGGESTION] },
      free: {
        newTabs: [SUGGESTION],
        shown: "new tab",
        editor: ["show new tab", "focus new tab"],
      },
      repeatsAfterScript: false,
    },
    {
      name: "Open in editor on a request about the chat's query",
      binding: "another tab",
      chat: "a request about its query",
      act: () => openInEditor("user-request-sql-editor"),
      ...showsChatQuery,
    },
  ],
  "initial query box onOpenInEditor": [
    {
      name: "Open in editor on the query a chat opened on",
      binding: "another tab",
      chat: "no messages",
      act: () => openInEditor("chat-lite-editor"),
      ...showsChatQuery,
    },
  ],
  onContextClick: [
    {
      name: "the context badge of a chat about a query",
      binding: "another tab",
      chat: "a suggestion",
      act: () => click("chat-context-badge"),
      ...showsChatQuery,
    },
  ],
  "contextNotebook.onClick": [
    {
      name: "the context badge of a notebook's chat",
      binding: "a notebook",
      chat: "a suggestion",
      act: () => click("chat-context-badge"),
      locked: {},
      free: { shown: "notebook" },
      repeatsAfterScript: true,
    },
  ],
  onRunQuery: [
    {
      name: "Run this query",
      binding: "the running tab",
      chat: "a suggestion",
      act: () => click("message-action-run-sql"),
      locked: { queries: [SUGGESTION] },
      free: { queries: [SUGGESTION] },
      repeatsAfterScript: true,
    },
  ],
  setQueue: [
    {
      name: "a message sent while a suggestion is in the AI preview tab",
      binding: "the running tab",
      chat: "a suggestion",
      previewOpen: true,
      replies: [fixtures.createFinalResponse("openai", "Noted.")],
      act: () => sendMessage("Thanks"),
      until: () =>
        expect(getAllByHook("chat-message-assistant").at(-1)).toHaveTextContent(
          "Noted.",
        ),
      locked: { previews: [] },
      free: { previews: [], editor: ["focus script"] },
      repeatsAfterScript: false,
    },
  ],
  onRetry: { noTabEffect: "sends the failed request to the AI again" },
  onCommandNote: { noTabEffect: "shows what a console command did" },
  onCancelQuery: { noTabEffect: "cancels the chat's own query" },
  onScrollToMessageComplete: { noTabEffect: "scrolls the chat" },
}
const CASES = Object.values(ACTIONS).flatMap((cases) =>
  Array.isArray(cases) ? cases : [],
)

const start = async (
  { binding, chat, previewOpen = false, replies = [] }: Case,
  onShow?: (tab: string) => void,
): Promise<Run> => {
  const tabs = await seedTabs(previewOpen)
  const bound = bindingOf(binding, tabs)
  const { id: chatId } = await seedChat("Chat", {
    ...bound,
    messages: messagesFor(chat, bound.currentSQL),
  })
  const queries: string[] = []
  chatServer("openai", [...replies]).other = (request) => {
    const url = new URL(request.url)
    expect(url.pathname).toBe("/exec")
    queries.push(url.searchParams.get("query") ?? "")
    return Response.json(
      { error: "table does not exist", query: SUGGESTION, position: 7 },
      { status: 400 },
    )
  }
  const toasts = vi.spyOn(toast, "info")
  // A SQL text taller than its chat box: the box offers "Open in editor".
  // (Stubbed here: the harness's beforeEach stubs ResizeObserver too.)
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly onResize: ResizeObserverCallback) {}
      observe(target: Element) {
        this.onResize([{ target } as unknown as ResizeObserverEntry], this)
      }
      unobserve() {}
      disconnect() {}
    },
  )
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(1000)
  renderChat(
    "openai",
    <>
      <CaptureEditor />
      <CaptureChat />
    </>,
    undefined,
    { withEditor: true },
  )
  await waitFor(() => expect(editor?.activeBuffer.id).toBe(tabs.script))
  const { changes } = installFakeSqlEditor(
    editor,
    { shownText: TEXT.script, tabOf },
    onShow,
  )
  await openChat()
  return { tabs, chatId, changes, toasts, queries }
}

const expectSummary = async (run: Run, c: Case, expected: Summary) => {
  await settle()
  await waitFor(async () => {
    c.until?.()
    expect(await summarize(run)).toEqual(expected)
  })
}

describe("AI chat actions while a script runs in the active SQL tab", () => {
  it.each(CASES)(
    "$name leaves the running script's tab on screen and untouched",
    async (c) => {
      // Given a script running in the active SQL tab, which locks the tabs
      const run = await start(c)
      act(() => editor.setTabsDisabled(true))

      // When the user does the chat action
      await c.act()

      // Then no tab is switched and the editor showing the script is not
      // changed; an Accept that would need to waits for the script to end
      await expectSummary(run, c, { ...unchanged(c), ...c.locked })

      if (!c.repeatsAfterScript) return
      // When the script ends and the user does the action again
      act(() => editor.setTabsDisabled(false))
      run.changes.length = 0
      run.toasts.mockClear()
      run.queries.length = 0
      await c.act()

      // Then it does what it does with the tabs free
      await expectSummary(run, c, { ...unchanged(c), ...c.free })
    },
  )

  it.each(CASES.filter((c) => !c.repeatsAfterScript))(
    "$name with the tabs free works as before",
    async (c) => {
      // Given no script running
      const run = await start(c)

      // When the user does the chat action
      await c.act()

      // Then it switches and changes the editor as before
      await expectSummary(run, c, { ...unchanged(c), ...c.free })
    },
  )

  it("Accept leaves a tab alone when a script starts there as Accept brings it on screen", async () => {
    // Given a suggestion of a chat about another tab, which Accept brings on
    // screen, and a script the user starts in that tab as it appears
    const c = accept("another tab")
    const run = await start({ ...c, previewOpen: false }, (tab) => {
      if (tab === "other") editor.setTabsDisabled(true)
    })

    // When the user accepts the suggestion
    await c.act()

    // Then the tab stays on screen, but its script's editor is not changed
    // and the suggestion waits for the script to end
    await expectSummary(run, c, {
      ...unchanged({ ...c, previewOpen: false }),
      shown: "other",
      editor: ["show other", "focus other"],
      toasts: [SCRIPT_RUNNING],
    })
  })

  it("Accept tells the user to wait when a script starts there as Accept brings it on screen, before the lock renders", async () => {
    // Given a suggestion of a chat about another tab, which Accept brings on
    // screen, and a script the user starts in that tab as it appears
    const c = accept("another tab")
    const run = await start({ ...c, previewOpen: false }, (tab) => {
      if (tab === "other") editor.setTabsDisabled(true)
    })

    // When the user accepts the suggestion, and React renders nothing until
    // Accept has finished (act holds the renders)
    await act(async () => {
      fireEvent.click(getByHook("message-action-accept"))
      for (let seen = -1; seen !== editorCalls.length; ) {
        seen = editorCalls.length
        await Promise.allSettled(editorCalls)
      }
    })

    // Then, as when the lock renders first, the script's editor is not
    // changed and the suggestion waits for the script to end
    await expectSummary(run, c, {
      ...unchanged({ ...c, previewOpen: false }),
      shown: "other",
      editor: ["show other", "focus other"],
      toasts: [SCRIPT_RUNNING],
    })
  })
})

describe("Accept and Send together, with the suggestion in the AI preview tab", () => {
  it("applies the suggestion and closes the preview once", async () => {
    // Given a suggestion for the active tab, in the AI preview tab, and a
    // message typed in the chat
    const c: Case = {
      ...accept("the running tab"),
      replies: [fixtures.createFinalResponse("openai", "Noted.")],
      until: () =>
        expect(getAllByHook("chat-message-assistant").at(-1)).toHaveTextContent(
          "Noted.",
        ),
    }
    const run = await start(c)
    await userEvent.type(getByHook("chat-input-textarea"), "Thanks")

    // When the user accepts it and sends the message at once, before either
    // has closed the preview
    act(() => {
      fireEvent.click(getByHook("message-action-accept"))
      fireEvent.click(getByHook("chat-send-button"))
    })

    // Then the suggestion is applied and the agent told, as for Accept alone,
    // the preview is closed once, and neither close fails
    await expectSummary(run, c, { ...unchanged(c), ...c.free })
    const closes = await Promise.allSettled(editorCalls)
    expect(closes.filter(({ status }) => status === "rejected")).toEqual([])
  })
})
