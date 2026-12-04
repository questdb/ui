import { expect, it } from "vitest"
import { milliseconds, stateClock, stateDuration, stateTime } from "./stateTime"

it.each([
  ["1969-12-31T23:59:59.999999999Z", -1, "1969-12-31 23:59:59.999999999"],
  ["1970-01-01T01:00:00.000001+01:00", 1000, "1970-01-01 00:00:00.000001"],
  ["1970-01-02", 86_400_000_000_000, "1970-01-02 00:00:00"],
  [-1.25, -1_250_000, "1969-12-31 23:59:59.99875"],
] as const)(
  "retains the instant of %s in state history",
  (value, ns, label) => {
    // Given a supported timestamp or epoch-millisecond value
    // When converting it for interval arithmetic, its plot coordinate and its UTC label
    const time = stateTime(value)!
    // Then the original instant is represented at the appropriate precision in each.
    expect(time).toBe(BigInt(ns))
    expect(milliseconds(time)).toBe(ns / 1_000_000)
    expect(stateClock(time, true)).toBe(label)
  },
)

it.each([null, "", "invalid timestamp", NaN, Infinity])(
  "omits invalid state timestamps (%s)",
  (value) => {
    // Given an invalid timestamp, when reading it, then it has no position on the time axis.
    expect(stateTime(value)).toBeNull()
  },
)

it.each([
  [0, "0 s"],
  [100, "100 ns"],
  [500_000, "500 µs"],
  [2_500_000, "2.5 ms"],
  [59_000_000_000, "59 s"],
  [90_000_000_000, "2 min"],
  [5_400_000_000_000, "1 h 30 min"],
  [172_800_000_000_000, "2 days"],
] as const)("displays a state duration of %s ns as %s", (ns, expected) => {
  // Given a measured duration, when reading it, then the unit fits the interval.
  expect(stateDuration(BigInt(ns))).toBe(expected)
})
