import { describe, expect, it } from "vitest"
import { formatQueryElapsedTime } from "."

describe("formatQueryElapsedTime", () => {
  it("shows the elapsed time over the timeout the query was sent with", () => {
    expect(formatQueryElapsedTime(84_000, 1_800_000)).toBe(
      "Elapsed: 1m 24s/30m",
    )
  })

  it("shows only the elapsed time when the server default applies", () => {
    expect(formatQueryElapsedTime(84_000, undefined)).toBe("Elapsed: 1m 24s")
  })
})
