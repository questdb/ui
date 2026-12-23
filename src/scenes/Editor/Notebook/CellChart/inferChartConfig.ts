import { parseToAst } from "@questdb/sql-parser"
import {
  columnKindOf,
  type ColumnKind,
} from "../../../../components/ResultGrid/highlight/columnKind"
import { maskParserBlockComments } from "../../../../utils/parserSql"
import { toFiniteNumber } from "../../../../utils/values"
import type { ColumnDefinition } from "../../../../utils/questdb/types"
import type {
  BandColumns,
  BoxColumns,
  ChartType,
  ColumnRole,
  HeatmapColumns,
  QueryChart,
  RangeColumns,
  RoleChartType,
} from "./chartTypes"

export type InferredChart = { xColumn: string | null; chart: QueryChart }

// Charts read column types the way result highlighting does, so both agree
// on which server types (DECIMAL(p,s) included) are numbers.
const ROLE_OF_KIND: Record<ColumnKind, ColumnRole> = {
  numeric: "numeric",
  temporal: "temporal",
  text: "categorical",
  boolean: "categorical",
  other: "other",
}

export const MAX_DEFAULT_SERIES = 10
const PIE_THRESHOLD = 12
export const MAX_AUTO_PARTITION_CARDINALITY = 20
export const MAX_PARTITION_SERIES = 30

export const isBooleanColumn = (column: ColumnDefinition): boolean =>
  column.type?.toUpperCase() === "BOOLEAN"

export const classifyColumn = (col: ColumnDefinition): ColumnRole =>
  ROLE_OF_KIND[columnKindOf(col)]

export type ColumnGroups = {
  temporal: ColumnDefinition[]
  numeric: ColumnDefinition[]
  categorical: ColumnDefinition[]
  other: ColumnDefinition[]
}

export const groupColumns = (columns: ColumnDefinition[]): ColumnGroups => {
  const groups: ColumnGroups = {
    temporal: [],
    numeric: [],
    categorical: [],
    other: [],
  }
  for (const col of columns) {
    groups[classifyColumn(col)].push(col)
  }
  return groups
}

export const findOhlc = (
  numeric: ColumnDefinition[],
): QueryChart["ohlc"] | undefined => {
  const byName = new Map<string, string>()
  for (const c of numeric) byName.set(c.name.toLowerCase(), c.name)
  const open = byName.get("open")
  const high = byName.get("high")
  const low = byName.get("low")
  const close = byName.get("close")
  if (open && high && low && close) return { open, high, low, close }
  return undefined
}

const VOLUME_COLUMN_NAMES = [
  "volume",
  "vol",
  "total_volume",
  "size",
  "qty",
  "quantity",
  "amount",
]

export const findVolume = (
  numeric: ColumnDefinition[],
  ohlc: NonNullable<QueryChart["ohlc"]>,
): string | undefined => {
  const taken = new Set(Object.values(ohlc))
  const byName = new Map<string, string>()
  for (const c of numeric) {
    if (!taken.has(c.name)) byName.set(c.name.toLowerCase(), c.name)
  }
  for (const name of VOLUME_COLUMN_NAMES) {
    const match = byName.get(name)
    if (match) return match
  }
  return undefined
}

type QueryHints = {
  hasSampleBy?: boolean
  hasLatest?: boolean
}

// AST-based so SAMPLE BY / LATEST ON in literals/comments/subqueries
// don't false-positive. `LATEST BY <col>` (legacy) also maps to latestOn.
const parseQueryHints = (query: string): QueryHints => {
  try {
    const { ast } = parseToAst(maskParserBlockComments(query))
    const topSelect = ast.find((s) => s?.type === "select")
    if (topSelect?.type !== "select") return {}
    return {
      hasSampleBy: !!topSelect.sampleBy,
      hasLatest: !!topSelect.latestOn,
    }
  } catch {
    return {}
  }
}

const distinctCount = (
  dataset: (boolean | string | number | null)[][],
  colIndex: number,
  cap = PIE_THRESHOLD,
): number => {
  const seen = new Set<unknown>()
  for (const row of dataset) {
    seen.add(row[colIndex])
    if (seen.size > cap) return seen.size
  }
  return seen.size
}

// Identifier columns are labels on an axis, never measurements. Other
// non-scalar results (arrays, binary, etc.) stay out of automatic axes.
const isIdentifierAxis = ({ type }: ColumnDefinition): boolean =>
  /^(UUID|IPV4|LONG128|LONG256|GEOHASH(?:\(.*\))?)$/i.test(type)

export const chartAxisRole = (column: ColumnDefinition): ColumnRole =>
  isIdentifierAxis(column) ? "categorical" : classifyColumn(column)

const hasPieValues = (
  rows: (boolean | string | number | null)[][],
  column: number,
): boolean => {
  let positive = false
  for (const row of rows) {
    const value = toFiniteNumber(row[column])
    if (value === null) continue
    if (value < 0) return false
    if (value > 0) positive = true
  }
  return positive
}

const hasNumericText = (
  rows: (boolean | string | number | null)[][],
  column: number,
): boolean => {
  let hasReading = false
  for (const row of rows) {
    const value = row[column]
    if (value == null) continue
    if (toFiniteNumber(value) === null) return false
    hasReading = true
  }
  return hasReading
}

const capSeries = (cols: ColumnDefinition[]): string[] =>
  cols.slice(0, MAX_DEFAULT_SERIES).map((column) => column.name)

const scatterMeasures = (numeric: ColumnDefinition[], xColumn: string) =>
  capSeries(numeric.filter((column) => column.name !== xColumn))

/** Resolve automatic series only after the chart's shared X is known. */
export const inferredChartAtX = (
  chart: QueryChart,
  columns: ColumnDefinition[],
  xColumn: string | null,
): QueryChart => {
  if (xColumn === null || !chart.yColumns.includes(xColumn)) return chart
  // Keep existing measures rather than turning a dimension (e.g. level) into
  // a series. In a two-column scatter the old dimension is the only measure.
  const measures = chart.yColumns.filter((name) => name !== xColumn)
  const yColumns =
    chart.type === "scatter" && measures.length === 0
      ? scatterMeasures(groupColumns(columns).numeric, xColumn)
      : measures
  return { ...chart, yColumns }
}

export const inferChartConfig = (
  columns: ColumnDefinition[],
  dataset: (boolean | string | number | null)[][],
  query: string,
): InferredChart => {
  const groups = groupColumns(columns)
  const hints = parseQueryHints(query)

  const axis = (candidates: ColumnDefinition[], names: string[]) =>
    uniqueColumn(candidates) ??
    uniqueColumn(
      candidates.filter((column) => names.includes(column.name.toLowerCase())),
    )
  const time =
    axis(groups.temporal, ["ts", "timestamp", "time"]) ?? groups.temporal[0]
  const category = axis(groups.categorical, [
    "x",
    "category",
    "symbol",
    "bucket",
  ])
  const numericX = axis(groups.numeric, ["x"])

  if (time && groups.numeric.length >= 4) {
    const ohlc = findOhlc(groups.numeric)
    if (ohlc) {
      const volume = findVolume(groups.numeric, ohlc)
      return {
        xColumn: time.name,
        chart: {
          type: "candlestick",
          yColumns: [ohlc.open, ohlc.high, ohlc.low, ohlc.close],
          ohlc,
          ...(volume ? { volume } : {}),
        },
      }
    }
  }

  if (time && category && groups.numeric.length > 0) {
    const catCol = category
    const catIdx = columns.findIndex((c) => c.name === catCol.name)
    if (
      catIdx >= 0 &&
      distinctCount(dataset, catIdx, MAX_AUTO_PARTITION_CARDINALITY) <=
        MAX_AUTO_PARTITION_CARDINALITY
    ) {
      return {
        xColumn: time.name,
        chart: {
          type: "line",
          yColumns: capSeries(groups.numeric),
          partitionByColumn: catCol.name,
        },
      }
    }
  }

  if (time && groups.numeric.length > 0) {
    return {
      xColumn: time.name,
      chart: { type: "line", yColumns: capSeries(groups.numeric) },
    }
  }

  if (hints.hasLatest && category && groups.numeric.length > 0) {
    return {
      xColumn: category.name,
      chart: { type: "bar", yColumns: capSeries(groups.numeric) },
    }
  }

  if (category && groups.numeric.length === 1) {
    const xIdx = columns.findIndex((c) => c.name === category.name)
    const yIdx = columns.indexOf(groups.numeric[0])
    if (
      xIdx >= 0 &&
      distinctCount(dataset, xIdx) < PIE_THRESHOLD &&
      hasPieValues(dataset, yIdx)
    ) {
      return {
        xColumn: category.name,
        chart: { type: "pie", yColumns: [groups.numeric[0].name] },
      }
    }
  }

  // When no named axis resolves, preserve the first category for bars.
  // An explicit numeric X still selects a scatter plot.
  const barCategory =
    category ??
    (groups.numeric.length === 1 || !numericX
      ? (groups.categorical[0] ?? groups.other.find(isIdentifierAxis))
      : undefined)
  if (barCategory && groups.numeric.length > 0) {
    return {
      xColumn: barCategory.name,
      chart: { type: "bar", yColumns: capSeries(groups.numeric) },
    }
  }

  if (groups.numeric.length >= 2 && groups.temporal.length === 0) {
    const x = numericX ?? groups.numeric[0]
    return {
      xColumn: x.name,
      chart: {
        type: "scatter",
        yColumns: scatterMeasures(groups.numeric, x.name),
      },
    }
  }

  const x = time ?? category ?? numericX ?? uniqueColumn(columns)
  // Keep Boolean and numeric-text series when there is no typed measure.
  // Identifiers and other non-scalar types are never fallback measures.
  const measures = x
    ? groups.categorical.filter(
        (column) =>
          column !== x &&
          (column.type.toUpperCase() === "BOOLEAN" ||
            hasNumericText(dataset, columns.indexOf(column))),
      )
    : []
  return {
    xColumn: x?.name ?? null,
    chart: { type: "bar", yColumns: capSeries(measures) },
  }
}

export const availableChartTypes = (
  groups: ColumnGroups,
  hasOhlc: boolean,
): ChartType[] => {
  const types: ChartType[] = []
  const hasNumeric = groups.numeric.length > 0
  const hasTemporal = groups.temporal.length > 0
  const hasCategorical = groups.categorical.length > 0
  if (hasNumeric && (hasTemporal || hasCategorical)) {
    types.push("line", "area", "stepLine", "stepArea", "bar", "stackedBar")
  } else if (groups.numeric.length >= 2) {
    types.push("line", "area", "stepLine", "stepArea")
  }
  if (
    hasNumeric &&
    (groups.numeric.length >= 2 || hasTemporal || hasCategorical)
  )
    types.push("scatter")
  if (hasNumeric && hasCategorical) types.push("pie")
  if (hasTemporal && (hasOhlc || groups.numeric.length >= 4))
    types.push("candlestick")
  const hasAxis = hasTemporal || hasCategorical
  const columnCount =
    groups.temporal.length +
    groups.numeric.length +
    groups.categorical.length +
    groups.other.length
  if (hasNumeric && columnCount >= 3) types.push("heatmap")
  if (groups.numeric.length >= 2 && (hasAxis || groups.numeric.length >= 3))
    types.push("band")
  if (
    (groups.numeric.length >= 2 && hasAxis) ||
    (groups.temporal.length >= 2 && hasCategorical)
  )
    types.push("rangeBar")
  if (groups.numeric.length >= 5 && hasAxis) types.push("boxplot")
  return types.length ? types : ["bar"]
}

const LOWER = /(^|_)(lo|low|lower|min|floor|bottom|p0?1|p0?5|p10)($|_)/i
const UPPER = /(^|_)(hi|high|upper|max|ceil|top|p90|p95|p99)($|_)/i
const START = /(^|_)(start(?:ed)?|begin|from|since|opened?|s)($|_)/i
const END = /(^|_)(end(?:ed)?|finish(?:ed)?|to|until|closed?|e)($|_)/i
const BOX: [keyof BoxColumns, RegExp][] = [
  ["min", /(^|_)(min|lo|low|p0)($|_)/i],
  ["q1", /(^|_)(q1|p25|lower_quartile)($|_)/i],
  ["median", /(^|_)(median|med|p50|q2)($|_)/i],
  ["q3", /(^|_)(q3|p75|upper_quartile)($|_)/i],
  ["max", /(^|_)(max|hi|high|p100)($|_)/i],
]

const uniqueColumn = (columns: ColumnDefinition[]) =>
  columns.length === 1 ? columns[0] : undefined

const named = (columns: ColumnDefinition[], pattern: RegExp) =>
  uniqueColumn(columns.filter((c) => pattern.test(c.name)))?.name

const pair = (
  columns: ColumnDefinition[],
  first: RegExp,
  second: RegExp,
): [string, string] | undefined => {
  if (columns.length < 2) return undefined
  const a = named(columns, first)
  const b = named(
    columns.filter((c) => c.name !== a),
    second,
  )
  if (a && b) return [a, b]
  // A lower percentile also identifies its matching upper bound (p05 / p95).
  if (a && /^p\d+$/i.test(a)) {
    const upper = columns.find(
      (column) => column.name.toLowerCase() === `p${100 - Number(a.slice(1))}`,
    )
    if (upper && second.test(upper.name)) return [a, upper.name]
  }
  return undefined
}

/**
 * The columns a heatmap, band, range bar or boxplot reads, guessed from names
 * (low/high, start/end, q1/median/q3) and kinds, for a query that does not
 * set them. Undefined when the result cannot draw it.
 */
export const guessRoleColumns = (
  type: RoleChartType,
  columns: ColumnDefinition[],
  xColumn: string | null,
): HeatmapColumns | BandColumns | RangeColumns | BoxColumns | undefined => {
  const rest = columns.filter((c) => c.name !== xColumn)
  const groups = groupColumns(rest)
  switch (type) {
    case "heatmap": {
      const y =
        uniqueColumn(groups.categorical) ??
        uniqueColumn(groups.temporal) ??
        uniqueColumn(groups.numeric.filter((c) => /^(y|bucket)$/.test(c.name)))
      const value = uniqueColumn(
        groups.numeric.filter((c) => c.name !== y?.name),
      )
      return y && value ? { y: y.name, value: value.name } : undefined
    }
    case "band": {
      const found = pair(groups.numeric, LOWER, UPPER)
      return found ? { lower: found[0], upper: found[1] } : undefined
    }
    case "rangeBar": {
      const found =
        pair(groups.temporal, START, END) ??
        pair(groups.numeric, START, END) ??
        pair(groups.numeric, LOWER, UPPER)
      return found ? { start: found[0], end: found[1] } : undefined
    }
    case "boxplot": {
      if (groups.numeric.length < 5) return undefined
      const byName = BOX.map(([, pattern]) => named(groups.numeric, pattern))
      if (byName.every(Boolean) && new Set(byName).size === 5) {
        const [min, q1, median, q3, max] = byName as string[]
        return { min, q1, median, q3, max }
      }
      return undefined
    }
  }
}

export const eventColumnsOf = (
  columns: ColumnDefinition[],
): NonNullable<QueryChart["events"]> => {
  const groups = groupColumns(columns)
  const time = uniqueColumn(groups.temporal)?.name
  const label = uniqueColumn([...groups.categorical, ...groups.other])?.name
  return { ...(time ? { time } : {}), ...(label ? { label } : {}) }
}
