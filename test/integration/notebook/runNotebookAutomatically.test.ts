import "../../../src/test/stubBrowserGlobals"
import { createElement } from "react"
import { act, create } from "react-test-renderer"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { runNotebookAutomatically } from "../../../src/providers/EditorProvider/notebookOpeners"
import { useCellExecution } from "../../../src/scenes/Editor/Notebook/useCellExecution"
import type { QueryExecResult } from "../../../src/hooks/useQueryExecution"
import {
  __resetNotebookAIBridgeForTests,
  registerNotebookAgentDeps,
} from "../../../src/utils/notebooks/notebookAIBridge"
import {
  __resetNotebookControllerForTests,
  __resetNotebookDexieControllerForTests,
  beginNotebookMount,
  cancelNotebookMount,
  createNotebookController,
  registerController,
  unregisterController,
  type NotebookController,
  type NotebookControllerActions,
  type RunCellSummary,
} from "../../../src/utils/notebooks/notebookController"
import { __resetNotebookBufferQueuesForTests } from "../../../src/utils/notebooks/notebookBufferQueue"
import { clearStatementClassCache } from "../../../src/utils/tools/permissions"
import type { ValidateQueryResult } from "../../../src/utils/questdb/types"
import { db } from "../../../src/store/db"
import { loadCellSnapshot } from "../../../src/store/notebookResults"
import type { NotebookCell } from "../../../src/store/notebook"
import type { Client } from "../../../src/utils/questdb/client"

const toastError = vi.hoisted(() => vi.fn())
vi.mock("../../../src/components/Toast", () => ({
  toast: { error: toastError, success: vi.fn(), info: vi.fn() },
}))

const BUFFER_ID = 7
const USER_AUTO_RUN = { kind: "autoRun", initiator: "user" }
const ONE_CELL_NOT_RUN =
  "1 cell could not be run automatically. Run it from the notebook."

const dqlValidation = {
  query: "q",
  columns: [{ name: "x", type: "INT" }],
  timestamp: 0,
}
const dqlResult = { type: "dql" as const, columns: [], dataset: [], count: 1 }
const ran: RunCellSummary = {
  success: true,
  queryCount: 1,
  results: ["success"],
}

const sqlCell = (
  id: string,
  value: string,
  position: number,
): NotebookCell => ({
  id,
  position,
  value,
})

const seedNotebook = (cells: NotebookCell[]) =>
  db.buffers.put({
    id: BUFFER_ID,
    label: "Example",
    value: "",
    position: 0,
    notebookViewState: { cells },
  })

const persistedCells = async () =>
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

// Holds every query until the test answers it, standing in for a slow server.
const holdQueries = (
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

// The open notebook's controller; only its runs are observed here.
const openNotebook = (
  runCell: NotebookController["runCell"],
): NotebookController => ({
  bufferId: BUFFER_ID,
  kind: "live",
  mutate: () => Promise.reject(new Error("not used")),
  mutateWithResultStatus: () => Promise.reject(new Error("not used")),
  readView: () => Promise.reject(new Error("not used")),
  runCell,
})

// The notebook open in the console: the real cell execution behind the live
// controller, with its queries held until the test answers them. With
// `validation: "unanswered"`, its checks of the SQL are held too.
const mountNotebook = async (
  cells: NotebookCell[],
  { validation = "answered" }: { validation?: "answered" | "unanswered" } = {},
) => {
  await beginNotebookMount(BUFFER_ID)
  const cellsRef = { current: cells }
  const validations: string[] = []
  const answers: Array<(exec: QueryExecResult) => void> = []
  const executeSingle = vi.fn(
    (_sql: string) =>
      new Promise<QueryExecResult>((resolve) => {
        answers.push(resolve)
      }),
  )
  const updateCell = (cellId: string, updates: Partial<NotebookCell>) => {
    cellsRef.current = cellsRef.current.map((cell) =>
      cell.id === cellId ? { ...cell, ...updates } : cell,
    )
  }
  const actionsRef = { current: {} as NotebookControllerActions }
  const cancelCellRef: { current: (cellId: string) => void } = {
    current: () => undefined,
  }
  const Notebook = () => {
    const { runCell, cancelCell } = useCellExecution({
      bufferId: BUFFER_ID,
      cellsRef,
      executeSingle,
      validateWithGlobals: (sql: string, signal?: AbortSignal) => {
        validations.push(sql)
        return validation === "answered"
          ? Promise.resolve(dqlValidation)
          : unansweredValidation(signal)
      },
      updateCellResult: vi.fn(),
      updateCell,
      updateCells: vi.fn(),
      setScriptSummary: vi.fn(),
      onSnapshotPersisted: vi.fn(),
    })
    cancelCellRef.current = cancelCell
    actionsRef.current = {
      runCell,
      getCellsSnapshot: () => cellsRef.current,
      getSettings: () => ({}),
      getMaximizedCellId: () => null,
    } as unknown as NotebookControllerActions
    return null
  }
  let renderer!: ReturnType<typeof create>
  act(() => {
    renderer = create(createElement(Notebook))
  })
  registerController(createNotebookController(BUFFER_ID, actionsRef))
  return {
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
    // A run the user starts from the cell, outside the auto-run gate.
    runByUser: (cellId: string) => actionsRef.current.runCell(cellId),
    // The cell's Stop button.
    stop: (cellId: string) => cancelCellRef.current(cellId),
    // Activating another tab unmounts the notebook and frees its buffer.
    leave: () => {
      act(() => renderer.unmount())
      unregisterController(BUFFER_ID)
    },
  }
}

beforeEach(async () => {
  __resetNotebookControllerForTests()
  __resetNotebookAIBridgeForTests()
  __resetNotebookBufferQueuesForTests()
  __resetNotebookDexieControllerForTests()
  clearStatementClassCache()
  toastError.mockReset()
  await db.buffers.clear()
  await db.notebook_results.clear()
})

describe("runNotebookAutomatically", () => {
  it("runs a cell again in the notebook the user opened while its background run was in flight", async () => {
    // Given an example notebook running its grid cells in the background, the
    // first cell's query still on the server
    await seedNotebook([
      sqlCell("g1", "SELECT x FROM trades", 0),
      { id: "md", position: 1, type: "markdown", value: "# Trades" },
      sqlCell("g2", "SELECT 2", 2),
    ])
    const pending = holdQueries()
    const run = runNotebookAutomatically(BUFFER_ID)
    await vi.waitFor(() => expect(pending).toHaveLength(1))

    // When the user opens the notebook, and then the query returns
    await beginNotebookMount(BUFFER_ID)
    const openNotebookRunCell = vi.fn<
      Parameters<NotebookController["runCell"]>,
      Promise<RunCellSummary>
    >(() => Promise.resolve(ran))
    registerController(openNotebook(openNotebookRunCell))
    pending[0].resolve(dqlResult)
    await run

    // Then the open notebook runs that cell again before the next one, and no
    // cell is reported as not run
    expect(openNotebookRunCell.mock.calls).toEqual([
      ["g1", undefined, undefined, USER_AUTO_RUN],
      ["g2", undefined, undefined, USER_AUTO_RUN],
    ])
    expect(toastError).not.toHaveBeenCalled()
  })

  it("runs a cell again in the background when the user opened and left the notebook mid-run", async () => {
    // Given an example notebook running its grid cell in the background
    await seedNotebook([sqlCell("g1", "SELECT x FROM trades", 0)])
    const pending = holdQueries()
    const run = runNotebookAutomatically(BUFFER_ID)
    await vi.waitFor(() => expect(pending).toHaveLength(1))

    // When the user opens the notebook and switches away before it mounts,
    // and then the query returns
    await beginNotebookMount(BUFFER_ID)
    cancelNotebookMount(BUFFER_ID)
    pending[0].resolve(dqlResult)
    await vi.waitFor(() => expect(pending).toHaveLength(2))
    pending[1].resolve(dqlResult)
    await run

    // Then the cell was sent again and its second result is saved
    expect(pending.map((query) => query.sql)).toEqual([
      "SELECT x FROM trades",
      "SELECT x FROM trades",
    ])
    expect((await persistedCells())[0].lastRunStatus).toBe("success")
    expect(await loadCellSnapshot(BUFFER_ID, "g1")).toMatchObject({
      results: [{ type: "dql", query: "SELECT x FROM trades" }],
    })
    expect(toastError).not.toHaveBeenCalled()
  })

  // Where the open notebook's automatic run of a cell is when the user
  // leaves: its SQL still being checked, or its query on the server.
  const LEAVE_PHASES = [
    {
      phase: "before its query is sent",
      validation: "unanswered",
      liveQueries: 0,
    },
    { phase: "mid-run", validation: "answered", liveQueries: 1 },
  ] as const

  it.each(LEAVE_PHASES)(
    "runs a cell again in the background when the user leaves the notebook $phase",
    async ({ validation, liveQueries }) => {
      // Given an open example notebook running its grid cell, in that phase
      const sql = "SELECT x FROM trades"
      await seedNotebook([sqlCell("g1", sql, 0)])
      const pending = holdQueries()
      const notebook = await mountNotebook([sqlCell("g1", sql, 0)], {
        validation,
      })
      const run = runNotebookAutomatically(BUFFER_ID)
      await vi.waitFor(() => expect(notebook.validations).toHaveLength(1))
      await vi.waitFor(() =>
        expect(notebook.executeSingle).toHaveBeenCalledTimes(liveQueries),
      )

      // When the user activates another tab, and then the query it sent, if
      // any, returns
      notebook.leave()
      for (let index = 0; index < liveQueries; index++) {
        notebook.answer(index, sql)
      }
      await vi.waitFor(() => expect(pending).toHaveLength(1))
      pending[0].resolve(dqlResult)
      await run

      // Then the cell was sent again in the background and that result is
      // saved, with nothing reported
      expect(pending.map((query) => query.sql)).toEqual([sql])
      expect((await persistedCells())[0].lastRunStatus).toBe("success")
      expect(await loadCellSnapshot(BUFFER_ID, "g1")).toMatchObject({
        results: [{ type: "dql", query: sql }],
      })
      expect(toastError).not.toHaveBeenCalled()
    },
  )

  it("reports a cell the user stops before its query is sent, and does not run it again", async () => {
    // Given an open example notebook whose grid cell's SQL is being checked
    const sql = "SELECT x FROM trades"
    await seedNotebook([sqlCell("g1", sql, 0)])
    const pending = holdQueries()
    const notebook = await mountNotebook([sqlCell("g1", sql, 0)], {
      validation: "unanswered",
    })
    const run = runNotebookAutomatically(BUFFER_ID)
    await vi.waitFor(() => expect(notebook.validations).toHaveLength(1))

    // When the user presses the cell's Stop button
    notebook.stop("g1")
    await run

    // Then the cell is sent nowhere, and the user is told it did not run
    expect(notebook.executeSingle).not.toHaveBeenCalled()
    expect(pending).toEqual([])
    expect(toastError.mock.calls).toEqual([[ONE_CELL_NOT_RUN]])
    notebook.leave()
  })

  it("leaves a cell to the user's own run started while its automatic run was in flight", async () => {
    // Given an open example notebook running its grid cell
    const sql = "SELECT x FROM trades"
    await seedNotebook([sqlCell("g1", sql, 0)])
    const pending = holdQueries()
    const notebook = await mountNotebook([sqlCell("g1", sql, 0)])
    const run = runNotebookAutomatically(BUFFER_ID)
    await vi.waitFor(() =>
      expect(notebook.executeSingle).toHaveBeenCalledTimes(1),
    )

    // When the user runs the cell, and both queries return
    const userRun = notebook.runByUser("g1")
    await vi.waitFor(() =>
      expect(notebook.executeSingle).toHaveBeenCalledTimes(2),
    )
    notebook.answer(0, sql)
    notebook.answer(1, sql)
    await run

    // Then the user's run records the result, the cell is not run a third
    // time, and nothing is reported
    await expect(userRun).resolves.toMatchObject({
      superseded: false,
      result: { results: [{ type: "dql", query: sql }] },
    })
    expect(notebook.executeSingle).toHaveBeenCalledTimes(2)
    expect(pending).toEqual([])
    expect(toastError).not.toHaveBeenCalled()
    notebook.leave()
  })

  it("reports a write cell the auto-run gate skips and runs the rest", async () => {
    // Given a background notebook whose first cell creates a table
    await seedNotebook([
      sqlCell("w", "CREATE TABLE demo (x INT)", 0),
      sqlCell("r", "SELECT 1", 1),
    ])
    const pending = holdQueries((sql) =>
      sql.startsWith("CREATE") ? { queryType: "CREATE TABLE" } : dqlValidation,
    )

    // When its cells run automatically
    const run = runNotebookAutomatically(BUFFER_ID)
    await vi.waitFor(() => expect(pending).toHaveLength(1))
    pending[0].resolve(dqlResult)
    await run

    // Then only the read query reached the server, and the user is told one
    // cell did not run
    expect(pending.map((query) => query.sql)).toEqual(["SELECT 1"])
    expect(toastError.mock.calls).toEqual([[ONE_CELL_NOT_RUN]])
  })
})
