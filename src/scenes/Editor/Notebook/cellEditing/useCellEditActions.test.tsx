// @vitest-environment jsdom
import type { NotebookVariable } from "../../../../store/notebook"
import { expressions } from "../../../../test/variables"
import React from "react"
import { act, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import type {
  NotebookCell,
  SingleQueryResult,
} from "../../../../store/notebook"
import type { NotebookActions } from "../NotebookProvider"
import type { CellClipboardPayload } from "./cellClipboardPayload"
import { getCopiedCells } from "./copiedCellsStore"
import { useCellEditActions } from "./useCellEditActions"

const notebook = vi.hoisted(() => ({
  cells: [] as NotebookCell[],
  runCell: vi.fn(),
  pasteCells: vi.fn(),
  variables: [] as NotebookVariable[],
}))
const toast = vi.hoisted(() => ({
  info: vi.fn(),
  warning: vi.fn(),
  success: vi.fn(),
  dismiss: vi.fn(),
}))

vi.mock("../NotebookProvider", () => ({
  useNotebookActions: (): Partial<NotebookActions> => ({
    getCellsSnapshot: () => notebook.cells,
    getSettings: () => ({ variables: notebook.variables }),
    pasteCells: notebook.pasteCells,
    runCell: notebook.runCell,
    setFocusedCell: () => undefined,
    getMaximizedCellId: () => null,
    canEditStructure: () => true,
  }),
  useNotebookBufferId: () => 1,
}))
vi.mock("../../../../components/Toast", () => ({ toast }))
vi.mock("../../../../modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const probe: { actions?: ReturnType<typeof useCellEditActions> } = {}

const Probe = () => {
  probe.actions = useCellEditActions()
  return null
}

// A copied cell; `runAfterPaste` says its source's last run succeeded with
// the SQL it holds.
const payloadOf = (
  cell: Partial<NotebookCell>,
  runAfterPaste = false,
): CellClipboardPayload => ({
  cells: [
    { cell: { id: "copied", position: 0, value: "", ...cell }, runAfterPaste },
  ],
})

// What a run of "SELECT 1" left in the cell, by its run status.
const LAST_RUN_OF_SELECT_1: Record<
  "success" | "cancelled" | "error",
  SingleQueryResult
> = {
  success: {
    type: "dql",
    query: "SELECT 1",
    columns: [],
    dataset: [],
    count: 0,
  },
  cancelled: { type: "cancelled", query: "SELECT 1", reason: "user" },
  error: { type: "error", query: "SELECT 1", error: "boom" },
}

const paste = (payload: CellClipboardPayload) =>
  act(() => probe.actions?.pasteCells(payload, "a", "button"))

describe("useCellEditActions paste", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    notebook.cells = [{ id: "a", position: 0, value: "SELECT 1" }]
    notebook.variables = []
    notebook.pasteCells.mockReturnValue(["pasted"])
    notebook.runCell.mockResolvedValue({ ok: true, superseded: false })
    renderComponent(<Probe />)
  })

  it("fetches a pasted cell's rows through the auto-run gate", () => {
    // Given a copied cell that has run, whose SQL writes
    const payload = payloadOf({ value: "INSERT INTO t VALUES (1)" }, true)

    // When the user pastes it
    paste(payload)

    // Then it runs only through the auto-run gate, which never executes
    // DDL/DML, so the write is not repeated, as the user's run
    expect(notebook.runCell).toHaveBeenCalledTimes(1)
    expect(notebook.runCell).toHaveBeenCalledWith(
      "pasted",
      undefined,
      undefined,
      false,
      { kind: "autoRun", initiator: "user" },
    )
  })

  it("says why a pasted write was not run", async () => {
    // Given the auto-run gate skips the pasted cell's DDL/DML
    notebook.runCell.mockResolvedValue({
      ok: false,
      superseded: false,
      skipped: "contains DDL/DML",
    })

    // When the user pastes a run cell
    paste(payloadOf({ value: "DROP TABLE t" }, true))

    // Then a toast tells the user it was not run
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(
        "The pasted cell has DDL/DML statements, so it was not run.",
        expect.anything(),
      ),
    )
  })

  it("pastes a cell with missing variables, names them, and does not run it", () => {
    paste(payloadOf({ value: "SELECT @missing" }, true))
    expect(notebook.pasteCells).toHaveBeenCalled()
    expect(notebook.runCell).not.toHaveBeenCalled()
    expect(toast.warning).toHaveBeenCalledWith(
      expect.stringContaining("@missing"),
      expect.anything(),
    )
  })

  it("leaves a chart with missing variables in the editor with its config", () => {
    const chartConfig = { xColumn: null, queries: [] }
    paste(
      payloadOf({
        mode: "draw",
        paneView: "result",
        value: "SELECT @absent",
        chartConfig,
      }),
    )
    const [, pasted] = notebook.pasteCells.mock.calls[0] as [
      string | undefined,
      CellClipboardPayload["cells"],
    ]
    expect(pasted[0].cell.mode).toBeUndefined()
    expect(pasted[0].cell.paneView).toBe("editor_result")
    expect(pasted[0].cell.chartConfig).toEqual(chartConfig)
    expect(notebook.runCell).not.toHaveBeenCalled()
  })

  it("matches destination variables ignoring case and keeps local declarations", () => {
    notebook.variables = expressions({ Since: "1" })
    paste(
      payloadOf(
        {
          value:
            "DECLARE @local := @SINCE SELECT @LOCAL, '@not_a_variable' -- @comment",
        },
        true,
      ),
    )
    expect(notebook.runCell).toHaveBeenCalledTimes(1)
    expect(toast.warning).not.toHaveBeenCalled()
  })

  it("runs only the cells whose variables are available in a mixed paste", () => {
    notebook.pasteCells.mockReturnValue(["missing", "ready"])
    const payload = payloadOf({ value: "SELECT @absent" }, true)
    payload.cells.push(...payloadOf({ value: "SELECT 1" }, true).cells)
    paste(payload)
    expect(notebook.runCell).toHaveBeenCalledTimes(1)
    expect(notebook.runCell).toHaveBeenCalledWith(
      "ready",
      undefined,
      undefined,
      false,
      { kind: "autoRun", initiator: "user" },
    )
  })

  it.each([
    ["a cell whose source did not run its SQL", { value: "SELECT 1" }, false],
    ["a markdown cell", { type: "markdown" as const, value: "# a" }, true],
    ["a chart cell", { mode: "draw" as const, value: "SELECT 1" }, true],
  ])("does not run %s", (_, cell, runAfterPaste) => {
    // When the user pastes it
    paste(payloadOf(cell as Partial<NotebookCell>, runAfterPaste))

    // Then nothing runs
    expect(notebook.runCell).not.toHaveBeenCalled()
  })

  it.each([
    ["ran with its SQL", true, "SELECT 1", "success"],
    ["was edited since its run", false, "SELECT 2 AS never_ran", "success"],
    ["was stopped by the user", false, "SELECT 1", "cancelled"],
    ["failed", false, "SELECT 1", "error"],
  ] as const)(
    "runs a pasted copy of a cell that %s: %s",
    (_, runs, value, lastRunStatus) => {
      // Given a cell whose last run of "SELECT 1" ended with that status,
      // and that holds the given SQL now
      notebook.cells = [
        {
          id: "source",
          position: 0,
          value,
          lastRunStatus,
          result: {
            results: [LAST_RUN_OF_SELECT_1[lastRunStatus]],
            activeResultIndex: 0,
            timestamp: 1,
          },
        },
      ]
      Object.defineProperty(document, "execCommand", {
        value: vi.fn(() => true),
        configurable: true,
      })

      // When the user copies it and pastes the copy
      act(() => probe.actions?.copyCell("source", "menu"))
      const copied = getCopiedCells()
      if (copied) paste(copied)

      // Then the copy runs only when its source ran the SQL it holds
      expect(notebook.pasteCells).toHaveBeenCalledTimes(1)
      expect(notebook.runCell).toHaveBeenCalledTimes(runs ? 1 : 0)
    },
  )
})
