import { describe, expect, it } from "vitest"
import type { LocalAgentSnapshot } from "../../../utils/localAgent/localAgentChannel"
import { mcpClientOf, type McpClient } from "../../../utils/mcp/mcpClients"
import {
  CONNECTED_ELSEWHERE_ERROR,
  type MCPBridgeClientStatus,
} from "../../../utils/mcp/MCPBridgeClient"
import type { PendingPairAgent } from "../../../utils/mcp/mcpBridgeStorage"
import type { BridgeVersionMismatch } from "../../../utils/mcp/protocolVersion"
import { AGENT_VALUE } from "../../../components/ConnectCodingAgent/copy"
import { NEVER_SAID } from "../../../test/wording"
import { agentStatusOf } from "./agentStatus"
import { pillSuffix } from "./tone"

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
      const status = agentStatusOf({ ...paired, ...bridge }, snapshot)
      expect(status).toMatchObject({
        label,
        chatStatus,
        chatAction,
        inAnotherTab: chatStatus === "In another tab",
      })
      expect(
        `${status.label} ${status.description} ${status.chatLede}`,
      ).not.toMatch(NEVER_SAID)
    },
  )

  const minor = { versionMismatch: "minor" as const }
  it.each([
    ["connecting", "Connecting to Claude Code on your computer.", chat, null],
    [
      "connected",
      "Claude Code works in the AI Assistant.",
      chat,
      agent("ready"),
    ],
    [
      "warning",
      "Claude Code is connected, but runs a different version than this console expects.",
      { ...chat, ...minor },
      agent("ready"),
    ],
    [
      "warning",
      "Sign in to Claude Code.",
      chat,
      agent("error", "Sign in to Claude Code."),
    ],
    [
      "error",
      "Claude Code runs a version this console does not support.",
      { ...chat, ...outdated },
      null,
    ],
    ["connected", "Claude Code works from your terminal.", terminal, null],
    ["connected", "Your agent works from your terminal.", {}, null],
    [
      "error",
      "Claude Code is no longer connected.",
      { ...terminal, ...offline },
      null,
    ],
  ])("has the tone %s and says: %s", (tone, description, bridge, snapshot) => {
    expect(agentStatusOf({ ...paired, ...bridge }, snapshot)).toMatchObject({
      tone,
      description,
    })
  })

  const START = "To chat here, start Claude Code with this command."
  it.each([
    [
      "connected",
      terminal,
      `Claude Code is connected from your terminal. ${START}`,
    ],
    [
      "connected without a chat agent of its own",
      { mcpClient: mcpClientOf("claude-ai") },
      "Claude Desktop is connected from your terminal. To chat here, start your agent with this command.",
    ],
    [
      "connecting",
      { ...terminal, status: "connecting" as const },
      `Connecting to Claude Code. ${START}`,
    ],
    [
      "in another tab",
      { ...terminal, ...elsewhere },
      `Claude Code is connected in another browser tab. Disconnect it there, then connect it here. ${START}`,
    ],
    ["disconnected", { ...terminal, ...offline }, AGENT_VALUE],
  ])(
    "says how to chat with a terminal agent that is %s",
    (_, bridge, chatLede) => {
      expect(agentStatusOf({ ...paired, ...bridge }, null).chatLede).toBe(
        chatLede,
      )
    },
  )
})

it("calls only the bridge outdated, after unread agent changes", () => {
  // An agent in error leaves the bridge connected
  expect(pillSuffix(false, "connected")).toBeNull()
  expect(pillSuffix(false, "warning")).toBe("outdated")
  expect(pillSuffix(true, "warning")).toBe("new changes")
})
