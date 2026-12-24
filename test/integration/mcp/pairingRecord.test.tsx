// @vitest-environment jsdom
import { getHook } from "../../../src/test/component"
import { act } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { readPendingPair } from "../../../src/utils/mcp/mcpBridgeStorage"
import { connect, mountBridge, win } from "./support/bridgeHarness"

vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const refuse = () =>
  win.__mcpFakeWS._dispatch("close", { code: 1006, reason: "" })

it("drops the consented pair once every retry to a dead bridge has failed, so a reload does not retry it", async () => {
  // Given
  vi.spyOn(console, "log").mockImplementation(() => undefined)
  await mountBridge()
  await connect()
  expect(readPendingPair()).toMatchObject({ consented: true })
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

  // When the bridge exits and refuses each of the five retries
  act(refuse)
  for (let retry = 1; retry <= 5; retry++) {
    expect(getHook("mcp-status-pill")).toHaveTextContent("MCP connecting…")
    expect(readPendingPair()).toMatchObject({ consented: true })
    const sockets = win.__mcpFakeSockets.length
    act(() => {
      while (win.__mcpFakeSockets.length === sockets) {
        vi.advanceTimersToNextTimer()
      }
    })
    act(refuse)
  }

  // Then
  expect(getHook("mcp-status-pill")).toHaveTextContent("MCP disconnected")
  expect(readPendingPair()).toBeNull()
})
