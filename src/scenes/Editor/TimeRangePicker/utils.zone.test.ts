import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { timeRangeSchema, toStoredBound } from "./rangeSchema"
import { TIME_PRESETS } from "./presets"
import {
  absoluteInstant,
  durationToHumanReadable,
  durationTokenToDate,
} from "./utils"

describe("a range in UTC, in a browser that is not", () => {
  beforeEach(() => {
    process.env.TZ = "America/New_York"
    vi.useFakeTimers()
    // 21:30 of the day before in New York
    vi.setSystemTime(new Date("2026-09-17T01:30:00.000Z"))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    ["2026-09-01", "2026-09-01T00:00:00.000Z"],
    ["2026-09-01 9:05", "2026-09-01T09:05:00.000Z"],
    ["2026-09-01T09:05:10.5", "2026-09-01T09:05:10.500Z"],
    ["09-01-2026 09:05", "2026-09-01T09:05:00.000Z"],
    ["Sep 1 2026", "2026-09-01T00:00:00.000Z"],
    ["1-Sep-2026", "2026-09-01T00:00:00.000Z"],
    ["2026-09", "2026-09-01T00:00:00.000Z"],
    ["Tue Sep  1 09:05:00 2026", "2026-09-01T09:05:00.000Z"],
    // The zone moves it into the year before.
    ["Jan 1 2026, 1:00 AM GMT+3", "2025-12-31T22:00:00.000Z"],
    // The clocks in New York skip this hour.
    ["2026-03-08 02:30", "2026-03-08T02:30:00.000Z"],
    ["2026-09-01T09:05:00+03:00", "2026-09-01T06:05:00.000Z"],
    ["2026-09-01T09:05Z", "2026-09-01T09:05:00.000Z"],
    // As PostgreSQL, a browser and `date` write an offset.
    ["2026-09-01 09:05:00+03", "2026-09-01T06:05:00.000Z"],
    ["2026-09-01 09:05:00.5-04", "2026-09-01T13:05:00.500Z"],
    ["2026-09-01 09:05:00 +0300", "2026-09-01T06:05:00.000Z"],
    ["9/1/2026, 9:05:00 AM GMT+3", "2026-09-01T06:05:00.000Z"],
    ["Tue Sep  1 09:05:00 +03 2026", "2026-09-01T06:05:00.000Z"],
    ["2026-09-01 09:05 EDT", "2026-09-01T13:05:00.000Z"],
    [
      "Tue Sep 01 2026 09:05:00 GMT+0300 (GMT+03:00)",
      "2026-09-01T06:05:00.000Z",
    ],
  ])("reads %s as %s", (text, instant) => {
    expect(absoluteInstant(text, "utc").toISOString()).toBe(instant)
    expect(durationTokenToDate(text, "from", "utc")).toBe(instant)
    expect(toStoredBound(text, "utc")).toBe(instant)
  })

  it.each([
    ["2025-02-29 00:00:00", "Invalid date"],
    ["2024-04-31T23:59:59.123456-03:00", "Invalid date"],
    ["2025-02-29 9:05", "Invalid date"],
    ["2/29/2025, 9:05:00 AM GMT+3", "Invalid date"],
    ["Feb 29 2025", "Invalid date"],
    ["29 Feb 1900", "Invalid date"],
    ["Sat Feb 29 09:05:00 +03 2025", "Invalid date"],
    ["Sat Feb 29 09:05:00 2025", "Invalid date"],
    ["29-Feb-2025", "Invalid date"],
    ["Thu Feb 29 09:05:00 UTC 2024", "2024-02-29T09:05:00.000Z"],
    ["2024-02-29T23:59:59.123456-03:00", "2024-03-01T02:59:59.123456Z"],
  ])(
    "checks the calendar day of %s before converting to UTC",
    (dateFrom, expected) => {
      // Given
      const schema = timeRangeSchema({ zone: "utc" })

      // When
      const preview = durationTokenToDate(dateFrom, "from", "utc")
      const { error } = schema.validate({ dateFrom, dateTo: "now" })

      // Then
      expect(preview).toBe(expected)
      expect(error?.details[0].type).toBe(
        expected === "Invalid date" ? "string.invalidDate" : undefined,
      )
    },
  )

  it("starts and ends days at UTC midnight", () => {
    const at = (edge: "from" | "to") =>
      new Date(durationTokenToDate("now/d", edge, "utc")).toISOString()
    expect(at("from")).toBe("2026-09-17T00:00:00.000Z")
    expect(at("to")).toBe("2026-09-17T23:59:59.000Z")
  })

  it("uses local calendar days for Yesterday but elapsed time for the last day", () => {
    // Given: 00:30 in New York after a 23-hour Sunday
    vi.setSystemTime(new Date("2026-03-09T04:30:00Z"))

    // When
    const from = (token: string) =>
      new Date(durationTokenToDate(token, "from")).toISOString()

    // Then
    expect(from("now-1d/d")).toBe("2026-03-08T05:00:00.000Z")
    expect(from("now-1d")).toBe("2026-03-08T04:30:00.000Z")
  })

  it.each([
    ["2026-03-31", "now-1M/M", "2026-02-01", "2026-02-28"],
    ["2024-02-29", "now-1y/M", "2023-02-01", "2023-02-28"],
  ])(
    "clamps %s to the destination month before rounding",
    (today, token, first, last) => {
      // Given
      vi.setSystemTime(new Date(`${today}T12:00:00Z`))

      // When
      const day = (edge: "from" | "to") =>
        new Date(durationTokenToDate(token, edge, "utc"))
          .toISOString()
          .slice(0, 10)

      // Then
      expect(day("from")).toBe(first)
      expect(day("to")).toBe(last)
    },
  )

  it.each([
    ["soon", "utc"],
    ["now-7", "utc"],
    ["now-2026", "utc"],
    ["NOW 1", "utc"],
    ["last 7", "utc"],
    ["9/1/26", "utc"],
    ["Sep 7 10:00", "utc"],
    ["Sep 07 10:00:00.123456", "utc"],
    ["Sep 7 10:00:00 +0200", "utc"],
    ["now-999999y", "utc"],
    ["now-999999y/d", "utc"],
    ["now-999999y/h", "browser"],
    ["now-99999999999999h/M", "browser"],
    ["now-9999y", "utc"],
    ["now-9999y", "browser"],
    ["now-2025y/y", "browser"],
  ] as const)("flags %s as garbage (%s)", (text, zone) => {
    // When
    const { error } = timeRangeSchema({ zone }).validate({
      dateFrom: text,
      dateTo: "now",
    })

    // Then
    expect(durationTokenToDate(text, "from", zone)).toBe("Invalid date")
    expect(error?.details[0].type).toBe("string.invalidDate")
  })

  it("names the zone of a label that depends on it", () => {
    const label = (from: string, to: string) =>
      durationToHumanReadable(from, to, TIME_PRESETS, "utc")
    expect(label("2026-09-01T00:00:00Z", "now")).toBe(
      "2026-09-01 00:00:00 - now (UTC)",
    )
    expect(label("now/d", "now/d")).toBe("Today (UTC)")
    expect(label("now-1h", "now")).toBe("Last 1 hour")
    // The metrics charts keep the browser's zone.
    expect(
      durationToHumanReadable("2026-09-01T04:00:00Z", "now", TIME_PRESETS),
    ).toBe("2026-09-01 00:00:00 - now")
  })
})
