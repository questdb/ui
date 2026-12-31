import type { RunDenialCode } from "../../../utils/tools/permissions"
import isEqual from "lodash.isequal"
import { NOTEBOOK_FORMAT_VERSION } from "../../../store/notebookFormat"
import type { ColumnFormats } from "../../../utils/formats/columnFormat"
import type { CellInteractions, ChartSync } from "../../../store/notebook"
import type { QueryExecResult } from "../../../hooks/useQueryExecution"
import {
  isSessionEnded,
  sessionEndedQueryMessage,
  sessionFailureOf,
  type SessionFailure,
} from "../../../modules/OAuth2/session"
import { CANCELLED_BY_USER } from "../../../utils/questdb/cancellation"
import type {
  AgentCellView,
  AutoRefresh,
  AutoRefreshInterval,
  CellLayoutItem,
  CellMode,
  CellResult,
  CellType,
  ErrorQueryResult,
  NotebookCell,
  NotebookMode,
  NotebookSettings,
  NotebookVariable,
  TimeRange,
  NotebookViewState,
  SingleQueryResult,
} from "../../../store/notebook"
import {
  createCell,
  MAX_NOTEBOOK_CELLS,
  MAX_CELL_LINES,
  exceedsCellLineLimit,
  MAX_CELL_NAME_LENGTH,
  exceedsCellNameLimit,
} from "../../../store/notebook"
import { sanitizeForPromptContext } from "../../../utils/ai/sanitizeForPromptContext"
import type { ViewParts } from "../../../utils/notebooks/notebookDexieView"
import type { HighlightConfig } from "../../../components/ResultGrid/highlight/types"
import { sqlHash } from "../../../utils/sqlHash"
import {
  candlestickMissingOhlc,
  chartAxisBoundsProblem,
  type ChartConfig,
  type QueryChart,
} from "./CellChart/chartTypes"
export type { CellResultStatus } from "./resultHydration/cellResultHydration"
import { getQueriesFromText } from "../Monaco/utils"
import {
  cancelReasonOf,
  RUN_TIMED_OUT,
  type RunCancellation,
} from "./runCancellation"
import { normalizeVariables } from "./variables/normalizeVariables"
import {
  derivePositionalFrame,
  deriveStatementFrame,
  reconcileCellResultForValue,
} from "./statementIdentity"
import { carriedRunError, carriedRunStatus } from "./runHistory"
import {
  type CellResultStatusReader,
  DEFAULT_CHART_BOTTOM_HEIGHT,
  NOTEBOOK_GRID_COLS,
  NOTEBOOK_GRID_MARGIN_Y,
  NOTEBOOK_GRID_ROW_HEIGHT,
  agentCellDimensionsPatch,
  cellGridBoundsError,
  cellHasRunOutcome,
  cellModeChangePatch,
  computeCellGridH,
  discardCellResult,
  hasExplicitModeForEditor,
  isExpectingResult,
  topHeightForSql,
  validateAgentCellDimensions,
} from "./cellSizing"
import { maxOf } from "../../../utils/values"

// Auto-refresh (draw cells): true = adaptive poll, false = off, a token like
// "5s" = fixed cadence. The cell stores this value verbatim (= the MCP wire
// form), so there is no conversion layer.
export const AUTO_REFRESH_PRESETS: AutoRefreshInterval[] = [
  "250ms",
  "500ms",
  "1s",
  "5s",
  "10s",
  "30s",
  "1m",
]

export const AUTO_REFRESH_OPTIONS: AutoRefresh[] = [
  true,
  false,
  ...AUTO_REFRESH_PRESETS,
]

export const MIN_AUTO_REFRESH_INTERVAL_MS = 50
export const MAX_AUTO_REFRESH_INTERVAL_MS = 60 * 60 * 1000

const INTERVAL_UNIT_MS = { ms: 1, s: 1000, m: 60 * 1000 } as const
const INTERVAL_PATTERN = /^([1-9]\d*)(ms|s|m)$/
const INTERVAL_INPUT_PATTERN = /^(\d+)(ms|s|m)$/

// Undefined for anything that is not a stored token (digits without a leading
// zero plus ms, s or m), or that falls outside 50ms to 60m.
const intervalMsOf = (value: string): number | undefined => {
  const match = INTERVAL_PATTERN.exec(value)
  if (!match) return undefined
  const unit = match[2] as keyof typeof INTERVAL_UNIT_MS
  const ms = Number(match[1]) * INTERVAL_UNIT_MS[unit]
  return ms >= MIN_AUTO_REFRESH_INTERVAL_MS &&
    ms <= MAX_AUTO_REFRESH_INTERVAL_MS
    ? ms
    : undefined
}

// Reads what a user types, such as " 750 MS ", as the stored token "750ms".
export const parseAutoRefreshInterval = (
  input: string,
): AutoRefreshInterval | undefined => {
  const compact = input.replace(/\s+/g, "").toLowerCase()
  const match = INTERVAL_INPUT_PATTERN.exec(compact)
  if (!match) return undefined
  const token = `${Number(match[1])}${match[2]}` as AutoRefreshInterval
  return intervalMsOf(token) === undefined ? undefined : token
}

export const autoRefreshLabel = (value: AutoRefresh): string =>
  value === true ? "Auto" : value === false ? "Off" : value

export const autoRefreshIntervalMs = (
  value: AutoRefresh,
): number | undefined =>
  typeof value === "string" ? intervalMsOf(value) : undefined

export const isAutoRefresh = (value: unknown): value is AutoRefresh =>
  typeof value === "boolean" ||
  (typeof value === "string" && intervalMsOf(value) !== undefined)

// Terminal fallback is Off for every view: nothing polls unless the cell or
// the notebook says so.
export const resolveAutoRefresh = (
  cellValue: AutoRefresh | undefined,
  notebookDefault: AutoRefresh | undefined,
): AutoRefresh => cellValue ?? notebookDefault ?? false

export const countAutoRefreshOverrides = (cells: NotebookCell[]): number =>
  cells.filter((cell) => cell.autoRefresh !== undefined).length

export const countActiveAutoRefreshOverrides = (
  cells: NotebookCell[],
): number =>
  cells.filter(
    (cell) =>
      resolveCellView(cell) !== "none" && cell.autoRefresh !== undefined,
  ).length

export const clearCellAutoRefresh = (cell: NotebookCell): NotebookCell => {
  if (cell.autoRefresh === undefined) return cell
  const { autoRefresh: _, ...rest } = cell
  return rest
}

// What a cell currently shows in its bottom slot — drives the toolbar's
// view-switch / refresh / chart actions and their disabled states.
export type CellView = "none" | "grid" | "chart"

export const resolveCellView = (
  cell: Pick<NotebookCell, "mode" | "result">,
): CellView => {
  if (cell.mode === "draw") return "chart"
  if (cell.result != null) return "grid"
  return "none"
}

type RunActionPlan = { kind: "chart" | "noop" | "run-all" | "run-single" }

export const resolveRunAction = (
  cell: Pick<NotebookCell, "mode">,
  opts: { intent: "all" | "single" },
): RunActionPlan =>
  cell.mode === "draw"
    ? { kind: opts.intent === "all" ? "chart" : "noop" }
    : { kind: opts.intent === "all" ? "run-all" : "run-single" }

export type CellToolbarTier = "compact" | "standard" | "expanded"

export const CELL_TOOLBAR_STANDARD_MIN = 480
export const CELL_TOOLBAR_EXPANDED_MIN = 720
export const PREVIEW_CELL_TIME_TEXT_MIN = 320

export const cellToolbarTier = (
  width: number,
  isMaximized: boolean,
): CellToolbarTier =>
  isMaximized || width >= CELL_TOOLBAR_EXPANDED_MIN
    ? "expanded"
    : width >= CELL_TOOLBAR_STANDARD_MIN
      ? "standard"
      : "compact"

export const isPreviewCellTimeCompact = (
  width: number,
  isMaximized: boolean,
): boolean => !isMaximized && width < PREVIEW_CELL_TIME_TEXT_MIN

export type CellToolbarMenuFlags = {
  showViewTable: boolean
  showViewChart: boolean
  showEditorToggleItem: boolean
  showResetZoom: boolean
  showAutoRefreshItem: boolean
  showRefreshItem: boolean
  showChartSettings: boolean
  showHighlightSettings: boolean
  showMoveUp: boolean
  showMoveDown: boolean
  showDuplicate: boolean
  showCopy: boolean
  showCut: boolean
  showPaste: boolean
  showDelete: boolean
  // A divider follows a group of items only when an item comes after it,
  // so the menu never starts, ends or doubles with one.
  dividerAfterGroupA: boolean
  dividerAfterGroupB: boolean
  // At least one item shows; the toolbar renders its ⋮ trigger only then.
  menuHasItems: boolean
}

// Which items the "more actions" menu shows. An item appears only when it is
// applicable to the current state AND not already a visible toolbar button for
// this tier/view, so the menu never duplicates an inline control or offers a
// disabled/greyed action. The compact tier has no inline view controls, so the
// menu carries the same three controls the wider tiers show in the header:
// the table/chart segments and the editor toggle, as checkable items.
// Markdown cells (no run/draw views) keep just the move and edit items.
// An edit item that adds or removes cells appears only while the notebook
// stays within its bounds: at least one cell, at most MAX_NOTEBOOK_CELLS.
// `copiedCellCount` is the number of cells a paste would add, 0 when none.
// An archived notebook's `preview` is never saved, so it has no edit items.
export const cellToolbarMenuFlags = (params: {
  tier: CellToolbarTier
  view: CellView
  isMarkdown: boolean
  chartZoomed: boolean
  hasResultGrid: boolean
  isGridMode: boolean
  cellIndex: number
  totalCells: number
  copiedCellCount: number
  preview: boolean
}): CellToolbarMenuFlags => {
  const {
    tier,
    view,
    isMarkdown,
    chartZoomed,
    hasResultGrid,
    isGridMode,
    cellIndex,
    totalCells,
    copiedCellCount,
    preview,
  } = params
  const isCompact = tier === "compact"
  const isChartView = view === "chart"
  const isNoneView = view === "none"
  const hasToolbarRefresh = tier === "expanded" && !isNoneView
  // The inline interval control rides on the refresh split-button, which the
  // expanded tier renders for grids as well as charts.
  const hasToolbarInterval = hasToolbarRefresh

  const showViewTable = isCompact && !isMarkdown
  const showViewChart = isCompact && !isMarkdown
  const showEditorToggleItem = isCompact && !isNoneView && !isMarkdown
  const showResetZoom = isCompact && isChartView && chartZoomed
  // Auto-refresh applies to any cell showing a view, not just charts.
  const showAutoRefreshItem = !hasToolbarInterval && !isNoneView
  const showRefreshItem = !hasToolbarRefresh && !isNoneView
  const showChartSettings = isChartView
  const showHighlightSettings = hasResultGrid
  const showMoveUp = !isGridMode && cellIndex > 0
  const showMoveDown = !isGridMode && cellIndex < totalCells - 1
  const canEditCells = !preview
  const showDuplicate = canEditCells && totalCells < MAX_NOTEBOOK_CELLS
  // The wider tiers show Copy as a toolbar button.
  const showCopy = canEditCells && isCompact
  // Cut and Delete remove the cell, and a notebook keeps its only cell.
  const canRemoveCell = canEditCells && totalCells > 1
  const showCut = canRemoveCell
  const showDelete = canRemoveCell
  const showPaste =
    canEditCells &&
    copiedCellCount > 0 &&
    totalCells + copiedCellCount <= MAX_NOTEBOOK_CELLS

  const groupAHasItems = showViewTable || showViewChart || showEditorToggleItem
  const groupBHasItems =
    showResetZoom ||
    showAutoRefreshItem ||
    showRefreshItem ||
    showChartSettings ||
    showHighlightSettings
  const groupCHasItems =
    showMoveUp ||
    showMoveDown ||
    showDuplicate ||
    showCopy ||
    showCut ||
    showPaste ||
    showDelete

  return {
    showViewTable,
    showViewChart,
    showEditorToggleItem,
    showResetZoom,
    showAutoRefreshItem,
    showRefreshItem,
    showChartSettings,
    showHighlightSettings,
    showMoveUp,
    showMoveDown,
    showDuplicate,
    showCopy,
    showCut,
    showPaste,
    showDelete,
    dividerAfterGroupA: groupAHasItems && (groupBHasItems || groupCHasItems),
    dividerAfterGroupB: groupBHasItems && groupCHasItems,
    menuHasItems: groupAHasItems || groupBHasItems || groupCHasItems,
  }
}

// A cell's text runs as it is written, with the comments and the semicolon
// around its statement. The result is recorded for the statement alone, and so
// is what it ran as: the variables it was read with are what comes before it.
const recordedAs = (effectiveQuery: string, sent: string, query: string) =>
  effectiveQuery.endsWith(sent)
    ? effectiveQuery.slice(0, effectiveQuery.length - sent.length) + query
    : effectiveQuery

export const singleResultFromExec = (
  exec: QueryExecResult,
  query: string,
  signal?: AbortSignal,
): SingleQueryResult => {
  switch (exec.type) {
    case "dql":
      return {
        type: "dql",
        query,
        ...(exec.effectiveQuery !== undefined && {
          effectiveQuery: recordedAs(exec.effectiveQuery, exec.query, query),
        }),
        columns: exec.columns,
        dataset: exec.dataset,
        count: exec.count,
        timestamp: exec.timestamp,
        timings: exec.timings,
        ...(exec.notice !== undefined ? { notice: exec.notice } : {}),
        fetchedAt: Date.now(),
      }
    case "error": {
      const timedOut =
        exec.error === CANCELLED_BY_USER &&
        signal !== undefined &&
        cancelReasonOf(signal) === "deadline"
      return {
        // A cell keeps its result after the session ends, so it is read after
        // signing in again: say what the end of the session did to the query.
        ...errorResult(
          query,
          isSessionEnded(exec)
            ? sessionEndedQueryMessage(exec)
            : timedOut
              ? RUN_TIMED_OUT
              : (exec.error ?? "Unknown error"),
          exec.effectiveQuery !== undefined
            ? recordedAs(exec.effectiveQuery, exec.query, query)
            : undefined,
        ),
        ...sessionFailureOf(exec),
      }
    }
    default:
      return { type: exec.type, query, fetchedAt: Date.now() }
  }
}

export const errorResult = (
  query: string,
  error: string,
  effectiveQuery?: string,
): ErrorQueryResult => ({
  type: "error",
  query,
  ...(effectiveQuery !== undefined && { effectiveQuery }),
  error,
  fetchedAt: Date.now(),
})

// The newest fetch time among a frame's results: the freshness a poll
// schedule starts from after a reveal or a reload.
export const frameFetchedAt = (results: SingleQueryResult[]): number =>
  results.reduce(
    (latest, result) =>
      "fetchedAt" in result && result.fetchedAt !== undefined
        ? Math.max(latest, result.fetchedAt)
        : latest,
    0,
  )

// Notebook-scoped result caps. Rows are bounded at the fetch; the byte cap
// bounds wide results so a persisted snapshot stays small. Deliberately NOT the
// shared RESULT_DISPLAY_LIMIT (which the main Result panel uses).
export const NOTEBOOK_ROW_CAP = 10_000
export const NOTEBOOK_BYTE_CAP = 2_000_000

// Cap a DQL result's dataset to ~`maxBytes` of serialized rows. `count` is left
// as the server-returned value so the existing "X of Y rows" indicator still
// reflects that rows were dropped, while `truncated` prevents draw mode from
// mistaking the retained prefix for a complete chart frame. Non-DQL / empty
// results pass through.
export const capResultBytes = (
  result: SingleQueryResult,
  maxBytes: number,
): SingleQueryResult => {
  if (result.type !== "dql" || result.dataset.length === 0) return result
  const serialized = JSON.stringify(result.dataset)
  if (serialized.length <= maxBytes) return result
  const avgRowBytes = serialized.length / result.dataset.length
  const keepRows = Math.max(1, Math.floor(maxBytes / avgRowBytes))
  if (keepRows >= result.dataset.length) return result
  return {
    ...result,
    dataset: result.dataset.slice(0, keepRows),
    truncated: true,
  }
}

// Cheap stable hash of a cell's SQL — a restored snapshot is only reused while
// the cell's current SQL still matches what was saved.
export { sqlHash }

const UNVERIFIABLE_ERROR_MARKERS = [
  CANCELLED_BY_USER,
  RUN_TIMED_OUT,
  "An error occurred, please try again",
  "the server gave no answer",
  "Failed to read response",
  "Invalid JSON response from the server",
  "QuestDB is not reachable",
]

export const isUnverifiableExecError = (
  exec: {
    type: string
    error?: string
  } & SessionFailure,
): boolean =>
  exec.type === "error" &&
  !exec.requestNotSent &&
  (isSessionEnded(exec) ||
    (exec.error !== undefined &&
      UNVERIFIABLE_ERROR_MARKERS.some((m) => exec.error?.includes(m) ?? false)))

export const UNVERIFIED_RUN_NOTE =
  "Run outcome unverified: the request did not return a confirmation, so the " +
  "query may have committed server-side. Verify (e.g. with a SELECT, or " +
  "get_notebook_state) before re-running to avoid duplicate writes."

export const MOUNTED_MID_RUN_NOTE =
  "Run completed, but the user opened this notebook while it was running, so " +
  "the result was not recorded. Call get_notebook_state to see the current " +
  "cell state, and verify before re-running anything with side effects."

// How the agent's own tab tools open a notebook: an activation, or the removal
// of the active tab, after which the console opens the next one.
export const AGENT_OPENING_WAYS =
  "by switching to it, or by closing or deleting the active tab, which " +
  "opened it next"

export const AGENT_OPENED_MID_RUN_NOTE =
  "Run completed, but the agent opened this notebook while it was running " +
  `(${AGENT_OPENING_WAYS}), so the result was not recorded. Call ` +
  "get_notebook_state to see the current cell state, and verify before " +
  "re-running anything with side effects."

export const USER_CHANGED_MID_RUN_NOTE =
  "Run completed, but the user changed this notebook while it was running, so " +
  "the result was not recorded. Call get_notebook_state to see the current " +
  "cell state, and verify before re-running anything with side effects."

export const CELL_CHANGED_MID_RUN_NOTE =
  "Run completed, but the cell's SQL was changed while it was running, so " +
  "the result was not recorded. Call get_notebook_state to see the current " +
  "cell state, and verify before re-running anything with side effects."

export const CELL_CHANGED_BEFORE_RUN_NOTE =
  "Run NOT started: the cell's SQL changed between reading it and running " +
  "it, so nothing was executed. Call get_notebook_state to see the current " +
  "cell state; it is safe to re-run with the fresh value."

export const STORAGE_FULL_RUN_NOTE =
  "Run completed, but the result could not be saved because the browser's " +
  "local storage limit is exceeded, so it was NOT recorded. Tell the user to " +
  "free up space (clear old query history or notebooks), and verify before " +
  "re-running anything with side effects."

export const RESULT_NOT_SAVED_RUN_NOTE =
  "Run completed and recorded, but its result rows couldn't be saved to local " +
  "storage (the limit is exceeded), so the result grid may not reappear if the " +
  "notebook is reloaded. Tell the user to free up space (clear old query " +
  "history or notebooks). No re-run is needed."

// The outcome of a live cell run. `superseded` is true when a newer run (or a
// cancel) discarded this run's result before it could be recorded, so the cell
// now holds someone else's result — the agent route must not read it back as
// its own (see notebookController's live runCell). Agent runs
// (expectFullValue) never record a result they can no longer attribute. User
// runs keep their result when the user edits during execution, but roll back
// when an external transition changed the SQL and cleared the in-flight result.
export type CellRunOutcome = {
  ok: boolean
  superseded: boolean
  cellChanged?: boolean
  notStarted?: boolean
  resultCleared?: boolean
  // Why a cancelled run stopped. With notStarted it was stopped before any
  // SQL launched; otherwise the result was discarded at commit.
  cancelled?: RunCancellation
  sessionEndedError?: string
  // Barrier decisions for gated (agent) runs: a permission denial or an
  // auto-run write skip. Nothing executed when either is set.
  denied?: string
  deniedCode?: RunDenialCode
  skipped?: string
  // The result THIS run produced, set only when it committed. Consumers that
  // report the run's output must read this instead of cell.result — a draw
  // cell's auto-refresh replaces cell.result independently of the run.
  result?: CellResult
}

export type RunCompletionDecision = "commit" | "cell_changed" | "result_cleared"

export const resolveRunCompletion = (
  cell: Pick<NotebookCell, "value" | "result">,
  valueAtRunStart: string | undefined,
  expectFullValue: boolean,
): RunCompletionDecision => {
  if (expectFullValue && !cell.result) return "result_cleared"
  if (cell.value !== valueAtRunStart && (expectFullValue || !cell.result)) {
    return "cell_changed"
  }
  return "commit"
}

const trimForSummary = (text: string): string =>
  text.length > 200 ? `${text.slice(0, 197)}...` : text

export const summarizeCellResults = (cell: NotebookCell | undefined) => {
  const freshResult = cell?.result
  if (!freshResult) {
    return { success: false, queryCount: 0, results: [] }
  }

  const results = freshResult.results.map((r) => {
    if (r.type === "cancelled") return "cancelled"
    if (r.type === "running" || r.type === "queued") return "pending"
    if (r.type === "error") {
      return `ERROR: ${sanitizeForPromptContext(trimForSummary(r.error))}`
    }
    if (r.type === "dql" && r.notice !== undefined) {
      return `success (NOTICE: ${sanitizeForPromptContext(trimForSummary(r.notice))})`
    }
    return "success"
  })

  const unverified = freshResult.results.some((r) => isUnverifiableExecError(r))
  return {
    success:
      results.length > 0 && results.every((r) => r.startsWith("success")),
    queryCount: results.length,
    results,
    ...(unverified
      ? {
          unverified: true,
          note: UNVERIFIED_RUN_NOTE,
        }
      : {}),
  }
}

export const stripCellResults = (cells: NotebookCell[]): NotebookCell[] =>
  cells.map((cell) => {
    const persisted: NotebookCell = {
      ...cell,
      result: undefined,
      lastRunStatus: carriedRunStatus(cell),
      lastRunError: carriedRunError(cell),
    }
    if (cell.type === "markdown") delete persisted.paneView
    else persisted.paneView = cell.paneView ?? "editor_result"
    const canonical = persisted as NotebookCell & Record<string, unknown>
    if (canonical.mode !== "draw") delete canonical.mode
    delete canonical.isViewMaximized
    return persisted
  })

// Default display state is left out, so a notebook nobody switched to Preview
// or Fullscreen keeps the document shape it had before either existed.
// The maximized cell is shared by both modes, but Preview shows a maximized
// Markdown cell at its normal size: there is nothing to read more of.
export const shownMaximizedCell = (
  cells: NotebookCell[],
  maximizedCellId: string | null,
  notebookMode: NotebookMode,
): NotebookCell | undefined =>
  maximizedCellId === null
    ? undefined
    : cells.find(
        (cell) =>
          cell.id === maximizedCellId &&
          (notebookMode === "edit" || cell.type !== "markdown"),
      )

export const buildPersistPayload = (parts: ViewParts): NotebookViewState => ({
  formatVersion: NOTEBOOK_FORMAT_VERSION,
  cells: stripCellResults(parts.cells),
  focusedCellId: parts.focusedCellId ?? undefined,
  maximizedCellId: parts.maximizedCellId ?? undefined,
  notebookMode: parts.notebookMode === "preview" ? "preview" : undefined,
  fullscreen: parts.fullscreen ? true : undefined,
  settings: parts.settings,
})

type MergeLayoutOptions = {
  gridCols: number
  defaultCellH: number
  minW: number
  minH: number
}

export const mergeCellLayout = (
  savedLayout: CellLayoutItem[],
  cells: { id: string }[],
  opts: MergeLayoutOptions,
): (CellLayoutItem & { minW: number; minH: number })[] => {
  const layoutMap = new Map(savedLayout.map((l) => [l.i, l]))
  const maxY =
    savedLayout.length > 0 ? maxOf(savedLayout.map((l) => l.y + l.h)) : 0
  let nextY = maxY
  return cells.map((cell) => {
    const existing = layoutMap.get(cell.id)
    if (existing) {
      return { ...existing, minW: opts.minW, minH: opts.minH }
    }
    const item = {
      i: cell.id,
      x: 0,
      y: nextY,
      w: opts.gridCols,
      h: opts.defaultCellH,
      minW: opts.minW,
      minH: opts.minH,
    }
    nextY += opts.defaultCellH
    return item
  })
}

export const generateDefaultLayout = (
  cells: { id: string }[],
  opts: Pick<MergeLayoutOptions, "gridCols" | "defaultCellH">,
): CellLayoutItem[] =>
  cells.map((cell, i) => ({
    i: cell.id,
    x: 0,
    y: i * opts.defaultCellH,
    w: opts.gridCols,
    h: opts.defaultCellH,
  }))

export type CellGridPosition = { x: number; y: number; w: number; h: number }

// Fresh grid cells land below everything else. h = 1 is a sentinel; the
// rendered height is derived at render time via computeCellGridH.
export const nextGridSeedPosition = (
  layout: CellLayoutItem[] | undefined,
): CellGridPosition => {
  const items = layout ?? []
  const maxY = items.length > 0 ? maxOf(items.map((l) => l.y + l.h)) : 0
  return { x: 0, y: maxY, w: 12, h: 1 }
}

export const upsertCellLayout = (
  layout: CellLayoutItem[] | undefined,
  cellId: string,
  pos: CellGridPosition,
): CellLayoutItem[] => {
  const items = layout ?? []
  return items.some((l) => l.i === cellId)
    ? items.map((l) => (l.i === cellId ? { ...l, ...pos } : l))
    : [...items, { i: cellId, ...pos }]
}

// Identity-preserving so React.memo'd siblings skip re-render when one
// cell is added or removed.
export const reindexCells = (cells: NotebookCell[]): NotebookCell[] =>
  cells.map((c, i) => (c.position === i ? c : { ...c, position: i }))

export const insertCell = (
  cells: NotebookCell[],
  afterCellId: string | undefined,
  factory: typeof createCell = createCell,
  override?: { id?: string; value?: string; type?: CellType },
): NotebookCell[] => {
  const insertIndex =
    afterCellId !== undefined
      ? cells.findIndex((c) => c.id === afterCellId) + 1
      : cells.length
  const base = factory(insertIndex, override?.value ?? "")
  const patch: Partial<NotebookCell> = {}
  if (override?.id) patch.id = override.id
  if (override?.value !== undefined) patch.value = override.value
  if (override?.type) patch.type = override.type
  const created: NotebookCell =
    Object.keys(patch).length > 0 ? { ...base, ...patch } : base
  if (created.type === "markdown") delete created.paneView
  const newCell: NotebookCell =
    created.type === "markdown" || created.topHeight !== undefined
      ? created
      : { ...created, topHeight: topHeightForSql(created.value) }
  const next = [...cells]
  next.splice(insertIndex, 0, newCell)
  return reindexCells(next)
}

export const insertCellsAfter = (
  cells: NotebookCell[],
  afterCellId: string | undefined,
  inserted: NotebookCell[],
): NotebookCell[] => {
  const insertIndex =
    afterCellId !== undefined
      ? cells.findIndex((c) => c.id === afterCellId) + 1
      : cells.length
  const next = [...cells]
  next.splice(insertIndex, 0, ...inserted)
  return reindexCells(next)
}

// An inserted item starts one row into the cell it follows. Vertical
// compaction places items by row, so it keeps that cell in place and drops
// the item right below it, whatever the item's column. With no such cell, the
// first item goes to the bottom of the grid. An unsaved layout stays unsaved,
// as the default layout already follows the cell order.
export const insertCellsLayout = (
  layout: CellLayoutItem[] | undefined,
  afterCellId: string | undefined,
  inserted: { id: string; gridWidth?: number }[],
): CellLayoutItem[] | undefined => {
  if (!layout || layout.length === 0) return layout
  let next = layout
  let anchor = layout.find((l) => l.i === afterCellId)
  for (const { id, gridWidth } of inserted) {
    const w = Math.min(
      gridWidth ?? anchor?.w ?? NOTEBOOK_GRID_COLS,
      NOTEBOOK_GRID_COLS,
    )
    const position = anchor
      ? {
          x: Math.min(anchor.x, NOTEBOOK_GRID_COLS - w),
          y: anchor.y + 1,
          w,
          h: anchor.h,
        }
      : { ...nextGridSeedPosition(next), w }
    next = upsertCellLayout(next, id, position)
    anchor = { i: id, ...position }
  }
  return next
}

// Where a cell sits in the document, kept so the cell can return to the same
// place. The cell keeps its id and run history but not its rows: those stay in
// the stored snapshot and load again on return.
export type CellPlacement = {
  cell: NotebookCell
  index: number
  afterCellId: string | null
  layoutItem?: CellLayoutItem
}

export const cellPlacementsOf = (
  cells: NotebookCell[],
  layout: CellLayoutItem[] | undefined,
  cellIds: string[],
): CellPlacement[] =>
  cells.flatMap((cell, index) => {
    if (!cellIds.includes(cell.id)) return []
    const { result: _result, ...definition } = cell
    const layoutItem = layout?.find((item) => item.i === cell.id)
    return [
      {
        cell: definition,
        index,
        afterCellId: index > 0 ? cells[index - 1].id : null,
        ...(layoutItem ? { layoutItem } : {}),
      },
    ]
  })

// Placements in document order: each one lands after its recorded neighbour
// when that cell is present, else at its recorded index.
export const insertPlacedCells = (
  cells: NotebookCell[],
  placements: CellPlacement[],
): NotebookCell[] => {
  const next = [...cells]
  for (const { cell, index, afterCellId } of placements) {
    const afterIndex =
      afterCellId === null ? -1 : next.findIndex((c) => c.id === afterCellId)
    const insertIndex =
      afterIndex >= 0 || afterCellId === null
        ? afterIndex + 1
        : Math.min(index, next.length)
    next.splice(insertIndex, 0, cell)
  }
  return reindexCells(next)
}

// The cells in the order the user sees them. A list shows the notebook's
// order. A grid places the cells by its layout, so a drag changes the order
// on screen and not the notebook's: row by row, left to right, as the grid's
// vertical compaction reads it. A cell the layout does not hold yet sits
// below the others, in the notebook's order (see mergeCellLayout).
export const cellIdsInViewOrder = (
  cells: NotebookCell[],
  settings: Pick<NotebookSettings, "layoutMode" | "layout">,
): string[] => {
  const cellIds = cells.map((cell) => cell.id)
  if (settings.layoutMode !== "grid") return cellIds
  const itemOf = new Map((settings.layout ?? []).map((item) => [item.i, item]))
  const placed = cellIds.flatMap((id) => {
    const item = itemOf.get(id)
    return item ? [item] : []
  })
  placed.sort((a, b) => a.y - b.y || a.x - b.x)
  return [
    ...placed.map((item) => item.i),
    ...cellIds.filter((id) => !itemOf.has(id)),
  ]
}

// The cell the user sees take the place of the removed ones: the first one
// after them on screen, else the last one before them. Read before they go.
export const neighbourOfRemovedCells = (
  cells: NotebookCell[],
  settings: Pick<NotebookSettings, "layoutMode" | "layout">,
  removedIds: string[],
): string | undefined => {
  const order = cellIdsInViewOrder(cells, settings)
  const lastIndex = order.reduce(
    (last, id, index) => (removedIds.includes(id) ? index : last),
    -1,
  )
  if (lastIndex < 0) return undefined
  const remaining = (id: string) => !removedIds.includes(id)
  return (
    order.slice(lastIndex + 1).find(remaining) ??
    order.slice(0, lastIndex).reverse().find(remaining)
  )
}

export const removeCell = (
  cells: NotebookCell[],
  cellId: string,
): NotebookCell[] => {
  if (cells.length <= 1) return cells
  const found = cells.some((c) => c.id === cellId)
  if (!found) return cells
  return reindexCells(cells.filter((c) => c.id !== cellId))
}

export const swapCellUp = (
  cells: NotebookCell[],
  cellId: string,
): NotebookCell[] => {
  const idx = cells.findIndex((c) => c.id === cellId)
  if (idx <= 0) return cells
  const next = [...cells]
  ;[next[idx - 1], next[idx]] = [next[idx], next[idx - 1]]
  return reindexCells(next)
}

export const swapCellDown = (
  cells: NotebookCell[],
  cellId: string,
): NotebookCell[] => {
  const idx = cells.findIndex((c) => c.id === cellId)
  if (idx < 0 || idx >= cells.length - 1) return cells
  const next = [...cells]
  ;[next[idx], next[idx + 1]] = [next[idx + 1], next[idx]]
  return reindexCells(next)
}

export const duplicateCellAt = (
  cells: NotebookCell[],
  cellId: string,
  newId: string,
): NotebookCell[] => {
  const idx = cells.findIndex((c) => c.id === cellId)
  if (idx < 0) return cells
  const original = cells[idx]
  // Snapshot deferral belongs to the transferred cell's original id.
  const { deferInitialDraw: _deferInitialDraw, ...definition } = original
  const copy: NotebookCell = {
    ...definition,
    id: newId,
    position: idx + 1,
    result: null,
    lastRunStatus: carriedRunStatus(original),
    lastRunError: carriedRunError(original),
  }
  const next = [...cells]
  next.splice(idx + 1, 0, copy)
  return reindexCells(next)
}

export const setResultAt = (
  cells: NotebookCell[],
  cellId: string,
  index: number,
  result: SingleQueryResult,
  activeIndex?: number,
): NotebookCell[] =>
  cells.map((c) => {
    if (c.id !== cellId || !c.result) return c
    const results = [...c.result.results]
    results[index] = result
    const nextCellResult: CellResult = {
      ...c.result,
      results,
      ...(activeIndex !== undefined && { activeResultIndex: activeIndex }),
    }
    return { ...c, result: nextCellResult }
  })

export const buildInitialScriptResults = (
  queries: string[],
): SingleQueryResult[] =>
  queries.map((q, i) => ({
    type: i === 0 ? "running" : "queued",
    query: q,
  }))

type ApplyCellRequest = {
  id?: string | null
  name?: string | null
  value?: string | null
  preserveValue?: boolean | null
  type?: CellType | null
  mode?: CellMode | null
  autoRefresh?: AutoRefresh | null
  timeRange?: TimeRange | null
  timeShift?: string | null
  editorHeight?: number | "auto" | null
  resultHeight?: number | "auto" | null
  view?: AgentCellView | null
  chartConfig?: ChartConfig | null
  highlightConfig?: HighlightConfig | null
  formats?: ColumnFormats | null
  interactions?: CellInteractions | null
  grid?: { x: number; y: number; w: number } | null
}

type ApplyRequest = {
  layoutMode?: "list" | "grid" | null
  autoRefreshDefault?: AutoRefresh | null
  maximizedCellId?: string | null
  variables?: NotebookVariable[] | null
  timeRange?: TimeRange | null
  chartSync?: ChartSync | null
  cells: ApplyCellRequest[]
}

type AppliedDiff = {
  added: string[]
  updated: string[]
  deleted: string[]
}

export class ApplyNotebookStateError extends Error {
  readonly field?: string
  constructor(message: string, field?: string) {
    super(message)
    this.name = "ApplyNotebookStateError"
    this.field = field
  }
}

export const generateId = (): string =>
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2)

export const nextCopyLabel = (label: string): string => {
  const match = label.match(/^(.*) \(copy(?: (\d+))?\)$/)
  if (!match) return `${label} (copy)`
  const n = match[2] ? parseInt(match[2], 10) : 1
  return `${match[1]} (copy ${n + 1})`
}

// Mirrors the bottom slot: its active tab mounts a result grid only for a DQL
// result with columns, and grid-only actions reach nothing otherwise.
export const hasActiveResultGrid = (
  cell: Pick<NotebookCell, "mode" | "value" | "result">,
): boolean => {
  if (cell.mode === "draw") return false
  const frame =
    deriveStatementFrame(getQueriesFromText(cell.value), cell.result) ??
    derivePositionalFrame(cell.result)
  if (!frame) return false
  const result = (frame.slots[frame.activeSlotIndex] ?? frame.slots[0]).result
  return result?.type === "dql" && result.columns.length > 0
}

export const cloneNotebookViewStateWithCellIdMap = (
  source: NotebookViewState,
  newId: () => string = generateId,
): {
  notebookViewState: NotebookViewState
  cellIdMap: ReadonlyMap<string, string>
} => {
  const idMap = new Map<string, string>()
  const cells: NotebookCell[] = source.cells.map((cell) => {
    const id = newId()
    idMap.set(cell.id, id)
    const { deferInitialDraw: _deferInitialDraw, ...definition } = cell
    return {
      ...definition,
      id,
      result: undefined,
      lastRunStatus: carriedRunStatus(cell),
      lastRunError: carriedRunError(cell),
    }
  })

  const next: NotebookViewState = { cells }

  if (source.settings) {
    const settings: NotebookSettings = { ...source.settings }
    if (source.settings.layout) {
      settings.layout = source.settings.layout
        .filter((item) => idMap.has(item.i))
        .map((item) => ({ ...item, i: idMap.get(item.i) as string }))
    }
    if (source.settings.variables) {
      settings.variables = normalizeVariables(source.settings.variables)
    }
    next.settings = settings
  }

  if (source.maximizedCellId && idMap.has(source.maximizedCellId)) {
    next.maximizedCellId = idMap.get(source.maximizedCellId)
  }
  if (source.focusedCellId && idMap.has(source.focusedCellId)) {
    next.focusedCellId = idMap.get(source.focusedCellId)
  }

  return { notebookViewState: next, cellIdMap: idMap }
}

export const cloneNotebookViewState = (
  source: NotebookViewState,
  newId: () => string = generateId,
): NotebookViewState =>
  cloneNotebookViewStateWithCellIdMap(source, newId).notebookViewState

const normalizeQueryChart = (q: QueryChart): QueryChart => {
  const next: QueryChart = { type: q.type, yColumns: q.yColumns ?? [] }
  if (q.ohlc) next.ohlc = q.ohlc
  if (q.volume) next.volume = q.volume
  if (q.partitionByColumn) next.partitionByColumn = q.partitionByColumn
  if (q.axis) next.axis = q.axis
  if (q.enabled === false) next.enabled = false
  if (q.name) next.name = q.name
  if (q.events) next.events = q.events
  if (q.heatmap) next.heatmap = q.heatmap
  if (q.colorScale) next.colorScale = q.colorScale
  if (q.seriesColors?.length) next.seriesColors = q.seriesColors
  if (q.categoryColors?.length) next.categoryColors = q.categoryColors
  if (q.roleColors) next.roleColors = q.roleColors
  if (q.band) next.band = q.band
  if (q.range) next.range = q.range
  if (q.box) next.box = q.box
  if (q.percentStack) next.percentStack = true
  if (q.pieShape) next.pieShape = q.pieShape
  if (q.scatter) next.scatter = q.scatter
  return next
}

export const sameChartQueries = (
  next: ChartConfig["queries"],
  saved: ChartConfig["queries"] | undefined,
): boolean =>
  saved !== undefined &&
  isEqual(
    next.map((query) => (query ? normalizeQueryChart(query) : null)),
    saved.map((query) => (query ? normalizeQueryChart(query) : null)),
  )

const normalizeChartConfig = (
  cfg: ChartConfig | null | undefined,
  previousFitXAxisToData?: boolean,
): ChartConfig | undefined => {
  if (!cfg) return undefined
  const next: ChartConfig = {
    xColumn: cfg.xColumn ?? null,
    queries: cfg.queries.map((q) => (q ? normalizeQueryChart(q) : null)),
  }
  if (cfg.fitXAxisToData ?? previousFitXAxisToData) next.fitXAxisToData = true
  if (cfg.singleQuery !== undefined) next.singleQuery = cfg.singleQuery
  if (cfg.leftAxis) next.leftAxis = cfg.leftAxis
  if (cfg.rightAxis) next.rightAxis = cfg.rightAxis
  if (cfg.horizontal) next.horizontal = true
  if (cfg.scatterColorScales?.length)
    next.scatterColorScales = cfg.scatterColorScales
  if (cfg.references?.length) next.references = cfg.references
  if (cfg.visual) next.visual = cfg.visual
  if (cfg.custom) next.custom = cfg.custom
  return next
}

export const buildAppliedCells = (
  prev: NotebookCell[],
  request: ApplyRequest,
): {
  nextCells: NotebookCell[]
  diff: AppliedDiff
  resultsCleared: string[]
} => {
  const prevById = new Map(prev.map((c) => [c.id, c]))
  const seenIds = new Set<string>()
  const added: string[] = []
  const updated: string[] = []
  const resultsCleared: string[] = []

  const nextCells: NotebookCell[] = request.cells.map((req, index) => {
    const requestedId =
      typeof req.id === "string" && req.id.length > 0 ? req.id : undefined
    if (requestedId && seenIds.has(requestedId)) {
      throw new ApplyNotebookStateError(
        `Duplicate cell id "${requestedId}" in request.`,
        "cells",
      )
    }

    const existing = requestedId ? prevById.get(requestedId) : undefined
    if (requestedId && !existing) {
      throw new ApplyNotebookStateError(
        `Unknown cell id "${requestedId}". Omit id to create a new cell; use an id from the current notebook to update one.`,
        "cells",
      )
    }
    const id = requestedId ?? generateId()
    if (existing) seenIds.add(existing.id)
    else seenIds.add(id)

    // apply_notebook_state is a PUT: each requested cell fully describes
    // itself — the value either verbatim or as an explicit preserve.
    const preserve = req.preserveValue === true
    if (preserve && typeof req.value === "string") {
      throw new ApplyNotebookStateError(
        `Cell at index ${index} provides both value and preserve_value:true. Send exactly one per cell.`,
        "cells",
      )
    }
    if (!preserve && typeof req.value !== "string") {
      throw new ApplyNotebookStateError(
        `Cell at index ${index} has no value. Send the full SQL text, or preserve_value:true to keep an existing cell's value unchanged.`,
        "cells",
      )
    }
    const value = preserve ? existing?.value : (req.value ?? undefined)
    if (value === undefined) {
      throw new ApplyNotebookStateError(
        `Cell at index ${index} sets preserve_value:true without an existing cell id. New cells must send value.`,
        "cells",
      )
    }
    const existingKind: CellType = existing?.type ?? "sql"
    if (existing && req.type != null && req.type !== existingKind) {
      throw new ApplyNotebookStateError(
        `Cell "${existing.id}" is ${existingKind}; cell kind cannot change. Delete it and add a new cell.`,
        "cells",
      )
    }
    const resolvedType: CellType | undefined = existing
      ? existing.type
      : (req.type ?? undefined)

    // A markdown cell can carry a stored mode only through legacy import
    // leakage; inheriting it would make every apply that preserves the cell
    // fail on advice the agent already followed. Dropping it heals the cell
    // on write — only an explicitly requested mode is the agent's error.
    const resolvedMode: CellMode | undefined =
      resolvedType === "markdown"
        ? undefined
        : req.view === "editor"
          ? undefined
          : req.mode === undefined || req.mode === null
            ? existing?.mode
            : req.mode

    // PUT semantics: a non-empty string sets the name, null/"" clears it.
    const resolvedName =
      typeof req.name === "string" && req.name.length > 0 ? req.name : undefined

    if (resolvedName !== undefined && exceedsCellNameLimit(resolvedName)) {
      throw new ApplyNotebookStateError(
        `Cell at index ${index} has a ${resolvedName.length}-character name, over the ${MAX_CELL_NAME_LENGTH}-character limit.`,
        "cells",
      )
    }

    const chartConfig = normalizeChartConfig(
      req.chartConfig,
      existing?.chartConfig?.fitXAxisToData,
    )
    const boundsProblem = chartAxisBoundsProblem(
      chartConfig,
      existing?.chartConfig,
    )
    if (boundsProblem)
      throw new ApplyNotebookStateError(
        `Cell at index ${index} has an invalid ${boundsProblem.side}_axis. ${boundsProblem.message}`,
        "cells",
      )
    // PUT semantics like chartConfig: an omitted config clears the rules.
    const highlightConfig = req.highlightConfig ?? undefined

    // Markdown cells hold prose, not editor SQL, so they're exempt from the cap.
    if (
      !preserve &&
      resolvedType !== "markdown" &&
      exceedsCellLineLimit(value)
    ) {
      throw new ApplyNotebookStateError(
        `Cell at index ${index} has ${value.split("\n").length} lines, over the ${MAX_CELL_LINES}-line limit. Split it into multiple cells.`,
        "cells",
      )
    }

    if (resolvedType === "markdown") {
      if (req.mode != null) {
        throw new ApplyNotebookStateError(
          `Cell at index ${index} is a markdown cell and cannot have a mode. Omit mode and chart_config for markdown cells.`,
          "cells",
        )
      }
      if (req.chartConfig != null) {
        throw new ApplyNotebookStateError(
          `Cell at index ${index} is a markdown cell and cannot have a chart_config.`,
          "cells",
        )
      }
      if (req.highlightConfig != null) {
        throw new ApplyNotebookStateError(
          `Cell at index ${index} is a markdown cell and cannot have a highlight_config.`,
          "cells",
        )
      }
    }

    const drawsOwnChart = Boolean(
      req.chartConfig?.visual || req.chartConfig?.custom,
    )
    // SQL editing leaves dormant chart slots intact. Let a readback be echoed
    // on that same SQL without pruning those slots or accepting new mismatches.
    const keepsChartQueries =
      chartConfig &&
      value === existing?.value &&
      sameChartQueries(chartConfig.queries, existing.chartConfig?.queries)
    if (
      req.chartConfig &&
      !drawsOwnChart &&
      !keepsChartQueries &&
      req.chartConfig.queries.length > 0
    ) {
      const statementCount = getQueriesFromText(value).length
      if (
        statementCount > 0 &&
        req.chartConfig.queries.length !== statementCount
      ) {
        throw new ApplyNotebookStateError(
          `Cell at index ${index} has ${req.chartConfig.queries.length} chart queries but ${statementCount} ;-split statement${statementCount === 1 ? "" : "s"}. Send exactly one entry per statement (index-aligned); apply replaces all per-query configs.`,
          "cells",
        )
      }
    }
    if (
      !drawsOwnChart &&
      !keepsChartQueries &&
      chartConfig?.queries.some(candlestickMissingOhlc)
    ) {
      throw new ApplyNotebookStateError(
        `Cell at index ${index} has a candlestick query with no ohlc mapping or fewer than four distinct OHLC columns.`,
        "cells",
      )
    }

    if (hasExplicitModeForEditor(req.mode, req.view)) {
      throw new ApplyNotebookStateError(
        `Cell at index ${index} combines an explicit mode with view "editor". Editor view clears the stored result and hides the result pane. Set mode to null to request an editor-only view.`,
        "cells",
      )
    }

    const isDraw = resolvedMode === "draw"
    const dimensionCell: NotebookCell = {
      ...(existing ?? { id, position: index, value, type: resolvedType }),
      value,
      chartConfig,
    }
    if (isDraw) dimensionCell.mode = "draw"
    else delete dimensionCell.mode
    const validation = validateAgentCellDimensions(dimensionCell, {
      editorHeight: req.editorHeight,
      resultHeight: req.resultHeight,
      view: req.view,
    })
    if (!validation.ok) {
      const { issue } = validation
      if (issue.reason === "invalid_view") {
        throw new ApplyNotebookStateError(
          `Cell at index ${index} has an invalid view; use editor, result, or editor_result.`,
          "cells",
        )
      }
      if (issue.reason === "invalid_type") {
        throw new ApplyNotebookStateError(
          `Cell at index ${index} has an invalid ${issue.field}; use a number, auto, or null.`,
          "cells",
        )
      }
      if (issue.reason === "below_minimum") {
        const message =
          issue.field === "editor_height"
            ? `Cell at index ${index} has an editor_height below its minimum.`
            : `Cell at index ${index} has result_height ${issue.value}px; minimum is ${issue.limit}px.`
        throw new ApplyNotebookStateError(message, "cells")
      }
      throw new ApplyNotebookStateError(
        `Cell at index ${index} has ${issue.field} ${issue.value}px; maximum is ${issue.limit}px.`,
        "cells",
      )
    }
    const { dimensions } = validation
    const dimensionsPatch = agentCellDimensionsPatch(dimensionCell, dimensions)
    if (req.view == null && !existing && isDraw) {
      dimensionsPatch.paneView = "result"
    }
    const autoRefresh =
      req.autoRefresh != null && resolvedType !== "markdown"
        ? req.autoRefresh
        : undefined
    const timeRange =
      req.timeRange != null && resolvedType !== "markdown"
        ? req.timeRange
        : undefined
    const timeShift =
      req.timeShift != null && resolvedType !== "markdown"
        ? req.timeShift
        : undefined

    if (req.grid) {
      const gridError = cellGridBoundsError(req.grid)
      if (gridError) {
        throw new ApplyNotebookStateError(
          `Cell at index ${index} has invalid grid placement: ${gridError}`,
          "cells",
        )
      }
    }

    if (existing) {
      updated.push(existing.id)
      const valueChanged = existing.value !== value
      // Results carry over by statement content: unchanged statements keep
      // theirs, zero survivors collapse the frame. A released cell (result on
      // disk only) keeps its snapshot — hydration reconciles it on load.
      let next: NotebookCell = {
        ...existing,
        id: existing.id,
        position: index,
        value,
        result: valueChanged
          ? reconcileCellResultForValue(existing.result, value)
          : existing.result,
      }
      const resultDropped =
        valueChanged && existing.result != null && next.result === null
      if (resultDropped) {
        // The whole frame is gone — collapse the run outcome into recorded
        // history the way a release would. The record describes the last run
        // that actually happened; only a run rewrites it.
        const carried = carriedRunStatus(existing)
        const carriedError = carriedRunError(existing)
        if (carried !== undefined) next.lastRunStatus = carried
        if (carriedError !== undefined) next.lastRunError = carriedError
        else delete next.lastRunError
        resultsCleared.push(existing.id)
      }
      if (isDraw) next.mode = "draw"
      else {
        delete next.mode
        delete next.deferInitialDraw
      }
      if ((existing.mode === "draw") !== isDraw) {
        Object.assign(next, cellModeChangePatch(next, resolvedMode ?? "run"))
      }
      if (chartConfig !== undefined) next.chartConfig = chartConfig
      else delete next.chartConfig
      if (highlightConfig !== undefined) next.highlightConfig = highlightConfig
      else delete next.highlightConfig
      // PUT like highlightConfig: omitted clears.
      if (req.formats) next.formats = req.formats
      else delete next.formats
      if (req.interactions) next.interactions = req.interactions
      else delete next.interactions
      if (autoRefresh !== undefined) next.autoRefresh = autoRefresh
      else delete next.autoRefresh
      if (timeRange !== undefined) next.timeRange = timeRange
      else delete next.timeRange
      if (timeShift !== undefined) next.timeShift = timeShift
      else delete next.timeShift
      if (req.view === "editor" && cellHasRunOutcome(existing)) {
        next = discardCellResult(next)
        if (!resultsCleared.includes(existing.id)) {
          resultsCleared.push(existing.id)
        }
      }
      Object.assign(next, dimensionsPatch)
      if (resolvedType !== "markdown") {
        next.paneView ??= "editor_result"
        if (valueChanged && !next.topResized) {
          const estimated = topHeightForSql(value)
          if (
            existing.topHeight == null ||
            estimated !== topHeightForSql(existing.value)
          ) {
            next.topHeight = estimated
          }
        }
      }
      if (resolvedName !== undefined) next.name = resolvedName
      else delete next.name
      return next
    }

    added.push(id)
    const created: NotebookCell = {
      id,
      position: index,
      value,
    }
    if (resolvedName !== undefined) created.name = resolvedName
    if (resolvedType === "markdown") {
      created.type = "markdown"
      Object.assign(created, dimensionsPatch)
      return created
    }
    created.topHeight = topHeightForSql(value)
    created.paneView = "editor_result"
    if (resolvedMode === "draw") created.mode = "draw"
    if (chartConfig !== undefined) created.chartConfig = chartConfig
    if (highlightConfig !== undefined) created.highlightConfig = highlightConfig
    if (req.formats) created.formats = req.formats
    if (req.interactions) created.interactions = req.interactions
    if (autoRefresh !== undefined) created.autoRefresh = autoRefresh
    if (timeRange !== undefined) created.timeRange = timeRange
    if (timeShift !== undefined) created.timeShift = timeShift
    // Draw cells are double-view from creation (chart visible immediately),
    // so seed bottomHeight with the chart default. Run cells stay single-
    // view (no bottomHeight) until the user runs them.
    if (resolvedMode === "draw") {
      created.bottomHeight = DEFAULT_CHART_BOTTOM_HEIGHT
    }
    Object.assign(created, dimensionsPatch)
    return created
  })

  if (nextCells.length === 0) {
    throw new ApplyNotebookStateError(
      "Request cells array is empty; a notebook must have at least one cell.",
      "cells",
    )
  }

  if (nextCells.length > MAX_NOTEBOOK_CELLS) {
    throw new ApplyNotebookStateError(
      `Request would result in ${nextCells.length} cells; a notebook can have at most ${MAX_NOTEBOOK_CELLS}.`,
      "cells",
    )
  }

  const deleted = prev.filter((c) => !seenIds.has(c.id)).map((c) => c.id)

  return { nextCells, diff: { added, updated, deleted }, resultsCleared }
}

export const buildAppliedLayout = (
  request: ApplyRequest,
  nextCells: NotebookCell[],
  prevLayout: CellLayoutItem[] | undefined,
  defaults: { gridCols: number; rowHeight: number; marginY: number },
  resultStatusOf: CellResultStatusReader,
): CellLayoutItem[] => {
  const prevById = new Map((prevLayout ?? []).map((l) => [l.i, l]))
  let nextY = 0
  return nextCells.map((cell, i) => {
    const req = request.cells[i]
    const h = computeCellGridH(
      cell,
      defaults.rowHeight,
      defaults.marginY,
      isExpectingResult(cell, resultStatusOf(cell.id)),
    )
    if (req?.grid) {
      const item = {
        i: cell.id,
        x: req.grid.x,
        y: req.grid.y,
        w: req.grid.w,
        h,
      }
      nextY = Math.max(nextY, req.grid.y + h)
      return item
    }
    const existing = prevById.get(cell.id)
    if (existing) {
      nextY = Math.max(nextY, existing.y + h)
      return existing.h === h ? existing : { ...existing, h }
    }
    const item: CellLayoutItem = {
      i: cell.id,
      x: 0,
      y: nextY,
      w: defaults.gridCols,
      h,
    }
    nextY += h
    return item
  })
}

export type NotebookDocumentState = {
  cells: NotebookCell[]
  settings: NotebookSettings
  maximizedCellId: string | null
}

export const buildAppliedNotebookState = (
  current: NotebookDocumentState,
  request: ApplyRequest,
  resultStatusOf: CellResultStatusReader,
): NotebookDocumentState & { diff: AppliedDiff; resultsCleared: string[] } => {
  const { nextCells, diff, resultsCleared } = buildAppliedCells(
    current.cells,
    request,
  )
  const targetLayoutMode =
    request.layoutMode === undefined || request.layoutMode === null
      ? current.settings.layoutMode
      : request.layoutMode

  let nextSettings = current.settings
  if (targetLayoutMode === "grid") {
    nextSettings = {
      ...nextSettings,
      layoutMode: "grid",
      layout: buildAppliedLayout(
        request,
        nextCells,
        current.settings.layout,
        {
          gridCols: NOTEBOOK_GRID_COLS,
          rowHeight: NOTEBOOK_GRID_ROW_HEIGHT,
          marginY: NOTEBOOK_GRID_MARGIN_Y,
        },
        resultStatusOf,
      ),
    }
  } else if (request.layoutMode !== undefined && request.layoutMode !== null) {
    nextSettings = { ...nextSettings, layoutMode: request.layoutMode }
  }
  if (
    request.autoRefreshDefault !== undefined &&
    request.autoRefreshDefault !== null
  ) {
    nextSettings = {
      ...nextSettings,
      autoRefreshDefault: request.autoRefreshDefault,
    }
  }
  if (request.variables !== undefined) {
    nextSettings = { ...nextSettings, variables: request.variables ?? [] }
  }
  if (request.timeRange !== undefined) {
    const { timeRange: _timeRange, ...withoutTimeRange } = nextSettings
    nextSettings = request.timeRange
      ? { ...withoutTimeRange, timeRange: request.timeRange }
      : withoutTimeRange
  }
  if (request.chartSync !== undefined && request.chartSync !== null) {
    nextSettings = { ...nextSettings, chartSync: request.chartSync }
  }

  let nextMaximizedCellId = current.maximizedCellId
  if (request.maximizedCellId !== undefined) {
    const id = request.maximizedCellId
    nextMaximizedCellId = id && nextCells.some((c) => c.id === id) ? id : null
  } else if (
    nextMaximizedCellId &&
    !nextCells.some((c) => c.id === nextMaximizedCellId)
  ) {
    nextMaximizedCellId = null
  }

  return {
    cells: nextCells,
    settings: nextSettings,
    maximizedCellId: nextMaximizedCellId,
    diff,
    resultsCleared,
  }
}

export const attachScriptSummary = (
  cells: NotebookCell[],
  cellId: string,
  summary: NonNullable<CellResult["script"]>,
): NotebookCell[] =>
  cells.map((c) => {
    if (c.id !== cellId || !c.result) return c
    return { ...c, result: { ...c.result, script: summary } }
  })
