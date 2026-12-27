// @vitest-environment jsdom
import React from "react"
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { expect, it, vi } from "vitest"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { ThemeProvider } from "styled-components"
import {
  fixtures,
  getAllByHook,
  getByHook,
  queryByHook,
} from "./support/chatHarness"
import { darkTheme } from "../../../src/theme"
import { TooltipProvider } from "../../../src/components/Tooltip"
import rootReducer from "../../../src/store/reducers"
import { LocalStorageProvider } from "../../../src/providers/LocalStorageProvider"
import type { AiAssistantSettings } from "../../../src/providers/LocalStorageProvider/types"
import { AIConversationProvider } from "../../../src/providers/AIConversationProvider"
import { AIStatusProvider } from "../../../src/providers/AIStatusProvider"
import { MCPBridgeProvider } from "../../../src/providers/MCPBridgeProvider"
import { AIChatWindowLazy } from "../../../src/scenes/Editor/AIChatWindow/AIChatWindowLazy"
import { MCPBridgeStatus } from "../../../src/scenes/Footer/MCPBridgeStatus"
import { LocalAgentChatLauncher } from "../../../src/scenes/Layout/LocalAgentChatLauncher"
import { getLocalAgentChannel } from "../../../src/utils/localAgent/localAgentChannel"
import { LOCAL_AGENT_MODEL } from "../../../src/utils/localAgent/localAgentModel"
import {
  installFakeWebSocket,
  PROTOCOL_VERSION,
  TEST_BRIDGE_TOKEN,
  TEST_BRIDGE_URL,
  type BridgeTestWindow,
} from "../../e2e/utils/mcpFakeWebSocket"

const win = window as unknown as BridgeTestWindow
// The model the OpenAI settings fixture selects.
const API_MODEL = "openai:gpt-5-mini"
const API_MODEL_LABEL = "GPT 5 Mini"
const AGENT = { id: "mock-local", label: "Mock local agent", cwd: "/tmp/mock" }
const AGENT_LINK = new URLSearchParams({
  "mcp-agent": AGENT.label,
  "mcp-agent-cwd": AGENT.cwd,
}).toString()

const selectedModel = () =>
  (
    JSON.parse(localStorage.getItem("ai.assistant.settings") ?? "{}") as {
      selectedModel?: string
    }
  ).selectedModel

// The console as a pairing link opens it, with an API model selected and the
// chat closed, as Layout mounts the launcher.
const saveSettings = (choice: Partial<AiAssistantSettings>) =>
  localStorage.setItem(
    "ai.assistant.settings",
    JSON.stringify({
      ...JSON.parse(
        fixtures.getOpenAIConfiguredSettings()["ai.assistant.settings"],
      ),
      ...choice,
    }),
  )

const openConsole = (search: string, choice: Partial<AiAssistantSettings>) => {
  saveSettings(choice)
  const original = window.WebSocket
  installFakeWebSocket(window)
  const transport = window.WebSocket
  window.WebSocket = original
  vi.stubGlobal("WebSocket", transport)
  history.replaceState(null, "", `/${search}`)
  render(
    <ThemeProvider theme={darkTheme}>
      <TooltipProvider>
        <Provider store={createStore(rootReducer)}>
          <LocalStorageProvider>
            <AIConversationProvider>
              <MCPBridgeProvider>
                <AIStatusProvider>
                  <div id="side-panel-right" />
                  <AIChatWindowLazy />
                  <LocalAgentChatLauncher />
                  <MCPBridgeStatus />
                </AIStatusProvider>
              </MCPBridgeProvider>
            </AIConversationProvider>
          </LocalStorageProvider>
        </Provider>
      </TooltipProvider>
    </ThemeProvider>,
  )
}

const openPairingLink = async (
  linkParams: string,
  choice: Partial<AiAssistantSettings> = { selectedModel: API_MODEL },
) => {
  openConsole(
    `?mcp-pair=1&mcp-ws=${encodeURIComponent(TEST_BRIDGE_URL)}&mcp-token=${TEST_BRIDGE_TOKEN}&${linkParams}`,
    choice,
  )
  await waitFor(() =>
    expect(getByHook("mcp-pair-consent-connect")).toBeVisible(),
  )
}

const enterByHand = async () => {
  if (!queryByHook("mcp-pair-popover"))
    await userEvent.click(getByHook("mcp-status-pill"))
  if (!queryByHook("mcp-pair-token-input"))
    await userEvent.click(getByHook("mcp-pair-manual-toggle"))
  await userEvent.clear(getByHook("mcp-pair-url-input"))
  await userEvent.type(getByHook("mcp-pair-url-input"), TEST_BRIDGE_URL)
  await userEvent.clear(getByHook("mcp-pair-token-input"))
  await userEvent.type(getByHook("mcp-pair-token-input"), TEST_BRIDGE_TOKEN)
  await userEvent.click(getByHook("mcp-pair-submit"))
}

// The latest connection says hello, and the server answers it.
const answerHello = async (ack: Record<string, unknown>) => {
  await waitFor(() =>
    expect(win.__mcpFakeWS.framesOfType("hello")).toHaveLength(1),
  )
  act(() => win.__mcpFakeWS.helloAck(ack))
}

const closeWith = (code: number) =>
  act(() =>
    (
      win.__mcpFakeWS as unknown as {
        _dispatch: (type: string, event: object) => void
      }
    )._dispatch("close", { code, reason: "" }),
  )

const approve = async () => {
  await waitFor(() =>
    expect(getByHook("mcp-pair-consent-workspace")).toBeVisible(),
  )
  await userEvent.click(getByHook("mcp-pair-consent-connect"))
}

const pickApiModel = async () => {
  await userEvent.click(getByHook("chat-model-picker"))
  await userEvent.type(
    screen.getByRole("combobox", { name: "Search models" }),
    API_MODEL_LABEL,
  )
  await userEvent.click(
    getAllByHook("chat-model-picker-option").find((option) =>
      option.textContent?.includes(API_MODEL_LABEL),
    )!,
  )
  expect(selectedModel()).toBe(API_MODEL)
}

const acceptWith = async (ack: Record<string, unknown>) => {
  await userEvent.click(getByHook("mcp-pair-consent-connect"))
  await answerHello(ack)
}

it("opens a blank chat with the agent selected once the agent of an accepted link says hello", async () => {
  // Given a link from the connect command, with an API model selected
  await openPairingLink(AGENT_LINK)
  expect(selectedModel()).toBe(API_MODEL)
  expect(queryByHook("ai-chat-window")).not.toBeInTheDocument()

  // When the user accepts and the agent answers hello
  await acceptWith({ agent: AGENT })

  // Then the chat opens, blank, and the next question goes to the agent
  await waitFor(() => expect(getByHook("ai-chat-window")).toBeVisible())
  expect(getLocalAgentChannel()?.info).toEqual(AGENT)
  expect(selectedModel()).toBe(LOCAL_AGENT_MODEL)
  expect(getByHook("chat-input-textarea")).toHaveValue("")
  expect(queryByHook("chat-message-user")).not.toBeInTheDocument()
  expect(fetch).not.toHaveBeenCalled()

  // When the user dismisses the connected dialog, picks the API model again,
  // and the same connection says hello again after a reconnect
  await userEvent.click(getByHook("mcp-pair-consent-cancel"))
  await waitFor(() =>
    expect(queryByHook("mcp-pair-consent-cancel")).not.toBeInTheDocument(),
  )
  await pickApiModel()
  act(() => win.__mcpFakeWS.helloAck({ agent: AGENT, resumed: true }))

  // Then only the accepted link chose the agent
  expect(selectedModel()).toBe(API_MODEL)
  expect(getByHook("chat-model-picker")).toHaveTextContent(API_MODEL_LABEL)
})

it("waits for the reconnect handshake before showing a retained agent as connected in settings", async () => {
  // Given a ready agent whose session can resume
  await openPairingLink(AGENT_LINK)
  await acceptWith({ agent: AGENT })
  const channel = getLocalAgentChannel()
  act(() =>
    win.__mcpFakeWS.receive({
      v: PROTOCOL_VERSION,
      type: "agent_status",
      state: "ready",
      config: null,
      error: null,
    }),
  )
  await userEvent.click(getByHook("mcp-pair-consent-cancel"))

  // When the replacement socket opens but has not acknowledged hello
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
  act(() => {
    win.__mcpFakeWS.close()
    document.dispatchEvent(new Event("visibilitychange"))
  })
  const retry = win.__mcpFakeSockets[1]
  await waitFor(() => expect(retry.framesOfType("hello")).toHaveLength(1))
  await userEvent.click(
    screen.getByRole("button", { name: "Assistant settings" }),
  )
  const tab = screen.getByRole("tab", { name: /Mock local agent/ })
  const panel = within(getByHook("ai-settings-local-agent"))
  const pill = getByHook("mcp-status-pill")
  expect(pill).toHaveTextContent("Mock local agent connecting…")
  expect(tab).toHaveAccessibleName("Mock local agent Connecting")
  expect(panel.getByText("Connecting")).toBeVisible()
  expect(getByHook("permissions-trigger")).toBeDisabled()
  expect(getByHook("ai-settings-disconnect-agent")).toBeEnabled()

  // Then the acknowledgement alone restores the retained ready state
  act(() => retry.helloAck({ agent: AGENT, resumed: true }))
  expect(getLocalAgentChannel()).toBe(channel)
  expect(pill).toHaveTextContent("Mock local agent connected")
  expect(tab).toHaveAccessibleName("Mock local agent Connected")
  expect(panel.getByText("Connected")).toBeVisible()
  expect(getByHook("permissions-trigger")).toBeEnabled()
  expect(getByHook("ai-settings-disconnect-agent")).toBeEnabled()
})

it("keeps the API model that stands in for an accepted link's agent when another tab picks one", async () => {
  // Given the agent already selected by an earlier link, with GPT 5 behind it
  await openPairingLink(AGENT_LINK, {
    selectedModel: LOCAL_AGENT_MODEL,
    localAgent: { apiModel: "openai:gpt-5" },
  })
  await acceptWith({ agent: AGENT })
  await waitFor(() => expect(getByHook("ai-chat-window")).toBeVisible())

  // When another tab picks GPT 5 Mini, and the agent stops
  saveSettings({ selectedModel: API_MODEL })
  fireEvent(window, new StorageEvent("storage", { key: null }))
  act(() => win.__mcpFakeWS.helloAck({}))

  // Then GPT 5 answers in the agent's place
  await waitFor(() => expect(getLocalAgentChannel()).toBeNull())
  expect(getByHook("chat-model-picker")).toHaveAccessibleName("Model: GPT 5")
})

it("keeps the chat closed and the API model selected when a terminal agent's link is accepted", async () => {
  // Given a link from a coding agent that works from the terminal
  await openPairingLink("mcp-client=claude-code")

  // When the user accepts and the bridge answers hello without an agent
  await acceptWith({ mcpClient: { name: "claude-code" } })

  // Then the chat stays closed and the API model stays selected
  await waitFor(() => expect(getLocalAgentChannel()).toBeNull())
  expect(queryByHook("ai-chat-window")).not.toBeInTheDocument()
  expect(selectedModel()).toBe(API_MODEL)
})

it.each([
  { attempt: "at once", takenOver: false },
  { attempt: "with Try again after another tab took over", takenOver: true },
])(
  "opens a chat with an agent connected by address and key once the user approves it: $attempt",
  async ({ takenOver }) => {
    // Given an API model selected, and an address and key entered by hand
    openConsole("", { selectedModel: API_MODEL })
    await enterByHand()
    if (takenOver) {
      closeWith(4001)
      await userEvent.click(getByHook("mcp-pair-submit"))
    }

    // When the server answers with a chat agent
    await answerHello({ agent: AGENT })

    // Then nothing changes before the user approves
    await waitFor(() =>
      expect(getByHook("mcp-pair-consent-workspace")).toHaveTextContent(
        AGENT.cwd,
      ),
    )
    expect(queryByHook("ai-chat-window")).not.toBeInTheDocument()
    expect(selectedModel()).toBe(API_MODEL)

    // And the approval opens the chat with the agent selected
    await approve()
    await waitFor(() => expect(getByHook("ai-chat-window")).toBeVisible())
    expect(getLocalAgentChannel()?.info).toEqual(AGENT)
    expect(selectedModel()).toBe(LOCAL_AGENT_MODEL)
  },
)
