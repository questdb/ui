import {
  asDecimal,
  comparableText,
  compareValues,
  quotientToFixed,
  sumOf,
  toDecimal,
  type Decimal,
} from "../../../../components/ResultGrid/highlight/comparable"
import { categoryLabelOfKey } from "./categories"
import {
  formatValue,
  type ColumnFormat,
  type ReadingPrecision,
} from "../../../../utils/formats/columnFormat"
import { isRecord } from "../../../../utils/values"

export const hasExactReadings = (type: string | undefined): boolean =>
  /^(?:LONG|DECIMAL(?:\(.*\))?)$/i.test(type ?? "")

/** Exact-text metadata travels with the plotted mark through alignment and zoom. */
export const exactReading = (
  raw: unknown,
  type: string | undefined,
): string | undefined =>
  typeof raw === "string" && hasExactReadings(type) ? raw : undefined

type ReadingSlot = "value" | "x" | number
export type MarkReadings = {
  readings?: Partial<Record<ReadingSlot, string>>
}

// Keep authored values on the mark, separate from the tuple used by ECharts.
export const markReadings = (
  value?: string | readonly (string | undefined)[],
  x?: string,
): MarkReadings => {
  if (
    x === undefined &&
    typeof value !== "string" &&
    !value?.some((v) => v !== undefined)
  )
    return {}
  return {
    readings: {
      ...(typeof value === "string" ? { value } : { ...value }),
      ...(x !== undefined && { x }),
    },
  }
}

export const readingOf = (
  mark: unknown,
  slot: ReadingSlot = "value",
): string | undefined => {
  const reading =
    isRecord(mark) && isRecord(mark.readings) ? mark.readings[slot] : undefined
  return typeof reading === "string" ? reading : undefined
}

export const displayReading = <T>(
  mark: unknown,
  plotted: T,
  slot?: ReadingSlot,
): T | string => readingOf(mark, slot) ?? plotted

export const formatReading = (
  mark: unknown,
  plotted: unknown,
  format: ColumnFormat | undefined,
  slot?: ReadingSlot,
  precision?: ReadingPrecision,
): string => formatValue(displayReading(mark, plotted, slot), format, precision)

export const trimReadingFraction = (value: string): string =>
  value.includes(".") ? value.replace(/0+$/, "").replace(/\.$/, "") : value

/** Fixed precision for labels that show a scaled reading (for example K lots). */
export const scaledReading = (
  plotted: number,
  raw: string | undefined,
  divisor: number,
  decimals: number,
): string => {
  const reading = raw === undefined ? null : asDecimal(raw)
  return (
    (reading && quotientToFixed(reading, toDecimal(divisor), decimals)) ??
    (plotted / divisor).toFixed(decimals)
  )
}

/** Add a reading from a fixed-point column, retaining its scale. */
export const addReading = (
  sum: Decimal | undefined,
  raw: unknown,
): Decimal | undefined => {
  const next =
    typeof raw === "string" ||
    typeof raw === "number" ||
    typeof raw === "bigint"
      ? asDecimal(raw)
      : null
  return next === null ? sum : sum === undefined ? next : sumOf([sum, next])
}

export const exactText = (value: Decimal | undefined): string | undefined =>
  value === undefined ? undefined : comparableText(value)

/** Endpoints for the legend text, ordered by the reading even when plotted values tie. */
export const readingExtent = <T>(
  rows: T[],
  reading: (row: T) => number | string | null,
): [number | string, number | string] | undefined => {
  let low: { raw: number | string; number: Decimal } | undefined
  let high = low
  for (const row of rows) {
    const raw = reading(row)
    if (raw === null) continue
    const number = asDecimal(raw)
    if (number === null) continue
    if (!low || compareValues(number, low.number) < 0) low = { raw, number }
    if (!high || compareValues(number, high.number) > 0) high = { raw, number }
  }
  return low && high ? [low.raw, high.raw] : undefined
}

export const formatReadingExtent = (
  [min, max]: [number | string, number | string],
  format: ColumnFormat | undefined,
  precision?: ReadingPrecision,
): [string, string] => [
  formatValue(max, format, precision),
  formatValue(min, format, precision),
]

/** Allocate hundredths of a percent, largest remainders first as in Pie. */
export const percentSeats = (values: Decimal[]): number[] => {
  const total = sumOf(values)
  if (total.unscaled === BigInt(0)) return values.map(() => 0)
  const seats = values.map(({ unscaled, scale }, index) => {
    const quota = unscaled * BigInt(`1${"0".repeat(total.scale - scale + 4)}`)
    return {
      index,
      whole: Number(quota / total.unscaled),
      remainder: quota % total.unscaled,
    }
  })
  const result = seats.map(({ whole }) => whole)
  const left = 10_000 - result.reduce((sum, value) => sum + value, 0)
  seats.sort((a, b) =>
    a.remainder === b.remainder
      ? a.index - b.index
      : a.remainder > b.remainder
        ? -1
        : 1,
  )
  for (const { index } of seats.slice(0, left)) result[index] += 1
  return result.map((v) => v / 100)
}

export const piePercentByMark = new WeakMap<object, number>()

export const precisePieLabel = (params: unknown): string => {
  const { name, data, percent } = params as {
    name: string
    data: object
    percent?: number
  }
  return `${categoryLabelOfKey(name)}: ${piePercentByMark.get(data) ?? percent ?? 0}%`
}
