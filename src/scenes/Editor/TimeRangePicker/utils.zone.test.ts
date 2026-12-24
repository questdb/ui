import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { toStoredBound } from "./rangeSchema"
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

  it("flags garbage", () => {
    expect(durationTokenToDate("soon", "from", "utc")).toBe("Invalid date")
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
