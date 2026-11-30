// @vitest-environment jsdom
import React from "react"
import { act, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import type {
  NotebookCell,
  SingleQueryResult,
} from "../../../../store/notebook"
import { NotebookProvider, useNotebookState } from "../NotebookProvider"
import { __resetNotebookUndoHistoryForTests } from "../undo/notebookUndoHistory"
import { dispatchTool } from "../../../../utils/tools/dispatch"
import {
  clearStatementClassCache,
  type Permissions,
} from "../../../../utils/tools/permissions"
import { questClient } from "../../../../utils/questdb/queryClient"
import type { ValidateQueryResult } from "../../../../utils/questdb/types"
import { useCellEditActions } from "./useCellEditActions"
import { buildCellClipboardPayload } from "./cellClipboardPayload"

const toast = vi.hoisted(() => ({
  success: vi.fn(() => "toast"),
  warning: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  dismiss: vi.fn(),
}))
vi.mock("../../../../components/Toast", () => ({ toast }))

// The real provider, store and execution, with storage and the server
// stubbed.
vi.mock("../../../../store/notebookResults", () => ({
  loadSnapshotCellIds: () => Promise.resolve([]),
  deleteCellSnapshot: () => Promise.resolve(),
  loadCellSnapshot: () => Promise.resolve(undefined),
  copyNotebookSnapshots: () => Promise.resolve(0),
  pinNotebookSnapshots: vi.fn(),
  pruneToRecentNotebooks: () => Promise.resolve(),
  saveCellSnapshot: () => Promise.resolve(true),
}))
vi.mock("../useNotebookPersistence", () => ({
  useNotebookPersistence: () => ({
    persistCells: () => Promise.resolve(),
    persistImmediately: () => Promise.resolve(),
    persistDebounced: () => undefined,
  }),
}))

const BUFFER_ID = 71

const PERMISSION_LEVELS: Permissions[] = [
  { grantSchemaAccess: true, read: false, write: false },
  { grantSchemaAccess: true, read: true, write: false },
  { grantSchemaAccess: true, read: true, write: true },
]

const probe: {
  cells?: NotebookCell[]
  edits?: ReturnType<typeof useCellEditActions>
} = {}

const Probe = () => {
  probe.edits = useCellEditActions()
  probe.cells = useNotebookState().cells
  return null
}

const mountNotebook = () =>
  renderComponent(
    <NotebookProvider
      bufferId={BUFFER_ID}
      initialState={{
        cells: [{ id: "a", position: 0, value: "SELECT 'a'" }],
        settings: { variables: [] },
      }}
    >
      <Probe />
    </NotebookProvider>,
  )

const readByAgent = async (
  tool: "get_cell" | "list_cells",
  cellId: string,
  permissions: Permissions,
) => {
  const response = await dispatchTool(
    tool,
    { buffer_id: BUFFER_ID, cell_id: cellId },
    {} as Parameters<typeof dispatchTool>[2],
    () => undefined,
    permissions,
    () => Promise.resolve({ query: "", columns: [], timestamp: 0 }),
  )
  const content = JSON.parse(response.content) as
    | { last_run_status: string; last_run_error_summary?: string }
    | { cells: { id: string; last_run_status: string }[] }
  return "cells" in content
    ? content.cells.find((cell) => cell.id === cellId)
    : content
}

const rowsOf = (query: string): SingleQueryResult => ({
  type: "dql",
  query,
  columns: [],
  dataset: [],
  count: 0,
})

const resultOf = (result: SingleQueryResult): NotebookCell["result"] => ({
  results: [result],
  activeResultIndex: 0,
  timestamp: 1,
})

// A source cell whose last run of its SQL ended with the given result.
const ranCell = (
  value: string,
  result: SingleQueryResult,
  lastRunStatus: NotebookCell["lastRunStatus"],
  lastRunError?: string,
): NotebookCell => ({
  id: "source",
  position: 0,
  value,
  lastRunStatus,
  ...(lastRunError ? { lastRunError } : {}),
  result: resultOf(result),
})

// What the server's validation says of a read, and of a write.
const READ: ValidateQueryResult = { query: "", columns: [], timestamp: 0 }
const WRITE: ValidateQueryResult = { queryType: "CREATE TABLE" }

beforeEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
  clearStatementClassCache()
  __resetNotebookUndoHistoryForTests()
})

describe("a pasted cell, as the agent reads it", () => {
  it.each([
    {
      pastedCell: "uses a variable this notebook does not declare",
      source: ranCell(
        "SELECT * FROM trades WHERE symbol = @sym",
        rowsOf("SELECT * FROM trades WHERE symbol = @sym"),
        "success",
      ),
      validate: () => Promise.resolve(READ),
      notRun: () =>
        expect(toast.warning).toHaveBeenCalledWith(
          expect.stringContaining("@sym"),
          expect.anything(),
        ),
    },
    {
      pastedCell: "holds DDL, which the paste does not run",
      source: ranCell(
        "CREATE TABLE pasted_t (x INT)",
        { type: "ddl", query: "CREATE TABLE pasted_t (x INT)" },
        "success",
      ),
      validate: () => Promise.resolve(WRITE),
      notRun: () =>
        expect(toast.info).toHaveBeenCalledWith(
          "The pasted cell has DDL/DML statements, so it was not run.",
          expect.anything(),
        ),
    },
    {
      pastedCell: "could not be checked before its run",
      source: ranCell("SELECT 1", rowsOf("SELECT 1"), "success"),
      validate: () => Promise.reject(new Error("network down")),
      notRun: () =>
        expect(toast.warning).toHaveBeenCalledWith(
          "The pasted cell could not be checked, so it was not run.",
          expect.anything(),
        ),
    },
    {
      pastedCell: "failed in its source notebook",
      source: ranCell(
        "SELECT * FROM missing_table",
        {
          type: "error",
          query: "SELECT * FROM missing_table",
          error: "table does not exist",
        },
        "error",
        "table does not exist",
      ),
      validate: () => Promise.resolve(READ),
      notRun: () => undefined,
    },
  ])(
    "reports no run for a pasted cell that $pastedCell",
    async ({ source, validate, notRun }) => {
      // Given a notebook, and a copy of a cell that ran in another notebook
      vi.spyOn(questClient, "validateQuery").mockImplementation(validate)
      const queryRaw = vi.spyOn(questClient, "queryRaw")
      mountNotebook()
      const copied = buildCellClipboardPayload([source], {})

      // When the user pastes it, and the paste does not run it
      act(() => probe.edits?.pasteCells(copied, "a", "shortcut"))
      await waitFor(notRun)
      const pasted = probe.cells?.find((cell) => cell.id !== "a")

      // Then the agent reads that the pasted cell has not run, at every
      // permission level
      expect(queryRaw).not.toHaveBeenCalled()
      for (const permissions of PERMISSION_LEVELS) {
        for (const tool of ["get_cell", "list_cells"] as const) {
          const read = await readByAgent(tool, pasted?.id ?? "", permissions)
          expect(read).toMatchObject({ last_run_status: "none" })
          expect(read).not.toHaveProperty("last_run_error_summary")
        }
      }
    },
  )

  it("reports the outcome of the paste's own run", async () => {
    // Given a copy of a cell whose last run succeeded with its SQL
    vi.spyOn(questClient, "validateQuery").mockResolvedValue(READ)
    const queryRaw = vi.spyOn(questClient, "queryRaw").mockImplementation(((
      query: string,
    ) => ({
      promise: Promise.resolve({
        type: "dql",
        query,
        columns: [{ name: "x", type: "INT" }],
        dataset: [[1]],
        count: 1,
        timestamp: 0,
      }),
      queryId: 1,
    })) as unknown as typeof questClient.queryRaw)
    mountNotebook()
    const copied = buildCellClipboardPayload(
      [ranCell("SELECT 1 AS x", rowsOf("SELECT 1 AS x"), "success")],
      {},
    )

    // When the user pastes it in this notebook
    act(() => probe.edits?.pasteCells(copied, "a", "shortcut"))
    const pasted = probe.cells?.find((cell) => cell.id !== "a")

    // Then the paste runs its SQL, and the agent reads that run's outcome
    await waitFor(() =>
      expect(
        probe.cells?.find((cell) => cell.id === pasted?.id)?.lastRunStatus,
      ).toBe("success"),
    )
    expect(queryRaw.mock.calls.map(([query]) => query)).toEqual([
      "SELECT 1 AS x",
    ])
    await expect(
      readByAgent("get_cell", pasted?.id ?? "", PERMISSION_LEVELS[0]),
    ).resolves.toMatchObject({ last_run_status: "success" })
  })
})
