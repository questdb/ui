import { installNativeAbortSignals } from "../../../../src/test/nativeAbortSignals"
import "@testing-library/jest-dom/vitest"
import "fake-indexeddb/auto"
import React from "react"
import { createRequire } from "node:module"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, expect, vi } from "vitest"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { ThemeProvider } from "styled-components"
import { darkTheme } from "../../../../src/theme"
import { TooltipProvider } from "../../../../src/components/Tooltip"
import { ToastContainer, toast } from "../../../../src/components/Toast"
import rootReducer from "../../../../src/store/reducers"
import { db } from "../../../../src/store/db"
import { aiConversationStore } from "../../../../src/store/aiConversations"
import { LocalStorageProvider } from "../../../../src/providers/LocalStorageProvider"
import { AIStatusProvider } from "../../../../src/providers/AIStatusProvider"
import { AIConversationProvider } from "../../../../src/providers/AIConversationProvider"
import { AIChatButton } from "../../../../src/scenes/Layout/AIChatButton"
import AIChatWindow from "../../../../src/scenes/Editor/AIChatWindow"
import type { AiAssistantSettings } from "../../../../src/providers/LocalStorageProvider/types"
import type { AIConversation } from "../../../../src/providers/AIConversationProvider/types"
import {
  EditorProvider,
  type EditorContext,
} from "../../../../src/providers/EditorProvider"

const editorAdapter = vi.hoisted(() => ({
  overrides: {} as Partial<EditorContext>,
  // Wraps members of the context every consumer gets, e.g. to observe the
  // calls the chat makes.
  wrap: undefined as
    | ((context: EditorContext) => Partial<EditorContext>)
    | undefined,
}))
export { editorAdapter }
vi.mock("../../../../src/providers/EditorProvider", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../../../src/providers/EditorProvider")
    >()
  return {
    ...actual,
    useEditor: () => {
      const context = { ...actual.useEditor(), ...editorAdapter.overrides }
      return { ...context, ...editorAdapter.wrap?.(context) }
    },
  }
})
// Monaco layout remains covered by the retained browser preview and acceptance journeys.
vi.mock("@monaco-editor/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@monaco-editor/react")>()
  return {
    ...actual,
    DiffEditor: ({
      original,
      modified,
    }: {
      original: string
      modified: string
    }) => (
      <div>
        <pre>{original}</pre>
        <pre>{modified}</pre>
      </div>
    ),
  }
})

vi.mock("../../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

// Vitest 1 otherwise retains Node's native storage instead of jsdom's storage.
const storage = vi.hoisted(() => {
  const { jsdom } = globalThis as typeof globalThis & {
    jsdom: { window: Window }
  }
  vi.stubGlobal("localStorage", jsdom.window.localStorage)
  vi.stubGlobal("sessionStorage", jsdom.window.sessionStorage)
  return {
    local: jsdom.window.localStorage,
    session: jsdom.window.sessionStorage,
  }
})

export const queryByHook = (hook: string): HTMLElement | null =>
  document.querySelector(`[data-hook="${hook}"]`)
export const getByHook = (hook: string): HTMLElement => {
  const element = queryByHook(hook)
  if (!element) throw new Error(`Missing data-hook: ${hook}`)
  return element
}
export const getAllByHook = (hook: string): HTMLElement[] =>
  Array.from(document.querySelectorAll(`[data-hook="${hook}"]`))

export const seedChat = async (
  name: string,
  overrides: Partial<AIConversation> = {},
) => {
  const conversation: AIConversation = {
    id: crypto.randomUUID(),
    conversationName: name,
    updatedAt: Date.now(),
    messages: [
      {
        id: crypto.randomUUID(),
        role: "user",
        content: `Question about ${name}`,
        timestamp: Date.now(),
      },
    ],
    ...overrides,
  }
  await aiConversationStore.saveConversation(conversation)
  return conversation
}

export const renderChat = (
  provider: ProviderName = "openai",
  children?: React.ReactNode,
  settings?: AiAssistantSettings,
  // Mounts the real EditorProvider around the chat, as the app does, for flows
  // that open or change tabs. It renders once IndexedDB holds an active tab.
  { withEditor = false }: { withEditor?: boolean } = {},
) => {
  const configured =
    provider === "anthropic"
      ? fixtures.getAnthropicConfiguredSettings()
      : fixtures.getOpenAIConfiguredSettings()
  localStorage.setItem(
    "ai.assistant.settings",
    settings ? JSON.stringify(settings) : configured["ai.assistant.settings"],
  )
  const store = createStore(rootReducer)
  const chat = (
    <AIConversationProvider>
      <AIStatusProvider>
        <AIChatButton />
        <AIChatWindow />
        <ToastContainer />
        {children}
      </AIStatusProvider>
    </AIConversationProvider>
  )
  const result = render(
    <ThemeProvider theme={darkTheme}>
      <TooltipProvider>
        <Provider store={store}>
          <LocalStorageProvider>
            {withEditor ? <EditorProvider>{chat}</EditorProvider> : chat}
          </LocalStorageProvider>
        </Provider>
      </TooltipProvider>
    </ThemeProvider>,
  )
  return { ...result, store }
}

type Range = {
  startLineNumber: number
  startColumn: number
  endLineNumber: number
  endColumn: number
}

// The one Monaco editor every SQL tab shares, for chat flows that mount the
// real EditorProvider. Each model holds the text of the tab `tabOf` names from
// the text it was created with. It records every change to what is on screen:
// the tab shown, its text, cursor, scroll, AI highlight and keyboard focus.
// `onShow` runs as a tab comes on screen.
export const installFakeSqlEditor = (
  context: EditorContext,
  { shownText, tabOf }: { shownText: string; tabOf: (text: string) => string },
  onShow?: (tab: string) => void,
) => {
  const changes: string[] = []
  const model = (tab: string, initialText: string) => {
    let text = initialText
    const lines = () => text.split("\n")
    const getOffsetAt = ({
      lineNumber,
      column,
    }: {
      lineNumber: number
      column: number
    }) =>
      lines()
        .slice(0, lineNumber - 1)
        .reduce((offset, line) => offset + line.length + 1, 0) +
      column -
      1
    return {
      tab,
      getValue: () => text,
      getFullModelRange: () => ({}),
      getPositionAt: (offset: number) => {
        const before = text.slice(0, offset).split("\n")
        return {
          lineNumber: before.length,
          column: before[before.length - 1].length + 1,
        }
      },
      getOffsetAt,
      getLineCount: () => lines().length,
      getLineMaxColumn: (lineNumber: number) =>
        lines()[lineNumber - 1].length + 1,
      deltaDecorations: (_old: string[], next: unknown[]) => {
        if (next.length > 0) changes.push(`highlight ${tab}`)
        return ["ai-highlight"]
      },
      replace: (range: Range, value: string) => {
        const start = getOffsetAt({
          lineNumber: range.startLineNumber,
          column: range.startColumn,
        })
        const end = getOffsetAt({
          lineNumber: range.endLineNumber,
          column: range.endColumn,
        })
        text = text.slice(0, start) + value + text.slice(end)
      },
      isDisposed: () => false,
      dispose: () => undefined,
    }
  }
  let shown = model(tabOf(shownText), shownText)
  context.editorRef.current = {
    getModel: () => shown,
    setModel: (next: typeof shown) => {
      shown = next
      changes.push(`show ${next.tab}`)
      onShow?.(next.tab)
    },
    executeEdits: (
      _source: string,
      edits: Array<{ range: Range; text: string }>,
    ) => {
      for (const edit of edits) shown.replace(edit.range, edit.text)
      changes.push(`edit ${shown.tab}`)
      return true
    },
    setPosition: () => changes.push(`cursor ${shown.tab}`),
    revealPositionNearTop: () => changes.push(`scroll ${shown.tab}`),
    focus: () => changes.push(`focus ${shown.tab}`),
    saveViewState: () => null,
    restoreViewState: () => undefined,
    setSelection: () => undefined,
  } as unknown as NonNullable<EditorContext["editorRef"]["current"]>
  context.monacoRef.current = {
    editor: {
      createModel: (text: string) => model(tabOf(text), text),
      setModelMarkers: () => undefined,
    },
  } as unknown as NonNullable<EditorContext["monacoRef"]["current"]>
  return { changes, shownText: () => shown.getValue() }
}

export const openChat = async () => {
  await userEvent.click(
    screen.getByRole("button", { name: "Open AI Assistant" }),
  )
  await waitFor(() => expect(getByHook("ai-chat-window")).toBeVisible())
}

let clock = Date.now()
beforeEach(async () => {
  installNativeAbortSignals()
  editorAdapter.overrides = {}
  editorAdapter.wrap = undefined
  clock = Math.max(clock, Date.now()) + 3000
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(clock)
  const now = Date.now
  let tick = 0
  vi.spyOn(Date, "now").mockImplementation(() => now() + tick++)
  vi.stubGlobal("localStorage", storage.local)
  vi.stubGlobal("sessionStorage", storage.session)
  localStorage.clear()
  sessionStorage.clear()
  await db.ai_conversations.clear()
  await db.ai_conversation_messages.clear()
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  vi.stubGlobal(
    "fetch",
    vi.fn((input: unknown) => {
      throw new Error(`Unexpected HTTP request: ${String(input)}`)
    }),
  )
})
afterEach(() => {
  cleanup()
  toast.dismiss()
  clock = Math.max(clock, Date.now())
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

export type ProviderName = "openai" | "anthropic" | "openai-chat-completions"
type MockResponse = {
  body: unknown
  statusCode?: number
  headers?: Record<string, string>
}
type ResponseBuilders = {
  createResponse: (
    provider: ProviderName,
    data: unknown,
    options?: { streaming?: boolean },
  ) => MockResponse
  createFinalResponse: (provider: ProviderName, text: string) => MockResponse
  createToolCallResponse: (
    provider: ProviderName,
    name: string,
    args: Record<string, unknown>,
  ) => MockResponse
  createChatTitleResponse: (
    provider: ProviderName,
    title?: string,
  ) => MockResponse
  isTitleRequest: (
    provider: ProviderName,
    body: Record<string, unknown>,
  ) => boolean
  getOpenAIConfiguredSettings: () => Record<string, string>
  getAnthropicConfiguredSettings: () => Record<string, string>
}
export const fixtures = createRequire(import.meta.url)(
  "../../../e2e/utils/aiAssistant.js",
) as ResponseBuilders
export const httpResponse = ({
  body,
  statusCode = 200,
  headers,
}: MockResponse) =>
  new Response(
    typeof body === "string" || body instanceof ReadableStream
      ? body
      : JSON.stringify(body),
    {
      status: statusCode,
      headers: headers ?? {
        "Content-Type":
          typeof body === "string" ? "text/event-stream" : "application/json",
      },
    },
  )
export const gate = () => {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return {
    promise,
    release: async () => {
      await act(async () => {
        release()
        await promise
      })
    },
  }
}
export const chatServer = (
  provider: ProviderName,
  replies: Array<MockResponse | (() => Promise<MockResponse>)>,
) => {
  const server = {
    requests: [] as Array<{ request: Request; body: Record<string, unknown> }>,
    otherRequests: [] as Request[],
    other: (request: Request): Response | Promise<Response> => {
      throw new Error(`Unexpected HTTP request: ${request.url}`)
    },
  }
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request
          ? input
          : new Request(new URL(String(input), location.href), init)
      if (
        request.method !== "POST" ||
        !/\/(responses|messages|chat\/completions)$/.test(
          new URL(request.url).pathname,
        )
      ) {
        server.otherRequests.push(request)
        return server.other(request)
      }
      const body = (await request.json()) as Record<string, unknown>
      if (fixtures.isTitleRequest(provider, body))
        return httpResponse(fixtures.createChatTitleResponse(provider))
      server.requests.push({ request, body })
      const reply = replies.shift()
      if (!reply)
        throw new Error(`Unexpected AI request: ${JSON.stringify(body)}`)
      return httpResponse(typeof reply === "function" ? await reply() : reply)
    }),
  )
  return server
}
export const sendMessage = async (text: string) => {
  await userEvent.type(getByHook("chat-input-textarea"), text)
  await userEvent.click(getByHook("chat-send-button"))
}
