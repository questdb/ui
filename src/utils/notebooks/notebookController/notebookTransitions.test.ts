import "../../../test/stubBrowserGlobals"
import { describe, expect, it } from "vitest"

import {
  addCellTransition,
  applyNotebookStateTransition,
  arrangeCellsTransition,
  attachCellsTransition,
  deleteCellTransition,
  detachCellsTransition,
  duplicateCellTransition,
  pasteCellsTransition,
  setCellDimensionsTransition,
  setCellLayoutTransition,
  setCellModeTransition,
  updateCellTransition,
} from "./notebookTransitions"
import type { ViewParts } from "../notebookDexieView"
import { NotebookToolError } from "../notebookToolError"
import { topHeightForSql } from "../../../scenes/Editor/Notebook/cellSizing"
import {
  MAX_CELL_LINES,
  MAX_NOTEBOOK_CELLS,
  type NotebookCell,
} from "../../../store/notebook"
import type { CellResultStatusReader } from "../../../scenes/Editor/Notebook/cellSizing"
import { mergeCellLayout } from "../../../scenes/Editor/Notebook/notebookUtils"
import { verticalCompactor } from "react-grid-layout/core"

const unrequested: CellResultStatusReader = () => "unrequested"

const BUFFER_ID = 7

const cell = (
  id: string,
  value = "",
  overrides: Partial<NotebookCell> = {},
): NotebookCell => ({ id, position: 0, value, ...overrides })

const partsOf = (
  cells: NotebookCell[],
  overrides: Partial<ViewParts> = {},
): ViewParts => ({
  cells,
  settings: {},
  maximizedCellId: null,
  focusedCellId: null,
  notebookMode: "edit",
  fullscreen: false,
  ...overrides,
})

// The grid renders the merged layout after vertical compaction.
const renderedLayout = (parts: ViewParts) => {
  const merged = mergeCellLayout(parts.settings.layout ?? [], parts.cells, {
    gridCols: 12,
    defaultCellH: 30,
    minW: 2,
    minH: 5,
  })
  const compacted = verticalCompactor.compact(merged, 12)
  return new Map(compacted.map((item) => [item.i, item]))
}

describe("setCellDimensionsTransition", () => {
  it("shows the editor by expanding the derived footprint and preserving both panes", () => {
    // Given a result-only draw cell placed in a grid at its result-only height
    const chart = cell("a", "SELECT 1", {
      mode: "draw",
      topHeight: 72,
      bottomHeight: 350,
      paneView: "result",
    })
    const parts = partsOf([chart], {
      settings: {
        layoutMode: "grid",
        layout: [{ i: "a", x: 0, y: 0, w: 12, h: 14 }],
      },
    })

    // When an agent asks for the split view
    const out = setCellDimensionsTransition(parts, BUFFER_ID, "a", {
      view: "editor_result",
      resultStatus: "missing",
    })

    // Then both pane heights survive, the grid row grows and the view is reported
    expect(out.parts.cells[0]).toMatchObject({
      topHeight: 72,
      bottomHeight: 350,
      paneView: "editor_result",
    })
    expect(out.parts.settings.layout?.[0].h).toBe(17)
    expect(out.result).toEqual({ view: "editor_result", mode: "draw" })
  })

  it("supports null preserve, auto reset, and a fixed result height", () => {
    // Given a draw cell with a user-resized editor and an auto result height
    const chart = cell("a", "SELECT 1", {
      mode: "draw",
      topHeight: 200,
      topResized: true,
      bottomHeight: 350,
      bottomResized: false,
      paneView: "result",
    })

    // When an agent resets the editor, pins the result and preserves the view
    const out = setCellDimensionsTransition(partsOf([chart]), BUFFER_ID, "a", {
      editorHeight: "auto",
      resultHeight: 300,
      view: null,
    })

    // Then the editor snaps to its floor, the result is pinned and the view stays
    expect(out.parts.cells[0]).toMatchObject({
      topHeight: 72,
      topResized: false,
      bottomHeight: 300,
      bottomResized: true,
      paneView: "result",
    })
    expect(out.result).toEqual({ view: "result", mode: "draw" })
  })

  it("ignores view and result_height on a markdown cell and reports a null view", () => {
    // Given a markdown cell
    const markdown = cell("a", "# title", { type: "markdown" })
    // When an agent sends a view and a result_height with the editor height
    const out = setCellDimensionsTransition(
      partsOf([markdown]),
      BUFFER_ID,
      "a",
      {
        editorHeight: 86,
        resultHeight: 300,
        view: "result",
        resultStatus: "missing",
      },
    )
    // Then only the editor height lands, and the view reports null
    expect(out.parts.cells[0]).toMatchObject({
      topHeight: 86,
      topResized: true,
    })
    expect(out.parts.cells[0].bottomHeight).toBeUndefined()
    expect(out.parts.cells[0].paneView).toBeUndefined()
    expect(out.result).toEqual({ view: null, mode: null })
  })

  it("view editor discards the run outcome and exits draw", () => {
    // Given a draw cell with a stored result-only arrangement
    const chart = cell("a", "SELECT 1", {
      mode: "draw",
      paneView: "result",
      lastRunStatus: "success",
    })
    // When an agent sends view "editor" — the toggle-off gesture
    const out = setCellDimensionsTransition(partsOf([chart]), BUFFER_ID, "a", {
      view: "editor",
      resultStatus: "missing",
    })
    // Then the run outcome and persisted draw marker are wiped, the stored
    // arrangement survives for the next run, and the snapshot is deleted
    expect(out.parts.cells[0]).toMatchObject({
      result: undefined,
      lastRunStatus: undefined,
      paneView: "result",
    })
    expect(out.parts.cells[0].mode).toBeUndefined()
    expect(out.result).toEqual({
      view: "editor",
      mode: null,
      result_discarded: true,
    })
    expect(out.cancelRuns).toEqual({
      cellIds: ["a"],
      reason: "result_cleared",
    })
    expect(out.deleteSnapshots).toEqual({ cellIds: ["a"] })
  })

  it("view editor deletes any marker-less snapshot idempotently", () => {
    // Given a run cell that never ran
    const parts = partsOf([cell("a", "SELECT 1")])

    // When an agent asks for the editor-only view
    const out = setCellDimensionsTransition(parts, BUFFER_ID, "a", {
      view: "editor",
      resultStatus: "missing",
    })

    // Then the cells are untouched while the run and snapshot cleanup are still requested
    expect(out.parts.cells).toBe(parts.cells)
    expect(out.result).toEqual({ view: "editor", mode: null })
    expect(out.cancelRuns).toEqual({
      cellIds: ["a"],
      reason: "result_cleared",
    })
    expect(out.deleteSnapshots).toEqual({ cellIds: ["a"] })
  })

  it("rejects a view outside the wire enum", () => {
    // Given a plain cell
    const parts = partsOf([cell("a")])

    // When an agent sends a forged view value
    const apply = () =>
      setCellDimensionsTransition(parts, BUFFER_ID, "a", {
        view: "<forged>" as never,
      })

    // Then the transition rejects it
    expect(apply).toThrow(/view must be editor, result, or editor_result/)
  })

  it("rejects heights above the ceiling", () => {
    // Given a draw cell
    const chart = cell("a", "SELECT 1", { mode: "draw" })

    // When an agent asks for a result height above the ceiling
    const apply = () =>
      setCellDimensionsTransition(partsOf([chart]), BUFFER_ID, "a", {
        resultHeight: 2401,
      })

    // Then the transition rejects it
    expect(apply).toThrow(/at most 2400px/)
  })

  it("rejects chart result heights below the visual minimum", () => {
    // Given a draw cell
    const chart = cell("a", "SELECT 1", { mode: "draw" })

    // When an agent asks for a result height below the chart minimum
    const apply = () =>
      setCellDimensionsTransition(partsOf([chart]), BUFFER_ID, "a", {
        resultHeight: 100,
      })

    // Then the transition rejects it
    expect(apply).toThrow(/at least 296px/)
  })

  it("uses the mounted missing-result state for the grid height", () => {
    // Given a cell that ran before, placed at a split-view height in the grid
    const pending = cell("a", "SELECT 1", {
      lastRunStatus: "success",
      paneView: "editor_result",
    })

    // When the transition runs with the mounted status saying the result is missing
    const out = setCellDimensionsTransition(
      partsOf([pending], {
        settings: {
          layoutMode: "grid",
          layout: [{ i: "a", x: 0, y: 0, w: 12, h: 19 }],
        },
      }),
      BUFFER_ID,
      "a",
      { resultStatus: "missing" },
    )

    // Then the cell reports editor and the grid row shrinks to the editor alone
    expect(out.result).toEqual({ view: "editor", mode: null })
    expect(out.parts.settings.layout?.[0].h).toBe(5)
  })

  it("reserves the result area while the snapshot is still loading", () => {
    // Given the same pending cell, but with a live status that says the
    // snapshot has not been proven missing yet
    const pending = cell("a", "SELECT 1", {
      lastRunStatus: "success",
      paneView: "editor_result",
    })

    // When the transition runs while the snapshot is still unrequested
    const out = setCellDimensionsTransition(
      partsOf([pending], {
        settings: {
          layoutMode: "grid",
          layout: [{ i: "a", x: 0, y: 0, w: 12, h: 5 }],
        },
      }),
      BUFFER_ID,
      "a",
      { resultStatus: "unrequested" },
    )

    // Then the grid box keeps the reserved-result footprint
    expect(out.parts.settings.layout?.[0].h).toBe(19)
  })

  it("persists the pane preference but reports editor while result is missing", () => {
    // Given a cell that ran before whose result is missing
    const pending = cell("a", "SELECT 1", {
      lastRunStatus: "success",
      paneView: "editor_result",
    })

    // When an agent asks for the result-only view
    const out = setCellDimensionsTransition(
      partsOf([pending]),
      BUFFER_ID,
      "a",
      { view: "result", resultStatus: "missing" },
    )

    // Then the preference is stored while the reported view stays editor
    expect(out.parts.cells[0].paneView).toBe("result")
    expect(out.result).toEqual({ view: "editor", mode: null })
  })
})

describe("setCellLayoutTransition", () => {
  const chart = cell("a", "SELECT 1", {
    mode: "draw",
    paneView: "editor_result",
  })

  it("returns the stored view after a position change", () => {
    // Given a split-view draw cell placed in the grid
    const parts = partsOf([chart], {
      settings: {
        layoutMode: "grid",
        layout: [{ i: "a", x: 0, y: 0, w: 6, h: 10 }],
      },
    })

    // When an agent narrows the cell
    const out = setCellLayoutTransition(parts, BUFFER_ID, "a", {
      x: 0,
      y: 0,
      w: 4,
      resultStatus: "missing",
    })

    // Then the new placement comes back with the stored view and mode
    expect(out.result).toEqual({
      grid: { x: 0, y: 0, w: 4 },
      view: "editor_result",
      mode: "draw",
    })
  })

  it("rejects placement that extends beyond the grid", () => {
    // Given a grid-mode notebook
    const parts = partsOf([chart], { settings: { layoutMode: "grid" } })

    // When an agent places the cell past the last column
    const apply = () =>
      setCellLayoutTransition(parts, BUFFER_ID, "a", {
        x: 11,
        y: 0,
        w: 2,
        resultStatus: "unrequested",
      })

    // Then the transition rejects it
    expect(apply).toThrow(NotebookToolError)
  })
})

describe("applyNotebookStateTransition", () => {
  it("keeps the notebook in Preview and Fullscreen", () => {
    // Given a notebook shown in Preview and Fullscreen
    const parts = partsOf([cell("a"), cell("b")], {
      notebookMode: "preview",
      fullscreen: true,
    })

    // When an agent replaces the cells with a full-state apply
    const out = applyNotebookStateTransition(
      parts,
      { cells: [{ id: "a", value: "SELECT 2" }] },
      unrequested,
    )

    // Then the notebook stays as the user shows it
    expect(out.parts.notebookMode).toBe("preview")
    expect(out.parts.fullscreen).toBe(true)
  })

  it("carries every dropped cell in cleanup.cellIds for post-commit removal", () => {
    // Given a three-cell notebook
    const parts = partsOf([cell("a"), cell("b"), cell("c")])
    // When a full-state apply keeps only "a"
    const out = applyNotebookStateTransition(
      parts,
      {
        cells: [{ id: "a", preserveValue: true }],
      },
      unrequested,
    )
    // Then the two dropped cells travel in cleanup so the shell can drop their
    // snapshots/layouts after it commits, and the diff names them deleted
    expect(out.cleanup?.cellIds).toEqual(["b", "c"])
    expect(out.result.applied.deleted).toEqual(["b", "c"])
  })

  it("keeps a released cell's snapshot on a value change — hydration reconciles it", () => {
    // Given a released run cell (history only, result on disk) and a sibling
    const parts = partsOf([
      cell("a", "SELECT 1", { lastRunStatus: "success" }),
      cell("b", "SELECT 2"),
    ])
    // When an apply rewrites "a" and keeps "b"
    const out = applyNotebookStateTransition(
      parts,
      {
        cells: [
          { id: "a", value: "SELECT 99" },
          { id: "b", preserveValue: true },
        ],
      },
      unrequested,
    )
    // Then no snapshot deletion is requested — hydration reconciles the
    // persisted results by statement content on the next load
    expect(out.deleteSnapshots).toBeUndefined()
    expect(out.cleanup?.cellIds).toEqual([])
  })

  it("flags a live result that loses every statement in deleteSnapshots", () => {
    // Given a mounted run cell whose in-memory result matches its SQL
    const parts = partsOf([
      cell("a", "SELECT 1", {
        result: {
          results: [
            {
              type: "dql",
              query: "SELECT 1",
              columns: [{ name: "x", type: "INT" }],
              dataset: [[1]],
              count: 1,
            },
          ],
          activeResultIndex: 0,
          timestamp: 0,
        },
      }),
    ])
    // When an apply rewrites the SQL so no statement survives
    const out = applyNotebookStateTransition(
      parts,
      {
        cells: [{ id: "a", value: "SELECT 99" }],
      },
      unrequested,
    )
    // Then the frame collapses and the snapshot deletion is requested, so
    // disk agrees with the collapsed cell on every later reload
    expect(out.parts.cells[0].result).toBeNull()
    expect(out.cancelRuns?.cellIds).toEqual(["a"])
    expect(out.deleteSnapshots?.cellIds).toEqual(["a"])
  })

  it("cancels a result-less cell run when apply requests editor-only", () => {
    // Given a run cell with no persisted result, since headless execution keeps no running placeholder
    const parts = partsOf([cell("a", "SELECT 1")])

    // When an apply requests the editor-only view
    const out = applyNotebookStateTransition(
      parts,
      {
        cells: [{ id: "a", preserveValue: true, view: "editor" }],
      },
      unrequested,
    )

    // Then the run is cancelled and the snapshot is flagged for deletion
    expect(out.cancelRuns?.cellIds).toEqual(["a"])
    expect(out.deleteSnapshots?.cellIds).toEqual(["a"])
  })

  it("carries surviving statements' results through an apply rewrite", () => {
    // Given a mounted two-statement cell with both results in memory
    const dql = (query: string) => ({
      type: "dql" as const,
      query,
      columns: [{ name: "x", type: "INT" }],
      dataset: [[1]],
      count: 1,
    })
    const parts = partsOf([
      cell("a", "SELECT 1; SELECT 2", {
        result: {
          results: [dql("SELECT 1"), dql("SELECT 2")],
          activeResultIndex: 0,
          timestamp: 0,
        },
      }),
    ])
    // When an apply edits only the second statement
    const out = applyNotebookStateTransition(
      parts,
      {
        cells: [{ id: "a", value: "SELECT 1; SELECT 99" }],
      },
      unrequested,
    )
    // Then the unchanged statement keeps its result and nothing is deleted
    expect(out.parts.cells[0].result?.results).toEqual([dql("SELECT 1")])
    expect(out.deleteSnapshots).toBeUndefined()
  })

  it("omits deleteSnapshots when no run cell's value changed", () => {
    // Given a run cell whose value the apply preserves
    const parts = partsOf([cell("a", "SELECT 1", { lastRunStatus: "success" })])
    // When the apply keeps it verbatim
    const out = applyNotebookStateTransition(
      parts,
      {
        cells: [{ id: "a", preserveValue: true }],
      },
      unrequested,
    )
    // Then no snapshot deletion is requested
    expect(out.deleteSnapshots).toBeUndefined()
  })

  it("returns the applied diff nested under { applied: { added, updated, deleted } }", () => {
    // Given a one-cell notebook
    const parts = partsOf([cell("a", "SELECT 1")])
    // When an apply updates "a" and adds a brand-new cell
    const out = applyNotebookStateTransition(
      parts,
      {
        cells: [{ id: "a", value: "SELECT 2" }, { value: "SELECT 3" }],
      },
      unrequested,
    )
    // Then the dispatch layer gets the three diff arrays and the cleared list;
    // the variables diff rides on the transition for the commit
    expect(Object.keys(out.result)).toEqual(["applied", "resultsCleared"])
    expect(out.variables).toEqual({
      changed: [],
      redefined: [],
      timeRangeChanged: false,
    })
    expect(Array.isArray(out.result.applied.added)).toBe(true)
    expect(Array.isArray(out.result.applied.updated)).toBe(true)
    expect(Array.isArray(out.result.applied.deleted)).toBe(true)
    expect(out.result.applied.added).toHaveLength(1)
    expect(out.result.applied.deleted).toHaveLength(0)
    expect(out.result.resultsCleared).toEqual([])
  })

  describe("resultsCleared", () => {
    const heldResult = (queries: string[]) => ({
      results: queries.map((query) => ({
        type: "dql" as const,
        query,
        columns: [{ name: "x", type: "INT" }],
        dataset: [[1]],
        count: 1,
      })),
      activeResultIndex: 0,
      timestamp: 0,
    })

    it("lists a cell whose rewrite keeps no statement", () => {
      // Given a cell holding the result of two statements
      const parts = partsOf([
        cell("a", "SELECT 1;\nSELECT 2", {
          result: heldResult(["SELECT 1", "SELECT 2"]),
        }),
      ])

      // When an apply rewrites both statements
      const out = applyNotebookStateTransition(
        parts,
        {
          cells: [{ id: "a", value: "SELECT 3;\nSELECT 4" }],
        },
        unrequested,
      )

      // Then the cell is reported as cleared
      expect(out.result.resultsCleared).toEqual(["a"])
    })

    it("does not list a cell whose rewrite keeps one statement", () => {
      // Given a cell holding the result of two statements
      const parts = partsOf([
        cell("a", "SELECT 1;\nSELECT 2", {
          result: heldResult(["SELECT 1", "SELECT 2"]),
        }),
      ])

      // When an apply rewrites only the second statement
      const out = applyNotebookStateTransition(
        parts,
        {
          cells: [{ id: "a", value: "SELECT 1;\nSELECT 4" }],
        },
        unrequested,
      )

      // Then the cell keeps a result and is not reported
      expect(out.result.resultsCleared).toEqual([])
    })

    it("lists a cell that view:'editor' discards", () => {
      // Given a cell with a result
      const parts = partsOf([
        cell("a", "SELECT 1", { result: heldResult(["SELECT 1"]) }),
      ])

      // When an apply hides its result pane
      const out = applyNotebookStateTransition(
        parts,
        {
          cells: [{ id: "a", preserveValue: true, mode: null, view: "editor" }],
        },
        unrequested,
      )

      // Then the cell is reported as cleared
      expect(out.result.resultsCleared).toEqual(["a"])
    })

    it("adds the cells whose stored snapshot the shell found outdated, once each", () => {
      // Given an apply that clears the held result of "a"
      const parts = partsOf([
        cell("a", "SELECT 1", { result: heldResult(["SELECT 1"]) }),
        cell("b", "SELECT 2"),
      ])
      const out = applyNotebookStateTransition(
        parts,
        {
          cells: [
            { id: "a", value: "SELECT 3" },
            { id: "b", value: "SELECT 4" },
          ],
        },
        unrequested,
      )

      // When the shell reports the snapshot-only results it found outdated
      const result = out.withSnapshotsCleared?.(["a", "b"])

      // Then both cells are listed, without a duplicate
      expect(result?.resultsCleared).toEqual(["a", "b"])
    })
  })

  it("revalidates focusedCellId: drops a focus whose cell the apply removed", () => {
    // Given the focused cell is about to be replaced wholesale
    const parts = partsOf([cell("a")], { focusedCellId: "a" })
    // When a full-state apply drops it
    const out = applyNotebookStateTransition(
      parts,
      {
        cells: [{ value: "SELECT 2" }],
      },
      unrequested,
    )
    // Then no ghost focus target survives for the next mount's scroll
    expect(out.parts.focusedCellId).toBeNull()
  })

  it("revalidates focusedCellId: keeps a focus whose cell survives the apply", () => {
    // Given a focused cell that the apply preserves
    const parts = partsOf([cell("a"), cell("b")], { focusedCellId: "a" })
    // When the apply keeps "a"
    const out = applyNotebookStateTransition(
      parts,
      {
        cells: [
          { id: "a", preserveValue: true },
          { id: "b", preserveValue: true },
        ],
      },
      unrequested,
    )
    // Then the focus is left untouched
    expect(out.parts.focusedCellId).toBe("a")
  })

  it("does no freshness checking: it takes (parts, request, resultStatusOf), no read-seq", () => {
    // Given freshness is gated once at the dispatch layer, never inside a transition,
    // so a seq parameter here would let staleness leak into the pure layer
    // When the transition's parameter count is read
    const parameterCount = applyNotebookStateTransition.length

    // Then the third parameter is a per-cell status reader from the controller, not a freshness token
    expect(parameterCount).toBe(3)
  })

  it("does no freshness checking: re-applying its own output never staleness-throws", () => {
    // Given an apply has already run
    const parts = partsOf([cell("a", "SELECT 1")])
    const request = { cells: [{ id: "a", value: "SELECT 2" }] }
    const once = applyNotebookStateTransition(parts, request, unrequested)
    // When the same request runs again against the already-applied parts
    // Then the transition applies unconditionally rather than rejecting as stale
    expect(() =>
      applyNotebookStateTransition(once.parts, request, unrequested),
    ).not.toThrow()
  })
})

describe("deleteCellTransition", () => {
  it("carries the deleted cell in cleanup and clears it from focus and maximize", () => {
    // Given a two-cell notebook with the doomed cell focused and maximized
    const parts = partsOf([cell("a"), cell("b")], {
      focusedCellId: "b",
      maximizedCellId: "b",
    })
    // When "b" is deleted
    const out = deleteCellTransition(parts, BUFFER_ID, "b")
    // Then its snapshot/layout is queued for cleanup and no dangling id remains,
    // and no notification aims at the now-gone cell
    expect(out.cleanup?.cellIds).toEqual(["b"])
    expect(out.parts.focusedCellId).toBeNull()
    expect(out.parts.maximizedCellId).toBeNull()
    expect(out.touchedCellId).toBeUndefined()
  })

  it("throws last_cell rather than emptying the notebook", () => {
    // Given a single-cell notebook
    const parts = partsOf([cell("a")])
    // When a delete of the only cell is attempted
    // Then it throws the typed error the agent needs to re-sync
    expect(() => deleteCellTransition(parts, BUFFER_ID, "a")).toThrow(
      NotebookToolError,
    )
  })
})

describe("setCellModeTransition", () => {
  it("asks the shell to cancel the cell's run when it enters draw mode", () => {
    // Given a run-mode cell (a run may be in flight)
    const parts = partsOf([cell("a", "select 1")])
    // When the cell switches to draw
    const out = setCellModeTransition(parts, BUFFER_ID, "a", "draw")
    // Then the shell is told to abort its in-flight run — the chart engine
    // owns the cell's result from here
    expect(out.cancelRuns?.cellIds).toEqual(["a"])
  })

  it("does not cancel runs when leaving draw mode or staying in it", () => {
    // Given a draw-mode cell
    const parts = partsOf([cell("a", "select 1", { mode: "draw" })])
    // When it switches back to run, or is re-set to draw
    const toRun = setCellModeTransition(parts, BUFFER_ID, "a", "run")
    const stillDraw = setCellModeTransition(parts, BUFFER_ID, "a", "draw")
    // Then neither carries a cancel request
    expect(toRun.cancelRuns).toBeUndefined()
    expect(toRun.parts.cells[0].mode).toBeUndefined()
    expect(stillDraw.cancelRuns).toBeUndefined()
  })

  it("ends a transferred chart's deferred first draw when it leaves draw mode", () => {
    // Given a chart transferred from the editor, still waiting to draw
    const parts = partsOf([
      cell("a", "select 1", { mode: "draw", deferInitialDraw: true }),
    ])
    // When it switches to run and back to draw
    const toRun = setCellModeTransition(parts, BUFFER_ID, "a", "run")
    const back = setCellModeTransition(toRun.parts, BUFFER_ID, "a", "draw")
    // Then it draws like any chart instead of waiting again
    expect(toRun.parts.cells[0].deferInitialDraw).toBeUndefined()
    expect(back.parts.cells[0].deferInitialDraw).toBeUndefined()
  })

  it.each(["draw", "run"] as const)(
    "rejects mode %s on a markdown cell with a typed error",
    (mode) => {
      // Given a markdown cell whose prose happens to parse as SQL
      const parts = partsOf([cell("m", "SELECT 1", { type: "markdown" })])
      // When a mode is requested
      const apply = () => setCellModeTransition(parts, BUFFER_ID, "m", mode)
      // Then the transition refuses and the cell keeps no mode
      expect(apply).toThrowError(NotebookToolError)
      expect(apply).toThrowError(/Markdown cells have no run or draw mode/)
      expect(parts.cells[0].mode).toBeUndefined()
      expect(parts.cells[0].bottomHeight).toBeUndefined()
    },
  )
})

describe("transition validation guards", () => {
  const overLineLimit = Array(MAX_CELL_LINES + 1)
    .fill("x")
    .join("\n")
  const fullNotebook = (): NotebookCell[] =>
    Array.from({ length: MAX_NOTEBOOK_CELLS }, (_, i) => cell(`c${i}`))

  const codeOf = (fn: () => unknown): string | undefined => {
    try {
      fn()
    } catch (e) {
      return e instanceof NotebookToolError ? e.code : "not-a-tool-error"
    }
    return undefined
  }

  it("addCell throws cell_limit at the cap", () => {
    expect(
      codeOf(() =>
        addCellTransition(partsOf(fullNotebook()), BUFFER_ID, {
          id: "x",
          value: "SELECT 1",
        }),
      ),
    ).toBe("cell_limit")
  })

  it("addCell throws cell_too_large for an oversized SQL value", () => {
    expect(
      codeOf(() =>
        addCellTransition(partsOf([]), BUFFER_ID, {
          id: "x",
          value: overLineLimit,
        }),
      ),
    ).toBe("cell_too_large")
  })

  it("addCell exempts markdown from the line limit", () => {
    expect(
      codeOf(() =>
        addCellTransition(partsOf([]), BUFFER_ID, {
          id: "x",
          value: overLineLimit,
          type: "markdown",
        }),
      ),
    ).toBeUndefined()
  })

  it("updateCell throws cell_too_large for an oversized SQL cell", () => {
    expect(
      codeOf(() =>
        updateCellTransition(partsOf([cell("a", "SELECT 1")]), BUFFER_ID, "a", {
          value: overLineLimit,
        }),
      ),
    ).toBe("cell_too_large")
  })

  it("updateCell exempts a markdown cell from the line limit", () => {
    expect(
      codeOf(() =>
        updateCellTransition(
          partsOf([cell("a", "# md", { type: "markdown" })]),
          BUFFER_ID,
          "a",
          { value: overLineLimit },
        ),
      ),
    ).toBeUndefined()
  })

  it("updateCell throws unknown_cell for a missing id", () => {
    expect(
      codeOf(() =>
        updateCellTransition(partsOf([cell("a")]), BUFFER_ID, "nope", {
          value: "SELECT 1",
        }),
      ),
    ).toBe("unknown_cell")
  })

  it("updateCell stamps topHeight from a changed SQL value", () => {
    // Given a three-line SQL edit to a plain cell
    const value = "SELECT 1\nFROM trades\nLIMIT 10"
    const out = updateCellTransition(partsOf([cell("a")]), BUFFER_ID, "a", {
      value,
    })

    // Then the patched cell carries the stamped editor height
    expect(out.parts.cells[0].topHeight).toBe(topHeightForSql(value))
  })

  it("updateCell leaves a user-resized topHeight pinned on value edits", () => {
    // Given a cell the user resized to a hard cap
    const resized = cell("a", "SELECT 1", { topHeight: 300, topResized: true })

    // When its SQL changes
    const out = updateCellTransition(partsOf([resized]), BUFFER_ID, "a", {
      value: "SELECT 2",
    })

    // Then the user's height stays
    expect(out.parts.cells[0].topHeight).toBe(300)
  })

  it("updateCell does not stamp topHeight on markdown value edits", () => {
    // Given a markdown cell edit (markdown heights are measured, not stamped)
    const md = cell("a", "# one", { type: "markdown" })
    const out = updateCellTransition(partsOf([md]), BUFFER_ID, "a", {
      value: "# one\ntwo\nthree",
    })

    // Then no height is stamped
    expect(out.parts.cells[0].topHeight).toBeUndefined()
  })

  const dqlOf = (query: string) => ({
    type: "dql" as const,
    query,
    columns: [{ name: "x", type: "INT" }],
    dataset: [[1]],
    count: 1,
  })

  it("updateCell carries surviving statements' results across a value edit", () => {
    // Given a mounted two-statement cell with both results in memory
    const ran = cell("a", "SELECT 1; SELECT 2", {
      result: {
        results: [dqlOf("SELECT 1"), dqlOf("SELECT 2")],
        activeResultIndex: 0,
        timestamp: 0,
      },
    })

    // When update_cell edits only the second statement
    const out = updateCellTransition(partsOf([ran]), BUFFER_ID, "a", {
      value: "SELECT 1; SELECT 99",
    })

    // Then the unchanged statement keeps its result, nothing is deleted
    expect(out.parts.cells[0].result?.results).toEqual([dqlOf("SELECT 1")])
    expect(out.deleteSnapshots).toBeUndefined()
  })

  it("updateCell collapses the frame and flags the snapshot when nothing survives", () => {
    // Given a mounted cell whose only statement is rewritten
    const ran = cell("a", "SELECT 1", {
      result: {
        results: [dqlOf("SELECT 1")],
        activeResultIndex: 0,
        timestamp: 0,
      },
    })

    // When update_cell replaces the SQL wholesale
    const out = updateCellTransition(partsOf([ran]), BUFFER_ID, "a", {
      value: "SELECT 99",
    })

    // Then the frame collapses, history carries, and the snapshot is flagged
    expect(out.parts.cells[0].result).toBeNull()
    expect(out.parts.cells[0].lastRunStatus).toBe("success")
    expect(out.deleteSnapshots?.cellIds).toEqual(["a"])
  })

  it("updateCell keeps a released cell's snapshot on a value edit", () => {
    // Given a released cell: run history only, results on disk
    const released = cell("a", "SELECT 1", { lastRunStatus: "success" })

    // When update_cell edits the SQL
    const out = updateCellTransition(partsOf([released]), BUFFER_ID, "a", {
      value: "SELECT 99",
    })

    // Then no snapshot deletion is requested — hydration reconciles it
    expect(out.deleteSnapshots).toBeUndefined()
    expect(out.parts.cells[0].lastRunStatus).toBe("success")
  })

  it("deleteCell throws unknown_cell for a missing id", () => {
    expect(
      codeOf(() =>
        deleteCellTransition(
          partsOf([cell("a"), cell("b")]),
          BUFFER_ID,
          "nope",
        ),
      ),
    ).toBe("unknown_cell")
  })

  it("duplicateCell throws cell_limit at the cap", () => {
    expect(
      codeOf(() =>
        duplicateCellTransition(
          partsOf(fullNotebook()),
          BUFFER_ID,
          "c0",
          "new",
        ),
      ),
    ).toBe("cell_limit")
  })

  it("duplicateCell throws unknown_cell before the limit check", () => {
    expect(
      codeOf(() =>
        duplicateCellTransition(
          partsOf(fullNotebook()),
          BUFFER_ID,
          "nope",
          "new",
        ),
      ),
    ).toBe("unknown_cell")
  })
})

describe("applyNotebookStateTransition — variables diff", () => {
  const list = (query: string) => ({
    name: "pair",
    kind: "list" as const,
    source: { type: "query" as const, query },
    sort: "none" as const,
    multi: true,
    includeAll: true,
    all: { mode: "list" as const },
    selected: "all" as const,
  })

  it("names the changed and redefined variables and a changed time range", () => {
    // Given a notebook with one query list and a time range
    const parts = partsOf([cell("a")], {
      settings: {
        variables: [
          { name: "venue", kind: "text", value: "'LSE'" },
          list("SELECT symbol FROM t"),
        ],
        timeRange: { from: "now-1h", to: "now" },
      },
    })

    // When the agent rewrites the list query, keeps the text and moves the range
    const out = applyNotebookStateTransition(
      parts,
      {
        variables: [
          { name: "venue", kind: "text", value: "'LSE'" },
          list("SELECT DISTINCT symbol FROM t"),
        ],
        timeRange: { from: "now-1d", to: "now" },
        cells: [{ id: "a", preserveValue: true }],
      },
      unrequested,
    )

    // Then only the list counts as changed and redefined, and the range moved
    expect(out.variables).toEqual({
      changed: ["pair"],
      redefined: ["pair"],
      timeRangeChanged: true,
    })
    // The diff drives the commit; the agent-facing result does not carry it
    expect(Object.keys(out.result)).toEqual(["applied", "resultsCleared"])
  })

  it("reports no change when variables and time range are preserved", () => {
    // Given a notebook with a variable
    const parts = partsOf([cell("a")], {
      settings: { variables: [{ name: "x", kind: "expression", value: "1" }] },
    })

    // When the apply leaves them alone
    const out = applyNotebookStateTransition(
      parts,
      {
        cells: [{ id: "a", preserveValue: true }],
      },
      unrequested,
    )

    // Then nothing needs a refetch
    expect(out.variables).toEqual({
      changed: [],
      redefined: [],
      timeRangeChanged: false,
    })
  })
})

describe("pasteCellsTransition", () => {
  const pasted = (id: string, gridWidth?: number) => ({
    cell: cell(id, `SELECT '${id}'`),
    gridWidth,
  })

  it("inserts the cells after the anchor and leaves the maximized view", () => {
    // Given a notebook with a maximized cell
    const parts = partsOf([cell("a"), cell("b")], { maximizedCellId: "a" })

    // When two cells are pasted after "a"
    const out = pasteCellsTransition(parts, BUFFER_ID, {
      afterCellId: "a",
      cells: [pasted("p1"), pasted("p2")],
    })

    // Then they sit between "a" and "b" in order, and every cell is visible
    expect(out.parts.cells.map((c) => c.id)).toEqual(["a", "p1", "p2", "b"])
    expect(out.parts.cells.map((c) => c.position)).toEqual([0, 1, 2, 3])
    expect(out.parts.maximizedCellId).toBeNull()
    expect(out.result).toEqual(["p1", "p2"])
  })

  it("leaves the destination's variables and settings unchanged", () => {
    const parts = partsOf([cell("a")], {
      settings: {
        variables: [
          { name: "from", kind: "expression", value: "'2024-01-01'" },
        ],
      },
    })
    const out = pasteCellsTransition(parts, BUFFER_ID, {
      cells: [{ cell: cell("p1", "SELECT @from, @missing") }],
    })
    expect(out.parts.settings).toBe(parts.settings)
    expect(out.parts.cells[1].value).toBe("SELECT @from, @missing")
  })

  it.each([
    ["alone in the right half", [{ i: "t", x: 6, y: 0, w: 6, h: 30 }]],
    [
      "next to a left neighbour",
      [
        { i: "l", x: 0, y: 0, w: 6, h: 30 },
        { i: "t", x: 6, y: 0, w: 6, h: 30 },
      ],
    ],
  ])("drops a wide pasted cell below a target %s", (_, layout) => {
    // Given a grid target in the right half
    const parts = partsOf(
      layout.map((item) => cell(item.i)),
      { settings: { layoutMode: "grid", layout } },
    )

    // When a cell copied at width 8, too wide for the target's column, is
    // pasted below it
    const out = pasteCellsTransition(parts, BUFFER_ID, {
      afterCellId: "t",
      cells: [pasted("p1", 8)],
    })

    // Then the target keeps its place and the pasted cell renders below it
    const rendered = renderedLayout(out.parts)
    expect(rendered.get("t")?.y).toBe(0)
    expect(rendered.get("p1")).toMatchObject({
      y: 30,
      w: 8,
      x: 4,
    })
  })

  it("places a grid cell at the bottom when it follows no cell", () => {
    // Given a grid whose last cell in list order sits at the top
    const parts = partsOf([cell("a"), cell("b")], {
      settings: {
        layoutMode: "grid",
        layout: [
          { i: "a", x: 0, y: 30, w: 12, h: 30 },
          { i: "b", x: 0, y: 0, w: 6, h: 30 },
        ],
      },
    })

    // When a cell copied at width 6 is pasted with no cell selected
    const out = pasteCellsTransition(parts, BUFFER_ID, {
      cells: [pasted("p1", 6)],
    })

    // Then it goes below the lowest cell, not below the last one in the list
    expect(out.parts.settings.layout).toContainEqual({
      i: "p1",
      x: 0,
      y: 60,
      w: 6,
      h: 1,
    })
    expect(out.parts.cells.map((c) => c.id)).toEqual(["a", "b", "p1"])
  })

  it("leaves an unsaved grid layout to follow the cell order", () => {
    // Given a grid notebook that has never saved a layout
    const parts = partsOf([cell("a"), cell("b")], {
      settings: { layoutMode: "grid" },
    })

    // When a cell is pasted after "a"
    const out = pasteCellsTransition(parts, BUFFER_ID, {
      afterCellId: "a",
      cells: [pasted("p1", 6)],
    })

    // Then no layout is written, so the default layout keeps the order a, p1, b
    expect(out.parts.settings.layout).toBeUndefined()
    expect(out.parts.cells.map((c) => c.id)).toEqual(["a", "p1", "b"])
  })

  it("rejects a paste that crosses the cell limit", () => {
    // Given a notebook one cell below the limit
    const cells = Array.from({ length: MAX_NOTEBOOK_CELLS - 1 }, (_, i) =>
      cell(`c${i}`),
    )

    // When two cells are pasted
    const paste = () =>
      pasteCellsTransition(partsOf(cells), BUFFER_ID, {
        cells: [pasted("p1"), pasted("p2")],
      })

    // Then the notebook refuses them
    expect(paste).toThrow(NotebookToolError)
  })
})

describe("detachCellsTransition and attachCellsTransition", () => {
  it("brings a detached cell back to its place, grid position and run history", () => {
    // Given a ran cell between two others in a saved grid
    const ran = cell("b", "SELECT 1", {
      lastRunStatus: "success",
      result: { results: [], activeResultIndex: 0, timestamp: 1 },
    })
    const parts = partsOf([cell("a"), ran, cell("c")], {
      settings: {
        layoutMode: "grid",
        layout: [
          { i: "a", x: 0, y: 0, w: 12, h: 10 },
          { i: "b", x: 0, y: 10, w: 6, h: 10 },
          { i: "c", x: 6, y: 10, w: 6, h: 10 },
        ],
      },
    })

    // When "b" is detached and attached back
    const detached = detachCellsTransition(parts, BUFFER_ID, {
      cellIds: ["b"],
    })
    const attached = attachCellsTransition(detached.parts, BUFFER_ID, {
      placements: detached.result,
    })

    // Then its run stops but its stored results stay, and it returns in
    // place with its run history and without its in-memory rows
    expect(detached.cancelRuns).toEqual({
      cellIds: ["b"],
      reason: "cell_deleted",
    })
    expect(detached.cleanup).toBeUndefined()
    expect(attached.parts.cells.map((c) => c.id)).toEqual(["a", "b", "c"])
    expect(attached.parts.cells[1]).toMatchObject({
      id: "b",
      position: 1,
      lastRunStatus: "success",
    })
    expect(attached.parts.cells[1]).not.toHaveProperty("result")
    expect(attached.parts.settings.layout).toContainEqual({
      i: "b",
      x: 0,
      y: 10,
      w: 6,
      h: 10,
    })
  })

  it("falls back to the recorded index when the previous cell is gone", () => {
    // Given "c" detached from after "b", and "b" later removed
    const detached = detachCellsTransition(
      partsOf([cell("a"), cell("b"), cell("c"), cell("d")]),
      BUFFER_ID,
      { cellIds: ["c"] },
    )
    const withoutB = detachCellsTransition(detached.parts, BUFFER_ID, {
      cellIds: ["b"],
    })

    // When "c" is attached back
    const attached = attachCellsTransition(withoutB.parts, BUFFER_ID, {
      placements: detached.result,
    })

    // Then it takes its old index in the shorter list
    expect(attached.parts.cells.map((c) => c.id)).toEqual(["a", "d", "c"])
  })

  it("keeps the only cell", () => {
    expect(() =>
      detachCellsTransition(partsOf([cell("a")]), BUFFER_ID, {
        cellIds: ["a"],
      }),
    ).toThrow(NotebookToolError)
  })
})

describe("arrangeCellsTransition", () => {
  it("puts back the grid positions of the cells that are still there", () => {
    // Given a grid where "b" moved, and "gone" left the notebook since
    const parts = partsOf([cell("a"), cell("b")], {
      settings: {
        layoutMode: "grid",
        layout: [
          { i: "a", x: 0, y: 0, w: 6, h: 10 },
          { i: "b", x: 0, y: 10, w: 12, h: 10 },
        ],
      },
    })

    // When the arrangement from before the move is restored
    const out = arrangeCellsTransition(parts, BUFFER_ID, {
      layout: {
        items: [
          { i: "a", x: 0, y: 0, w: 6, h: 10 },
          { i: "b", x: 6, y: 0, w: 6, h: 10 },
          { i: "gone", x: 0, y: 10, w: 12, h: 10 },
        ],
        cellIds: ["a", "b", "gone"],
      },
    })

    // Then "b" is back beside "a", and no item comes back for "gone"
    expect(out.parts.settings.layout).toEqual([
      { i: "a", x: 0, y: 0, w: 6, h: 10 },
      { i: "b", x: 6, y: 0, w: 6, h: 10 },
    ])
  })

  it("puts back a layout that was never saved", () => {
    // Given a grid whose first resize saved a layout
    const parts = partsOf([cell("a")], {
      settings: {
        layoutMode: "grid",
        layout: [{ i: "a", x: 0, y: 0, w: 6, h: 10 }],
      },
    })

    // When the arrangement from before the resize is restored
    const out = arrangeCellsTransition(parts, BUFFER_ID, {
      layout: { items: [], cellIds: ["a"] },
    })

    // Then the layout is unsaved again and follows the cell order
    expect(out.parts.settings.layout).toEqual([])
  })

  it("keeps the grid item of a cell added since the layout was read", () => {
    // Given "c" dragged beside "b", then "p" pasted below "a" at half width
    const parts = partsOf([cell("a"), cell("p"), cell("b"), cell("c")], {
      settings: {
        layoutMode: "grid",
        layout: [
          { i: "a", x: 0, y: 0, w: 6, h: 30 },
          { i: "b", x: 6, y: 0, w: 6, h: 30 },
          { i: "c", x: 6, y: 30, w: 6, h: 30 },
          { i: "p", x: 0, y: 1, w: 6, h: 30 },
        ],
      },
    })

    // When the layout from before the drag, read before "p" existed, is
    // restored
    const out = arrangeCellsTransition(parts, BUFFER_ID, {
      layout: {
        items: [
          { i: "a", x: 0, y: 0, w: 6, h: 30 },
          { i: "b", x: 6, y: 0, w: 6, h: 30 },
          { i: "c", x: 0, y: 30, w: 12, h: 30 },
        ],
        cellIds: ["a", "b", "c"],
      },
    })

    // Then "c" is back at the full width, and "p" stays below "a" at half
    // width, above "c"
    expect(out.parts.settings.layout).toEqual([
      { i: "a", x: 0, y: 0, w: 6, h: 30 },
      { i: "b", x: 6, y: 0, w: 6, h: 30 },
      { i: "c", x: 0, y: 30, w: 12, h: 30 },
      { i: "p", x: 0, y: 1, w: 6, h: 30 },
    ])
    const rendered = renderedLayout(out.parts)
    expect(rendered.get("p")).toMatchObject({ x: 0, y: 30, w: 6 })
    expect(rendered.get("c")).toMatchObject({ x: 0, y: 60, w: 12 })
  })

  it("leaves without an item a cell that had none when the layout was read", () => {
    // Given "n" added in list mode, so the saved grid layout had no item for
    // it, then dragged to the top right
    const parts = partsOf([cell("a"), cell("n")], {
      settings: {
        layoutMode: "grid",
        layout: [
          { i: "a", x: 0, y: 30, w: 12, h: 30 },
          { i: "n", x: 6, y: 0, w: 6, h: 30 },
        ],
      },
    })

    // When the layout from before the drag is restored
    const out = arrangeCellsTransition(parts, BUFFER_ID, {
      layout: {
        items: [{ i: "a", x: 0, y: 0, w: 12, h: 30 }],
        cellIds: ["a", "n"],
      },
    })

    // Then "n" goes back below the saved cells at the full width
    expect(out.parts.settings.layout).toEqual([
      { i: "a", x: 0, y: 0, w: 12, h: 30 },
    ])
    expect(renderedLayout(out.parts).get("n")).toMatchObject({
      x: 0,
      y: 30,
      w: 12,
    })
  })

  it("keeps an unsaved layout unsaved when a cell was added since", () => {
    // Given a grid whose first drag saved a layout, then "p" added with
    // its own item
    const parts = partsOf([cell("a"), cell("b"), cell("p")], {
      settings: {
        layoutMode: "grid",
        layout: [
          { i: "a", x: 6, y: 0, w: 6, h: 30 },
          { i: "b", x: 0, y: 0, w: 6, h: 30 },
          { i: "p", x: 0, y: 30, w: 12, h: 1 },
        ],
      },
    })

    // When the arrangement from before the drag is restored
    const out = arrangeCellsTransition(parts, BUFFER_ID, {
      layout: { items: [], cellIds: ["a", "b"] },
    })

    // Then the layout is unsaved again, so every cell follows the cell order
    expect(out.parts.settings.layout).toEqual([])
  })

  it("keeps cells added since an order was read after the cell they follow", () => {
    // Given "a" moved below "b", then "p" and "q" added below "a"
    const parts = partsOf(["b", "a", "p", "q", "c"].map((id) => cell(id)))

    // When the order from before the move is restored
    const out = arrangeCellsTransition(parts, BUFFER_ID, {
      order: ["a", "b", "c"],
    })

    // Then "a" is back on top, still followed by "p" and "q"
    expect(out.parts.cells.map((c) => [c.id, c.position])).toEqual([
      ["a", 0],
      ["p", 1],
      ["q", 2],
      ["b", 3],
      ["c", 4],
    ])
  })

  it("refuses an order that lists a cell no longer there", () => {
    expect(() =>
      arrangeCellsTransition(partsOf([cell("a"), cell("b")]), BUFFER_ID, {
        order: ["b", "a", "c"],
      }),
    ).toThrow(NotebookToolError)
  })
})
