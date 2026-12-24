import { capturing } from "../../../../src/test/capturedExecution"
import { createElement } from "react"
import { render } from "@testing-library/react"
import { vi } from "vitest"

import { useCellExecution } from "../../../../src/scenes/Editor/Notebook/useCellExecution"
import type { QueryExecResult } from "../../../../src/hooks/useQueryExecution"
import { registerNotebookAgentDeps } from "../../../../src/utils/notebooks/notebookAIBridge"
import {
  beginNotebookMount,
  createNotebookController,
  registerController,
  unregisterController,
  type NotebookController,
  type NotebookControllerActions,
} from "../../../../src/utils/notebooks/notebookController"
import type { ValidateQueryResult } from "../../../../src/utils/questdb/types"
import type { RunCellGate } from "../../../../src/utils/tools/permissions"
import { db } from "../../../../src/store/db"
import type { NotebookCell } from "../../../../src/store/notebook"
import type { Client } from "../../../../src/utils/questdb/client"

// Runs the console's automatic runs of notebook cells against the real
// controllers: the background runner over fake-indexeddb, and an open
// notebook's real cell execution. Only the server is stubbed. The open
// notebook renders with Testing Library, so suites that mount one run in
// jsdom.

export const BUFFER_ID = 7
export const USER_AUTO_RUN = { kind: "autoRun", initiator: "user" }
export const ONE_CELL_NOT_RUN =
  "1 cell could not be run automatically. Run it from the notebook."

export const dqlValidation = {
  query: "q",
  columns: [{ name: "x", type: "INT" }],
  timestamp: 0,
}
export const dqlResult = {
  type: "dql" as const,
  columns: [],
  dataset: [],
  count: 1,
}

export const sqlCell = (
  id: string,
  value: string,
  position: number,
): NotebookCell => ({
  id,
  position,
  value,
})

export const seedNotebook = (cells: NotebookCell[], label = "Example") =>
  db.buffers.put({
    id: BUFFER_ID,
    label,
    value: "",
    position: 0,
    notebookViewState: { cells },
  })

export const persistedCells = async () =>
  (await db.buffers.get(BUFFER_ID))?.notebookViewState?.cells ?? []

// A check of the SQL that the server has not answered yet; it fails once its
// request is aborted, as a fetch does.
const unansweredValidation = (signal?: AbortSignal) =>
  new Promise<ValidateQueryResult>((_resolve, reject) => {
    signal?.addEventListener(
      "abort",
      () => reject(new DOMException("Aborted", "AbortError")),
      { once: true },
    )
  })

// Holds every background query until the test answers it, standing in for a
// slow server.
export const holdQueries = (
  validate: (sql: string) => unknown = () => dqlValidation,
) => {
  const pending: Array<{ sql: string; resolve: (result: unknown) => void }> = []
  const quest = {
    queryRaw: (sql: string) => {
      let resolve!: (result: unknown) => void
      const promise = new Promise((res) => {
        resolve = res
      })
      pending.push({ sql, resolve })
      return { promise, queryId: `q-${pending.length}` }
    },
    validateQuery: (sql: string) => Promise.resolve(validate(sql)),
    abort: vi.fn(),
  } as unknown as Client
  registerNotebookAgentDeps({ getQuest: () => quest })
  return pending
}

// Answers every background query at once with one row, standing in for a
// quick server. Its check of the SQL gets the `variables` parameter, as
// /api/v1/sql/validate does. Returns the server, the SQL it was sent, in
// order, and its checks.
export const answerQueries = (
  validate: (sql: string, variables?: string) => unknown = () => dqlValidation,
) => {
  const sent: string[] = []
  const validateQuery = vi.fn(
    (sql: string, _signal?: AbortSignal, variables?: string) =>
      Promise.resolve(validate(sql, variables)),
  )
  const quest = {
    queryRaw: (sql: string) => {
      sent.push(sql)
      return {
        promise: Promise.resolve(dqlResult),
        queryId: `q-${sent.length}`,
      }
    },
    validateQuery,
    abort: vi.fn(),
  } as unknown as Client
  registerNotebookAgentDeps({ getQuest: () => quest })
  return { quest, sent, validateQuery }
}

// The notebook open in the console: the real cell execution behind the live
// controller, with its queries held until the test answers them. Its cells are
// the stored ones, as the mount reads them, unless given. With
// `validation: "unanswered"`, its checks of the SQL are held too. The
// notebook is BUFFER_ID unless `bufferId` is given.
export const mountNotebook = async (
  cells?: NotebookCell[],
  {
    validation = "answered",
    bufferId = BUFFER_ID,
  }: { validation?: "answered" | "unanswered"; bufferId?: number } = {},
) => {
  const view = await beginNotebookMount(bufferId)
  if (view instanceof Error) throw view
  const cellsRef = { current: cells ?? view.cells }
  const validations: string[] = []
  const answers: Array<(exec: QueryExecResult) => void> = []
  const executeSingle = vi.fn(
    (_sql: string, signal?: AbortSignal) =>
      new Promise<QueryExecResult>((resolve, reject) => {
        answers.push(resolve)
        // An aborted request fails, as a fetch does.
        signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        )
      }),
  )
  const updateCell = (cellId: string, updates: Partial<NotebookCell>) => {
    cellsRef.current = cellsRef.current.map((cell) =>
      cell.id === cellId ? { ...cell, ...updates } : cell,
    )
  }
  const updateCellResult: Parameters<
    typeof useCellExecution
  >[0]["updateCellResult"] = (cellId, index, result) => {
    cellsRef.current = cellsRef.current.map((cell) =>
      cell.id === cellId && cell.result
        ? {
            ...cell,
            result: {
              ...cell.result,
              results: cell.result.results.map((previous, at) =>
                at === index ? result : previous,
              ),
            },
          }
        : cell,
    )
  }
  const actionsRef = { current: {} as NotebookControllerActions }
  const cancelCellRef: { current: (cellId: string) => void } = {
    current: () => undefined,
  }
  const Notebook = () => {
    const { runCell, cancelCell } = useCellExecution({
      bufferId,
      cellsRef,
      captureExecution: capturing({
        executeSingle,
        validateWithGlobals: (sql: string, signal?: AbortSignal) => {
          validations.push(sql)
          return validation === "answered"
            ? Promise.resolve(dqlValidation)
            : unansweredValidation(signal)
        },
      }),
      updateCellResult,
      updateCell,
      updateCells: vi.fn(),
      setScriptSummary: vi.fn(),
      onSnapshotPersisted: vi.fn(),
    })
    cancelCellRef.current = cancelCell
    actionsRef.current = {
      runCell,
      getCellsSnapshot: () => cellsRef.current,
      readDocument: () => ({
        settings: view.settings ?? {},
        maximizedCellId: view.maximizedCellId ?? null,
        focusedCellId: view.focusedCellId ?? null,
        notebookMode: view.notebookMode ?? "edit",
        fullscreen: view.fullscreen ?? false,
      }),
    } satisfies Pick<
      NotebookControllerActions,
      "runCell" | "getCellsSnapshot" | "readDocument"
    > as NotebookControllerActions
    return null
  }
  // Its runs update it from the controller, outside act, as they do in the
  // console, so React is told not to expect act around them.
  ;(
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = false
  const rendered = render(createElement(Notebook))
  // The runs handed to the open notebook's controller, with their gates.
  const controllerRuns: Array<{ cellId: string; gate?: RunCellGate }> = []
  const controller = createNotebookController(bufferId, actionsRef)
  registerController({
    ...controller,
    runCell: (...args: Parameters<NotebookController["runCell"]>) => {
      controllerRuns.push({ cellId: args[0], gate: args[3] })
      return controller.runCell(...args)
    },
  })
  let left = false
  return {
    cellsRef,
    controllerRuns,
    executeSingle,
    validations,
    answer: (index: number, sql: string) =>
      answers[index]({
        type: "dql",
        query: sql,
        columns: [],
        dataset: [],
        count: 1,
      }),
    // The server's error for the query.
    fail: (index: number, sql: string, error: string) =>
      answers[index]({
        type: "error",
        query: sql,
        columns: [],
        dataset: [],
        count: 0,
        error,
      }),
    // A run the user starts from the cell, outside the auto-run gate.
    runByUser: (cellId: string) => actionsRef.current.runCell(cellId),
    // The cell's Stop button.
    stop: (cellId: string) => cancelCellRef.current(cellId),
    // Activating another tab unmounts the notebook and frees its buffer.
    leave: () => {
      if (left) return
      left = true
      rendered.unmount()
      unregisterController(bufferId)
    },
  }
}
