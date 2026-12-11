// @vitest-environment jsdom
import React from "react"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { act, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../test/component"
import {
  NotebookProvider,
  useNotebookActions,
  useNotebookState,
  type NotebookActions,
  type NotebookState,
} from "./NotebookProvider"
import { QuestContext } from "../../../providers/QuestProvider"
import { questClient } from "../../../utils/questdb/queryClient"
import { QueryExecutionManager } from "../../../utils/questdb/queryExecutionManager"
import { authSessionState } from "../../../modules/OAuth2/authSessionState"
import { rootReducer } from "../../../store"
import Notification from "../../Notifications/Notification"
import type { NotebookBatch } from "../../../utils/notebooks/notebookTransfer"
import type { CellRunOutcome } from "./notebookUtils"

// The editor context's functions are stable, as in the app: the batch effect
// depends on them.
const mocks = vi.hoisted(() => {
  const mocks = {
    runCell: vi.fn(),
    batch: undefined as NotebookBatch | undefined,
    editor: {
      updateBuffer: () => Promise.resolve(),
      takeNotebookBatch: () => {
        const batch = mocks.batch
        mocks.batch = undefined
        return batch
      },
      notebookBatchQueued: 1,
      setTabsDisabled: () => {},
      activeBuffer: { id: 42 },
    },
  }
  return mocks
})
vi.mock("../../../modules/ConsoleEventTracker", () => ({ trackEvent: vi.fn() }))
vi.mock("../../../providers/EditorProvider", () => ({
  useEditor: () => mocks.editor,
}))
vi.mock("../../../hooks/useQueryExecution", () => ({
  useQueryExecution: () => ({ executorForRun: () => vi.fn() }),
}))
vi.mock("./useCellExecution", () => ({
  useCellExecution: () => ({
    runCell: mocks.runCell,
    runningCellIds: new Set(),
    cancelCell: vi.fn(),
    abortCellRun: vi.fn(),
    cancelQuery: vi.fn(),
    setActiveStatement: vi.fn(),
    validateForDraw: vi.fn(),
    reRunResultAt: vi.fn(),
  }),
}))
vi.mock("./useNotebookPersistence", () => ({
  useNotebookPersistence: () => ({
    persistCells: vi.fn().mockResolvedValue(undefined),
    persistImmediately: vi.fn().mockResolvedValue(undefined),
    persistDebounced: vi.fn().mockResolvedValue(undefined),
  }),
}))
vi.mock("../../../store/notebookResults", () => ({
  pinNotebookSnapshots: () => () => {},
  pruneToRecentNotebooks: () => Promise.resolve(undefined),
  loadSnapshotCellIds: () => Promise.resolve([]),
  loadCellSnapshot: () => Promise.resolve(undefined),
  deleteCellSnapshot: () => Promise.resolve(undefined),
  copyNotebookSnapshots: () => Promise.resolve(undefined),
}))

const outcome = (ok: boolean, sql: string): CellRunOutcome => ({
  ok,
  superseded: false,
  result: {
    results: [
      ok
        ? { type: "dml", query: sql }
        : { type: "error", query: sql, error: "boom" },
    ],
    timestamp: 1,
    activeResultIndex: 0,
  },
})

const SQL = ["select 1", "select 2"]

const mount = () => {
  const store = createStore(rootReducer)
  let state!: NotebookState
  let actions!: NotebookActions
  const Probe = () => {
    state = useNotebookState()
    actions = useNotebookActions()
    return null
  }
  renderComponent(
    <Provider store={store}>
      <QuestContext.Provider
        value={{
          quest: questClient,
          questExecution: new QueryExecutionManager(),
          buildVersion: { type: "oss", version: "test" },
          commitHash: "test",
        }}
      >
        <NotebookProvider
          bufferId={42}
          initialState={{
            cells: SQL.map((value, position) => ({
              id: `c${position + 1}`,
              position,
              value,
            })),
          }}
        >
          <Probe />
        </NotebookProvider>
      </QuestContext.Provider>
    </Provider>,
  )
  return { store, state: () => state, actions: () => actions }
}

// What the query log shows for each notification of the notebook's tab.
const queryLogOf = (store: ReturnType<typeof mount>["store"]) => {
  const { notifications, queryNotifications } = store.getState().query
  return notifications
    .filter((notification) => queryNotifications[42]?.[notification.query])
    .map((notification) => {
      const { container, unmount } = renderComponent(
        <Notification {...notification} />,
      )
      const shown = {
        text: container.textContent ?? "",
        success: container.querySelector('[data-hook="success-notification"]')
          ? "success"
          : "error",
      }
      unmount()
      return shown
    })
}

beforeEach(() => {
  vi.clearAllMocks()
  authSessionState.markNonSSOAuthenticated()
})

describe("NotebookProvider script run summary", () => {
  it.each([
    {
      name: "every query succeeds",
      results: [true, true],
      stopAfterFailure: true,
      summary: /^Running completed in .+ with 2 successful queries$/,
      type: "success",
    },
    {
      name: "a query fails and the run continues",
      results: [false, true],
      stopAfterFailure: false,
      summary:
        /^Running completed in .+ with 1 successful and 1 failed queries$/,
      type: "success",
    },
    {
      name: "a query fails and the run stops after it",
      results: [false, true],
      stopAfterFailure: true,
      summary: /^Stopped after running 1 failed query$/,
      type: "error",
    },
  ])(
    "adds the summary to the query log when $name",
    async ({ results, stopAfterFailure, summary, type }) => {
      mocks.runCell.mockImplementation((cellId: string) => {
        const index = Number(cellId.slice(1)) - 1
        return Promise.resolve(outcome(results[index], SQL[index]))
      })
      mocks.batch = {
        cells: SQL.map((sql, i) => ({ id: `c${i + 1}`, sql })),
        stopAfterFailure,
      }
      const { store, state } = mount()

      await waitFor(() => expect(state().batchSummary).toMatch(summary))
      const log = queryLogOf(store)
      expect(log).toHaveLength(1)
      expect(log[0].text).toContain(state().batchSummary)
      expect(log[0].success).toBe(type)
    },
  )

  it("adds the summary of a run the user stopped to the query log", async () => {
    let finishSecond!: () => void
    mocks.runCell.mockImplementation((cellId: string) =>
      cellId === "c1"
        ? Promise.resolve(outcome(true, SQL[0]))
        : new Promise<CellRunOutcome>((resolve) => {
            finishSecond = () => resolve(outcome(true, SQL[1]))
          }),
    )
    mocks.batch = {
      cells: SQL.map((sql, i) => ({ id: `c${i + 1}`, sql })),
      stopAfterFailure: true,
    }
    const { store, state, actions } = mount()
    await waitFor(() => expect(finishSecond).toBeDefined())

    await act(async () => {
      actions().stopBatchRun()
      finishSecond()
      await Promise.resolve()
    })

    await waitFor(() =>
      expect(state().batchSummary).toBe(
        "Stopped after running 1 successful query",
      ),
    )
    const log = queryLogOf(store)
    expect(log).toHaveLength(1)
    expect(log[0].text).toContain("Stopped after running 1 successful query")
    expect(log[0].success).toBe("error")
  })
})

describe("NotebookProvider batch timeout", () => {
  it("runs each query of the batch with the timeout of the editor", async () => {
    // Given a batch from the editor with a 5 minute timeout
    mocks.runCell.mockImplementation((cellId: string) =>
      Promise.resolve(outcome(true, SQL[Number(cellId.slice(1)) - 1])),
    )
    mocks.batch = {
      cells: SQL.map((sql, i) => ({ id: `c${i + 1}`, sql })),
      stopAfterFailure: true,
      statementTimeoutMs: 300_000,
    }

    // When the notebook runs the batch
    const { state } = mount()
    await waitFor(() => expect(state().batchSummary).not.toBeNull())

    // Then every query is sent with that timeout
    const runOptions = mocks.runCell.mock.calls.map(
      (call: unknown[]) => call[call.length - 1],
    )
    expect(runOptions).toEqual([
      { statementTimeoutMs: 300_000 },
      { statementTimeoutMs: 300_000 },
    ])
  })
})
