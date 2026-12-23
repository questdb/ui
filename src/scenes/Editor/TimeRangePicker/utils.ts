import { format, formatISO } from "date-fns"
import { TZDate } from "@date-fns/tz"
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

const ISO_WITHOUT_ZONE_RE =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?$/

// Wherever it stands in the text. A signed number is an offset after a time
// only: "09-17-2026" ends in a year.
const NAMES_ZONE_RE =
  /\d\s*Z$|\b(?:GMT|UTC?|[ECMP][SD]T)\b|:\d{2}(?:\.\d+)?\s*(?:[AP]M\s*)?[+-]\d{1,2}(?::?\d{2})?(?!\d)/i

const utcInstant = (value: string): Date => {
  // A copied Date ends in the zone's name, in parentheses.
  const text = value.trim().replace(/\s*\([^)]*\)$/, "")
  const iso = ISO_WITHOUT_ZONE_RE.exec(text)
  if (iso) return new Date(`${iso[1]}T${iso[2] ?? "00:00"}Z`)
  return new Date(NAMES_ZONE_RE.test(text) ? text : `${text} UTC`)
}

/** The instant of a date someone wrote. One without a zone is in `zone`. */
export const absoluteInstant = (value: string, zone: RangeZone): Date =>
  zone === "utc" ? utcInstant(value) : new Date(value)

export const durationTokenToDate = (
  token: string,
  edge: RangeEdge,
  zone: RangeZone = "browser",
): string => {
  const relative = parseRelativeToken(token)
  if (!relative) {
    if (zone === "browser") return isValidDate(token) ? token : "Invalid date"
    const instant = absoluteInstant(token, zone)
    return isNaN(instant.getTime()) ? "Invalid date" : instant.toISOString()
  }
  const shifted = shiftUtc(new Date(), -relative.amount, relative.unit)
  const resolved = relative.align
    ? alignInZone(
        shifted,
        relative.align,
        edge,
        zone === "utc" ? "UTC" : browserTimeZone(),
      )
    : shifted
  return formatISO(resolved)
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
    const instant = absoluteInstant(bound, zone)
    return format(
      zone === "utc" ? new TZDate(instant.getTime(), "UTC") : instant,
      DATETIME_FORMAT,
    )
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
