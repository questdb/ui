import type { DeclareEntry, TimeRange } from "../../../../store/notebook"
import { timeRangeSchema } from "../../TimeRangePicker/rangeSchema"
import {
  durationTokenToDate,
  exceedsMicrosecondPrecision,
  parseRelativeToken,
  utcTimestamp,
  type RangeEdge,
  type TimeUnit,
} from "../../TimeRangePicker/utils"

const isBound = (value: unknown): value is string =>
  typeof value === "string" &&
  durationTokenToDate(value, "from", "utc") !== "Invalid date"

/** Reads a saved range: one whose bounds can be declared, in any order. */
export const isValidTimeRange = (raw: unknown): raw is TimeRange => {
  if (typeof raw !== "object" || raw === null) return false
  const { from, to } = raw as { from?: unknown; to?: unknown }
  return isBound(from) && isBound(to)
}

const newRangeSchema = timeRangeSchema({ zone: "utc" })

/** Checks a range before it is saved, by the rules of the time range forms. */
export const isValidNewTimeRange = (raw: unknown): raw is TimeRange => {
  if (typeof raw !== "object" || raw === null) return false
  const { from, to } = raw as { from?: unknown; to?: unknown }
  return (
    typeof from === "string" &&
    typeof to === "string" &&
    !newRangeSchema.validate({ dateFrom: from, dateTo: to }).error
  )
}

/**
 * Whether a tool takes the range: one that can be set now, or the saved one sent
 * back as it was read, even when that could not be set any more.
 */
export const acceptsTimeRange = (
  range: { from?: unknown; to?: unknown } | null | undefined,
  saved: TimeRange | undefined,
): range is TimeRange | null | undefined =>
  range == null ||
  isValidNewTimeRange(range) ||
  (saved !== undefined && range.from === saved.from && range.to === saved.to)

export const NEW_TIME_RANGE_ERROR =
  'must be null, or {from, to} as ISO timestamps or relative tokens, with from before to in UTC and no timestamp in the future, for example {from: "now-15m", to: "now"}.'

export const hasExcessTimePrecision = (raw: unknown): boolean => {
  if (typeof raw !== "object" || raw === null) return false
  const { from, to } = raw as { from?: unknown; to?: unknown }
  return [from, to].some(
    (value) => typeof value === "string" && exceedsMicrosecondPrecision(value),
  )
}

export const TIME_VARIABLE_NAMES = ["timeFrom", "timeTo", "timeFilter"] as const

export const TIME_RANGE_REQUIRED = "Set a time range first."

export const sameTimeRange = (
  a: TimeRange | undefined,
  b: TimeRange | undefined,
): boolean => a?.from === b?.from && a?.to === b?.to

export const isTimeVariableName = (name: string): boolean =>
  TIME_VARIABLE_NAMES.some((n) => n.toLowerCase() === name.toLowerCase())

export type TimeShiftUnit = "s" | "m" | "h" | "d" | "w" | "M" | "y"

export type TimeShift = {
  amount: number
  unit: TimeShiftUnit
}

// Typed, because a bare literal is text to SQL that calculates with a bound.
const utcLiteral = (bound: string): string =>
  `'${utcTimestamp(bound).toISOString()}'::timestamp`

const shifted = (expression: string, shift: TimeShift | undefined): string =>
  shift
    ? `dateadd('${shift.unit}', ${shift.amount}, ${expression})`
    : expression

const TRUNC_UNIT: Record<TimeUnit, string> = {
  s: "second",
  m: "minute",
  h: "hour",
  d: "day",
  w: "week",
  M: "month",
  y: "year",
}

const UNIT_ORDER: readonly TimeUnit[] = ["s", "m", "h", "d", "w", "M", "y"]

const isFiner = (unit: TimeUnit, than: TimeUnit): boolean =>
  UNIT_ORDER.indexOf(unit) < UNIT_ORDER.indexOf(than)

const aligned = (
  expression: string,
  unit: TimeUnit,
  edge: RangeEdge,
  shift?: TimeShift,
) => {
  const start = `date_trunc('${TRUNC_UNIT[unit]}', ${expression})`
  return edge === "from"
    ? shifted(start, shift)
    : `dateadd('u', -1, ${shifted(`dateadd('${unit}', 1, ${start})`, shift)})`
}

const relativeExpression = (
  { amount, unit }: { amount: number; unit: TimeUnit },
  base: string,
): string => (amount === 0 ? base : `dateadd('${unit}', -${amount}, ${base})`)

const boundExpression = (
  bound: string,
  base: string,
  shift: TimeShift | undefined,
  edge: RangeEdge,
): string => {
  const relative = parseRelativeToken(bound)
  if (!relative) return shifted(utcLiteral(bound), shift)
  if (!relative.align) return relativeExpression(relative, base)
  // Truncating to a day would drop a shift by six hours, or turn it into a
  // whole day, so a finer shift moves the bound instead.
  return shift && isFiner(shift.unit, relative.align)
    ? aligned(
        relativeExpression(relative, "now()"),
        relative.align,
        edge,
        shift,
      )
    : aligned(relativeExpression(relative, base), relative.align, edge)
}

export const timeRangeToDeclareEntries = (
  range: TimeRange,
  shift?: TimeShift,
): DeclareEntry[] => {
  const nowBase = shifted("now()", shift)
  const fromBase = range.to === "now" ? "@timeTo" : nowBase
  return [
    { name: "timeTo", value: boundExpression(range.to, nowBase, shift, "to") },
    {
      name: "timeFrom",
      value: boundExpression(range.from, fromBase, shift, "from"),
    },
    { name: "timeFilter", value: "interval(@timeFrom, @timeTo)" },
  ]
}
