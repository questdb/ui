import { describe, expect, it } from "vitest"
import { formatQueryElapsedTime } from "."

describe("formatQueryElapsedTime", () => {
  it("shows the elapsed time over the timeout the query was sent with", () => {
    // Given an 84 second elapsed duration and a 30 minute timeout
    // When formatting the elapsed time readout
    // Then it displays both compact elapsed time and timeout limit
    expect(formatQueryElapsedTime(84_000, 1_800_000)).toBe(
      "Elapsed: 1m 24s/30m",
    )
  })
})
