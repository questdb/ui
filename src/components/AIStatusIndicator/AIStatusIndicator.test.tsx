// @vitest-environment jsdom
import React, { useState } from "react"
import { Provider } from "react-redux"
import { createStore, type Store } from "redux"
import { cleanup, fireEvent, screen } from "@testing-library/react"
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
import { OVERLAY_Z_INDEX } from "../Overlay"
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
  operationId: 1,
  ended: null as "completed" | "failed" | "stoppedEarly" | null,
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
      status: turn.ended ? null : (turn.history.at(-1)?.type ?? null),
      operationId: turn.operationId,
      operationFailed: turn.ended === "failed",
      operationStoppedEarly: turn.ended === "stoppedEarly",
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
  turn.ended = null
  turn.operationId = 1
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

it("keeps the status and View chat of a pending question on one line each", () => {
  turn.questions = [question]
  mount(createStore(rootReducer))

  expect(getHook("ai-status-text")).toHaveTextContent("Input requested")
  expect(getHook("ai-status-text")).toHaveStyle({ whiteSpace: "nowrap" })
  expect(getHook("ai-status-view-chat")).toHaveStyle({ whiteSpace: "nowrap" })
})

it("lies below an open dialog", () => {
  turn.questions = [question]
  mount(createStore(rootReducer))

  const { zIndex } = getComputedStyle(getHook("ai-status-indicator"))
  expect(Number(zIndex)).toBeGreaterThan(0)
  expect(Number(zIndex)).toBeLessThan(OVERLAY_Z_INDEX)
})

describe("the state of a plan and of the turn", () => {
  const plan = (...statuses: string[]) => ({
    type: AIOperationStatus.Planning,
    timestamp: 1,
    // A plan is announced and ended at once, then updated in place.
    endedAt: 1,
    args: {
      callId: "plan",
      plan: statuses.map((status) => ({ content: status, status })),
    },
  })
  const show = () => {
    vi.useFakeTimers()
    renderComponent(
      <Provider store={createStore(rootReducer)}>
        <AIStatusIndicator />
      </Provider>,
    )
    fireEvent.click(screen.getByRole("button", { name: "Show activity" }))
    // The floating summary and the expanded list each show the step.
    return (name: string) => screen.queryAllByRole("img", { name }).length
  }

  it("does not show a plan as completed before all its items are", () => {
    // Given an agent that has only written its plan
    turn.history = [plan("in_progress", "pending")]
    expect(show()("Completed")).toBe(0)
  })

  it("shows a finished plan as completed, and one the answer left open as not finished", () => {
    turn.ended = "completed"
    turn.history = [plan("completed", "completed")]
    expect(show()("Completed")).toBe(2)
    cleanup()
    turn.history = [plan("completed", "pending")]
    const icons = show()
    expect(icons("Completed")).toBe(0)
    expect(icons("Not finished")).toBe(2)
  })

  it("says Failed, not Completed, when the turn ended with an error", () => {
    turn.ended = "failed"
    const icons = show()
    expect(getHook("ai-status-text")).toHaveTextContent("Failed")
    expect(icons("Completed")).toBe(0)
    expect(icons("Failed")).toBe(2)
  })

  it("says Stopped early, not Completed, when the agent ended the reply early", () => {
    // Given a reply that the agent cut off in its text
    turn.ended = "stoppedEarly"
    turn.history = [
      { type: AIOperationStatus.GeneratingResponse, timestamp: 1 },
    ]

    // When
    const icons = show()

    // Then the text and its last step agree
    expect(getHook("ai-status-text")).toHaveTextContent("Stopped early")
    expect(icons("Completed")).toBe(0)
    expect(icons("Not finished")).toBe(2)
  })

  it.each([
    { label: "before any step", steps: [], completed: 0 },
    {
      label: "in a thought",
      steps: [AIOperationStatus.Thinking],
      completed: 1,
    },
    {
      label: "in the text after a thought",
      steps: [AIOperationStatus.Thinking, AIOperationStatus.GeneratingResponse],
      completed: 2,
    },
  ])(
    "does not show the step that Stop cut off as completed: $label",
    ({ steps, completed }) => {
      // Given
      turn.history = [
        AIOperationStatus.Processing,
        ...steps,
        AIOperationStatus.Aborted,
      ].map((type, index) => ({ type, timestamp: index + 1 }))

      // When
      const icons = show()

      // Then only the steps before it are completed
      expect(getHook("ai-status-text")).toHaveTextContent("Cancelled")
      expect(icons("Completed")).toBe(completed * 2)
      expect(icons("Not finished")).toBe(2)
      expect(icons("Cancelled")).toBe(2)
    },
  )
})

it("stays dismissed for the rest of a turn and re-shows when steered into the next turn", async () => {
  // Given a running turn whose floating indicator the user dismisses
  const store = createStore(rootReducer)
  const renderIndicator = () => (
    <Provider store={store}>
      <AIStatusIndicator />
    </Provider>
  )
  const view = renderComponent(renderIndicator())
  expect(screen.getByRole("status")).toHaveTextContent("Working...")

  await userEvent.click(
    screen.getByRole("button", { name: "Dismiss AI status" }),
  )
  expect(screen.queryByRole("status")).toBeNull()

  // When Turn 1 moves through its own steps and is steered (Aborted)
  for (const nextStatus of [
    AIOperationStatus.RunningQuery,
    AIOperationStatus.GeneratingResponse,
    AIOperationStatus.Aborted,
  ]) {
    turn.history = [...turn.history, { type: nextStatus, timestamp: 2 }]
    view.rerender(renderIndicator())
    expect(screen.queryByRole("status")).toBeNull()
  }

  // When Turn 2 starts immediately from Aborted -> Processing
  turn.operationId = 2
  turn.history = [{ type: AIOperationStatus.Processing, timestamp: 3 }]
  view.rerender(renderIndicator())

  // Then the indicator re-shows for Turn 2 and remains visible on completion
  expect(screen.getByRole("status")).toHaveTextContent("Working...")
  turn.ended = "completed"
  view.rerender(renderIndicator())
  expect(screen.getByRole("status")).toHaveTextContent("Completed")

  // When a later turn is dismissed and finishes normally, it stays hidden
  turn.ended = null
  turn.operationId = 3
  turn.history = [{ type: AIOperationStatus.Processing, timestamp: 4 }]
  view.rerender(renderIndicator())
  await userEvent.click(
    screen.getByRole("button", { name: "Dismiss AI status" }),
  )
  expect(screen.queryByRole("status")).toBeNull()
  turn.ended = "completed"
  view.rerender(renderIndicator())
  expect(screen.queryByRole("status")).toBeNull()

  // When a running turn is dismissed and steered in a single batched render
  turn.ended = null
  turn.operationId = 4
  turn.history = [{ type: AIOperationStatus.Processing, timestamp: 5 }]
  view.rerender(renderIndicator())
  await userEvent.click(
    screen.getByRole("button", { name: "Dismiss AI status" }),
  )
  expect(screen.queryByRole("status")).toBeNull()
  turn.operationId = 5
  turn.history = [{ type: AIOperationStatus.Processing, timestamp: 6 }]
  view.rerender(renderIndicator())
  expect(screen.getByRole("status")).toHaveTextContent("Working...")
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
      expect(getHook("ai-status-text")).toHaveTextContent("Input requested")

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
