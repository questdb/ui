import {
  CANDLE_ROLES,
  SERIES_COLOR_ROLES,
} from "../../scenes/Editor/Notebook/CellChart/chartTypes"
import type {
  ChartConfig,
  ChartType,
  PieShape,
  QueryChart,
  SeriesColorRole,
  ValueAxisConfig,
} from "../../scenes/Editor/Notebook/CellChart/chartTypes"

import { parseReference } from "../../scenes/Editor/Notebook/CellChart/chartReferences"
import {
  isHighlightHue,
  type HighlightHue,
} from "../../components/ResultGrid/highlight/types"
import {
  sanitizeColumnColors,
  sanitizeQueryCategoryColors,
  sanitizeRoleColors,
} from "../../store/notebookFormat"
import { WireError, parseEvents, type EventsWire } from "./dashboardWire"

export const OVERLAY_VISIBILITY_NOTE =
  "Only overlays can be excluded with enabled:false. The query that anchors the chart still draws."

// Snake-case shapes the agent tools speak, and their mapping to the internal
// camelCase ChartConfig. Shared by set_cell_chart_config and apply_notebook_state.
export type ToolQueryChart = {
  type: ChartType
  y_columns?: string[] | null
  ohlc?: { open: string; high: string; low: string; close: string } | null
  volume?: string | null
  partition_by_column?: string | null
  axis?: "left" | "right" | null
  enabled?: boolean | null
  name?: string | null
  events?: EventsWire | null
  heatmap?: { y: string; value: string } | null
  color_scale?: QueryChart["colorScale"] | null
  series_colors?: QueryChart["seriesColors"] | null
  category_colors?:
    | (Omit<NonNullable<QueryChart["categoryColors"]>[number], "metric"> & {
        metric?: string | null
      })[]
    | null
  role_colors?: Partial<Record<SeriesColorRole, HighlightHue | null>> | null
  band?: { lower: string; upper: string } | null
  range?: { start: string; end: string } | null
  box?: {
    min: string
    q1: string
    median: string
    q3: string
    max: string
  } | null
  percent_stack?: boolean | null
  pie_shape?: PieShape | null
  scatter?: { size?: string | null; color?: string | null } | null
}

/** Chart-wide switches, in the agent's words. */
export type ToolChartOptions = {
  horizontal?: boolean | null
  scatter_color_scales?: ChartConfig["scatterColorScales"] | null
  references?: unknown
}

/** Null leaves a chart option unchanged. An empty array clears that list. */
export const mapChartOptions = (o: ToolChartOptions) => {
  const out: Pick<
    ChartConfig,
    "horizontal" | "references" | "scatterColorScales"
  > = {}
  if (o.horizontal != null) out.horizontal = o.horizontal || undefined
  if (o.scatter_color_scales != null) {
    const scales = sanitizeColumnColors(o.scatter_color_scales)
    if (
      !Array.isArray(o.scatter_color_scales) ||
      (scales?.length ?? 0) !== o.scatter_color_scales.length
    )
      throw new WireError(
        "scatter_color_scales must give one named color per distinct column.",
      )
    out.scatterColorScales = scales
  }
  if (o.references != null) {
    if (!Array.isArray(o.references))
      throw new WireError("references must be an array.")
    const references = o.references.map((r, i) => {
      const parsed = parseReference(r)
      if (typeof parsed === "string")
        throw new WireError(`Reference ${i + 1}: ${parsed}`)
      return parsed
    })
    out.references = references.length ? references : undefined
  }
  return out
}

export type ToolValueAxis = {
  name?: string | null
  min?: number | null
  max?: number | null
}

export const mapQueryChart = (q: ToolQueryChart): QueryChart => {
  const out: QueryChart = { type: q.type, yColumns: q.y_columns ?? [] }
  if (q.ohlc) out.ohlc = q.ohlc
  if (q.volume) out.volume = q.volume
  if (q.partition_by_column) out.partitionByColumn = q.partition_by_column
  if (q.axis) out.axis = q.axis
  if (q.enabled === false) out.enabled = false
  if (q.name) out.name = q.name
  if (q.events) out.events = parseEvents(q.events)
  if (q.heatmap) out.heatmap = q.heatmap
  if (isHighlightHue(q.color_scale)) out.colorScale = q.color_scale
  if (q.series_colors != null) {
    const colors = sanitizeColumnColors(q.series_colors)
    if (
      !Array.isArray(q.series_colors) ||
      (colors?.length ?? 0) !== q.series_colors.length
    )
      throw new WireError(
        "series_colors must give one named color per distinct column.",
      )
    if (colors) out.seriesColors = colors
  }
  if (q.category_colors != null) {
    const colors = sanitizeQueryCategoryColors(q.category_colors)
    if (
      !Array.isArray(q.category_colors) ||
      (colors?.length ?? 0) !== q.category_colors.length
    )
      throw new WireError(
        "category_colors must give one named hue per category and binding. Use a metric only for a partition.",
      )
    out.categoryColors = colors
  }
  if (q.role_colors != null) {
    const colors = sanitizeRoleColors(q.role_colors)
    if (
      typeof q.role_colors !== "object" ||
      Array.isArray(q.role_colors) ||
      Object.entries(q.role_colors).some(
        ([role, hue]) =>
          !(SERIES_COLOR_ROLES as readonly string[]).includes(role) ||
          (hue != null && !isHighlightHue(hue)),
      )
    )
      throw new WireError(
        "role_colors must give a named color for each specified band, range or box role.",
      )
    if (colors) out.roleColors = colors
  }
  if (q.band) out.band = q.band
  if (q.range) out.range = q.range
  if (q.box) out.box = q.box
  if (q.percent_stack) out.percentStack = true
  if (q.pie_shape) out.pieShape = q.pie_shape
  if (q.scatter?.size || q.scatter?.color)
    out.scatter = {
      ...(q.scatter.size ? { size: q.scatter.size } : {}),
      ...(q.scatter.color ? { color: q.scatter.color } : {}),
    }
  return out
}

export const mapValueAxis = (axis: ToolValueAxis): ValueAxisConfig => {
  const out: ValueAxisConfig = {}
  if (axis.name) out.name = axis.name
  if (axis.min != null) out.min = axis.min
  if (axis.max != null) out.max = axis.max
  return out
}

// A client that does not know the volume field leaves it out: keep the saved
// volume pane of a candlestick query that still draws the same prices.
export const withSavedVolumes = (
  queries: ChartConfig["queries"],
  wires: (ToolQueryChart | null)[] | null | undefined,
  saved: ChartConfig | undefined,
): ChartConfig["queries"] =>
  queries.map((query, index) => {
    const wire = wires?.[index]
    const before = saved?.queries?.[index]
    const keeps =
      wire?.volume === undefined &&
      before?.volume !== undefined &&
      query?.type === "candlestick" &&
      before.type === "candlestick" &&
      CANDLE_ROLES.every((role) => query.ohlc?.[role] === before.ohlc?.[role])
    return keeps ? { ...query, volume: before.volume } : query
  })
