import { describe, expect, it } from "vitest"
import type { LocalAgentSnapshot } from "../../../utils/localAgent/localAgentChannel"
import { mcpClientOf, type McpClient } from "../../../utils/mcp/mcpClients"
import {
  CONNECTED_ELSEWHERE_ERROR,
  type MCPBridgeClientStatus,
} from "../../../utils/mcp/MCPBridgeClient"
import type { PendingPairAgent } from "../../../utils/mcp/mcpBridgeStorage"
import type { BridgeVersionMismatch } from "../../../utils/mcp/protocolVersion"
import {
  agentStatusOf,
  chatAgentStatusOf,
  mcpAgentStatusOf,
} from "./agentStatus"
import type { Tone } from "./tone"

const agent = (
  state: LocalAgentSnapshot["state"],
  error: string | null = null,
): LocalAgentSnapshot => ({
  info: { id: "claude", label: "Claude Code", cwd: "/work" },
  state,
  error,
  config: null,
  questions: [],
  commands: [],
  acceptsImages: false,
})

describe("chatAgentStatusOf", () => {
  it("names the agent in every state, and never MCP", () => {
    // When
    const statuses = [
      chatAgentStatusOf({
        agentLabel: "Claude Code",
        agent: null,
        bridgeTone: "connecting",
        versionMismatch: null,
        lastError: null,
      }),
      chatAgentStatusOf({
        agentLabel: "Claude Code",
        agent: agent("ready"),
        bridgeTone: "connected",
        versionMismatch: null,
        lastError: null,
      }),
      chatAgentStatusOf({
        agentLabel: "Claude Code",
        agent: agent("error", "Sign in to Claude Code."),
        bridgeTone: "connected",
        versionMismatch: null,
        lastError: null,
      }),
      chatAgentStatusOf({
        agentLabel: "Claude Code",
        agent: null,
        bridgeTone: "error",
        versionMismatch: null,
        lastError: null,
      }),
    ]

    // Then
    expect(statuses.map(({ tone, label }) => [tone, label])).toEqual([
      ["connecting", "Claude Code connecting…"],
      ["connected", "Claude Code connected"],
      ["warning", "Claude Code unavailable"],
      ["error", "Claude Code disconnected"],
    ])
    expect(statuses[2].description).toBe("Sign in to Claude Code.")
    for (const status of statuses) {
      expect(`${status.label} ${status.description}`).not.toMatch(/MCP/)
    }
  })

  it("asks to update an agent whose version this console does not support", () => {
    // When
    const outdated = chatAgentStatusOf({
      agentLabel: "Claude Code",
      agent: agent("ready"),
      bridgeTone: "warning",
      versionMismatch: "minor",
      lastError: null,
    })
    const unsupported = chatAgentStatusOf({
      agentLabel: "Claude Code",
      agent: null,
      bridgeTone: "error",
      versionMismatch: "major",
      lastError: null,
    })

    // Then
    expect(outdated).toMatchObject({
      tone: "warning",
      label: "Claude Code connected",
    })
    expect(unsupported).toMatchObject({
      tone: "error",
      label: "Claude Code needs an update",
    })
  })
})

describe("mcpAgentStatusOf", () => {
  const TONES: Tone[] = ["idle", "connecting", "connected", "warning", "error"]

  it("names a known agent in every state, says where the user talks to it, and never says MCP", () => {
    // When
    const statuses = TONES.map((tone) =>
      mcpAgentStatusOf({
        tone,
        client: mcpClientOf("claude-code"),
        versionMismatch: null,
        lastError: null,
      }),
    )

    // Then
    expect(statuses.map(({ label }) => label)).toEqual([
      "Connect agent",
      "Claude Code connecting…",
      "Claude Code connected",
      "Claude Code connected",
      "Claude Code disconnected",
    ])
    expect(statuses[2].description).toBe(
      "Claude Code works from your terminal.",
    )
    expect(statuses[4].description).toBe("Claude Code is no longer connected.")
    for (const status of statuses) {
      expect(`${status.label} ${status.description}`).not.toMatch(
        /MCP|WebSocket|bridge|pair/i,
      )
    }
  })

  it("says Agent in a label and your agent in a sentence when it does not know the agent", () => {
    // When
    const connected = mcpAgentStatusOf({
      tone: "connected",
      client: null,
      versionMismatch: null,
      lastError: null,
    })
    const connecting = mcpAgentStatusOf({
      tone: "connecting",
      client: null,
      versionMismatch: null,
      lastError: null,
    })

    // Then
    expect(connected).toMatchObject({
      tone: "connected",
      label: "Agent connected",
      description: "Your agent works from your terminal.",
    })
    expect(connecting.description).toBe("Connecting to your agent.")
  })

  it("asks to update an agent whose version this console does not support", () => {
    // When
    const unsupported = mcpAgentStatusOf({
      tone: "error",
      client: mcpClientOf("codex-mcp-client"),
      versionMismatch: "major",
      lastError: null,
    })

    // Then
    expect(unsupported).toMatchObject({
      tone: "error",
      label: "Codex needs an update",
      description: "Codex runs a version this console does not support.",
    })
  })
})

describe("agentStatusOf", () => {
  const paired = {
    status: "connected" as MCPBridgeClientStatus,
    url: "ws://127.0.0.1:1",
    token: "key",
    versionMismatch: null as BridgeVersionMismatch | null,
    lastError: null as string | null,
    pairedAgent: null as PendingPairAgent | null,
    mcpClient: null as McpClient | null,
  }
  const chat = {
    pairedAgent: { label: "Claude Code", id: "claude", cwd: "/work" },
  }
  const terminal = { mcpClient: mcpClientOf("claude-code") }
  const offline = { status: "disconnected" as const }
  const elsewhere = { ...offline, lastError: CONNECTED_ELSEWHERE_ERROR }
  const outdated = { ...offline, versionMismatch: "major" as const }

  it.each([
    [
      "Connect agent",
      "Not connected",
      "connect",
      { url: null, token: null },
      null,
    ],
    ["Claude Code connected", "Connected", null, chat, agent("ready")],
    ["Claude Code starting…", "Starting", null, chat, agent("starting")],
    ["Claude Code unavailable", "Unavailable", null, chat, agent("error")],
    [
      "Claude Code connecting…",
      "Connecting",
      null,
      { ...chat, status: "reconnecting" as const },
      agent("ready"),
    ],
    [
      "Claude Code disconnected",
      "Disconnected",
      "restart",
      { ...chat, ...offline },
      null,
    ],
    [
      "Claude Code needs an update",
      "Needs an update",
      "restart",
      { ...chat, ...outdated },
      null,
    ],
    [
      "Claude Code in another tab",
      "In another tab",
      "retry",
      { ...chat, ...elsewhere },
      null,
    ],
    ["Claude Code connected", "Not in chat", "connect", terminal, null],
    [
      "Claude Code connected",
      "Not in chat",
      "connect",
      { ...terminal, versionMismatch: "minor" as const },
      null,
    ],
    ["Agent connected", "Not in chat", "connect", {}, null],
    [
      "Claude Code connecting…",
      "Connecting",
      "connect",
      { ...terminal, status: "connecting" as const },
      null,
    ],
    [
      "Claude Code disconnected",
      "Disconnected",
      "connect",
      { ...terminal, ...offline },
      null,
    ],
    [
      "Claude Code needs an update",
      "Needs an update",
      "connect",
      { ...terminal, ...outdated },
      null,
    ],
    [
      "Claude Code in another tab",
      "In another tab",
      "connect",
      { ...terminal, ...elsewhere },
      null,
    ],
  ])(
    "says %j in the bottom bar and %j in the settings, and offers %j",
    (label, chatStatus, chatAction, bridge, snapshot) => {
      expect(agentStatusOf({ ...paired, ...bridge }, snapshot)).toMatchObject({
        label,
        chatStatus,
        chatAction,
        inAnotherTab: chatStatus === "In another tab",
      })
    },
  )
})
