// @vitest-environment jsdom
import React, { useState } from "react"
import { Provider } from "react-redux"
import { createStore, type Store } from "redux"
import { fireEvent, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { getHook, queryHook, renderComponent } from "../../test/component"
import rootReducer from "../../store/reducers"
import { actions } from "../../store"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"
import { LocalStorageProvider } from "../../providers/LocalStorageProvider"
import {
  AIOperationStatus,
  type OperationHistory,
} from "../../providers/AIStatusProvider"
import type { AgentQuestionMessage } from "../../utils/localAgent/protocol"
import { FullscreenProvider } from "../../scenes/Layout/fullscreen"
import { AIStatusIndicator } from "."

// The active notebook's stored Fullscreen flag, which the fixture owns.
const workspace = vi.hoisted(() => ({
  fullscreen: true,
  setFullscreen: (_next: boolean) => undefined as void,
}))
// A running agent turn, the chat it runs in, and what the agent waits on.
const turn = vi.hoisted(() => ({
  questions: [] as AgentQuestionMessage[],
  history: [] as OperationHistory,
  openChatWindow: (_conversationId: string) => undefined as void,
}))
vi.mock("../../providers/EditorProvider", () => ({
  useEditor: () => ({
    activeBuffer: { id: 1 },
    buffers: [
      {
        id: 1,
        notebookViewState: { cells: [], fullscreen: workspace.fullscreen },
      },
    ],
  }),
}))
// Ending Fullscreen stores the flag on the notebook, as the controller does.
vi.mock("../../utils/notebooks/notebookController", () => ({
  setNotebookFullscreen: vi.fn((_bufferId: number, enabled: boolean) => {
    workspace.setFullscreen(enabled)
    return Promise.resolve()
  }),
}))
vi.mock("../../modules/ConsoleEventTracker", () => ({ trackEvent: vi.fn() }))
vi.mock("../../providers/AIStatusProvider", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../providers/AIStatusProvider")>()
  return {
    ...original,
    useAIStatus: () => ({
      status: turn.history.at(-1)?.type,
      currentOperation: turn.history,
      abortOperation: () => undefined,
      clearOperation: () => undefined,
    }),
  }
})
vi.mock("../../providers/AIConversationProvider", () => ({
  useAIConversation: () => ({
    chatWindowState: { activeConversationId: "chat-1" },
    openChatWindow: (conversationId: string) =>
      turn.openChatWindow(conversationId),
  }),
}))
vi.mock("../../utils/localAgent/LocalAgentContext", () => ({
  useLocalAgent: () => ({ questions: turn.questions }),
}))

const question: AgentQuestionMessage = {
  v: "1",
  type: "agent_question",
  requestId: "request-1",
  conversationId: "chat-1",
  message: "Which table?",
  fields: [],
}

const Fixture = () => {
  const [fullscreen, setFullscreen] = useState(true)
  workspace.fullscreen = fullscreen
  workspace.setFullscreen = setFullscreen
  return (
    <FullscreenProvider>
      <AIStatusIndicator />
    </FullscreenProvider>
  )
}

const mount = (store: Store) =>
  renderComponent(
    <Provider store={store}>
      <LocalStorageProvider>
        <Fixture />
      </LocalStorageProvider>
    </Provider>,
  )

const fullscreenExits = () =>
  vi
    .mocked(trackEvent)
    .mock.calls.filter(
      ([event]) => event === ConsoleEvent.NOTEBOOK_FULLSCREEN_CHANGE,
    )

beforeEach(() => {
  vi.clearAllMocks()
  turn.questions = []
  turn.history = [{ type: AIOperationStatus.Processing, timestamp: 1 }]
})

it("marks invalid SQL as failed in both the floating summary and expanded activity", () => {
  // Given the provider is preparing its response after an invalid query
  turn.history = [
    {
      type: AIOperationStatus.ValidatingQuery,
      timestamp: 1,
      endedAt: 2,
      args: { failed: "Unknown column" },
    },
    {
      type: AIOperationStatus.GeneratingResponse,
      timestamp: 2,
      args: { transient: true },
    },
  ]
  vi.useFakeTimers()
  renderComponent(
    <Provider store={createStore(rootReducer)}>
      <AIStatusIndicator />
    </Provider>,
  )

  // When
  expect(screen.getByRole("img", { name: "Failed" })).toBeVisible()
  fireEvent.click(screen.getByRole("button", { name: "Show activity" }))

  // Then
  expect(screen.getAllByRole("img", { name: "Failed" })).toHaveLength(2)
})

describe("the AI status indicator in notebook Fullscreen", () => {
  it.each([
    ["closed", false],
    ["open since before Fullscreen", true],
  ])(
    "shows only while an agent question waits, and View chat ends Fullscreen, with the chat %s",
    async (_, chatSelected) => {
      // Given an agent turn running behind a notebook in Fullscreen
      const store = createStore(rootReducer)
      if (chatSelected)
        store.dispatch(actions.console.pushSidebarHistory({ type: "aiChat" }))
      const opened: string[] = []
      turn.openChatWindow = (conversationId) => {
        opened.push(conversationId)
        store.dispatch(actions.console.pushSidebarHistory({ type: "aiChat" }))
      }
      const view = mount(store)
      expect(queryHook("ai-status-indicator")).toBeNull()

      // When the agent asks the user a question
      turn.questions = [question]
      view.rerender(
        <Provider store={store}>
          <LocalStorageProvider>
            <Fixture />
          </LocalStorageProvider>
        </Provider>,
      )

      // Then the indicator says so
      expect(getHook("ai-status-text")).toHaveTextContent(
        "Waiting for your answer",
      )

      // When the user asks for the chat
      await userEvent.click(screen.getByRole("button", { name: /View chat/ }))

      // Then the chat opens and Fullscreen ends, once
      expect(opened).toEqual(["chat-1"])
      expect(fullscreenExits()).toEqual([
        [
          ConsoleEvent.NOTEBOOK_FULLSCREEN_CHANGE,
          { notebookId: 1, fullscreen: false, trigger: "panel" },
        ],
      ])
    },
  )
})
