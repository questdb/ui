import "../../../src/test/stubBrowserGlobals"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { runNotebookAutomatically } from "../../../src/providers/EditorProvider/notebookOpeners"
import {
  __resetNotebookAIBridgeForTests,
  registerNotebookAgentDeps,
} from "../../../src/utils/notebooks/notebookAIBridge"
import {
  __resetNotebookControllerForTests,
  __resetNotebookDexieControllerForTests,
  beginNotebookMount,
  cancelNotebookMount,
  registerController,
  type NotebookController,
  type RunCellSummary,
} from "../../../src/utils/notebooks/notebookController"
import { __resetNotebookBufferQueuesForTests } from "../../../src/utils/notebooks/notebookBufferQueue"
import { clearStatementClassCache } from "../../../src/utils/tools/permissions"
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
