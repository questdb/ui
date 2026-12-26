import type { LocalAgentSnapshot } from "../../../utils/localAgent/localAgentChannel"
import type { BridgeVersionMismatch } from "../../../utils/mcp/protocolVersion"
import type { McpClient } from "../../../utils/mcp/mcpClients"
import { chatAgentNames } from "../../../utils/localAgent/chatAgents"
import { CONNECTED_ELSEWHERE_ERROR } from "../../../utils/mcp/MCPBridgeClient"
import type { PendingPairAgent } from "../../../utils/mcp/mcpBridgeStorage"
import type { MCPBridgeContextValue } from "../../../providers/MCPBridgeProvider"
import { AGENT_VALUE } from "../../../components/ConnectCodingAgent/copy"
import { deriveTone, type Tone } from "./tone"

export type AgentStatus = {
  tone: Tone
  // The pill's text.
  label: string
  // The pill's tooltip, and the popover's description.
  description: string
  // The status in the settings, which are about the chat.
  chatStatus: string
  // What the settings and the connect dialog say: how to chat here.
  chatLede: string
  // What the settings and the connect dialog offer for a chat. Null while a
  // chat agent runs or connects: it must not be started again.
  chatAction: "connect" | "restart" | "retry" | null
  inAnotherTab: boolean
}

// "Disconnect" would read as ending the other tab's connection.
export const REMOVE_FROM_TAB = "Remove from this tab"

// The way back from "Connect a different agent". An agent in another tab still
// runs, so it is not started again.
export const backToAgentLabel = (agentLabel: string, inAnotherTab: boolean) => {
  const { inline } = chatAgentNames(agentLabel)
  return inAnotherTab ? `Back to ${inline}` : `Start ${inline} again`
}

const inAnotherTabStatus = (names: {
  label: string
  subject: string
}): AgentStatus => {
  const text = `${names.subject} is connected in another browser tab. Disconnect it there, then connect it here.`
  return {
    tone: "error",
    label: `${names.label} in another tab`,
    description: text,
    chatStatus: "In another tab",
    chatLede: text,
    chatAction: "retry",
    inAnotherTab: true,
  }
}

// Chat mode: what the console shows of the agent the user chats with in the
// AI Assistant. Its connection comes first: an agent that is not connected
// has no state of its own yet.
export const chatAgentStatusOf = ({
  agentLabel,
  agent,
  bridgeTone,
  versionMismatch,
  lastError,
}: {
  agentLabel: string
  agent: LocalAgentSnapshot | null
  bridgeTone: Tone
  versionMismatch: BridgeVersionMismatch | null
  lastError: string | null
}): AgentStatus => {
  const names = chatAgentNames(agentLabel)
  const status = (
    tone: Tone,
    label: string,
    chatStatus: string,
    description: string,
  ): AgentStatus => ({
    tone,
    label: `${agentLabel} ${label}`,
    description,
    chatStatus,
    chatLede: description,
    chatAction: null,
    inAnotherTab: false,
  })
  const offline = (
    label: string,
    chatStatus: string,
    description: string,
  ): AgentStatus => ({
    ...status("error", label, chatStatus, description),
    chatLede: `${description} Start it again in the same workspace, or connect a different agent.`,
    chatAction: "restart",
  })
  if (versionMismatch === "major") {
    return offline(
      "needs an update",
      "Needs an update",
      `${names.subject} runs a version this console does not support.`,
    )
  }
  if (bridgeTone === "error" || bridgeTone === "idle") {
    return lastError === CONNECTED_ELSEWHERE_ERROR
      ? inAnotherTabStatus(names)
      : offline(
          "disconnected",
          "Disconnected",
          `${names.subject} is no longer connected.`,
        )
  }
  if (bridgeTone === "connecting" || !agent) {
    return status(
      "connecting",
      "connecting…",
      "Connecting",
      `Connecting to ${names.inline} on your computer.`,
    )
  }
  switch (agent.state) {
    case "error":
      return status(
        "warning",
        "unavailable",
        "Unavailable",
        agent.error ?? `${names.subject} is unavailable.`,
      )
    case "starting":
      return status(
        "connecting",
        "starting…",
        "Starting",
        `${names.subject} is starting on your computer.`,
      )
    case "ready":
      return versionMismatch === "minor"
        ? status(
            "warning",
            "connected",
            "Connected",
            `${names.subject} is connected, but runs a different version than this console expects.`,
          )
        : status(
            "connected",
            "connected",
            "Connected",
            `${names.subject} works in the AI Assistant.`,
          )
  }
}

// How a screen names the MCP mode agent: its name when the console knows it,
// otherwise "Agent" in a label and "your coding agent" in a sentence.
export const mcpAgentNames = (client: McpClient | null) => ({
  // Starts a short label: "Claude Code connected", "Agent connected".
  label: client?.label ?? "Agent",
  // Starts a sentence: "Claude Code works…", "Your coding agent works…".
  subject: client?.label ?? "Your agent",
  // Inside a sentence: "Connecting to Claude Code", "… to your agent".
  inline: client?.label ?? "your agent",
})

// MCP mode: what the console shows of the coding agent that works from the
// user's terminal and uses the console. Never says MCP.
export const mcpAgentStatusOf = ({
  tone,
  client,
  versionMismatch,
  lastError,
}: {
  tone: Tone
  client: McpClient | null
  versionMismatch: BridgeVersionMismatch | null
  lastError: string | null
}): AgentStatus => {
  const names = mcpAgentNames(client)
  const status = (
    label: string,
    chatStatus: string,
    description: string,
    chatLede = AGENT_VALUE,
  ): AgentStatus => ({
    tone: versionMismatch === "major" ? "error" : tone,
    label,
    description,
    chatStatus,
    chatLede,
    chatAction: "connect",
    inAnotherTab: false,
  })
  // This agent never chats: a chat needs one that the console's command starts.
  const howToChat = `To chat here, start ${client?.chatAgent?.label ?? "your agent"} with this command.`
  const notInChat = (description: string) =>
    status(
      `${names.label} connected`,
      "Not in chat",
      description,
      `${names.subject} is connected from your terminal. ${howToChat}`,
    )
  if (versionMismatch === "major") {
    return status(
      `${names.label} needs an update`,
      "Needs an update",
      `${names.subject} runs a version this console does not support.`,
    )
  }
  switch (tone) {
    case "idle":
      return status(
        "Connect agent",
        "Not connected",
        "Connect your coding agent to this console.",
      )
    case "connecting": {
      const text = `Connecting to ${names.inline}.`
      return status(
        `${names.label} connecting…`,
        "Connecting",
        text,
        `${text} ${howToChat}`,
      )
    }
    case "connected":
      return notInChat(`${names.subject} works from your terminal.`)
    case "warning":
      return notInChat(
        `${names.subject} is connected, but runs a different version than this console expects.`,
      )
    case "error": {
      if (lastError === CONNECTED_ELSEWHERE_ERROR) {
        const elsewhere = inAnotherTabStatus(names)
        return {
          ...elsewhere,
          chatLede: `${elsewhere.description} ${howToChat}`,
          chatAction: "connect",
        }
      }
      return status(
        `${names.label} disconnected`,
        "Disconnected",
        `${names.subject} is no longer connected.`,
      )
    }
  }
}

export const NO_AGENT_STATUS = mcpAgentStatusOf({
  tone: "idle",
  client: null,
  versionMismatch: null,
  lastError: null,
})

// The agent of this tab in either mode, for the surfaces that show both.
export const agentStatusOf = (
  bridge: Pick<
    MCPBridgeContextValue,
    | "status"
    | "url"
    | "token"
    | "versionMismatch"
    | "lastError"
    | "pairedAgent"
    | "mcpClient"
  >,
  agent: LocalAgentSnapshot | null,
): AgentStatus & { chatAgent: PendingPairAgent | null } => {
  const { versionMismatch, lastError, pairedAgent, mcpClient } = bridge
  const paired = !!(bridge.url && bridge.token)
  const tone = deriveTone(paired, bridge.status, versionMismatch)
  const chatAgent = paired ? (agent?.info ?? pairedAgent) : null
  const status = chatAgent?.label
    ? chatAgentStatusOf({
        agentLabel: chatAgent.label,
        agent,
        bridgeTone: tone,
        versionMismatch,
        lastError,
      })
    : mcpAgentStatusOf({ tone, client: mcpClient, versionMismatch, lastError })
  return { ...status, chatAgent }
}

export { chatAgentNames }
