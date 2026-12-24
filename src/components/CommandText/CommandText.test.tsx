// @vitest-environment jsdom
import React from "react"
import { fireEvent, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { getHook, renderComponent } from "../../test/component"
import { EXPECTED_MCP_VERSION } from "../../utils/mcp/protocolVersion"
import { CopyableCommand } from "../../scenes/Footer/MCPBridgeStatus/CopyableCommand"
import { TerminalCommand } from "../McpSetupCommand"
import { CommandText, commandSegmentsOf } from "./index"

describe("commandSegmentsOf", () => {
  it("splits a command into what runs it, what it does, and each option", () => {
    // When
    const segments = commandSegmentsOf(
      `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect http://localhost:9000 --agent codex --no-open`,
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
      [{ text: "--no-open", role: "flag" }],
    ])
  })
})

describe("CommandText", () => {
  it("copies a selection as the plain one-line command", () => {
    // Given
    const command = `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect http://localhost:9000 --agent codex`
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
    const originalIsSecureContext = Object.getOwnPropertyDescriptor(
      window,
      "isSecureContext",
    )
    const originalClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    )
    const writeText = vi.fn(() => Promise.resolve())
    Object.defineProperty(window, "isSecureContext", {
      configurable: true,
      value: true,
    })
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })
    try {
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
    } finally {
      if (originalIsSecureContext) {
        Object.defineProperty(
          window,
          "isSecureContext",
          originalIsSecureContext,
        )
      } else {
        Reflect.deleteProperty(window, "isSecureContext")
      }
      if (originalClipboard) {
        Object.defineProperty(navigator, "clipboard", originalClipboard)
      } else {
        Reflect.deleteProperty(navigator, "clipboard")
      }
    }
  })

  it.each([
    {
      name: "CopyableCommand",
      renderBox: (command: string) => <CopyableCommand command={command} />,
    },
    {
      name: "TerminalCommand",
      renderBox: (command: string) => <TerminalCommand command={command} />,
    },
  ])(
    "scrolls long quoted workspace paths horizontally inside $name without breaking them",
    ({ renderBox }) => {
      // Given a command with a long quoted workspace path containing consecutive spaces
      const workspace =
        '"/Users/questdb/workspaces/very-long-project-name/with  spaces"'
      const command = `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect http://localhost:9000 --agent pi --workspace ${workspace}`

      // When rendered inside the command container
      const { container } = renderComponent(renderBox(command))
      const commandRoot =
        container.querySelector<HTMLElement>("[data-command]")!
      const scrollBox = commandRoot.parentElement!
      const valueToken = Array.from(commandRoot.querySelectorAll("span")).find(
        (el) => el.textContent === workspace,
      )!

      // Then the box scrolls horizontally instead of overflowing, and the path stays unbroken with spaces preserved
      const boxStyle = window.getComputedStyle(scrollBox)
      expect(boxStyle.overflowX).toBe("auto")
      expect(boxStyle.overflowY).toBe("hidden")
      expect(boxStyle.minWidth).toBe("0")

      const tokenStyle = window.getComputedStyle(valueToken)
      expect(tokenStyle.whiteSpace).toBe("pre")
      expect(tokenStyle.overflowWrap).toBe("normal")
    },
  )
})
