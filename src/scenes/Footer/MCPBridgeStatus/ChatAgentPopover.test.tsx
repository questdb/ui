// @vitest-environment jsdom
import React from "react"
import { screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { getHook, queryHook, renderComponent } from "../../../test/component"
import { EXPECTED_MCP_VERSION } from "../../../utils/mcp/protocolVersion"
import { CONNECTED_ELSEWHERE_ERROR } from "../../../utils/mcp/MCPBridgeClient"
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
  retry: vi.fn(),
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
    retry: bridge.retry,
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

  it("shows a live connecting and retry progress row while connecting or reconnecting", () => {
    // Given a paired chat agent in the initial connecting state
    bridge.status = "connecting"
    bridge.versionMismatch = null
    bridge.retryAttempt = 0
    try {
      const { rerender } = renderComponent(
        <ChatAgentPopover
          open
          onClose={vi.fn()}
          agentChanges={noAgentChanges}
          agentInfo={{
            label: "Claude Code",
            id: "claude",
            cwd: "/tmp/agent workspace",
          }}
        />,
      )

      // Then the status live region shows Connecting…
      const connecting = getHook("agent-popover-connecting")
      expect(connecting).toHaveAttribute("role", "status")
      expect(connecting).toHaveAttribute("aria-live", "polite")
      expect(getHook("agent-popover-retries")).toHaveTextContent("Connecting…")

      // When the bridge enters reconnecting on retry 2
      bridge.status = "reconnecting"
      bridge.retryAttempt = 2
      rerender(
        <ChatAgentPopover
          open
          onClose={vi.fn()}
          agentChanges={noAgentChanges}
          agentInfo={{
            label: "Claude Code",
            id: "claude",
            cwd: "/tmp/agent workspace",
          }}
        />,
      )

      // Then the live region shows Retry 2 of 5
      expect(getHook("agent-popover-retries")).toHaveTextContent("Retry 2 of 5")
    } finally {
      bridge.status = "connected"
      bridge.retryAttempt = 0
    }
  })

  it("hides Start again when an agent error requires restarting connect", () => {
    // Given a connected agent whose error requires restarting the connect command
    bridge.status = "connected"
    bridge.versionMismatch = null
    const error =
      "Check your Google AI Studio API key in GEMINI_API_KEY, then restart the connect command."
    let needsConnectRestart = true
    const agentSpy = vi
      .spyOn(localAgent, "useLocalAgent")
      .mockImplementation(() => ({
        info: { id: "antigravity", label: "Antigravity", cwd: "~/work" },
        state: "error",
        error,
        needsConnectRestart,
        config: null,
        commands: [],
        questions: [],
        acceptsImages: false,
      }))
    const channelSpy = vi
      .spyOn(localAgent, "useLocalAgentChannel")
      .mockReturnValue({
        restart: vi.fn(),
      } as unknown as ReturnType<typeof localAgent.useLocalAgentChannel>)
    try {
      // When rendered with needsConnectRestart: true
      const { rerender } = renderComponent(
        <ChatAgentPopover
          open
          onClose={vi.fn()}
          agentChanges={noAgentChanges}
          agentInfo={{
            label: "Antigravity",
            id: "antigravity",
            cwd: "~/work",
          }}
        />,
      )

      // Then the warning shows the error text without a Start again button
      expect(getHook("agent-popover-warning")).toHaveTextContent(error)
      expect(
        screen.queryByRole("button", { name: "Start again" }),
      ).not.toBeInTheDocument()

      // When the error is recoverable in-process
      needsConnectRestart = false
      rerender(
        <ChatAgentPopover
          open
          onClose={vi.fn()}
          agentChanges={noAgentChanges}
          agentInfo={{
            label: "Antigravity",
            id: "antigravity",
            cwd: "~/work",
          }}
        />,
      )

      // Then Start again renders
      expect(screen.getByRole("button", { name: "Start again" })).toBeVisible()
    } finally {
      agentSpy.mockRestore()
      channelSpy.mockRestore()
    }
  })

  it("promotes Try again to the footer primary button without an empty info band when connected in another tab", async () => {
    // Given a paired chat agent that is currently connected in another browser tab
    bridge.status = "disconnected"
    bridge.versionMismatch = null
    bridge.lastError = CONNECTED_ELSEWHERE_ERROR
    bridge.permissions = { grantSchemaAccess: true, read: true, write: true }
    bridge.setPermissions.mockClear()
    bridge.retry.mockClear()
    try {
      renderPopover("Claude Code", "claude")

      // Then no empty reconnect info band renders and footer offers Try again instead of Save
      expect(queryHook("agent-popover-reconnect")).not.toBeInTheDocument()
      expect(queryHook("agent-popover-save")).not.toBeInTheDocument()
      expect(getHook("agent-popover-retry")).toHaveTextContent("Try again")

      // When the user lowers permissions to Read and clicks Try again
      await userEvent.click(getHook("permissions-trigger"))
      await userEvent.click(getHook("permission-level-read"))
      await userEvent.click(getHook("agent-popover-retry"))

      // Then dirty permissions commit before reconnecting
      expect(bridge.setPermissions).toHaveBeenCalledWith({
        grantSchemaAccess: true,
        read: true,
        write: false,
      })
      expect(bridge.retry).toHaveBeenCalledOnce()
    } finally {
      bridge.status = "connected"
      bridge.lastError = null
      bridge.permissions = { grantSchemaAccess: true, read: true, write: false }
    }
  })
})
