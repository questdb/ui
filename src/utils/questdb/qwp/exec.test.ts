import { describe, expect, it } from "vitest"
import { parseLimit, timingsFromStats } from "./exec"

describe("parseLimit", () => {
  // /exec returns rows [lo - 1, hi) for `lo,hi`, and the first `n` for `n`.
  it.each([
    [undefined, { skipRows: 0 }],
    ["0,1000", { skipRows: 0, maxRows: 1000 }],
    ["1,1000", { skipRows: 0, maxRows: 1000 }],
    ["1001,2000", { skipRows: 1000, maxRows: 1000 }],
    ["3,5", { skipRows: 2, maxRows: 3 }],
    ["5", { skipRows: 0, maxRows: 5 }],
    ["5,", { skipRows: 4 }],
    ["3,1", { skipRows: 2, maxRows: 0 }],
    ["-3", { skipRows: 0, maxRows: 0 }],
    ["abc", { skipRows: 0 }],
    [",5", { skipRows: 0 }],
    ["3,x", { skipRows: 2 }],
  ])("reads %s as the rows /exec returns", (limit, window) => {
    expect(parseLimit(limit)).toEqual(window)
  })
})

describe("timingsFromStats", () => {
  it("keeps compilation within the execution time, as /exec does", () => {
    // Given statistics whose execution time includes 2µs of compilation:
    // QWP, like /exec, starts the execution timer before compiling.
    const stats = {
      compileNanos: BigInt(2_000),
      executeNanos: BigInt(9_000),
      countNanos: BigInt(500),
      clientWaitNanos: BigInt(100),
      jitCompiled: true,
    }

    // When they are read as /exec timings
    const timings = timingsFromStats(stats, 12_000)

    // Then Execute is the whole 9µs, leaving 3µs to the network
    expect(timings).toEqual({
      authentication: 0,
      compiler: 2_000,
      execute: 9_000,
      count: 500,
      fetch: 12_000,
    })
  })

  it("reports only the fetch time without statistics", () => {
    expect(timingsFromStats(undefined, 5)).toEqual({
      authentication: 0,
      compiler: 0,
      execute: 0,
      count: 0,
      fetch: 5,
    })
  })
})
