// @vitest-environment jsdom
import React from "react"
import { act, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { expect, it, vi } from "vitest"
import {
  confirmAgentReconsent,
  fixtures,
  openChat,
  renderChat,
  sendMessage,
} from "./support/chatHarness"
import { Button } from "../../../src/components/Button"
import { useMCPBridge } from "../../../src/providers/MCPBridgeProvider"
import type { AiAssistantSettings } from "../../../src/providers/LocalStorageProvider/types"
import { NotebookWorkspaceBridge } from "../../../src/scenes/Editor/Notebook/NotebookWorkspaceBridge"
import { db } from "../../../src/store/db"
import { aiConversationStore } from "../../../src/store/aiConversations"
import { LOCAL_AGENT_MODEL } from "../../../src/utils/localAgent/localAgentModel"
import { EXPECTED_MCP_VERSION as v } from "../../../src/utils/mcp/protocolVersion"
import {
  installFakeWebSocket,
  TEST_BRIDGE_TOKEN,
  TEST_BRIDGE_URL,
  type BridgeTestWindow,
} from "../../e2e/utils/mcpFakeWebSocket"

const win = window as unknown as BridgeTestWindow
const ConnectBridge = () => {
  const { connect } = useMCPBridge()
  return (
    <Button onClick={() => connect(TEST_BRIDGE_URL, TEST_BRIDGE_TOKEN)}>
      Connect fake bridge
    </Button>
  )
}

const promptChatAgent = async () => {
  const original = window.WebSocket
  installFakeWebSocket(window)
  const transport = window.WebSocket
  window.WebSocket = original
  vi.stubGlobal("WebSocket", transport)
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
  renderChat(
    "openai",
    <>
      <ConnectBridge />
      <NotebookWorkspaceBridge />
    </>,
    {
      ...(JSON.parse(
        fixtures.getOpenAIConfiguredSettings()["ai.assistant.settings"],
      ) as AiAssistantSettings),
      selectedModel: LOCAL_AGENT_MODEL,
    },
    { bridge: true, withEditor: true },
  )
  await userEvent.click(
    await screen.findByRole("button", { name: "Connect fake bridge" }),
  )
  await waitFor(() =>
    expect(win.__mcpFakeWS.framesOfType("hello")).toHaveLength(1),
  )
  const bridge = win.__mcpFakeWS
  act(() => {
    bridge.helloAck({
      v,
      agent: { id: "mock-local", label: "Mock local agent", cwd: "/tmp/mock" },
    })
    bridge.receive({
      v,
      type: "agent_status",
      state: "ready",
      config: null,
      error: null,
    })
  })
  await confirmAgentReconsent()
  await openChat()
  await sendMessage("Create a notebook with a chart of trades.")
  await waitFor(() =>
    expect(bridge.framesOfType("agent_prompt")).toHaveLength(1),
  )
  const conversationId = bridge.framesOfType("agent_prompt")[0]
    .conversationId as string
  const createNotebook = (requestId: string, label: string) =>
    bridge.receive({
      v,
      type: "tool_call",
      requestId,
      name: "create_notebook",
      arguments: { label },
      deadlineMs: null,
      conversationId,
    })
  return { bridge, conversationId, createNotebook }
}

it("keeps the first notebook as chat context when agent creations overlap", async () => {
  // Given an unbound chat with the notebook workspace mounted
  const { bridge, conversationId, createNotebook } = await promptChatAgent()

  // When the agent creates two notebooks without waiting for the first result
  act(() => {
    createNotebook("create-trades", "Trades")
    createNotebook("create-quotes", "Quotes")
  })
  await waitFor(() =>
    expect(bridge.framesOfType("tool_result")).toEqual([
      expect.objectContaining({ requestId: "create-trades", isError: false }),
      expect.objectContaining({ requestId: "create-quotes", isError: false }),
    ]),
  )

  // Then the saved binding points at the first notebook without a context badge
  const trades = await db.buffers.get({ label: "Trades" })
  expect(trades?.id).toBeDefined()
  expect(
    (await aiConversationStore.getMeta(conversationId))?.notebookBufferId,
  ).toBe(trades?.id)
  expect(
    screen.queryByRole("button", { name: /^Chat context:/ }),
  ).not.toBeInTheDocument()
})
