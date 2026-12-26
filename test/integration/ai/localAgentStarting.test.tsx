// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { expect, it, vi } from "vitest"
import {
  confirmAgentReconsent,
  fixtures,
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

it("keeps saying that an agent reads no images after it stopped, until a model reads them", async () => {
  // Given an agent that reported no image support, and then stopped
  await openChatWithAgent()
  await userEvent.type(getByHook("chat-input-textarea"), "Show my tables")
  report("error")

  // When
  pasteImage()

  // Then the alert says so
  expect(alertText()).toBe("Claude Code does not read images.")
  report("starting")
  report("ready", supported)
  expect(alertText()).toBeNull()

  // And it also goes when the text is sent without the image
  report("ready")
  pasteImage()
  expect(alertText()).toBe("Claude Code does not read images.")
  await userEvent.click(getByHook("chat-send-button"))
  await sentPrompt(1)
  expect(alertText()).toBeNull()
})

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
  { kind: "command", state: "starting", reason: "Waiting for Claude Code" },
  {
    kind: "image",
    state: "error",
    reason: "Claude Code is unavailable. Start it again, then retry.",
  },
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
    // Given a chat with an answer, and a text with two images that was not
    // sent, the second image still being read
    await openChatWithAgent()
    report("ready", { acceptsImages: true })
    await sendMessage("Hello")
    const first = await sentPrompt(1)
    endTurn(first)
    await waitFor(() => expect(getByHook("chat-window-new")).toBeEnabled())
    await attachImage()
    await userEvent.type(getByHook("chat-input-textarea"), "Describe them")
    let finishReading!: () => void
    const readAsDataURL = vi
      .spyOn(FileReader.prototype, "readAsDataURL")
      .mockImplementationOnce(function (this: FileReader, file) {
        readAsDataURL.mockRestore()
        finishReading = () => this.readAsDataURL(file)
      })
    fireEvent.change(getByHook("chat-attach-image-input"), {
      target: {
        files: [new File(["map"], "map.png", { type: "image/png" })],
      },
    })

    // When the user opens a new chat, and the agent reads images or not
    await userEvent.click(getByHook("chat-window-new"))
    await waitFor(() => expect(getByHook("chat-blank-state")).toBeVisible())
    act(finishReading)
    await screen.findByRole("img", { name: "Attachment 2" })
    report("ready", { acceptsImages })

    // Then all is in the new chat's box, and goes out unless the agent
    // cannot read images
    expect(screen.getByRole("img", { name: "Attachment 1" })).toBeVisible()
    expect(getByHook("chat-input-textarea")).toHaveValue("Describe them")
    await userEvent.click(getByHook("chat-send-button"))
    if (acceptsImages) {
      const second = await sentPrompt(2)
      expect(second.conversationId).not.toBe(first.conversationId)
      expect(second.prompt.filter(({ type }) => type === "image")).toEqual([
        { type: "image", mimeType: "image/png", data: btoa("chart") },
        { type: "image", mimeType: "image/png", data: btoa("map") },
      ])
      return
    }
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Change to an agent that reads images, or remove the attachments.",
    )
    expect(prompts()).toHaveLength(1)
    expect(getByHook("chat-input-textarea")).toHaveValue("Describe them")
  },
)
