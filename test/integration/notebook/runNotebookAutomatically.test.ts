// @vitest-environment jsdom
import "../../../src/test/stubBrowserGlobals"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { runNotebookAutomatically } from "../../../src/providers/EditorProvider/notebookOpeners"
import { __resetNotebookAIBridgeForTests } from "../../../src/utils/notebooks/notebookAIBridge"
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
import {
  BUFFER_ID,
  dqlResult,
  dqlValidation,
  holdQueries,
  mountNotebook,
  ONE_CELL_NOT_RUN,
  persistedCells,
  seedNotebook,
  sqlCell,
  USER_AUTO_RUN,
} from "./support/autoRunHarness"

const toastError = vi.hoisted(() => vi.fn())
vi.mock("../../../src/components/Toast", () => ({
  toast: { error: toastError, success: vi.fn(), info: vi.fn() },
}))

const ran: RunCellSummary = {
  success: true,
  queryCount: 1,
  results: ["success"],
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
  syncVariableOptions: () => Promise.resolve([]),
  waitForVariableOptions: () => Promise.resolve([]),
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
  it("runs the cells again in the notebook the user opened while their background runs were in flight", async () => {
    // Given an example notebook running its grid cells in the background,
    // all at once, their queries still on the server
    await seedNotebook([
      sqlCell("g1", "SELECT x FROM trades", 0),
      { id: "md", position: 1, type: "markdown", value: "# Trades" },
      sqlCell("g2", "SELECT 2", 2),
    ])
    const pending = holdQueries()
    const run = runNotebookAutomatically(BUFFER_ID)
    await vi.waitFor(() => expect(pending).toHaveLength(2))

    // When the user opens the notebook, and then the queries return
    await beginNotebookMount(BUFFER_ID)
    const openNotebookRunCell = vi.fn<
      Parameters<NotebookController["runCell"]>,
      Promise<RunCellSummary>
    >(() => Promise.resolve(ran))
    registerController(openNotebook(openNotebookRunCell))
    pending[0].resolve(dqlResult)
    pending[1].resolve(dqlResult)
    await run

    // Then the open notebook runs each grid cell once more, and no cell is
    // reported as not run
    expect(pending.map((query) => query.sql)).toEqual([
      "SELECT x FROM trades",
      "SELECT 2",
    ])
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
