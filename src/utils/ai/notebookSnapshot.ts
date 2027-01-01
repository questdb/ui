import { checkCustomOption } from "../../scenes/Editor/Notebook/customChart/prepareCustomOption"
import { getQueriesFromText } from "../../scenes/Editor/Monaco/utils"
import {
  chartFetchTimes,
  oldestPlottedFetchTime,
  resolveDraw,
  toChartResult,
} from "../../scenes/Editor/Notebook/DrawCanvas/drawCanvasUtils"
import { presetDraw } from "../../scenes/Editor/Notebook/DrawCanvas/presetOutcome"
import { lightColors } from "../../theme"
import { readNotice, readResult } from "../tools/agentReadPolicy"
import {
  getController,
  type CellRefreshView,
  type NotebookController,
} from "../notebooks/notebookController"
import { enqueueBufferTask } from "../notebooks/notebookBufferQueue"
import { readNotebookBufferMeta } from "../notebooks/notebookDexieView"
import { NotebookToolError } from "../notebooks/notebookToolError"
import {
  sanitizeForPromptContext,
  stringifyForPromptContext,
} from "./sanitizeForPromptContext"
import type {
  AgentCellView,
  AutoRefresh,
  CellLayoutItem,
  NotebookCell,
  NotebookMode,
  NotebookSettings,
  DeclareEntry,
  TimeRange,
} from "../../store/notebook"
import type { UserActionDigest } from "../../providers/AIConversationProvider/types"
import type { WorkspaceInfo } from "./executeAIFlow"
import { normalizeVariables } from "../../scenes/Editor/Notebook/variables/normalizeVariables"
import {
  fetchedValuesEntry,
  isQueryList,
  type VariableValuesEntry,
} from "../../scenes/Editor/Notebook/variables/options/fetchVariableOptions"
import { getNotebookGlobals } from "../../store/notebookGlobals"
import {
  agentCellPaneDimensions,
  agentCellPresentation,
  configuredAgentCellPresentation,
} from "../../scenes/Editor/Notebook/cellSizing"
import type { CellResultStatus } from "../../scenes/Editor/Notebook/resultHydration/cellResultHydration"
import { getCellRunStatus, type RunStatus } from "./runStatus"
import type {
  ChartConfig,
  QueryChart,
} from "../../scenes/Editor/Notebook/CellChart/chartTypes"
import { referencesNeedRead } from "../../scenes/Editor/Notebook/CellChart/chartReferences"
import { isHighlightHue } from "../../components/ResultGrid/highlight/types"
import { loadPassiveResultStatusReader } from "../notebooks/notebookResultStatus"
import { storedListValues } from "../notebooks/notebookVariableOptions"

import {
  toHighlightConfigWire,
  type HighlightConfigWire,
} from "../tools/highlightConfigWire"
import {
  hiddenVariableValues,
  storedVariableToWire,
  type HiddenVariableValues,
  type NotebookVariableWire,
} from "../tools/variablesWire"
import { cellDashboardWire, visualToWire } from "../tools/dashboardWire"
import { writableSetting } from "../tools/notebookSettingsWire"
import {
  currentRenderReport,
  renderReportWire,
  restrictedRenderReport,
  type ReportFrameVersion,
  type RenderReportWire,
} from "../../scenes/Editor/Notebook/renderReports"

type ChartQueryWire = {
  type: string
  y_columns: string[]
  ohlc?: { open: string; high: string; low: string; close: string }
  volume?: string
  partition_by_column?: string
  axis?: "left" | "right"
  enabled?: boolean
  name?: string
  events?: { time?: string; end?: string; label?: string; tone?: string }
  heatmap?: { y: string; value: string }
  color_scale?: QueryChart["colorScale"]
  series_colors?: QueryChart["seriesColors"]
  category_colors?: (Omit<
    NonNullable<QueryChart["categoryColors"]>[number],
    "metric"
  > & {
    metric: string | null
  })[]
  role_colors?: QueryChart["roleColors"]
  band?: { lower: string; upper: string }
  range?: { start: string; end: string }
  box?: { min: string; q1: string; median: string; q3: string; max: string }
  percent_stack?: boolean
  pie_shape?: string
  scatter?: { size?: string; color?: string }
}

export type { HighlightConfigWire }

export type ChartConfigWire = {
  x_column: string | null
  fit_x_axis_to_data: boolean
  queries: (ChartQueryWire | null)[]
  single_query?: number
  left_axis?: ChartConfig["leftAxis"]
  right_axis?: ChartConfig["rightAxis"]
  horizontal?: boolean
  scatter_color_scales?: ChartConfig["scatterColorScales"]
  references?: ChartConfig["references"]
  visual?: ReturnType<typeof visualToWire>
  // The custom ECharts option, as the JSON text set_cell_custom_chart takes.
  custom_option_json?: string
}

// Stored notebook configuration and, only with Read, compact runtime summaries.
// Query datasets themselves are never part of the notebook snapshot.
export type NotebookContextCell = {
  id: string
  preview: string
  // Set only when the value exceeds PREVIEW_MAX. A preview is never the full
  // value to echo back — read the cell with get_cell when rewriting it.
  preview_truncated?: true
  full_length?: number
  name?: string
  // Omitted for SQL cells (the default); "markdown" for prose cells (rendered,
  // never executed).
  type?: "sql" | "markdown"
  mode: "run" | "draw" | null
  auto_refresh?: AutoRefresh
  time_range?: TimeRange
  time_shift?: string
  editor_height: number | "auto"
  result_height: number | "auto" | null
  view: AgentCellView | null
  chart_config?: ChartConfigWire | null
  highlight_config?: HighlightConfigWire
  // The dashboard fields (see cellDashboardWire): apply_notebook_state
  // replaces them, so they are shown to be sent back.
  formats?: Record<string, unknown>
  interactions?: Record<string, unknown>
  last_run_status?: RunStatus
  last_run_error_summary?: string
  // Live-only: present for the mounted notebook alone. Absence never means
  // "not refreshing" or "not blocked".
  refreshing?: true
  last_refresh_error?: string
  auto_refresh_blocked?: "contains_write"
  // Live-only, draw cells: when the data the chart currently shows was
  // fetched (epoch ms). Absent while no chart data is loaded, and for a loaded
  // chart whose marks have no known fetch time: one that draws none, or a
  // custom chart that does not draw from one statement alone.
  refreshed_at?: number
  read_withheld?: string
  current_references?: ChartConfig["references"]
  current_order_book_sides?: { ask_value?: string; bid_value?: string }
  grid?: { x: number; y: number; w: number }
}

export type NotebookContextSnapshot =
  | {
      status: "ok"
      buffer_id: number
      label: string
      layout_mode: "list" | "grid"
      // Absent when the notebook has no configured default.
      auto_refresh_default?: AutoRefresh
      maximized_cell_id: string | null
      notebook_mode: NotebookMode
      fullscreen: boolean
      // Same wire shape apply_notebook_state / apply_global_variables accept.
      // A value or selection that was not authored reads as null: "keep".
      variables?: NotebookVariableWire[]
      global_variables?: NotebookVariableWire[]
      // Read only: the hidden values, and what the query lists have loaded.
      current_variable_values?: HiddenVariableValues
      current_global_variable_values?: HiddenVariableValues
      variable_values?: VariableValuesEntry[]
      time_range?: TimeRange
      read_withheld?: string
      chart_sync?: { crosshair: "off" | "line" | "tooltip"; zoom: boolean }
      cells: NotebookContextCell[]
    }
  | {
      status: "archived" | "deleted"
      buffer_id: number
      label?: string
    }

const PREVIEW_MAX = 120
const ERROR_MAX = 200

export const loadNotebookResultStatusReader = (
  bufferId: number,
  controller?: Pick<NotebookController, "readResultStatus">,
): Promise<(cellId: string) => CellResultStatus> =>
  controller?.readResultStatus
    ? Promise.resolve(controller.readResultStatus)
    : loadPassiveResultStatusReader(bufferId)

const truncate = (s: string, max: number): string =>
  s.length <= max ? s : `${s.slice(0, max - 3)}...`

const errorSummary = (error: string): string =>
  sanitizeForPromptContext(truncate(error, ERROR_MAX))

const escapeNewlines = (s: string): string => s.replace(/\n/g, "\\n")

// Keep structured read payloads faithful to the stored cell value. The
// pseudo-XML prompt wrapper applies its delimiter guard at formatting time.
const preview = (value: string): string =>
  escapeNewlines(truncate(value, PREVIEW_MAX))

export const toChartConfigWire = (cfg: ChartConfig): ChartConfigWire => ({
  x_column: cfg.xColumn,
  fit_x_axis_to_data: cfg.fitXAxisToData ?? false,
  queries: cfg.queries.map((q) =>
    q == null
      ? null
      : {
          type: q.type,
          y_columns: q.yColumns,
          ...(q.ohlc ? { ohlc: q.ohlc } : {}),
          ...(q.volume ? { volume: q.volume } : {}),
          ...(q.partitionByColumn
            ? { partition_by_column: q.partitionByColumn }
            : {}),
          ...(q.axis ? { axis: q.axis } : {}),
          ...(q.enabled === false ? { enabled: false } : {}),
          ...(q.name != null ? { name: q.name } : {}),
          ...(q.events ? { events: q.events } : {}),
          ...(q.heatmap ? { heatmap: q.heatmap } : {}),
          ...(isHighlightHue(q.colorScale) && { color_scale: q.colorScale }),
          ...(q.seriesColors?.length && { series_colors: q.seriesColors }),
          ...(q.categoryColors?.length && {
            category_colors: q.categoryColors.map((pin) => ({
              ...pin,
              metric: pin.metric ?? null,
            })),
          }),
          ...(q.roleColors && { role_colors: q.roleColors }),
          ...(q.band ? { band: q.band } : {}),
          ...(q.range ? { range: q.range } : {}),
          ...(q.box ? { box: q.box } : {}),
          ...(q.percentStack ? { percent_stack: true } : {}),
          ...(q.pieShape ? { pie_shape: q.pieShape } : {}),
          ...(q.scatter ? { scatter: q.scatter } : {}),
        },
  ),
  ...(cfg.singleQuery !== undefined ? { single_query: cfg.singleQuery } : {}),
  ...(cfg.leftAxis ? { left_axis: cfg.leftAxis } : {}),
  ...(cfg.rightAxis ? { right_axis: cfg.rightAxis } : {}),
  ...(cfg.horizontal ? { horizontal: true } : {}),
  ...(cfg.scatterColorScales?.length && {
    scatter_color_scales: cfg.scatterColorScales,
  }),
  ...(cfg.references?.length && !referencesNeedRead(cfg.references)
    ? { references: cfg.references }
    : {}),
  ...(cfg.visual ? { visual: visualToWire(cfg.visual) } : {}),
  ...(cfg.custom
    ? { custom_option_json: JSON.stringify(cfg.custom.option) }
    : {}),
})

const currentProtectedChartSettings = (cfg: ChartConfig | undefined) => {
  const book = cfg?.visual?.book
  return {
    ...(referencesNeedRead(cfg?.references) && {
      current_references: cfg?.references,
    }),
    ...(book && {
      current_order_book_sides: {
        ask_value: book.askValue,
        bid_value: book.bidValue,
      },
    }),
  }
}

const highlightConfigWire = (
  cell: NotebookCell,
): HighlightConfigWire | undefined =>
  cell.highlightConfig ? toHighlightConfigWire(cell.highlightConfig) : undefined

const drawFrameTime = (cell: NotebookCell): number | undefined => {
  const { result: frame, chartConfig: config } = cell
  if (cell.mode !== "draw" || !frame) return
  const queries = getQueriesFromText(cell.value)
  const chart = toChartResult(frame, queries)
  if (chart.kind !== "settled") return
  const clock = chartFetchTimes.get(frame)
  if (clock && clock.config === config) return clock.fetchedAt

  // The frame may have loaded before the renderer mounts. A preset can
  // already tell which statements supply marks; never guess custom bindings.
  if (config?.custom) return
  if (config?.visual) {
    const source = config.visual.source ?? 0
    return oldestPlottedFetchTime(frame, queries, [source], undefined)
  }
  if (
    !chart.results.length &&
    !chart.hadError &&
    config?.singleQuery === undefined
  ) {
    // An entirely empty frame still reports when it finished loading. There
    // are no plotted rows whose age a later empty result could obscure.
    let latest: number | undefined
    for (const result of frame.results) {
      if (result.type === "dql" && result.fetchedAt !== undefined)
        latest = Math.max(latest ?? 0, result.fetchedAt)
    }
    return latest
  }
  const { plotted } = presetDraw({
    results: chart.results,
    resolution: resolveDraw(queries, chart.results, config),
    config,
    statementErrors: undefined,
    formats: cell.formats ?? {},
    context: {},
  })
  return oldestPlottedFetchTime(frame, queries, plotted ?? [], undefined)
}

const drawFrameFields = (
  cell: NotebookCell,
): Pick<NotebookContextCell, "refreshed_at"> => {
  const fetchedAt = drawFrameTime(cell)
  return fetchedAt === undefined ? {} : { refreshed_at: fetchedAt }
}

// Forwards ONLY status + trimmed error — no columns, rows, or counts.
const lastRunSummary = (
  cell: NotebookCell,
): Pick<NotebookContextCell, "last_run_status" | "last_run_error_summary"> => {
  const { status, error } = getCellRunStatus(cell)
  if (status === "error") {
    return {
      last_run_status: "error",
      last_run_error_summary: errorSummary(error ?? ""),
    }
  }
  return { last_run_status: status }
}

// The refresh channel is separate from run history: `last_run_status` stays
// the outcome of the last completed RUN, while these describe the last
// refresh round. Both grid and chart cells report here.
const refreshFields = (
  view: CellRefreshView | undefined,
): Pick<
  NotebookContextCell,
  "refreshing" | "last_refresh_error" | "auto_refresh_blocked"
> => {
  if (!view) return {}
  return {
    ...(view.refreshing ? { refreshing: true as const } : {}),
    ...(view.lastRefreshError !== undefined
      ? { last_refresh_error: errorSummary(view.lastRefreshError) }
      : {}),
    ...(view.autoRefreshBlocked !== undefined
      ? { auto_refresh_blocked: view.autoRefreshBlocked }
      : {}),
  }
}

type CellTimeWire = {
  time_range?: TimeRange
  time_shift?: string
}

const cellTimeWire = (cell: NotebookCell): CellTimeWire => {
  if (cell.type === "markdown") return {}
  const out: CellTimeWire = {}
  if (cell.timeRange) out.time_range = cell.timeRange
  if (cell.timeShift) out.time_shift = cell.timeShift
  return out
}

const buildCell = (
  cell: NotebookCell,
  gridByCellId: Map<string, CellLayoutItem>,
  layoutMode: "list" | "grid",
  refreshState: ReadonlyMap<string, CellRefreshView> | undefined,
  resultStatus: CellResultStatus,
  canReadResults: boolean,
): NotebookContextCell => {
  const dimensions = agentCellPaneDimensions(cell)
  const presentation = canReadResults
    ? agentCellPresentation(cell, resultStatus)
    : configuredAgentCellPresentation(cell)
  const out: NotebookContextCell = {
    id: cell.id,
    preview: preview(cell.value),
    editor_height: dimensions.editorHeight,
    result_height: dimensions.resultHeight,
    ...presentation,
    ...readResult(canReadResults, () => ({
      ...lastRunSummary(cell),
      ...refreshFields(refreshState?.get(cell.id)),
      ...drawFrameFields(cell),
      ...currentProtectedChartSettings(cell.chartConfig),
    })),
  }
  if (cell.value.length > PREVIEW_MAX) {
    out.preview_truncated = true
    out.full_length = cell.value.length
  }
  if (cell.name != null) out.name = cell.name
  if (cell.type === "markdown") out.type = "markdown"
  if (cell.autoRefresh !== undefined) out.auto_refresh = cell.autoRefresh
  Object.assign(out, cellTimeWire(cell))
  const chartConfig = cell.chartConfig
  if (chartConfig && Array.isArray(chartConfig.queries)) {
    out.chart_config = toChartConfigWire(chartConfig)
  }
  const highlightConfig = highlightConfigWire(cell)
  if (highlightConfig) out.highlight_config = highlightConfig
  Object.assign(out, cellDashboardWire(cell))
  if (layoutMode === "grid") {
    const g = gridByCellId.get(cell.id)
    if (g) {
      out.grid = {
        x: g.x,
        y: g.y,
        w: g.w,
      }
    }
  }
  return out
}

export const buildSnapshot = async (
  bufferId: number,
  canReadResults = false,
): Promise<NotebookContextSnapshot | null> => {
  const controller = getController(bufferId)
  const meta = await enqueueBufferTask(bufferId, () =>
    readNotebookBufferMeta(bufferId),
  )
  if (meta.kind === "not_a_notebook") return null
  if (meta.kind === "deleted") {
    return { status: "deleted", buffer_id: bufferId }
  }
  if (meta.kind === "archived") {
    return { status: "archived", buffer_id: bufferId, label: meta.label }
  }
  const view = controller ? await controller.readView() : meta.view
  const refreshState = controller?.readRefreshState?.()
  const variables = normalizeVariables(view.settings?.variables)
  const variableValues = canReadResults
    ? await readVariableValues(
        bufferId,
        { ...view.settings, variables },
        controller,
      )
    : []
  const resultStatusOf = canReadResults
    ? await loadNotebookResultStatusReader(bufferId, controller)
    : () => "unrequested" as const
  const cells: NotebookCell[] = view.cells
  const settings: NotebookSettings = view.settings ?? {}
  const maximizedCellId = view.maximizedCellId ?? null

  const layoutMode: "list" | "grid" = settings.layoutMode ?? "list"
  const gridByCellId = new Map<string, CellLayoutItem>(
    (settings.layout ?? []).map((l) => [l.i, l]),
  )

  const out: NotebookContextSnapshot = {
    status: "ok",
    ...readNotice(canReadResults),
    buffer_id: bufferId,
    label: meta.label,
    layout_mode: layoutMode,
    maximized_cell_id: maximizedCellId,
    notebook_mode: view.notebookMode ?? "edit",
    fullscreen: view.fullscreen ?? false,
    cells: cells.map((c) =>
      buildCell(
        c,
        gridByCellId,
        layoutMode,
        refreshState,
        resultStatusOf(c.id),
        canReadResults,
      ),
    ),
  }
  // Absence stays observable: with no configured default, nothing polls.
  if (settings.autoRefreshDefault !== undefined) {
    out.auto_refresh_default = settings.autoRefreshDefault
  }
  if (variables.length > 0) {
    out.variables = variables.map(storedVariableToWire)
    if (canReadResults) {
      out.current_variable_values = hiddenVariableValues(variables)
    }
  }
  const globals = normalizeVariables((await getNotebookGlobals())?.variables)
  if (globals.length > 0) {
    out.global_variables = globals.map(storedVariableToWire)
    if (canReadResults) {
      out.current_global_variable_values = hiddenVariableValues(globals)
    }
  }
  if (variableValues.length > 0) out.variable_values = variableValues
  if (settings.timeRange) {
    out.time_range = settings.timeRange
  }
  if (settings.chartSync) out.chart_sync = settings.chartSync
  return out
}

// An open notebook answers with what its lists have now. A closed one knows
// only what is stored, which has no errors.
export const readVariableValues = async (
  bufferId: number,
  settings: NotebookSettings = {},
  controller: NotebookController | undefined,
): Promise<VariableValuesEntry[]> => {
  const lists = (settings.variables ?? []).filter(isQueryList)
  if (lists.length === 0) return []
  const readLive = controller?.readVariableValues
  if (readLive)
    return lists.map(({ name }) => fetchedValuesEntry(name, readLive(name)))
  const stored = await storedListValues(bufferId, settings)
  return lists.map(({ name }) => fetchedValuesEntry(name, stored[name]))
}

const KEEPS_VALUE = "(keep the current value)"

const describeVariable = (variable: NotebookVariableWire): string => {
  if (variable.kind === "list") {
    const selected =
      variable.selected === null
        ? KEEPS_VALUE
        : variable.selected === "all"
          ? "all"
          : stringifyForPromptContext(variable.selected.map((o) => o.value))
    return `list ${selected}${variable.multi ? " (multi)" : ""}`
  }
  const value =
    variable.value === null
      ? KEEPS_VALUE
      : stringifyForPromptContext(variable.value)
  return variable.kind === "text" ? `text ${value}` : value
}

// YAML-ish shape — stable regardless of escape characters in cell values.
// Custom options can be long; every turn carries this block, so a long one is
// named, not repeated.
const CONTEXT_OPTION_MAX = 2000

const contextChartConfig = (config: ChartConfigWire) =>
  config.custom_option_json &&
  config.custom_option_json.length > CONTEXT_OPTION_MAX
    ? {
        ...config,
        custom_option_json: `(${config.custom_option_json.length} characters: read it with get_cell, and send it back unchanged in apply_notebook_state to keep it)`,
      }
    : config

export const formatSnapshot = (snap: NotebookContextSnapshot): string => {
  if (snap.status !== "ok") {
    const lines = [
      "<notebook_context>",
      `  status: ${snap.status}`,
      `  buffer_id: ${snap.buffer_id}`,
    ]
    if (snap.label)
      lines.push(
        `  label: ${JSON.stringify(sanitizeForPromptContext(snap.label))}`,
      )
    lines.push(
      "  hint: Previously-attached notebook is unavailable. Call create_notebook if the user wants to continue.",
    )
    lines.push("</notebook_context>")
    return lines.join("\n")
  }

  const lines: string[] = ["<notebook_context>"]
  lines.push(`  buffer_id: ${snap.buffer_id}`)
  lines.push(`  label: ${JSON.stringify(sanitizeForPromptContext(snap.label))}`)
  lines.push(`  layout_mode: ${snap.layout_mode}`)
  if (snap.auto_refresh_default !== undefined) {
    lines.push(`  auto_refresh_default: ${snap.auto_refresh_default}`)
  }
  lines.push(
    `  maximized_cell_id: ${
      snap.maximized_cell_id
        ? stringifyForPromptContext(snap.maximized_cell_id)
        : "null"
    }`,
  )
  lines.push(
    `  notebook_mode: ${snap.notebook_mode}`,
    `  fullscreen: ${snap.fullscreen}`,
  )
  if (snap.read_withheld) lines.push(`  read_withheld: ${snap.read_withheld}`)
  if (snap.chart_sync)
    lines.push(`  chart_sync: ${stringifyForPromptContext(snap.chart_sync)}`)
  if (snap.time_range) {
    lines.push(
      `  time_range: ${stringifyForPromptContext(snap.time_range.from)} .. ${stringifyForPromptContext(snap.time_range.to)}`,
    )
  }
  if (snap.variables && snap.variables.length > 0) {
    lines.push("  variables:")
    for (const variable of snap.variables) {
      lines.push(
        `    ${sanitizeForPromptContext(variable.name)}: ${describeVariable(variable)}`,
      )
    }
  }
  if (snap.global_variables && snap.global_variables.length > 0) {
    lines.push(
      "  global_variables (shared by every notebook; to edit them, use get_global_variables / apply_global_variables if you have them):",
    )
    for (const variable of snap.global_variables) {
      lines.push(
        `    ${sanitizeForPromptContext(variable.name)}: ${describeVariable(variable)}`,
      )
    }
  }
  if (snap.current_variable_values)
    lines.push(
      `  current_variable_values: ${stringifyForPromptContext(snap.current_variable_values)}`,
    )
  if (snap.variable_values)
    lines.push(
      `  variable_values: ${stringifyForPromptContext(snap.variable_values)}`,
    )
  if (snap.current_global_variable_values)
    lines.push(
      `  current_global_variable_values: ${stringifyForPromptContext(snap.current_global_variable_values)}`,
    )
  lines.push("  cells:")
  for (const c of snap.cells) {
    lines.push(`    - id: ${stringifyForPromptContext(c.id)}`)
    lines.push(
      `      preview: ${JSON.stringify(sanitizeForPromptContext(c.preview))}`,
    )
    if (c.preview_truncated) {
      lines.push(`      preview_truncated: true`)
      lines.push(`      full_length: ${c.full_length}`)
    }
    if (c.name)
      lines.push(
        `      name: ${JSON.stringify(sanitizeForPromptContext(c.name))}`,
      )
    if (c.type) lines.push(`      type: ${c.type}`)
    lines.push(`      mode: ${c.mode}`)
    if (c.auto_refresh !== undefined)
      lines.push(`      auto_refresh: ${c.auto_refresh}`)
    if (c.time_range)
      lines.push(`      time_range: ${stringifyForPromptContext(c.time_range)}`)
    if (c.time_shift) lines.push(`      time_shift: ${c.time_shift}`)
    lines.push(`      editor_height: ${c.editor_height}`)
    lines.push(`      result_height: ${c.result_height}`)
    lines.push(`      view: ${c.view}`)
    if (c.chart_config) {
      lines.push(
        `      chart_config: ${stringifyForPromptContext(contextChartConfig(c.chart_config))}`,
      )
    }
    if (c.current_references)
      lines.push(
        `      current_references: ${stringifyForPromptContext(c.current_references)}`,
      )
    if (c.current_order_book_sides)
      lines.push(
        `      current_order_book_sides: ${stringifyForPromptContext(c.current_order_book_sides)}`,
      )
    if (c.highlight_config) {
      lines.push(
        `      highlight_config: ${stringifyForPromptContext(c.highlight_config)}`,
      )
    }
    if (c.formats)
      lines.push(`      formats: ${stringifyForPromptContext(c.formats)}`)
    if (c.interactions)
      lines.push(
        `      interactions: ${stringifyForPromptContext(c.interactions)}`,
      )
    if (c.last_run_status)
      lines.push(`      last_run_status: ${c.last_run_status}`)
    if (c.last_run_error_summary)
      lines.push(
        `      last_run_error_summary: ${JSON.stringify(
          c.last_run_error_summary,
        )}`,
      )
    if (c.refreshing) lines.push(`      refreshing: true`)
    if (c.last_refresh_error)
      lines.push(
        `      last_refresh_error: ${JSON.stringify(c.last_refresh_error)}`,
      )
    if (c.auto_refresh_blocked)
      lines.push(`      auto_refresh_blocked: ${c.auto_refresh_blocked}`)
    if (c.refreshed_at !== undefined)
      lines.push(`      refreshed_at: ${c.refreshed_at}`)
    if (c.grid) {
      lines.push(
        `      grid: { x: ${c.grid.x}, y: ${c.grid.y}, w: ${c.grid.w} }`,
      )
    }
  }
  lines.push("</notebook_context>")
  return lines.join("\n")
}

// Empty digest returns "" so the block is omitted entirely.
export const formatDigest = (
  digest: UserActionDigest,
  canRead = true,
): string => {
  const parts: string[] = []
  if (digest.added.size > 0)
    parts.push(`  added: [${Array.from(digest.added).join(", ")}]`)
  if (digest.deleted.size > 0)
    parts.push(`  deleted: [${Array.from(digest.deleted).join(", ")}]`)
  if (digest.edited.size > 0)
    parts.push(`  edited: [${Array.from(digest.edited).join(", ")}]`)
  if (digest.ran.size > 0 && !canRead)
    parts.push(`  ran: [${Array.from(digest.ran.keys()).join(", ")}]`)
  if (digest.ran.size > 0 && canRead) {
    const entries = Array.from(digest.ran.entries())
      .map(([id, status]) => `${id}: ${status}`)
      .join(", ")
    parts.push(`  ran: { ${entries} }`)
  }
  if (digest.layoutModeTo) parts.push(`  layout_mode: ${digest.layoutModeTo}`)
  if (digest.autoRefreshDefaultTo !== undefined)
    parts.push(`  auto_refresh_default: ${digest.autoRefreshDefaultTo}`)
  for (const status of ["closed", "deleted"] as const) {
    const changes = digest.tabChanges.filter((c) => c.status === status)
    if (changes.length === 0) continue
    const entries = changes
      .map(
        (c) =>
          `{ buffer_id: ${c.bufferId}, label: ${JSON.stringify(
            sanitizeForPromptContext(c.label),
          )}, kind: ${c.kind} }`,
      )
      .join(", ")
    parts.push(`  tabs_${status}: [${entries}]`)
  }
  if (parts.length === 0) return ""
  return [
    `<user_events since_last_turn="true">`,
    ...parts,
    "</user_events>",
  ].join("\n")
}

// Emitted even for unbound chats so the AI can resolve user-said labels to buffer_ids.
export const formatWorkspace = (ws: WorkspaceInfo): string => {
  const lines: string[] = ["<workspace>"]
  if (ws.active) {
    const archived = ws.active.archived ? ", archived: true" : ""
    lines.push(
      `  active: { buffer_id: ${ws.active.buffer_id}, label: ${JSON.stringify(
        sanitizeForPromptContext(ws.active.label),
      )}, kind: ${ws.active.kind}${archived} }`,
    )
  }
  if (ws.tabs.length > 0) {
    lines.push("  tabs:")
    for (const tab of ws.tabs) {
      const parts = [
        `buffer_id: ${tab.buffer_id}`,
        `label: ${JSON.stringify(sanitizeForPromptContext(tab.label))}`,
        `kind: ${tab.kind}`,
      ]
      if (tab.archived) parts.push("archived: true")
      if (tab.bound_to_this_chat) parts.push("bound_to_this_chat: true")
      lines.push(`    - { ${parts.join(", ")} }`)
    }
  } else {
    lines.push("  tabs: []")
  }
  lines.push("</workspace>")
  return lines.join("\n")
}

// === Read serializers — model-facing payloads for get_cell / list_cells /
// get_notebook_state. Dispatch reads a bound view (withBoundNotebookReadOnly)
// and formats it here, the one read-serialization home. ===

const CELL_VALUE_MAX = 4096
const FULL_CELL_VALUE_MAX = 1_000_000
const LAST_ERROR_MAX = 200

const trimRunError = (msg: string | undefined): string | undefined => {
  if (!msg) return undefined
  const clipped =
    msg.length <= LAST_ERROR_MAX
      ? msg
      : `${msg.slice(0, LAST_ERROR_MAX - 3)}...`
  return sanitizeForPromptContext(clipped)
}

const runStatusOf = (
  cell: NotebookCell,
): { status: RunStatus; error?: string } => {
  const { status, error } = getCellRunStatus(cell)
  return status === "error"
    ? { status, error: trimRunError(error) }
    : { status }
}

export type NotebookCellSummary = {
  read_withheld?: string
  id: string
  name?: string
  preview: string
  position: number
  type?: "sql" | "markdown"
  mode: "run" | "draw" | null
  time_range?: TimeRange
  time_shift?: string
  last_run_status?: RunStatus
  // Live-only (mounted notebook); see NotebookContextCell.
  refreshing?: true
  last_refresh_error?: string
  auto_refresh_blocked?: "contains_write"
  refreshed_at?: number
}

export type NotebookCellDetails = {
  read_withheld?: string
  id: string
  value: string
  truncated?: true
  full_length?: number
  name?: string
  position: number
  type?: "sql" | "markdown"
  mode: "run" | "draw" | null
  auto_refresh?: AutoRefresh
  time_range?: TimeRange
  time_shift?: string
  editor_height: number | "auto"
  result_height: number | "auto" | null
  view: AgentCellView | null
  chart_config?: ChartConfigWire | null
  current_references?: ChartConfig["references"]
  current_order_book_sides?: { ask_value?: string; bid_value?: string }
  // What the cell's chart last drew and what went wrong (mounted notebooks).
  render_report?: RenderReportWire
  formats?: unknown
  interactions?: unknown
  highlight_config?: HighlightConfigWire
  last_run_status?: RunStatus
  last_run_error?: string
  // Live-only (mounted notebook); see NotebookContextCell.
  refreshing?: true
  last_refresh_error?: string
  auto_refresh_blocked?: "contains_write"
  refreshed_at?: number
}

export const summarizeCells = (
  cells: NotebookCell[],
  refreshState: ReadonlyMap<string, CellRefreshView> | undefined,
  resultStatusOf: (cellId: string) => CellResultStatus,
  canReadResults = false,
): NotebookCellSummary[] =>
  cells.map((cell) => {
    const summary: NotebookCellSummary = {
      id: cell.id,
      preview:
        cell.value.length <= 120
          ? cell.value
          : `${cell.value.slice(0, 117)}...`,
      position: cell.position,
      mode: (canReadResults
        ? agentCellPresentation(cell, resultStatusOf(cell.id))
        : configuredAgentCellPresentation(cell)
      ).mode,
      ...readResult(canReadResults, () => ({
        last_run_status: runStatusOf(cell).status,
        ...refreshFields(refreshState?.get(cell.id)),
        ...drawFrameFields(cell),
      })),
    }
    if (cell.name) summary.name = cell.name
    if (cell.type === "markdown") summary.type = "markdown"
    Object.assign(summary, cellTimeWire(cell))
    return summary
  })

export const serializeCell = (
  cells: NotebookCell[],
  cellId: string,
  bufferId: number,
  getFullContent: boolean,
  refreshState: ReadonlyMap<string, CellRefreshView> | undefined,
  resultStatus: CellResultStatus,
  // Guides and render reports may contain selected result values.
  canReadResults: boolean,
  // The values the cell's statements are sent now, for its render report.
  entries?: DeclareEntry[],
  savedFrameVersion?: ReportFrameVersion,
): NotebookCellDetails => {
  const cell = cells.find((c) => c.id === cellId)
  if (!cell) {
    throw new NotebookToolError(
      "unknown_cell",
      `Cell ${cellId} not found in notebook ${bufferId}.`,
    )
  }
  if (getFullContent && cell.value.length > FULL_CELL_VALUE_MAX) {
    throw new NotebookToolError(
      "cell_too_large",
      `Cell ${cellId} is ${cell.value.length} chars — over the ${FULL_CELL_VALUE_MAX}-char get_full_content limit, so it cannot be read or edited via agent tools. In apply_notebook_state, keep it with preserve_value:true.`,
    )
  }
  const truncated = !getFullContent && cell.value.length > CELL_VALUE_MAX
  const value = truncated ? cell.value.slice(0, CELL_VALUE_MAX) : cell.value
  const dimensions = agentCellPaneDimensions(cell)
  const presentation = canReadResults
    ? agentCellPresentation(cell, resultStatus)
    : configuredAgentCellPresentation(cell)
  const out: NotebookCellDetails = {
    id: cell.id,
    value,
    position: cell.position,
    ...readNotice(canReadResults),
    ...readResult(canReadResults, () => {
      const run = runStatusOf(cell)
      return {
        last_run_status: run.status,
        last_run_error: run.error,
        ...refreshFields(refreshState?.get(cell.id)),
        ...drawFrameFields(cell),
        ...currentProtectedChartSettings(cell.chartConfig),
      }
    }),
    editor_height: dimensions.editorHeight,
    result_height: dimensions.resultHeight,
    ...presentation,
  }
  if (truncated) {
    out.truncated = true
    out.full_length = cell.value.length
  }
  if (cell.name != null) out.name = cell.name
  if (cell.type === "markdown") out.type = "markdown"
  if (cell.autoRefresh !== undefined) out.auto_refresh = cell.autoRefresh
  Object.assign(out, cellTimeWire(cell))
  if (cell.chartConfig && Array.isArray(cell.chartConfig.queries))
    out.chart_config = toChartConfigWire(cell.chartConfig)
  const highlightConfig = highlightConfigWire(cell)
  if (highlightConfig) out.highlight_config = highlightConfig
  Object.assign(out, cellDashboardWire(cell))
  if (canReadResults) {
    const report = currentRenderReport(
      bufferId,
      cell,
      entries,
      savedFrameVersion,
      refreshState?.get(cellId)?.heldStatements,
    )
    if (report) out.render_report = renderReportWire(report, true)
  } else if (cell.mode === "draw") {
    const custom = cell.chartConfig?.visual
      ? undefined
      : cell.chartConfig?.custom
    out.render_report = restrictedRenderReport(
      cell.chartConfig?.visual ? "visual" : custom ? "custom" : "chart",
      custom
        ? checkCustomOption(
            custom.option,
            lightColors,
            getQueriesFromText(cell.value).length,
          )
        : [],
    )
  }
  return withWritableSettings(out)
}

const withWritableSettings = <
  T extends Pick<
    NotebookCellDetails,
    "mode" | "chart_config" | "highlight_config"
  >,
>(
  cell: T,
): T => ({
  ...cell,
  ...(cell.chart_config || cell.mode === "draw"
    ? {
        chart_config: writableSetting(
          "chart_config",
          cell.chart_config ?? null,
        ),
      }
    : {}),
  ...(cell.highlight_config
    ? {
        highlight_config: writableSetting(
          "highlight_config",
          cell.highlight_config,
        ),
      }
    : {}),
})

// buildSnapshot + the not-a-notebook / deleted / archived guards get_notebook_state
// enforces. Returns the "ok" snapshot; throws typed errors otherwise.
export const readNotebookState = async (
  bufferId: number,
  canReadResults: boolean,
): Promise<NotebookContextSnapshot> => {
  const snap = await buildSnapshot(bufferId, canReadResults)
  if (!snap) {
    throw new NotebookToolError(
      "not_a_notebook",
      `Buffer ${bufferId} has no notebook state.`,
    )
  }
  if (snap.status === "ok") {
    return { ...snap, cells: snap.cells.map(withWritableSettings) }
  }
  if (snap.status === "deleted") {
    throw new NotebookToolError(
      "deleted",
      `Notebook ${bufferId} no longer exists.`,
    )
  }
  throw new NotebookToolError(
    "archived",
    `Notebook "${snap.label ?? bufferId}" is archived.`,
  )
}

// Order matters: workspace first (label resolution), then snapshot, then digest.
export const formatNotebookContextPrefix = (
  snap: NotebookContextSnapshot | null,
  digest: UserActionDigest | undefined,
  workspace?: WorkspaceInfo,
  canRead = true,
): string => {
  const out: string[] = []
  if (workspace) out.push(formatWorkspace(workspace))
  if (snap) out.push(formatSnapshot(snap))
  if (digest) {
    const d = formatDigest(digest, canRead)
    if (d) out.push(d)
  }
  if (out.length === 0) return ""
  return `${out.join("\n")}\n\n`
}
