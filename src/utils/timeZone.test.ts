import { describe, expect, it } from "vitest"
import { alignInZone } from "./timeZone"

const at = (iso: string) => new Date(iso)
const iso = (d: Date) => d.toISOString()

describe("alignInZone", () => {
  // Thursday 2026-09-17, 11:24 in Istanbul (UTC+3)
  const thursday = at("2026-09-17T08:24:36.000Z")

  it("starts and ends the day on the zone's midnight, not UTC's", () => {
    expect(iso(alignInZone(thursday, "d", "from", "Europe/Istanbul"))).toBe(
      "2026-09-16T21:00:00.000Z",
    )
    expect(iso(alignInZone(thursday, "d", "to", "Europe/Istanbul"))).toBe(
      "2026-09-17T20:59:59.999Z",
    )
  })

  it("starts the week on Monday in the zone", () => {
    expect(iso(alignInZone(thursday, "w", "from", "Europe/Istanbul"))).toBe(
      "2026-09-13T21:00:00.000Z",
    )
  })

  it("starts the month and the year in the zone", () => {
    expect(iso(alignInZone(thursday, "M", "from", "Europe/Istanbul"))).toBe(
      "2026-08-31T21:00:00.000Z",
    )
    expect(iso(alignInZone(thursday, "y", "from", "Europe/Istanbul"))).toBe(
      "2025-12-31T21:00:00.000Z",
    )
  })

  it("is plain UTC truncation for the UTC zone", () => {
    expect(iso(alignInZone(thursday, "d", "from", "UTC"))).toBe(
      "2026-09-17T00:00:00.000Z",
    )
    expect(iso(alignInZone(thursday, "h", "to", "UTC"))).toBe(
      "2026-09-17T08:59:59.999Z",
    )
    const longAgo = at("0026-09-17T08:24:36.000Z")
    expect(iso(alignInZone(longAgo, "d", "from", "UTC"))).toBe(
      "0026-09-17T00:00:00.000Z",
    )
  })

  it("gives a 25-hour day when daylight saving ends inside it", () => {
    // Berlin leaves summer time on Sunday 2026-10-25 at 03:00 CEST
    const thatSunday = at("2026-10-25T12:00:00.000Z")
    const start = alignInZone(thatSunday, "d", "from", "Europe/Berlin")
    const end = alignInZone(thatSunday, "d", "to", "Europe/Berlin")
    expect(iso(start)).toBe("2026-10-24T22:00:00.000Z")
    expect(iso(end)).toBe("2026-10-25T22:59:59.999Z")
    expect(end.getTime() - start.getTime() + 1).toBe(25 * 3_600_000)
  })

  it.each([
    // Each pass of a repeated hour is an hour of its own.
    ["h", "2026-10-25T00:30Z", "Europe/Berlin", "10-25T00:00", "10-25T01:00"],
    [
      "h",
      "2026-11-01T06:30Z",
      "America/New_York",
      "11-01T06:00",
      "11-01T07:00",
    ],
    // The next hour is skipped.
    [
      "h",
      "2026-03-08T06:30Z",
      "America/New_York",
      "03-08T06:00",
      "03-08T07:00",
    ],
    // Midnight is skipped, repeated, or follows a skipped hour.
    [
      "d",
      "2026-09-06T03:30Z",
      "America/Santiago",
      "09-05T04:00",
      "09-06T04:00",
    ],
    [
      "d",
      "2026-09-06T15:00Z",
      "America/Santiago",
      "09-06T04:00",
      "09-07T03:00",
    ],
    ["d", "2026-11-01T17:00Z", "America/Havana", "11-01T04:00", "11-02T05:00"],
    ["d", "2026-03-29T12:00Z", "America/Nuuk", "03-29T01:00", "03-30T01:00"],
  ] as const)(
    "gives the whole %s around %s when the clocks change in %s",
    (unit, instant, zone, start, next) => {
      // When
      const from = alignInZone(at(instant), unit, "from", zone)
      const to = alignInZone(at(instant), unit, "to", zone)

      // Then
      expect(from).toEqual(at(`2026-${start}Z`))
      expect(to.getTime() + 1).toBe(at(`2026-${next}Z`).getTime())
    },
  )
})
