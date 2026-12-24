// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import type { MCPBridgeClient } from "../../utils/mcp/MCPBridgeClient"
import type { HelloAckMessage } from "../../utils/mcp/types"
import type {
  AgentInboundMessage,
  AgentOutboundMessage,
} from "../../utils/localAgent/protocol"
import { EXPECTED_MCP_VERSION } from "../../utils/mcp/protocolVersion"
import { withLocalAgentPreferences } from "../../utils/localAgent/localAgentSettings"
import { DEFAULT_AI_ASSISTANT_SETTINGS } from "../LocalStorageProvider"
import { DEFAULT_GRANTED } from "../../utils/tools/permissions"
import { useLocalAgentConnection } from "./useLocalAgentConnection"

vi.mock("../../modules/ConsoleEventTracker", () => ({ trackEvent: vi.fn() }))

const attachBridge = () => {
  const initial = withLocalAgentPreferences(
    DEFAULT_AI_ASSISTANT_SETTINGS,
    "agent",
    { model: "model-a" },
  )
  const getPermissions = () => DEFAULT_GRANTED
  const hasSavedHistory = () => false
  const hook = renderHook(
    (settings) =>
      useLocalAgentConnection({
        aiAssistantSettings: settings,
        getPermissions,
        hasSavedHistory,
      }),
    { initialProps: initial },
  )
  const sent: AgentInboundMessage[] = []
  const listeners = new Map<string, (payload: unknown) => void>()
  let online = false
  const client = {
    on(event: string, handler: (payload: unknown) => void) {
      listeners.set(event, handler)
      return () => listeners.delete(event)
    },
    sendAgentMessage(frame: AgentInboundMessage) {
      if (!online) return false
      sent.push(frame)
      return true
    },
  } as unknown as MCPBridgeClient
  const attachment = hook.result.current.attachClient(client)
  const defaultAgent = {
    id: "agent",
    label: "Local agent",
    cwd: "/tmp/workspace",
  }
  const reconnect = (agent = defaultAgent) =>
    act(() => {
      online = true
      const ack: Partial<HelloAckMessage> = { agent }
      listeners.get("helloAck")?.(ack)
    })
  reconnect()
  return {
    ...hook,
    initial,
    reconnect,
    confirm: (agent = defaultAgent) =>
      act(() => {
        online = true
        attachment.acceptHelloAck({
          v: EXPECTED_MCP_VERSION,
          type: "hello_ack",
          sessionId: "s1",
          heartbeatIntervalMs: 5000,
          seenToolCount: 0,
          agent,
        })
      }),
    sent,
    detach: () => act(attachment.detach),
    pause: () => {
      online = false
    },
    giveUp: () =>
      act(() => {
        online = false
        listeners.get("status")?.("disconnected")
      }),
    // As MCPBridgeClient.disconnect: it announces the close, then closes.
    disconnect: () =>
      act(() => {
        listeners.get("closing")?.("user_disconnect")
        online = false
        listeners.get("status")?.("disconnected")
      }),
    receive: (frame: AgentOutboundMessage) =>
      act(() => {
        listeners.get("agentMessage")?.(frame)
      }),
    client,
  }
}

it("resends the latest preferences when the same bridge reconnects", () => {
  const bridge = attachBridge()
  try {
    expect(bridge.sent).toEqual([
      expect.objectContaining({ type: "agent_settings", model: "model-a" }),
    ])
    const originalChannel = bridge.result.current.channel
    bridge.pause()
    bridge.rerender(
      withLocalAgentPreferences(bridge.initial, "agent", { model: "model-b" }),
    )
    bridge.reconnect()

    expect(bridge.result.current.channel).toBe(originalChannel)
    expect(bridge.sent.at(-1)).toMatchObject({
      type: "agent_settings",
      model: "model-b",
    })
  } finally {
    bridge.detach()
  }
})

it("delivers Stop after a brief bridge interruption", () => {
  const bridge = attachBridge()
  try {
    const controller = new AbortController()
    void bridge.result.current.channel?.prompt({
      conversationId: "c1",
      text: "Summarize a sample",
      notebookRead: null,
      signal: controller.signal,
      onUpdate: vi.fn(),
      onToolStatus: vi.fn(),
    })
    bridge.pause()
    controller.abort()
    expect(bridge.sent.map((frame) => frame.type)).not.toContain("agent_cancel")
    bridge.reconnect()

    expect(
      bridge.sent.filter((frame) => frame.type === "agent_cancel"),
    ).toEqual([expect.objectContaining({ conversationId: "c1" })])
  } finally {
    bridge.detach()
  }
})

it.each([
  {
    loss: "the user disconnects",
    end: (bridge: ReturnType<typeof attachBridge>) => bridge.disconnect(),
    cancelled: ["c1"],
  },
  {
    loss: "the connection drops",
    end: (bridge: ReturnType<typeof attachBridge>) => bridge.pause(),
    cancelled: [],
  },
  {
    loss: "the console gives up on the bridge",
    end: (bridge: ReturnType<typeof attachBridge>) => bridge.giveUp(),
    cancelled: [],
  },
])(
  "cancels a running turn before closing only on an explicit Disconnect ($loss)",
  ({ end, cancelled }) => {
    const bridge = attachBridge()
    try {
      // Given a running turn
      void bridge.result.current.channel?.prompt({
        conversationId: "c1",
        text: "Summarize a sample",
        notebookRead: null,
        onUpdate: vi.fn(),
        onToolStatus: vi.fn(),
      })

      // When the connection ends
      end(bridge)

      // Then only an explicit Disconnect cancels the turn, while it can still
      // send; a lost connection leaves the turn to the bridge's grace
      expect(
        bridge.sent.flatMap((frame) =>
          frame.type === "agent_cancel" ? [frame.conversationId] : [],
        ),
      ).toEqual(cancelled)
    } finally {
      bridge.detach()
    }
  },
)

it("stops the turn a channel left running when its bridge comes back after the console gave up", () => {
  const bridge = attachBridge()
  try {
    // Given a running turn
    void bridge.result.current.channel?.prompt({
      conversationId: "c1",
      text: "Summarize a sample",
      notebookRead: null,
      onUpdate: vi.fn(),
      onToolStatus: vi.fn(),
    })
    const prompt = bridge.sent.find((frame) => frame.type === "agent_prompt")

    // When the console gives up on the bridge, then the bridge comes back
    bridge.giveUp()
    bridge.reconnect()

    // Then the new channel stops the turn, and aborts the tools it calls
    const channel = bridge.result.current.channel
    expect(
      bridge.sent.filter((frame) => frame.type === "agent_cancel"),
    ).toEqual([expect.objectContaining({ conversationId: "c1" })])
    expect(channel?.captureToolRequest(bridge.client, "c1")).toEqual({
      stopped: true,
    })
    bridge.receive({
      v: EXPECTED_MCP_VERSION,
      type: "agent_turn_end",
      conversationId: "c1",
      turnId: prompt?.type === "agent_prompt" ? prompt.turnId : "",
      result: { outcome: "completed", stopReason: "cancelled", usage: null },
    })
    expect(channel?.captureToolRequest(bridge.client, "c1")).toBeUndefined()
  } finally {
    bridge.detach()
  }
})

it.each([
  {
    change: "workspace",
    nextAgent: { id: "agent", label: "Local agent", cwd: "/tmp/other" },
  },
  {
    change: "agent id",
    nextAgent: {
      id: "other-agent",
      label: "Other agent",
      cwd: "/tmp/workspace",
    },
  },
])(
  "holds channel activation on reconnect when $change changes and replays buffered status once confirmed",
  ({ nextAgent }) => {
    const bridge = attachBridge()
    try {
      // Given an active local agent channel
      expect(bridge.result.current.channel?.info.cwd).toBe("/tmp/workspace")
      bridge.pause()

      // When reconnect announces a different workspace or agent id and sends agent_status while held
      bridge.reconnect(nextAgent)
      expect(bridge.result.current.channel).toBeNull()
      bridge.receive({
        v: EXPECTED_MCP_VERSION,
        type: "agent_status",
        state: "ready",
        config: null,
        error: null,
      })
      expect(bridge.result.current.channel).toBeNull()

      // Then explicit confirmation activates the new channel with the buffered ready status
      bridge.confirm(nextAgent)
      expect(bridge.result.current.channel?.info).toEqual(nextAgent)
      expect(bridge.result.current.channel?.getSnapshot().state).toBe("ready")
    } finally {
      bridge.detach()
    }
  },
)

it("does not reactivate or carry over left turns when reconnect after give-up changes workspace", () => {
  const bridge = attachBridge()
  try {
    // Given a running turn on /tmp/workspace before the console gives up
    void bridge.result.current.channel?.prompt({
      conversationId: "c1",
      text: "Summarize a sample",
      notebookRead: null,
      onUpdate: vi.fn(),
      onToolStatus: vi.fn(),
    })
    bridge.giveUp()

    // When the bridge returns with a different workspace
    const otherWorkspace = {
      id: "agent",
      label: "Local agent",
      cwd: "/tmp/other-workspace",
    }
    bridge.reconnect(otherWorkspace)

    // Then no channel is activated until confirmed, and old turns are not cancelled on the new workspace
    expect(bridge.result.current.channel).toBeNull()
    bridge.confirm(otherWorkspace)
    expect(bridge.result.current.channel?.info).toEqual(otherWorkspace)
    expect(
      bridge.sent.filter((frame) => frame.type === "agent_cancel"),
    ).toEqual([])
  } finally {
    bridge.detach()
  }
})
