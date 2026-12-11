import { describe, expect, it } from "vitest"
import {
  formatQueryTimeout,
  parseQueryTimeoutMs,
  resolveStatementTimeoutMs,
  SERVER_DEFAULT_TIMEOUT,
} from "./queryTimeout"

describe("parseQueryTimeoutMs", () => {
  it.each([
    ["1", 1],
    [" 900000 ", 900_000],
    ["2147483647", 2_147_483_647],
  ])("accepts %j as %i milliseconds", (text, expected) => {
    expect(parseQueryTimeoutMs(text)).toBe(expected)
  })

  it.each(["", "0", "-5", "1.5", "15m", "1e3", "2147483648"])(
    "rejects %j",
    (text) => {
      expect(parseQueryTimeoutMs(text)).toBeUndefined()
    },
  )
})

describe("formatQueryTimeout", () => {
  it.each([
    [1, "1ms"],
    [1_500, "1500ms"],
    [45_000, "45s"],
    [300_000, "5m"],
    [5_400_000, "1h 30m"],
    [3_600_000, "1h"],
    [2_147_483_000, "24d 20h 31m 23s"],
  ])("formats %i milliseconds as %s", (ms, expected) => {
    expect(formatQueryTimeout(ms)).toBe(expected)
  })
})

describe("resolveStatementTimeoutMs", () => {
  it("sends the one-off timeout instead of the editor default", () => {
    expect(resolveStatementTimeoutMs(1_800_000, 300_000)).toBe(1_800_000)
  })

  it("sends the editor default when the run has no one-off timeout", () => {
    expect(resolveStatementTimeoutMs(undefined, 300_000)).toBe(300_000)
  })

  it("sends no timeout when the run skips the editor default", () => {
    expect(
      resolveStatementTimeoutMs(SERVER_DEFAULT_TIMEOUT, 300_000),
    ).toBeUndefined()
  })

  it("sends no timeout without a one-off timeout or an editor default", () => {
    expect(resolveStatementTimeoutMs(undefined, undefined)).toBeUndefined()
  })
})
