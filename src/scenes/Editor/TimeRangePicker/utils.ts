import { format, formatISO, isValid } from "date-fns"
import { isValidDate } from "../../../utils"
import {
  alignInZone,
  browserTimeZone,
  shiftUtc,
  type RangeEdge,
  type TimeUnit,
} from "../../../utils/timeZone"

export type DateRange = {
  dateFrom: string
  dateTo: string
}

export type DurationPreset = DateRange & {
  label: string
}

export const DATETIME_FORMAT = "yyyy-MM-dd HH:mm:ss"

const TOKEN_RE = /^now(?:-(\d+)([smhdwMy]))?(?:\/([smhdwMy]))?$/

export type { RangeEdge, TimeUnit } from "../../../utils/timeZone"

// The clock a range is written and shown in. Notebooks use UTC, as their
// charts and result grids do; the metrics charts use the browser's.
export type RangeZone = "browser" | "utc"

export type RelativeToken = {
  amount: number
  unit: TimeUnit
  align?: TimeUnit
}

export const isDateToken = (token: string): boolean => TOKEN_RE.test(token)

export const parseRelativeToken = (token: string): RelativeToken | null => {
  const match = TOKEN_RE.exec(token)
  if (!match) return null
  const [, amount, unit, align] = match
  const offset: RelativeToken = amount
    ? { amount: Number(amount), unit: unit as TimeUnit }
    : { amount: 0, unit: "s" }
  return align ? { ...offset, align: align as TimeUnit } : offset
}

const ISO_DATE_RE =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(?:\s*(Z|[+-]\d{2}(?::?\d{2})?))?)?$/i

// Date resolves the offset, but only the first three fractional digits fit.
// Keep the rest as digits, including leading and trailing zeroes.
const subMillisecondDigits = (value: string): string => {
  const digits = /:\d{1,2}\.\d{3}(\d+)/.exec(value)?.[1]
  if (!digits) return ""
  // A nanosecond timestamp ending in 000 is still an exact microsecond.
  return /[1-9]/.test(digits.slice(3))
    ? digits
    : digits.slice(0, 3).padEnd(3, "0")
}

export const exceedsMicrosecondPrecision = (value: string): boolean =>
  subMillisecondDigits(value).length > 3

// Wherever it stands in the text. A signed number is an offset after a time
// only: "09-17-2026" ends in a year.
const NAMES_ZONE_RE =
  /\d\s*Z$|\b(?:GMT|UTC?|[ECMP][SD]T)\b|:\d{2}(?:\.\d+)?\s*(?:[AP]M\s*)?[+-]\d{1,2}(?::?\d{2})?(?!\d)/i

const readInUtc = (text: string): Date => {
  const iso = ISO_DATE_RE.exec(text)
  if (iso) {
    const offset = iso[3] ?? "Z"
    const zone = offset.length === 3 ? `${offset}:00` : offset
    return new Date(`${iso[1]}T${iso[2] ?? "00:00"}${zone}`)
  }
  return new Date(NAMES_ZONE_RE.test(text) ? text : `${text} UTC`)
}

const TIME_AND_ZONE_RE =
  /T?\d{1,2}:[\d:.,]+\s*(?:[AP]M)?\s*(?:Z|GMT|UTC?|[ECMP][SD]T)?\s*(?:[+-]\d{1,2}(?::?\d{2})?\b)?/i

// Date adds a year to a text without one, and rolls excess days into the next
// month: "Sep 7" is in 2001, "Feb 30" in March. So the text must have the year
// that Date reads, and each of its numbers must be part of the day that Date
// reads. The time is left out, because its zone can move the day.
const isReadAsWritten = (text: string): boolean => {
  const day = text.replace(TIME_AND_ZONE_RE, " ").trim()
  const date = readInUtc(day)
  const year = String(date.getUTCFullYear()).padStart(4, "0")
  const read = [Number(year), date.getUTCMonth() + 1, date.getUTCDate()]
  const written: string[] = day.match(/\d+/g) ?? []
  return written.includes(year) && written.every((n) => read.includes(+n))
}

const utcInstant = (value: string): Date => {
  // A copied Date ends in the zone's name, in parentheses.
  const text = value.trim().replace(/\s*\([^)]*\)$/, "")
  // What starts with "now" is relative, also when its unit is missing.
  const isAbsolute = !/^now/i.test(text) && isReadAsWritten(text)
  return isAbsolute ? readInUtc(text) : new Date(NaN)
}

/** Millisecond projection for Date consumers. Use utcTimestamp for notebook bounds. */
export const absoluteInstant = (value: string, zone: RangeZone): Date =>
  zone === "utc" ? utcInstant(value) : new Date(value)

const epochMicros = (date: Date, remainder = ""): bigint | null =>
  isNaN(date.getTime()) || remainder.length > 3
    ? null
    : BigInt(date.getTime()) * BigInt(1000) + BigInt(remainder)

export const utcTimestamp = (value: string) => {
  const remainder = subMillisecondDigits(value)
  const date = absoluteInstant(value, "utc")
  return {
    micros: epochMicros(date, remainder),
    toISOString: () => date.toISOString().replace(/Z$/, `${remainder}Z`),
  }
}

const relativeDate = (
  relative: RelativeToken,
  edge: RangeEdge,
  zone: RangeZone,
  now: Date,
): Date => {
  const { amount, unit, align } = relative
  const shifted = shiftUtc(now, -amount, unit)
  // Neither the text nor the wall clock of a date before the year 1 can be
  // read back, and aligning goes back by up to a year. NaN: no date holds it.
  if (!(shifted.getUTCFullYear() > 1)) return new Date(NaN)
  return align
    ? alignInZone(
        now,
        align,
        edge,
        zone === "utc" ? "UTC" : browserTimeZone(),
        {
          amount: -amount,
          unit,
        },
      )
    : shifted
}

export const durationTokenToDate = (
  token: string,
  edge: RangeEdge,
  zone: RangeZone = "browser",
): string => {
  const relative = parseRelativeToken(token)
  if (!relative) {
    if (zone === "browser") return isValidDate(token) ? token : "Invalid date"
    const instant = utcTimestamp(token)
    return instant.micros === null ? "Invalid date" : instant.toISOString()
  }
  const date = relativeDate(relative, edge, zone, new Date())
  return isValid(date) ? formatISO(date) : "Invalid date"
}

export const boundMicros = (
  value: string,
  edge: RangeEdge,
  zone: RangeZone,
  now: Date,
): bigint | null => {
  if (zone === "browser") {
    return epochMicros(new Date(durationTokenToDate(value, edge, zone)))
  }
  const relative = parseRelativeToken(value)
  if (!relative) return utcTimestamp(value).micros
  // alignInZone returns the last millisecond; interval() includes its last tick.
  return epochMicros(
    relativeDate(relative, edge, zone, now),
    relative.align && edge === "to" ? "999" : "",
  )
}

// Whether the bound is another instant in another zone.
const dependsOnZone = (bound: string): boolean => {
  const relative = parseRelativeToken(bound)
  return relative === null || relative.align !== undefined
}

export const durationToHumanReadable = (
  from: string,
  to: string,
  presets: DurationPreset[],
  zone: RangeZone = "browser",
): string => {
  const preset = presets.find((d) => d.dateFrom === from && d.dateTo === to)
  const render = (bound: string) => {
    if (bound.startsWith("now")) return bound
    if (zone === "utc") {
      return utcTimestamp(bound)
        .toISOString()
        .replace("T", " ")
        .replace(/(?:\.0+)?Z$/, "")
    }
    return format(absoluteInstant(bound, zone), DATETIME_FORMAT)
  }
  const label = preset?.label ?? `${render(from)} - ${render(to)}`
  return zone === "utc" && (dependsOnZone(from) || dependsOnZone(to))
    ? `${label} (UTC)`
    : label
}

const seconds = [1, 2, 3, 4, 5, 10, 15, 20, 25, 30, 45, 75, 90]

const minutes = [1, 2, 3, 4, 5, 10, 15, 20, 25, 30, 45, 75, 90]

const hours = [1, 2, 3, 4, 6, 8, 12, 18, 24]

export const getSamplingRateForPeriod = (
  from: string,
  to: string,
  pointsToPlot = 600,
) => {
  const durationInSeconds =
    (new Date(to).getTime() - new Date(from).getTime()) / 1000
  const all = [
    ...seconds,
    ...minutes.map((m) => m * 60),
    ...hours.map((h) => h * 3600),
  ]
  return all
    .sort((a, b) => Math.abs(a) - Math.abs(b))
    .find((s) => s > durationInSeconds / pointsToPlot) as number
}
