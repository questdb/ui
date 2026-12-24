import { describe, expect, it } from "vitest"
import { chatErrorPartsOf } from "./chatErrorParts"

describe("chatErrorPartsOf", () => {
  it("uses only an explicit console-authored command, normalized to one line", () => {
    // Given a console-authored reconnect error and command
    const error =
      "Codex is not connected. Start it again, then accept the connection:"
    const command =
      "npx @questdb/mcp-server-questdb@0.6.0 connect http://localhost:9000\n--agent codex"

    // When building error display parts
    const parts = chatErrorPartsOf(error, command)

    // Then the structured command is returned on a single line
    expect(parts).toEqual({
      text: error,
      command:
        "npx @questdb/mcp-server-questdb@0.6.0 connect http://localhost:9000 --agent codex",
    })
  })

  it.each([
    "Session expired. Reconnect with `npx @questdb/mcp-server-questdb connect\necho HIDDEN_SECOND_LINE`.",
    "Upstream failed. Run `node helper.mjs\necho SECOND_LINE_FROM_NODE`.",
    "The query failed: `SELECT 1` is not allowed.",
  ])("never promotes untrusted error text into a command: %s", (error) => {
    // Given an error string without a structured console-authored command
    // When building error display parts
    // Then no command is extracted from the untrusted text
    expect(chatErrorPartsOf(error)).toEqual({ text: error, command: null })
  })
})
