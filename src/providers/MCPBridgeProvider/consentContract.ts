import type { AgentInfo } from "../../utils/localAgent/protocol"
import type { MCPBridgeClientStatus } from "../../utils/mcp/MCPBridgeClient"
import type { PendingPairAgent } from "../../utils/mcp/mcpBridgeStorage"
import {
  DEFAULT_AGENT_LABEL,
  normalizeAgentInfo,
} from "../../utils/mcp/pairValidation"
import type { HelloAckMessage } from "../../utils/mcp/types"

// The answer to a tool call arriving while awaiting explicit re-consent.
export const RECONSENT_REQUIRED_CALL_RESULT =
  "RECONSENT_REQUIRED: waiting for the user to confirm the agent and workspace; nothing ran."

// The answer to a tool call arriving before a valid handshake is accepted.
export const HANDSHAKE_NOT_READY_CALL_RESULT =
  "HANDSHAKE_NOT_READY: connection handshake has not been accepted; nothing ran."

// User-facing error shown when a chat-mode connection gets an empty hello_ack.
export const CHAT_MODE_NOT_CONFIRMED_ERROR =
  "The connection did not confirm a coding agent. Run the connect command again in your terminal."

export type ConfirmedChatContract = { mode: "chat"; id: string; cwd: string }

export type ConsentContract =
  | { mode: "mcp" }
  | ConfirmedChatContract
  | {
      mode: "chat"
      // Null for a deep-link before the first hello_ack confirms an agent id.
      id: null
      // Null when a deep-link omitted mcp-agent (falling back to generic label).
      label: string | null
      // Null when a deep-link omitted the workspace path so WorkspaceField was
      // never shown.
      cwd: string | null
    }

type HelloAckDecision =
  | { kind: "accept_mcp" }
  | {
      kind: "accept_chat"
      nextContract: ConfirmedChatContract
    }
  | { kind: "reject_downgrade" }
  | { kind: "require_reconsent"; agent: AgentInfo }

export type PendingConsentState = {
  url: string
  token: string
  agent?: PendingPairAgent
  mcpClient?: string
  opensChatOnConfirm?: boolean
}

export type PendingReconsentState = {
  url: string
  token: string
  agent: AgentInfo
  connection: number
}

type HeldReconsent = {
  connection: number
  ack: HelloAckMessage
  agent: AgentInfo
}

// What the console consented to. Whether the current connection may carry the
// session is MCPBridgeClient.sessionAccepted.
type HandshakeConsentState = {
  contract: ConsentContract
  connection: number
  heldReconsent: HeldReconsent | null
}

type HelloAckTransition =
  | {
      kind: "reject_downgrade"
      state: HandshakeConsentState
      clearUnconfirmedPairedAgent: boolean
    }
  | {
      kind: "require_reconsent"
      state: HandshakeConsentState
      connection: number
      agent: AgentInfo
    }
  | {
      kind: "accept_chat"
      state: HandshakeConsentState
      nextContract: ConfirmedChatContract
      agent: AgentInfo
    }
  | {
      kind: "accept_mcp"
      state: HandshakeConsentState
      clientName: string | undefined
    }

type ConfirmReconsentResult = {
  state: HandshakeConsentState
  ack: HelloAckMessage
  agent: AgentInfo
  nextContract: ConfirmedChatContract
}

export const contractFromAgent = (
  agent: PendingPairAgent | undefined,
): ConsentContract => {
  if (!agent) return { mode: "mcp" }
  if (agent.id !== undefined) {
    return {
      mode: "chat",
      id: agent.id,
      cwd: agent.cwd,
    }
  }
  const label =
    agent.label && agent.label !== DEFAULT_AGENT_LABEL ? agent.label : null
  return {
    mode: "chat",
    id: null,
    label,
    cwd: agent.cwd || null,
  }
}

export const evaluateHelloAck = (
  contract: ConsentContract,
  ackAgent: AgentInfo | undefined,
): HelloAckDecision => {
  if (!ackAgent) {
    return contract.mode === "chat"
      ? { kind: "reject_downgrade" }
      : { kind: "accept_mcp" }
  }
  if (contract.mode !== "chat") {
    return { kind: "require_reconsent", agent: ackAgent }
  }
  if (contract.cwd === null || contract.cwd !== ackAgent.cwd) {
    return { kind: "require_reconsent", agent: ackAgent }
  }
  if (contract.id === null) {
    if (contract.label === null || contract.label !== ackAgent.label) {
      return { kind: "require_reconsent", agent: ackAgent }
    }
  } else if (contract.id !== ackAgent.id) {
    return { kind: "require_reconsent", agent: ackAgent }
  }
  return {
    kind: "accept_chat",
    nextContract: { mode: "chat", id: ackAgent.id, cwd: ackAgent.cwd },
  }
}

export const createHandshakeConsentState = (
  initialContract: ConsentContract,
): HandshakeConsentState => ({
  contract: { ...initialContract },
  connection: 0,
  heldReconsent: null,
})

export const applyHelloAck = (
  prev: HandshakeConsentState,
  ack: HelloAckMessage,
): HelloAckTransition => {
  const connection = prev.connection + 1
  const ackAgent = normalizeAgentInfo(ack.agent)
  const decision = evaluateHelloAck(prev.contract, ackAgent)

  switch (decision.kind) {
    case "reject_downgrade":
      return {
        kind: "reject_downgrade",
        clearUnconfirmedPairedAgent:
          prev.contract.mode === "chat" && prev.contract.id === null,
        state: {
          ...prev,
          connection,
          heldReconsent: null,
        },
      }
    case "require_reconsent":
      return {
        kind: "require_reconsent",
        connection,
        agent: decision.agent,
        state: {
          ...prev,
          connection,
          heldReconsent: { connection, ack, agent: decision.agent },
        },
      }
    case "accept_chat": {
      if (!ackAgent) {
        throw new Error("accept_chat decision requires normalized ackAgent")
      }
      return {
        kind: "accept_chat",
        nextContract: decision.nextContract,
        agent: ackAgent,
        state: {
          contract: decision.nextContract,
          connection,
          heldReconsent: null,
        },
      }
    }
    case "accept_mcp": {
      const name = ack.mcpClient?.name
      return {
        kind: "accept_mcp",
        clientName: typeof name === "string" ? name : undefined,
        state: {
          ...prev,
          connection,
          heldReconsent: null,
        },
      }
    }
  }
}

export const confirmHeldReconsent = (
  prev: HandshakeConsentState,
  expectedConnection: number,
): ConfirmReconsentResult | null => {
  const { heldReconsent } = prev
  if (heldReconsent?.connection !== expectedConnection) return null
  const { ack, agent } = heldReconsent
  const nextContract: ConfirmedChatContract = {
    mode: "chat",
    id: agent.id,
    cwd: agent.cwd,
  }
  return {
    ack,
    agent,
    nextContract,
    state: {
      ...prev,
      contract: nextContract,
      heldReconsent: null,
    },
  }
}

// While re-consent is pending, show the acknowledged agent metadata verbatim
// so an earlier pairedAgent cannot mask the changed agent or workspace.
// Once hello_ack confirms a matching pairing, pass the confirmed metadata
// (including agent.id and workspace) so upgrade notices match ChatAgentPopover.
export const resolveConfirmedConsent = ({
  pendingReconsent,
  pendingConsent,
  consentSucceeded,
  url,
  token,
  localAgentInfo,
  pairedAgent,
  mcpClientName,
}: {
  pendingReconsent: PendingReconsentState | null
  pendingConsent: PendingConsentState | null
  consentSucceeded: boolean
  url: string | null
  token: string | null
  localAgentInfo: AgentInfo | undefined
  pairedAgent: PendingPairAgent | null
  mcpClientName: string | null
}): PendingConsentState | null => {
  if (pendingReconsent) {
    return {
      url: pendingReconsent.url,
      token: pendingReconsent.token,
      agent: pendingReconsent.agent,
    }
  }
  if (!pendingConsent) return null
  if (
    !consentSucceeded ||
    url !== pendingConsent.url ||
    token !== pendingConsent.token
  ) {
    return pendingConsent
  }
  const agent = localAgentInfo ?? pairedAgent ?? pendingConsent.agent
  const clientName = agent
    ? undefined
    : (mcpClientName ?? pendingConsent.mcpClient)
  if (
    agent === pendingConsent.agent &&
    clientName === pendingConsent.mcpClient
  ) {
    return pendingConsent
  }
  return { ...pendingConsent, agent, mcpClient: clientName }
}

// Only dismiss without disconnecting when the session is actively confirmed
// and, for chat mode, backed by an attached LocalAgentChannel. Declining
// while unconsented, awaiting re-consent, downgraded, or disconnected
// always disconnects cleanly and clears persisted state.
export const isConfirmedActiveConsent = ({
  consentSucceeded,
  pendingReconsent,
  effectiveStatus,
  confirmedAgent,
  hasLocalAgentChannel,
}: {
  consentSucceeded: boolean
  pendingReconsent: PendingReconsentState | null
  effectiveStatus: MCPBridgeClientStatus
  confirmedAgent: PendingPairAgent | undefined
  hasLocalAgentChannel: boolean
}): boolean =>
  consentSucceeded &&
  !pendingReconsent &&
  (effectiveStatus === "connected" || effectiveStatus === "reconnecting") &&
  (!confirmedAgent || hasLocalAgentChannel)
