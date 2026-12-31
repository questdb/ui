import { describe, expect, it } from "vitest"
import { mcpClientOf } from "./mcpClients"

describe("mcpClientOf", () => {
  it("names the coding agents by the name their MCP client sends", () => {
    // When
    const labels = [
      "claude-code",
      "codex-mcp-client",
      "grok-shell-questdb",
      "Cursor",
      "cursor-vscode",
      "antigravity-client",
      "gemini-cli-mcp-client",
      "copilot-cli",
      "opencode",
      "pi",
    ].map((name) => mcpClientOf(name)?.label)

    // Then
    expect(labels).toEqual([
      "Claude Code",
      "Codex",
      "Grok Build",
      "Grok Build",
      "Grok Build",
      "Antigravity",
      "Gemini CLI",
      "GitHub Copilot",
      "OpenCode",
      "Pi",
    ])
  })

  it("suggests the agent to chat with, which can differ from the app", () => {
    // When
    const claudeDesktop = mcpClientOf("claude-ai")
    const vsCodeInsiders = mcpClientOf("Visual Studio Code - Insiders")
    const olderGemini = mcpClientOf("gemini-cli-mcp-client-questdb")
    const grokShell = mcpClientOf("grok-shell-questdb")
    const cursorApp = mcpClientOf("cursor-vscode")

    // Then
    expect(claudeDesktop).toEqual({ label: "Claude Desktop", chatAgent: null })
    expect(vsCodeInsiders).toEqual({
      label: "VS Code",
      chatAgent: { id: "copilot", label: "GitHub Copilot" },
    })
    expect(olderGemini?.chatAgent?.id).toBe("gemini")
    expect(grokShell).toEqual({
      label: "Grok Build",
      chatAgent: { id: "grok", label: "Grok Build" },
    })
    expect(cursorApp).toEqual({
      label: "Grok Build",
      chatAgent: { id: "grok", label: "Grok Build" },
    })
  })

  it("knows nothing of an unknown, empty-suffix, or missing name", () => {
    expect(mcpClientOf("some-new-agent")).toBeNull()
    expect(mcpClientOf("grok-shell-")).toBeNull()
    expect(mcpClientOf("")).toBeNull()
    expect(mcpClientOf(null)).toBeNull()
  })
})
