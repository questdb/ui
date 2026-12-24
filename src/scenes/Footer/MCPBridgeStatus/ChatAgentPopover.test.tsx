// @vitest-environment jsdom
import React from "react"
import { fireEvent, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { getHook, renderComponent } from "../../../test/component"
import { EXPECTED_MCP_VERSION } from "../../../utils/mcp/protocolVersion"
import { ChatAgentPopover } from "./ChatAgentPopover"
import { NEVER_SAID, wordingOf } from "../../../test/wording"
import type { AgentChanges } from "./useAgentChanges"
import * as localAgent from "../../../utils/localAgent/LocalAgentContext"

const bridge = vi.hoisted(() => ({
  status: "connected",
  versionMismatch: null as "minor" | "major" | null,
  permissions: { grantSchemaAccess: true, read: true, write: false },
  setPermissions: vi.fn(),
  disconnect: vi.fn(),
}))

vi.mock("../../../modules/ConsoleEventTracker", () => ({ trackEvent: vi.fn() }))
vi.mock("../../../providers/MCPBridgeProvider", () => ({
  useMCPBridge: () => ({
    status: bridge.status,
    versionMismatch: bridge.versionMismatch,
    url: "ws://127.0.0.1:52253",
    token: "pairing-token",
    disconnect: bridge.disconnect,
    permissions: bridge.permissions,
    setPermissions: bridge.setPermissions,
  }),
}))

const noAgentChanges: AgentChanges = {
  messagePrefix: "New changes from the agent in",
  hasUnseen: false,
  showPopper: false,
  unread: false,
  label: "",
  view: () => Promise.resolve(),
  dismiss: vi.fn(),
  markPopoverOpened: vi.fn(),
  setAutoHidePaused: vi.fn(),
}

const renderPopover = (
  label: string,
  id?: string,
  cwd = "/tmp/agent workspace",
) =>
  renderComponent(
    <ChatAgentPopover
      open
      onClose={vi.fn()}
      agentChanges={noAgentChanges}
      agentInfo={{ label, id, cwd }}
    />,
  )

describe("ChatAgentPopover", () => {
  it("shows the paired agent's logo while waiting for its first update", () => {
    // Given the pairing already named Antigravity
    bridge.status = "connected"
    bridge.versionMismatch = null

    // When
    renderPopover("Antigravity")

    // Then
    expect(
      getHook("agent-popover").querySelector('img[src*="antigravity-color"]'),
    ).toBeVisible()
  })

  it.each([null, "minor"] as const)(
    "shows sign-in guidance once, below any version warning (%s)",
    (mismatch) => {
      bridge.status = "connected"
      bridge.versionMismatch = mismatch
      const error =
        "Open Gemini CLI in your terminal and sign in, then try again."
      const agent = vi.spyOn(localAgent, "useLocalAgent").mockReturnValue({
        info: { id: "gemini", label: "Gemini CLI", cwd: "~/work" },
        state: "error",
        error,
        config: null,
        commands: [],
        questions: [],
        acceptsImages: false,
      })
      try {
        renderPopover("Gemini CLI", "gemini", "~/work")
        expect(screen.getAllByText(error)).toHaveLength(1)
        const warning = getHook("agent-popover-warning")
        expect(warning).toHaveTextContent(error)
        expect(screen.getAllByRole("alert")).toEqual(
          mismatch
            ? [getHook("agent-popover-version-mismatch"), warning]
            : [warning],
        )
      } finally {
        agent.mockRestore()
      }
    },
  )

  it("shows the agent and where it works, with no MCP connection fields", () => {
    // Given
    bridge.status = "connected"
    bridge.versionMismatch = null

    // When
    renderPopover("Claude Code")

    // Then the title follows the pill, while the agent starts
    expect(screen.getByText("Claude Code connecting…")).toBeVisible()
    expect(getHook("agent-popover-workspace")).toHaveTextContent(
      "/tmp/agent workspace",
    )
    expect(wordingOf(getHook("agent-popover"))).not.toMatch(NEVER_SAID)
  })

  it("asks to run the connect command again for a version update, not the MCP upgrade", () => {
    // Given
    bridge.status = "connected"
    bridge.versionMismatch = "minor"

    // When
    renderPopover("Claude Code", "claude")

    // Then
    const notice = getHook("agent-popover-version-mismatch")
    expect(notice).toHaveTextContent(
      `This console expects ${EXPECTED_MCP_VERSION}. Some tools may not work until you stop the process and restart with:`,
    )
    expect(notice).toHaveTextContent(
      `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect`,
    )
    expect(notice).not.toHaveTextContent(/upgrade|MCP server/)
  })

  it.each([
    {
      severity: "major" as const,
      label: "Claude Code",
      id: "claude",
      cwd: "/tmp/projekti-ü",
      expected: `This console expects ${EXPECTED_MCP_VERSION}. Stop the process and restart using npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect with your previous flags.`,
    },
    {
      severity: "minor" as const,
      label: "My agent",
      id: "custom-1",
      cwd: "/tmp/agent workspace",
      expected: `This console expects ${EXPECTED_MCP_VERSION}. Some tools may not work until you stop the process and restart using npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect with your previous flags.`,
    },
  ])(
    "instructs updating to the expected version on a $severity mismatch without a preset command",
    ({ severity, label, id, cwd, expected }) => {
      // Given a version mismatch where no preset restart command can be built
      bridge.status = "connected"
      bridge.versionMismatch = severity

      // When
      renderPopover(label, id, cwd)

      // Then the fallback notice names the expected version and complies with product wording
      const notice = getHook("agent-popover-version-mismatch")
      expect(notice).toHaveTextContent(expected)
      expect(wordingOf(notice)).not.toMatch(NEVER_SAID)
      expect(within(notice).queryByRole("code")).not.toBeInTheDocument()
    },
  )

  it("shows the command to connect the agent again once it is disconnected, and can still disconnect it", () => {
    // Given
    bridge.status = "disconnected"
    bridge.versionMismatch = null

    // When
    renderPopover("Claude Code", "claude")

    // Then
    expect(getHook("agent-popover-reconnect")).toHaveTextContent(
      "Start Claude Code again",
    )
    expect(getHook("agent-popover-disconnect")).toHaveTextContent("Disconnect")
  })

  it.each(["connecting", "reconnecting"] as const)(
    "allows disconnecting a paired agent while %s",
    async (status) => {
      // Given a paired chat agent that is currently connecting or reconnecting
      bridge.status = status
      bridge.versionMismatch = null
      bridge.disconnect.mockClear()
      const onClose = vi.fn()
      renderComponent(
        <ChatAgentPopover
          open
          onClose={onClose}
          agentChanges={noAgentChanges}
          agentInfo={{
            label: "Claude Code",
            id: "claude",
            cwd: "/tmp/agent workspace",
          }}
        />,
      )

      // When the user clicks Disconnect
      await userEvent.click(getHook("agent-popover-disconnect"))

      // Then the connection is torn down and the popover closes
      expect(bridge.disconnect).toHaveBeenCalledOnce()
      expect(onClose).toHaveBeenCalledOnce()
    },
  )

  it("runs the same agent again, not the default one", () => {
    // Given
    bridge.status = "disconnected"
    bridge.versionMismatch = null

    // When
    renderPopover("Codex", "codex")

    // Then
    expect(getHook("agent-popover-reconnect")).toHaveTextContent(
      `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect http://localhost:3000 --agent codex --workspace "/tmp/agent workspace"`,
    )
  })

  it("can restart from the standalone file or npx in the same workspace", async () => {
    // Given a disconnected agent whose launcher is unknown
    bridge.status = "disconnected"
    bridge.versionMismatch = null
    renderPopover("OpenCode", "opencode")
    const args =
      'connect http://localhost:3000 --agent opencode --workspace "/tmp/agent workspace"'

    // When the user chooses the downloaded file
    await userEvent.click(
      screen.getByRole("button", { name: "Show the node command" }),
    )

    // Then only the launcher changes, in both directions
    expect(screen.getByRole("code")).toHaveTextContent(
      `node mcp-server-questdb-${EXPECTED_MCP_VERSION}.mjs ${args}`,
    )
    await userEvent.click(
      screen.getByRole("button", { name: "Show the npx command" }),
    )
    expect(screen.getByRole("code")).toHaveTextContent(
      `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} ${args}`,
    )
  })

  it.each([
    `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION}`,
    `node mcp-server-questdb-${EXPECTED_MCP_VERSION}.mjs`,
  ])(
    "keeps quoted workspace spaces in both copies of the %s restart command",
    async (launcher) => {
      // Given a disconnected preset with consecutive spaces in its directory name
      const user = userEvent.setup()
      vi.stubGlobal("isSecureContext", true)
      bridge.status = "disconnected"
      bridge.versionMismatch = null
      const cwd = "/tmp/agent  workspace"
      renderPopover("Claude Code", "claude", cwd)
      if (launcher.startsWith("node ")) {
        await user.click(
          screen.getByRole("button", { name: "Show the node command" }),
        )
      }

      // When the user copies the selection and then uses the copy button
      const root = screen
        .getByRole("code")
        .querySelector<HTMLElement>("[data-command]")!
      const selection = window.getSelection()
      selection?.selectAllChildren(root)
      const selected = selection?.toString()
      const setData = vi.fn()
      fireEvent.copy(root, { clipboardData: { setData } })
      await user.click(
        screen.getByRole("button", { name: "Copy to clipboard" }),
      )

      // Then neither copy changes the workspace
      const expected = `${launcher} connect http://localhost:3000 --agent claude --workspace "${cwd}"`
      expect(selected).toBe(expected)
      expect(setData).toHaveBeenCalledWith("text/plain", expected)
      await waitFor(async () =>
        expect(await navigator.clipboard.readText()).toBe(expected),
      )
    },
  )

  it("does not offer a command that would start another agent than a custom one", () => {
    // Given an agent started with --agent-command
    bridge.status = "disconnected"
    bridge.versionMismatch = null

    // When
    renderPopover("My agent", "custom")

    // Then
    const reconnect = getHook("agent-popover-reconnect")
    expect(reconnect).toHaveTextContent(
      "To connect My agent again, run the connect command you started it with in your terminal.",
    )
    expect(reconnect).not.toHaveTextContent("npx")
  })

  it("titles a version update like the terminal mode does", () => {
    // Given
    bridge.status = "connected"
    bridge.versionMismatch = "minor"

    // When
    renderPopover("Codex", "codex")

    // Then
    const notice = getHook("agent-popover-version-mismatch")
    expect(notice).toHaveTextContent("Update recommended")
    expect(notice).toHaveTextContent(
      '--agent codex --workspace "/tmp/agent workspace"',
    )
  })

  it("takes Write away from the agent when the user saves Read", async () => {
    // Given an agent that may write
    bridge.status = "connected"
    bridge.versionMismatch = null
    bridge.permissions = { grantSchemaAccess: true, read: true, write: true }
    bridge.setPermissions.mockClear()
    const onClose = vi.fn()
    renderComponent(
      <ChatAgentPopover
        open
        onClose={onClose}
        agentChanges={noAgentChanges}
        agentInfo={{ label: "Claude Code", cwd: "/tmp/agent workspace" }}
      />,
    )

    // When
    await userEvent.click(getHook("permissions-trigger"))
    await userEvent.click(getHook("permission-level-read"))
    await userEvent.click(getHook("agent-popover-save"))

    // Then
    expect(bridge.setPermissions.mock.calls).toEqual([
      [{ grantSchemaAccess: true, read: true, write: false }],
    ])
    expect(onClose).toHaveBeenCalledOnce()
  })

  it.each([
    {
      name: "reconnect instructions",
      status: "disconnected",
      versionMismatch: null as "minor" | "major" | null,
      hook: "agent-popover-reconnect",
    },
    {
      name: "version update notice",
      status: "connected",
      versionMismatch: "minor" as "minor" | "major" | null,
      hook: "agent-popover-version-mismatch",
    },
  ])(
    "constrains and scrolls long workspace restart commands inside $name",
    ({ status, versionMismatch, hook }) => {
      // Given a paired Pi agent with a long workspace path
      bridge.status = status
      bridge.versionMismatch = versionMismatch
      const cwd =
        "/Users/questdb/Desktop/workspaces/very-long-repository-path/sub  dir"

      // When the popover renders the status band containing CopyableCommand
      renderPopover("Pi", "pi", cwd)
      const band = getHook(hook)
      const code = within(band).getByRole("code")
      const commandRow = code.parentElement!
      const textColumn = commandRow.parentElement!

      // Then the text column, command row, and code box constrain width and allow horizontal scrolling
      expect(window.getComputedStyle(textColumn).flexGrow).toBe("1")
      expect(window.getComputedStyle(textColumn).minWidth).toBe("0")
      expect(window.getComputedStyle(commandRow).minWidth).toBe("0")
      expect(window.getComputedStyle(commandRow).width).toBe("100%")
      expect(window.getComputedStyle(code).overflowX).toBe("auto")
      expect(window.getComputedStyle(code).overflowY).toBe("hidden")
      expect(window.getComputedStyle(code).minWidth).toBe("0")
    },
  )
})
