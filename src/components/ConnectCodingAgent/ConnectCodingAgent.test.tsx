// @vitest-environment jsdom
import React from "react"
import { screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../test/component"
import {
  configuredOpenAI,
  getByHook,
  modelServer,
  queryByHook,
  renderAISettings,
} from "../SetupAIAssistant/test/setupHarness"
import {
  CONNECTED_ELSEWHERE_ERROR,
  type MCPBridgeClientStatus,
} from "../../utils/mcp/MCPBridgeClient"
import { mcpClientOf, type McpClient } from "../../utils/mcp/mcpClients"
import { StoreKey } from "../../utils/localStorage/types"
import { connectCommandOf, consoleUrlOf } from "./connectCommand"
import { EXPECTED_MCP_VERSION } from "../../utils/mcp/protocolVersion"
import type { BridgeVersionMismatch } from "../../utils/mcp/protocolVersion"
import { ConnectCodingAgentDialog } from "./ConnectCodingAgentDialog"
import { AGENT_VALUE } from "./copy"
import type { PendingPairAgent } from "../../utils/mcp/mcpBridgeStorage"

// A chat agent paired in this tab whose connection is gone; null leaves the
// bridge as it is outside its provider: nothing paired.
const offlineBridge = vi.hoisted(() => ({
  pairedAgent: null as PendingPairAgent | null,
  status: null as MCPBridgeClientStatus | null,
  retryAttempt: 0,
  versionMismatch: null as BridgeVersionMismatch | null,
  lastError: null as string | null,
  mcpClient: null as McpClient | null,
}))
vi.mock("../../providers/MCPBridgeProvider", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../providers/MCPBridgeProvider")>()
  return {
    ...actual,
    useMCPBridge: () => {
      const outside = actual.useMCPBridge()
      if (!offlineBridge.pairedAgent && !offlineBridge.status) return outside
      return {
        ...outside,
        url: "ws://127.0.0.1:1",
        token: "key",
        retryAttempt: offlineBridge.retryAttempt,
        versionMismatch: offlineBridge.versionMismatch,
        lastError: offlineBridge.lastError,
        mcpClient: offlineBridge.mcpClient,
        ...(offlineBridge.status ? { status: offlineBridge.status } : {}),
        ...(offlineBridge.pairedAgent
          ? {
              status: offlineBridge.status ?? ("disconnected" as const),
              pairedAgent: offlineBridge.pairedAgent,
            }
          : {}),
      }
    },
  }
})

beforeEach(() => {
  offlineBridge.pairedAgent = null
  offlineBridge.status = null
  offlineBridge.retryAttempt = 0
  offlineBridge.versionMismatch = null
  offlineBridge.lastError = null
  offlineBridge.mcpClient = null
})

const thisConsole = () => consoleUrlOf(window.location)

describe("connecting a coding agent", () => {
  it("offers the coding agent first in the AI Assistant promo, and shows the command for this console", async () => {
    // Given
    modelServer()
    renderAISettings()
    await userEvent.click(getByHook("ai-assistant-settings-button"))
    await waitFor(() => expect(getByHook("ai-promo-modal")).toBeVisible())

    // When
    await userEvent.click(getByHook("ai-promo-connect-agent"))

    // Then
    await waitFor(() => expect(getByHook("connect-agent-dialog")).toBeVisible())
    expect(queryByHook("ai-promo-modal")).not.toBeInTheDocument()
    expect(getByHook("connect-agent-dialog")).toHaveTextContent(
      connectCommandOf(thisConsole(), "npx"),
    )

    // When the user runs the downloaded file instead, a help detail
    await userEvent.click(getByHook("connect-agent-troubles-toggle"))
    expect(getByHook("connect-agent-troubles")).toHaveTextContent(
      "Claude Code, Codex and Pi still need npm to install their adapters on first use.",
    )
    await userEvent.click(getByHook("connect-agent-channel-switch"))

    // Then
    expect(getByHook("connect-agent-dialog")).toHaveTextContent(
      connectCommandOf(thisConsole(), "standalone"),
    )

    // When the user clicks outside the dialog
    await userEvent.click(getByHook("connect-agent-overlay"))

    // Then it closes
    await waitFor(() =>
      expect(queryByHook("connect-agent-dialog")).not.toBeInTheDocument(),
    )
  })

  it("invites an API key user to connect a coding agent from the model picker, until dismissed", async () => {
    // Given an assistant set up with an API key, and no coding agent
    modelServer()
    renderAISettings(undefined, configuredOpenAI)
    await userEvent.click(getByHook("chat-model-picker"))

    // When
    await userEvent.click(getByHook("chat-model-picker-agent-connect"))

    // Then the setup opens, and the picker closes
    await waitFor(() => expect(getByHook("connect-agent-dialog")).toBeVisible())
    expect(queryByHook("chat-model-picker-menu")).not.toBeInTheDocument()

    // When the user closes the setup and dismisses the invite
    await userEvent.click(getByHook("connect-agent-close"))
    await userEvent.click(getByHook("chat-model-picker"))
    await userEvent.click(getByHook("chat-model-picker-agent-dismiss"))

    // Then it is gone, also the next time the picker opens
    expect(
      queryByHook("chat-model-picker-agent-invite"),
    ).not.toBeInTheDocument()
    await userEvent.keyboard("{Escape}")
    await userEvent.click(getByHook("chat-model-picker"))
    expect(
      queryByHook("chat-model-picker-agent-invite"),
    ).not.toBeInTheDocument()
    expect(localStorage.getItem(StoreKey.LOCAL_AGENT_INVITE_DISMISSED)).toBe(
      "true",
    )
    expect(screen.getByRole("listbox", { name: "Models" })).toBeVisible()
  })

  it("lets an offline user switch to connecting a different agent and describes the dialog", async () => {
    // Given an offline paired Claude Code agent
    offlineBridge.pairedAgent = {
      id: "claude",
      label: "Claude Code",
      cwd: "/tmp/agent workspace",
    }
    const onOpenChange = vi.fn()
    renderComponent(
      <ConnectCodingAgentDialog
        open
        onOpenChange={onOpenChange}
        chatAgent={null}
      />,
    )

    // Then the dialog exposes an accessible description and the restart command
    const dialog = screen.getByRole("alertdialog")
    expect(dialog).toHaveAccessibleDescription(
      /Claude Code is no longer connected/,
    )
    expect(within(dialog).getByRole("code").textContent).toContain(
      '--agent claude --workspace "/tmp/agent workspace"',
    )

    // When the user chooses to connect a different agent
    await userEvent.click(getByHook("connect-agent-different"))

    // Then the dialog switches to the generic connect command and description
    expect(dialog).toHaveAccessibleDescription(AGENT_VALUE)
    expect(within(dialog).getByRole("code").textContent).toBe(
      connectCommandOf(thisConsole(), "npx"),
    )
  })

  it("offers another try, or a different agent, when another browser tab has the chat agent", async () => {
    // Given a duplicated tab whose agent stays connected to the first one
    offlineBridge.status = "disconnected"
    offlineBridge.lastError = CONNECTED_ELSEWHERE_ERROR
    offlineBridge.pairedAgent = {
      id: "claude",
      label: "Claude Code",
      cwd: "/tmp",
    }
    renderComponent(
      <ConnectCodingAgentDialog open onOpenChange={vi.fn()} chatAgent={null} />,
    )

    // Then nothing asks to start an agent
    const dialog = screen.getByRole("alertdialog")
    const buttons = () =>
      within(dialog)
        .getAllByRole("button")
        .map((button) => button.textContent)
    const expectStatus = () => {
      expect(dialog).toHaveAccessibleName("Claude Code in another tab")
      expect(dialog).toHaveAccessibleDescription(
        "Claude Code is connected in another browser tab. Disconnect it there, then connect it here.",
      )
      expect(within(dialog).queryByRole("code")).not.toBeInTheDocument()
      expect(buttons()).toEqual([
        "Try again",
        "Connect a different agent",
        "Close",
      ])
    }
    expectStatus()

    // When the user wants a different one
    await userEvent.click(getByHook("connect-agent-different"))

    // Then the command asks which one, and nothing says to start this one again
    expect(dialog).toHaveAccessibleName("Use your agent in the AI Assistant")
    expect(dialog).toHaveAccessibleDescription(AGENT_VALUE)
    expect(within(dialog).getByRole("code").textContent).toBe(
      connectCommandOf(thisConsole(), "npx"),
    )
    expect(dialog).not.toHaveTextContent(/again/)

    // When the user goes back
    await userEvent.click(
      screen.getByRole("button", { name: "Back to Claude Code" }),
    )
    expectStatus()
  })

  it("shows the command to chat with a connected terminal agent", () => {
    // Given
    const client = mcpClientOf("claude-code")
    offlineBridge.mcpClient = client
    offlineBridge.status = "connected"

    // When
    renderComponent(
      <ConnectCodingAgentDialog
        open
        onOpenChange={vi.fn()}
        chatAgent={client?.chatAgent ?? null}
      />,
    )

    // Then
    const dialog = screen.getByRole("alertdialog")
    expect(dialog).toHaveAccessibleName("Use Claude Code in the AI Assistant")
    expect(dialog).toHaveAccessibleDescription(
      "Claude Code is connected from your terminal. To chat here, start Claude Code with this command.",
    )
    expect(within(dialog).getByRole("code").textContent).toBe(
      connectCommandOf(thisConsole(), "npx", "claude"),
    )
  })

  it("asks for no command while the chat agent connects again and avoids duplicating chatLede", () => {
    // Given "Try again" is connecting
    offlineBridge.status = "connecting"
    offlineBridge.pairedAgent = {
      id: "claude",
      label: "Claude Code",
      cwd: "/tmp",
    }

    // When rendered while connecting
    const { rerender } = renderComponent(
      <ConnectCodingAgentDialog open onOpenChange={vi.fn()} chatAgent={null} />,
    )

    // Then chatLede appears once in the hero while the status row shows concise progress
    const dialog = screen.getByRole("alertdialog")
    expect(dialog).toHaveAccessibleName("Claude Code connecting…")
    expect(dialog).toHaveAccessibleDescription(
      "Connecting to Claude Code on your computer.",
    )
    expect(
      within(dialog).getAllByText(
        "Connecting to Claude Code on your computer.",
      ),
    ).toHaveLength(1)
    expect(within(dialog).queryByRole("code")).not.toBeInTheDocument()
    expect(getByHook("connect-agent-connecting")).toHaveTextContent(
      "Connecting…",
    )
    expect(getByHook("connect-agent-disconnect")).toBeVisible()

    // When reconnecting on retry 2
    offlineBridge.status = "reconnecting"
    offlineBridge.retryAttempt = 2
    rerender(
      <ConnectCodingAgentDialog open onOpenChange={vi.fn()} chatAgent={null} />,
    )

    // Then the status row shows the retry count
    expect(getByHook("connect-agent-connecting")).toHaveTextContent(
      "Retry 2 of 5",
    )
  })

  it("hides the ModelPicker connect invite while a paired chat agent is reconnecting", async () => {
    // Given an API model configured alongside a reconnecting paired chat agent
    modelServer()
    offlineBridge.status = "reconnecting"
    offlineBridge.pairedAgent = {
      id: "claude",
      label: "Claude Code",
      cwd: "/tmp/work",
    }
    renderAISettings(undefined, configuredOpenAI)

    // When opening the model picker
    await userEvent.click(getByHook("chat-model-picker"))

    // Then the connect invite is hidden so users cannot open a dead-end dialog
    expect(
      queryByHook("chat-model-picker-agent-invite"),
    ).not.toBeInTheDocument()
  })

  it("auto-closes when a chat agent connects while open, but stays open on terminal MCP reconnect", () => {
    // Given the dialog is open while disconnected
    offlineBridge.status = "disconnected"
    const onOpenChange = vi.fn()
    const { rerender } = renderComponent(
      <ConnectCodingAgentDialog
        open
        onOpenChange={onOpenChange}
        chatAgent={null}
      />,
    )
    expect(onOpenChange).not.toHaveBeenCalled()

    // When a terminal-only MCP bridge reconnects without a chat agent
    offlineBridge.status = "reconnecting"
    rerender(
      <ConnectCodingAgentDialog
        open
        onOpenChange={onOpenChange}
        chatAgent={null}
      />,
    )
    offlineBridge.status = "connected"
    rerender(
      <ConnectCodingAgentDialog
        open
        onOpenChange={onOpenChange}
        chatAgent={null}
      />,
    )

    // Then the dialog stays open
    expect(onOpenChange).not.toHaveBeenCalled()

    // When a chat agent connects
    offlineBridge.pairedAgent = {
      id: "claude",
      label: "Claude Code",
      cwd: "/tmp/work",
    }
    rerender(
      <ConnectCodingAgentDialog
        open
        onOpenChange={onOpenChange}
        chatAgent={null}
      />,
    )

    // Then the dialog closes automatically
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it.each([
    {
      name: "preset agent",
      agent: { id: "claude", label: "Claude Code", cwd: "/tmp/work" },
      expectedText: `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION}`,
    },
    {
      name: "custom agent",
      agent: { id: "custom-1", label: "Custom Agent", cwd: "/tmp/work" },
      expectedText: "previous flags",
    },
    {
      name: "unconfirmed link matching preset label",
      agent: { label: "Codex", cwd: "/tmp/work" },
      expectedText: "previous flags",
    },
    {
      name: "unconfirmed Grok Build link",
      agent: { label: "Grok Build", cwd: "/tmp/work" },
      expectedText: "previous flags",
    },
  ])(
    "shows AgentUpgradeNotice and update heading on major version mismatch ($name)",
    ({ agent, expectedText }) => {
      // Given a paired chat agent rejected with a major version mismatch
      offlineBridge.status = "disconnected"
      offlineBridge.versionMismatch = "major"
      offlineBridge.pairedAgent = agent

      // When the dialog opens
      renderComponent(
        <ConnectCodingAgentDialog
          open
          onOpenChange={vi.fn()}
          chatAgent={null}
        />,
      )

      // Then the dialog uses the update title and shared major upgrade notice
      const dialog = screen.getByRole("alertdialog")
      expect(dialog).toHaveAccessibleName(`${agent.label} needs an update`)
      const notice = getByHook("connect-agent-version-mismatch")
      expect(notice).toHaveTextContent("Update required")
      expect(notice).toHaveTextContent(EXPECTED_MCP_VERSION)
      expect(notice).toHaveTextContent("Stop the process")
      expect(notice).toHaveTextContent(expectedText)
    },
  )

  it("lets preset major-mismatch users switch to the standalone node command from Having trouble", async () => {
    // Given a paired preset chat agent rejected with a major version mismatch
    offlineBridge.status = "disconnected"
    offlineBridge.versionMismatch = "major"
    offlineBridge.pairedAgent = {
      id: "claude",
      label: "Claude Code",
      cwd: "/tmp/work",
    }
    renderComponent(
      <ConnectCodingAgentDialog open onOpenChange={vi.fn()} chatAgent={null} />,
    )

    // When opening Having trouble and toggling to the standalone node command
    await userEvent.click(getByHook("connect-agent-troubles-toggle"))
    await userEvent.click(getByHook("connect-agent-channel-switch"))

    // Then the upgrade notice switches to the standalone node command with agent and workspace preserved
    expect(getByHook("connect-agent-version-mismatch")).toHaveTextContent(
      `node mcp-server-questdb-${EXPECTED_MCP_VERSION}.mjs connect ${thisConsole()} --agent claude --workspace "/tmp/work"`,
    )
  })

  it("lets fallback major-mismatch users switch between npx and standalone node from Having trouble", async () => {
    // Given a custom paired agent rejected with a major version mismatch (fallback notice without preset command)
    offlineBridge.status = "disconnected"
    offlineBridge.versionMismatch = "major"
    offlineBridge.pairedAgent = {
      id: "custom-1",
      label: "Custom Agent",
      cwd: "/tmp/work",
    }
    renderComponent(
      <ConnectCodingAgentDialog open onOpenChange={vi.fn()} chatAgent={null} />,
    )

    // When opening Having trouble and toggling between standalone node and npx
    await userEvent.click(getByHook("connect-agent-troubles-toggle"))
    await userEvent.click(getByHook("connect-agent-channel-switch"))

    // Then the fallback notice updates to the standalone node command
    expect(getByHook("connect-agent-version-mismatch")).toHaveTextContent(
      `node mcp-server-questdb-${EXPECTED_MCP_VERSION}.mjs connect`,
    )

    // When toggling back to npx
    await userEvent.click(getByHook("connect-agent-channel-switch"))

    // Then the fallback notice switches back to npx
    expect(getByHook("connect-agent-version-mismatch")).toHaveTextContent(
      `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect`,
    )
  })
})
