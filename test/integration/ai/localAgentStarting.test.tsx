// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { expect, it, vi } from "vitest"
import {
  confirmAgentReconsent,
  fixtures,
  getAllByHook,
  getByHook,
  openChat,
  queryByHook,
  renderChat,
  sendMessage,
} from "./support/chatHarness"
import { Button } from "../../../src/components/Button"
import { useMCPBridge } from "../../../src/providers/MCPBridgeProvider"
import type { AiAssistantSettings } from "../../../src/providers/LocalStorageProvider/types"
import type {
  AgentPromptMessage,
  AgentStatusMessage,
  AgentTurnResult,
} from "../../../src/utils/localAgent/protocol"
import { LOCAL_AGENT_MODEL } from "../../../src/utils/localAgent/localAgentModel"
import { EXPECTED_MCP_VERSION as v } from "../../../src/utils/mcp/protocolVersion"
import {
  installFakeWebSocket,
  TEST_BRIDGE_TOKEN,
  TEST_BRIDGE_URL,
  type BridgeTestWindow,
} from "../../e2e/utils/mcpFakeWebSocket"

const win = window as unknown as BridgeTestWindow
const REVIEW = { name: "review", description: "Review changes", hint: null }

const report = (
  state: AgentStatusMessage["state"],
  reported: Partial<AgentStatusMessage> = {},
) =>
  act(() =>
    win.__mcpFakeWS.receive({
      v,
      type: "agent_status",
      state,
      config: null,
      error: state === "error" ? "Sign in, then try again." : null,
      commands: [],
      acceptsImages: false,
      ...reported,
    }),
  )

const ConnectBridge = () => {
  const { connect } = useMCPBridge()
  return (
    <Button onClick={() => connect(TEST_BRIDGE_URL, TEST_BRIDGE_TOKEN)}>
      Connect fake bridge
    </Button>
  )
}

const openChatWithAgent = async () => {
  const original = window.WebSocket
  installFakeWebSocket(window)
  const transport = window.WebSocket
  window.WebSocket = original
  vi.stubGlobal("WebSocket", transport)
  const settings = JSON.parse(
    fixtures.getOpenAIConfiguredSettings()["ai.assistant.settings"],
  ) as AiAssistantSettings
  renderChat(
    "openai",
    <ConnectBridge />,
    { ...settings, selectedModel: LOCAL_AGENT_MODEL },
    { bridge: true },
  )
  await userEvent.click(
    screen.getByRole("button", { name: "Connect fake bridge" }),
  )
  await waitFor(() =>
    expect(win.__mcpFakeWS.framesOfType("hello")).toHaveLength(1),
  )
  act(() =>
    win.__mcpFakeWS.helloAck({
      agent: { id: "claude", label: "Claude Code", cwd: "/tmp/mock" },
    }),
  )
  report("ready")
  await confirmAgentReconsent()
  await openChat()
}

const prompts = () =>
  win.__mcpFakeWS.framesOfType(
    "agent_prompt",
  ) as unknown as AgentPromptMessage[]
const sentPrompt = async (count: number) => {
  await waitFor(() => expect(prompts()).toHaveLength(count))
  return prompts()[count - 1]
}

const endTurn = (
  { conversationId, turnId }: AgentPromptMessage,
  result: AgentTurnResult = {
    outcome: "completed",
    stopReason: "end_turn",
    usage: null,
  },
) => {
  const ids = { v, conversationId, turnId }
  act(() => {
    win.__mcpFakeWS.receive({
      ...ids,
      type: "agent_update",
      update: { kind: "dispatched" },
    })
    win.__mcpFakeWS.receive({ ...ids, type: "agent_turn_end", result })
  })
}

const attachImage = async () => {
  await userEvent.upload(
    getByHook("chat-attach-image-input"),
    new File(["chart"], "chart.png", { type: "image/png" }),
  )
  await screen.findByRole("img", { name: "Attachment 1" })
}
const pasteImage = () =>
  fireEvent.paste(getByHook("chat-input-textarea"), {
    clipboardData: {
      items: [
        {
          kind: "file",
          type: "image/png",
          getAsFile: () =>
            new File(["chart"], "chart.png", { type: "image/png" }),
        },
      ],
      getData: () => "",
    },
  })
const alertText = () => queryByHook("chat-attach-error")?.textContent ?? null
const supported = { commands: [REVIEW], acceptsImages: true }

// Brings the agent to a state in which it has not said what it takes.
const reportNothing = (state: "starting" | "error") => {
  report("starting")
  if (state === "error") report("error")
}

it.each([
  {
    state: "starting",
    attach: "Claude Code is still starting. Attach the image once it is ready.",
    send: "Claude Code is still starting. Send the image once it is ready.",
  },
  {
    state: "error",
    attach:
      "Claude Code is unavailable. Start it again, then attach the image.",
    send: "Claude Code is unavailable. Start it again, then send the image.",
  },
] as const)(
  "says what to do with an image while the agent is in state $state, until it is ready",
  async ({ state, attach, send }) => {
    // Given an agent that has not said yet whether it reads images
    await openChatWithAgent()
    reportNothing(state)

    // When the user pastes an image
    pasteImage()

    // Then it is not attached, and the alert goes once the agent is ready
    expect(alertText()).toBe(attach)
    expect(queryByHook("chat-image-attachments")).toBeNull()
    report("starting")
    report("ready", supported)
    expect(alertText()).toBeNull()

    // And the same holds for sending an image attached before a restart
    await attachImage()
    reportNothing(state)
    await sendMessage("Describe the chart")
    expect(alertText()).toBe(send)
    expect(prompts()).toHaveLength(0)
    report("starting")
    report("ready", supported)
    expect(alertText()).toBeNull()
    await userEvent.click(getByHook("chat-send-button"))
    const { prompt } = await sentPrompt(1)
    expect(prompt.map(({ type }) => type)).toEqual(["text", "image"])
  },
)

it("drops the alert about the queued message once that message is sent", async () => {
  // Given a message that waits for the answer, and a command it cannot take
  await openChatWithAgent()
  report("ready", supported)
  await sendMessage("Show my tables")
  const first = await sentPrompt(1)
  await sendMessage("Group them by size")
  await sendMessage("/review")
  expect(alertText()).toBe("Agent commands must send separately.")

  // When the answer ends
  endTurn(first)

  // Then the waiting message is sent, and the command stays as a draft
  await sentPrompt(2)
  await waitFor(() => expect(alertText()).toBeNull())
  expect(getByHook("chat-input-textarea")).toHaveValue("/review")
})

it.each([
  { kind: "image", state: "starting", reason: "Waiting for Claude Code" },
  {
    kind: "command",
    state: "error",
    reason: "Claude Code is unavailable. Start it again, then retry.",
  },
] as const)(
  "says why Retry of a message with $kind waits in state $state, until the agent is ready",
  async ({ kind, state, reason }) => {
    // Given a failed message, and an agent that starts again
    await openChatWithAgent()
    report("ready", supported)
    if (kind === "image") await attachImage()
    await sendMessage(kind === "image" ? "Describe the chart" : "/review")
    endTurn(await sentPrompt(1), { outcome: "failed", error: "Limit reached." })
    await waitFor(() => expect(getByHook("retry-button")).toBeEnabled())

    // When
    reportNothing(state)

    // Then
    expect(getByHook("retry-button")).toBeDisabled()
    expect(getByHook("retry-button")).toHaveAttribute("title", reason)

    // And once the agent is ready, Retry sends the message
    report("starting")
    report("ready", supported)
    await userEvent.click(getByHook("retry-button"))
    const { prompt } = await sentPrompt(2)
    expect(prompt.at(-1)).toMatchObject(
      kind === "image" ? { type: "image" } : { text: "/review" },
    )
  },
)

it.each([true, false])(
  "moves unsent images to the new chat, where the agent reads images: %s",
  async (acceptsImages) => {
    // Given a chat with an answer, and a text with an image that was not sent
    await openChatWithAgent()
    report("ready", { acceptsImages: true })
    await sendMessage("Hello")
    const first = await sentPrompt(1)
    endTurn(first)
    await waitFor(() => expect(getByHook("chat-window-new")).toBeEnabled())
    await attachImage()
    await userEvent.type(getByHook("chat-input-textarea"), "Describe it")

    // When the user opens a new chat, and the agent reads images or not
    await userEvent.click(getByHook("chat-window-new"))
    await waitFor(() => expect(getByHook("chat-blank-state")).toBeVisible())
    report("ready", { acceptsImages })

    // Then all is in the new chat's box, and goes out unless the agent
    // cannot read images
    expect(screen.getByRole("img", { name: "Attachment 1" })).toBeVisible()
    expect(getByHook("chat-input-textarea")).toHaveValue("Describe it")
    await userEvent.click(getByHook("chat-send-button"))
    if (acceptsImages) {
      const second = await sentPrompt(2)
      expect(second.conversationId).not.toBe(first.conversationId)
      expect(second.prompt.filter(({ type }) => type === "image")).toEqual([
        { type: "image", mimeType: "image/png", data: btoa("chart") },
      ])
      return
    }
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Change to an agent that reads images, or remove the attachments.",
    )
    expect(prompts()).toHaveLength(1)
    expect(getByHook("chat-input-textarea")).toHaveValue("Describe it")
  },
)

it.each([
  {
    state: "starting",
    triggerName: "Model: Claude Code (starting)",
    triggerTitle: "Starting Claude Code",
  },
  {
    state: "error",
    triggerName: "Model: Claude Code (unavailable)",
    triggerTitle: "Sign in, then try again.",
  },
] as const)(
  "shows the selected agent's $state status in the open drawer and restarts from an error",
  async ({ state, triggerName, triggerTitle }) => {
    // Given an open chat drawer with the local agent selected
    await openChatWithAgent()

    // When the agent enters state without opening any popover
    reportNothing(state)

    // Then the closed model trigger reflects the state, and error shows an inline restart notice
    const trigger = getByHook("chat-model-picker")
    expect(trigger).toHaveAccessibleName(triggerName)
    expect(trigger).toHaveAttribute("title", triggerTitle)
    if (state === "starting") {
      expect(queryByHook("chat-agent-error")).toBeNull()
      report("ready")
      expect(trigger).toHaveAccessibleName("Model: Claude Code")
      return
    }

    const notice = getByHook("chat-agent-error")
    expect(notice).toHaveTextContent("Sign in, then try again.")
    const restart = screen.getByRole("button", { name: "Start again" })
    expect(notice).toContainElement(restart)

    // When the user clicks Start again
    await userEvent.click(restart)

    // Then the bridge receives agent_restart, and recovery clears the error notice
    expect(win.__mcpFakeWS.framesOfType("agent_restart")).toHaveLength(1)
    report("starting")
    expect(queryByHook("chat-agent-error")).toBeNull()
    expect(trigger).toHaveAccessibleName("Model: Claude Code (starting)")
    report("ready")
    expect(trigger).toHaveAccessibleName("Model: Claude Code")

    // And switching to an API model hides the inline error notice while the agent stays in error
    reportNothing("error")
    expect(getByHook("chat-agent-error")).toBeVisible()
    await userEvent.click(getByHook("chat-input-textarea"))
    await userEvent.keyboard("/model gpt 5 mini{Enter}")
    expect(queryByHook("chat-agent-error")).toBeNull()
    expect(getByHook("chat-model-picker")).toHaveAccessibleName(
      "Model: GPT 5 Mini",
    )
  },
)

it.each([
  {
    state: "starting",
    message: "Claude Code is still starting. Set the effort once it is ready.",
  },
  {
    state: "error",
    message: "Claude Code is unavailable. Start it again, then set the effort.",
  },
] as const)(
  "hides pending effort and gives state-accurate /effort guidance in state $state",
  async ({ state, message }) => {
    // Given a local agent in state with no reported config
    await openChatWithAgent()
    reportNothing(state)

    // Then neither the effort picker nor the / menu offers effort
    expect(queryByHook("chat-effort-picker")).toBeNull()
    const input = getByHook("chat-input-textarea")
    await userEvent.click(input)
    await userEvent.keyboard("/")
    expect(
      getAllByHook("chat-command-option").map((option) => option.textContent),
    ).toEqual([expect.stringMatching(/^\/model/)])

    // When the user runs /effort with a level
    await userEvent.clear(input)
    await userEvent.keyboard("/effort high{Enter}")

    // Then the chat shows state-accurate copy and sends nothing to the agent
    expect(getByHook("chat-command-error")).toHaveTextContent(message)
    expect(prompts()).toHaveLength(0)

    // When the user runs /effort without a level
    await userEvent.clear(input)
    await userEvent.keyboard("/effort{Enter}")

    // Then the transient menu shows the same copy and leaves on Escape
    expect(await screen.findByRole("menu")).toHaveTextContent(message)
    await userEvent.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
    expect(queryByHook("chat-effort-picker")).toBeNull()

    // And once ready with effort choices, the picker appears
    report("ready", {
      config: {
        model: null,
        effort: {
          id: "effort",
          current: "medium",
          choices: [
            { value: "low", name: "low", description: null, group: null },
            { value: "medium", name: "medium", description: null, group: null },
          ],
        },
      },
    })
    expect(getByHook("chat-effort-picker")).toHaveAccessibleName(
      "Effort: Medium",
    )
  },
)
