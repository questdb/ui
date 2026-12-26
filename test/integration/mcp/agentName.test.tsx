// @vitest-environment jsdom
import {
  renderComponent,
  getHook,
  findHook,
  queryHook,
} from "../../../src/test/component"
import React from "react"
import { act, cleanup, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { LocalStorageProvider } from "../../../src/providers/LocalStorageProvider"
import { AIConversationProvider } from "../../../src/providers/AIConversationProvider"
import {
  MCPBridgeProvider,
  useMCPBridge,
} from "../../../src/providers/MCPBridgeProvider"
import { SettingContext } from "../../../src/providers/SettingsProvider/context"
import { ReleaseIntroProvider } from "../../../src/components/ReleaseIntro"
import { ConnectAgentSettingsPanel } from "../../../src/components/SetupAIAssistant/ConnectAgentSettingsPanel"
import { MCPBridgeStatus } from "../../../src/scenes/Footer/MCPBridgeStatus"
import { agentStatusOf } from "../../../src/scenes/Footer/MCPBridgeStatus/agentStatus"
import rootReducer from "../../../src/store/reducers"
import { emitAgentEdit } from "../../../src/utils/notebooks/agentActivity"
import { CHAT_AGENTS } from "../../../src/utils/localAgent/chatAgents"
import { useLocalAgent } from "../../../src/utils/localAgent/LocalAgentContext"
import { getLocalAgentChannel } from "../../../src/utils/localAgent/localAgentChannel"
import { MAX_RECONNECT_ATTEMPTS } from "../../../src/utils/mcp/MCPBridgeClient"
import { readPendingPair } from "../../../src/utils/mcp/mcpBridgeStorage"
import { EXPECTED_MCP_VERSION } from "../../../src/utils/mcp/protocolVersion"
import { WS_CLOSE_CODES } from "../../../src/utils/mcp/types"
import { NEVER_SAID, wordingOf } from "../../../src/test/wording"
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
// The dashboard preview needs a browser chart renderer.
vi.mock("../../../src/components/ReleaseIntro/MarketsDeskPreview", () => ({
  MarketsDeskPreview: () => null,
}))
const win = window as unknown as BridgeTestWindow

const AgentSettings = () => {
  const bridge = useMCPBridge()
  return (
    <ConnectAgentSettingsPanel
      pairedAgent={bridge.pairedAgent}
      agentStatus={agentStatusOf(bridge, useLocalAgent())}
    />
  )
}

const openConsole = (url: string, serverVersion = "10.2.0") => {
  const original = window.WebSocket
  installFakeWebSocket(window)
  const transport = window.WebSocket
  window.WebSocket = original
  vi.stubGlobal("WebSocket", transport)
  history.replaceState(null, "", url)
  renderComponent(
    <SettingContext.Provider
      value={{
        settings: { "release.type": "OSS", "release.version": serverVersion },
        preferences: {},
        consoleConfig: {},
        warnings: [],
        refreshSettingsAndPreferences: () =>
          Promise.resolve({ settings: {}, preferences: {} }),
      }}
    >
      <Provider store={createStore(rootReducer)}>
        <LocalStorageProvider>
          <AIConversationProvider>
            <MCPBridgeProvider>
              <ReleaseIntroProvider>
                <MCPBridgeStatus />
                <AgentSettings />
              </ReleaseIntroProvider>
            </MCPBridgeProvider>
          </AIConversationProvider>
        </LocalStorageProvider>
      </Provider>
    </SettingContext.Provider>,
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

// The bridge ends the socket that said hello, as it does to a second tab.
const closeByBridge = async (code: number, socketIndex = 0) => {
  await waitFor(() =>
    expect(
      win.__mcpFakeSockets[socketIndex]?.framesOfType("hello"),
    ).toHaveLength(1),
  )
  const socket = win.__mcpFakeWS as unknown as {
    _dispatch: (type: string, event: object) => void
  }
  act(() => socket._dispatch("close", { code, reason: "" }))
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
  ])(
    "keeps only confirmed restart commands across reload until the offline pairing is forgotten ($pairing, $id named $label)",
    async ({ pairing, id, label, flag }) => {
      // Given a pairing where hello reports a workspace not yet consented to
      const cwd = "/tmp/agent workspace"
      const ack = { agent: { id, label, cwd } }
      if (pairing === "manual") {
        openConsole("/")
        await pairManually(ack)
        // Manual popover closes instead of claiming connected while re-consent is open
        await waitFor(() =>
          expect(queryHook("mcp-pair-popover")).not.toBeInTheDocument(),
        )
      } else {
        await openLink(
          `&mcp-agent=${encodeURIComponent(label)}&mcp-agent-cwd=/tmp/work`,
        )
        await acceptWith(ack)
      }

      // Activation and persistence stay held until the user confirms the acknowledged workspace
      expect(getLocalAgentChannel()).toBeNull()
      expect(readPendingPair()?.consented).toBeUndefined()
      expect(readPendingPair()?.agent?.cwd).not.toBe(cwd)
      expect(
        screen.getByRole("heading", { name: `Connect ${label}?` }),
      ).toBeVisible()
      expect(getHook("mcp-pair-consent-workspace")).toHaveTextContent(cwd)
      expect(screen.getByText(/without asking for confirmation/)).toBeVisible()

      await userEvent.click(getHook("mcp-pair-consent-connect"))
      expect(getLocalAgentChannel()?.info).toEqual({ id, label, cwd })
      expect(readPendingPair()).toMatchObject({
        consented: true,
        agent: { id, label, cwd },
      })
      await userEvent.click(getHook("mcp-pair-consent-cancel"))
      await waitFor(() =>
        expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument(),
      )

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

      // When the user disconnects the offline agent instead of restarting it
      await userEvent.click(screen.getByRole("button", { name: "Disconnect" }))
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

it("shows the release intro when an approved agent reconnects after a server upgrade", async () => {
  // Given a tab with an agent approved before the upgrade
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
  await openLink("&mcp-client=claude-code")
  await acceptWith({ mcpClient: { name: "claude-code" } })
  cleanup()

  // When the tab reloads on the new version
  openConsole("/", "10.3.0")
  await act(() => vi.dynamicImportSettled())

  // Then the intro opens, as no approval is asked for
  expect(
    screen.getByRole("dialog", { name: "What's new in QuestDB 10.3" }),
  ).toBeVisible()
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
})

const IN_ANOTHER_TAB =
  "Claude Code is connected in another browser tab. Disconnect it there, then connect it here."

describe("post-handshake agent consent contract", () => {
  it("rejects and disconnects immediately when a chat link gets an empty hello_ack", async () => {
    // Given a chat deep-link
    await openLink("&mcp-agent=Codex&mcp-agent-cwd=/tmp/work")

    // When the server responds with an empty hello_ack (downgrade)
    await acceptWith({})

    // Then the bridge disconnects with an error, never hangs on "starting…", and persists no consent
    expect((win.__mcpFakeWS as unknown as WebSocket).readyState).toBe(
      WebSocket.CLOSED,
    )
    expect(getLocalAgentChannel()).toBeNull()
    expect(readPendingPair()?.consented).toBeUndefined()
    expect(
      screen.queryByRole("heading", { name: /starting…/ }),
    ).not.toBeInTheDocument()
    const error = await findHook("mcp-pair-consent-error")
    expect(error).toHaveTextContent("did not confirm chat-agent mode")
    expect(wordingOf(error)).not.toMatch(NEVER_SAID)
    expect(getHook("mcp-status-pill")).toHaveTextContent("Agent disconnected")

    // When the user cancels the failed dialog, the pending pair is cleared
    await userEvent.click(getHook("mcp-pair-consent-cancel"))
    expect(readPendingPair()).toBeNull()
  })

  it.each(["decline", "confirm"] as const)(
    "holds activation and fails closed on tool calls when an MCP link upgrades to chat mode (%s)",
    async (choice) => {
      // Given an accepted MCP-only pairing link and a workspace stub
      const createNotebook = vi.fn(() =>
        Promise.resolve({ bufferId: 901, label: "Should not run" }),
      )
      registerWorkspace({
        createNotebook,
        duplicateNotebook: vi.fn(),
        archiveTab: vi.fn(),
        restoreTab: vi.fn(),
        activateTab: vi.fn(),
        renameTab: vi.fn(),
        deleteTab: vi.fn(),
        activateNotebook: vi.fn(),
      })
      try {
        await openLink("&mcp-client=claude-code")
        const agent = {
          id: "claude",
          label: "Claude Code",
          cwd: "/tmp/upgraded-workspace",
        }

        // When the bridge upgrades hello_ack to a chat agent and sends a tool call before confirmation
        await acceptWith({ agent })
        act(() => {
          win.__mcpFakeWS.toolCall(
            "create_notebook",
            { label: "Blocked" },
            "before-reconsent",
          )
        })

        // Then activation is held, storage is unconsented, and the tool call fails closed
        expect(getLocalAgentChannel()).toBeNull()
        expect(readPendingPair()?.consented).toBeUndefined()
        expect(readPendingPair()?.agent).toBeUndefined()
        expect(getHook("mcp-pair-consent-workspace")).toHaveTextContent(
          agent.cwd,
        )
        expect(
          screen.getByText(/without asking for confirmation/),
        ).toBeVisible()
        expect(createNotebook).not.toHaveBeenCalled()
        expect(win.__mcpFakeWS.framesOfType("tool_result")).toEqual([
          expect.objectContaining({
            requestId: "before-reconsent",
            isError: true,
            content: [
              expect.objectContaining({
                text: expect.stringContaining("RECONSENT_REQUIRED") as string,
              }),
            ],
          }),
        ])

        if (choice === "decline") {
          // When the user declines re-consent
          await userEvent.click(getHook("mcp-pair-consent-cancel"))

          // Then the connection closes cleanly and nothing persists
          expect((win.__mcpFakeWS as unknown as WebSocket).readyState).toBe(
            WebSocket.CLOSED,
          )
          expect(getLocalAgentChannel()).toBeNull()
          expect(readPendingPair()).toBeNull()
          return
        }

        // When the user confirms re-consent
        await userEvent.click(getHook("mcp-pair-consent-connect"))

        // Then chat mode activates, persists the agent, and enforces the active-turn gate
        expect(getLocalAgentChannel()?.info).toEqual(agent)
        expect(readPendingPair()).toMatchObject({ consented: true, agent })
        act(() => {
          win.__mcpFakeWS.toolCall(
            "create_notebook",
            { label: "No turn" },
            "after-reconsent",
          )
        })
        expect(createNotebook).not.toHaveBeenCalled()
        expect(
          win.__mcpFakeWS
            .framesOfType("tool_result")
            .find((r) => r.requestId === "after-reconsent"),
        ).toMatchObject({
          isError: true,
          content: [
            expect.objectContaining({
              text: expect.stringContaining("NO_ACTIVE_TURN") as string,
            }),
          ],
        })
      } finally {
        unregisterWorkspace()
      }
    },
  )

  it("disconnects cleanly without persisting when the user declines manual chat-agent re-consent", async () => {
    // Given a manual pairing whose server responds with a chat agent
    openConsole("/")
    const agent = { id: "codex", label: "Codex", cwd: "/tmp/manual-work" }
    await pairManually({ agent })

    // Then the popover closes and the re-consent modal displays the workspace and warning
    await waitFor(() =>
      expect(queryHook("mcp-pair-popover")).not.toBeInTheDocument(),
    )
    expect(getLocalAgentChannel()).toBeNull()
    expect(getHook("mcp-pair-consent-workspace")).toHaveTextContent(agent.cwd)
    expect(screen.getByText(/without asking for confirmation/)).toBeVisible()

    // When the user declines re-consent
    await userEvent.click(getHook("mcp-pair-consent-cancel"))

    // Then the bridge disconnects and nothing persists in sessionStorage
    expect((win.__mcpFakeWS as unknown as WebSocket).readyState).toBe(
      WebSocket.CLOSED,
    )
    expect(getLocalAgentChannel()).toBeNull()
    expect(readPendingPair()).toBeNull()
  })

  it.each([
    { answer: "the approved workspace", cwd: "/tmp/first", asks: false },
    { answer: "another workspace", cwd: "/tmp/second", asks: true },
  ])(
    "retries a duplicated tab's refused connection instead of starting the agent again ($answer)",
    async ({ cwd, asks }) => {
      // Given a copy of a tab with an approved chat agent, which the bridge
      // refuses while the original tab is connected
      const agent = { id: "claude", label: "Claude Code", cwd: "/tmp/first" }
      await openLink("&mcp-agent=Claude%20Code&mcp-agent-cwd=/tmp/first")
      await acceptWith({ agent })
      cleanup()
      openConsole("/")
      await closeByBridge(WS_CLOSE_CODES.superseded)
      await userEvent.click(getHook("mcp-status-pill"))

      // Then every surface says so, and none offers a second agent
      const popover = await findHook("agent-popover")
      expect(getHook("mcp-status-pill")).toHaveTextContent(
        "Claude Code in another tab",
      )
      for (const surface of [popover, getHook("ai-settings-connect-agent")]) {
        expect(within(surface).getAllByText(IN_ANOTHER_TAB)).toHaveLength(1)
        expect(surface).not.toHaveTextContent(/no longer|start/i)
      }
      expect(screen.queryAllByRole("code")).toHaveLength(0)

      // When the original tab has closed and the user tries again
      await userEvent.click(
        within(popover).getByRole("button", { name: "Try again" }),
      )
      await waitFor(() =>
        expect(win.__mcpFakeSockets[1]?.framesOfType("hello")).toHaveLength(1),
      )
      act(() => win.__mcpFakeWS.helloAck({ agent: { ...agent, cwd } }))

      // Then only the approved agent and workspace connect without asking
      expect(getLocalAgentChannel()?.info).toEqual(asks ? undefined : agent)
      expect(readPendingPair()).toMatchObject({ consented: true, agent })
      expect(queryHook("mcp-pair-consent-workspace")?.textContent).toBe(
        asks ? cwd : undefined,
      )
    },
  )

  it.each([
    {
      end: "its key is rejected",
      popover: "agent-popover",
      params: "&mcp-agent=Claude%20Code&mcp-agent-cwd=/tmp/first",
      ack: { agent: { id: "claude", label: "Claude Code", cwd: "/tmp/first" } },
    },
    {
      end: "the user disconnects",
      popover: "mcp-pair-popover",
      params: "&mcp-client=claude-code",
      ack: { mcpClient: { name: "claude-code" } },
    },
  ])(
    "keeps a refused tab's approved agent across refreshes until $end ($popover)",
    async ({ end, popover, params, ack }) => {
      const refresh = () => {
        cleanup()
        openConsole("/")
      }
      const clickInPopover = async (name: string) => {
        if (!queryHook(popover)) {
          await userEvent.click(getHook("mcp-status-pill"))
        }
        await userEvent.click(
          within(await findHook(popover)).getByRole("button", { name }),
        )
      }
      // Given a copy of an approved tab, refused on load and after a refresh
      await openLink(params)
      await acceptWith(ack)
      refresh()
      await closeByBridge(WS_CLOSE_CODES.superseded)
      refresh()
      await closeByBridge(WS_CLOSE_CODES.superseded)

      // When a retry is refused too and the tab is refreshed again
      await clickInPopover("Try again")
      await closeByBridge(WS_CLOSE_CODES.superseded, 1)
      refresh()
      await closeByBridge(WS_CLOSE_CODES.superseded)

      // Then it tried once, without asking, and can still try again
      expect(win.__mcpFakeSockets).toHaveLength(1)
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
      expect(getHook("mcp-status-pill")).toHaveTextContent(
        "Claude Code in another tab",
      )
      expect(getHook("ai-settings-connect-agent")).toHaveTextContent(
        IN_ANOTHER_TAB,
      )
      await clickInPopover("Try again")

      // When the connection ends, then a refresh starts without it
      if (end === "its key is rejected") {
        await closeByBridge(WS_CLOSE_CODES.token_invalid, 1)
      } else {
        await closeByBridge(WS_CLOSE_CODES.superseded, 1)
        expect(
          within(getHook(popover)).getAllByText(IN_ANOTHER_TAB),
        ).toHaveLength(1)
        expect(queryHook("mcp-pair-error")).not.toBeInTheDocument()
        await clickInPopover("Remove from this tab")
      }
      refresh()
      expect(win.__mcpFakeSockets).toHaveLength(0)
      expect(getHook("mcp-status-pill")).toHaveTextContent("Connect agent")
    },
  )

  it.each([
    {
      mismatch: "workspace",
      nextAgent: { id: "claude", label: "Claude Code", cwd: "/tmp/second" },
    },
    {
      mismatch: "agent id",
      nextAgent: { id: "codex", label: "Codex", cwd: "/tmp/first" },
    },
  ])(
    "tears down the active channel and requires re-consent when reconnect changes $mismatch",
    async ({ nextAgent }) => {
      // Given an already-consented chat session with matching link cwd
      const initialAgent = {
        id: "claude",
        label: "Claude Code",
        cwd: "/tmp/first",
      }
      await openLink("&mcp-agent=Claude%20Code&mcp-agent-cwd=/tmp/first")
      await acceptWith({ agent: initialAgent })
      expect(getLocalAgentChannel()?.info).toEqual(initialAgent)
      await userEvent.click(getHook("mcp-pair-consent-cancel"))
      await waitFor(() =>
        expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument(),
      )

      // When a reconnect hello_ack changes the workspace or agent id
      act(() => {
        win.__mcpFakeWS.helloAck({ agent: nextAgent })
        win.__mcpFakeWS.receive({
          v: EXPECTED_MCP_VERSION,
          type: "agent_status",
          state: "ready",
          config: null,
          error: null,
        })
        win.__mcpFakeWS.toolCall(
          "create_notebook",
          { label: "Blocked" },
          "during-mismatch",
        )
      })

      // Then the prior channel is released, storage keeps the old workspace, tool calls fail closed, and re-consent prompts
      expect(getLocalAgentChannel()).toBeNull()
      expect(readPendingPair()).toMatchObject({
        consented: true,
        agent: initialAgent,
      })
      expect(
        win.__mcpFakeWS
          .framesOfType("tool_result")
          .find((r) => r.requestId === "during-mismatch"),
      ).toMatchObject({
        isError: true,
        content: [
          expect.objectContaining({
            text: expect.stringContaining("RECONSENT_REQUIRED") as string,
          }),
        ],
      })
      expect(getHook("mcp-pair-consent-workspace")).toHaveTextContent(
        nextAgent.cwd,
      )

      // When the user confirms re-consent
      await userEvent.click(getHook("mcp-pair-consent-connect"))

      // Then the channel, its status sent while held, storage, and contract update so matching reconnects work seamlessly
      expect(getLocalAgentChannel()?.info).toEqual(nextAgent)
      expect(getLocalAgentChannel()?.getSnapshot().state).toBe("ready")
      expect(readPendingPair()).toMatchObject({
        consented: true,
        agent: nextAgent,
      })
      await userEvent.click(getHook("mcp-pair-consent-cancel"))
      await waitFor(() =>
        expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument(),
      )

      act(() => win.__mcpFakeWS.helloAck({ agent: nextAgent, resumed: true }))
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
      expect(getLocalAgentChannel()?.info).toEqual(nextAgent)

      // When the tab reloads with consented storage and the server matches, it reconnects seamlessly;
      // if the server instead announces a different workspace on reload, re-consent is required
      cleanup()
      openConsole("/")
      await waitFor(() =>
        expect(win.__mcpFakeWS.framesOfType("hello")).toHaveLength(1),
      )
      act(() => win.__mcpFakeWS.helloAck({ agent: nextAgent }))
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
      expect(getLocalAgentChannel()?.info).toEqual(nextAgent)

      cleanup()
      openConsole("/")
      await waitFor(() =>
        expect(win.__mcpFakeWS.framesOfType("hello")).toHaveLength(1),
      )
      const thirdAgent = { ...nextAgent, cwd: "/tmp/third" }
      act(() => win.__mcpFakeWS.helloAck({ agent: thirdAgent }))
      expect(getLocalAgentChannel()).toBeNull()
      expect(readPendingPair()).toMatchObject({
        consented: true,
        agent: nextAgent,
      })
      expect(getHook("mcp-pair-consent-workspace")).toHaveTextContent(
        thirdAgent.cwd,
      )
      await userEvent.click(getHook("mcp-pair-consent-cancel"))
      expect((win.__mcpFakeWS as unknown as WebSocket).readyState).toBe(
        WebSocket.CLOSED,
      )
      expect(readPendingPair()).toBeNull()
    },
  )
})
