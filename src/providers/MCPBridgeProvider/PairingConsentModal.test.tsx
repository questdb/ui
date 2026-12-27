// @vitest-environment jsdom
import React from "react"
import { act, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { Provider } from "react-redux"
import { createStore } from "redux"
import {
  findHook,
  getHook,
  queryHook,
  renderComponent,
} from "../../test/component"
import { LocalStorageProvider } from "../LocalStorageProvider"
import { AIConversationProvider } from "../AIConversationProvider"
import { MCPBridgeProvider, contractFromAgent, evaluateHelloAck } from "./index"
import { PairingConsentModal } from "./PairingConsentModal"
import { NEVER_SAID, wordingOf } from "../../test/wording"
import { EXPECTED_MCP_VERSION } from "../../utils/mcp/protocolVersion"
import { getLocalAgentChannel } from "../../utils/localAgent/localAgentChannel"
import { readPendingPair } from "../../utils/mcp/mcpBridgeStorage"
import rootReducer from "../../store/reducers"
import {
  installFakeWebSocket,
  TEST_BRIDGE_TOKEN,
  TEST_BRIDGE_URL,
  type BridgeTestWindow,
} from "../../../test/e2e/utils/mcpFakeWebSocket"

const win = window as unknown as BridgeTestWindow

const PERMISSIONS = { grantSchemaAccess: true, read: true, write: false }

const renderConsent = (
  agent?: { label: string; cwd: string },
  mcpClient?: string,
  onCancel = vi.fn(),
  isConnecting = false,
) =>
  renderComponent(
    <PairingConsentModal
      pending={{
        url: "ws://127.0.0.1:52253",
        token: "pairing-token",
        agent,
        mcpClient,
      }}
      isConnecting={isConnecting}
      succeeded={false}
      retryAttempt={0}
      error={null}
      versionMismatch={null}
      permissions={PERMISSIONS}
      onConnect={vi.fn()}
      onCancel={onCancel}
    />,
  )

describe("PairingConsentModal", () => {
  it("keeps an agent startup error below the version warning after pairing and allows retry", async () => {
    const retry = vi.fn()
    renderComponent(
      <PairingConsentModal
        pending={{
          url: "ws://localhost:1234",
          token: "pairing-token",
          agent: { label: "Gemini CLI", cwd: "~/work" },
        }}
        isConnecting={false}
        succeeded
        retryAttempt={0}
        error={null}
        versionMismatch="minor"
        agentWarning="Open Gemini CLI in your terminal and sign in, then try again."
        onRestartAgent={retry}
        permissions={PERMISSIONS}
        onConnect={vi.fn()}
        onCancel={vi.fn()}
      />,
    )
    expect(
      screen.getByRole("heading", { name: "Gemini CLI unavailable" }),
    ).toBeVisible()
    expect(screen.getAllByRole("alert")).toEqual([
      getHook("mcp-pair-consent-version-mismatch"),
      getHook("mcp-pair-consent-agent-error"),
    ])
    await userEvent.click(screen.getByRole("button", { name: "Try again" }))
    expect(retry).toHaveBeenCalledOnce()
  })

  it("asks to connect a coding agent with where it works, and keeps the connection details folded", async () => {
    // Given
    renderConsent({
      label: "Claude Code",
      cwd: "~/.questdb/mcp-server/workspace",
    })

    // Then
    expect(
      screen.getByRole("heading", { name: "Connect Claude Code?" }),
    ).toBeVisible()
    expect(
      screen.getByText(
        "It works in the AI Assistant: analyze your data, monitor your instance and build dashboards.",
      ),
    ).toBeVisible()
    expect(
      getHook("mcp-pair-consent-workspace").parentElement,
    ).toHaveTextContent("Workspace~/.questdb/mcp-server/workspace")
    expect(
      screen.getByText(/without asking for confirmation/),
    ).toHaveTextContent("The permissions below apply only to QuestDB tools.")
    expect(queryHook("mcp-pair-consent-ws")).not.toBeInTheDocument()
    expect(screen.queryByText(/On this computer only/)).not.toBeInTheDocument()

    // When
    await userEvent.click(getHook("mcp-pair-consent-details"))

    // Then
    expect(getHook("mcp-pair-consent-ws")).toHaveTextContent(
      "ws://127.0.0.1:52253",
    )
    expect(getHook("mcp-pair-consent-token")).toHaveTextContent("pairing-token")
  })

  it("names the coding agent that works from the terminal, and keeps the connection details folded", async () => {
    // Given
    renderConsent(undefined, "codex-mcp-client")

    // Then
    expect(
      screen.getByRole("heading", { name: "Connect Codex?" }),
    ).toBeVisible()
    expect(
      screen.getByText(
        "It works from your terminal and can read and edit notebooks, run SQL and inspect schemas.",
      ),
    ).toBeVisible()
    expect(screen.queryByText(/On this computer only/)).not.toBeInTheDocument()
    expect(queryHook("mcp-pair-consent-ws")).not.toBeInTheDocument()

    // When
    await userEvent.click(getHook("mcp-pair-consent-details"))

    // Then
    expect(getHook("mcp-pair-consent-ws").previousSibling).toHaveTextContent(
      "Address:",
    )
    expect(getHook("mcp-pair-consent-token").previousSibling).toHaveTextContent(
      "Key:",
    )
    expect(screen.getByText(/On this computer only/)).toBeVisible()
  })

  it("says your agent when it does not know the agent, and never MCP", () => {
    // Given
    const { container } = renderConsent(undefined, "some-new-agent")

    // Then
    expect(
      screen.getByRole("heading", { name: "Connect your agent?" }),
    ).toBeVisible()
    expect(wordingOf(container.ownerDocument.body)).not.toMatch(NEVER_SAID)
  })

  it("cancels on a click outside, except while connecting", async () => {
    // Given
    const onCancel = vi.fn()
    const { unmount } = renderConsent(undefined, "claude-code", onCancel)

    // When
    await userEvent.click(getHook("mcp-pair-consent-overlay"))

    // Then
    expect(onCancel).toHaveBeenCalledTimes(1)

    // When Escape is pressed while idle
    await userEvent.keyboard("{Escape}")

    // Then it also cancels
    expect(onCancel).toHaveBeenCalledTimes(2)

    // Given a dialog that is connecting
    unmount()
    const whileConnecting = vi.fn()
    renderConsent(undefined, "claude-code", whileConnecting, true)

    // When
    await userEvent.click(getHook("mcp-pair-consent-overlay"))
    await userEvent.keyboard("{Escape}")

    // Then
    expect(whileConnecting).not.toHaveBeenCalled()
  })

  it.each([
    {
      kind: "custom",
      id: "custom-924a50e9d72a4376",
      expectsPresetCommand: false,
    },
    {
      kind: "built-in preset",
      id: "claude",
      expectsPresetCommand: true,
    },
  ])(
    "uses the confirmed $kind agentId from hello_ack on a minor version mismatch",
    async ({ id, expectsPresetCommand }) => {
      // Given a pairing link naming "Claude Code" without an agent id
      const [major, minor, patch] = EXPECTED_MCP_VERSION.split(".").map(Number)
      const driftedVersion = `${major}.${minor}.${patch + 1}`
      const original = window.WebSocket
      installFakeWebSocket(window)
      const transport = window.WebSocket
      window.WebSocket = original
      vi.stubGlobal("WebSocket", transport)
      history.replaceState(
        null,
        "",
        `/?mcp-pair=1&mcp-ws=${encodeURIComponent(TEST_BRIDGE_URL)}&mcp-token=${TEST_BRIDGE_TOKEN}&mcp-agent=${encodeURIComponent("Claude Code")}&mcp-agent-cwd=${encodeURIComponent("/tmp/link-workspace")}`,
      )
      renderComponent(
        <Provider store={createStore(rootReducer)}>
          <LocalStorageProvider>
            <AIConversationProvider>
              <MCPBridgeProvider>{null}</MCPBridgeProvider>
            </AIConversationProvider>
          </LocalStorageProvider>
        </Provider>,
      )

      // When the user connects and hello_ack reports a minor mismatch with a different workspace
      await userEvent.click(await findHook("mcp-pair-consent-connect"))
      await waitFor(() =>
        expect(win.__mcpFakeWS.framesOfType("hello")).toHaveLength(1),
      )
      act(() =>
        win.__mcpFakeWS.helloAck({
          v: driftedVersion,
          agent: {
            id,
            label: "Claude Code",
            cwd: "/tmp/my-workspace",
          },
        }),
      )

      // Then activation and upgrade guidance are held until the user re-consents to the new workspace
      expect(getLocalAgentChannel()).toBeNull()
      expect(queryHook("mcp-pair-consent-version-mismatch")).toBeNull()
      expect(getHook("mcp-pair-consent-workspace")).toHaveTextContent(
        "/tmp/my-workspace",
      )
      await userEvent.click(await findHook("mcp-pair-consent-connect"))

      // And once confirmed, custom agents get generic restart guidance while presets get their --agent command
      const notice = await findHook("mcp-pair-consent-version-mismatch")
      if (expectsPresetCommand) {
        expect(within(notice).getByRole("code")).toHaveTextContent(
          `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect http://localhost:3000 --agent claude --workspace "/tmp/my-workspace"`,
        )
      } else {
        expect(notice).toHaveTextContent(
          `This console expects ${EXPECTED_MCP_VERSION}. Some tools may not work until you stop the process and restart using npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect with your previous flags.`,
        )
        expect(wordingOf(notice)).not.toMatch(NEVER_SAID)
        expect(notice).not.toHaveTextContent("--agent claude")
        expect(within(notice).queryByRole("code")).not.toBeInTheDocument()
      }
    },
  )

  it("requires re-consent when a chat deep-link omits the workspace path", async () => {
    // Given a chat deep-link with mcp-agent but no mcp-agent-cwd
    const original = window.WebSocket
    installFakeWebSocket(window)
    const transport = window.WebSocket
    window.WebSocket = original
    vi.stubGlobal("WebSocket", transport)
    history.replaceState(
      null,
      "",
      `/?mcp-pair=1&mcp-ws=${encodeURIComponent(TEST_BRIDGE_URL)}&mcp-token=${TEST_BRIDGE_TOKEN}&mcp-agent=${encodeURIComponent("Claude Code")}`,
    )
    renderComponent(
      <Provider store={createStore(rootReducer)}>
        <LocalStorageProvider>
          <AIConversationProvider>
            <MCPBridgeProvider>{null}</MCPBridgeProvider>
          </AIConversationProvider>
        </LocalStorageProvider>
      </Provider>,
    )

    // When the user accepts the link and hello_ack reveals the real workspace
    expect(queryHook("mcp-pair-consent-workspace")).not.toBeInTheDocument()
    await userEvent.click(await findHook("mcp-pair-consent-connect"))
    await waitFor(() =>
      expect(win.__mcpFakeWS.framesOfType("hello")).toHaveLength(1),
    )
    act(() =>
      win.__mcpFakeWS.helloAck({
        agent: { id: "claude", label: "Claude Code", cwd: "/tmp/real-dir" },
      }),
    )

    // Then activation and persistence wait until the workspace is shown and confirmed
    expect(getLocalAgentChannel()).toBeNull()
    expect(readPendingPair()?.consented).toBeUndefined()
    expect(getHook("mcp-pair-consent-workspace")).toHaveTextContent(
      "/tmp/real-dir",
    )
    expect(screen.getByText(/without asking for confirmation/)).toBeVisible()

    // When the user confirms the workspace
    await userEvent.click(getHook("mcp-pair-consent-connect"))

    // Then the local agent activates and persists the consented workspace
    expect(getLocalAgentChannel()?.info).toEqual({
      id: "claude",
      label: "Claude Code",
      cwd: "/tmp/real-dir",
    })
    expect(readPendingPair()).toMatchObject({
      consented: true,
      agent: { id: "claude", label: "Claude Code", cwd: "/tmp/real-dir" },
    })
  })
})

it("keeps showing how to update an outdated agent after the user stopped it", async () => {
  // Given a connected agent whose dialog asks to stop it and start it again
  const original = window.WebSocket
  installFakeWebSocket(window)
  const transport = window.WebSocket
  window.WebSocket = original
  vi.stubGlobal("WebSocket", transport)
  const [major, minor, patch] = EXPECTED_MCP_VERSION.split(".").map(Number)
  const agent = { id: "claude", label: "Claude Code", cwd: "/tmp/work" }
  history.replaceState(
    null,
    "",
    `/?mcp-pair=1&mcp-ws=${encodeURIComponent(TEST_BRIDGE_URL)}&mcp-token=${TEST_BRIDGE_TOKEN}&mcp-agent=${encodeURIComponent(agent.label)}&mcp-agent-cwd=${encodeURIComponent(agent.cwd)}`,
  )
  renderComponent(
    <Provider store={createStore(rootReducer)}>
      <LocalStorageProvider>
        <AIConversationProvider>
          <MCPBridgeProvider>{null}</MCPBridgeProvider>
        </AIConversationProvider>
      </LocalStorageProvider>
    </Provider>,
  )
  await userEvent.click(await findHook("mcp-pair-consent-connect"))
  await waitFor(() =>
    expect(win.__mcpFakeWS.framesOfType("hello")).toHaveLength(1),
  )
  act(() =>
    win.__mcpFakeWS.helloAck({ v: `${major}.${minor}.${patch + 1}`, agent }),
  )
  await findHook("mcp-pair-consent-version-mismatch")

  // When the user stops it, and the console gives up reaching it
  vi.useFakeTimers()
  vi.stubGlobal(
    "WebSocket",
    class {
      constructor() {
        throw new Error("The connection was refused.")
      }
    },
  )
  act(() => win.__mcpFakeWS.close())
  await act(() => vi.advanceTimersByTimeAsync(120_000))
  vi.useRealTimers()

  // Then the dialog says so with the command, and does not ask to connect
  expect(
    screen.getByRole("heading", { name: "Claude Code disconnected" }),
  ).toBeVisible()
  expect(
    within(getHook("mcp-pair-consent-version-mismatch")).getByRole("code"),
  ).toHaveTextContent("connect")
  expect(queryHook("mcp-pair-consent-error")).not.toBeInTheDocument()
  expect(queryHook("mcp-pair-consent-connect")).not.toBeInTheDocument()

  // And closing it keeps the agent the user approved
  await userEvent.click(screen.getByRole("button", { name: "Dismiss" }))
  await waitFor(() =>
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument(),
  )
  expect(readPendingPair()).toMatchObject({ consented: true, agent })
})

describe("evaluateHelloAck consent contract", () => {
  const claude = { id: "claude", label: "Claude Code", cwd: "/tmp/work" }

  it.each([
    {
      name: "accepts MCP-only ack for MCP contract",
      contract: contractFromAgent(undefined),
      ackAgent: undefined,
      expected: { kind: "accept_mcp" },
    },
    {
      name: "requires re-consent when MCP contract receives chat agent",
      contract: contractFromAgent(undefined),
      ackAgent: claude,
      expected: { kind: "require_reconsent", agent: claude },
    },
    {
      name: "rejects downgrade when chat contract receives empty ack",
      contract: contractFromAgent({ label: "Claude Code", cwd: "/tmp/work" }),
      ackAgent: undefined,
      expected: { kind: "reject_downgrade" },
    },
    {
      name: "accepts chat link whose cwd matches",
      contract: contractFromAgent({ label: "Claude Code", cwd: "/tmp/work" }),
      ackAgent: claude,
      expected: {
        kind: "accept_chat",
        nextContract: { mode: "chat", id: "claude", cwd: "/tmp/work" },
      },
    },
    {
      name: "requires re-consent when chat link omits cwd",
      contract: contractFromAgent({ label: "Claude Code", cwd: "" }),
      ackAgent: claude,
      expected: { kind: "require_reconsent", agent: claude },
    },
    {
      name: "requires re-consent when chat link cwd differs",
      contract: contractFromAgent({ label: "Claude Code", cwd: "/tmp/other" }),
      ackAgent: claude,
      expected: { kind: "require_reconsent", agent: claude },
    },
    {
      name: "requires re-consent when previously confirmed agent id differs",
      contract: contractFromAgent({
        id: "codex",
        label: "Codex",
        cwd: "/tmp/work",
      }),
      ackAgent: claude,
      expected: { kind: "require_reconsent", agent: claude },
    },
    {
      name: "accepts reconnect when previously confirmed id and cwd match",
      contract: contractFromAgent(claude),
      ackAgent: claude,
      expected: {
        kind: "accept_chat",
        nextContract: { mode: "chat", id: "claude", cwd: "/tmp/work" },
      },
    },
  ])("$name", ({ contract, ackAgent, expected }) => {
    // Given a connection consent contract and normalized hello_ack.agent
    // When evaluated
    const decision = evaluateHelloAck(contract, ackAgent)
    // Then it produces the expected consent decision
    expect(decision).toEqual(expected)
  })
})
