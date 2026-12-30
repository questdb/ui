// @vitest-environment jsdom
import React from "react"
import { screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { getHook, queryHook, renderComponent } from "../../test/component"
import { contractFromAgent, evaluateHelloAck } from "./index"
import { PairingConsentModal } from "./PairingConsentModal"
import { NEVER_SAID, wordingOf } from "../../test/wording"

const PERMISSIONS = { grantSchemaAccess: true, read: true, write: false }

const renderConsent = (
  agent?: { label: string; cwd: string },
  mcpClient?: string,
  onCancel = vi.fn(),
  isConnecting = false,
  retryAttempt = 0,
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
      retryAttempt={retryAttempt}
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
    expect(wordingOf(document.body)).not.toMatch(NEVER_SAID)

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
    { retryAttempt: 0, expected: null },
    { retryAttempt: 1, expected: "(Retry 1 of 5)" },
    { retryAttempt: 5, expected: "(Retry 5 of 5)" },
  ])(
    "displays retry progress accurately while connecting (retryAttempt=$retryAttempt)",
    ({ retryAttempt, expected }) => {
      // Given a pairing consent modal that is connecting
      renderConsent(
        { label: "Claude Code", cwd: "/tmp/work" },
        undefined,
        vi.fn(),
        true,
        retryAttempt,
      )

      // Then the retry counter matches the 1..5 reconnect attempts
      if (expected === null) {
        expect(queryHook("mcp-pair-consent-retries")).not.toBeInTheDocument()
      } else {
        expect(getHook("mcp-pair-consent-retries")).toHaveTextContent(expected)
      }
    },
  )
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
      name: "requires re-consent when chat link label differs from hello_ack agent",
      contract: contractFromAgent({ label: "Codex", cwd: "/tmp/work" }),
      ackAgent: claude,
      expected: { kind: "require_reconsent", agent: claude },
    },
    {
      name: "requires re-consent when chat link omits agent label",
      contract: contractFromAgent({
        label: "Agent",
        cwd: "/tmp/work",
        labelOmitted: true,
      }),
      ackAgent: claude,
      expected: { kind: "require_reconsent", agent: claude },
    },
    {
      name: "accepts custom agent explicitly named Agent without duplicate consent",
      contract: contractFromAgent({ label: "Agent", cwd: "/tmp/work" }),
      ackAgent: { id: "custom-1", label: "Agent", cwd: "/tmp/work" },
      expected: {
        kind: "accept_chat",
        nextContract: { mode: "chat", id: "custom-1", cwd: "/tmp/work" },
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
