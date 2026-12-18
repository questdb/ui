// @vitest-environment jsdom
import { renderComponent, getHook, findHook } from "../../../src/test/component"
import React from "react"
import { act, cleanup, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { LocalStorageProvider } from "../../../src/providers/LocalStorageProvider"
import { AIConversationProvider } from "../../../src/providers/AIConversationProvider"
import { MCPBridgeProvider } from "../../../src/providers/MCPBridgeProvider"
import { ConnectAgentSettingsPanel } from "../../../src/components/SetupAIAssistant/ConnectAgentSettingsPanel"
import { MCPBridgeStatus } from "../../../src/scenes/Footer/MCPBridgeStatus"
import rootReducer from "../../../src/store/reducers"
import { emitAgentEdit } from "../../../src/utils/notebooks/agentActivity"
import { CHAT_AGENTS } from "../../../src/utils/localAgent/chatAgents"
import { MAX_RECONNECT_ATTEMPTS } from "../../../src/utils/mcp/MCPBridgeClient"
import { readPendingPair } from "../../../src/utils/mcp/mcpBridgeStorage"
import { EXPECTED_MCP_VERSION } from "../../../src/utils/mcp/protocolVersion"
import {
  registerWorkspace,
  unregisterWorkspace,
} from "../../../src/utils/notebooks/notebookAIBridge"
import {
  installFakeWebSocket,
  TEST_BRIDGE_URL,
  TEST_BRIDGE_TOKEN,
  type BridgeTestWindow,
} from "../../e2e/utils/mcpFakeWebSocket"

vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))
const win = window as unknown as BridgeTestWindow

const openConsole = (url: string) => {
  const original = window.WebSocket
  installFakeWebSocket(window)
  const transport = window.WebSocket
  window.WebSocket = original
  vi.stubGlobal("WebSocket", transport)
  history.replaceState(null, "", url)
  renderComponent(
    <Provider store={createStore(rootReducer)}>
      <LocalStorageProvider>
        <AIConversationProvider>
          <MCPBridgeProvider>
            <MCPBridgeStatus />
            <ConnectAgentSettingsPanel />
          </MCPBridgeProvider>
        </AIConversationProvider>
      </LocalStorageProvider>
    </Provider>,
  )
}

// A console opened from a pairing link, with its consent dialog showing.
const openLink = async (extraParams = "") => {
  openConsole(
    `/?mcp-pair=1&mcp-ws=${encodeURIComponent(TEST_BRIDGE_URL)}&mcp-token=${TEST_BRIDGE_TOKEN}${extraParams}`,
  )
  await findHook("mcp-pair-consent-connect")
}

const acceptWith = async (
  ack: Record<string, unknown>,
  submit = getHook("mcp-pair-consent-connect"),
) => {
  await userEvent.click(submit)
  await waitFor(() =>
    expect(win.__mcpFakeWS.framesOfType("hello")).toHaveLength(1),
  )
  act(() => win.__mcpFakeWS.helloAck(ack))
}

const pairManually = async (ack: Record<string, unknown>) => {
  await userEvent.click(await findHook("mcp-status-pill"))
  await userEvent.click(
    await screen.findByRole("button", { name: "Enter details manually" }),
  )
  const address = getHook("mcp-pair-url-input")
  await userEvent.clear(address)
  await userEvent.paste(TEST_BRIDGE_URL)
  await userEvent.click(getHook("mcp-pair-token-input"))
  await userEvent.paste(TEST_BRIDGE_TOKEN)
  await acceptWith(ack, getHook("mcp-pair-submit"))
}

describe("naming the coding agent that works from the terminal", () => {
  it("waits for automatic reconnect before offering a manual retry", async () => {
    // Given an accepted link whose consent dialog is still open
    await openLink("&mcp-client=codex-mcp-client")
    const ack = { mcpClient: { name: "codex-mcp-client" } }
    await acceptWith(ack)
    vi.useFakeTimers()
    try {
      // When the connection drops and comes back automatically
      act(() => win.__mcpFakeWS.close())
      expect(
        screen.getByRole("heading", { name: "Reconnecting to Codex…" }),
      ).toBeVisible()
      expect(
        screen.queryByRole("button", { name: /connect|try again/i }),
      ).not.toBeInTheDocument()
      await act(() => vi.advanceTimersByTimeAsync(4000))
      act(() => win.__mcpFakeWS.helloAck(ack))
      expect(
        screen.getByRole("heading", { name: "Codex connected" }),
      ).toBeVisible()

      // Then manual retry is available only when every automatic attempt fails
      act(() => win.__mcpFakeWS.close())
      for (let i = 0; i < MAX_RECONNECT_ATTEMPTS; i++) {
        expect(
          screen.queryByRole("button", { name: /connect|try again/i }),
        ).not.toBeInTheDocument()
        await act(() => vi.advanceTimersByTimeAsync(4000))
        act(() => win.__mcpFakeWS.close())
      }
      expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ...CHAT_AGENTS.flatMap(({ id, label }) =>
      ["link", "manual"].map((pairing) => ({
        pairing,
        id,
        label,
        flag: id === "antigravity" ? "agy" : id,
      })),
    ),
    { pairing: "link", id: "custom", label: "Codex", flag: null },
    { pairing: "link", id: "unknown", label: "Codex", flag: null },
    { pairing: "link", id: null, label: "Codex", flag: null },
  ])(
    "keeps only confirmed restart commands across reload until the offline pairing is forgotten ($pairing, $id named $label)",
    async ({ pairing, id, label, flag }) => {
      // Given a pairing where only the hello confirms the launcher
      const cwd = "/tmp/agent workspace"
      const ack = id ? { agent: { id, label, cwd } } : {}
      if (pairing === "manual") {
        openConsole("/")
        await pairManually(ack)
        await userEvent.click(await findHook("agent-popover-cancel"))
      } else {
        await openLink(
          `&mcp-agent=${encodeURIComponent(label)}&mcp-agent-cwd=/tmp/work`,
        )
        await acceptWith(ack)
        await userEvent.click(getHook("mcp-pair-consent-cancel"))
      }

      const launch = `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect http://localhost:3000`
      const checkOfflineRestart = async () => {
        // When the transport drops and the console releases the agent
        vi.useFakeTimers()
        try {
          act(() => win.__mcpFakeWS.close())
          for (let i = 0; i < MAX_RECONNECT_ATTEMPTS; i++) {
            await act(() => vi.advanceTimersByTimeAsync(4000))
            act(() => win.__mcpFakeWS.close())
          }
        } finally {
          vi.useRealTimers()
        }
        await userEvent.click(
          screen.getByRole("button", { name: `${label} disconnected` }),
        )

        // Then both surfaces use the acknowledged workspace, never a label alone
        const reconnect = await findHook("agent-popover-reconnect")
        const settings = getHook("ai-settings-connect-agent")
        if (!flag) expect(screen.queryByRole("code")).not.toBeInTheDocument()
        for (const surface of [reconnect, settings]) {
          if (!flag) {
            expect(surface).toHaveTextContent(
              "run the connect command you started it with",
            )
          } else {
            expect(within(surface).getByRole("code").textContent).toBe(
              `${launch} --agent ${flag} --workspace "${cwd}"`,
            )
          }
        }
      }
      await checkOfflineRestart()

      // When the same tab reloads offline, there is no new acknowledgement
      cleanup()
      openConsole("/")
      await waitFor(() =>
        expect(win.__mcpFakeWS.framesOfType("hello")).toHaveLength(1),
      )
      await checkOfflineRestart()

      // When the user chooses to forget the pairing instead of restarting
      await userEvent.click(
        screen.getByRole("button", { name: "Forget pairing" }),
      )
      expect(readPendingPair()).toBeNull()
      const settings = within(getHook("ai-settings-connect-agent"))
      expect(settings.getByRole("code").textContent).toBe(launch)

      // Then a terminal agent can be paired manually in the same tab
      await pairManually({ mcpClient: { name: "claude-code" } })
      expect(readPendingPair()?.agent).toBeUndefined()
      expect(settings.getByRole("code").textContent).toBe(
        `${launch} --agent claude`,
      )
      expect(getHook("mcp-status-pill")).toHaveTextContent(
        "Claude Code connected",
      )
      expect(getHook("mcp-status-pill")).toHaveAttribute(
        "title",
        "Claude Code works from your terminal. Click to manage.",
      )
    },
  )

  it("attributes the notebook change to the client that made the edit", async () => {
    // Given a paired terminal client and a background notebook
    await openLink("&mcp-client=antigravity-client")
    await acceptWith({ mcpClient: { name: "antigravity-client" } })
    registerWorkspace({
      createNotebook: ({ signal }) => {
        emitAgentEdit({ bufferId: 842 }, signal)
        return Promise.resolve({ bufferId: 842, label: "Research" })
      },
      duplicateNotebook: vi.fn(),
      archiveTab: vi.fn(),
      restoreTab: vi.fn(),
      activateTab: vi.fn(),
      renameTab: vi.fn(),
      deleteTab: vi.fn(),
      activateNotebook: vi.fn(),
    })
    try {
      // When Antigravity creates the notebook
      act(() => {
        win.__mcpFakeWS.toolCall("create_notebook", { label: "Research" })
      })
      const notice = await findHook("agent-changes-popper")
      const expected = "New changes from Antigravity in #842"
      expect(notice).toHaveTextContent(expected)
      expect(screen.getByRole("status")).toHaveTextContent(expected)

      // Then a different client connecting cannot rename the earlier edit
      act(() =>
        win.__mcpFakeWS.helloAck({ mcpClient: { name: "codex-mcp-client" } }),
      )
      expect(notice).toHaveTextContent(expected)
      act(() => emitAgentEdit({ bufferId: 843 }))
      expect(notice).toHaveTextContent("New changes from the agent in #843")
    } finally {
      unregisterWorkspace()
    }
  })

  it.each([
    {
      mode: "terminal",
      params: "&mcp-client=antigravity-client",
      ack: { mcpClient: { name: "antigravity-client" } },
    },
    {
      mode: "chat",
      params: "&mcp-agent=Antigravity&mcp-agent-cwd=/work",
      ack: { agent: { id: "antigravity", label: "Antigravity", cwd: "/work" } },
    },
  ])(
    "shows the $mode agent's logo in the dialog and then the footer",
    async ({ params, ack }) => {
      // Given
      await openLink(params)
      const logo = 'img[src*="antigravity-color"]'
      expect(screen.getByRole("alertdialog").querySelector(logo)).toBeVisible()

      // When
      await acceptWith(ack)

      // Then
      await waitFor(() =>
        expect(getHook("mcp-status-pill").querySelector(logo)).toBeVisible(),
      )
    },
  )

  it("names it from the pairing link before it connects, then in the bottom bar", async () => {
    // Given
    await openLink("&mcp-client=claude-code")

    // Then
    expect(
      screen.getByRole("heading", { name: "Connect Claude Code?" }),
    ).toBeVisible()

    // When
    await acceptWith({ mcpClient: { name: "claude-code" } })

    // Then
    await waitFor(() =>
      expect(getHook("mcp-status-pill")).toHaveTextContent(
        "Claude Code connected",
      ),
    )
    expect(getHook("mcp-status-pill")).toHaveAttribute(
      "title",
      "Claude Code works from your terminal. Click to manage.",
    )
  })

  it("learns the name when the agent connects, and says Agent while it does not know it", async () => {
    // Given a link without a name
    await openLink()

    // Then
    expect(
      screen.getByRole("heading", { name: "Connect your agent?" }),
    ).toBeVisible()

    // When the agent names itself, then an agent leaves out the name
    await acceptWith({ mcpClient: { name: "codex-mcp-client" } })
    await waitFor(() =>
      expect(getHook("mcp-status-pill")).toHaveTextContent("Codex connected"),
    )
    act(() => win.__mcpFakeWS.helloAck({ mcpClient: { name: 42 } }))

    // Then
    await waitFor(() =>
      expect(getHook("mcp-status-pill")).toHaveTextContent("Agent connected"),
    )
  })
})
