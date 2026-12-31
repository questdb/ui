export type TimeUnit = "s" | "m" | "h" | "d" | "w" | "M" | "y"

export type RangeEdge = "from" | "to"

const UNIT_MS: Partial<Record<TimeUnit, number>> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
}

const formatters = new Map<string, Intl.DateTimeFormat>()

const formatterFor = (zone: string): Intl.DateTimeFormat => {
  let formatter = formatters.get(zone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
    formatters.set(zone, formatter)
  }
  return formatter
}

export const browserTimeZone = (): string =>
  Intl.DateTimeFormat().resolvedOptions().timeZone

export const shiftUtc = (date: Date, amount: number, unit: TimeUnit): Date => {
  const out = new Date(date.getTime())
  if (unit === "M" || unit === "y") {
    // Like dateadd: March 31 minus a month is the last day of February.
    const months = unit === "y" ? 12 * amount : amount
    out.setUTCMonth(out.getUTCMonth() + months + 1, 0)
    out.setUTCDate(Math.min(date.getUTCDate(), out.getUTCDate()))
  } else out.setTime(out.getTime() + amount * (UNIT_MS[unit] ?? 0))
  return out
}

const startOfUtcUnit = (date: Date, unit: TimeUnit): Date => {
  const out = new Date(date.getTime())
  switch (unit) {
    case "d":
      out.setUTCHours(0, 0, 0, 0)
      break
    case "w":
      out.setUTCHours(0, 0, 0, 0)
      out.setUTCDate(out.getUTCDate() - ((out.getUTCDay() + 6) % 7))
      break
    case "M":
      out.setUTCHours(0, 0, 0, 0)
      out.setUTCDate(1)
      break
    case "y":
      out.setUTCHours(0, 0, 0, 0)
      out.setUTCMonth(0, 1)
      break
  }
  return out
}

// A "wall clock" is a Date whose UTC fields hold the zone's local reading of
// an instant. Truncating and stepping happen on it with plain UTC arithmetic,
// and the two conversions below move between it and the real instant.
const toWallClock = (instant: Date, zone: string): Date => {
  const parts: Record<string, number> = {}
  for (const part of formatterFor(zone).formatToParts(instant)) {
    if (part.type !== "literal") parts[part.type] = Number(part.value)
  }
  // Not Date.UTC, which reads the years 0 to 99 as 1900 to 1999.
  const wall = new Date(instant.getTime())
  wall.setUTCFullYear(parts.year, parts.month - 1, parts.day)
  wall.setUTCHours(parts.hour, parts.minute, parts.second)
  return wall
}

const zoneOffsetMs = (instant: Date, zone: string): number =>
  toWallClock(instant, zone).getTime() - instant.getTime()

// Each read takes the offset at the one before it, the first that of a day
// earlier: a repeated time is its first pass, a skipped one lies after the gap.
const fromWallClock = (wall: Date, zone: string): Date => {
  const read = (at: Date) => new Date(wall.getTime() - zoneOffsetMs(at, zone))
  return read(read(read(shiftUtc(wall, -1, "d"))))
}

const isElapsed = (unit: TimeUnit): boolean => ["s", "m", "h"].includes(unit)

export const alignInZone = (
  instant: Date,
  unit: TimeUnit,
  edge: RangeEdge,
  zone: string,
  offset: { amount: number; unit: TimeUnit } = { amount: 0, unit: "s" },
): Date => {
  // A calendar day is not necessarily 24 hours. Shift and align calendar units
  // on the wall clock; hours and smaller units are elapsed time.
  const shift = (date: Date) => shiftUtc(date, offset.amount, offset.unit)
  const wall = isElapsed(offset.unit)
    ? toWallClock(shift(instant), zone)
    : shift(toWallClock(instant, zone))
  if (isElapsed(unit)) {
    const shifted = isElapsed(offset.unit)
      ? shift(instant)
      : fromWallClock(wall, zone)
    const ms = UNIT_MS[unit] ?? 0
    const offsetMs = wall.getTime() - shifted.getTime()
    const start = Math.floor(wall.getTime() / ms) * ms - offsetMs
    return new Date(edge === "from" ? start : start + ms - 1)
  }
  const start = startOfUtcUnit(wall, unit)
  if (edge === "from") return fromWallClock(start, zone)
  return new Date(fromWallClock(shiftUtc(start, 1, unit), zone).getTime() - 1)
}
