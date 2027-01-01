import { LINE_SYMBOL } from "./questdbTheme"
import { columnIndexesOf } from "../../../../utils/questdb/columnBindings"
import {
  paletteHueForColor,
  paletteColor,
  type PaletteHue,
} from "../../../../theme/chartPalette"
import { queryLabel } from "../queryPreview"
import { stateTime, stateDuration } from "../visuals/stateTime"
import {
  applyChartGuides,
  copyCategoryNames,
  withCategoryNames,
} from "./chartGuides"
import {
  categoryKey,
  categoryLabelOfKey,
  categoryOfKey,
  legacyCategoryOfKey,
  legacyCategoryValue as toCategoryLabel,
} from "./categories"
import type { StatementRows } from "../visuals/statementRows"
import type { CustomSeriesRenderItem, EChartsOption } from "echarts"
import type { ChartZoomDensity } from "./chartDensity"
import type { ColumnDefinition } from "../../../../utils/questdb/types"
import { DEFAULT_CANDLESTICK_SERIES_NAME } from "./chartTypes"
import type {
  ChartConfig,
  ChartType,
  EventColumns,
  PieShape,
  ScatterColumns,
  SeriesAxis,
  QueryChart,
} from "./chartTypes"
import {
  MAX_PARTITION_SERIES,
  chartAxisRole,
  classifyColumn,
} from "./inferChartConfig"
import type { ColorShape } from "../../../../types/styled"
import { withAlpha } from "../../../../theme"
import { escapeHtml } from "../../../../utils/escapeHtml"
import {
  formatValue,
  type ColumnFormat,
  type ColumnFormats,
} from "../../../../utils/formats/columnFormat"
import {
  mergePicks,
  pickOf,
  pickOfItem,
  withPick,
  type Pick as MarkPick,
} from "../interactions/selection"
import { maxOf, minOf } from "../../../../utils/values"
import { colorRamp } from "./colorRamp"
import { chartSeriesPalette } from "./questdbTheme"
import { notebookSeriesId, seriesHue } from "./seriesColors"
import { PARTITION_TYPES, queryCategoryKey } from "./categoryColors"
import {
  CANDLE_DOWN,
  CANDLE_FLAT,
  CANDLE_UP,
  VOLUME_BAR_MIN_HEIGHT,
  VOLUME_BAR_STYLE,
  VOLUME_SLOT,
  hasVolumePane,
  liftPanes,
  volumeAxisBounds,
  volumeAxisOf,
  volumeAxisProblem,
  volumeColorMap,
  volumePaneGrids,
  volumePaneXAxes,
  withLinkedPanes,
} from "./volumePane"
import {
  addReading,
  displayReading,
  exactReading,
  exactText,
  formatReading,
  formatReadingExtent,
  hasExactReadings,
  markReadings,
  precisePieLabel,
  readingExtent,
  readingOf,
} from "./preciseReadings"
import {
  canonicalInstant,
  type Decimal,
} from "../../../../components/ResultGrid/highlight/comparable"

type Dataset = (boolean | string | number | null)[][]

export type ResolvedQuery = {
  index: number
  columns: ColumnDefinition[]
  dataset: Dataset
  partial?: boolean
  xColumn: string | null // for value extraction
  type: ChartType
  yColumns: string[]
  ohlc?: { open: string; high: string; low: string; close: string }
  volume?: string
  // The columns of a heatmap, band, range bar or boxplot, resolved.
  roles?: Record<string, string>
  colorScale?: QueryChart["colorScale"]
  seriesColors?: QueryChart["seriesColors"]
  categoryColors?: QueryChart["categoryColors"]
  roleColors?: QueryChart["roleColors"]
  percentStack?: boolean
  pieShape?: PieShape
  scatter?: ScatterColumns
  partitionByColumn?: string
  axis: SeriesAxis
  name?: string
}

export type ResolvedEvents = {
  index: number
  columns: ColumnDefinition[]
  dataset: Dataset
  partial?: true
  columnsRole: EventColumns
}

export type ChartGlobals = {
  fitXAxisToData?: boolean
  xColumn: string | null
  leftAxis?: ChartConfig["leftAxis"]
  rightAxis?: ChartConfig["rightAxis"]
  horizontal?: boolean
  scatterColorScales?: ChartConfig["scatterColorScales"]
  guideSources?: (StatementRows | null)[]
  references?: ChartConfig["references"]
  events?: ResolvedEvents[]
}

// Theme colours and column formats; without them the chart draws with the
// theme defaults and unformatted values.
export type ChartContext = {
  onPlottedQuery?: (index: number) => void
  notebook?: boolean
  onGuideProblem?: (message: string) => void
  colors?: ColorShape
  formats?: ColumnFormats
  // Clicks set a variable: clickable marks carry the rows they were drawn
  // from (see selection.ts).
  clickEnabled?: boolean
  preciseTimePointer?: boolean
  sharedTimePointer?: boolean
}

type Series = Record<string, unknown>

// The y column a series draws, for its format; removed before drawing.
const Y_COLUMN = "__yColumn"
const PARTITION_VALUE = "__partitionValue"
const READING_COLUMNS = "__readingColumns"

type XMode = "time" | "value" | "category"

type SeriesContext = {
  xMode: XMode
  clickEnabled?: boolean
  notebook?: boolean
  single?: boolean // the chart draws one statement
  categoryUnion: string[] | null // set only when overlaying series onto a shared category axis; null for a single positional query
}

const LEGEND_BOTTOM = 3
const SLIDER_HEIGHT = 18
const SLIDER_BOTTOM = 40
const GRID_BOTTOM_NO_ZOOM = 56
const GRID_BOTTOM_WITH_ZOOM = 86
const CHART_FONT_SIZE = 12
const BAR_OVERLAY_OPACITY = 0.45
const X_AXIS_NAME_GAP = 26
const PLOT_TOP = 40

const toNumberOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined) return null
  if (typeof v === "number") return Number.isFinite(v) ? v : null
  if (typeof v === "boolean") return v ? 1 : 0
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

const plotCategory = (raw: unknown, context: { notebook?: boolean }): string =>
  context.notebook ? categoryKey(raw) : toCategoryLabel(raw)

const compareCategoryKeys = (a: string, b: string) => {
  const left = legacyCategoryOfKey(a)
  const right = legacyCategoryOfKey(b)
  return left < right ? -1 : left > right ? 1 : 0
}

const categoryAxisLabels = (keys: string[], axisLabel: object) =>
  keys.some((key) => key !== categoryLabelOfKey(key))
    ? {
        axisLabel: { ...axisLabel, formatter: categoryLabelOfKey },
        axisPointer: {
          label: {
            formatter: ({ value }: { value: unknown }) =>
              categoryLabelOfKey(String(value)),
          },
        },
      }
    : { axisLabel }

const extractColumnValues = (dataset: Dataset, idx: number): unknown[] =>
  dataset.map((row) => row[idx])

const isStep = (type: ChartType) => type === "stepLine" || type === "stepArea"

const resolveSeriesRenderSpec = (type: ChartType, clickEnabled: boolean) => {
  const isArea = type === "area" || type === "stepArea"
  const isLineFamily =
    type === "line" ||
    type === "area" ||
    type === "stepLine" ||
    type === "stepArea"
  const isStacked = type === "stackedBar"
  const isScatter = type === "scatter"
  const seriesType: "line" | "bar" | "scatter" = isScatter
    ? "scatter"
    : isLineFamily
      ? "line"
      : "bar"
  const lineExtras: Record<string, unknown> = {}
  if (isArea) lineExtras.areaStyle = {}
  if (isStep(type)) lineExtras.step = "end"
  // A clickable area needs a shape for ECharts' temporary hover target.
  const restingSymbol = isArea && !clickEnabled ? "none" : LINE_SYMBOL
  // Scatter/bar use `large` for big point/bar sets; lines downsample with LTTB.
  const perfExtras: {
    sampling?: "lttb"
    large?: boolean
    animation?: boolean
  } = isLineFamily
    ? { sampling: "lttb", animation: false }
    : isScatter
      ? { large: true, animation: false }
      : { large: true }
  return { seriesType, lineExtras, restingSymbol, perfExtras, isStacked }
}

const LINE_TYPES: ReadonlySet<ChartType> = new Set([
  "line",
  "area",
  "stepLine",
  "stepArea",
])

// Lines over a numeric x span the data edge to edge, as a time axis does. A
// step area asks for it in its settings: its fill ends at the last value.
// Scatter and bar keep the rounded padding so edge marks are not clipped, and
// a single x value keeps it because a zero-width axis draws nothing.
const fitsValueAxisToData = (queries: ResolvedQuery[]): boolean => {
  if (!queries.every((q) => LINE_TYPES.has(q.type) && q.type !== "stepArea"))
    return false
  const xs = new Set<number>()
  for (const q of queries) {
    const xIdx = q.columns.findIndex((c) => c.name === q.xColumn)
    if (xIdx < 0) continue
    for (const row of q.dataset) {
      const x = toNumberOrNull(row[xIdx])
      if (x !== null) xs.add(x)
      if (xs.size > 1) return true
    }
  }
  return false
}

const compareNumbers = (a: number, b: number) => (a < b ? -1 : a > b ? 1 : 0)

// Whether the known x values go down from the first to the last, never up.
const fallsInX = (values: unknown[]): boolean => {
  const xs = values.filter((x): x is number => typeof x === "number")
  return (
    xs[0] > xs[xs.length - 1] && xs.every((x, i) => i === 0 || xs[i - 1] >= x)
  )
}

// Lines and band edges connect points left to right on numeric X, but a line
// or an area drawn alone joins its rows in their own order: they can be a path.
// Order the row indexes, not the dataset: clicks must still identify the source
// rows.
// A step holds a row's value until the next row, so its direction is part of
// the data: it runs right to left when its rows fall in x, as bids from the
// best price down do. Rows without a value in `yIdx` can belong to another
// series, so the rows with one can also decide it.
const seriesRows = (
  q: ResolvedQuery,
  ctx: SeriesContext,
  xIdx: number,
  yIdx?: number,
  rows = q.dataset.map((_, i) => i),
) => {
  if (ctx.xMode !== "value" || (!LINE_TYPES.has(q.type) && q.type !== "band"))
    return rows
  if (ctx.single && (q.type === "line" || q.type === "area")) return rows
  const xOf = (row: number) => toNumberOrNull(q.dataset[row][xIdx])
  const falling =
    isStep(q.type) &&
    yIdx !== undefined &&
    (fallsInX(rows.map(xOf)) ||
      fallsInX(
        rows
          .filter((row) => toNumberOrNull(q.dataset[row][yIdx]) !== null)
          .map(xOf),
      ))
  // Rows without an x go last in both directions.
  const placeOf = (row: number) => {
    const x = xOf(row)
    return x === null ? Infinity : falling ? -x : x
  }
  const sorted = rows.every(
    (row, i) => i === 0 || placeOf(rows[i - 1]) <= placeOf(row),
  )
  return sorted
    ? rows
    : rows.sort((a, b) => compareNumbers(placeOf(a), placeOf(b)))
}

// A point the chart adds to hold a step's last level: it is not a row, so it
// has no reading to show. ECharts copies the option, so the point says it.
const isHeldPoint = (point: unknown): boolean =>
  typeof point === "object" && point !== null && "held" in point

// A step line holds each value until the next point's x, so the last point of
// every non-null run has zero width. Give it one more interval to hold, in the
// direction the points run.
const holdStepRunEnds = (points: unknown[]): unknown[] => {
  const coordinates = points.map((point) => pointValue(point) as unknown[])
  const xs = coordinates
    .map(([x]) => x)
    .filter((x): x is number => typeof x === "number")
  let interval = Infinity
  for (let i = 1; i < xs.length; i++) {
    const gap = Math.abs(xs[i] - xs[i - 1])
    if (gap > 0 && gap < interval) interval = gap
  }
  if (!Number.isFinite(interval)) return points
  const hold = fallsInX(xs) ? -interval : interval
  return points.flatMap((point, i) => {
    const [x, y] = coordinates[i]
    const endsRun =
      typeof x === "number" && y != null && coordinates[i + 1]?.[1] == null
    if (!endsRun) return [point]
    const value = [x + hold, y]
    const held = pickedPoint(value, pickOfItem(point), readingOf(point))
    return [
      point,
      { ...(Array.isArray(held) ? { value } : (held as object)), held: true },
    ]
  })
}

// A clickable point: its value and the rows it was drawn from.
type PickedPoint = { value: unknown; pick: MarkPick }

const isPickedPoint = (point: unknown): point is PickedPoint =>
  point !== null &&
  typeof point === "object" &&
  !Array.isArray(point) &&
  "pick" in point &&
  "value" in point

const pointValue = (point: unknown): unknown =>
  typeof point === "object" && point !== null && "value" in point
    ? point.value
    : point

const drawsTime = (value: unknown): boolean =>
  typeof value === "string"
    ? Number.isFinite(Date.parse(value))
    : Number.isFinite(value)

const drawsX = (value: unknown, mode: XMode | undefined): boolean =>
  mode === "time"
    ? drawsTime(value)
    : Number.isFinite(value) ||
      (mode === "category" && typeof value === "string")

const drawsCartesianPoint = (value: unknown, mode: XMode): boolean =>
  Array.isArray(value)
    ? drawsX(value[0], mode) && Number.isFinite(value[1])
    : mode === "category" && Number.isFinite(value)

// The builders emit placeholder items for alignment, gaps and missing readings.
// Count marks from their required coordinates before attaching guides.
const drawsPresetMark = (
  item: unknown,
  seriesType: unknown,
  queryType: ChartType,
  mode?: XMode,
): boolean => {
  if (isHeldPoint(item)) return false
  const value = pointValue(item)
  switch (seriesType) {
    case "pie":
      return typeof value === "number" && Number.isFinite(value) && value >= 0
    case "boxplot":
      return (
        Array.isArray(value) &&
        value.length === 5 &&
        value.every(Number.isFinite)
      )
    case "candlestick":
      if (!Array.isArray(value)) return false
      return mode === "category"
        ? value.length === 4 && value.every(Number.isFinite)
        : value.length === 5 &&
            drawsX(value[0], mode) &&
            value.slice(1).every(Number.isFinite)
    case "heatmap":
    case "custom":
      if (queryType === "heatmap") return drawsHeatmapCell(item)
      if (!Array.isArray(value)) return false
      return mode === undefined
        ? typeof value[0] === "string" &&
            drawsTime(value[1]) &&
            drawsTime(value[2])
        : drawsX(value[0], mode) &&
            Number.isFinite(value[1]) &&
            Number.isFinite(value[2])
    default:
      return mode !== undefined && drawsCartesianPoint(value, mode)
  }
}

type PresetMarks = { series: number; points: number; hasSeries: boolean }
type RecordMarks = (
  series: readonly ({ type?: unknown; data?: unknown } | null | undefined)[],
  query: ResolvedQuery,
  mode?: XMode,
) => void

const pickedPoint = (
  value: unknown,
  pick: MarkPick | undefined,
  exact?: string | (string | undefined)[],
  exactX?: string,
): unknown => {
  const display = markReadings(exact, exactX)
  return pick || display.readings
    ? {
        value,
        ...display,
        ...(pick && { pick }),
      }
    : value
}

// The pick of a query's row, drawn from `column`, when clicks are enabled.
const rowPick = (
  q: Pick<ResolvedQuery, "index">,
  ctx: { clickEnabled?: boolean },
  row: number,
  column: number,
): MarkPick | undefined =>
  ctx.clickEnabled === true && q.index >= 0
    ? pickOf(q.index, [row], column)
    : undefined

// The pick of a mark drawn from several points, as `mergePicks` folds them.
// The first pick stays borrowed until a second arrives; the merge then owns a
// copy of its rows, and later rows are appended to it, not copied again.
type GatheredPick = { pick: MarkPick | undefined; owned?: boolean }

const gatherPick = (into: GatheredPick, next: MarkPick | undefined) => {
  if (!next) return
  const { pick } = into
  if (pick && into.owned && pick.statement === next.statement) {
    const { rows } = pick
    if (pick.column !== next.column) into.pick = pickOf(pick.statement, rows)
    for (const row of next.rows) rows.push(row)
  } else {
    into.pick = mergePicks(pick, next)
    into.owned = pick !== undefined && into.pick !== undefined
  }
}

// Rows (by index) whose x labels repeat take one slot: the last one's point,
// or the points combined, drawn from all of their rows.
const alignPointsToCategoryUnion = (
  q: ResolvedQuery,
  rows: number[],
  xIdx: number,
  union: string[],
  ctx: SeriesContext,
  toPoint: (row: number) => unknown,
  combine?: (a: unknown, b: unknown, pick: MarkPick | undefined) => unknown,
): unknown[] => {
  const byCategory = new Map<string, unknown>()
  // Picks of the combined slots, only when the points have them.
  let picks: Map<string, GatheredPick> | undefined
  for (const row of rows) {
    const key = plotCategory(q.dataset[row][xIdx], ctx)
    const point = toPoint(row)
    if (!combine || !byCategory.has(key)) {
      byCategory.set(key, point)
      continue
    }
    const prev = byCategory.get(key)
    const pick = pickOfItem(point)
    let gathered = picks?.get(key)
    if (!gathered && pick) {
      gathered = { pick: pickOfItem(prev) }
      picks = picks ?? new Map()
      picks.set(key, gathered)
    }
    if (gathered) gatherPick(gathered, pick)
    byCategory.set(
      key,
      combine(prev, point, gathered ? gathered.pick : pickOfItem(prev)),
    )
  }
  return union.map((label) => byCategory.get(label) ?? null)
}

// Marks a series whose values were turned into shares of 100.
const PERCENT = "__percent"
// Marks a scatter series coloured by a column: [min, max] of its values.
const COLOR_SCALE = "__colorScale"
// Marks a scatter series sized or coloured by columns: what each value is.
const POINT_COLUMNS = "__pointColumns"

type PointColumns = {
  x: string
  y: string
  size?: string
  color?: string
  categorical?: boolean
}

type AxisTooltipDatum = {
  seriesIndex: number
  dataIndex: number
  data: unknown
  value: unknown
  seriesName: string
  marker?: string
  axisValueLabel?: string
}

// A time tuple still has its original timestamp. A numeric tuple may have
// rounded its X coordinate, so prefer the reading carried by the mark.
const sampleX = (
  { data, value, axisValueLabel }: AxisTooltipDatum,
  mode: XMode,
) => {
  if (mode === "category" || !Array.isArray(value)) return axisValueLabel ?? ""
  const x: unknown = displayReading(data, value[0], "x")
  if (mode === "time" && typeof x === "number") {
    const time = new Date(x)
    if (Number.isFinite(time.getTime())) return time.toISOString()
  }
  return String(x)
}

// A value without a format, as ECharts' own tooltip writes it: every digit,
// with thousands separators.
const plainReading = (value: unknown): string =>
  typeof value === "number"
    ? String(value).replace(/^-?\d+/, (whole) =>
        whole.replace(/\B(?=(?:\d{3})+$)/g, ","),
      )
    : formatValue(value, undefined)

// A point's tooltip: each of its values in its own column's format.
const pointTooltip =
  (columns: PointColumns, formats: ColumnFormats) => (params: unknown) => {
    const { marker, seriesName, value, data } = params as {
      marker?: string
      seriesName?: string
      value: unknown[]
      data?: unknown
    }
    const lines = [columns.x, columns.y, columns.size, columns.color].flatMap(
      (column, i) => {
        if (column === undefined) return []
        const v: unknown = value[i]
        const reading =
          i === 0 && columns.categorical && typeof v === "string"
            ? formatValue(categoryLabelOfKey(v), formats[column], "short")
            : formatReading(data, v, formats[column], i, "short")
        return [`${escapeHtml(column)} <b>${escapeHtml(reading)}</b>`]
      },
    )
    return `${marker ?? ""}${escapeHtml(seriesName ?? "")}<br/>${lines.join("<br/>")}`
  }

const isPercentStack = (q: Pick<ResolvedQuery, "type" | "percentStack">) =>
  q.percentStack === true &&
  (q.type === "area" || q.type === "stepArea" || q.type === "stackedBar")

const numericExtent = (values: (number | null)[]): [number, number] | null => {
  const finite = values.filter((v): v is number => v !== null)
  return finite.length ? [minOf(finite), maxOf(finite)] : null
}

const MIN_POINT = 6
const MAX_POINT = 32

// Points sized and coloured by columns: [x, y, size, colour] per row.
const scatterEncoding = (q: ResolvedQuery, notebook?: boolean) => {
  if (q.type !== "scatter" || !q.scatter) return null
  const idx = columnIndexesOf(q.columns)
  const sizeIdx = q.scatter.size ? idx.get(q.scatter.size) : undefined
  const colorIdx = q.scatter.color ? idx.get(q.scatter.color) : undefined
  if (sizeIdx === undefined && colorIdx === undefined) return null
  const valuesOf = (i: number | undefined) =>
    i === undefined ? [] : q.dataset.map((row) => toNumberOrNull(row[i]))
  const sizes = numericExtent(valuesOf(sizeIdx))
  const colors = numericExtent(valuesOf(colorIdx))
  const colorReadings =
    notebook &&
    colorIdx !== undefined &&
    hasExactReadings(q.columns[colorIdx]?.type)
      ? readingExtent(
          q.dataset,
          (row) =>
            exactReading(row[colorIdx], q.columns[colorIdx].type) ??
            toNumberOrNull(row[colorIdx]),
        )
      : undefined
  // Area grows with the value, so the radius with its square root.
  const symbolSize = (value: unknown) => {
    const v = Array.isArray(value) ? toNumberOrNull(value[2]) : null
    if (v === null || !sizes) return MIN_POINT
    const [lo, hi] = sizes
    const t = hi > lo ? Math.sqrt((v - lo) / (hi - lo)) : 0.5
    return MIN_POINT + t * (MAX_POINT - MIN_POINT)
  }
  return {
    readings: (row: Dataset[number], xIdx: number, yIdx: number) =>
      [xIdx, yIdx, sizeIdx, colorIdx].map((i) =>
        i === undefined ? undefined : exactReading(row[i], q.columns[i]?.type),
      ),
    tuple: (x: unknown, row: Dataset[number], yIdx: number) => [
      x,
      toNumberOrNull(row[yIdx]),
      sizeIdx === undefined ? null : toNumberOrNull(row[sizeIdx]),
      colorIdx === undefined ? null : toNumberOrNull(row[colorIdx]),
    ],
    extras: (yName: string, categorical: boolean): Series => ({
      dimensions: [
        q.xColumn ?? "x",
        yName,
        q.scatter?.size ?? "size",
        q.scatter?.color ?? "colour",
      ],
      encode: {
        x: 0,
        y: 1,
        tooltip: [
          1,
          ...(sizeIdx !== undefined ? [2] : []),
          ...(colorIdx !== undefined ? [3] : []),
        ],
      },
      ...(sizeIdx !== undefined ? { symbolSize } : {}),
      [POINT_COLUMNS]: {
        x: q.xColumn ?? "x",
        y: yName,
        categorical,
        ...(sizeIdx !== undefined ? { size: q.scatter?.size } : {}),
        ...(colorIdx !== undefined ? { color: q.scatter?.color } : {}),
      } satisfies PointColumns,
      ...(colorIdx !== undefined && colors
        ? {
            [COLOR_SCALE]: {
              extent: colors,
              column: q.scatter?.color,
              readings: colorReadings,
            },
          }
        : {}),
      // Sized points overlap; let the ones behind show through.
      itemStyle: { opacity: 0.8 },
      large: false,
    }),
  }
}

// Bound the dense stack before allocating ECharts' per-series slots.
const MAX_PERCENT_STACK_SLOTS = 40_000

// Resolve the plots once, before checking whether their result is complete.
// A pie is skipped in a combined chart; the other standalone types take
// precedence when they are the anchor.
const presetDrawing = (queries: ResolvedQuery[]) => {
  const anchor = queries[0]
  const standalone =
    anchor &&
    drawsAlone(anchor) &&
    (anchor.type !== "pie" || queries.length === 1)
      ? anchor
      : undefined
  return {
    anchor,
    standalone,
    contributors: standalone
      ? [standalone]
      : queries.filter((q) => !drawsAlone(q)),
  }
}

type PresetDrawing = ReturnType<typeof presetDrawing>

// A pie and a 100% stack need the complete result to show shares of the
// whole. A partitioned 100% stack also has a dense allocation limit.
const contributorSharesProblem = (
  queries: ResolvedQuery[],
  notebook = true,
): string | undefined => {
  for (const q of queries) {
    const pie = q.type === "pie"
    if ((!pie && !isPercentStack(q)) || !q.dataset.length) continue
    const idx = columnIndexesOf(q.columns)
    const xIdx = q.xColumn == null ? undefined : idx.get(q.xColumn)
    const metrics = (pie ? q.yColumns.slice(0, 1) : q.yColumns).filter(
      (column) => idx.has(column),
    )
    if (xIdx === undefined || metrics.length === 0) continue
    const label = notebook ? queryLabel(q.index) : `Q${q.index + 1}`
    if (q.partial) {
      const chart = pie ? "a pie" : "a 100% stack"
      return `${label}: ${chart} requires complete results. Narrow the query or aggregate the result in SQL.`
    }
    if (pie || q.partitionByColumn == null) continue
    const partIdx = idx.get(q.partitionByColumn)
    if (partIdx === undefined) continue
    const partitions = new Set<string>()
    const xs = new Set<string>()
    for (const row of q.dataset) {
      partitions.add(plotCategory(row[partIdx], { notebook }))
      xs.add(notebook ? categoryKey(row[xIdx]) : String(row[xIdx]))
    }
    if (partitions.size > MAX_PARTITION_SERIES)
      return `${label}: a 100% stack supports up to ${MAX_PARTITION_SERIES} partitions. Group partitions or narrow the query so the stack can show the full total.`
    if (partitions.size * xs.size * metrics.length > MAX_PERCENT_STACK_SLOTS)
      return `${label}: too many points to align this 100% stack. Use larger buckets or narrow the query.`
  }
}

export const sharesProblem = (queries: ResolvedQuery[]): string | undefined =>
  contributorSharesProblem(presetDrawing(queries).contributors)

// The plot stacks magnitudes. Keep the signed sum of repeated readings for the tooltip.
const signedContribution = (
  point: unknown,
  value: number | null,
): number | null =>
  typeof point === "object" &&
  point !== null &&
  "signedTotal" in point &&
  typeof point.signedTotal === "number"
    ? point.signedTotal
    : value

// Points at the same x add up to one share, drawn from all of their rows.
const aggregateContinuousShares = (series: Series[]) => {
  for (const s of series) {
    const points = s.data as unknown[]
    const byX = new Map<
      unknown,
      {
        sum: number | null
        signedTotal: number | null
        exactTotal?: Decimal
        pick: MarkPick | undefined
        owned?: boolean
      }
    >()
    for (const point of points) {
      const [x, y] = pointValue(point) as [unknown, unknown]
      const v = toNumberOrNull(y)
      const pick = pickOfItem(point)
      const bucket = byX.get(x)
      if (!bucket) {
        byX.set(x, {
          sum: v === null ? null : Math.abs(v),
          signedTotal: v,
          exactTotal: addReading(undefined, readingOf(point)),
          pick,
        })
      } else {
        if (v !== null) {
          const raw = readingOf(point)
          if (raw !== undefined || bucket.exactTotal !== undefined)
            bucket.exactTotal = addReading(
              bucket.exactTotal ?? addReading(undefined, bucket.signedTotal),
              raw ?? v,
            )
          bucket.sum = (bucket.sum ?? 0) + Math.abs(v)
          bucket.signedTotal = (bucket.signedTotal ?? 0) + v
        }
        gatherPick(bucket, pick)
      }
    }
    if (byX.size === points.length) continue
    s.data = [...byX].map(([x, { sum, signedTotal, exactTotal, pick }]) => ({
      value: [x, sum],
      signedTotal,
      ...markReadings(exactText(exactTotal)),
      ...(pick && { pick }),
    }))
  }
}

// ECharts stacks continuous axes by data index. Give each series the same
// slots, padding missing x values with gaps.
const alignContinuousStacks = (series: Series[]) => {
  if (series.length < 2) return
  type X = string | number | null
  const xOf = (point: unknown) => (pointValue(point) as [X, unknown])[0]
  const first = series[0].data as unknown[]
  if (
    series.slice(1).every(({ data }) => {
      const points = data as unknown[]
      return (
        points.length === first.length &&
        points.every((point, i) => xOf(point) === xOf(first[i]))
      )
    })
  )
    return
  const counts = new Map<X, number>()
  const pointsBySeries = series.map((s) => {
    const points = new Map<X, unknown[]>()
    for (const point of s.data as unknown[]) {
      const x = xOf(point)
      const bucket = points.get(x) ?? []
      bucket.push(point)
      points.set(x, bucket)
      counts.set(x, Math.max(counts.get(x) ?? 0, bucket.length))
    }
    return points
  })
  // The shared slots run right to left when a step does and none runs the
  // other way.
  const xs = series.map(({ data }) => (data as unknown[]).map(xOf))
  const falling =
    xs.some(fallsInX) && !xs.some((values) => fallsInX([...values].reverse()))
  const axis = [...counts.keys()].sort((a, b) => {
    if (typeof a === "number" && typeof b === "number")
      return falling ? b - a : a - b
    const left = String(a)
    const right = String(b)
    return left < right ? -1 : left > right ? 1 : 0
  })
  series.forEach((s, index) => {
    const points = pointsBySeries[index]
    s.data = axis.flatMap((x) =>
      Array.from(
        { length: counts.get(x) ?? 0 },
        (_, i) => points.get(x)?.[i] ?? [x, null],
      ),
    )
  })
}

// Turns each x's stacked values into shares of their total, in place.
const toPercentShares = (series: Series[]) => {
  const keyOf = (point: unknown, i: number) => {
    const value = pointValue(point)
    return Array.isArray(value) ? String(value[0]) : String(i)
  }
  const valueOf = (point: unknown) => {
    const value = pointValue(point)
    return toNumberOrNull(Array.isArray(value) ? value[1] : value)
  }
  const totals = new Map<string, number>()
  let hasLoss = false
  for (const s of series)
    (s.data as unknown[]).forEach((point, i) => {
      const v = valueOf(point)
      if (v !== null) {
        if (signedContribution(point, v) !== Math.abs(v)) hasLoss = true
        totals.set(
          keyOf(point, i),
          (totals.get(keyOf(point, i)) ?? 0) + Math.abs(v),
        )
      }
    })
  for (const s of series) {
    const signedValues = hasLoss
      ? ([] as (number | string | null)[])
      : undefined
    s.data = (s.data as unknown[]).map((point, i) => {
      const v = valueOf(point)
      signedValues?.push(readingOf(point) ?? signedContribution(point, v))
      const total = totals.get(keyOf(point, i)) ?? 0
      const share =
        v === null || total === 0 ? null : (Math.abs(v) / total) * 100
      const value = pointValue(point)
      const shareValue = Array.isArray(value) ? [value[0], share] : share
      return isPickedPoint(point)
        ? { value: shareValue, pick: point.pick }
        : shareValue
    })
    s[PERCENT] = signedValues ?? true
  }
}

// The theme hides line symbols and a line needs two points to draw a
// segment, so a series with fewer than two values (a single sampled bucket)
// would draw nothing. Show its points instead. Both keys are always set:
// chart updates merge into the prior option, so an omitted key would keep
// the points of an earlier sparse result on screen.
const lineSymbolExtras = (
  seriesType: "line" | "bar" | "scatter",
  restingSymbol: string,
  data: unknown[],
  mode: XMode,
): Record<string, unknown> => {
  if (seriesType !== "line") return {}
  let previous = false
  for (const point of data) {
    const visible = drawsCartesianPoint(pointValue(point), mode)
    if (visible && previous) return { showSymbol: false, symbol: restingSymbol }
    previous = visible
  }
  return { showSymbol: true, symbol: LINE_SYMBOL }
}

const buildCartesianSeries = (
  q: ResolvedQuery,
  ctx: SeriesContext,
): Series[] => {
  const out = cartesianSeriesOf(q, ctx)
  if (isPercentStack(q)) {
    // Areas stack only when asked; shares of a total always stack.
    for (const s of out) s.stack = `stack-${q.index}`
    if (ctx.xMode === "time" || ctx.xMode === "value") {
      aggregateContinuousShares(out)
      alignContinuousStacks(out)
    }
    toPercentShares(out)
  }
  return out
}

const cartesianSeriesOf = (
  q: ResolvedQuery,
  ctx: SeriesContext,
  sharedRows?: number[],
): Series[] => {
  const { seriesType, lineExtras, restingSymbol, perfExtras, isStacked } =
    resolveSeriesRenderSpec(q.type, ctx.clickEnabled === true)
  const scatter = scatterEncoding(q, ctx.notebook)
  const metrics = ctx.notebook ? [...new Set(q.yColumns)] : q.yColumns
  // A sized or coloured point carries its x in every mode.
  const xValue = (row: Dataset[number], xIdx: number) =>
    ctx.xMode === "time"
      ? row[xIdx]
      : ctx.xMode === "value"
        ? toNumberOrNull(row[xIdx])
        : plotCategory(row[xIdx], ctx)
  const yAxisIndex = q.axis === "right" ? 1 : 0
  const idx = columnIndexesOf(q.columns)
  const xIdx = q.xColumn != null ? idx.get(q.xColumn) : undefined
  if (xIdx === undefined) return []
  // A point is drawn from its row's x.
  const pointsFor = (rows: number[], yIdx: number): unknown[] => {
    if (ctx.xMode === "value" && q.type === "stepArea") {
      // A step would extend to the x of an edge null. Keep gaps inside the series.
      let start = 0
      let end = rows.length
      while (
        start < end &&
        toNumberOrNull(q.dataset[rows[start]][yIdx]) === null
      )
        start++
      while (
        end > start &&
        toNumberOrNull(q.dataset[rows[end - 1]][yIdx]) === null
      )
        end--
      if (start !== 0 || end !== rows.length) rows = rows.slice(start, end)
    }
    const keepReading = ctx.notebook
    const holds = ctx.xMode === "value" && q.type === "stepLine"
    const toPoint = (i: number) => {
      const row = q.dataset[i]
      const y = toNumberOrNull(row[yIdx])
      const value = scatter
        ? scatter.tuple(xValue(row, xIdx), row, yIdx)
        : ctx.xMode === "category"
          ? y
          : [xValue(row, xIdx), y]
      const exact = keepReading
        ? scatter
          ? scatter.readings(row, xIdx, yIdx)
          : y !== null
            ? exactReading(row[yIdx], q.columns[yIdx]?.type)
            : undefined
        : undefined
      const exactX =
        keepReading && ctx.xMode === "value" && !isPercentStack(q)
          ? exactReading(row[xIdx], q.columns[xIdx]?.type)
          : undefined
      return pickedPoint(value, rowPick(q, ctx, i, xIdx), exact, exactX)
    }
    // Shares of one category add up; `pick` holds the rows of all of them.
    const combineShare = (
      a: unknown,
      b: unknown,
      pick: MarkPick | undefined,
    ) => {
      const left = toNumberOrNull(pointValue(a))
      const right = toNumberOrNull(pointValue(b))
      const value =
        left === null && right === null
          ? null
          : Math.abs(left ?? 0) + Math.abs(right ?? 0)
      const leftSigned = signedContribution(a, left)
      const rightSigned = signedContribution(b, right)
      const exactLeft = readingOf(a)
      const exactRight = readingOf(b)
      return {
        value,
        signedTotal:
          value === null ? null : (leftSigned ?? 0) + (rightSigned ?? 0),
        ...((exactLeft !== undefined || exactRight !== undefined) && {
          ...markReadings(
            exactText(
              addReading(
                addReading(undefined, exactLeft ?? leftSigned),
                exactRight ?? rightSigned,
              ),
            ),
          ),
        }),
        ...(pick && { pick }),
      }
    }
    return !scatter && ctx.xMode === "category" && ctx.categoryUnion
      ? alignPointsToCategoryUnion(
          q,
          rows,
          xIdx,
          ctx.categoryUnion,
          ctx,
          toPoint,
          isPercentStack(q) ? combineShare : undefined,
        )
      : holds
        ? holdStepRunEnds(rows.map(toPoint))
        : rows.map(toPoint)
  }
  const stack = isStacked ? `stack-${q.index}` : undefined
  const out: Series[] = []

  const partIdx =
    q.partitionByColumn != null ? idx.get(q.partitionByColumn) : undefined

  if (partIdx !== undefined) {
    // Long → wide pivot: each distinct partition value → its own series.
    const groups = new Map<string, Map<string, number[]>>()
    for (const rowIndex of sharedRows ?? q.dataset.keys()) {
      const partVal = plotCategory(q.dataset[rowIndex][partIdx], ctx)
      let metricMap = groups.get(partVal)
      if (!metricMap) {
        metricMap = new Map()
        groups.set(partVal, metricMap)
      }
      for (const yName of metrics) {
        const yIdx = idx.get(yName)
        if (yIdx === undefined) continue
        let rows = metricMap.get(yName)
        if (!rows) {
          rows = []
          metricMap.set(yName, rows)
        }
        rows.push(rowIndex)
      }
    }
    const sortedKeys = [...groups.keys()]
      .sort(ctx.notebook ? compareCategoryKeys : undefined)
      .slice(0, MAX_PARTITION_SERIES)
    for (const partVal of sortedKeys) {
      const label = ctx.notebook ? categoryLabelOfKey(partVal) : partVal
      const metricMap = groups.get(partVal)
      if (!metricMap) continue
      for (const [yName, rows] of metricMap) {
        const yIdx = idx.get(yName)
        if (yIdx === undefined) continue
        // Band partitions already follow the fill. Otherwise order just the
        // visible partitions, after the series cap.
        const order = sharedRows ? rows : seriesRows(q, ctx, xIdx, yIdx, rows)
        const data = pointsFor(order, yIdx)
        out.push({
          name: metrics.length > 1 ? `${label} · ${yName}` : label,
          ...(ctx.notebook && {
            [PARTITION_VALUE]: legacyCategoryOfKey(partVal),
            id: notebookSeriesId(q.index, {
              column: yName,
              partition: q.partitionByColumn,
              group:
                categoryOfKey(partVal) === null
                  ? null
                  : legacyCategoryOfKey(partVal),
            }),
          }),
          [Y_COLUMN]: yName,
          type: seriesType,
          yAxisIndex,
          data,
          ...lineExtras,
          ...lineSymbolExtras(seriesType, restingSymbol, data, ctx.xMode),
          ...perfExtras,
          ...(scatter
            ? scatter.extras(
                yName,
                ctx.notebook === true && ctx.xMode === "category",
              )
            : {}),
          ...(stack ? { stack } : {}),
        })
      }
    }
    return out
  }

  for (const name of metrics) {
    const yIdx = idx.get(name)
    if (yIdx === undefined) continue
    const order = sharedRows ?? seriesRows(q, ctx, xIdx, yIdx)
    const data = pointsFor(order, yIdx)
    out.push({
      name,
      ...(ctx.notebook && { id: notebookSeriesId(q.index, { column: name }) }),
      [Y_COLUMN]: name,
      type: seriesType,
      yAxisIndex,
      data,
      ...lineExtras,
      ...lineSymbolExtras(seriesType, restingSymbol, data, ctx.xMode),
      ...perfExtras,
      ...(scatter
        ? scatter.extras(
            name,
            ctx.notebook === true && ctx.xMode === "category",
          )
        : {}),
      ...(stack ? { stack } : {}),
    })
  }
  return out
}

// Rows of [x, ...values] for a series over the chart's x axis: by time or
// value, or aligned to the shared categories.
const alignedRows = (
  q: ResolvedQuery,
  xIdx: number,
  valueIdxs: number[],
  ctx: SeriesContext,
  rows = seriesRows(q, ctx, xIdx),
): unknown[] => {
  const toPoint = (i: number) => {
    const row = q.dataset[i]
    const x =
      ctx.xMode === "time"
        ? row[xIdx]
        : ctx.xMode === "value"
          ? toNumberOrNull(row[xIdx])
          : plotCategory(row[xIdx], ctx)
    const value = [x, ...valueIdxs.map((i) => toNumberOrNull(row[i]))]
    return pickedPoint(
      value,
      rowPick(q, ctx, i, xIdx),
      ctx.notebook
        ? [xIdx, ...valueIdxs].map((idx) =>
            exactReading(row[idx], q.columns[idx]?.type),
          )
        : undefined,
      ctx.notebook && ctx.xMode === "value"
        ? exactReading(row[xIdx], q.columns[xIdx]?.type)
        : undefined,
    )
  }
  if (ctx.xMode === "category" && ctx.categoryUnion)
    return alignPointsToCategoryUnion(
      q,
      rows,
      xIdx,
      ctx.categoryUnion,
      ctx,
      toPoint,
    ).filter((value) => value !== null)
  return rows.map(toPoint)
}

// A data item of one row, drawn from `column` of it.
const rowItem = (
  q: ResolvedQuery,
  context: ChartContext,
  row: number,
  column: number,
  value: unknown[],
  name?: string,
) =>
  withPick(
    { value, ...(name !== undefined ? { name } : {}) },
    rowPick(q, context, row, column),
  )

const roleIndexes = (
  q: ResolvedQuery,
  names: readonly string[],
): number[] | null => {
  const idx = columnIndexesOf(q.columns)
  const out = names.map((role) => {
    const column = q.roles?.[role]
    return column !== undefined ? idx.get(column) : undefined
  })
  return out.every((i) => i !== undefined) ? out : null
}

// The area between two columns (areaRange), with the query's y columns as
// lines inside it: forecast bands, percentile ranges, min-max envelopes.
const buildBandSeries = (q: ResolvedQuery, ctx: SeriesContext): Series[] => {
  const idx = columnIndexesOf(q.columns)
  const xIdx = q.xColumn != null ? idx.get(q.xColumn) : undefined
  const edges = roleIndexes(q, ["lower", "upper"])
  if (xIdx === undefined || !edges) return []
  const rows = seriesRows(q, ctx, xIdx)
  const yAxisIndex = q.axis === "right" ? 1 : 0
  const band: Series = {
    name: q.name ?? `${q.roles?.lower} – ${q.roles?.upper}`,
    ...(ctx.notebook && { id: notebookSeriesId(q.index, { role: "band" }) }),
    type: "custom",
    renderItem: "areaRange",
    clip: true,
    yAxisIndex,
    data: alignedRows(q, xIdx, edges, ctx, rows),
    dimensions: [q.xColumn ?? "x", q.roles?.lower ?? "", q.roles?.upper ?? ""],
    encode: { x: 0, y: [1, 2], tooltip: [1, 2] },
    itemPayload: {
      opacity: 0.22,
      clickEnabled: ctx.clickEnabled === true,
    },
    [Y_COLUMN]: q.roles?.lower,
    [READING_COLUMNS]: [undefined, q.roles?.lower, q.roles?.upper],
    animation: false,
  }
  const lines = cartesianSeriesOf({ ...q, type: "line" }, ctx, rows)
  return [band, ...lines]
}

// A bar from start to end per x: daily high-low, spreads, any range.
const buildRangeSeries = (q: ResolvedQuery, ctx: SeriesContext): Series[] => {
  const idx = columnIndexesOf(q.columns)
  const xIdx = q.xColumn != null ? idx.get(q.xColumn) : undefined
  const ends = roleIndexes(q, ["start", "end"])
  if (xIdx === undefined || !ends) return []
  return [
    {
      name: q.name ?? `${q.roles?.start} – ${q.roles?.end}`,
      ...(ctx.notebook && { id: notebookSeriesId(q.index, { role: "range" }) }),
      type: "custom",
      renderItem: "barRange",
      // Bars partly outside a zoomed window are cut at the plot's edge.
      clip: true,
      yAxisIndex: q.axis === "right" ? 1 : 0,
      data: alignedRows(q, xIdx, ends, ctx),
      dimensions: [q.xColumn ?? "x", q.roles?.start ?? "", q.roles?.end ?? ""],
      encode: { x: 0, y: [1, 2], tooltip: [1, 2] },
      itemPayload: { barWidth: "60%", borderRadius: 2 },
      [Y_COLUMN]: q.roles?.start,
      [READING_COLUMNS]: [undefined, q.roles?.start, q.roles?.end],
    },
  ]
}

/** Types drawn on axes of their own: they show alone, not with others. */
export const drawsAlone = (
  q: Pick<ResolvedQuery, "type" | "columns" | "roles">,
) =>
  q.type === "pie" ||
  q.type === "heatmap" ||
  q.type === "boxplot" ||
  (q.type === "rangeBar" && rangeIsTime(q))

const rangeIsTime = (q: Pick<ResolvedQuery, "columns" | "roles">) => {
  const start = q.columns.find((c) => c.name === q.roles?.start)
  return start !== undefined && classifyColumn(start) === "temporal"
}

const isTimeColumn = (q: ResolvedQuery, name: string | null | undefined) => {
  const column = q.columns.find((c) => c.name === name)
  return column !== undefined && classifyColumn(column) === "temporal"
}

// Category labels for times: the date, the time of day, or both, whichever
// tells the values apart.
export const timeCategoryLabels = (values: unknown[]): string[] => {
  const parsed = values.map((v) => {
    const text = typeof v === "string" ? v : toCategoryLabel(v)
    const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(:\d{2})?/.exec(text)
    return m ? { date: m[1], time: m[2], seconds: m[3] ?? "", text } : null
  })
  if (parsed.some((p) => p === null)) return values.map(toCategoryLabel)
  const ok = parsed as { date: string; time: string; seconds: string }[]
  const oneDay = ok.every((p) => p.date === ok[0].date)
  const midnight = ok.every(
    (p) => p.time === "00:00" && (p.seconds === "" || p.seconds === ":00"),
  )
  const withSeconds = new Set(ok.map((p) => p.date + p.time)).size < ok.length
  return ok.map((p) =>
    midnight
      ? p.date
      : oneDay
        ? `${p.time}${withSeconds ? p.seconds : ""}`
        : `${p.date.slice(5)} ${p.time}`,
  )
}

const categoryLabelsOf = (q: ResolvedQuery, xIdx: number): string[] => {
  const values = q.dataset.map((row) => row[xIdx])
  return isTimeColumn(q, q.xColumn)
    ? timeCategoryLabels(values)
    : values.map(toCategoryLabel)
}

// Keep raw categories distinct. A GROUP BY without ORDER BY can return
// numbers or times out of order; text stays in result order.
const heatmapAxis = (q: ResolvedQuery, index: number, notebook?: boolean) => {
  const kind = classifyColumn(q.columns[index])
  const categories = [...new Set(q.dataset.map((row) => row[index]))]
  if (kind === "numeric")
    categories.sort((a, b) => {
      const x = toNumberOrNull(a)
      const y = toNumberOrNull(b)
      if (x === null || y === null)
        return (x === null ? 1 : 0) - (y === null ? 1 : 0)
      return x - y
    })
  if (kind === "temporal")
    categories.sort((a, b) => String(a).localeCompare(String(b)))
  const keys = categories.map(categoryKey)
  const legacyLabels = categories.map((value) =>
    value === null
      ? "(null)"
      : value === ""
        ? "(empty)"
        : toCategoryLabel(value),
  )
  const labels = notebook ? keys.map(categoryLabelOfKey) : legacyLabels
  const ticks = kind === "temporal" ? timeCategoryLabels(labels) : labels
  return {
    data: categories.map((_, i) => String(i)),
    positions: new Map(keys.map((key, i) => [key, i])),
    keys,
    legacyLabels,
    labels,
    tick: (key: string) => ticks[Number(key)] ?? "",
  }
}

const volumesOf = (q: ResolvedQuery): number[] => {
  const at = q.columns.findIndex((c) => c.name === q.volume)
  return at < 0
    ? []
    : q.dataset
        .map((row) => toNumberOrNull(row[at]))
        .filter((v): v is number => v !== null)
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value)

// Use the plotted prices in statement order for both panes. On a tie the
// previous close decides, even when zoom removes that row from the view.
const candleDirection = (
  open: unknown,
  close: unknown,
  previousClose?: number,
) => {
  if (!isFiniteNumber(open) || !isFiniteNumber(close)) return CANDLE_FLAT
  const reference =
    open === close && isFiniteNumber(previousClose) ? previousClose : open
  return reference <= close ? CANDLE_UP : CANDLE_DOWN
}

const pairVolumeSeries = (
  q: ResolvedQuery,
  context: ChartContext,
  candle: Series,
  yAxisIndex: number,
  floor: number,
): Series | null => {
  const vIdx = q.columns.findIndex((c) => c.name === q.volume)
  const candles = candle.data
  if (vIdx < 0 || !Array.isArray(candles)) return null
  const { colors, notebook } = context
  let previousClose: number | undefined
  return {
    name: q.volume,
    id: notebook
      ? notebookSeriesId(q.index, { role: "volume" })
      : `volume-${q.index}`,
    type: "bar",
    xAxisIndex: 1,
    yAxisIndex,
    barMinHeight: VOLUME_BAR_MIN_HEIGHT,
    itemStyle: VOLUME_BAR_STYLE,
    data: q.dataset.map((row, i) => {
      const mark: unknown = candles[i]
      const [x, open, close] = pointValue(mark) as unknown[]
      const direction = candleDirection(open, close, previousClose)
      if (isFiniteNumber(close)) previousClose = close
      if (colors && open === close && direction !== CANDLE_FLAT) {
        // ECharts otherwise recomputes a tie from the filtered window. Its
        // large renderer ignores per-candle styles.
        const color =
          direction === CANDLE_UP ? colors.chartUp : colors.chartDown
        candle.large = false
        candles[i] = {
          ...(Array.isArray(mark) ? { value: mark } : (mark as object)),
          itemStyle: { borderColorDoji: color, color0: color },
        }
      }
      // Keep the true reading even when the pane draws a stub at its floor.
      const volume = toNumberOrNull(row[vIdx])
      const drawn = volume !== null && volume < floor ? floor : volume
      return pickedPoint(
        [x, drawn, direction, volume],
        pickOfItem(mark),
        notebook
          ? [
              undefined,
              undefined,
              undefined,
              exactReading(row[vIdx], q.columns[vIdx]?.type),
            ]
          : undefined,
        readingOf(mark, "x"),
      )
    }),
  }
}

const EMPTY_CANDLE: (number | string)[] = ["-", "-", "-", "-"]

const buildCandlestickSeries = (
  q: ResolvedQuery,
  ctx: SeriesContext,
): Series[] => {
  if (!q.ohlc) return []
  const idx = columnIndexesOf(q.columns)
  const xIdx = q.xColumn != null ? idx.get(q.xColumn) : undefined
  const oIdx = idx.get(q.ohlc.open)
  const cIdx = idx.get(q.ohlc.close)
  const lIdx = idx.get(q.ohlc.low)
  const hIdx = idx.get(q.ohlc.high)
  if (
    xIdx === undefined ||
    oIdx === undefined ||
    cIdx === undefined ||
    lIdx === undefined ||
    hIdx === undefined
  ) {
    return []
  }
  const candle = (row: Dataset[number]): (number | string)[] => {
    const o = toNumberOrNull(row[oIdx])
    const c = toNumberOrNull(row[cIdx])
    const l = toNumberOrNull(row[lIdx])
    const h = toNumberOrNull(row[hIdx])
    if (o === null || c === null || l === null || h === null)
      return EMPTY_CANDLE
    return [o, c, l, h]
  }
  const point = (i: number) => {
    const row = q.dataset[i]
    const values = candle(row)
    const value =
      ctx.xMode === "category"
        ? values
        : [
            ctx.xMode === "time" ? row[xIdx] : toNumberOrNull(row[xIdx]),
            ...values,
          ]
    return pickedPoint(
      value,
      rowPick(q, ctx, i, xIdx),
      ctx.notebook && values !== EMPTY_CANDLE
        ? [
            ...(ctx.xMode === "category" ? [] : [xIdx]),
            oIdx,
            cIdx,
            lIdx,
            hIdx,
          ].map((idx) => exactReading(row[idx], q.columns[idx]?.type))
        : undefined,
      ctx.notebook && ctx.xMode === "value"
        ? exactReading(row[xIdx], q.columns[xIdx]?.type)
        : undefined,
    )
  }
  const rows = q.dataset.map((_, i) => i)
  const data =
    ctx.xMode === "category" && ctx.categoryUnion
      ? alignPointsToCategoryUnion(
          q,
          rows,
          xIdx,
          ctx.categoryUnion,
          ctx,
          point,
        ).map((value) => value ?? EMPTY_CANDLE)
      : rows.map(point)
  return [
    {
      name: q.name ?? DEFAULT_CANDLESTICK_SERIES_NAME,
      ...(ctx.notebook && {
        id: notebookSeriesId(q.index, { role: "candle" }),
      }),
      type: "candlestick",
      [READING_COLUMNS]: [
        ...(ctx.xMode === "category" ? [] : [undefined]),
        q.ohlc.open,
        q.ohlc.close,
        q.ohlc.low,
        q.ohlc.high,
      ],
      yAxisIndex: q.axis === "right" ? 1 : 0,
      data,
    },
  ]
}

// A full pie, a ring, or a half ring standing on its flat side.
const PIE_GEOMETRY: Record<PieShape, Record<string, unknown>> = {
  pie: { radius: "70%" },
  donut: { radius: ["35%", "70%"] },
  halfDonut: {
    radius: ["45%", "90%"],
    center: ["50%", "78%"],
    startAngle: 180,
    endAngle: 360,
  },
}

const buildPieChartOption = (
  q: ResolvedQuery,
  chartText: { fontSize: number },
  legend: object,
  context: ChartContext,
): EChartsOption => {
  const idx = columnIndexesOf(q.columns)
  const xIdx = q.xColumn != null ? idx.get(q.xColumn) : undefined
  const yIdx = q.yColumns[0] != null ? idx.get(q.yColumns[0]) : undefined
  if (xIdx === undefined || yIdx === undefined)
    return { tooltip: { trigger: "item", textStyle: chartText } }
  const colors = context.notebook ? context.colors : undefined
  const pins = new Map(
    q.categoryColors?.flatMap(({ column, metric, value, color }) =>
      column === q.xColumn && metric === undefined
        ? [[value, color] as const]
        : [],
    ),
  )
  const defaults = colors && pins.size > 0 ? notebookPalette(colors) : undefined
  // Reserve the palette from the raw slice names in row order. ECharts skips
  // explicitly colored slices, and uses the raw index for a blank slice name.
  const data = q.dataset.map((row, i) => {
    const name = plotCategory(row[xIdx], context)
    const value = toNumberOrNull(row[yIdx])
    return withPick(
      {
        name,
        value: value ?? (context.notebook ? NaN : 0),
        ...(context.notebook &&
          value !== null && {
            ...markReadings(exactReading(row[yIdx], q.columns[yIdx]?.type)),
          }),
        ...(colors &&
          defaults && {
            itemStyle: {
              color: seriesHue(
                colors,
                pins.get(legacyCategoryOfKey(name)),
                defaults(name || String(i)),
              ),
            },
          }),
      },
      rowPick(q, context, i, xIdx),
    )
  })
  const hasCategoryLabels =
    context.notebook &&
    data.some(({ name }) => name !== categoryLabelOfKey(name))
  const format = (v: unknown, index: number) =>
    formatReading(data[index], v, context.formats?.[q.yColumns[0]])
  return {
    tooltip: {
      trigger: "item",
      textStyle: chartText,
      valueFormatter: format,
      ...(hasCategoryLabels && {
        formatter: (p: unknown) => {
          const { name, value, dataIndex, marker } = p as {
            name: string
            value: unknown
            dataIndex: number
            marker?: string
          }
          return `${escapeHtml(q.yColumns[0])}<br/>${marker ?? ""}${escapeHtml(categoryLabelOfKey(name))} <b>${escapeHtml(format(value, dataIndex))}</b>`
        },
      }),
    },
    legend: hasCategoryLabels
      ? { ...legend, formatter: categoryLabelOfKey }
      : legend,
    series: [
      {
        name: q.yColumns[0],
        type: "pie",
        ...PIE_GEOMETRY[q.pieShape ?? "donut"],
        avoidLabelOverlap: true,
        label: {
          show: true,
          formatter: data.some((item) => readingOf(item) !== undefined)
            ? precisePieLabel
            : hasCategoryLabels
              ? ({ name, percent }: { name: string; percent?: number }) =>
                  `${categoryLabelOfKey(name)}: ${percent ?? 0}%`
              : "{b}: {d}%",
          fontSize: CHART_FONT_SIZE,
          // Labels sit at the sides, using the width the circle leaves.
          alignTo: "edge",
          edgeDistance: 8,
        },
        data,
      },
    ],
  }
}

type StandaloneContext = {
  chartText: { fontSize: number }
  axisLabel: { fontSize: number; hideOverlap: boolean }
  axisName: { fontSize: number }
  legend: object
  context: ChartContext
}

const STANDALONE_GRID = {
  left: 24,
  right: 24,
  top: 24,
  bottom: GRID_BOTTOM_NO_ZOOM,
  containLabel: true,
}

const formatterOf = (context: ChartContext, column: string | undefined) => {
  const format = column ? context.formats?.[column] : undefined
  return (v: unknown) => formatValue(v, format)
}

const axisTickFormatter = (format: ColumnFormat) => {
  const tickFormat = { ...format, prefix: "", suffix: "" }
  return (v: number) => formatValue(v, tickFormat)
}

// "09:00 → 10:30 · 1h 30m": a span's ends, as time labels, and its length.
export const spanLabel = (from: unknown, to: unknown): string => {
  const [a, b] = timeCategoryLabels([from, to])
  const start = stateTime(from)
  const end = stateTime(to)
  if (start === null || end === null) return `${a} → ${b}`
  const duration =
    end >= start ? stateDuration(end - start) : `-${stateDuration(start - end)}`
  return `${a} → ${b} · ${duration}`
}

/** Whether a heatmap item draws its cell: a missing reading leaves a gap. */
const drawsHeatmapCell = (item: unknown): boolean =>
  Number.isFinite((item as { value?: unknown[] } | null)?.value?.[2])

// Adjacent time slots meet along the row. Leave a fifth of each row
// empty so the eye can follow one strip across the chart.
const renderHeatmapStrip: CustomSeriesRenderItem = (_params, api) => {
  if (!Number.isFinite(api.value(2))) return null
  const [x, y] = api.coord([api.value(0), api.value(1)])
  const [width, height] = api.size!([1, 1]) as number[]
  const stripHeight = height * 0.8
  return {
    type: "rect",
    shape: {
      x: x - width / 2 - 0.5,
      y: y - stripHeight / 2,
      width: width + 1,
      height: stripHeight,
    },
    style: { fill: api.visual("color") as string },
  }
}

// Cells of x × y coloured by a value: latency by hour and bucket, volume by
// time and price. Both axes are categories: numbers and times in order, text
// in the result's order.
const buildHeatmapOption = (
  q: ResolvedQuery,
  { chartText, axisLabel, axisName, context }: StandaloneContext,
): EChartsOption => {
  const idx = columnIndexesOf(q.columns)
  const xIdx = q.xColumn != null ? idx.get(q.xColumn) : undefined
  const roles = roleIndexes(q, ["y", "value"])
  if (xIdx === undefined || !roles) return { tooltip: { textStyle: chartText } }
  const [yIdx, valueIdx] = roles
  const x = heatmapAxis(q, xIdx, context.notebook)
  const y = heatmapAxis(q, yIdx, context.notebook)
  const cells = new Map<string, ReturnType<typeof rowItem>>()
  q.dataset.forEach((row, i) => {
    const xPosition = x.positions.get(categoryKey(row[xIdx]))
    const yPosition = y.positions.get(categoryKey(row[yIdx]))
    const value = [xPosition, yPosition, toNumberOrNull(row[valueIdx])]
    cells.set(`${xPosition},${yPosition}`, {
      ...rowItem(q, context, i, xIdx, value, toCategoryLabel(row[xIdx])),
      ...(context.notebook &&
        value[2] !== null && {
          ...markReadings(
            exactReading(row[valueIdx], q.columns[valueIdx]?.type),
          ),
        }),
    })
  })
  const data = Array.from(cells.values())
  const values = data
    .map((d) => d.value[2])
    .filter((v): v is number => typeof v === "number")
  const extent =
    context.notebook && hasExactReadings(q.columns[valueIdx]?.type)
      ? readingExtent(data, (d) =>
          displayReading(d, d.value[2] as number | null),
        )
      : undefined
  const format = formatterOf(context, q.roles?.value)
  const colors = context.colors
  return {
    useUTC: true,
    tooltip: {
      trigger: "item",
      textStyle: chartText,
      formatter: (p: unknown) => {
        const { value: v, data } = p as {
          value: [number, number, number | null]
          data?: unknown
        }
        return `${escapeHtml(`${x.labels[v[0]] ?? ""} · ${y.labels[v[1]] ?? ""}`)}<br/><b>${escapeHtml(format(displayReading(data, v[2])))}</b>`
      },
    },
    grid: { ...STANDALONE_GRID, top: 36 },
    xAxis: withCategoryNames(
      {
        type: "category",
        data: x.data,
        name: q.xColumn ?? "",
        nameLocation: "middle",
        nameGap: X_AXIS_NAME_GAP,
        axisLabel: { ...axisLabel, formatter: x.tick },
        nameTextStyle: axisName,
        splitArea: { show: false },
      },
      x.legacyLabels,
      context.notebook ? x.keys : undefined,
    ),
    yAxis: withCategoryNames(
      {
        type: "category",
        data: y.data,
        name: q.roles?.y ?? "",
        axisLabel: { ...axisLabel, formatter: y.tick },
        nameTextStyle: axisName,
        splitArea: { show: false },
      },
      y.legacyLabels,
      context.notebook ? y.keys : undefined,
    ),
    visualMap: {
      type: "continuous",
      seriesIndex: 0,
      dimension: 2,
      min: values.length ? minOf(values) : 0,
      max: values.length ? maxOf(values) : 1,
      calculable: false,
      orient: "horizontal",
      left: "center",
      bottom: LEGEND_BOTTOM,
      textGap: 8,
      padding: 5,
      itemWidth: 10,
      itemHeight: 140,
      textStyle: chartText,
      formatter: (v: unknown) => format(v),
      // A slider without handles shows no numbers, so label its ends.
      text: values.length
        ? formatReadingExtent(
            extent ?? [minOf(values), maxOf(values)],
            q.roles?.value ? context.formats?.[q.roles.value] : undefined,
          )
        : undefined,
      ...(colors
        ? { inRange: { color: colorRamp("heatmap", colors, q.colorScale) } }
        : {}),
    },
    series: [
      {
        name: q.roles?.value,
        type: "custom",
        renderItem: renderHeatmapStrip,
        clip: true,
        encode: { x: 0, y: 1, tooltip: 2 },
        data,
        emphasis: { itemStyle: { borderWidth: 1 } },
      },
    ] as EChartsOption["series"],
  }
}

// A box and whiskers per x from quartiles the query computes.
const buildBoxplotOption = (
  q: ResolvedQuery,
  { chartText, axisLabel, axisName, context, legend }: StandaloneContext,
): EChartsOption => {
  const idx = columnIndexesOf(q.columns)
  const xIdx = q.xColumn != null ? idx.get(q.xColumn) : undefined
  const roles = ["min", "q1", "median", "q3", "max"]
  const boxes = roleIndexes(q, roles)
  if (xIdx === undefined || !boxes) return { tooltip: { textStyle: chartText } }
  const formatAxis = formatterOf(context, q.roles?.median)
  const categoryKeys = context.notebook
    ? q.dataset.map((row) => categoryKey(row[xIdx]))
    : undefined
  const categorical = categoryKeys && !isTimeColumn(q, q.xColumn)
  const tooltipRows = roles
    .map((role, index) => ({
      role,
      // ECharts puts the category index first.
      valueIndex: index + 1,
      format: formatterOf(context, q.roles?.[role]),
    }))
    .reverse()
  const colors = context.colors
  const hue =
    colors &&
    seriesHue(
      colors,
      context.notebook ? q.roleColors?.box : undefined,
      paletteColor(colors, "blue"),
    )
  return {
    useUTC: true,
    ...(q.name && { legend: { ...legend, data: [q.name] } }),
    tooltip: {
      trigger: "item",
      textStyle: chartText,
      formatter: (p: unknown) => {
        const { name, value, data } = p as {
          name: string
          value: unknown[]
          data?: unknown
        }
        const lines = tooltipRows.map(
          ({ role, valueIndex, format }) =>
            `${role} ${escapeHtml(format(displayReading(data, value[valueIndex], valueIndex - 1)))}`,
        )
        const label = categorical ? categoryLabelOfKey(name) : name
        const heading = q.name ? `${q.name} · ${label}` : label
        return `<b>${escapeHtml(heading)}</b><br/>${lines.join("<br/>")}`
      },
    },
    grid: STANDALONE_GRID,
    xAxis: withCategoryNames(
      {
        type: "category",
        data: categorical ? categoryKeys : categoryLabelsOf(q, xIdx),
        name: q.xColumn ?? "",
        nameLocation: "middle",
        nameGap: X_AXIS_NAME_GAP,
        axisLabel,
        ...(categorical && categoryAxisLabels(categoryKeys, axisLabel)),
        nameTextStyle: axisName,
      },
      q.dataset.map((row) => toCategoryLabel(row[xIdx])),
      categoryKeys,
    ),
    yAxis: {
      type: "value",
      scale: true,
      axisLabel: { ...axisLabel, formatter: (v: number) => formatAxis(v) },
      nameTextStyle: axisName,
    },
    series: [
      {
        name: q.name ?? q.roles?.median,
        ...(context.notebook && {
          id: notebookSeriesId(q.index, { role: "box" }),
        }),
        type: "boxplot",
        // Wide enough to read, never a wall of colour with few categories.
        boxWidth: [8, 56],
        ...(hue
          ? {
              itemStyle: {
                color: withAlpha(hue, 0.18),
                borderColor: hue,
                borderWidth: 1.5,
              },
            }
          : {}),
        // A box is drawn from its row's x, not its (maybe shortened) label.
        data: q.dataset.map((row, r) => ({
          ...rowItem(
            q,
            context,
            r,
            xIdx,
            boxes.map((i) => toNumberOrNull(row[i])),
          ),
          ...(context.notebook && {
            ...markReadings(
              boxes.map((i) => exactReading(row[i], q.columns[i]?.type)),
            ),
          }),
        })),
      },
    ] as EChartsOption["series"],
  }
}

// One lane per x value with a bar from start to end along a time axis: jobs,
// maintenance windows, shifts.
const buildGanttOption = (
  q: ResolvedQuery,
  { chartText, axisLabel, axisName, legend, context }: StandaloneContext,
): EChartsOption => {
  const idx = columnIndexesOf(q.columns)
  const xIdx = q.xColumn != null ? idx.get(q.xColumn) : undefined
  const ends = roleIndexes(q, ["start", "end"])
  if (xIdx === undefined || !ends) return { tooltip: { textStyle: chartText } }
  const lanes = [
    ...new Set(q.dataset.map((row) => plotCategory(row[xIdx], context))),
  ]
  const colors = context.colors
  const hue =
    colors &&
    seriesHue(
      colors,
      context.notebook ? q.roleColors?.range : undefined,
      paletteColor(colors, "blue"),
    )
  return {
    useUTC: true,
    ...(q.name && { legend: { ...legend, data: [q.name] } }),
    tooltip: {
      trigger: "item",
      textStyle: chartText,
      formatter: (p: unknown) => {
        const { value, componentType } = p as {
          value: [string, unknown, unknown]
          componentType?: string
        }
        if (componentType !== "series") return ""
        const lane = context.notebook ? categoryLabelOfKey(value[0]) : value[0]
        const heading = q.name ? `${q.name} · ${lane}` : lane
        return `<b>${escapeHtml(heading)}</b><br/>${escapeHtml(spanLabel(value[1], value[2]))}`
      },
    },
    grid: STANDALONE_GRID,
    xAxis: {
      type: "time",
      axisLabel,
      nameTextStyle: axisName,
      // A line under the pointer, which linked charts follow.
      axisPointer: {
        show: true,
        type: "line",
        label: { show: false },
        // The bars' own tooltip shows; the line only marks the time.
        triggerTooltip: false,
      },
    },
    // Wheel to zoom, and linked charts zoom it; bars partly in view stay.
    dataZoom: [{ type: "inside", xAxisIndex: 0, filterMode: "weakFilter" }],
    yAxis: withCategoryNames(
      {
        type: "category",
        data: lanes,
        inverse: true,
        axisLabel,
        ...(context.notebook && categoryAxisLabels(lanes, axisLabel)),
        axisTick: { show: false },
        nameTextStyle: axisName,
      },
      context.notebook ? lanes.map(legacyCategoryOfKey) : lanes,
      context.notebook ? lanes : undefined,
    ),
    series: [
      {
        name: q.name ?? q.xColumn ?? "",
        ...(context.notebook && {
          id: notebookSeriesId(q.index, { role: "range" }),
        }),
        type: "custom",
        renderItem: "barRange",
        // Bars partly outside a zoomed window are cut at the plot's edge.
        clip: true,
        // A bar is drawn from its row's lane.
        data: q.dataset.map((row, i) =>
          rowItem(q, context, i, xIdx, [
            plotCategory(row[xIdx], context),
            row[ends[0]],
            row[ends[1]],
          ]),
        ),
        encode: { y: 0, x: [1, 2] },
        itemPayload: { barWidth: "56%", borderRadius: 3 },
        ...(hue ? { itemStyle: { color: hue } } : {}),
      },
    ] as EChartsOption["series"],
  }
}

// The columns a query draws on its y-axis.
type DrawnQuery = Pick<
  ResolvedQuery,
  "type" | "yColumns" | "roles" | "columns" | "axis" | "percentStack" | "ohlc"
>

const drawnColumns = (q: DrawnQuery): string[] => {
  if (drawsAlone(q)) return []
  const roles = q.roles ?? {}
  if (q.type === "band")
    return [...q.yColumns, roles.lower, roles.upper].filter(
      (c): c is string => c !== undefined,
    )
  if (q.type === "rangeBar")
    return [roles.start, roles.end].filter((c): c is string => c !== undefined)
  return q.yColumns
}

export const hasValueSeries = (
  q: DrawnQuery & Pick<ResolvedQuery, "xColumn">,
): boolean => {
  if (q.type === "events" || drawsAlone(q)) return false
  const hasColumn = (name: string | null | undefined) =>
    q.columns.some((column) => column.name === name)
  if (!hasColumn(q.xColumn)) return false
  if (q.type === "candlestick")
    return q.ohlc !== undefined && Object.values(q.ohlc).every(hasColumn)
  if (q.type === "band")
    return hasColumn(q.roles?.lower) && hasColumn(q.roles?.upper)
  if (q.type === "rangeBar")
    return hasColumn(q.roles?.start) && hasColumn(q.roles?.end)
  return Array.isArray(q.yColumns) && q.yColumns.some(hasColumn)
}

const valueFormatterFor =
  (format: ColumnFormat | undefined) =>
  (value: unknown): string =>
    Array.isArray(value)
      ? value.map((v) => formatValue(v, format)).join(" ")
      : formatValue(value, format)

// Reserve theme positions by the original palette names before replacing
// any color or separating repeated labels for ECharts' legend.
const notebookPalette = (colors: ColorShape) => {
  const palette = chartSeriesPalette(colors)
  const used = new Map<string, string>()
  const owners = new Map<unknown, number | undefined>()
  let next = 0
  // Over a numeric x, statements that select the same column (bids.size,
  // asks.size) draw different series: only the first to use a name takes its
  // color. Elsewhere a repeated name keeps one color.
  return (name: unknown, statement?: number) => {
    if (!owners.has(name)) owners.set(name, statement)
    const key = JSON.stringify(
      owners.get(name) === statement ? [name] : [name, statement],
    )
    const color = used.get(key) ?? palette[next++ % palette.length]
    // ECharts doesn't memoize empty names.
    if (name) used.set(key, color)
    return color
  }
}

export const pieColorPreviews = (q: ResolvedQuery, colors: ColorShape) => {
  const at = q.columns.findIndex(({ name }) => name === q.xColumn)
  const previews = new Map<string, PaletteHue>()
  if (at < 0) return previews
  const defaultColor = notebookPalette(colors)
  q.dataset.forEach((row) => {
    const key = categoryKey(row[at])
    const name = legacyCategoryOfKey(key)
    const hue = paletteHueForColor(colors, defaultColor(key))
    if (hue && !previews.has(name)) previews.set(name, hue)
  })
  return previews
}

const applyNotebookSeriesColors = (
  series: Series[],
  q: ResolvedQuery,
  defaultColor: ReturnType<typeof notebookPalette>,
  colors: ColorShape,
  xMode: XMode,
) => {
  const hues = new Map(
    q.seriesColors?.map(({ column, color }) => [column, color]),
  )
  const partitioned = q.columns.some(({ name }) => name === q.partitionByColumn)
  const categoryHues = new Map(
    q.categoryColors?.flatMap(({ column, metric, value, color }) =>
      column === q.partitionByColumn && metric !== undefined
        ? [[queryCategoryKey(value, metric), color] as const]
        : [],
    ),
  )
  const scaled =
    q.type === "scatter" &&
    q.columns.some(({ name }) => name === q.scatter?.color)
  for (const s of series) {
    // The theme assigns Candlesticks explicit side colors outside the palette.
    if (s.type === "candlestick") continue
    const hue =
      s.renderItem === "areaRange"
        ? q.roleColors?.band
        : s.renderItem === "barRange"
          ? q.roleColors?.range
          : scaled
            ? undefined
            : !partitioned
              ? hues.get(s[Y_COLUMN] as string)
              : PARTITION_TYPES.includes(q.type)
                ? categoryHues.get(
                    queryCategoryKey(
                      s[PARTITION_VALUE] as string,
                      s[Y_COLUMN] as string,
                    ),
                  )
                : undefined
    s.itemStyle = {
      ...(s.itemStyle as object),
      color: seriesHue(
        colors,
        hue,
        defaultColor(s.name, xMode === "value" ? q.index : undefined),
      ),
    }
  }
}

const separateLegendLabels = (series: Series[], slots: number[]) => {
  const counts = new Map<unknown, number>()
  for (const { name } of series) counts.set(name, (counts.get(name) ?? 0) + 1)
  const used = new Set(counts.keys())
  series.forEach((s, i) => {
    if (counts.get(s.name) === 1) return
    const label = typeof s.name === "string" && s.name ? s.name : "(blank)"
    const query = `Query ${slots[i] + 1}`
    let name = `${label} (${query})`
    let suffix = 2
    while (used.has(name)) name = `${label} (${query}, ${suffix++})`
    used.add(name)
    s.name = name
  })
}

const buildPresetOption = (
  chart: ChartGlobals,
  queries: ResolvedQuery[],
  { anchor, standalone, contributors }: PresetDrawing,
  context: ChartContext,
  recordMarks?: RecordMarks,
): EChartsOption => {
  const chartText = { fontSize: CHART_FONT_SIZE }
  const axisLabel = { fontSize: CHART_FONT_SIZE, hideOverlap: true }
  const axisName = { fontSize: CHART_FONT_SIZE }
  const baseLegend = {
    type: "scroll" as const,
    bottom: LEGEND_BOTTOM,
    textStyle: chartText,
  }

  if (!anchor) return { tooltip: { textStyle: chartText } }

  const single = queries.length === 1
  const anchorCol = anchor.columns.find((c) => c.name === anchor.xColumn)
  const anchorRole = anchorCol ? chartAxisRole(anchorCol) : "other"

  const standaloneOption = (option: EChartsOption) => {
    const plotted = Array.isArray(option.series)
      ? option.series
      : [option.series]
    if (standalone) recordMarks?.(plotted, standalone)
    return option
  }
  if (standalone?.type === "pie")
    return standaloneOption(
      buildPieChartOption(standalone, chartText, baseLegend, context),
    )
  const standaloneContext: StandaloneContext = {
    chartText,
    axisLabel,
    axisName,
    legend: baseLegend,
    context,
  }
  // These draw on axes of their own, so they show alone.
  if (standalone?.type === "heatmap")
    return standaloneOption(buildHeatmapOption(standalone, standaloneContext))
  if (standalone?.type === "boxplot")
    return standaloneOption(buildBoxplotOption(standalone, standaloneContext))
  if (standalone?.type === "rangeBar")
    return standaloneOption(buildGanttOption(standalone, standaloneContext))

  const xMode: XMode =
    anchorRole === "temporal"
      ? "time"
      : anchorRole === "numeric"
        ? "value"
        : "category"

  // A single, non-partitioned query renders positionally: one axis slot and one
  // value per row, so duplicate categorical x values are preserved. The deduped
  // category union + per-label alignment is only needed to overlay several
  // series (multiple queries, or a partition pivot) onto one shared axis — there
  // the Map keying necessarily picks one row per label.
  const positionalCategory =
    xMode === "category" && single && anchor.partitionByColumn == null

  let categoryUnion: string[] | null = null
  let categoryAxisData: string[] = []
  if (positionalCategory) {
    const xIdx = anchor.columns.findIndex((c) => c.name === anchor.xColumn)
    categoryAxisData =
      xIdx < 0
        ? []
        : anchor.dataset.map((row) => plotCategory(row[xIdx], context))
  } else if (xMode === "category") {
    const seen = new Set<string>()
    const union: string[] = []
    for (const q of queries) {
      const xIdx = q.columns.findIndex((c) => c.name === q.xColumn)
      if (xIdx < 0) continue
      for (const v of extractColumnValues(q.dataset, xIdx)) {
        const lbl = plotCategory(v, context)
        if (seen.has(lbl)) continue
        seen.add(lbl)
        union.push(lbl)
      }
    }
    categoryUnion = union
    categoryAxisData = union
  }

  const ctx: SeriesContext = {
    xMode,
    single: contributors.filter(hasValueSeries).length === 1,
    categoryUnion,
    clickEnabled: context.clickEnabled,
    notebook: context.notebook,
  }
  const hasCandle = queries.some((q) => q.type === "candlestick")
  const hasBar = queries.some(
    (q) => q.type === "bar" || q.type === "stackedBar" || q.type === "rangeBar",
  )

  const colors = context.notebook ? context.colors : undefined
  const defaultColor = colors && notebookPalette(colors)
  const plots = contributors.flatMap((q) => {
    const drawn =
      q.type === "candlestick"
        ? buildCandlestickSeries(q, ctx)
        : q.type === "band"
          ? buildBandSeries(q, ctx)
          : q.type === "rangeBar"
            ? buildRangeSeries(q, ctx)
            : buildCartesianSeries(q, ctx)
    if (!drawn.length) return []
    if (defaultColor && colors)
      applyNotebookSeriesColors(drawn, q, defaultColor, colors, xMode)
    const volumes =
      q.type === "candlestick" && !volumeAxisProblem(anchorRole)
        ? volumesOf(q)
        : []
    return [{ query: q, drawn, volumes }]
  })
  const plottedQueries = plots.map(({ query }) => query)
  const volumeBounds = volumeAxisBounds(plots.flatMap(({ volumes }) => volumes))
  const volumeAxisIndex = plottedQueries.some((q) => q.axis === "right") ? 2 : 1
  const series: Series[] = []
  const seriesQueries: ResolvedQuery[] = []
  const volumeSeries: { query: ResolvedQuery; drawn: Series }[] = []
  // Bars share one scale across queries. Once it is known, account for both
  // panes together so each plotted statement contributes to freshness once.
  for (const { query, drawn, volumes } of plots) {
    series.push(...drawn)
    for (const _series of drawn) seriesQueries.push(query)
    const volume = volumes.length
      ? pairVolumeSeries(
          query,
          context,
          drawn[0],
          volumeAxisIndex,
          volumeBounds?.min ?? 0,
        )
      : null
    if (volume) volumeSeries.push({ query, drawn: volume })
    recordMarks?.(volume ? [...drawn, volume] : drawn, query, xMode)
  }
  const paned = volumeSeries.length > 0
  const allSeries = [...series, ...volumeSeries.map(({ drawn }) => drawn)]
  if (context.notebook)
    separateLegendLabels(allSeries, [
      ...seriesQueries.map((query) => query.index),
      ...volumeSeries.map(({ query }) => query.index),
    ])

  const overlaidByBars =
    series.some((s) => s.type === "bar") && series.some((s) => s.type !== "bar")
  if (overlaidByBars) {
    for (const s of series) {
      if (s.type === "bar") {
        s.itemStyle = {
          ...(s.itemStyle as object),
          opacity: BAR_OVERLAY_OPACITY,
        }
      } else {
        // Default series z is 2; bump non-bar series above the bars.
        s.z = 3
      }
    }
  }

  const hasLeft = plottedQueries.some((q) => q.axis !== "right")
  const rightQueries = plottedQueries.filter((q) => q.axis === "right")
  const hasRight = rightQueries.length > 0
  const rightTitle =
    chart.rightAxis?.name ??
    (rightQueries.length === 1
      ? (rightQueries[0].name ?? drawnColumns(rightQueries[0])[0] ?? "")
      : "")

  const rightPadding = 46

  const colorScales = colorScalesOf(series, chart.scatterColorScales, context)
  const plotTop = PLOT_TOP + Math.max(0, colorScales.length - 1) * 24
  // Zoom controls are added by withZoomDensity, which lifts the panes when
  // the slider shows.
  const grid: EChartsOption["grid"] = paned
    ? volumePaneGrids(plotTop, GRID_BOTTOM_NO_ZOOM)
    : {
        left: 24,
        right: rightPadding,
        top: plotTop,
        bottom: GRID_BOTTOM_NO_ZOOM,
        containLabel: true,
      }

  // Bars measure from zero, so an axis of bars alone starts there; anything
  // else fits the axis to its values.
  const barsOnly = (side: SeriesAxis) => {
    const onSide = plottedQueries.filter((q) => (q.axis ?? "left") === side)
    return (
      onSide.length > 0 &&
      onSide.every((q) => q.type === "bar" || q.type === "stackedBar")
    )
  }
  const leftAxis = {
    type: "value" as const,
    show: hasLeft,
    scale: !barsOnly("left"),
    axisLabel,
    // Centred on the axis line, a long name runs off the panel: anchor it to
    // the axis and let it grow over the plot.
    nameTextStyle: { ...axisName, align: "left" as const },
    ...(hasLeft &&
      chart.leftAxis && {
        name: chart.leftAxis.name,
        min: chart.leftAxis.min,
        max: chart.leftAxis.max,
      }),
  }
  const yAxis: EChartsOption["yAxis"] = hasRight
    ? [
        leftAxis,
        {
          type: "value",
          scale: !barsOnly("right"),
          position: "right",
          name: rightTitle,
          // The name ends at the axis line and grows to the left. Centred,
          // it ran past the chart's right edge and under the cell's Close
          // results button, which floats over the top-right corner.
          nameTextStyle: { ...axisName, align: "right" },
          axisLabel,
          splitLine: { show: !hasLeft },
          ...(chart.rightAxis?.min !== undefined
            ? { min: chart.rightAxis.min }
            : {}),
          ...(chart.rightAxis?.max !== undefined
            ? { max: chart.rightAxis.max }
            : {}),
        },
      ]
    : leftAxis

  const formats = context.formats ?? {}
  const formatOf = (name: unknown): ColumnFormat | undefined =>
    typeof name === "string" ? formats[name] : undefined
  const xFormat =
    context.notebook && xMode === "value" ? formatOf(anchor.xColumn) : undefined
  const xAxisName = {
    name: chart.xColumn ?? "",
    nameLocation: "middle" as const,
    nameGap: X_AXIS_NAME_GAP,
    axisLabel,
    nameTextStyle: axisName,
  }
  // Item tooltips do not activate a time-axis pointer automatically.
  const onlyPoints =
    series.length > 0 && series.every((s) => s.type === "scatter")
  const fitsX = xMode === "value" && fitsValueAxisToData(plottedQueries)
  const xAxis: EChartsOption["xAxis"] =
    xMode === "time"
      ? {
          type: "time",
          ...xAxisName,
          ...(onlyPoints
            ? {
                axisPointer: {
                  show: context.sharedTimePointer === true,
                  snap: false,
                },
              }
            : context.preciseTimePointer
              ? { axisPointer: { snap: false } }
              : {}),
          // Extend the time axis 5% on each side so range bars sit inside the
          // plot. Candles and bars need no room: ECharts 6.1 keeps their
          // shapes inside the axis (containShape).
          ...(queries.some((q) => q.type === "rangeBar")
            ? {
                min: (v: { min: number; max: number }) =>
                  v.min - (v.max - v.min) * 0.05,
                max: (v: { min: number; max: number }) =>
                  v.max + (v.max - v.min) * 0.05,
              }
            : {}),
        }
      : xMode === "value"
        ? {
            type: "value",
            scale: true,
            ...xAxisName,
            ...(chart.fitXAxisToData && anchor.type === "stepArea"
              ? { min: "dataMin", max: "dataMax" }
              : {}),
            ...(fitsX ? { min: "dataMin", max: "dataMax" } : {}),
            axisLabel: {
              ...axisLabel,
              // The data's own ends are not round numbers.
              ...(fitsX ? { showMinLabel: false, showMaxLabel: false } : {}),
              ...(xFormat ? { formatter: axisTickFormatter(xFormat) } : {}),
            },
          }
        : withCategoryNames(
            {
              type: "category" as const,
              data: categoryAxisData,
              ...xAxisName,
              ...(context.notebook &&
                categoryAxisLabels(categoryAxisData, axisLabel)),
              boundaryGap: hasBar || hasCandle,
            },
            context.notebook
              ? categoryAxisData.map(legacyCategoryOfKey)
              : categoryAxisData,
            context.notebook ? categoryAxisData : undefined,
          )

  // Points are read one at a time; everything else across x.
  const tooltip: EChartsOption["tooltip"] = {
    trigger: onlyPoints ? "item" : "axis",
    textStyle: chartText,
    ...(hasCandle ? { axisPointer: { type: "cross" } } : {}),
  }

  const axisReadings: ((datum: AxisTooltipDatum) => string)[] = []
  let exactAxisTooltip = false
  let hasHeldPoints = false
  // Series named after a column take that column's format in the tooltip;
  // an axis whose series all share one format labels with it.
  const axisFormats: (ColumnFormat | undefined)[][] = [[], []]
  for (const q of plottedQueries) {
    const target = axisFormats[q.axis === "right" ? 1 : 0]
    for (const y of drawnColumns(q))
      target.push(isPercentStack(q) ? PERCENT_FORMAT : formatOf(y))
  }
  for (const s of series) {
    const sourceFormat = formatOf(s[Y_COLUMN])
    const percent = s[PERCENT]
    const format = percent ? PERCENT_FORMAT : sourceFormat
    const points = s[POINT_COLUMNS] as PointColumns | undefined
    const roles = s[READING_COLUMNS] as (string | undefined)[] | undefined
    const data = s.data as unknown[]
    delete s[Y_COLUMN]
    delete s[PARTITION_VALUE]
    delete s[PERCENT]
    delete s[POINT_COLUMNS]
    delete s[READING_COLUMNS]
    if (points) s.tooltip = { formatter: pointTooltip(points, formats) }
    else if (Array.isArray(percent)) {
      s.tooltip = {
        valueFormatter: (value: unknown, index: number) => {
          const share = valueFormatterFor(PERCENT_FORMAT)(value)
          const signed: unknown = percent[index]
          return signed == null
            ? share
            : `${share} (net ${formatValue(signed, sourceFormat)})`
        },
      }
    } else {
      if (
        context.notebook &&
        data.some(
          (item) =>
            readingOf(item) !== undefined || readingOf(item, "x") !== undefined,
        )
      )
        s.tooltip = {
          valueFormatter: (value: unknown, index: number) => {
            const reading =
              Array.isArray(value) && value.length === 2
                ? [
                    displayReading(data[index], (value as unknown[])[0], "x"),
                    displayReading(data[index], (value as unknown[])[1]),
                  ]
                : displayReading(data[index], value)
            return valueFormatterFor(format ?? { kind: "number" })(reading)
          },
        }
      else if (format) s.tooltip = { valueFormatter: valueFormatterFor(format) }
    }
    if (tooltip.trigger === "axis") {
      hasHeldPoints ||= data.some(isHeldPoint)
      exactAxisTooltip ||=
        context.notebook === true &&
        data.some(
          (item) =>
            (roles && roles.some((_, i) => readingOf(item, i) !== undefined)) ||
            readingOf(item, "x") !== undefined,
        )
      const valueFormatter = (
        s.tooltip as
          | { valueFormatter?: (v: unknown, i: number) => string }
          | undefined
      )?.valueFormatter
      axisReadings.push((datum) => {
        if (points) return pointTooltip(points, formats)(datum)
        const label = `${datum.marker ?? ""}${escapeHtml(datum.seriesName)}`
        const { value } = datum
        if (roles && Array.isArray(value)) {
          const lines = roles.flatMap((name, i) =>
            name === undefined
              ? []
              : [
                  `${escapeHtml(name)} <b>${escapeHtml(formatReading(datum.data, value[i], formatOf(name), i))}</b>`,
                ],
          )
          return `${label}<br/>${lines.join("<br/>")}`
        }
        const v: unknown = Array.isArray(value) ? value[1] : value
        return `${label} <b>${escapeHtml(valueFormatter?.(v, datum.dataIndex) ?? plainReading(v))}</b>`
      })
    }
  }
  // Each pane keeps one slot per statement row, including nulls. ECharts'
  // dataIndex is that original slot, even after a zoom has filtered the series.
  const volumeOf = new Map(
    volumeSeries.map(({ query }, i) => [
      series.length + i,
      {
        candle: seriesQueries.indexOf(query),
        reading: (datum: AxisTooltipDatum) =>
          `${escapeHtml(query.volume ?? "")} <b>${escapeHtml(
            formatReading(
              datum.data,
              Array.isArray(datum.value) ? datum.value[VOLUME_SLOT] : undefined,
              formatOf(query.volume),
              VOLUME_SLOT,
            ),
          )}</b>`,
      },
    ]),
  )
  const paneTooltip = (entries: AxisTooltipDatum[]) => {
    type Row = { mark?: AxisTooltipDatum; volume?: string; marker?: string }
    const rows = new Map<string, Row>()
    for (const entry of entries) {
      const volume = volumeOf.get(entry.seriesIndex)
      const key = `${volume?.candle ?? entry.seriesIndex}:${entry.dataIndex}`
      const row = rows.get(key) ?? {}
      if (volume) {
        row.volume = volume.reading(entry)
        row.marker = entry.marker
      } else row.mark = entry
      rows.set(key, row)
    }
    return Array.from(rows.values(), ({ mark, volume, marker }) => {
      if (!mark) return `${marker ?? ""}${volume}`
      const titled =
        volume && mark.seriesName === DEFAULT_CANDLESTICK_SERIES_NAME
          ? { ...mark, seriesName: `${mark.seriesName}V` }
          : mark
      const reading = axisReadings[mark.seriesIndex]?.(titled) ?? ""
      return volume ? `${reading}<br/>${volume}` : reading
    })
  }
  // Linked axes snap independently, and different source values can share a
  // plotted coordinate. Only readings at the same exact X share a heading. The
  // text of an instant has more or fewer digits, by the type of its column.
  if (exactAxisTooltip || paned || hasHeldPoints)
    tooltip.formatter = (params: unknown) => {
      const entries = (
        Array.isArray(params) ? params : [params]
      ) as AxisTooltipDatum[]
      const samples = new Map<string, AxisTooltipDatum[]>()
      for (const entry of entries) {
        if (isHeldPoint(entry.data)) continue
        const x = sampleX(entry, xMode)
        const key = (xMode === "time" && canonicalInstant(x)) || x
        const sample = samples.get(key) ?? []
        sample.push(entry)
        samples.set(key, sample)
      }
      return [...samples.values()]
        .flatMap((sample) => {
          const first = sample[0]
          const heading =
            samples.size > 1
              ? sampleX(first, xMode)
              : displayReading(first.data, first.axisValueLabel ?? "", "x")
          return [escapeHtml(heading), ...paneTooltip(sample).filter(Boolean)]
        })
        .join("<br/>")
    }
  const sharedFormat = (list: (ColumnFormat | undefined)[]) =>
    list.length > 0 &&
    list.every(
      (f) => f !== undefined && JSON.stringify(f) === JSON.stringify(list[0]),
    )
      ? list[0] === PERCENT_FORMAT || list.every((f) => f !== PERCENT_FORMAT)
        ? list[0]
        : undefined
      : undefined
  const withAxisFormat = (
    axis: Record<string, unknown>,
    list: (ColumnFormat | undefined)[],
  ) => {
    const format = sharedFormat(list)
    const { min, max } = axis
    // One explicit bound can fall beyond the whole data extent. Leave the
    // other end automatic while it fits, and avoid reversing the scale when
    // the chart would otherwise compute the opposite ordering.
    const span = (bound: number) => Math.max(1, Math.abs(bound) * 0.05)
    const bounded =
      typeof min === "number" && max === undefined
        ? {
            ...axis,
            max: (data: { max: number }) =>
              data.max > min ? undefined : min + span(min),
          }
        : typeof max === "number" && min === undefined
          ? {
              ...axis,
              min: (data: { min: number }) =>
                data.min < max ? undefined : max - span(max),
            }
          : axis
    // Shares of 100 run from 0 to 100 and read as percentages.
    if (format === PERCENT_FORMAT)
      return {
        ...bounded,
        ...(axis.min === undefined ? { dataMin: 0 } : {}),
        ...(axis.max === undefined ? { dataMax: 100 } : {}),
        axisLabel: {
          ...(axis.axisLabel as object),
          formatter: (v: number) => `${v}%`,
        },
      }
    return format
      ? {
          ...bounded,
          axisLabel: {
            ...(axis.axisLabel as object),
            formatter: axisTickFormatter(format),
          },
        }
      : bounded
  }
  const formattedYAxis = Array.isArray(yAxis)
    ? yAxis.map((a, i) =>
        withAxisFormat(a as Record<string, unknown>, axisFormats[i] ?? []),
      )
    : withAxisFormat(yAxis as Record<string, unknown>, axisFormats[0])

  // For two value axes ECharts always uses x as the bar's base axis:
  // swapping the dimensions would swap the data but not rotate the bars.
  const horizontal =
    chart.horizontal === true &&
    xMode !== "value" &&
    series.length > 0 &&
    queries.every((q) => HORIZONTAL_TYPES.has(q.type))

  const volumeAxis = paned && volumeAxisOf(volumeBounds, axisLabel)
  const volumeColors =
    paned && context.colors
      ? [
          volumeColorMap(
            volumeSeries.map((_, i) => series.length + i),
            context.colors,
          ),
        ]
      : []

  const option: EChartsOption = {
    // The server sends UTC and every result grid prints it verbatim, so the
    // axis and tooltip must not re-render those instants in the browser's zone.
    useUTC: true,
    tooltip,
    legend: baseLegend,
    grid,
    xAxis: paned ? volumePaneXAxes(xAxis) : xAxis,
    yAxis: (volumeAxis
      ? [formattedYAxis, volumeAxis].flat()
      : formattedYAxis) as EChartsOption["yAxis"],
    ...(paned && { axisPointer: { link: [{ xAxisIndex: "all" as const }] } }),
    visualMap:
      colorScales.length === 1 && volumeColors.length === 0
        ? colorScales[0]
        : [...colorScales, ...volumeColors],
    series: allSeries as EChartsOption["series"],
  }
  return horizontal ? layDown(option) : option
}

// The palette needs partition values, not every point. Keep only the first
// row from each group that can appear in the chart.
const rowsForPalette = (q: ResolvedQuery): Dataset => {
  const at = q.columns.findIndex(({ name }) => name === q.partitionByColumn)
  if (at < 0) return []
  const groups = new Map<string, Dataset[number]>()
  for (const row of q.dataset) {
    const key = categoryKey(row[at])
    if (!groups.has(key)) groups.set(key, row)
  }
  return [...groups.keys()]
    .sort(compareCategoryKeys)
    .slice(0, MAX_PARTITION_SERIES)
    .map((key) => groups.get(key)!)
}

export const seriesColorPreviews = (
  chart: ChartGlobals,
  queries: ResolvedQuery[],
  colors: ColorShape,
) => {
  if (sharesProblem(queries)) return new Map<string, PaletteHue>()
  const samples = queries.map((q) => ({
    ...q,
    seriesColors: undefined,
    categoryColors: undefined,
    roleColors: undefined,
    dataset: rowsForPalette(q),
  }))
  const option = buildPresetOption(chart, samples, presetDrawing(samples), {
    notebook: true,
    colors,
  })
  const previews = new Map<string, PaletteHue>()
  for (const series of Array.isArray(option.series) ? option.series : []) {
    const style = "itemStyle" in series ? series.itemStyle : undefined
    const color =
      series.type === "boxplot" ? series.itemStyle?.borderColor : style?.color
    const hue =
      typeof color === "string" ? paletteHueForColor(colors, color) : undefined
    if (typeof series.id === "string" && hue) previews.set(series.id, hue)
  }
  // The existing blank color control also represents NULL when there is no
  // empty-text series to preview. There is still only one saved color pin.
  for (const q of samples) {
    if (!q.partitionByColumn) continue
    for (const column of q.yColumns) {
      const binding = { column, partition: q.partitionByColumn }
      const blank = notebookSeriesId(q.index, { ...binding, group: "" })
      const missing = notebookSeriesId(q.index, { ...binding, group: null })
      const hue = previews.get(missing)
      if (hue && !previews.has(blank)) previews.set(blank, hue)
    }
  }
  return previews
}

const HORIZONTAL_TYPES = new Set<ChartType>(["bar", "stackedBar", "rangeBar"])

const PERCENT_FORMAT: ColumnFormat = { decimals: 1, suffix: "%" }

// Different colour measurements need independent scales and formatting.
const colorScalesOf = (
  series: Series[],
  overrides: ChartConfig["scatterColorScales"],
  context: ChartContext,
) => {
  const groups = new Map<
    string,
    {
      indices: number[]
      min: number
      max: number
      readings?: [number | string, number | string]
    }
  >()
  series.forEach((item, index) => {
    const scale = item[COLOR_SCALE] as
      | {
          extent: [number, number]
          column: string
          readings?: [number | string, number | string]
        }
      | undefined
    delete item[COLOR_SCALE]
    if (!scale) return
    const {
      extent: [min, max],
      column,
      readings,
    } = scale
    const group = groups.get(column)
    if (group) {
      group.indices.push(index)
      if (readings || group.readings)
        group.readings = readingExtent(
          [
            ...(group.readings ?? [group.min, group.max]),
            ...(readings ?? [min, max]),
          ],
          (value) => value,
        )
      group.min = Math.min(group.min, min)
      group.max = Math.max(group.max, max)
    } else groups.set(column, { indices: [index], min, max, readings })
  })
  const colors = context.colors
  const hues = new Map(overrides?.map(({ column, color }) => [column, color]))
  return [...groups].map(([column, { indices, min, max, readings }], index) => {
    const format = context.formats?.[column]
    const [high, low] = formatReadingExtent(
      readings ?? [min, max],
      format,
      "short",
    )
    return {
      type: "continuous" as const,
      seriesIndex: indices,
      dimension: 3,
      min,
      max,
      calculable: false,
      orient: "horizontal" as const,
      right: 8,
      top: 24 * index,
      itemWidth: 10,
      itemHeight: 100,
      textStyle: { fontSize: CHART_FONT_SIZE },
      text: [high, `${column}  ${low}`],
      ...(colors
        ? { inRange: { color: colorRamp("scatter", colors, hues.get(column)) } }
        : {}),
    }
  })
}

export const rotatedGuideAxes = (chart: ChartGlobals, option: EChartsOption) =>
  chart.horizontal === true &&
  (Array.isArray(option.xAxis) ? option.xAxis[0] : option.xAxis)?.type ===
    "value" &&
  (Array.isArray(option.yAxis) ? option.yAxis[0] : option.yAxis)?.type !==
    "value"

export const buildEchartsOption = (
  chart: ChartGlobals,
  queries: ResolvedQuery[],
  context: ChartContext = {},
): EChartsOption => buildPresetChart(chart, queries, context).option

/** Build the option and the result facts the notebook pane needs. */
export const buildPresetChart = (
  chart: ChartGlobals,
  queries: ResolvedQuery[],
  context: ChartContext = {},
) => {
  const drawing = presetDrawing(queries)
  const refusal = contributorSharesProblem(
    drawing.contributors,
    context.notebook === true,
  )
  // A series can appear in the legend even when its fetched prefix has no
  // marks. Include it in result warnings, but not in the chart's clock.
  const included: ResolvedQuery[] = []
  const plotted: number[] = []
  const marks: PresetMarks = { series: 0, points: 0, hasSeries: false }
  const recordMarks: RecordMarks = (series, query, mode) => {
    if (!series.some(Boolean)) return
    included.push(query)
    marks.hasSeries = true
    let points = 0
    for (const item of series) {
      if (!Array.isArray(item?.data)) continue
      let count = 0
      for (const value of item.data) {
        if (drawsPresetMark(value, item.type, query.type, mode)) count++
      }
      if (count > 0) {
        marks.series++
        points += count
      }
    }
    marks.points += points
    if (points > 0) {
      plotted.push(query.index)
      context.onPlottedQuery?.(query.index)
    }
  }
  const option = refusal
    ? { tooltip: { textStyle: { fontSize: CHART_FONT_SIZE } } }
    : buildPresetOption(chart, queries, drawing, context, recordMarks)
  const guided = withPresetGuides(chart, option, context)
  return {
    option: hasVolumePane(guided)
      ? withLinkedPanes(guided, (guided.yAxis as unknown[]).length - 1)
      : guided,
    refusal,
    marks,
    included,
    plotted,
  }
}

const withPresetGuides = (
  chart: ChartGlobals,
  option: EChartsOption,
  context: ChartContext,
): EChartsOption => {
  if (!chart.references?.length && !chart.events?.length) return option
  // Previously saved event series are time guides with a single theme colour.
  const sources = [...(chart.guideSources ?? [])]
  const references = [...(chart.references ?? [])]
  for (const event of chart.events ?? []) {
    sources[event.index] = {
      columns: event.columns,
      rows: event.dataset,
      partial: event.partial,
    }
    const { time, end, label } = event.columnsRole
    references.push({
      axis: "x",
      kind: "time",
      source: event.index,
      labelColumn: label,
      ...(end
        ? { type: "band", from: time, to: end }
        : { type: "line", value: time }),
    })
  }
  return applyChartGuides(
    option,
    references,
    sources,
    context.colors,
    rotatedGuideAxes(chart, option),
    context.onGuideProblem,
  )
}

// Swaps the axes of a bar chart: categories down the side, values across.
const layDown = (option: EChartsOption): EChartsOption => {
  const values = (
    Array.isArray(option.yAxis) ? option.yAxis : [option.yAxis]
  ) as Record<string, unknown>[]
  const across = values.map((a, i) => (i === 1 ? { ...a, position: "top" } : a))
  const side = option.xAxis as Record<string, unknown>
  const down = copyCategoryNames(side, {
    ...side,
    // The axis labels name the rows; a title beside them only crowds them.
    name: "",
    // Rows read top to bottom in the result's order.
    ...(side.type === "category" ? { inverse: true } : {}),
  })
  const series = (option.series as Series[]).map((s) => {
    const { yAxisIndex, ...rest } = s as Series & { yAxisIndex?: number }
    const next: Series = { ...rest, xAxisIndex: yAxisIndex ?? 0 }
    if (s.type === "custom") next.encode = { y: 0, x: [1, 2], tooltip: [1, 2] }
    else if (
      (s.data as unknown[] | undefined)?.some((point) =>
        Array.isArray(pointValue(point)),
      )
    )
      next.encode = { x: 1, y: 0 }
    return next
  })
  return {
    ...option,
    xAxis: (across.length === 1 ? across[0] : across) as EChartsOption["xAxis"],
    yAxis: down as EChartsOption["yAxis"],
    series: series as EChartsOption["series"],
  }
}

// The legend shows the series the user left shown or hidden.
export const withLegendSelection = (
  option: EChartsOption,
  selected: Record<string, boolean> | undefined,
): EChartsOption =>
  selected && option.legend && !Array.isArray(option.legend)
    ? { ...option, legend: { ...option.legend, selected } }
    : option

// Every cartesian chart embeds both zoom components, and density only toggles
// their visibility — never the option's structure, which would remount the
// chart through its structural key. In-plot zoom arms while marks are merely
// tight (it costs no plot space); the slider costs plot height, so it waits
// until marks fall under the readable floor. The renderer measures the density
// from its own width.
//
// When enabled, Ctrl + wheel zooms and a plain wheel scrolls the page.
// Drag selection uses the hidden toolbox, while horizontal bars pan their rows.
export const withZoomDensity = (
  option: EChartsOption,
  density: ChartZoomDensity,
  zoomGestures = false,
): EChartsOption => {
  if (option.xAxis == null) return option
  const wheelGestures = zoomGestures
    ? {
        zoomOnMouseWheel: "ctrl" as const,
        moveOnMouseWheel: false,
      }
    : {}
  const typeOf = (axis: unknown) =>
    (Array.isArray(axis) ? axis[0] : axis) as
      | { type?: string; axisLabel?: { formatter?: unknown } }
      | undefined
  // Bars lying down zoom and pan along their rows.
  if (
    typeOf(option.xAxis)?.type === "value" &&
    typeOf(option.yAxis)?.type !== "value"
  )
    return {
      ...option,
      dataZoom: [
        {
          type: "inside",
          yAxisIndex: 0,
          disabled: !density.wheel,
          ...wheelGestures,
        },
        { type: "slider", yAxisIndex: 0, show: false },
      ],
    }
  // A chart that brings its own inside zoom (the timeline) keeps its settings.
  const own = (Array.isArray(option.dataZoom) ? option.dataZoom : []).find(
    (z) => (z as { type?: string }).type === "inside",
  )
  // A notebook category axis shows decoded keys; so does its slider.
  const x = typeOf(option.xAxis)
  const decodesX =
    x?.type === "category" && x.axisLabel?.formatter === categoryLabelOfKey
  // Linked panes (candles over volume) zoom together.
  const panes = Array.isArray(option.xAxis)
    ? { xAxisIndex: option.xAxis.map((_, index) => index) }
    : {}
  return {
    ...option,
    grid: hasVolumePane(option)
      ? liftPanes(
          option.grid,
          density.slider ? GRID_BOTTOM_WITH_ZOOM - GRID_BOTTOM_NO_ZOOM : 0,
        )
      : {
          ...(option.grid as object),
          bottom: density.slider ? GRID_BOTTOM_WITH_ZOOM : GRID_BOTTOM_NO_ZOOM,
        },
    toolbox: {
      show: true,
      itemSize: 0,
      showTitle: false,
      feature: { dataZoom: { yAxisIndex: "none" } },
    },
    dataZoom: [
      {
        ...wheelGestures,
        ...(zoomGestures && { moveOnMouseMove: false }),
        ...panes,
        ...(own as object | undefined),
        type: "inside",
        disabled: !density.wheel,
      },
      {
        type: "slider",
        ...panes,
        show: density.slider,
        height: SLIDER_HEIGHT,
        bottom: SLIDER_BOTTOM,
        textStyle: { fontSize: CHART_FONT_SIZE },
        // Without a window value, ECharts passes an empty label.
        ...(decodesX && {
          labelFormatter: (_: number, key: string) =>
            key === "" ? "" : categoryLabelOfKey(key),
        }),
      },
    ],
  }
}
