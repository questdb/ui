// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import type { MCPBridgeClient } from "../../utils/mcp/MCPBridgeClient"
import type { HelloAckMessage } from "../../utils/mcp/types"
import type {
  AgentInboundMessage,
  AgentOutboundMessage,
  AgentResume,
} from "../../utils/localAgent/protocol"
import { EXPECTED_MCP_VERSION } from "../../utils/mcp/protocolVersion"
import {
  notebookGeneration,
  signalUserGlobalVariablesEdit,
} from "../../utils/notebooks/notebookFreshness"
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
  let agentResume: () => AgentResume | undefined = () => undefined
  const client = {
    setAgentResume(get: typeof agentResume) {
      agentResume = get
    },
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
  // As MCPBridgeProvider does once it accepts the announced agent.
  const reconnect = (agent = defaultAgent, resumed?: boolean) =>
    act(() => {
      online = true
      const ack: HelloAckMessage = {
        v: EXPECTED_MCP_VERSION,
        type: "hello_ack",
        sessionId: "s1",
        heartbeatIntervalMs: 5000,
        seenToolCount: 0,
        agent,
        ...(resumed !== undefined && { resumed }),
      }
      attachment.acceptHelloAck(ack)
    })
  reconnect()
  return {
    ...hook,
    initial,
    reconnect,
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
    receive: (frame: AgentOutboundMessage) =>
      act(() => {
        listeners.get("agentMessage")?.(frame)
      }),
    client,
    agentResume: () => agentResume(),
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

it("tells the bridge what the console has only while a chat shows its turns", () => {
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
    const running = {
      lastSeq: 0,
      turns: [expect.objectContaining({ conversationId: "c1" })],
    }
    expect(bridge.agentResume()).toEqual(running)

    // When the connection comes back, then comes back as a new one
    bridge.pause()
    bridge.reconnect(undefined, true)
    const resumed = bridge.agentResume()
    bridge.pause()
    bridge.reconnect(undefined, false)
    const replaced = bridge.agentResume()
    bridge.giveUp()

    // Then
    expect(resumed).toEqual(running)
    expect(replaced).toEqual({ lastSeq: 0, turns: [] })
    expect(bridge.agentResume()).toBeUndefined()
  } finally {
    bridge.detach()
  }
})

it.each([
  {
    workspace: "the same workspace",
    agent: undefined,
    cancelled: [expect.objectContaining({ conversationId: "c1" })],
    refusal: { stopped: true },
  },
  {
    workspace: "another workspace",
    agent: { id: "agent", label: "Local agent", cwd: "/tmp/other-workspace" },
    cancelled: [],
    refusal: undefined,
  },
])(
  "stops the turn a channel left running when its bridge comes back after the console gave up, only in $workspace",
  ({ agent, cancelled, refusal }) => {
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
      expect(bridge.result.current.channel).toBeNull()
      bridge.reconnect(agent)

      // Then the new channel stops its own workspace's turn, and refuses the
      // tools it calls until the agent ends it
      const channel = bridge.result.current.channel
      expect(
        bridge.sent.filter((frame) => frame.type === "agent_cancel"),
      ).toEqual(cancelled)
      expect(channel?.captureToolRequest(bridge.client, "c1")).toEqual(refusal)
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
  },
)

it("resets only that conversation's freshness on needsHistory, and keeps the retry turn's bound notebook read", async () => {
  const bridge = attachBridge()
  try {
    // Given c1 and c2 both hold fresh baselines for buffer 2
    bridge.receive({
      v: EXPECTED_MCP_VERSION,
      type: "agent_status",
      state: "ready",
      config: null,
      error: null,
    })
    const deadC1Freshness = bridge.result.current.freshnessFor("c1")
    deadC1Freshness.recordRead(2, 0)
    bridge.result.current.freshnessFor("c2").recordRead(2, 0)

    const turn2NotebookRead = {
      bufferId: 1,
      readSeq: 0,
      generation: notebookGeneration(),
    }
    const firstAttempt = bridge.result.current.channel?.prompt({
      conversationId: "c1",
      text: "Update both notebooks",
      continuesSession: true,
      notebookRead: turn2NotebookRead,
      onUpdate: vi.fn(),
      onToolStatus: vi.fn(),
    })
    const firstPrompt = bridge.sent.at(-1)
    if (firstPrompt?.type !== "agent_prompt") {
      throw new Error("Expected Turn 2 prompt")
    }

    // When the bridge reports needsHistory, and Turn 2 retries with its bound notebook snapshot
    bridge.receive({
      v: EXPECTED_MCP_VERSION,
      type: "agent_turn_end",
      conversationId: "c1",
      turnId: firstPrompt.turnId,
      result: {
        outcome: "failed",
        error: "The agent started a new session.",
        needsHistory: true,
      },
    })
    await expect(firstAttempt).resolves.toMatchObject({
      outcome: "failed",
      needsHistory: true,
    })

    const retryTurn = bridge.result.current.channel?.prompt({
      conversationId: "c1",
      text: "<earlier_conversation>...</earlier_conversation>\n\nUpdate both notebooks",
      notebookRead: turn2NotebookRead,
      onUpdate: vi.fn(),
      onToolStatus: vi.fn(),
    })
    const retryPrompt = bridge.sent.at(-1)
    if (retryPrompt?.type !== "agent_prompt") {
      throw new Error("Expected retried Turn 2 prompt")
    }
    for (const update of [
      { kind: "dispatched" },
      { kind: "thought_chunk", text: "Working" },
    ] as const)
      bridge.receive({
        v: EXPECTED_MCP_VERSION,
        type: "agent_update",
        conversationId: "c1",
        turnId: retryPrompt.turnId,
        update,
      })

    // Then c1 has to read buffer 2 again, Turn 2's bound buffer 1 is fresh, and c2 is left intact
    const nextC1Freshness = bridge.result.current.freshnessFor("c1")
    expect(nextC1Freshness).not.toBe(deadC1Freshness)
    expect(deadC1Freshness.assertFresh(2)).toBe("not_fetched")
    expect(nextC1Freshness.assertFresh(2)).toBe("not_fetched")
    expect(nextC1Freshness.assertFresh(1)).toBe("fresh")
    expect(bridge.result.current.freshnessFor("c2").assertFresh(2)).toBe(
      "fresh",
    )

    bridge.receive({
      v: EXPECTED_MCP_VERSION,
      type: "agent_turn_end",
      conversationId: "c1",
      turnId: retryPrompt.turnId,
      result: { outcome: "completed", stopReason: "end_turn", usage: null },
    })
    await retryTurn
  } finally {
    bridge.detach()
  }
})

it("resets all conversations' freshness on agent_restart, status loss, and resumed:false, while preserving freshness across resumed reconnects", () => {
  const bridge = attachBridge()
  try {
    // Given c1 and c2 both read buffer 2 on a ready connection
    bridge.receive({
      v: EXPECTED_MCP_VERSION,
      type: "agent_status",
      state: "ready",
      config: null,
      error: null,
    })
    bridge.result.current.freshnessFor("c1").recordRead(2, 0)
    bridge.result.current.freshnessFor("c2").recordRead(2, 0)

    // When a transient reconnect succeeds with resumed: true and ready status
    bridge.pause()
    bridge.reconnect(undefined, true)
    bridge.receive({
      v: EXPECTED_MCP_VERSION,
      type: "agent_status",
      state: "ready",
      config: null,
      error: null,
    })

    // Then both conversations keep their freshness baselines
    expect(bridge.result.current.freshnessFor("c1").assertFresh(2)).toBe(
      "fresh",
    )
    expect(bridge.result.current.freshnessFor("c2").assertFresh(2)).toBe(
      "fresh",
    )

    // When channel.restart() sends agent_restart
    const preRestartC1 = bridge.result.current.freshnessFor("c1")
    act(() => {
      bridge.result.current.channel?.restart()
    })

    // Then all conversations are reset
    expect(preRestartC1.assertFresh(2)).toBe("not_fetched")
    for (const conversationId of ["c1", "c2"]) {
      expect(
        bridge.result.current.freshnessFor(conversationId).assertFresh(2),
      ).toBe("not_fetched")
    }

    // When both read again and the agent crashes (ready -> error), all baselines reset
    bridge.result.current.freshnessFor("c1").recordRead(2, 0)
    bridge.result.current.freshnessFor("c2").recordRead(2, 0)
    bridge.receive({
      v: EXPECTED_MCP_VERSION,
      type: "agent_status",
      state: "error",
      config: null,
      error: "Agent process exited",
    })
    expect(bridge.result.current.freshnessFor("c1").assertFresh(2)).toBe(
      "not_fetched",
    )
    expect(bridge.result.current.freshnessFor("c2").assertFresh(2)).toBe(
      "not_fetched",
    )

    // When both read again after recovery and reconnect announces resumed: false, all baselines reset
    bridge.receive({
      v: EXPECTED_MCP_VERSION,
      type: "agent_status",
      state: "ready",
      config: null,
      error: null,
    })
    const preNonResumedC1 = bridge.result.current.freshnessFor("c1")
    preNonResumedC1.recordRead(2, 0)
    bridge.result.current.freshnessFor("c2").recordRead(2, 0)
    bridge.pause()
    bridge.reconnect(undefined, false)

    expect(preNonResumedC1.assertFresh(2)).toBe("not_fetched")
    expect(bridge.result.current.freshnessFor("c1").assertFresh(2)).toBe(
      "not_fetched",
    )
    expect(bridge.result.current.freshnessFor("c2").assertFresh(2)).toBe(
      "not_fetched",
    )
  } finally {
    bridge.detach()
  }
})

it("refreshes a continuing chat after a user global edit without letting a slow prompt overwrite a newer tool read", async () => {
  const bridge = attachBridge()
  try {
    // Given — Turn 1 records notebook 1 at seq 0 before a global variable edit
    bridge.receive({
      v: EXPECTED_MCP_VERSION,
      type: "agent_status",
      state: "ready",
      config: null,
      error: null,
    })
    const genBeforeGlobal = notebookGeneration()
    const turn1 = bridge.result.current.channel?.prompt({
      conversationId: "c1",
      text: "Check cell",
      notebookRead: { bufferId: 1, readSeq: 0, generation: genBeforeGlobal },
      onUpdate: vi.fn(),
      onToolStatus: vi.fn(),
    })
    const prompt1 = bridge.sent.at(-1)
    if (prompt1?.type !== "agent_prompt") {
      throw new Error("Expected Turn 1 prompt")
    }
    bridge.receive({
      v: EXPECTED_MCP_VERSION,
      type: "agent_update",
      conversationId: "c1",
      turnId: prompt1.turnId,
      update: { kind: "dispatched" },
    })
    bridge.receive({
      v: EXPECTED_MCP_VERSION,
      type: "agent_turn_end",
      conversationId: "c1",
      turnId: prompt1.turnId,
      result: { outcome: "completed", stopReason: "end_turn", usage: null },
    })
    await turn1
    expect(bridge.result.current.freshnessFor("c1").assertFresh(1)).toBe(
      "fresh",
    )

    // When — the user edits a global variable (seq stays 0, generation advances)
    signalUserGlobalVariablesEdit()
    expect(bridge.result.current.freshnessFor("c1").assertFresh(1)).toBe(
      "stale",
    )

    // And — Turn 2 carries the refreshed snapshot at the same seq with the newer generation
    const genAfterGlobal = notebookGeneration()
    const turn2 = bridge.result.current.channel?.prompt({
      conversationId: "c1",
      text: "Run cell with new global",
      notebookRead: { bufferId: 1, readSeq: 0, generation: genAfterGlobal },
      onUpdate: vi.fn(),
      onToolStatus: vi.fn(),
    })
    const prompt2 = bridge.sent.at(-1)
    if (prompt2?.type !== "agent_prompt") {
      throw new Error("Expected Turn 2 prompt")
    }
    bridge.receive({
      v: EXPECTED_MCP_VERSION,
      type: "agent_update",
      conversationId: "c1",
      turnId: prompt2.turnId,
      update: { kind: "dispatched" },
    })

    // Then — Turn 2's snapshot refreshes c1 to fresh
    expect(bridge.result.current.freshnessFor("c1").assertFresh(1)).toBe(
      "fresh",
    )
    bridge.receive({
      v: EXPECTED_MCP_VERSION,
      type: "agent_turn_end",
      conversationId: "c1",
      turnId: prompt2.turnId,
      result: { outcome: "completed", stopReason: "end_turn", usage: null },
    })
    await turn2

    // When — a tool read refreshes after another global edit before an older prompt dispatches
    const stalePromptGen = notebookGeneration()
    signalUserGlobalVariablesEdit()
    bridge.result.current
      .freshnessFor("c1")
      .recordRead(1, 0, notebookGeneration())
    expect(bridge.result.current.freshnessFor("c1").assertFresh(1)).toBe(
      "fresh",
    )
    const lateTurn = bridge.result.current.channel?.prompt({
      conversationId: "c1",
      text: "Late prompt",
      notebookRead: { bufferId: 1, readSeq: 0, generation: stalePromptGen },
      onUpdate: vi.fn(),
      onToolStatus: vi.fn(),
    })
    const latePrompt = bridge.sent.at(-1)
    if (latePrompt?.type !== "agent_prompt") {
      throw new Error("Expected late prompt")
    }
    bridge.receive({
      v: EXPECTED_MCP_VERSION,
      type: "agent_update",
      conversationId: "c1",
      turnId: latePrompt.turnId,
      update: { kind: "dispatched" },
    })

    // Then — the slow prompt does not downgrade the newer tool read back to stale
    expect(bridge.result.current.freshnessFor("c1").assertFresh(1)).toBe(
      "fresh",
    )
    bridge.receive({
      v: EXPECTED_MCP_VERSION,
      type: "agent_turn_end",
      conversationId: "c1",
      turnId: latePrompt.turnId,
      result: { outcome: "completed", stopReason: "end_turn", usage: null },
    })
    await lateTurn
  } finally {
    bridge.detach()
  }
})
