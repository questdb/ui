import { describe, expect, it } from "vitest"
import {
  isTimeVariableName,
  isValidTimeRange,
  timeRangeToDeclareEntries,
  type TimeShift,
} from "./timeRange"

const entryMap = (from: string, to: string) =>
  Object.fromEntries(
    timeRangeToDeclareEntries({ from, to }).map((e) => [e.name, e.value]),
  )

describe("isValidTimeRange", () => {
  it("rejects finer than microsecond input without rounding stored bounds", () => {
    // Given
    const from = "2026-01-01T10:00:00.122000Z"
    const to = "2026-01-01T10:00:00.123456789Z"
    const exact = "2026-01-01T10:00:00.123456000Z"

    // When / Then
    expect(isValidTimeRange({ from, to })).toBe(false)
    expect(isValidTimeRange({ from, to: exact })).toBe(true)
    expect(entryMap(from, exact).timeTo).toBe(
      "'2026-01-01T10:00:00.123456Z'::timestamp",
    )
    expect(entryMap(from, to)).toMatchObject({
      timeFrom: "'2026-01-01T10:00:00.122000Z'::timestamp",
      timeTo: "'2026-01-01T10:00:00.123456789Z'::timestamp",
    })
  })
})

describe("timeRangeToDeclareEntries", () => {
  it("derives a relative range from a single now()", () => {
    // Given
    const range = { from: "now-1h", to: "now" }

    // When
    const entries = timeRangeToDeclareEntries(range)

    // Then
    expect(entries).toEqual([
      { name: "timeTo", value: "now()" },
      { name: "timeFrom", value: "dateadd('h', -1, @timeTo)" },
      { name: "timeFilter", value: "interval(@timeFrom, @timeTo)" },
    ])
  })

  it("renders absolute bounds as UTC literals", () => {
    // Given
    const from = "2026-01-10T09:30:00+03:00"
    const to = "2026-01-10T10:00:00+03:00"

    // When
    const entries = entryMap(from, to)

    // Then
    expect(entries.timeFrom).toBe("'2026-01-10T06:30:00.000Z'::timestamp")
    expect(entries.timeTo).toBe("'2026-01-10T07:00:00.000Z'::timestamp")
  })

  it("reads a bound without a zone as UTC", () => {
    expect(entryMap("2026-09-01", "2026-09-02 12:30")).toMatchObject({
      timeFrom: "'2026-09-01T00:00:00.000Z'::timestamp",
      timeTo: "'2026-09-02T12:30:00.000Z'::timestamp",
    })
  })

  it("anchors a relative from on now() when to is not now", () => {
    // Given
    const range = { from: "now-1h", to: "now-5m" }

    // When
    const entries = entryMap(range.from, range.to)

    // Then
    expect(entries.timeTo).toBe("dateadd('m', -5, now())")
    expect(entries.timeFrom).toBe("dateadd('h', -1, now())")
  })
})

describe("timeRangeToDeclareEntries with calendar alignment", () => {
  it("truncates a from bound and keeps to at now", () => {
    expect(entryMap("now/d", "now")).toMatchObject({
      timeTo: "now()",
      timeFrom: "date_trunc('day', @timeTo)",
    })
  })

  it("ends an aligned to bound on the last microsecond of the day", () => {
    const yesterday = "date_trunc('day', dateadd('d', -1, now()))"
    expect(entryMap("now-1d/d", "now-1d/d")).toMatchObject({
      timeFrom: yesterday,
      timeTo: `dateadd('u', -1, dateadd('d', 1, ${yesterday}))`,
    })
  })

  it("names every unit QuestDB expects", () => {
    expect(entryMap("now/w", "now/w").timeFrom).toBe(
      "date_trunc('week', now())",
    )
    expect(entryMap("now-1M/M", "now-1M/M").timeFrom).toBe(
      "date_trunc('month', dateadd('M', -1, now()))",
    )
    expect(entryMap("now/y", "now").timeFrom).toBe(
      "date_trunc('year', @timeTo)",
    )
  })

  it("truncates the shifted instant when a shift is set", () => {
    // Given
    const entries = Object.fromEntries(
      timeRangeToDeclareEntries(
        { from: "now/d", to: "now" },
        { amount: -1, unit: "d" },
      ).map((e) => [e.name, e.value]),
    )
    // Then
    expect(entries.timeTo).toBe("dateadd('d', -1, now())")
    expect(entries.timeFrom).toBe("date_trunc('day', @timeTo)")
  })
})

describe("timeRangeToDeclareEntries with a shift", () => {
  // The entries of a range shifted by a token, as one string per bound.
  const shiftedBounds = (from: string, to: string, shift: TimeShift) => {
    const [timeTo, timeFrom] = timeRangeToDeclareEntries({ from, to }, shift)
    return { from: timeFrom.value, to: timeTo.value }
  }

  it("moves the bounds of a whole day by a shift of hours", () => {
    // Given yesterday, -6h: truncating a shifted now() to a day would move
    // the window by nothing or by a whole day
    const day = "date_trunc('day', dateadd('d', -1, now()))"

    // When, Then
    expect(
      shiftedBounds("now-1d/d", "now-1d/d", { amount: -6, unit: "h" }),
    ).toEqual({
      from: `dateadd('h', -6, ${day})`,
      to: `dateadd('u', -1, dateadd('h', -6, dateadd('d', 1, ${day})))`,
    })
  })

  it("moves the start of a day so far as much as its end", () => {
    expect(shiftedBounds("now/d", "now", { amount: -6, unit: "h" })).toEqual({
      from: "dateadd('h', -6, date_trunc('day', now()))",
      to: "dateadd('h', -6, now())",
    })
  })

  it("moves a week by days", () => {
    const week = "date_trunc('week', now())"
    expect(shiftedBounds("now/w", "now/w", { amount: -1, unit: "d" })).toEqual({
      from: `dateadd('d', -1, ${week})`,
      to: `dateadd('u', -1, dateadd('d', -1, dateadd('w', 1, ${week})))`,
    })
  })

  it("keeps whole months whole when the shift is a month", () => {
    const month = "date_trunc('month', dateadd('M', -1, now()))"
    expect(shiftedBounds("now/M", "now/M", { amount: -1, unit: "M" })).toEqual({
      from: month,
      to: `dateadd('u', -1, dateadd('M', 1, ${month}))`,
    })
  })

  it("moves the now() anchor so a relative from is shifted once", () => {
    // Given
    const range = { from: "now-1h", to: "now" }

    // When
    const entries = timeRangeToDeclareEntries(range, { amount: -1, unit: "d" })

    // Then
    expect(entries).toEqual([
      { name: "timeTo", value: "dateadd('d', -1, now())" },
      { name: "timeFrom", value: "dateadd('h', -1, @timeTo)" },
      { name: "timeFilter", value: "interval(@timeFrom, @timeTo)" },
    ])
  })

  it("shifts absolute literals forward with a positive amount", () => {
    // Given
    const range = { from: "2026-01-10T06:30:00Z", to: "2026-01-10T07:00:00Z" }

    // When
    const entries = Object.fromEntries(
      timeRangeToDeclareEntries(range, { amount: 3, unit: "h" }).map((e) => [
        e.name,
        e.value,
      ]),
    )

    // Then
    expect(entries.timeFrom).toBe(
      "dateadd('h', 3, '2026-01-10T06:30:00.000Z'::timestamp)",
    )
    expect(entries.timeTo).toBe(
      "dateadd('h', 3, '2026-01-10T07:00:00.000Z'::timestamp)",
    )
  })
})

describe("isTimeVariableName", () => {
  it("matches the built-ins case-insensitively", () => {
    expect(isTimeVariableName("timeFilter")).toBe(true)
    expect(isTimeVariableName("TIMEFROM")).toBe(true)
    expect(isTimeVariableName("symbol")).toBe(false)
  })
})
