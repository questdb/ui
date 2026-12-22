import type { HighlightHue } from "../../../../components/ResultGrid/highlight/types"
import type { Tone } from "../../../../utils/formats/columnFormat"

import type {
  QueryCategoryColor,
  VisualCategoryColor,
  VolumeBarColor,
} from "./categoryColors"

export const CHART_TYPES = [
  "line",
  "area",
  "stepLine",
  "stepArea",
  "bar",
  "stackedBar",
  "scatter",
  "pie",
  "candlestick",
  "heatmap",
  "band",
  "rangeBar",
  "boxplot",
  "events",
] as const

export type ChartType = (typeof CHART_TYPES)[number]

export const TYPE_LABELS: Record<ChartType, string> = {
  line: "Line",
  area: "Area",
  stepLine: "Step line",
  stepArea: "Step area",
  bar: "Bar",
  stackedBar: "Stacked bar",
  scatter: "Scatter",
  pie: "Pie",
  candlestick: "Candlestick",
  heatmap: "Heatmap",
  band: "Band (area between two columns)",
  rangeBar: "Range bars (start to end)",
  boxplot: "Box plot",
  events: "Events (markers on the time axis)",
}

export const chartTypeLabel = (type: ChartType, gantt = false) =>
  type === "rangeBar" && gantt ? "Gantt" : TYPE_LABELS[type]

export const DEFAULT_CANDLESTICK_SERIES_NAME = "OHLC"

export type ColumnRole = "temporal" | "numeric" | "categorical" | "other"

export type SeriesAxis = "left" | "right"

export type ValueAxisConfig = { name?: string; min?: number; max?: number }

export const axisBoundsProblem = (
  axis: ValueAxisConfig | undefined,
  saved?: ValueAxisConfig,
) =>
  axis?.min !== undefined &&
  axis.max !== undefined &&
  axis.min >= axis.max &&
  (axis.min !== saved?.min || axis.max !== saved?.max)
    ? "Minimum must be below maximum."
    : undefined

export type QueryChart = {
  type: ChartType
  yColumns: string[]
  ohlc?: {
    open: string
    high: string
    low: string
    close: string
  }
  // type "candlestick": bars in a pane of their own under the candles.
  volume?: string
  // type "heatmap": cells of x × y, coloured by value.
  heatmap?: HeatmapColumns
  colorScale?: HighlightHue
  seriesColors?: SeriesColor[]
  categoryColors?: QueryCategoryColor[]
  roleColors?: Partial<Record<SeriesColorRole, HighlightHue>>
  // type "band": the area between two columns; yColumns draw as lines in it.
  band?: BandColumns
  // type "rangeBar": a bar from start to end per x. With times for start and
  // end it lies down: one lane per x value, along a time axis (a Gantt).
  range?: RangeColumns
  // type "boxplot": a box and whiskers per x, from quartiles the query
  // computes (approx_percentile).
  box?: BoxColumns
  // area / stackedBar: each x's series add up to 100 %.
  percentStack?: boolean
  // pie: a full pie, a ring, or a half ring.
  pieShape?: PieShape
  // scatter: columns for the points' size and colour (a number scale).
  scatter?: ScatterColumns
  partitionByColumn?: string
  axis?: SeriesAxis
  enabled?: boolean
  name?: string
  // type "events": this statement's rows are markers on the time axis, not a
  // series. Column roles refer to result names.
  events?: EventColumns
}

export const candlestickMissingOhlc = (query: QueryChart | null): boolean => {
  if (query?.type !== "candlestick" || query.enabled === false) return false
  const { open, high, low, close } = query.ohlc ?? {}
  const columns = [open, high, low, close]
  return columns.some((column) => !column) || new Set(columns).size !== 4
}

export const PIE_SHAPES = ["pie", "donut", "halfDonut"] as const
export type PieShape = (typeof PIE_SHAPES)[number]

export type ScatterColumns = { size?: string; color?: string }

export const SERIES_COLOR_ROLES = ["band", "range", "box"] as const
export type SeriesColorRole = (typeof SERIES_COLOR_ROLES)[number]
export type SeriesColor = { column: string; color: HighlightHue }

export type ScatterColorScale = { column: string; color: HighlightHue }

export type ChartReference = {
  type: "line" | "band"
  axis?: "x" | SeriesAxis
  kind?: "number" | "time" | "category"
  source?: number
  labelColumn?: string
  label?: string
  color?: HighlightHue | Tone
  // Query-backed positions name a column. Null is an explicit plot edge.
  value?: number | string
  from?: number | string | null
  to?: number | string | null
}

export type HeatmapColumns = { y: string; value: string }
export type BandColumns = { lower: string; upper: string }
export type RangeColumns = { start: string; end: string }
export type BoxColumns = {
  min: string
  q1: string
  median: string
  q3: string
  max: string
}

/** The columns each of these types reads, and what each is called. */
export const ROLE_COLUMNS = {
  heatmap: [
    ["y", "Y-axis"],
    ["value", "Cell value"],
  ],
  band: [
    ["lower", "Lower edge"],
    ["upper", "Upper edge"],
  ],
  rangeBar: [
    ["start", "Start"],
    ["end", "End"],
  ],
  boxplot: [
    ["min", "Min"],
    ["q1", "Lower quartile"],
    ["median", "Median"],
    ["q3", "Upper quartile"],
    ["max", "Max"],
  ],
} as const

export type RoleChartType = keyof typeof ROLE_COLUMNS

/** The QueryChart field holding a role chart's columns. */
export const ROLE_FIELD = {
  heatmap: "heatmap",
  band: "band",
  rangeBar: "range",
  boxplot: "box",
} as const

export const isRoleChartType = (type: ChartType): type is RoleChartType =>
  Object.hasOwn(ROLE_COLUMNS, type)

export type EventColumns = {
  /** When the event happened, or when its range starts. */
  time?: string
  /** End of a range; without it each event is a single line. */
  end?: string
  label?: string
  /** A column holding tone names (positive, warning, negative, ...). */
  tone?: string
}

export type ChartConfig = {
  // A standalone preset reads this SQL statement even if earlier ones fail.
  singleQuery?: number
  xColumn: string | null
  fitXAxisToData?: boolean
  queries: (QueryChart | null)[]
  leftAxis?: ValueAxisConfig
  rightAxis?: ValueAxisConfig
  // Bars lying along y: the x column runs down the side. Only when every
  // series is a bar, stacked bar or range bar.
  horizontal?: boolean
  // Scatter series that colour by the same result column share their ramp.
  scatterColorScales?: ScatterColorScale[]
  references?: ChartReference[]
  // A component (stat tile, order book, gauge, ...) drawn from the cell's
  // statements instead of the preset chart.
  visual?: VisualConfig
  // An ECharts option written as JSON, drawn instead of the preset chart.
  // The console supplies the data and the styling.
  custom?: CustomChartConfig
}

type ChartValueAxes = Pick<ChartConfig, "leftAxis" | "rightAxis">

export const chartAxisBoundsProblem = (
  chart: ChartValueAxes | undefined,
  saved?: ChartValueAxes,
) => {
  const left = axisBoundsProblem(chart?.leftAxis, saved?.leftAxis)
  if (left) return { side: "left" as const, message: left }
  const right = axisBoundsProblem(chart?.rightAxis, saved?.rightAxis)
  if (right) return { side: "right" as const, message: right }
}

export const VISUAL_TYPES = [
  "stat",
  "gauge",
  "bullet",
  "orderBook",
  "stateTimeline",
  "uptime",
  "treemap",
  "sunburst",
  "graph",
  "sankey",
  "chord",
  "map",
  "liquidityHeatmap",
  "volumeProfile",
  "footprint",
  "planTree",
] as const

export type VisualType = (typeof VISUAL_TYPES)[number]

// Column roles refer to SQL result names. Path lists the selected hierarchy levels in order.
export type VisualColumns = {
  value?: string
  label?: string
  // stat: a line of context under the value, e.g. "254 use WAL".
  sparkline?: string
  line?: string
  open?: string
  high?: string
  low?: string
  close?: string
  caption?: string
  change?: string
  target?: string
  time?: string
  end?: string
  lane?: string
  state?: string
  path?: string[]
  from?: string
  to?: string
  lat?: string
  lon?: string
  region?: string
  group?: string
  price?: string
  size?: string
  buy?: string
  sell?: string
  text?: string
}

export type OrderBookSide = "askValue" | "bidValue"

export type OrderBookConfig = {
  side?: string
  askValue?: string
  bidValue?: string
  total?: string
  // Side values chosen from the result's side column: result data, which
  // agents without read access do not see.
  fromResult?: OrderBookSide[]
}

export const orderBookSidesProblem = (book: OrderBookConfig | undefined) => {
  const ask = book?.askValue ?? "sell"
  const bid = book?.bidValue ?? "buy"
  return !ask || !bid || ask === bid
    ? "Choose two different, non-empty side values for asks and bids."
    : undefined
}

export const STAT_CALCULATIONS = ["latest", "mean", "min", "max"] as const
export type StatCalculation = (typeof STAT_CALCULATIONS)[number]
export const isStatCalculation = (value: unknown): value is StatCalculation =>
  STAT_CALCULATIONS.some((calculation) => calculation === value)

export type StatSeries = {
  calculation: StatCalculation
  showSparkline?: boolean
  showChange?: boolean
}

export type UptimeClass = "up" | "down" | "exclude"

export const isUptimeClass = (value: unknown): value is UptimeClass =>
  value === "up" || value === "down" || value === "exclude"

export const hasStateMappings = (type: VisualType) =>
  type === "stateTimeline" || type === "uptime"

export type StateMapping = {
  countsAs?: UptimeClass
  value: string
  color?: HighlightHue
  label?: string
}

// Preserve explicit mappings from dashboards saved with the severity editor.
export const mappingsFromSeverity = (
  severity: Record<string, StateSeverity>,
  type: VisualType,
): StateMapping[] =>
  Object.entries(severity).map(([value, level]) => ({
    value,
    ...(type === "uptime" && { countsAs: level === "bad" ? "down" : "up" }),
    color: (
      {
        good: "green",
        warning: "amber",
        bad: "red",
        neutral: undefined,
      } as const
    )[level],
  }))

export const stateMappingProblem = (mappings: StateMapping[] = []) => {
  const seen = new Set<string>()
  for (const { value } of mappings) {
    if (!value.length) return "Enter a state value for each mapping."
    if (seen.has(value))
      return `State value "${value}" has more than one mapping.`
    seen.add(value)
  }
}

export type MapMode = "countries" | "points"

export type FootprintTrades = {
  barSeconds?: number
  buyValue?: string
  sellValue?: string
  showCandle?: boolean
}

export const footprintTradeProblem = (trades: FootprintTrades) => {
  const { barSeconds = 300, buyValue = "buy", sellValue = "sell" } = trades
  if (
    !Number.isSafeInteger(barSeconds) ||
    barSeconds < 1 ||
    !Number.isSafeInteger(barSeconds * 1000)
  )
    return "Bar interval must be a positive whole number of seconds."
  if (!buyValue || !sellValue || buyValue === sellValue)
    return "Enter two different, non-empty values for the buy and sell sides."
}

export type VisualConfig = {
  footprintTrades?: FootprintTrades
  priceInterval?: number
  mapMode?: MapMode
  colorScale?: HighlightHue
  pointColor?: HighlightHue
  baseColor?: HighlightHue
  categoryColors?: VisualCategoryColor[]
  barColors?: VolumeBarColor[]
  stateMappings?: StateMapping[]
  // Present for one tile per series. Row summaries keep their original mappings.
  statSeries?: StatSeries
  source?: number
  book?: OrderBookConfig
  type: VisualType
  columns?: VisualColumns
  min?: number
  max?: number
  animateDigits?: boolean
}

// A map keeps its countries ramp while it displays points.
export const storesVisualColorScale = (type: VisualType) =>
  type === "map" || type === "liquidityHeatmap"

export const hasVisualBaseColor = (type: VisualType) =>
  type === "gauge" || type === "bullet"

export const supportsVisualClick = (type: VisualType | undefined) =>
  type !== "bullet" && type !== "planTree"

export const CANDLE_ROLES = ["open", "high", "low", "close"] as const

export const footprintMappingProblem = (
  visual: VisualConfig,
): string | undefined => {
  if (visual.type !== "footprint") return
  if (visual.footprintTrades)
    return footprintTradeProblem(visual.footprintTrades)
  const mapped = CANDLE_ROLES.map((role) => visual.columns?.[role]).filter(
    Boolean,
  )
  if (
    mapped.length &&
    (mapped.length !== CANDLE_ROLES.length ||
      new Set(mapped).size !== mapped.length)
  )
    return "Map four distinct OHLC columns to show candles, or clear all four."
}

export const STATE_SEVERITIES = ["good", "neutral", "warning", "bad"] as const
export type StateSeverity = (typeof STATE_SEVERITIES)[number]

export type CustomChartConfig = {
  option: Record<string, unknown>
}
