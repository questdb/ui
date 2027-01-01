import { describe, expect, it } from "vitest"
import { ConsoleEvent } from "./events"
import {
  applyNotebookStateLayoutMode,
  classifyToolResult,
  mcpToolCallEvent,
  permissionLevelOf,
} from "./mcpToolEvents"
import {
  INVALID_BUFFER_ID_MESSAGE,
  STATE_NOT_FETCHED_MESSAGE,
  STATE_STALE_MESSAGE,
} from "../../utils/notebooks/notebookToolMessages"
import {
  denyReasonFailClosedClassify,
  denyReasonForDrawWrite,
  denyReasonForSchemaTool,
  denyReasonForWriteSql,
} from "../../utils/tools/permissions"
import {
  RETIRED_MCP_TOOL_REPLACEMENTS,
  bridgeTools,
} from "../../utils/tools/tools"

const textResult = (text: string, isError = true) => ({
  content: [{ type: "text", text }],
  isError,
})

describe("mcpToolCallEvent", () => {
  it("maps known tool names to their enum member", () => {
    expect(mcpToolCallEvent("add_cell")).toBe(ConsoleEvent.MCP_ADD_CELL)
    expect(mcpToolCallEvent("set_cell_time_range")).toBe(
      ConsoleEvent.MCP_SET_CELL_TIME_RANGE,
    )
    expect(mcpToolCallEvent("apply_notebook_state")).toBe(
      ConsoleEvent.MCP_APPLY_NOTEBOOK_STATE,
    )
    expect(mcpToolCallEvent("get_workspace_state")).toBe(
      ConsoleEvent.MCP_GET_WORKSPACE_STATE,
    )
    expect(mcpToolCallEvent("get_recent_user_actions")).toBe(
      ConsoleEvent.MCP_GET_RECENT_USER_ACTIONS,
    )
  })

  it("maps every tool the console offers the bridge", () => {
    expect(
      bridgeTools
        .map((tool) => tool.name)
        .filter((name) => mcpToolCallEvent(name) === null),
    ).toEqual([])
  })

  it.each([...RETIRED_MCP_TOOL_REPLACEMENTS])(
    "logs the retired %s as its replacement %s",
    (retired, replacement) => {
      // Given a tool the bridge still forwards after the console retired it
      // When its call is mapped to a console event
      const event = mcpToolCallEvent(retired)

      // Then the call is counted with its replacement's outcome and duration
      expect(event).toBe(`mcp.${replacement}`)
    },
  )

  it("does not treat MCP lifecycle events as tool calls", () => {
    expect(mcpToolCallEvent("connected")).toBeNull()
    expect(mcpToolCallEvent("pairing_accepted")).toBeNull()
    expect(mcpToolCallEvent("unknown_tool")).toBeNull()
  })

  it("returns null for unmapped tool names", () => {
    expect(mcpToolCallEvent("brand_new_tool")).toBeNull()
    expect(mcpToolCallEvent("")).toBeNull()
  })
})

describe("classifyToolResult", () => {
  it("classifies success", () => {
    expect(classifyToolResult(textResult('{"ok":true}', false))).toEqual({
      outcome: "ok",
    })
  })

  it("classifies generic tool errors", () => {
    expect(classifyToolResult(textResult("something broke"))).toEqual({
      outcome: "tool_error",
    })
  })

  it("classifies schema-access denials", () => {
    expect(
      classifyToolResult(textResult(denyReasonForSchemaTool("get_tables"))),
    ).toEqual({
      outcome: "denied",
      reasonCode: "schema_access",
    })
  })

  it("classifies write-SQL denials", () => {
    expect(
      classifyToolResult(textResult(denyReasonForWriteSql("INSERT"))),
    ).toEqual({
      outcome: "denied",
      reasonCode: "write_sql",
    })
  })

  it("classifies draw-write refusals", () => {
    expect(
      classifyToolResult(textResult(denyReasonForDrawWrite("INSERT"))),
    ).toEqual({
      outcome: "denied",
      reasonCode: "draw_write",
    })
  })

  it("classifies fail-closed draw classification refusals", () => {
    expect(
      classifyToolResult(
        textResult(denyReasonFailClosedClassify("draw", "request timed out")),
      ),
    ).toEqual({
      outcome: "denied",
      reasonCode: "classify_failed",
    })
  })

  it("reports an unavailable execution validator as a tool error", () => {
    expect(
      classifyToolResult(
        textResult(
          denyReasonFailClosedClassify("execution", "request timed out"),
        ),
      ),
    ).toEqual({ outcome: "tool_error" })
  })

  it("classifies other PERMISSION_DENIED messages without a reasonCode", () => {
    const result = textResult(
      "PERMISSION_DENIED: this SQL needs the 'read' permission to execute.",
    )
    expect(classifyToolResult(result)).toEqual({ outcome: "denied" })
  })

  it("classifies freshness-gate denials, including with an appended digest block", () => {
    expect(classifyToolResult(textResult(STATE_STALE_MESSAGE))).toEqual({
      outcome: "denied",
      reasonCode: "stale",
    })
    expect(classifyToolResult(textResult(STATE_NOT_FETCHED_MESSAGE))).toEqual({
      outcome: "denied",
      reasonCode: "not_fetched",
    })
    expect(
      classifyToolResult(
        textResult(
          `${INVALID_BUFFER_ID_MESSAGE}\n\n<since_last_check>\n  active_buffer: { id: 3 }\n</since_last_check>`,
        ),
      ),
    ).toEqual({ outcome: "denied", reasonCode: "invalid_buffer_id" })
  })

  it.each([
    [
      "state_stale",
      "stale",
      "a digest block",
      "\n\n<since_last_check>\n  active_buffer: { id: 3 }\n</since_last_check>",
    ],
    [
      "state_not_fetched",
      "not_fetched",
      "a digest block",
      "\n\n<since_last_check>\n  active_buffer: { id: 3 }\n</since_last_check>",
    ],
    [
      "state_stale",
      "stale",
      "a permissions notice",
      "\n\n[Permissions updated since last call: grantSchemaAccess=true, read=true, write=false.]",
    ],
    [
      "state_not_fetched",
      "not_fetched",
      "a permissions notice",
      "\n\n[Permissions updated since last call: grantSchemaAccess=true, read=true, write=false.]",
    ],
    [
      "state_stale",
      "stale",
      "a permissions notice and a digest block",
      "\n\n[Permissions updated since last call: grantSchemaAccess=true, read=true, write=false.]\n\n<since_last_check>\n  active_buffer: { id: 3 }\n</since_last_check>",
    ],
    [
      "state_not_fetched",
      "not_fetched",
      "a permissions notice and a digest block",
      "\n\n[Permissions updated since last call: grantSchemaAccess=true, read=true, write=false.]\n\n<since_last_check>\n  active_buffer: { id: 3 }\n</since_last_check>",
    ],
  ] as const)(
    "classifies JSON %s denials as %s when followed by %s",
    (error_code, reasonCode, _, suffix) => {
      // Given a JSON freshness-gate error with trailing bridge blocks
      const payload = JSON.stringify({ error_code, message: "retry" })

      // When classified as an error and as a non-error
      const denied = classifyToolResult(textResult(`${payload}${suffix}`))
      const ok = classifyToolResult(textResult(payload, false))

      // Then only the error is a freshness denial
      expect(denied).toEqual({ outcome: "denied", reasonCode })
      expect(ok).toEqual({ outcome: "ok" })
    },
  )

  it("never treats a stale JSON tool error as a gate denial", () => {
    // Given a mid-apply stale error, with and without trailing bridge blocks
    const payload = JSON.stringify({
      error_code: "stale",
      message: "STATE_STALE: mid-apply",
    })
    const withBlocks = `${payload}\n\n[Permissions updated since last call: grantSchemaAccess=true, read=true, write=true.]\n\n<since_last_check>\n  active_buffer: { id: 3 }\n</since_last_check>`

    // When classified
    const plain = classifyToolResult(textResult(payload))
    const suffixed = classifyToolResult(textResult(withBlocks))

    // Then both stay tool errors rather than gate denials
    expect(plain).toEqual({ outcome: "tool_error" })
    expect(suffixed).toEqual({ outcome: "tool_error" })
  })
})

describe("applyNotebookStateLayoutMode", () => {
  it("extracts a valid layout_mode from the tool input", () => {
    expect(applyNotebookStateLayoutMode({ layout_mode: "grid" })).toEqual({
      layoutMode: "grid",
    })
    expect(applyNotebookStateLayoutMode({ layout_mode: "list" })).toEqual({
      layoutMode: "list",
    })
  })

  it("returns an empty payload when absent or invalid", () => {
    expect(applyNotebookStateLayoutMode({ buffer_id: 1 })).toEqual({})
    expect(applyNotebookStateLayoutMode({ layout_mode: "weird" })).toEqual({})
    expect(applyNotebookStateLayoutMode(undefined)).toEqual({})
    expect(applyNotebookStateLayoutMode(null)).toEqual({})
  })
})

describe("permissionLevelOf", () => {
  it("encodes the permission hierarchy", () => {
    expect(
      permissionLevelOf({ grantSchemaAccess: true, read: true, write: true }),
    ).toBe("write")
    expect(
      permissionLevelOf({ grantSchemaAccess: true, read: true, write: false }),
    ).toBe("read")
    expect(
      permissionLevelOf({ grantSchemaAccess: true, read: false, write: false }),
    ).toBe("schema")
    expect(
      permissionLevelOf({
        grantSchemaAccess: false,
        read: false,
        write: false,
      }),
    ).toBe("none")
  })
})
