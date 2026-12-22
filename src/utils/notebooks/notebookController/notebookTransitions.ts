import type { PreparedNotebookVariables } from "../notebookVariableOptions"
import {
  MAX_NOTEBOOK_CELLS,
  type AutoRefresh,
  type CellLayoutItem,
  type CellMode,
  type CellPaneView,
  type CellType,
  type NotebookCell,
  type NotebookSettings,
  type NotebookMode,
} from "../../../store/notebook"
import { NotebookToolError } from "../notebookToolError"
import type { ViewParts } from "../notebookDexieView"
import { requireCellIn, requireCellWithinLineLimit } from "../notebookDexieView"
import type { ApplyNotebookStateRequest } from "./notebookController"
import { sameTimeRange } from "../../../scenes/Editor/Notebook/variables/timeRange"
import {
  changedVariableNames,
  redefinedVariableNames,
} from "../../../scenes/Editor/Notebook/variables/variableChanges"
import {
  chartAxisBoundsProblem,
  supportsVisualClick,
  type ChartConfig,
} from "../../../scenes/Editor/Notebook/CellChart/chartTypes"
import type { HighlightConfig } from "../../../components/ResultGrid/highlight/types"
import { withHighlightConfig } from "../../../scenes/Editor/Notebook/result-table/highlightConfig"
import {
  buildAppliedNotebookState,
  clearCellAutoRefresh,
  duplicateCellAt,
  insertCell,
  cellPlacementsOf,
  insertCellsAfter,
  insertCellsLayout,
  insertPlacedCells,
  reindexCells,
  type CellPlacement,
  nextGridSeedPosition,
  removeCell,
  swapCellDown,
  swapCellUp,
  upsertCellLayout,
  type CellGridPosition,
  type CellResultStatus,
} from "../../../scenes/Editor/Notebook/notebookUtils"
import {
  carriedRunError,
  carriedRunStatus,
} from "../../../scenes/Editor/Notebook/runHistory"
import {
  agentCellDimensionsPatch,
  cellGridBoundsError,
  cellHasRunOutcome,
  cellModeChangePatch,
  discardCellResult,
  computeAgentCellGridH,
  isExpectingResult,
  mergeCellChartConfig,
  agentCellPresentation,
  configuredAgentCellPresentation,
  type AgentCellPresentation,
  topHeightForSql,
  validateAgentCellDimensions,
  type AgentCellDimensions,
  type CellResultStatusReader,
} from "../../../scenes/Editor/Notebook/cellSizing"
import { type RunCancelReason } from "../../../scenes/Editor/Notebook/runCancellation"
import { reconcileCellResultForValue } from "../../../scenes/Editor/Notebook/statementIdentity"
import type {
  Arrangement,
  LayoutSnapshot,
} from "../../../scenes/Editor/Notebook/undo/cellArrangement"

// The single home for every notebook mutation's behavior. Each transition is a
// pure function `(parts, ...) → { parts, result, ... }` that validates its op
// (throwing typed NotebookToolError) and returns the next document parts. Both
// the mounted (React) and unmounted (Dexie) shells run these same functions, so
// a behavior change can never land on one surface and not the other.
//
// Side effects are returned as data, never performed here:
//   - `cleanup.cellIds`    — snapshots/layouts each shell drops after its commit.
//   - `cancelRuns`          — cells whose in-flight run either shell aborts
//                            because the transition invalidated its eventual
//                            result, and the reason the run reports for it.
//   - `deleteSnapshots.cellIds` — cells that survive the transition but whose
//                            persisted result no longer matches their SQL;
//                            each shell deletes the snapshot so hydration
//                            cannot resurrect the old SQL's rows.
//   - `touchedCellId`      — the cell an agent-edit notification should point at.
//   - `withSnapshotsCleared` — a result that also reports results held only in
//                            snapshots. A pure transition cannot read them, so
//                            each shell checks the snapshots of its SQL edits
//                            after the commit and passes the cells whose new
//                            SQL kept none of their statements.
//   - `variables`          — the variable/time-range diff; when present the
//                            shell prepares variable values and commits them
//                            together with the document.
//   - `preparedVariables`  — values the caller already prepared, so the shell
//                            does not fetch them again.
//   - `clearUndoHistory` — an agent edit invalidates the earlier user history
//                            at commit, before any later user gesture.
//
// Identity contract: untouched cells keep object identity (the composed
// notebookUtils helpers guarantee it), and `parts.settings` is returned by
// reference when unchanged. Returning the input `parts` itself is a no-op:
// the shells return its result without persisting or applying side effects.

export type VariableSettingsDiff = {
  changed: string[]
  redefined: string[]
  timeRangeChanged: boolean
}

export type NotebookTransitionResult<T = void> = {
  parts: ViewParts
  result: T
  touchedCellId?: string
  // A user insertion each shell records on the undo history in the same
  // step that commits the document, so undo order is commit order.
  undoInsertCellId?: string
  cleanup?: { cellIds: string[] }
  cancelRuns?: { cellIds: string[]; reason: RunCancelReason }
  deleteSnapshots?: { cellIds: string[] }
  withSnapshotsCleared?: (cellIds: string[]) => T
  variables?: VariableSettingsDiff
  preparedVariables?: PreparedNotebookVariables
  clearUndoHistory?: boolean
}

const variableSettingsDiff = (
  before: ViewParts["settings"],
  after: ViewParts["settings"],
): VariableSettingsDiff => ({
  changed: changedVariableNames(before.variables ?? [], after.variables ?? []),
  redefined: redefinedVariableNames(
    before.variables ?? [],
    after.variables ?? [],
  ),
  timeRangeChanged: !sameTimeRange(before.timeRange, after.timeRange),
})

const requireCellCapacity = (cells: NotebookCell[], bufferId: number): void => {
  if (cells.length >= MAX_NOTEBOOK_CELLS) {
    throw new NotebookToolError(
      "cell_limit",
      `Notebook ${bufferId} already has the maximum of ${MAX_NOTEBOOK_CELLS} cells. Delete a cell first.`,
    )
  }
}

const patchCellIn = (
  cells: NotebookCell[],
  cellId: string,
  patch: Partial<NotebookCell>,
): NotebookCell[] =>
  cells.map((c) => (c.id === cellId ? { ...c, ...patch } : c))

export const addCellTransition = (
  parts: ViewParts,
  bufferId: number,
  args: { id: string; value: string; afterCellId?: string; type?: CellType },
): NotebookTransitionResult<string> => {
  requireCellCapacity(parts.cells, bufferId)
  if (args.type !== "markdown") requireCellWithinLineLimit(args.value)
  const cells = insertCell(parts.cells, args.afterCellId, undefined, {
    id: args.id,
    value: args.value,
    type: args.type,
  })
  const settings =
    parts.settings.layoutMode === "grid"
      ? {
          ...parts.settings,
          layout: upsertCellLayout(
            parts.settings.layout,
            args.id,
            nextGridSeedPosition(parts.settings.layout),
          ),
        }
      : parts.settings
  return {
    parts: { ...parts, cells, settings },
    result: args.id,
    touchedCellId: args.id,
  }
}

export const updateCellTransition = (
  parts: ViewParts,
  bufferId: number,
  cellId: string,
  updates: Partial<NotebookCell>,
): NotebookTransitionResult => {
  const cell = requireCellIn(parts.cells, cellId, bufferId)
  let patch = updates
  if (updates.value !== undefined && cell.type !== "markdown") {
    requireCellWithinLineLimit(updates.value)
    if (!cell.topResized && updates.topHeight === undefined) {
      const estimated = topHeightForSql(updates.value)
      if (cell.topHeight == null || estimated !== topHeightForSql(cell.value)) {
        patch = { ...patch, topHeight: estimated }
      }
    }
    if (updates.value !== cell.value && cell.result != null) {
      const reconciled = reconcileCellResultForValue(cell.result, updates.value)
      patch = { ...patch, result: reconciled }
      if (reconciled === null) {
        patch = {
          ...patch,
          lastRunStatus: carriedRunStatus(cell),
          lastRunError: carriedRunError(cell),
        }
      }
    }
  }
  const resultDropped = patch.result === null && cell.result != null
  return {
    parts: { ...parts, cells: patchCellIn(parts.cells, cellId, patch) },
    result: undefined,
    touchedCellId: cellId,
    ...(resultDropped ? { deleteSnapshots: { cellIds: [cellId] } } : {}),
  }
}

export const deleteCellTransition = (
  parts: ViewParts,
  bufferId: number,
  cellId: string,
): NotebookTransitionResult => {
  requireCellIn(parts.cells, cellId, bufferId)
  // removeCell silently no-ops on the last cell, so the snapshot/layout
  // cleanup below must never run for a cell that in fact stays.
  if (parts.cells.length <= 1) {
    throw new NotebookToolError(
      "last_cell",
      `Cell ${cellId} is the only cell in notebook ${bufferId}; a notebook must keep at least one cell.`,
    )
  }
  return {
    parts: {
      ...parts,
      cells: removeCell(parts.cells, cellId),
      maximizedCellId:
        parts.maximizedCellId === cellId ? null : parts.maximizedCellId,
      focusedCellId:
        parts.focusedCellId === cellId ? null : parts.focusedCellId,
    },
    // The touched cell is gone; a notification must not aim at a ghost.
    result: undefined,
    touchedCellId: undefined,
    cleanup: { cellIds: [cellId] },
  }
}

export const moveCellUpTransition = (
  parts: ViewParts,
  bufferId: number,
  cellId: string,
): NotebookTransitionResult => {
  requireCellIn(parts.cells, cellId, bufferId)
  return {
    parts: { ...parts, cells: swapCellUp(parts.cells, cellId) },
    result: undefined,
    touchedCellId: cellId,
  }
}

export const moveCellDownTransition = (
  parts: ViewParts,
  bufferId: number,
  cellId: string,
): NotebookTransitionResult => {
  requireCellIn(parts.cells, cellId, bufferId)
  return {
    parts: { ...parts, cells: swapCellDown(parts.cells, cellId) },
    result: undefined,
    touchedCellId: cellId,
  }
}

export const duplicateCellTransition = (
  parts: ViewParts,
  bufferId: number,
  cellId: string,
  newId: string,
): NotebookTransitionResult<string> => {
  requireCellIn(parts.cells, cellId, bufferId)
  requireCellCapacity(parts.cells, bufferId)
  const cells = duplicateCellAt(parts.cells, cellId, newId)
  const original =
    parts.settings.layoutMode === "grid"
      ? (parts.settings.layout ?? []).find((l) => l.i === cellId)
      : undefined
  const settings = original
    ? {
        ...parts.settings,
        layout: upsertCellLayout(parts.settings.layout, newId, {
          x: original.x,
          y: original.y,
          w: original.w,
          h: original.h,
        }),
      }
    : parts.settings
  return {
    parts: { ...parts, cells, settings },
    result: newId,
    touchedCellId: newId,
  }
}

export type PastedCell = { cell: NotebookCell; gridWidth?: number }

export const pasteCellsTransition = (
  parts: ViewParts,
  bufferId: number,
  args: {
    afterCellId?: string
    cells: PastedCell[]
  },
): NotebookTransitionResult<string[]> => {
  if (args.afterCellId !== undefined) {
    requireCellIn(parts.cells, args.afterCellId, bufferId)
  }
  if (parts.cells.length + args.cells.length > MAX_NOTEBOOK_CELLS) {
    throw new NotebookToolError(
      "cell_limit",
      `Notebook ${bufferId} cannot exceed the maximum of ${MAX_NOTEBOOK_CELLS} cells.`,
    )
  }
  const insertedCells = args.cells.map(({ cell }) =>
    cell.type === "markdown" || cell.topHeight !== undefined
      ? cell
      : { ...cell, topHeight: topHeightForSql(cell.value) },
  )
  insertedCells
    .filter((cell) => cell.type !== "markdown")
    .forEach((cell) => requireCellWithinLineLimit(cell.value))
  const layout =
    parts.settings.layoutMode === "grid"
      ? insertCellsLayout(
          parts.settings.layout,
          args.afterCellId,
          args.cells.map(({ cell, gridWidth }) => ({ id: cell.id, gridWidth })),
        )
      : parts.settings.layout
  const settings =
    layout === parts.settings.layout
      ? parts.settings
      : { ...parts.settings, layout }
  return {
    parts: {
      ...parts,
      cells: insertCellsAfter(parts.cells, args.afterCellId, insertedCells),
      settings,
      maximizedCellId: null,
    },
    result: insertedCells.map((cell) => cell.id),
    touchedCellId: insertedCells[0]?.id,
  }
}

// Removes cells so an undo can return them: their runs stop, but their stored
// results stay, unlike deleteCellTransition.
export const detachCellsTransition = (
  parts: ViewParts,
  bufferId: number,
  args: { cellIds: string[] },
): NotebookTransitionResult<CellPlacement[]> => {
  args.cellIds.forEach((cellId) => requireCellIn(parts.cells, cellId, bufferId))
  if (parts.cells.length - args.cellIds.length < 1) {
    throw new NotebookToolError(
      "last_cell",
      `Notebook ${bufferId} must keep at least one cell.`,
    )
  }
  const detached = new Set(args.cellIds)
  return {
    parts: {
      ...parts,
      cells: reindexCells(parts.cells.filter((cell) => !detached.has(cell.id))),
      maximizedCellId:
        parts.maximizedCellId && detached.has(parts.maximizedCellId)
          ? null
          : parts.maximizedCellId,
      focusedCellId:
        parts.focusedCellId && detached.has(parts.focusedCellId)
          ? null
          : parts.focusedCellId,
    },
    result: cellPlacementsOf(parts.cells, parts.settings.layout, args.cellIds),
    touchedCellId: undefined,
    cancelRuns: { cellIds: args.cellIds, reason: "cell_deleted" },
  }
}

// Returns detached cells to their places, with their ids, so their stored
// results load again. A saved grid position is restored as it was; vertical
// compaction settles any overlap.
export const attachCellsTransition = (
  parts: ViewParts,
  bufferId: number,
  args: { placements: CellPlacement[] },
): NotebookTransitionResult<string[]> => {
  if (parts.cells.length + args.placements.length > MAX_NOTEBOOK_CELLS) {
    throw new NotebookToolError(
      "cell_limit",
      `Notebook ${bufferId} cannot exceed the maximum of ${MAX_NOTEBOOK_CELLS} cells.`,
    )
  }
  const present = new Set(parts.cells.map((cell) => cell.id))
  const duplicate = args.placements.find(({ cell }) => present.has(cell.id))
  if (duplicate) {
    throw new NotebookToolError(
      "validation",
      `Cell ${duplicate.cell.id} is already in notebook ${bufferId}.`,
    )
  }
  const savedLayout = parts.settings.layout
  const layout =
    savedLayout && savedLayout.length > 0
      ? args.placements.reduce(
          (next, { cell, layoutItem }) =>
            layoutItem ? upsertCellLayout(next, cell.id, layoutItem) : next,
          savedLayout,
        )
      : savedLayout
  const settings =
    layout === savedLayout ? parts.settings : { ...parts.settings, layout }
  const cellIds = args.placements.map(({ cell }) => cell.id)
  return {
    parts: {
      ...parts,
      cells: insertPlacedCells(parts.cells, args.placements),
      settings,
    },
    result: cellIds,
    touchedCellId: cellIds[0],
  }
}

// A saved layout put back keeps the item of each cell added since it was
// read; vertical compaction settles any overlap. An unsaved layout stays
// unsaved: it follows the cell order.
const layoutWithAddedCells = (
  target: LayoutSnapshot,
  current: CellLayoutItem[] | undefined,
  present: ReadonlyMap<string, NotebookCell>,
): CellLayoutItem[] => {
  if (target.items.length === 0) return []
  const readCellIds = new Set(target.cellIds)
  return [
    ...target.items.filter(({ i }) => present.has(i)),
    ...(current ?? []).filter(({ i }) => present.has(i) && !readCellIds.has(i)),
  ]
}

// Puts cells back where an arrangement says: their order, saved grid
// layout and pane sizes. A cell added since the arrangement was read keeps
// its place: after the cell it follows, and its grid item. The order needs
// every cell it lists; the layout and the sizes apply to the cells that are
// still there.
export const arrangeCellsTransition = (
  parts: ViewParts,
  bufferId: number,
  target: Arrangement,
): NotebookTransitionResult<true> => {
  const present = new Map(parts.cells.map((cell) => [cell.id, cell]))
  let cells = parts.cells
  if (target.order) {
    const order = target.order
    if (!order.every((cellId) => present.has(cellId))) {
      throw new NotebookToolError(
        "validation",
        `The cells of notebook ${bufferId} changed since this arrangement.`,
      )
    }
    const readCellIds = new Set(order)
    const addedSince = parts.cells.flatMap((cell, index) =>
      readCellIds.has(cell.id)
        ? []
        : [
            {
              cell,
              index,
              afterCellId: index > 0 ? parts.cells[index - 1].id : null,
            },
          ],
    )
    cells = insertPlacedCells(
      order.map((cellId) => present.get(cellId) as NotebookCell),
      addedSince,
    )
  }
  const sizes = target.sizes ?? {}
  if (Object.keys(sizes).length > 0) {
    if (!Object.keys(sizes).some((cellId) => present.has(cellId))) {
      throw new NotebookToolError(
        "unknown_cell",
        `The resized cells are no longer in notebook ${bufferId}.`,
      )
    }
    cells = cells.map((cell) =>
      sizes[cell.id] ? { ...cell, ...sizes[cell.id] } : cell,
    )
  }
  const layout = target.layout
    ? layoutWithAddedCells(target.layout, parts.settings.layout, present)
    : parts.settings.layout
  return {
    parts: {
      ...parts,
      cells,
      settings:
        layout === parts.settings.layout
          ? parts.settings
          : { ...parts.settings, layout },
    },
    result: true,
    touchedCellId: undefined,
  }
}

export const setLayoutModeTransition = (
  parts: ViewParts,
  mode: "list" | "grid",
): NotebookTransitionResult => ({
  parts: { ...parts, settings: { ...parts.settings, layoutMode: mode } },
  result: undefined,
})

export const setNotebookAutoRefreshTransition = (
  parts: ViewParts,
  value: AutoRefresh,
  resetCellOverrides: boolean,
): NotebookTransitionResult => ({
  parts: {
    ...parts,
    cells: resetCellOverrides
      ? parts.cells.map(clearCellAutoRefresh)
      : parts.cells,
    settings: { ...parts.settings, autoRefreshDefault: value },
  },
  result: undefined,
})

export const clearCellAutoRefreshTransition = (
  parts: ViewParts,
  bufferId: number,
  cellId: string,
): NotebookTransitionResult => {
  requireCellIn(parts.cells, cellId, bufferId)
  return {
    parts: {
      ...parts,
      cells: parts.cells.map((c) =>
        c.id === cellId ? clearCellAutoRefresh(c) : c,
      ),
    },
    result: undefined,
    touchedCellId: cellId,
  }
}

export const setCellLayoutTransition = (
  parts: ViewParts,
  bufferId: number,
  cellId: string,
  pos: Omit<CellGridPosition, "h"> & { resultStatus: CellResultStatus },
): NotebookTransitionResult<
  AgentCellPresentation & { grid: { x: number; y: number; w: number } }
> => {
  const cell = requireCellIn(parts.cells, cellId, bufferId)
  const gridError = cellGridBoundsError(pos)
  if (gridError) throw new NotebookToolError("validation", gridError)
  const layoutPos: CellGridPosition = {
    x: pos.x,
    y: pos.y,
    w: pos.w,
    h: computeAgentCellGridH(cell, isExpectingResult(cell, pos.resultStatus)),
  }
  return {
    parts: {
      ...parts,
      settings: {
        ...parts.settings,
        layout: upsertCellLayout(parts.settings.layout, cellId, layoutPos),
      },
    },
    result: {
      grid: { x: pos.x, y: pos.y, w: pos.w },
      ...agentCellPresentation(cell, pos.resultStatus),
    },
    touchedCellId: cellId,
  }
}

export const setCellDimensionsTransition = (
  parts: ViewParts,
  bufferId: number,
  cellId: string,
  requested: AgentCellDimensions,
  canReadResults = true,
): NotebookTransitionResult<
  AgentCellPresentation & { result_discarded?: true }
> => {
  const cell = requireCellIn(parts.cells, cellId, bufferId)
  const validation = validateAgentCellDimensions(cell, requested)
  if (!validation.ok) {
    const { issue } = validation
    if (issue.reason === "invalid_view") {
      throw new NotebookToolError(
        "validation",
        "view must be editor, result, or editor_result.",
      )
    }
    if (issue.reason === "invalid_type") {
      throw new NotebookToolError(
        "validation",
        `${issue.field} must be a number, auto, or null.`,
      )
    }
    if (issue.reason === "below_minimum") {
      throw new NotebookToolError(
        "validation",
        issue.field === "editor_height"
          ? `editor_height must be at least ${issue.limit}px.`
          : `result_height must be at least ${issue.limit}px for this cell.`,
      )
    }
    throw new NotebookToolError(
      "validation",
      `Pane heights must be at most ${issue.limit}px.`,
    )
  }
  const { dimensions } = validation

  const wantsEditorOnly = dimensions.view === "editor"
  const discarding = wantsEditorOnly && cellHasRunOutcome(cell)
  const patch = agentCellDimensionsPatch(cell, dimensions)
  const nextCell = {
    ...(wantsEditorOnly ? discardCellResult(cell) : cell),
    ...patch,
  }
  const replacesCell =
    discarding ||
    Object.keys(patch).length > 0 ||
    (wantsEditorOnly && (cell as { mode?: unknown }).mode !== undefined)
  const layout = parts.settings.layout?.map((item) =>
    item.i === cellId
      ? {
          ...item,
          h: computeAgentCellGridH(
            nextCell,
            discarding
              ? false
              : isExpectingResult(
                  cell,
                  dimensions.resultStatus ?? "unrequested",
                ),
          ),
        }
      : item,
  )
  const presentation: AgentCellPresentation = canReadResults
    ? agentCellPresentation(nextCell, dimensions.resultStatus)
    : wantsEditorOnly && nextCell.type !== "markdown"
      ? { view: "editor", mode: null }
      : configuredAgentCellPresentation(nextCell)
  return {
    parts: {
      ...parts,
      cells: replacesCell
        ? parts.cells.map((c) => (c.id === cellId ? nextCell : c))
        : parts.cells,
      settings:
        layout === parts.settings.layout
          ? parts.settings
          : { ...parts.settings, layout },
    },
    result: {
      ...presentation,
      ...(canReadResults && discarding
        ? { result_discarded: true as const }
        : {}),
    },
    touchedCellId: cellId,
    // A headless run has no persisted `running` placeholder, and a live run
    // may still be behind its validation barrier. Emit the cancellation intent
    // for every SQL-cell editor-only request; shells treat it idempotently when
    // no run exists.
    ...(wantsEditorOnly
      ? { cancelRuns: { cellIds: [cellId], reason: "result_cleared" as const } }
      : {}),
    // Snapshot rows live outside the buffer document, so a marker-less cell
    // cannot prove that none exist. Deletion is idempotent and view:"editor"
    // is the explicit discard gesture.
    ...(wantsEditorOnly ? { deleteSnapshots: { cellIds: [cellId] } } : {}),
  }
}

export const setCellModeTransition = (
  parts: ViewParts,
  bufferId: number,
  cellId: string,
  mode: CellMode,
): NotebookTransitionResult => {
  const cell = requireCellIn(parts.cells, cellId, bufferId)
  if (cell.type === "markdown") {
    throw new NotebookToolError(
      "validation",
      "Markdown cells have no run or draw mode.",
    )
  }
  const entersDraw = mode === "draw" && cell.mode !== "draw"
  const nextCell: NotebookCell = {
    ...cell,
    ...cellModeChangePatch(cell, mode),
  }
  if (mode === "draw") nextCell.mode = "draw"
  else {
    delete nextCell.mode
    // A transferred chart defers only its first draw; once the cell leaves
    // draw mode it is an ordinary cell.
    delete nextCell.deferInitialDraw
  }
  return {
    parts: {
      ...parts,
      cells: parts.cells.map((c) => (c.id === cellId ? nextCell : c)),
    },
    result: undefined,
    touchedCellId: cellId,
    ...(entersDraw
      ? { cancelRuns: { cellIds: [cellId], reason: "mode_changed" as const } }
      : {}),
  }
}

export const setCellHighlightConfigTransition = (
  parts: ViewParts,
  bufferId: number,
  cellId: string,
  config: HighlightConfig | null,
): NotebookTransitionResult => {
  const cell = requireCellIn(parts.cells, cellId, bufferId)
  if (cell.type === "markdown" && config !== null) {
    throw new NotebookToolError(
      "validation",
      "Markdown cells cannot have highlight rules.",
    )
  }
  return {
    parts: {
      ...parts,
      cells: parts.cells.map((c) =>
        c.id === cellId ? withHighlightConfig(c, config) : c,
      ),
    },
    result: undefined,
    touchedCellId: cellId,
  }
}

export const setCellChartConfigTransition = (
  parts: ViewParts,
  bufferId: number,
  cellId: string,
  patch: Partial<ChartConfig>,
): NotebookTransitionResult => {
  const cell = requireCellIn(parts.cells, cellId, bufferId)
  const chartConfig = mergeCellChartConfig(cell, patch)
  const boundsProblem = chartAxisBoundsProblem(chartConfig, cell.chartConfig)
  if (boundsProblem)
    throw new NotebookToolError(
      "validation",
      `${boundsProblem.side}_axis: ${boundsProblem.message}`,
    )
  const visualType = chartConfig?.visual?.type
  return {
    parts: {
      ...parts,
      cells: patchCellIn(parts.cells, cellId, {
        chartConfig,
        ...(cell.mode === "draw" &&
          visualType !== cell.chartConfig?.visual?.type &&
          !supportsVisualClick(visualType) && { interactions: undefined }),
      }),
    },
    result: undefined,
    touchedCellId: cellId,
  }
}

export const setCellPaneViewTransition = (
  parts: ViewParts,
  bufferId: number,
  cellId: string,
  paneView: CellPaneView,
): NotebookTransitionResult => {
  const cell = requireCellIn(parts.cells, cellId, bufferId)
  if (cell.type === "markdown") {
    throw new NotebookToolError(
      "validation",
      "Markdown cells have no pane view.",
    )
  }
  return {
    parts: {
      ...parts,
      cells: patchCellIn(parts.cells, cellId, {
        paneView,
      }),
    },
    result: undefined,
    touchedCellId: cellId,
  }
}

export const setCellMaximizedTransition = (
  parts: ViewParts,
  bufferId: number,
  cellId: string | null,
): NotebookTransitionResult => {
  if (cellId !== null) requireCellIn(parts.cells, cellId, bufferId)
  return {
    parts: { ...parts, maximizedCellId: cellId },
    result: undefined,
    touchedCellId: cellId ?? undefined,
  }
}

export const setNotebookModeTransition = (
  parts: ViewParts,
  notebookMode: NotebookMode,
): NotebookTransitionResult<boolean> =>
  notebookMode === parts.notebookMode
    ? { parts, result: false }
    : {
        parts: {
          ...parts,
          notebookMode,
          focusedCellId:
            notebookMode === "preview" ? null : parts.focusedCellId,
        },
        result: true,
      }

export const setFullscreenTransition = (
  parts: ViewParts,
  fullscreen: boolean,
): NotebookTransitionResult => ({
  parts: { ...parts, fullscreen },
  result: undefined,
})

// `resultsCleared` lists every cell whose whole result the apply discarded:
// a view:"editor" discard, or an SQL rewrite that kept none of its
// statements' results.
export type AppliedNotebookState = {
  applied: { added: string[]; updated: string[]; deleted: string[] }
  resultsCleared: string[]
}

export const applyNotebookStateTransition = (
  parts: ViewParts,
  request: ApplyNotebookStateRequest,
  resultStatusOf: CellResultStatusReader,
): NotebookTransitionResult<AppliedNotebookState> => {
  const next = buildAppliedNotebookState(parts, request, resultStatusOf)
  const variables = variableSettingsDiff(parts.settings, next.settings)
  const appliedWith = (snapshotsCleared: string[]): AppliedNotebookState => ({
    applied: next.diff,
    resultsCleared: [...new Set([...next.resultsCleared, ...snapshotsCleared])],
  })
  const existingSqlCellIds = new Set(
    parts.cells
      .filter((cell) => cell.type !== "markdown")
      .map((cell) => cell.id),
  )
  const invalidatedResultIds = new Set(next.resultsCleared)
  for (const cell of request.cells) {
    if (
      cell.view === "editor" &&
      typeof cell.id === "string" &&
      existingSqlCellIds.has(cell.id)
    ) {
      // Passive runs do not install a persisted `running` result, and snapshot
      // rows live outside this document. An editor-only request must therefore
      // invalidate both even when there is no visible outcome to clear.
      invalidatedResultIds.add(cell.id)
    }
  }
  return {
    parts: {
      ...parts,
      cells: next.cells,
      settings: next.settings,
      maximizedCellId: next.maximizedCellId,
      notebookMode: request.notebookMode ?? parts.notebookMode,
      // A full-state apply can drop the focused cell; a dangling id would aim
      // the next mount's scroll at a ghost.
      focusedCellId:
        parts.focusedCellId &&
        next.cells.some((c) => c.id === parts.focusedCellId)
          ? parts.focusedCellId
          : null,
    },
    result: appliedWith([]),
    withSnapshotsCleared: appliedWith,
    cleanup: { cellIds: next.diff.deleted },
    variables,
    ...(invalidatedResultIds.size > 0
      ? {
          cancelRuns: {
            cellIds: [...invalidatedResultIds],
            reason: "result_cleared" as const,
          },
        }
      : {}),
    ...(invalidatedResultIds.size > 0
      ? { deleteSnapshots: { cellIds: [...invalidatedResultIds] } }
      : {}),
  }
}

// ── Dashboard fields ───────────────────────────────────────────────────────

/**
 * Sets or clears dashboard fields of one SQL cell: column formats,
 * and interactions. An `undefined` value clears the field;
 * fields not in the patch stay as they are.
 */
export const setCellDashboardTransition = (
  parts: ViewParts,
  bufferId: number,
  cellId: string,
  patch: Partial<Pick<NotebookCell, "formats" | "interactions">>,
): NotebookTransitionResult => {
  const cell = requireCellIn(parts.cells, cellId, bufferId)
  if (cell.type === "markdown") {
    throw new NotebookToolError(
      "validation",
      "Markdown cells have no result to format.",
    )
  }
  const next: NotebookCell = { ...cell }
  for (const key of Object.keys(patch) as (keyof typeof patch)[]) {
    const value = patch[key]
    if (value === undefined) delete next[key]
    else (next as Record<string, unknown>)[key] = value
  }
  return {
    parts: {
      ...parts,
      cells: parts.cells.map((c) => (c.id === cellId ? next : c)),
    },
    result: undefined,
    touchedCellId: cellId,
  }
}

/** Replaces notebook settings: chart sync. */
export const setNotebookSettingsTransition = (
  parts: ViewParts,
  patch: Partial<Pick<NotebookSettings, "chartSync">>,
): NotebookTransitionResult => {
  const settings: NotebookSettings = { ...parts.settings }
  for (const key of Object.keys(patch) as (keyof typeof patch)[]) {
    const value = patch[key]
    if (value === undefined) delete settings[key]
    else (settings as Record<string, unknown>)[key] = value
  }
  return { parts: { ...parts, settings }, result: undefined }
}
