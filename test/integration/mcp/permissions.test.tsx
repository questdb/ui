// @vitest-environment jsdom
import { findHook, getHook, requestUrl } from "../../../src/test/component"
import { textOf, type ToolContent } from "../../../src/utils/mcp/types"
import { act, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { TEST_BRIDGE_TOKEN } from "../../e2e/utils/mcpFakeWebSocket"
import { connect, mountBridge, win } from "./support/bridgeHarness"

vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))
const read = { grantSchemaAccess: true, read: true, write: false }
const none = { grantSchemaAccess: false, read: false, write: false }

describe("MCP permission integration", () => {
  it("waits for consent and sends the chosen None grant in its first hello", async () => {
    // Given
    await mountBridge()
    expect(getHook("permissions-trigger")).toHaveTextContent("Read")
    expect(win.__mcpFakeSockets).toHaveLength(0)

    // When
    await userEvent.click(getHook("permissions-trigger"))
    await userEvent.click(getHook("permission-level-none"))
    expect(getHook("permissions-trigger")).toHaveTextContent("None")
    await connect()

    // Then
    expect(win.__mcpFakeWS.framesOfType("hello")[0]).toMatchObject({
      token: TEST_BRIDGE_TOKEN,
      permissions: none,
    })
  })

  it("denies SQL and cached schema disclosure with a committed None grant", async () => {
    // Given
    const fetch = await mountBridge(none)
    expect(getHook("permissions-trigger")).toHaveTextContent("None")
    await connect()

    // When
    act(() => {
      win.__mcpFakeWS.toolCall(
        "run_query",
        { sql: "SELECT 1", limit: 10 },
        "query",
      )
      win.__mcpFakeWS.toolCall("get_tables", {}, "schema")
    })

    // Then
    await waitFor(() => {
      const results = win.__mcpFakeWS.framesOfType("tool_result")
      for (const id of ["query", "schema"]) {
        const result = results.find((result) => result.requestId === id)
        expect(result).toMatchObject({ isError: true })
        expect(JSON.stringify(result?.content)).toContain("PERMISSION_DENIED")
        expect(JSON.stringify(result)).not.toContain("private_trades")
      }
      expect(
        JSON.stringify(results.find((result) => result.requestId === "schema")),
      ).toContain("grantSchemaAccess")
    })
    expect(
      fetch.mock.calls.filter(
        ([input]) => requestUrl(input).pathname === "/exec",
      ),
    ).toHaveLength(0)
  })

  it("reports invalid SQL to Schema-only agents without validation details", async () => {
    // Given a Schema-only bridge and a rejected SQL draft.
    const fetch = await mountBridge({ ...none, grantSchemaAccess: true })
    await connect()
    fetch.mockImplementationOnce(() =>
      Promise.resolve(
        Response.json(
          { query: "SELECT missing", position: 7, error: "Unknown column" },
          { status: 400 },
        ),
      ),
    )

    // When the agent validates the draft.
    act(() => {
      win.__mcpFakeWS.toolCall(
        "validate_query",
        { query: "SELECT missing" },
        "draft",
      )
    })

    // Then the verdict survives the permission boundary without diagnostics.
    await waitFor(() => {
      const result = win.__mcpFakeWS
        .framesOfType("tool_result")
        .find((reply) => reply.requestId === "draft")
      expect(result?.isError).toBe(false)
      const verdict = JSON.stringify(
        {
          valid: false,
          read_withheld:
            "Read permission is required to see query results and result-dependent details.",
        },
        null,
        2,
      )
      const content = result?.content as ToolContent[] | undefined
      expect(content).toHaveLength(1)
      const reply = textOf(content?.[0])
      expect(reply).toContain(verdict)
      expect(reply).not.toContain("Unknown column")
      expect(reply).not.toContain("PERMISSION_DENIED")
    })
  })

  it("discards an uncommitted Write choice on Cancel and restores Read on reopening", async () => {
    // Given
    await mountBridge()
    await connect()
    expect(JSON.parse(localStorage.getItem("mcp:permissions")!)).toEqual(read)

    // When
    await userEvent.click(getHook("mcp-status-pill"))
    await findHook("mcp-pair-popover")
    await userEvent.click(getHook("permissions-trigger"))
    await userEvent.click(getHook("permission-level-write"))
    await userEvent.click(getHook("mcp-pair-cancel"))

    // Then
    expect(JSON.parse(localStorage.getItem("mcp:permissions")!)).toEqual(read)
    await userEvent.click(getHook("mcp-status-pill"))
    expect(getHook("permissions-trigger")).toHaveTextContent("Read")
  })
})
