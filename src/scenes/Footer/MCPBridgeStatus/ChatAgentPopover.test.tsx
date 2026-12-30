// @vitest-environment jsdom
import React from "react"
import { screen, within } from "@testing-library/react"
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
  lastError: null as string | null,
  retryAttempt: 0,
  permissions: { grantSchemaAccess: true, read: true, write: false },
  setPermissions: vi.fn(),
  disconnect: vi.fn(),
}))

vi.mock("../../../modules/ConsoleEventTracker", () => ({ trackEvent: vi.fn() }))
vi.mock("../../../providers/MCPBridgeProvider", () => ({
  useMCPBridge: () => ({
    status: bridge.status,
    versionMismatch: bridge.versionMismatch,
    lastError: bridge.lastError,
    retryAttempt: bridge.retryAttempt,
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
    expect(notice).toHaveTextContent("Update recommended")
    expect(notice).toHaveTextContent(
      `This console expects ${EXPECTED_MCP_VERSION}. Some tools may not work until you stop the process and restart with:`,
    )
    expect(within(notice).getByRole("code").textContent).toBe(
      `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect http://localhost:3000 --agent claude --workspace "/tmp/agent workspace"`,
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
    async ({ severity, label, id, cwd, expected }) => {
      // Given a version mismatch where no preset restart command can be built
      bridge.status = "connected"
      bridge.versionMismatch = severity

      // When
      renderPopover(label, id, cwd)

      // Then the fallback notice names the expected version, complies with product wording, and toggles standalone node copy
      const notice = getHook("agent-popover-version-mismatch")
      expect(notice).toHaveTextContent(expected)
      expect(wordingOf(notice)).not.toMatch(NEVER_SAID)
      expect(within(notice).queryByRole("code")).not.toBeInTheDocument()
      await userEvent.click(
        within(notice).getByRole("button", { name: "Show the node command" }),
      )
      expect(notice).toHaveTextContent(
        `node mcp-server-questdb-${EXPECTED_MCP_VERSION}.mjs connect with your previous flags.`,
      )
    },
  )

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

  it("shows only the reconnect row on ordinary disconnect without lastError, and adds the error row for distinct lastError", () => {
    // Given an ordinary disconnect after exhausted reconnect retries with no distinct error message
    bridge.status = "disconnected"
    bridge.versionMismatch = null
    bridge.lastError = null
    bridge.retryAttempt = 6
    try {
      // When rendered
      const { rerender } = renderComponent(
        <ChatAgentPopover
          open
          onClose={vi.fn()}
          agentChanges={noAgentChanges}
          agentInfo={{
            label: "Codex",
            id: "codex",
            cwd: "/tmp/agent workspace",
          }}
        />,
      )

      // Then the reconnect row renders without a duplicate danger banner
      expect(getHook("agent-popover-reconnect")).toBeVisible()
      expect(
        screen.queryByText("Could not connect to Codex"),
      ).not.toBeInTheDocument()

      // When a distinct connection error exists
      bridge.lastError = "Authentication rejected."
      rerender(
        <ChatAgentPopover
          open
          onClose={vi.fn()}
          agentChanges={noAgentChanges}
          agentInfo={{
            label: "Codex",
            id: "codex",
            cwd: "/tmp/agent workspace",
          }}
        />,
      )

      // Then the distinct error banner is shown alongside reconnect guidance
      expect(getHook("agent-popover-connection-error")).toHaveTextContent(
        "Authentication rejected.",
      )
    } finally {
      bridge.lastError = null
      bridge.retryAttempt = 0
    }
  })
})
