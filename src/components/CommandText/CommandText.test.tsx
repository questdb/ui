// @vitest-environment jsdom
import React from "react"
import { fireEvent, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { getHook, renderComponent } from "../../test/component"
import { CopyableCommand } from "../../scenes/Footer/MCPBridgeStatus/CopyableCommand"
import { CommandText, commandSegmentsOf } from "./index"

describe("commandSegmentsOf", () => {
  it("splits a command into what runs it, what it does, and each option", () => {
    // When
    const segments = commandSegmentsOf(
      "npx @questdb/mcp-server-questdb@0.6.0 connect http://localhost:9000 --agent codex --no-open",
    )

    // Then
    expect(segments).toEqual([
      [
        { text: "npx", role: "launcher" },
        { text: "@questdb/mcp-server-questdb@0.6.0", role: "package" },
      ],
      [
        { text: "connect", role: "subcommand" },
        { text: "http://localhost:9000", role: "argument" },
      ],
      [
        { text: "--agent", role: "flag" },
        { text: "codex", role: "value" },
      ],
      [{ text: "--no-open", role: "flag" }],
    ])
  })
})

describe("CommandText", () => {
  it("copies a selection as the plain one-line command", () => {
    // Given
    const command =
      "npx @questdb/mcp-server-questdb@0.6.0 connect http://localhost:9000 --agent codex"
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

  it("normalizes embedded line breaks in CopyableCommand so displayed and copied text match", async () => {
    // Given a command containing CR/LF line breaks and a clipboard stub
    const writeText = vi.fn(() => Promise.resolve())
    Object.defineProperty(window, "isSecureContext", {
      configurable: true,
      value: true,
    })
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })
    const { container } = renderComponent(
      <CopyableCommand
        command={
          'npx @questdb/mcp-server-questdb connect --workspace "a\nb"\r\necho hidden'
        }
      />,
    )

    // When the user copies via the copy button
    fireEvent.click(getHook("copy-value"))

    // Then both the rendered text and clipboard payload are identical single-line text without CR/LF
    const expected =
      'npx @questdb/mcp-server-questdb connect --workspace "a b" echo hidden'
    expect(container.querySelector("code")?.textContent).toBe(expected)
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expected))
  })
})
