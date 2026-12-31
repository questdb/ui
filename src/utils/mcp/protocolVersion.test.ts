import { describe, expect, it } from "vitest"
import {
  EXPECTED_MCP_VERSION,
  isBridgeVersionMismatch,
} from "./protocolVersion"

// Derive drifts from the expected version so these stay correct across bumps.
const [major, minor, patch] = EXPECTED_MCP_VERSION.split(".").map(Number)
const bumped = (index: number): string => {
  const parts = [major, minor, patch]
  parts[index] += 1
  return parts.join(".")
}

describe("isBridgeVersionMismatch", () => {
  it.each([
    ["the expected version", EXPECTED_MCP_VERSION, false],
    ["a pre-release of it", `${EXPECTED_MCP_VERSION}-beta.1`, false],
    ["another patch", bumped(2), true],
    ["another minor", bumped(1), true],
    ["another major", bumped(0), true],
    ["no version at all", "not-a-version", false],
  ])("for %s (%s) says %s", (_, version, mismatch) => {
    expect(isBridgeVersionMismatch(version)).toBe(mismatch)
  })
})
