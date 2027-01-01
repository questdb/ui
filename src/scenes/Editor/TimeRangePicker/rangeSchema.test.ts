import { describe, expect, it } from "vitest"
import { timeRangeSchema } from "./rangeSchema"

const validate = (dateFrom: string, dateTo: string) =>
  timeRangeSchema().validate({ dateFrom, dateTo }).error?.message ?? null

describe("timeRangeSchema", () => {
  it("accepts an aligned to bound that ends later today", () => {
    // Given / When / Then
    expect(validate("now/d", "now/d")).toBeNull()
    expect(validate("now-1d/d", "now-1d/d")).toBeNull()
    expect(validate("now/w", "now")).toBeNull()
  })

  it("still rejects an absolute date in the future", () => {
    // Given
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString()
    // When / Then
    expect(validate("now-1h", tomorrow)).toContain("in the past")
  })

  it("enforces UTC ordering, precision and span down to the last microsecond", () => {
    // Given
    const dateFrom = "2026-01-01T10:00:00.000001Z"
    const schema = timeRangeSchema({ zone: "utc", maxRangeSeconds: 86400 })

    // When
    const error = (dateTo: string) =>
      schema.validate({ dateFrom, dateTo }).error?.message

    // Then
    expect(error("2026-01-01T10:00:00.000000Z")).toContain("before To")
    expect(error("2026-01-01T09:00:00.000001-01:00")).toContain("before To")
    expect(error("2026-01-02T10:00:00.000001Z")).toBeUndefined()
    expect(error("2026-01-01T24:00:00.000001Z")).toContain("invalid")
    expect(error("2026-01-02T10:00:00.000002Z")).toContain("cannot exceed")
    expect(error("2026-01-01T10:00:01.0000001Z")).toContain(
      "six fractional digits",
    )
  })

  it("names the token grammar when a bound is unreadable", () => {
    // Given / When / Then
    expect(validate("now/x", "now")).toContain("now/d")
  })

  it("keeps the ordering rule for aligned bounds", () => {
    // Given / When / Then
    expect(validate("now", "now-1d/d")).toContain("From date must be before")
  })
})
