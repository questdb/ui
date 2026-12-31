import { installNativeAbortSignals } from "../../../../src/test/nativeAbortSignals"
import "@testing-library/jest-dom/vitest"
import "fake-indexeddb/auto"
import React from "react"
import { createRequire } from "node:module"
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, expect, vi } from "vitest"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { ThemeProvider } from "styled-components"
import type { AgentInboundMessage } from "../../../../src/utils/localAgent/protocol"
import { darkTheme } from "../../../../src/theme"
import { TooltipProvider } from "../../../../src/components/Tooltip"
import { ToastContainer, toast } from "../../../../src/components/Toast"
import rootReducer from "../../../../src/store/reducers"
import { db } from "../../../../src/store/db"
import * as eventTracker from "../../../../src/modules/ConsoleEventTracker"
import { aiConversationStore } from "../../../../src/store/aiConversations"
import { LocalStorageProvider } from "../../../../src/providers/LocalStorageProvider"
import { AIStatusProvider } from "../../../../src/providers/AIStatusProvider"
import { AIConversationProvider } from "../../../../src/providers/AIConversationProvider"
import { AIChatButton } from "../../../../src/scenes/Layout/AIChatButton"
// Preload the drawer with the harness's mocked dependencies before React.lazy.
import "../../../../src/scenes/Editor/AIChatWindow"
import { AIChatWindowLazy } from "../../../../src/scenes/Editor/AIChatWindow/AIChatWindowLazy"
// After the drawer: loaded first, the bridge's import cycle leaves
// QuestContext undefined in ExplainQueryButton.
import { MCPBridgeProvider } from "../../../../src/providers/MCPBridgeProvider"
import { createQueryKey } from "../../../../src/scenes/Editor/Monaco/utils"
import * as QuestDB from "../../../../src/utils/questdb"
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

// Events are written to IndexedDB, as with telemetry on, but never sent.
vi.mock("../../../../src/modules/ConsoleEventTracker/sendPipeline", () => ({
  startPipeline: () => undefined,
  stopPipeline: () => undefined,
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

// The editor's record of a failed run, as Fix query reads it: the error from
// executionRefs and the word at the error position from the Monaco model.
export const failQuery = (
  bufferId: number,
  sql: string,
  error: { message: string; position: number },
) => {
  const queryKey = createQueryKey(sql, 0)
  const model = {
    getPositionAt: (offset: number) => ({ lineNumber: 1, column: offset + 1 }),
    getWordAtPosition: ({ column }: { column: number }) => {
      const word = /^\w+/.exec(sql.slice(column - 1))?.[0]
      return word
        ? { word, startColumn: column, endColumn: column + word.length }
        : null
    },
  }
  editorAdapter.overrides = {
    ...editorAdapter.overrides,
    editorRef: {
      current: { getModel: () => model },
    } as unknown as EditorContext["editorRef"],
    executionRefs: {
      current: {
        [bufferId]: {
          [queryKey]: {
            error: {
              type: QuestDB.Type.ERROR,
              error: error.message,
              position: error.position,
              query: sql,
            },
            queryText: sql,
            startOffset: 0,
            endOffset: sql.length,
          },
        },
      },
    },
  }
  return queryKey
}

export const renderChat = (
  provider: ProviderName = "openai",
  children?: React.ReactNode,
  settings?: AiAssistantSettings,
  // With the MCP bridge mounted, children can pair a local agent through
  // useMCPBridge().connect.
  // withEditor mounts the real EditorProvider around the chat, as the app
  // does, for flows that open or change tabs. It renders once IndexedDB holds
  // an active tab.
  {
    bridge = false,
    withEditor = false,
  }: { bridge?: boolean; withEditor?: boolean } = {},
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
    <AIStatusProvider>
      <AIChatButton />
      <div id="side-panel-right" />
      <AIChatWindowLazy />
      <ToastContainer />
      {children}
    </AIStatusProvider>
  )
  const conversation = (
    <AIConversationProvider>
      {bridge ? <MCPBridgeProvider>{chat}</MCPBridgeProvider> : chat}
    </AIConversationProvider>
  )
  const result = render(
    <ThemeProvider theme={darkTheme}>
      <TooltipProvider>
        <Provider store={store}>
          <LocalStorageProvider>
            {withEditor ? (
              <EditorProvider>{conversation}</EditorProvider>
            ) : (
              conversation
            )}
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
  await db.ai_message_images.clear()
  await db.events.clear()
  await eventTracker.start({
    id: "test",
    version: "",
    os: "",
    package: "",
    enabled: true,
    instance_name: "",
    instance_type: "",
    instance_desc: "",
  })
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
  eventTracker.stop()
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
  getCustomProviderConfiguredSettings: (config: {
    contextWindow: number
  }) => Record<string, string>
}
export const fixtures = createRequire(import.meta.url)(
  "../../../e2e/utils/aiAssistant.js",
) as ResponseBuilders
// The harness's default settings leave Read off. These are the same settings
// with Read granted to the provider, for flows that send query results, error
// details or earlier turns stored without a Read mark.
export const settingsWithRead = (
  provider: "openai" | "anthropic" = "openai",
): AiAssistantSettings => {
  const configured =
    provider === "anthropic"
      ? fixtures.getAnthropicConfiguredSettings()
      : fixtures.getOpenAIConfiguredSettings()
  const settings = JSON.parse(
    configured["ai.assistant.settings"],
  ) as AiAssistantSettings
  const granted = settings.providers[provider]
  if (!granted) throw new Error(`${provider} test settings are missing`)
  granted.read = true
  return settings
}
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
    titleRequests: [] as Array<Record<string, unknown>>,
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
      if (fixtures.isTitleRequest(provider, body)) {
        server.titleRequests.push(body)
        return httpResponse(fixtures.createChatTitleResponse(provider))
      }
      server.requests.push({ request, body })
      const reply = replies.shift()
      if (!reply)
        throw new Error(`Unexpected AI request: ${JSON.stringify(body)}`)
      return httpResponse(typeof reply === "function" ? await reply() : reply)
    }),
  )
  return server
}
// First send waits for IndexedDB to commit the question before dispatch.
export const waitForAgentPrompt = (sent: AgentInboundMessage[]) =>
  waitFor(() => {
    const prompt = sent.find((message) => message.type === "agent_prompt")
    if (!prompt) throw new Error("Expected a local agent prompt")
    return prompt
  })

export const sendMessage = async (text: string) => {
  await userEvent.type(getByHook("chat-input-textarea"), text)
  await userEvent.click(getByHook("chat-send-button"))
}

// Confirms and dismisses the post-handshake agent re-consent modal after a
// manual connect() receives hello_ack.agent.
export const confirmAgentReconsent = async () => {
  const dialog = await screen.findByRole("alertdialog")
  await userEvent.click(within(dialog).getByRole("button", { name: "Connect" }))
  await userEvent.click(
    await within(dialog).findByRole("button", { name: "Dismiss" }),
  )
  await waitFor(() =>
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument(),
  )
}
