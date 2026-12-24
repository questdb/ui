// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import type { MCPBridgeClient } from "../../utils/mcp/MCPBridgeClient"
import { textOf, type HelloAckMessage } from "../../utils/mcp/types"
import type {
  AgentInboundMessage,
  AgentOutboundMessage,
} from "../../utils/localAgent/protocol"
import { EXPECTED_MCP_VERSION } from "../../utils/mcp/protocolVersion"
import type { ModelToolsClient } from "../../utils/ai/aiAssistant"
import { dispatchMCPTool } from "../../utils/mcp/dispatchMCPTool"
import {
  createPermissionsNoticeState,
  deferUntilSent,
} from "../../utils/mcp/deferUntilSent"
import {
  notebookGeneration,
  type NotebookFreshness,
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
  const reconnect = (agent = defaultAgent, resumed?: boolean) =>
    act(() => {
      online = true
      const ack: Partial<HelloAckMessage> = {
        agent,
        ...(resumed !== undefined && { resumed }),
      }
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

const dispatchCtxFor = (freshness: NotebookFreshness, conversationId = "c1") =>
  deferUntilSent(
    {
      modelToolsClient: {} as unknown as ModelToolsClient,
      freshness,
      metaToolContext: {
        getActiveBufferId: () => null,
        getWorkspace: () => null,
        getDigest: () => ({
          added: new Set(),
          deleted: new Set(),
          edited: new Set(),
          ran: new Map(),
          tabChanges: [],
        }),
      },
      getPermissions: () => DEFAULT_GRANTED,
      validateSql: () =>
        Promise.resolve({ query: "", columns: [], timestamp: 0 }),
    },
    {
      permissionsNotice: createPermissionsNoticeState(DEFAULT_GRANTED).of(
        conversationId,
        (live) => live,
      ),
      userActions: { capture: () => undefined },
      isOriginalConnection: () => true,
    },
  )

const startDeferredRead = (
  freshness: NotebookFreshness,
  bufferId: number,
  conversationId = "c1",
) => {
  const readAtGeneration = freshness.generation()
  const deferred = dispatchCtxFor(freshness, conversationId)
  deferred.ctx.freshness.recordRead(bufferId, 0, readAtGeneration)
  return deferred
}

const blindApplyNotebookState = (
  freshness: NotebookFreshness,
  bufferId: number,
  conversationId = "c1",
) =>
  dispatchMCPTool(
    {
      v: EXPECTED_MCP_VERSION,
      type: "tool_call",
      requestId: `r-apply-${conversationId}-${bufferId}`,
      name: "apply_notebook_state",
      arguments: { buffer_id: bufferId, cells: [{ value: "SELECT 999" }] },
      deadlineMs: 15_000,
      conversationId,
    },
    dispatchCtxFor(freshness, conversationId).ctx,
  )

it("resets only that conversation's freshness on needsHistory, blocks stale deferUntilSent reads, and preserves the retry turn's bound notebook read", async () => {
  const bridge = attachBridge()
  try {
    // Given c1 and c2 both hold fresh baselines for buffer 2, and c1 has an in-flight read from its dead session
    bridge.receive({
      v: EXPECTED_MCP_VERSION,
      type: "agent_status",
      state: "ready",
      config: null,
      error: null,
    })
    const deadC1Freshness = bridge.result.current.freshnessFor("c1")
    deadC1Freshness.recordRead(2, 0)
    const inflightDeadRead = startDeferredRead(deadC1Freshness, 2)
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

    // When the bridge reports needsHistory on the live WebSocket, the dead in-flight read settles, and Turn 2 retries with its bound notebook snapshot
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
    inflightDeadRead.settle(true)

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
    bridge.receive({
      v: EXPECTED_MCP_VERSION,
      type: "agent_update",
      conversationId: "c1",
      turnId: retryPrompt.turnId,
      update: { kind: "thought_chunk", text: "Working" },
    })

    // Then c1 gets a fresh baseline that rejects blind writes to buffer 2 with STATE_NOT_FETCHED, keeps Turn 2's bound buffer 1 fresh, and leaves c2 intact
    const nextC1Freshness = bridge.result.current.freshnessFor("c1")
    expect(nextC1Freshness).not.toBe(deadC1Freshness)
    expect(deadC1Freshness.assertFresh(2)).toBe("not_fetched")
    expect(nextC1Freshness.assertFresh(2)).toBe("not_fetched")
    const blindWrite = await blindApplyNotebookState(nextC1Freshness, 2, "c1")
    expect(blindWrite.isError).toBe(true)
    expect(textOf(blindWrite.content[0])).toMatch(/STATE_NOT_FETCHED/)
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

it("resets all conversations' freshness on agent_restart, status loss, and resumed:false, while preserving freshness across resumed reconnects", async () => {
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

    // When channel.restart() sends agent_restart while an old read is still in flight
    const preRestartC1 = bridge.result.current.freshnessFor("c1")
    const inflightBeforeRestart = startDeferredRead(preRestartC1, 2)
    act(() => {
      bridge.result.current.channel?.restart()
    })
    inflightBeforeRestart.settle(true)

    // Then all conversations are reset, the dead in-flight read cannot re-seed freshness, and blind writes return STATE_NOT_FETCHED
    expect(preRestartC1.assertFresh(2)).toBe("not_fetched")
    for (const conversationId of ["c1", "c2"]) {
      const freshness = bridge.result.current.freshnessFor(conversationId)
      expect(freshness.assertFresh(2)).toBe("not_fetched")
      const blindWrite = await blindApplyNotebookState(
        freshness,
        2,
        conversationId,
      )
      expect(blindWrite.isError).toBe(true)
      expect(textOf(blindWrite.content[0])).toMatch(/STATE_NOT_FETCHED/)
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

    // When both read again after recovery and reconnect announces resumed: false, in-flight reads and baselines reset
    bridge.receive({
      v: EXPECTED_MCP_VERSION,
      type: "agent_status",
      state: "ready",
      config: null,
      error: null,
    })
    const preNonResumedC1 = bridge.result.current.freshnessFor("c1")
    preNonResumedC1.recordRead(2, 0)
    const inflightBeforeDrop = startDeferredRead(preNonResumedC1, 2)
    bridge.result.current.freshnessFor("c2").recordRead(2, 0)
    bridge.pause()
    bridge.reconnect(undefined, false)
    inflightBeforeDrop.settle(true)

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
