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
import { ConnectAgentSettingsPanel } from "../../../src/components/SetupAIAssistant/ConnectAgentSettingsPanel"
import { MCPBridgeStatus } from "../../../src/scenes/Footer/MCPBridgeStatus"
import { agentStatusOf } from "../../../src/scenes/Footer/MCPBridgeStatus/agentStatus"
import rootReducer from "../../../src/store/reducers"
import { emitAgentEdit } from "../../../src/utils/notebooks/agentActivity"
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
            <AgentSettings />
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

// The bridge ends the socket that said hello, as it does to a second tab.
const closeByBridge = async (code: number) => {
  await waitFor(() =>
    expect(win.__mcpFakeWS.framesOfType("hello")).toHaveLength(1),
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
    { pairing: "link", id: "claude", label: "Claude Code", flag: "claude" },
    { pairing: "link", id: "grok", label: "Grok Build", flag: "grok" },
    { pairing: "link", id: "cursor", label: "Grok Build", flag: "cursor" },
    {
      pairing: "manual",
      id: "antigravity",
      label: "Antigravity",
      flag: "agy",
    },
    { pairing: "link", id: "custom", label: "Codex", flag: null },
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

      // Then
      const notice = await findHook("agent-changes-popper")
      const expected = "New changes from Antigravity in #842"
      expect(notice).toHaveTextContent(expected)
      expect(screen.getByRole("status")).toHaveTextContent(expected)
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

  it("says your agent while it does not know the name, and learns it when the agent connects", async () => {
    // Given a link without a name
    await openLink()

    // Then
    expect(
      screen.getByRole("heading", { name: "Connect your agent?" }),
    ).toBeVisible()

    // When the agent names itself
    await acceptWith({ mcpClient: { name: "codex-mcp-client" } })

    // Then
    await waitFor(() =>
      expect(getHook("mcp-status-pill")).toHaveTextContent("Codex connected"),
    )
  })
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
    expect(error).toHaveTextContent("did not confirm a coding agent")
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

        // Then chat mode activates and persists the agent
        expect(getLocalAgentChannel()?.info).toEqual(agent)
        expect(readPendingPair()).toMatchObject({ consented: true, agent })
      } finally {
        unregisterWorkspace()
      }
    },
  )

  it("retries a duplicated tab's refused connection instead of starting the agent again", async () => {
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
    act(() => win.__mcpFakeWS.helloAck({ agent }))

    // Then the approved agent connects without asking
    expect(getLocalAgentChannel()?.info).toEqual(agent)
    expect(readPendingPair()).toMatchObject({ consented: true, agent })
    expect(queryHook("mcp-pair-consent-workspace")).not.toBeInTheDocument()
  })

  it("keeps a refused tab's approved agent across a refresh until its key is rejected", async () => {
    // Given a copy of an approved tab, which the bridge refuses
    const agent = { id: "claude", label: "Claude Code", cwd: "/tmp/first" }
    const refresh = () => {
      cleanup()
      openConsole("/")
    }
    await openLink("&mcp-agent=Claude%20Code&mcp-agent-cwd=/tmp/first")
    await acceptWith({ agent })
    refresh()
    await closeByBridge(WS_CLOSE_CODES.superseded)

    // When the tab is refreshed and refused again
    refresh()
    await closeByBridge(WS_CLOSE_CODES.superseded)

    // Then it tried once, without asking, and still knows its agent
    expect(win.__mcpFakeSockets).toHaveLength(1)
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(getHook("mcp-status-pill")).toHaveTextContent(
      "Claude Code in another tab",
    )

    // When its key is rejected, then a refresh starts without it
    refresh()
    await closeByBridge(WS_CLOSE_CODES.token_invalid)
    refresh()
    expect(win.__mcpFakeSockets).toHaveLength(0)
    expect(getHook("mcp-status-pill")).toHaveTextContent("Connect agent")
  })

  it("tears down the active channel and requires re-consent when reconnect changes the workspace", async () => {
    // Given an already-consented chat session with matching link cwd
    const initialAgent = {
      id: "claude",
      label: "Claude Code",
      cwd: "/tmp/first",
    }
    const nextAgent = { ...initialAgent, cwd: "/tmp/second" }
    await openLink("&mcp-agent=Claude%20Code&mcp-agent-cwd=/tmp/first")
    await acceptWith({ agent: initialAgent })
    expect(getLocalAgentChannel()?.info).toEqual(initialAgent)
    await userEvent.click(getHook("mcp-pair-consent-cancel"))
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument(),
    )

    // When a reconnect hello_ack changes the workspace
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
  })

  it("keeps showing how to update an outdated agent after the user stopped it", async () => {
    // Given a connected agent whose dialog asks to stop it and start it again
    const [major, minor, patch] = EXPECTED_MCP_VERSION.split(".").map(Number)
    const agent = { id: "claude", label: "Claude Code", cwd: "/tmp/work" }
    await openLink("&mcp-agent=Claude%20Code&mcp-agent-cwd=/tmp/work")
    await acceptWith({ v: `${major}.${minor}.${patch + 1}`, agent })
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

  it("offers the standalone node command switch on upgrade notices and initial Settings connect", async () => {
    // Given an unconnected Settings panel
    openConsole("/")
    const settings = within(getHook("ai-settings-connect-agent"))
    expect(settings.getByRole("code").textContent).toContain(
      `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect`,
    )

    // When toggling the standalone command switch in Settings
    await userEvent.click(
      settings.getByRole("button", { name: "Show the node command" }),
    )

    // Then the initial connect command switches to the standalone node command
    expect(settings.getByRole("code").textContent).toContain(
      `node mcp-server-questdb-${EXPECTED_MCP_VERSION}.mjs connect`,
    )

    // When a paired chat agent connects with an older version
    cleanup()
    const [major, minor, patch] = EXPECTED_MCP_VERSION.split(".").map(Number)
    const agent = { id: "claude", label: "Claude Code", cwd: "/tmp/work" }
    await openLink("&mcp-agent=Claude%20Code&mcp-agent-cwd=/tmp/work")
    await acceptWith({ v: `${major}.${minor}.${patch + 1}`, agent })

    // Then the upgrade notice in PairingConsentModal lets the user switch to the standalone command
    const notice = within(await findHook("mcp-pair-consent-version-mismatch"))
    expect(notice.getByRole("code").textContent).toContain("npx ")
    await userEvent.click(
      notice.getByRole("button", { name: "Show the node command" }),
    )
    expect(notice.getByRole("code").textContent).toContain(
      `node mcp-server-questdb-${EXPECTED_MCP_VERSION}.mjs connect`,
    )
  })

  it("hides Try again in PairingConsentModal when agent_status sets needsConnectRestart", async () => {
    // Given a paired chat agent that connects and emits an env-key error with needsConnectRestart
    const agent = {
      id: "antigravity",
      label: "Antigravity",
      cwd: "/tmp/work",
    }
    const error =
      "Check your Google AI Studio API key in GEMINI_API_KEY, then restart the connect command."
    await openLink("&mcp-agent=Antigravity&mcp-agent-cwd=/tmp/work")
    await acceptWith({ agent })
    act(() => {
      win.__mcpFakeWS.receive({
        v: EXPECTED_MCP_VERSION,
        type: "agent_status",
        state: "error",
        error,
        needsConnectRestart: true,
        config: null,
        commands: [],
        acceptsImages: false,
      })
    })

    // Then the modal displays the error message without offering Try again
    expect(await findHook("mcp-pair-consent-agent-error")).toHaveTextContent(
      error,
    )
    expect(
      screen.queryByRole("button", { name: "Try again" }),
    ).not.toBeInTheDocument()

    // When dismissing the modal, Try again never mounts during close
    const addedButtons: string[] = []
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of Array.from(record.addedNodes)) {
          if (node instanceof HTMLElement && node.tagName === "BUTTON") {
            addedButtons.push(node.textContent ?? "")
          }
        }
      }
    })
    observer.observe(screen.getByRole("alertdialog"), {
      childList: true,
      subtree: true,
    })
    try {
      await userEvent.click(screen.getByRole("button", { name: "Dismiss" }))
      await waitFor(() =>
        expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument(),
      )
      expect(addedButtons).not.toContain("Try again")
    } finally {
      observer.disconnect()
    }
  })

  it("omits --workspace from upgrade and offline restart commands when hello_ack marks the default workspace", async () => {
    // Given a chat agent that connects using the default workspace on an older version
    const [major, minor, patch] = EXPECTED_MCP_VERSION.split(".").map(Number)
    const agent = {
      id: "claude",
      label: "Claude Code",
      cwd: "/Users/me/.questdb/mcp-server/workspace",
      isDefaultWorkspace: true,
    }
    const expected = `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect http://localhost:3000 --agent claude`
    await openLink(
      "&mcp-agent=Claude%20Code&mcp-agent-cwd=/Users/me/.questdb/mcp-server/workspace",
    )
    await acceptWith({ v: `${major}.${minor}.${patch + 1}`, agent })

    // Then the upgrade notice omits --workspace and sessionStorage preserves isDefaultWorkspace
    expect(
      within(await findHook("mcp-pair-consent-version-mismatch")).getByRole(
        "code",
      ).textContent,
    ).toBe(expected)
    expect(readPendingPair()?.agent).toMatchObject({
      id: "claude",
      isDefaultWorkspace: true,
    })

    // When the page reloads offline and reconnect retries exhaust
    cleanup()
    openConsole("/")
    await waitFor(() =>
      expect(win.__mcpFakeWS.framesOfType("hello")).toHaveLength(1),
    )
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
      screen.getByRole("button", { name: "Claude Code disconnected" }),
    )

    // Then both offline restart surfaces omit --workspace
    expect(
      within(await findHook("agent-popover-reconnect")).getByRole("code")
        .textContent,
    ).toBe(expected)
    expect(
      within(getHook("ai-settings-connect-agent")).getByRole("code")
        .textContent,
    ).toBe(expected)
  })
})
