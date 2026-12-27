// @vitest-environment jsdom
import React from "react"
import { fireEvent } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../test/component"
import { EXPECTED_MCP_VERSION } from "../../utils/mcp/protocolVersion"
import { CommandText, commandSegmentsOf, singleLineCommandOf } from "./index"

describe("commandSegmentsOf", () => {
  it("splits a command into what runs it, what it does, and each option", () => {
    // When
    const segments = commandSegmentsOf(
      `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect http://localhost:9000 --agent codex --workspace "/tmp/agent  work" --no-open`,
    )

    // Then
    expect(segments).toEqual([
      [
        { text: "npx", role: "launcher" },
        {
          text: `@questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION}`,
          role: "package",
        },
      ],
      [
        { text: "connect", role: "subcommand" },
        { text: "http://localhost:9000", role: "argument" },
      ],
      [
        { text: "--agent", role: "flag" },
        { text: "codex", role: "value" },
      ],
      [
        { text: "--workspace", role: "flag" },
        { text: '"/tmp/agent  work"', role: "value" },
      ],
      [{ text: "--no-open", role: "flag" }],
    ])
  })
})

describe("singleLineCommandOf", () => {
  it("leaves no line break that could hide a second command", () => {
    // Given
    const command = 'npx connect --workspace "a\nb"\r\necho hidden'

    // Then
    expect(singleLineCommandOf(command)).toBe(
      'npx connect --workspace "a b" echo hidden',
    )
  })
})

describe("CommandText", () => {
  it("copies a selection as the plain one-line command", () => {
    // Given
    const command = `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect http://localhost:9000 --agent codex --workspace "/tmp/agent  work"`
    const { container } = renderComponent(<CommandText command={command} />)
    const root = container.querySelector("[data-command]") as HTMLElement
    const selection = window.getSelection()
    selection?.selectAllChildren(root)
    const setData = vi.fn()

    // When
    fireEvent.copy(root, { clipboardData: { setData } })

    // Then
    expect(setData).toHaveBeenCalledWith("text/plain", command)
  })
})
