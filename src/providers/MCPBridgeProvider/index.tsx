import {
  diagnosticForAgent,
  READ_DETAILS_WITHHELD,
} from "../../utils/tools/agentReadPolicy"
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { MCPBridgeClient } from "../../utils/mcp/MCPBridgeClient"
import type { MCPBridgeClientStatus } from "../../utils/mcp/MCPBridgeClient"
import { dispatchMCPTool } from "../../utils/mcp/dispatchMCPTool"
import {
  createPermissionsNoticeState,
  deferUntilSent,
} from "../../utils/mcp/deferUntilSent"
import { createNotebookFreshness } from "../../utils/notebooks/notebookFreshness"
import { bridgeTools } from "../../utils/tools/tools"
import {
  EXPECTED_MCP_VERSION,
  type BridgeVersionMismatch,
} from "../../utils/mcp/protocolVersion"
import type { HelloAckMessage, ToolCallMessage } from "../../utils/mcp/types"
import type { AgentInfo } from "../../utils/localAgent/protocol"
import {
  PERMISSIONS_REVOKED_REASON,
  TOOL_DEADLINE_REASON,
} from "../../utils/tools/toolStatus"
import {
  type PendingPairAgent,
  clearLegacyLocalStorage,
  clearPendingPair,
  markPendingPairConsented,
  readPendingPair,
  readPermissions,
  writePendingPair,
  writePermissions,
} from "../../utils/mcp/mcpBridgeStorage"
import {
  DEFAULT_GRANTED,
  DEFAULT_DENIED,
  normalizePermissions,
  type Permissions,
} from "../../utils/tools/permissions"
import { consumePendingPairFromUrl } from "../../utils/mcp/consumePendingPair"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"
import { mcpNotebookTelemetry } from "../../modules/ConsoleEventTracker/mcpNotebookTelemetry"
import {
  applyNotebookStateLayoutMode,
  classifyToolResult,
  mcpToolCallEvent,
  permissionLevelOf,
} from "../../modules/ConsoleEventTracker/mcpToolEvents"
import { QuestContext } from "../QuestProvider"
import { useLocalStorage } from "../LocalStorageProvider"
import { on as onUserAction } from "../../utils/notebooks/notebookAIBridge"
import type { ToolDefinition } from "../../utils/ai/types"
import { useAIConversationActions } from "../AIConversationProvider"
import {
  createUserActionDigestState,
  peekUserActionDigest,
  type UserActionDigestSource,
} from "../AIConversationProvider/userActionDigest"
import { useBridgeToolRunner } from "./useBridgeToolRunner"
import { PairingConsentModal } from "./PairingConsentModal"
import { useLocalAgentConnection } from "./useLocalAgentConnection"
import { getLocalAgentChannel } from "../../utils/localAgent/localAgentChannel"
import {
  useLocalAgentSnapshot,
  LocalAgentContext,
  LocalAgentSchemaAccessContext,
} from "../../utils/localAgent/LocalAgentContext"
import { emitLocalAgentPairedViaLink } from "../../utils/localAgent/localAgentPairing"
import { mcpClientOf, type McpClient } from "../../utils/mcp/mcpClients"
import {
  DEFAULT_AGENT_LABEL,
  normalizeAgentInfo,
} from "../../utils/mcp/pairValidation"
import { setAgentEditAuthor } from "../../utils/notebooks/agentActivity"

// Glossary. Code names follow the protocols; the user only ever sees "your
// coding agent" or the agent's name, never MCP, bridge, WebSocket or pairing.
//
// - bridge: the MCP server process on the user's computer. This provider
//   keeps one WebSocket to it (MCPBridgeClient).
// - pair / pairing: that WebSocket's handshake (link or address + key, then
//   consent). The user sees it as "connect".
// - MCP mode: the user talks to their coding agent in a terminal or IDE; the
//   agent started the bridge and calls console tools. The agent's name comes
//   as `mcpClient` (link `mcp-client`, hello_ack `mcpClient`). Footer UI:
//   McpAgentPopover. Screens say "works from your terminal".
// - Chat mode ("local agent"): `connect` runs the agent and the user chats
//   with it in the AI Assistant. It comes as `agent` (link `mcp-agent`,
//   hello_ack `agent`): pairedAgent, useLocalAgentConnection, localAgent*.
//   Footer UI: ChatAgentPopover. "Local" names this mode only, though the MCP
//   mode agent runs on the user's computer too.
// - The bridge never sends `agent` and `mcpClient` together, so the field
//   present tells the mode. Analytics events (mcp.*) and storage keys keep
//   their old names.

export type MCPBridgeContextValue = {
  status: MCPBridgeClientStatus
  latencyMs: number | null
  lastError: string | null
  retryAttempt: number
  versionMismatch: BridgeVersionMismatch | null
  url: string | null
  token: string | null
  connect: (url: string, token: string) => void
  disconnect: () => void
  permissions: Permissions
  setPermissions: (next: Permissions) => void
  // Chat mode: keep the active pairing's identity even after retries run out.
  pairedAgent: PendingPairAgent | null
  // MCP mode: the coding agent that runs the bridge, when the console knows
  // its name. Kept after the bridge goes away, for "{name} disconnected".
  mcpClient: McpClient | null
  // True while a post-handshake agent or workspace change is awaiting
  // explicit user confirmation in PairingConsentModal.
  awaitingReconsent?: boolean
}

const defaultContext: MCPBridgeContextValue = {
  status: "disconnected",
  latencyMs: null,
  lastError: null,
  retryAttempt: 0,
  versionMismatch: null,
  url: null,
  token: null,
  connect: () => undefined,
  disconnect: () => undefined,
  permissions: DEFAULT_GRANTED,
  setPermissions: () => undefined,
  pairedAgent: null,
  mcpClient: null,
  awaitingReconsent: false,
}

const MCPBridgeContext = createContext<MCPBridgeContextValue>(defaultContext)

export const useMCPBridge = () => useContext(MCPBridgeContext)

// Sent in `hello`: chat agents list these tools, and the bridge checks every
// call's arguments against them (Codex caches the initial tools/list and
// never refetches).
const toWireSchema = (t: ToolDefinition) => ({
  name: t.name,
  description: t.description ?? "",
  inputSchema: t.inputSchema as Record<string, unknown>,
})
const buildToolListForHello = () => bridgeTools.map(toWireSchema)

const consoleOrigin =
  typeof window !== "undefined" ? window.location.origin : "unknown"

const CONSENT_SUCCESS_AUTOCLOSE_MS = 3_000

// The answer to a tool call of an agent turn the user stopped.
const STOPPED_TURN_CALL_RESULT =
  "CANCELLED: the user stopped this turn, so the call did not run."

// The answer to a chat-mode tool call with no active turn or conversation binding.
const NO_ACTIVE_TURN_CALL_RESULT =
  "NO_ACTIVE_TURN: tool calls in agent chat require an active turn; nothing ran."

// The answer to a tool call arriving while awaiting explicit re-consent.
const RECONSENT_REQUIRED_CALL_RESULT =
  "RECONSENT_REQUIRED: waiting for the user to confirm the agent and workspace; nothing ran."

// The answer to a tool call arriving before a valid handshake is accepted.
const HANDSHAKE_NOT_READY_CALL_RESULT =
  "HANDSHAKE_NOT_READY: connection handshake has not been accepted; nothing ran."

// User-facing error shown when a chat-mode connection gets an empty hello_ack.
const CHAT_MODE_NOT_CONFIRMED_ERROR =
  "The server did not confirm chat-agent mode. Run the connect command again in your terminal."

export type ConsentContract =
  | { mode: "mcp" }
  | {
      mode: "chat"
      // Null for a deep-link before the first hello_ack confirms an agent id.
      id: string | null
      // Null when a deep-link omitted the workspace path so WorkspaceField was
      // never shown. Once confirmed, holds the exact consented cwd string.
      cwd: string | null
    }

export type HelloAckDecision =
  | { kind: "accept_mcp" }
  | {
      kind: "accept_chat"
      nextContract: { mode: "chat"; id: string; cwd: string }
    }
  | { kind: "reject_downgrade" }
  | { kind: "require_reconsent"; agent: AgentInfo }

export const contractFromAgent = (
  agent: PendingPairAgent | undefined,
): ConsentContract => {
  if (!agent) return { mode: "mcp" }
  return {
    mode: "chat",
    id: agent.id ?? null,
    cwd: agent.id !== undefined ? agent.cwd : agent.cwd || null,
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
  if (contract.id !== null && contract.id !== ackAgent.id) {
    return { kind: "require_reconsent", agent: ackAgent }
  }
  return {
    kind: "accept_chat",
    nextContract: { mode: "chat", id: ackAgent.id, cwd: ackAgent.cwd },
  }
}

type PendingConsentState = {
  url: string
  token: string
  agent?: PendingPairAgent
  mcpClient?: string
  opensChatOnConfirm?: boolean
}

type PendingReconsentState = {
  url: string
  token: string
  agent: AgentInfo
  connection: number
}

type HandshakeState =
  | "pending"
  | "accepted_mcp"
  | "accepted_chat"
  | "awaiting_reconsent"
  | "rejected"

type ActiveConnection = {
  client: MCPBridgeClient
  confirmReconsent: (expectedConnection: number) => boolean
}

export const MCPBridgeProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const { quest } = useContext(QuestContext)
  const { notebookOnboarding, updateNotebookOnboarding, aiAssistantSettings } =
    useLocalStorage()
  const [url, setUrl] = useState<string | null>(null)
  const [token, setToken] = useState<string | null>(null)
  const [pairedAgent, setPairedAgent] = useState<PendingPairAgent | null>(null)
  const [mcpClientName, setMcpClientName] = useState<string | null>(null)
  const [status, setStatus] = useState<MCPBridgeClientStatus>("disconnected")
  const [latencyMs, setLatencyMs] = useState<number | null>(null)
  const [lastError, setLastError] = useState<string | null>(null)
  const [versionMismatch, setVersionMismatch] =
    useState<BridgeVersionMismatch | null>(null)
  const [permissions, setPermissionsState] = useState<Permissions>(() =>
    readPermissions(),
  )
  const permissionsRef = useRef<Permissions>(permissions)
  const getPermissions = useCallback(() => permissionsRef.current, [])
  // An agent learns of a permission change from the next tool result sent
  // that sees it. Reset on disconnect and on every new bridge connection so a
  // prior connection's baseline never suppresses notices on a fresh handshake.
  const permissionsNoticeRef = useRef(createPermissionsNoticeState(permissions))
  const [retryAttempt, setRetryAttempt] = useState(0)
  const [pendingConsent, setPendingConsent] =
    useState<PendingConsentState | null>(null)
  const pendingConsentRef = useRef<PendingConsentState | null>(null)
  pendingConsentRef.current = pendingConsent
  const [pendingReconsent, setPendingReconsent] =
    useState<PendingReconsentState | null>(null)
  const [consentInFlight, setConsentInFlight] = useState(false)
  const [consentSucceeded, setConsentSucceeded] = useState(false)
  // Bumped on every Connect click so "Try again" re-runs the construction
  // effect even when {url,token} are unchanged; otherwise a wedged client
  // (consecutiveFailedAttempts pinned at the cap) is never rebuilt.
  const [connectAttempt, setConnectAttempt] = useState(0)

  const freshnessRef = useRef(createNotebookFreshness())
  const { hasLocalAgentHistory, captureUserActionDigest } =
    useAIConversationActions()
  // A new bridge can resume the agent's saved session by conversation id.
  // A fresh channel marker alone does not prove the agent forgot earlier results.
  const {
    channel: localAgentChannel,
    attachClient: attachLocalAgent,
    freshnessFor: agentFreshnessFor,
  } = useLocalAgentConnection({
    aiAssistantSettings,
    getPermissions,
    hasSavedHistory: hasLocalAgentHistory,
  })

  // While re-consent is pending, show the acknowledged agent metadata verbatim
  // so an earlier pairedAgent cannot mask the changed agent or workspace.
  // Once hello_ack confirms a matching pairing, pass the confirmed metadata
  // (including agent.id and workspace) so upgrade notices match ChatAgentPopover.
  const confirmedConsent = useMemo(() => {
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
    const agent = localAgentChannel?.info ?? pairedAgent ?? pendingConsent.agent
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
  }, [
    pendingReconsent,
    pendingConsent,
    consentSucceeded,
    url,
    token,
    localAgentChannel,
    pairedAgent,
    mcpClientName,
  ])

  const agentSnapshot = useLocalAgentSnapshot(localAgentChannel)
  const pairingAgent =
    consentSucceeded && !pendingReconsent && confirmedConsent?.agent
      ? agentSnapshot
      : null
  const agentWarning =
    pairingAgent?.state === "error"
      ? (pairingAgent.error ?? "The agent is unavailable.")
      : null
  const waitingForAgent =
    consentSucceeded &&
    !pendingReconsent &&
    !!confirmedConsent?.agent &&
    pairingAgent?.state !== "ready"

  // Do not report "connected" to the footer, popovers, or onboarding while a
  // post-handshake agent/workspace change is still awaiting user confirmation.
  const effectiveStatus: MCPBridgeClientStatus =
    pendingReconsent && status === "connected" ? "connecting" : status
  const effectiveVersionMismatch: BridgeVersionMismatch | null =
    pendingReconsent ? null : versionMismatch

  // User actions reach an agent in MCP mode with its tool results (see
  // deferUntilSent). A chat's agent hears only of its chat's actions.
  const digestRef = useRef(createUserActionDigestState())
  const getDigest = useCallback(() => digestRef.current.peek(), [])

  const { modelToolsClientFor, metaToolContext } =
    useBridgeToolRunner(getDigest)

  const validateSql = useCallback(
    (sql: string) => quest.validateQuery(sql),
    [quest],
  )

  // Refs let the dispatcher read live values outside React's render flow.
  const dispatchCtxRef = useRef({
    modelToolsClientFor,
    freshness: freshnessRef.current,
    metaToolContext,
    getPermissions,
    validateSql,
  })
  dispatchCtxRef.current = {
    modelToolsClientFor,
    freshness: freshnessRef.current,
    metaToolContext,
    getPermissions,
    validateSql,
  }

  const inflightAbortersRef = useRef(new Map<string, AbortController>())

  const clientRef = useRef<MCPBridgeClient | null>(null)
  const activeConnectionRef = useRef<ActiveConnection | null>(null)
  // Initial consent contract staged for the next constructed client.
  const nextContractRef = useRef<ConsentContract>({ mode: "mcp" })
  // Armed by accepting a pairing link; the first confirmed agent hello opens its chat.
  const opensAgentChatOnPairRef = useRef(false)
  // Distinguishes the initial "disconnected" (before Connect commits)
  // from the terminal "gave up" disconnected.
  const attemptSawActiveRef = useRef(false)

  useEffect(() => {
    const cleanupUserActionListener = onUserAction("user-action", (evt) => {
      digestRef.current.apply(evt)
    })
    return () => {
      cleanupUserActionListener()
    }
  }, [])

  useEffect(() => {
    if (!url || !token) return
    digestRef.current = createUserActionDigestState()
    freshnessRef.current.reset()
    permissionsNoticeRef.current = createPermissionsNoticeState(
      permissionsRef.current,
    )
    const client = new MCPBridgeClient({
      url,
      token,
      tools: buildToolListForHello(),
      consoleOrigin,
      permissions: permissionsRef.current,
    })
    clientRef.current = client
    const localAgent = attachLocalAgent(client, { deferHelloAck: true })

    let contract: ConsentContract = { ...nextContractRef.current }
    let handshakeState: HandshakeState = "pending"
    let editAuthor: string | undefined
    let connection = 0
    let heldReconsent: {
      connection: number
      ack: HelloAckMessage
      agent: AgentInfo
    } | null = null

    const abortInflightToolCalls = () => {
      for (const a of Array.from(inflightAbortersRef.current.values())) {
        a.abort()
      }
      inflightAbortersRef.current.clear()
    }

    const confirmReconsent = (expectedConnection: number): boolean => {
      if (
        !heldReconsent ||
        heldReconsent.connection !== expectedConnection ||
        handshakeState !== "awaiting_reconsent" ||
        client.status !== "connected"
      ) {
        return false
      }
      const { ack, agent } = heldReconsent
      heldReconsent = null
      contract = { mode: "chat", id: agent.id, cwd: agent.cwd }
      nextContractRef.current = contract
      handshakeState = "accepted_chat"
      editAuthor = agent.label
      setLastError(null)
      const persistedAgent = markPendingPairConsented({
        url,
        token,
        agent,
        mcpClient: undefined,
      })
      setMcpClientName(null)
      setPairedAgent(persistedAgent ?? agent)
      localAgent.acceptHelloAck(ack)
      if (opensAgentChatOnPairRef.current) {
        opensAgentChatOnPairRef.current = false
        emitLocalAgentPairedViaLink()
      }
      return true
    }

    const activeConnection: ActiveConnection = { client, confirmReconsent }
    activeConnectionRef.current = activeConnection

    const offStatus = client.on("status", (s) => {
      if (s === "connecting" || s === "reconnecting") {
        attemptSawActiveRef.current = true
      } else if (s === "disconnected" && attemptSawActiveRef.current) {
        attemptSawActiveRef.current = false
        setConsentInFlight(false)
      }
      if (s !== "connected") {
        if (handshakeState === "awaiting_reconsent") {
          heldReconsent = null
          setPendingReconsent(null)
        }
        if (handshakeState !== "rejected") {
          handshakeState = "pending"
        }
      }
      setStatus(s)
    })
    const offLatency = client.on("latency", (ms) => setLatencyMs(ms))
    const offError = client.on("error", (err) => setLastError(err.message))
    const offRetry = client.on("retryAttempt", (n) => setRetryAttempt(n))
    const offVersionMismatch = client.on("versionMismatch", (m) =>
      setVersionMismatch(m),
    )

    const offHelloAck = client.on("helloAck", (ack) => {
      connection += 1
      const ackConnection = connection
      const ackAgent = normalizeAgentInfo(ack.agent)
      const decision = evaluateHelloAck(contract, ackAgent)

      if (decision.kind === "reject_downgrade") {
        heldReconsent = null
        handshakeState = "rejected"
        editAuthor = undefined
        opensAgentChatOnPairRef.current = false
        attemptSawActiveRef.current = false
        abortInflightToolCalls()
        localAgent.clear()
        setPendingReconsent(null)
        setConsentInFlight(false)
        setConsentSucceeded(false)
        setMcpClientName(null)
        if (contract.mode === "chat" && contract.id === null) {
          setPairedAgent(null)
        }
        setVersionMismatch(null)
        setLastError(CHAT_MODE_NOT_CONFIRMED_ERROR)
        client.disconnect("user_disconnect")
        return
      }

      if (decision.kind === "require_reconsent") {
        heldReconsent = {
          connection: ackConnection,
          ack,
          agent: decision.agent,
        }
        handshakeState = "awaiting_reconsent"
        editAuthor = undefined
        attemptSawActiveRef.current = false
        abortInflightToolCalls()
        localAgent.holdForReconsent()
        setConsentInFlight(false)
        setConsentSucceeded(false)
        setLastError(null)
        setPendingReconsent({
          url,
          token,
          agent: decision.agent,
          connection: ackConnection,
        })
        setPendingConsent({
          url,
          token,
          agent: decision.agent,
          opensChatOnConfirm: opensAgentChatOnPairRef.current,
        })
        return
      }

      heldReconsent = null
      setPendingReconsent(null)
      setLastError(null)

      if (decision.kind === "accept_chat") {
        contract = decision.nextContract
        nextContractRef.current = contract
        handshakeState = "accepted_chat"
        const persistedAgent = markPendingPairConsented({
          url,
          token,
          agent: ackAgent,
          mcpClient: undefined,
        })
        setMcpClientName(null)
        setPairedAgent(persistedAgent ?? ackAgent ?? null)
        editAuthor = ackAgent?.label
        localAgent.acceptHelloAck(ack)
        if (opensAgentChatOnPairRef.current) {
          opensAgentChatOnPairRef.current = false
          emitLocalAgentPairedViaLink()
        }
      } else {
        handshakeState = "accepted_mcp"
        const name = ack.mcpClient?.name
        const clientName = typeof name === "string" ? name : undefined
        markPendingPairConsented({
          url,
          token,
          agent: undefined,
          mcpClient: clientName,
        })
        setMcpClientName(clientName ?? null)
        setPairedAgent(null)
        editAuthor = mcpClientOf(clientName)?.label
        localAgent.clear()
        opensAgentChatOnPairRef.current = false
      }

      if (
        pendingConsentRef.current?.url === url &&
        pendingConsentRef.current?.token === token
      ) {
        attemptSawActiveRef.current = false
        setConsentInFlight(false)
        setConsentSucceeded(true)
      }
    })

    const offToolCall = client.on("toolCall", (call: ToolCallMessage) => {
      let notebookTelemetry = mcpNotebookTelemetry(call.name, call.arguments)
      const toolEvent = mcpToolCallEvent(call.name)
      if (toolEvent === null) {
        void trackEvent(ConsoleEvent.MCP_UNKNOWN_TOOL, {
          tool: call.name.slice(0, 100),
        })
      }
      const startedAt = Date.now()
      const requestConnection = connection
      if (handshakeState === "awaiting_reconsent") {
        void client.sendToolResult({
          v: EXPECTED_MCP_VERSION,
          type: "tool_result",
          requestId: call.requestId,
          content: [{ type: "text", text: RECONSENT_REQUIRED_CALL_RESULT }],
          isError: true,
        })
        if (toolEvent) {
          void trackEvent(toolEvent, {
            ...notebookTelemetry,
            outcome: "denied",
            durationMs: Date.now() - startedAt,
          })
        }
        return
      }
      if (
        handshakeState !== "accepted_mcp" &&
        handshakeState !== "accepted_chat"
      ) {
        void client.sendToolResult({
          v: EXPECTED_MCP_VERSION,
          type: "tool_result",
          requestId: call.requestId,
          content: [{ type: "text", text: HANDSHAKE_NOT_READY_CALL_RESULT }],
          isError: true,
        })
        if (toolEvent) {
          void trackEvent(toolEvent, {
            ...notebookTelemetry,
            outcome: "denied",
            durationMs: Date.now() - startedAt,
          })
        }
        return
      }
      const { conversationId } = call
      const channel = getLocalAgentChannel()
      const inChatMode =
        handshakeState === "accepted_chat" ||
        Boolean(channel?.isAttachedTo(client))
      const turn =
        conversationId === undefined
          ? undefined
          : channel?.captureToolRequest(client, conversationId)
      // A stopped turn's call never runs: a tool that ignores the aborted
      // signal would still act, and what it reads would count as told.
      if (turn?.stopped) {
        void client.sendToolResult({
          v: EXPECTED_MCP_VERSION,
          type: "tool_result",
          requestId: call.requestId,
          content: [{ type: "text", text: STOPPED_TURN_CALL_RESULT }],
          isError: true,
        })
        if (toolEvent) {
          void trackEvent(toolEvent, {
            ...notebookTelemetry,
            outcome: "aborted",
            durationMs: Date.now() - startedAt,
          })
        }
        return
      }
      // In chat mode, fail closed on any tool call without a live turn or
      // conversation binding so Stop and per-turn permission ceilings always hold.
      if (inChatMode && !turn) {
        void client.sendToolResult({
          v: EXPECTED_MCP_VERSION,
          type: "tool_result",
          requestId: call.requestId,
          content: [{ type: "text", text: NO_ACTIVE_TURN_CALL_RESULT }],
          isError: true,
        })
        if (toolEvent) {
          void trackEvent(toolEvent, {
            ...notebookTelemetry,
            outcome: "denied",
            durationMs: Date.now() - startedAt,
          })
        }
        return
      }
      const aborter = new AbortController()
      if (editAuthor && editAuthor !== DEFAULT_AGENT_LABEL) {
        setAgentEditAuthor(aborter.signal, editAuthor)
      }
      inflightAbortersRef.current.set(call.requestId, aborter)
      const deadlineTimer =
        typeof call.deadlineMs === "number" && call.deadlineMs > 0
          ? window.setTimeout(
              () => aborter.abort(TOOL_DEADLINE_REASON),
              call.deadlineMs,
            )
          : null
      const sendRevokedErrorIfNeeded = (): boolean => {
        if (!aborter.signal.aborted) return false
        // The bridge does not know of a revocation: answer the call, so that
        // the agent does not wait until its deadline.
        if (aborter.signal.reason === PERMISSIONS_REVOKED_REASON) {
          void client.sendToolResult({
            v: EXPECTED_MCP_VERSION,
            type: "tool_result",
            requestId: call.requestId,
            content: [
              {
                type: "text",
                text: "PERMISSION_REVOKED: the user revoked permissions mid-call. Re-check current permissions before retrying.",
              },
            ],
            isError: true,
          })
        }
        return true
      }
      const turnSignal = turn?.signal
      const abortWithTurn = () => aborter.abort(turnSignal?.reason)
      turnSignal?.addEventListener("abort", abortWithTurn, { once: true })
      const { modelToolsClientFor, ...dispatchCtx } = dispatchCtxRef.current
      // A grant applies to the next prompt. A revocation applies immediately.
      // Write implies Read, so a restricted turn cannot acquire either.
      const limitToTurn = (live: Permissions): Permissions => {
        if (turn?.canAccessSchema === false) return DEFAULT_DENIED
        return turn?.canRead === false
          ? { ...live, read: false, write: false }
          : live
      }
      const callPermissions = () => limitToTurn(dispatchCtx.getPermissions())
      const readAtStart = callPermissions().read
      // A chat's agent shares its chat's digest with the chat's prompts, so
      // it hears of each of its chat's actions once.
      const userActions: UserActionDigestSource =
        conversationId === undefined
          ? digestRef.current
          : { capture: () => captureUserActionDigest(conversationId) }
      const toldOnSend = deferUntilSent(
        {
          ...dispatchCtx,
          getPermissions: callPermissions,
          onNotebookTelemetry: (payload) => {
            notebookTelemetry = payload
          },
          modelToolsClient: modelToolsClientFor(conversationId),
          ...(conversationId !== undefined && {
            freshness: agentFreshnessFor(conversationId),
            metaToolContext: {
              ...dispatchCtx.metaToolContext,
              getDigest: () => peekUserActionDigest(userActions),
            },
            setStatus: turn?.setStatus,
            onSuggestedQuery: turn?.onSuggestedQuery,
          }),
          signal: aborter.signal,
        },
        {
          permissionsNotice: permissionsNoticeRef.current.of(
            conversationId,
            limitToTurn,
          ),
          userActions,
          isOriginalConnection: () => connection === requestConnection,
        },
      )
      void (async () => {
        try {
          const result = await dispatchMCPTool(call, toldOnSend.ctx)
          if (sendRevokedErrorIfNeeded()) {
            if (toolEvent) {
              void trackEvent(toolEvent, {
                ...notebookTelemetry,
                outcome: "aborted",
                durationMs: Date.now() - startedAt,
              })
            }
            return
          }
          if (toolEvent) {
            void trackEvent(toolEvent, {
              ...notebookTelemetry,
              ...classifyToolResult(result),
              durationMs: Date.now() - startedAt,
              ...(call.name === "apply_notebook_state"
                ? applyNotebookStateLayoutMode(call.arguments)
                : {}),
            })
          }
          const readRevoked =
            readAtStart && !dispatchCtxRef.current.getPermissions().read
          const sent = await client.sendToolResult(
            {
              v: EXPECTED_MCP_VERSION,
              type: "tool_result",
              requestId: call.requestId,
              content: readRevoked
                ? [{ type: "text", text: READ_DETAILS_WITHHELD }]
                : result.content,
              isError: readRevoked || (result.isError ?? false),
            },
            aborter.signal,
          )
          if (!sent) {
            sendRevokedErrorIfNeeded()
            return
          }
          toldOnSend.settle(!readRevoked)
        } catch (err) {
          if (sendRevokedErrorIfNeeded()) {
            if (toolEvent) {
              void trackEvent(toolEvent, {
                ...notebookTelemetry,
                outcome: "aborted",
                durationMs: Date.now() - startedAt,
              })
            }
            return
          }
          if (toolEvent) {
            void trackEvent(toolEvent, {
              ...notebookTelemetry,
              outcome: "dispatch_error",
              durationMs: Date.now() - startedAt,
            })
          }
          const message =
            err instanceof Error ? err.message : "tool dispatch failed"
          void client.sendToolResult({
            v: EXPECTED_MCP_VERSION,
            type: "tool_result",
            requestId: call.requestId,
            content: [
              {
                type: "text",
                text: diagnosticForAgent(
                  readAtStart && dispatchCtxRef.current.getPermissions().read,
                  `dispatch_error: ${message}`,
                ),
              },
            ],
            isError: true,
          })
        } finally {
          toldOnSend.settle(false)
          turnSignal?.removeEventListener("abort", abortWithTurn)
          if (deadlineTimer !== null) window.clearTimeout(deadlineTimer)
          inflightAbortersRef.current.delete(call.requestId)
        }
      })()
    })

    const offCancel = client.on("cancel", (msg) => {
      const aborter = inflightAbortersRef.current.get(msg.requestId)
      if (aborter) aborter.abort()
    })

    client.connect()

    return () => {
      heldReconsent = null
      offStatus()
      offLatency()
      offError()
      offRetry()
      offVersionMismatch()
      offHelloAck()
      offToolCall()
      offCancel()
      abortInflightToolCalls()
      // Disconnect before detaching localAgent so active turns emit
      // agent_cancel while the WebSocket is still open.
      client.disconnect()
      localAgent.detach()
      if (clientRef.current === client) clientRef.current = null
      if (activeConnectionRef.current === activeConnection) {
        activeConnectionRef.current = null
      }
    }
  }, [
    url,
    token,
    connectAttempt,
    attachLocalAgent,
    agentFreshnessFor,
    captureUserActionDigest,
  ])

  const connect = useCallback((nextUrl: string, nextToken: string) => {
    nextContractRef.current = { mode: "mcp" }
    opensAgentChatOnPairRef.current = false
    attemptSawActiveRef.current = false
    setPendingReconsent(null)
    setPendingConsent(null)
    setConsentInFlight(false)
    setConsentSucceeded(false)
    setRetryAttempt(0)
    setLastError(null)
    setVersionMismatch(null)
    setConnectAttempt((n) => n + 1)
    setUrl(nextUrl)
    setToken(nextToken)
    setPairedAgent(null)
    setMcpClientName(null)
    writePendingPair({
      url: nextUrl,
      token: nextToken,
      receivedAt: Date.now(),
    })
  }, [])

  const setPermissions = useCallback((nextRaw: Permissions) => {
    const next = normalizePermissions(nextRaw)
    const prev = permissionsRef.current
    const isDowngrade =
      (prev.grantSchemaAccess && !next.grantSchemaAccess) ||
      (prev.read && !next.read) ||
      (prev.write && !next.write)
    writePermissions(next)
    permissionsRef.current = next
    setPermissionsState(next)
    clientRef.current?.setPermissions(next)
    // Calls already past the dispatcher gate keep running; abort them so a
    // revoked write doesn't complete and feed a stale success to the agent.
    if (isDowngrade) {
      for (const aborter of Array.from(inflightAbortersRef.current.values())) {
        aborter.abort(PERMISSIONS_REVOKED_REASON)
      }
    }
  }, [])

  const disconnect = useCallback(() => {
    if (clientRef.current) {
      clientRef.current.disconnect("user_disconnect")
    }
    clearPendingPair()
    nextContractRef.current = { mode: "mcp" }
    opensAgentChatOnPairRef.current = false
    attemptSawActiveRef.current = false
    setPendingReconsent(null)
    setPendingConsent(null)
    setConsentInFlight(false)
    setConsentSucceeded(false)
    setUrl(null)
    setToken(null)
    setPairedAgent(null)
    setMcpClientName(null)
    setStatus("disconnected")
    setLatencyMs(null)
    setLastError(null)
    setRetryAttempt(0)
    setVersionMismatch(null)
    digestRef.current = createUserActionDigestState()
    freshnessRef.current.reset()
    permissionsNoticeRef.current = createPermissionsNoticeState(
      permissionsRef.current,
    )
  }, [])

  useEffect(() => {
    clearLegacyLocalStorage()

    if (typeof window !== "undefined") {
      consumePendingPairFromUrl()
    }
    const pair = readPendingPair()
    if (!pair) return
    if (pair.consented) {
      nextContractRef.current = contractFromAgent(pair.agent)
      opensAgentChatOnPairRef.current = false
      setConnectAttempt((n) => n + 1)
      setUrl(pair.url)
      setToken(pair.token)
      setPairedAgent(pair.agent ?? null)
      setMcpClientName(pair.mcpClient ?? null)
    } else {
      void trackEvent(ConsoleEvent.MCP_PAIRING_PROMPTED)
      setPendingConsent({
        url: pair.url,
        token: pair.token,
        agent: pair.agent,
        mcpClient: pair.mcpClient,
        opensChatOnConfirm: true,
      })
    }
  }, [])

  // After give-up against a dead bridge, drop a consented pair so a refresh
  // doesn't restart an infinite-retry loop. Pre-consent pairs stay — the
  // modal's "Try again" needs them.
  useEffect(() => {
    if (status !== "disconnected") return
    if (!url || !token) return
    if (!lastError) return
    const stored = readPendingPair()
    if (stored?.consented) clearPendingPair()
  }, [status, url, token, lastError])

  // Remember the first successful bridge connection to suppress the
  // notebooks onboarding surfaces from then on.
  useEffect(() => {
    if (
      effectiveStatus === "connected" &&
      !notebookOnboarding.mcpEverConnected
    ) {
      updateNotebookOnboarding({ mcpEverConnected: true })
    }
  }, [
    effectiveStatus,
    notebookOnboarding.mcpEverConnected,
    updateNotebookOnboarding,
  ])

  // Don't flip consentSucceeded inside the timer: Radix keeps the modal
  // mounted during its 0.25s exit animation, so a flip would briefly swap
  // success → default.
  // A minor mismatch connects fine but must keep the modal open so the user
  // actually reads the upgrade command — never auto-close past it.
  useEffect(() => {
    if (
      !consentSucceeded ||
      pendingReconsent ||
      effectiveVersionMismatch ||
      waitingForAgent ||
      effectiveStatus !== "connected" ||
      lastError
    )
      return
    const t = setTimeout(() => {
      setPendingConsent(null)
    }, CONSENT_SUCCESS_AUTOCLOSE_MS)
    return () => clearTimeout(t)
  }, [
    consentSucceeded,
    pendingReconsent,
    effectiveVersionMismatch,
    waitingForAgent,
    effectiveStatus,
    lastError,
  ])

  const acceptPendingConsent = useCallback(
    (committedPermissions: Permissions) => {
      if (
        !pendingConsent ||
        consentInFlight ||
        (consentSucceeded && effectiveStatus === "reconnecting")
      )
        return
      void trackEvent(ConsoleEvent.MCP_PAIRING_ACCEPTED, {
        permissionLevel: permissionLevelOf(
          normalizePermissions(committedPermissions),
        ),
      })
      // Order matters: both live re-consent activation and a newly constructed
      // client read permissionsRef.current.
      setPermissions(committedPermissions)
      if (
        pendingReconsent &&
        activeConnectionRef.current?.confirmReconsent(
          pendingReconsent.connection,
        )
      ) {
        attemptSawActiveRef.current = false
        setPendingReconsent(null)
        setConsentInFlight(false)
        setConsentSucceeded(true)
        return
      }
      setPendingReconsent(null)
      nextContractRef.current = contractFromAgent(pendingConsent.agent)
      opensAgentChatOnPairRef.current = Boolean(
        pendingConsent.opensChatOnConfirm,
      )
      attemptSawActiveRef.current = false
      setConsentInFlight(true)
      setConsentSucceeded(false)
      setLastError(null)
      setRetryAttempt(0)
      setVersionMismatch(null)
      setConnectAttempt((n) => n + 1)
      setUrl(pendingConsent.url)
      setToken(pendingConsent.token)
      setPairedAgent(pendingConsent.agent ?? null)
      setMcpClientName(pendingConsent.mcpClient ?? null)
    },
    [
      pendingConsent,
      pendingReconsent,
      consentInFlight,
      consentSucceeded,
      effectiveStatus,
      setPermissions,
    ],
  )

  const declinePendingConsent = useCallback(() => {
    // Only dismiss without disconnecting when the session is actively confirmed
    // and, for chat mode, backed by an attached LocalAgentChannel. Declining
    // while unconsented, awaiting re-consent, downgraded, or disconnected
    // always disconnects cleanly and clears persisted state.
    const isConfirmedActive =
      consentSucceeded &&
      !pendingReconsent &&
      (effectiveStatus === "connected" || effectiveStatus === "reconnecting") &&
      (!confirmedConsent?.agent || localAgentChannel !== null)
    if (isConfirmedActive) {
      setPendingConsent(null)
      return
    }
    void trackEvent(ConsoleEvent.MCP_PAIRING_DECLINED)
    nextContractRef.current = { mode: "mcp" }
    opensAgentChatOnPairRef.current = false
    attemptSawActiveRef.current = false
    setPendingReconsent(null)
    setPendingConsent(null)
    setConsentInFlight(false)
    setConsentSucceeded(false)
    if (clientRef.current) {
      clientRef.current.disconnect("user_disconnect")
      clientRef.current = null
    }
    activeConnectionRef.current = null
    setUrl(null)
    setToken(null)
    setPairedAgent(null)
    setMcpClientName(null)
    setRetryAttempt(0)
    setLastError(null)
    setVersionMismatch(null)
    clearPendingPair()
  }, [
    consentSucceeded,
    pendingReconsent,
    effectiveStatus,
    confirmedConsent,
    localAgentChannel,
  ])

  const mcpClient = useMemo(() => mcpClientOf(mcpClientName), [mcpClientName])

  const value = useMemo<MCPBridgeContextValue>(
    () => ({
      status: effectiveStatus,
      latencyMs,
      lastError,
      retryAttempt,
      versionMismatch: effectiveVersionMismatch,
      url,
      token,
      connect,
      disconnect,
      permissions,
      setPermissions,
      pairedAgent,
      mcpClient,
      awaitingReconsent: pendingReconsent !== null,
    }),
    [
      effectiveStatus,
      latencyMs,
      lastError,
      retryAttempt,
      effectiveVersionMismatch,
      url,
      token,
      connect,
      disconnect,
      permissions,
      setPermissions,
      pairedAgent,
      mcpClient,
      pendingReconsent,
    ],
  )

  return (
    <MCPBridgeContext.Provider value={value}>
      <LocalAgentContext.Provider value={localAgentChannel}>
        <LocalAgentSchemaAccessContext.Provider
          value={permissions.grantSchemaAccess}
        >
          {children}
        </LocalAgentSchemaAccessContext.Provider>
      </LocalAgentContext.Provider>
      <PairingConsentModal
        pending={confirmedConsent}
        isConnecting={consentInFlight}
        succeeded={consentSucceeded && effectiveStatus === "connected"}
        reconnecting={consentSucceeded && effectiveStatus === "reconnecting"}
        agentWarning={agentWarning}
        agentStarting={waitingForAgent && !agentWarning}
        onRestartAgent={() => localAgentChannel?.restart()}
        retryAttempt={retryAttempt}
        error={consentInFlight ? null : lastError}
        versionMismatch={effectiveVersionMismatch}
        permissions={permissions}
        onConnect={acceptPendingConsent}
        onCancel={declinePendingConsent}
      />
    </MCPBridgeContext.Provider>
  )
}
