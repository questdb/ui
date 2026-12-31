import {
  EXPECTED_MCP_VERSION,
  isBridgeVersionMismatch,
  type BridgeVersionMismatch,
} from "./protocolVersion"
import { normalizeAgentInfo } from "./pairValidation"
import type { Permissions } from "../tools/permissions"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"
import type {
  AgentInboundMessage,
  AgentOutboundMessage,
  AgentResume,
} from "../localAgent/protocol"
import {
  WS_CLOSE_CODES,
  type AnyMessage,
  type CancelMessage,
  type CloseReason,
  type HelloAckMessage,
  type HelloMessage,
  type PingMessage,
  type PongMessage,
  type ToolCallMessage,
  type ToolResultMessage,
  type ToolSchema,
} from "./types"

// These close codes will never resolve without user action — reconnecting
// just burns retries.
const TERMINAL_BRIDGE_CLOSE_CODES = new Set<number>([
  WS_CLOSE_CODES.superseded,
  WS_CLOSE_CODES.token_invalid,
  WS_CLOSE_CODES.major_version_mismatch,
])

const AGENT_OUTBOUND_TYPES: Record<AgentOutboundMessage["type"], true> = {
  agent_status: true,
  agent_update: true,
  agent_turn_end: true,
  agent_question: true,
  agent_question_closed: true,
}

const isAgentOutboundMessage = (msg: AnyMessage): msg is AgentOutboundMessage =>
  typeof msg.type === "string" && Object.hasOwn(AGENT_OUTBOUND_TYPES, msg.type)

export const CONNECTED_ELSEWHERE_ERROR =
  "Your agent is connected to another browser tab. Disconnect it there, then try again."

const terminalCloseMessage = (code: number, reason: string): string => {
  if (code === WS_CLOSE_CODES.superseded) {
    return CONNECTED_ELSEWHERE_ERROR
  }
  if (code === WS_CLOSE_CODES.token_invalid) {
    return "This link no longer works, probably because your agent restarted. Open the new link it shows."
  }
  if (code === WS_CLOSE_CODES.major_version_mismatch) {
    return `Your agent runs a version this console does not support. This console expects ${EXPECTED_MCP_VERSION}.`
  }
  return reason && !/\bnpx\b/i.test(reason)
    ? reason
    : `The connection closed with code ${code}.`
}

export type MCPBridgeClientStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"

type Listener<T> = (payload: T) => void

type EventMap = {
  status: MCPBridgeClientStatus
  toolCall: ToolCallMessage
  cancel: CancelMessage
  helloAck: HelloAckMessage
  latency: number
  error: Error
  retryAttempt: number
  versionMismatch: BridgeVersionMismatch | null
  // No retry can succeed: the bridge does not take this key. Every other
  // close can still end in a connection to the same bridge.
  keyRejected: undefined
  agentMessage: AgentOutboundMessage
  // The console is about to close the socket on purpose; it is still open.
  closing: CloseReason
}

export const HELLO_TIMEOUT_MS = 10_000
const HEARTBEAT_INTERVAL_MS = 5_000
const PONG_TIMEOUT_MS = 10_000
const RECONNECT_INTERVAL_MS = 3_000
const JITTER = 0.25
// Ephemeral bridge model (fresh port + token per Claude Code restart): a
// vanished bridge can't return at the same URL, so longer retries just lie
// via the status pill.
export const MAX_RECONNECT_ATTEMPTS = 5

const MAX_CONSECUTIVE_FAILED_ATTEMPTS = MAX_RECONNECT_ATTEMPTS

const monotonicNow = (): number =>
  typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now()

const jittered = (base: number): number => {
  const delta = base * JITTER
  return Math.round(base + (Math.random() * 2 - 1) * delta)
}

const randomNonce = (): string => {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID()
  }
  return Math.random().toString(36).slice(2)
}

export type MCPBridgeClientOptions = {
  url: string
  token: string
  tools: ToolSchema[]
  consoleOrigin: string
  // Mutable post-connect via `setPermissions` so silent reconnects still
  // announce the latest values to the bridge in the next hello.
  permissions: Permissions
  lastSessionId?: string
  // Test seam — defaults to global WebSocket. Lets unit tests inject a fake.
  websocketFactory?: (url: string) => WebSocket
}

export class MCPBridgeClient {
  private readonly opts: MCPBridgeClientOptions
  private permissions: Permissions
  private sessionId: string | null
  private ws: WebSocket | null = null
  // The socket whose hello_ack the console accepted. It alone carries session
  // frames either way, so a new socket or a new hello_ack starts unaccepted.
  private acceptedSocket: WebSocket | null = null
  private heldAgentStatus: AgentOutboundMessage | null = null
  private _status: MCPBridgeClientStatus = "disconnected"
  private _latencyMs: number | null = null
  private listeners = new Map<
    keyof EventMap,
    Set<Listener<EventMap[keyof EventMap]>>
  >()
  private pendingResults = new Set<(connected: boolean) => void>()
  private helloTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private pongTimer: ReturnType<typeof setTimeout> | null = null
  private outstandingPing: { nonce: string; sentAt: number } | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private hadSession = false
  private everHadSession = false
  private explicitlyClosed = false
  private _consecutiveFailedAttempts = 0
  private get consecutiveFailedAttempts(): number {
    return this._consecutiveFailedAttempts
  }
  // Setter so every mutation also fires retryAttempt without a separate emit call.
  private set consecutiveFailedAttempts(next: number) {
    if (this._consecutiveFailedAttempts === next) return
    this._consecutiveFailedAttempts = next
    this.emit("retryAttempt", next)
  }
  private onVisibilityChange: (() => void) | null = null
  private getAgentResume: () => AgentResume | undefined = () => undefined

  constructor(opts: MCPBridgeClientOptions) {
    this.opts = opts
    this.permissions = opts.permissions
    this.sessionId = opts.lastSessionId ?? null
  }

  // No push over the open WS — bridge sees changes on the next hello frame;
  // runtime informing rides the dispatcher dirty notice.
  setPermissions(next: Permissions): void {
    this.permissions = next
  }

  // Read for each hello: what the console has of the agent's turns.
  setAgentResume(getAgentResume: () => AgentResume | undefined): void {
    this.getAgentResume = getAgentResume
  }

  get status(): MCPBridgeClientStatus {
    return this._status
  }

  get latencyMs(): number | null {
    return this._latencyMs
  }

  on<K extends keyof EventMap>(
    event: K,
    handler: Listener<EventMap[K]>,
  ): () => void {
    let bag = this.listeners.get(event)
    if (!bag) {
      bag = new Set()
      this.listeners.set(event, bag)
    }
    bag.add(handler as Listener<EventMap[keyof EventMap]>)
    return () => bag?.delete(handler as Listener<EventMap[keyof EventMap]>)
  }

  private emit<K extends keyof EventMap>(event: K, payload: EventMap[K]): void {
    const bag = this.listeners.get(event)
    if (!bag) return
    for (const fn of Array.from(bag)) {
      try {
        ;(fn as Listener<EventMap[K]>)(payload)
      } catch {
        // One bad handler must not break the others.
      }
    }
  }

  private setStatus(next: MCPBridgeClientStatus): void {
    if (this._status === next) return
    this._status = next
    if (next === "disconnected") {
      for (const finish of this.pendingResults) finish(false)
    }
    this.emit("status", next)
  }

  connect(): void {
    this.explicitlyClosed = false
    this.attachVisibilityListener()
    this.openSocket()
  }

  disconnect(reason: CloseReason = "user_disconnect"): void {
    this.emit("closing", reason)
    this.explicitlyClosed = true
    this.cancelReconnect()
    this.clearHelloTimer()
    this.stopHeartbeat()
    this.detachVisibilityListener()
    const socket = this.ws
    this.ws = null
    this.hadSession = false
    if (socket && socket.readyState <= WebSocket.OPEN) {
      try {
        socket.close(1000, reason)
      } catch {
        // Some envs throw on double-close.
      }
    }
    this.setStatus("disconnected")
  }

  get sessionAccepted(): boolean {
    return this.ws !== null && this.ws === this.acceptedSocket
  }

  // A helloAck listener, or the user's later consent, lets the session start.
  // `activate` prepares its consumers before anything held reaches them.
  acceptSession(activate: () => void): void {
    this.acceptedSocket = this.ws
    activate()
    if (!this.sessionAccepted) return
    const status = this.heldAgentStatus
    this.heldAgentStatus = null
    if (status) this.emit("agentMessage", status)
    for (const finish of this.pendingResults) finish(true)
  }

  // Queueing is not a write: the result waits for an accepted session, and
  // `signal` must cancel it for as long as it waits.
  async sendToolResult(
    msg: ToolResultMessage,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (signal.aborted || this._status === "disconnected") return false
    if (this.canSendAgentMessage()) return this.send(msg)
    return new Promise((resolve) => {
      const cancel = () => finish(false)
      const finish = (connected: boolean) => {
        this.pendingResults.delete(finish)
        signal.removeEventListener("abort", cancel)
        resolve(connected && this.send(msg))
      }
      this.pendingResults.add(finish)
      signal.addEventListener("abort", cancel, { once: true })
    })
  }

  // Tells the agent only that its call did not run, so it needs no accepted
  // session and never waits for one.
  refuseToolCall(requestId: string, text: string): void {
    this.send({
      v: EXPECTED_MCP_VERSION,
      type: "tool_result",
      requestId,
      content: [{ type: "text", text }],
      isError: true,
    } satisfies ToolResultMessage)
  }

  canSendAgentMessage(): boolean {
    return this.sessionAccepted && this.ws?.readyState === WebSocket.OPEN
  }

  sendAgentMessage(msg: AgentInboundMessage): boolean {
    return this.canSendAgentMessage() && this.send(msg)
  }

  private buildSocketUrl(): string {
    // The bridge reads both params at the WS upgrade, before any hello: the
    // token to authorize, and lastSessionId to take over the stale socket of a
    // reconnect instead of rejecting it as a second console.
    const base = this.opts.url
    const params = new URLSearchParams({ token: this.opts.token })
    if (this.sessionId !== null) {
      params.set("lastSessionId", this.sessionId)
    }
    const sep = base.includes("?") ? "&" : "?"
    return `${base}${sep}${params.toString()}`
  }

  private openSocket(): void {
    if (this.explicitlyClosed || this.ws) return
    this.setStatus(
      this._status === "reconnecting" ? "reconnecting" : "connecting",
    )
    if (this.explicitlyClosed) return
    // Never log the URL — the query string carries the auth token.
    const fullUrl = this.buildSocketUrl()
    const factory =
      this.opts.websocketFactory ?? ((u: string) => new WebSocket(u))
    let socket: WebSocket
    try {
      socket = factory(fullUrl)
    } catch (err) {
      console.error("[MCPBridgeClient] WebSocket constructor threw:", err)
      this.emit(
        "error",
        new Error("Could not open the connection to your agent."),
      )
      this.scheduleReconnect()
      return
    }
    this.ws = socket
    socket.addEventListener("open", () => {
      if (this.ws === socket) this.onOpen(socket)
    })
    socket.addEventListener("message", (ev) => {
      if (this.ws === socket) this.onMessage(ev)
    })
    socket.addEventListener("close", (ev) => {
      if (this.ws === socket) this.onClose(ev)
    })
    socket.addEventListener("error", (ev) => {
      if (this.ws === socket) this.onError(ev)
    })
  }

  private onOpen(socket: WebSocket): void {
    // Never log the token, not even a prefix — 4 bytes is enough to
    // confirm an exfiltrated token if a leak appears elsewhere.
    const hello: HelloMessage = {
      v: EXPECTED_MCP_VERSION,
      type: "hello",
      token: this.opts.token,
      userAgent:
        typeof navigator !== "undefined" ? navigator.userAgent : "node",
      expectedBridgeVersion: EXPECTED_MCP_VERSION,
      consoleOrigin: this.opts.consoleOrigin,
      tools: this.opts.tools,
      permissions: this.permissions,
      agentResume: this.getAgentResume(),
    }
    // Stay in `connecting`/`reconnecting` until the bridge acks, but do not
    // leave pending turns waiting forever on an open, silent socket.
    this.clearHelloTimer()
    this.helloTimer = setTimeout(() => {
      if (this.ws !== socket) return
      this.clearHelloTimer()
      // Retire this socket before closing it. A late close or ack must not
      // interfere with the next socket, and close might not arrive promptly.
      this.ws = null
      try {
        socket.close(WS_CLOSE_CODES.protocol_violation, "hello_timeout")
      } catch {
        // Retry even if the socket could not be closed.
      }
      this.scheduleReconnect()
    }, HELLO_TIMEOUT_MS)
    this.send(hello)
  }

  private clearHelloTimer(): void {
    if (this.helloTimer === null) return
    clearTimeout(this.helloTimer)
    this.helloTimer = null
  }

  private onMessage = (ev: MessageEvent): void => {
    let parsed: AnyMessage
    try {
      parsed =
        typeof ev.data === "string"
          ? (JSON.parse(ev.data) as AnyMessage)
          : (JSON.parse(String(ev.data)) as AnyMessage)
    } catch {
      // Forward-compat: tolerate malformed frames; let the bridge close us
      // with `protocol_violation` if it cares.
      return
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof parsed.type !== "string"
    )
      return
    // No strict `v` equality: `v` carries bridge semver; same-major drift
    // is tolerated, major mismatches arrive as close code 4004.
    if (isAgentOutboundMessage(parsed)) {
      if (this.sessionAccepted) this.emit("agentMessage", parsed)
      else if (this._status === "connected" && parsed.type === "agent_status") {
        // The agent need not repeat a status sent while the user decides.
        this.heldAgentStatus = parsed
      }
      return
    }
    switch (parsed.type) {
      case "hello_ack":
        this.handleHelloAck(parsed)
        return
      case "tool_call":
        this.emit("toolCall", parsed)
        return
      case "cancel":
        // Only stops work, and the bridge may send it before hello_ack.
        this.emit("cancel", parsed)
        return
      case "ping":
        this.send({
          v: EXPECTED_MCP_VERSION,
          type: "pong",
          nonce: parsed.nonce,
        } satisfies PongMessage)
        return
      case "pong":
        this.handlePong(parsed)
        return
      default:
        return
    }
  }

  private onClose = (ev?: unknown): void => {
    const code = (ev as { code?: number } | undefined)?.code ?? 0
    const reason = (ev as { reason?: string } | undefined)?.reason ?? ""
    // eslint-disable-next-line no-console
    console.log("[MCPBridgeClient] WS close event:", {
      code,
      reason,
      wasClean: (ev as { wasClean?: boolean } | undefined)?.wasClean,
    })
    const hadSession = this.hadSession
    this.hadSession = false
    if (hadSession && !this.explicitlyClosed) {
      void trackEvent(ConsoleEvent.MCP_DISCONNECTED, {
        closeCode: code,
        terminal: TERMINAL_BRIDGE_CLOSE_CODES.has(code),
      })
    }
    this.clearHelloTimer()
    this.stopHeartbeat()
    this.ws = null
    if (this.explicitlyClosed) {
      this.setStatus("disconnected")
      return
    }
    // Stop retrying and mark explicitlyClosed so the visibility listener
    // doesn't resurrect the loop on tab focus — only a fresh deep-link
    // re-pair can recover from these codes.
    if (TERMINAL_BRIDGE_CLOSE_CODES.has(code)) {
      if (!hadSession) void trackEvent(ConsoleEvent.MCP_CONNECT_FAILED)
      this.cancelReconnect()
      this.explicitlyClosed = true
      if (code === WS_CLOSE_CODES.major_version_mismatch) {
        this.emit("versionMismatch", "major")
      }
      if (code === WS_CLOSE_CODES.token_invalid) {
        this.emit("keyRejected", undefined)
      }
      this.emit("error", new Error(terminalCloseMessage(code, reason)))
      this.setStatus("disconnected")
      return
    }
    this.scheduleReconnect()
  }

  private onError = (ev?: unknown): void => {
    console.error("[MCPBridgeClient] WS error event:", ev)
    // Detail surfaces via the close event that follows.
  }

  private handleHelloAck(msg: HelloAckMessage): void {
    const socket = this.ws
    this.acceptedSocket = null
    this.heldAgentStatus = null
    this.clearHelloTimer()
    this.sessionId = msg.sessionId
    if (!this.everHadSession) {
      this.everHadSession = true
      void trackEvent(ConsoleEvent.MCP_CONNECTED)
    }
    this.hadSession = true
    this.consecutiveFailedAttempts = 0
    const { agent: rawAgent, ...rest } = msg
    const agent = normalizeAgentInfo(rawAgent)
    const normalized: HelloAckMessage = agent ? { ...rest, agent } : rest
    // Emit before `connected` so consumers see the drift in the same paint
    // the session goes live, never a frame of clean-connected first.
    this.emit(
      "versionMismatch",
      isBridgeVersionMismatch(normalized.v) ? "minor" : null,
    )
    this.emit("helloAck", normalized)
    // A listener can refuse the session by disconnecting.
    if (this.ws !== socket) return
    this.setStatus("connected")
    this.startHeartbeat(normalized.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS)
  }

  private handlePong(msg: PongMessage): void {
    if (!this.outstandingPing || this.outstandingPing.nonce !== msg.nonce) {
      return
    }
    const rtt = monotonicNow() - this.outstandingPing.sentAt
    this._latencyMs = rtt
    this.emit("latency", rtt)
    this.outstandingPing = null
    if (this.pongTimer) {
      clearTimeout(this.pongTimer)
      this.pongTimer = null
    }
  }

  private startHeartbeat(intervalMs: number): void {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => this.sendPing(), intervalMs)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.pongTimer) {
      clearTimeout(this.pongTimer)
      this.pongTimer = null
    }
    this.outstandingPing = null
  }

  private sendPing(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    if (this.outstandingPing) {
      // Previous pong never came; force-terminate to fall into reconnect.
      this.terminateAndReconnect()
      return
    }
    const nonce = randomNonce()
    const sentAt = monotonicNow()
    this.outstandingPing = { nonce, sentAt }
    this.send({
      v: EXPECTED_MCP_VERSION,
      type: "ping",
      nonce,
    } satisfies PingMessage)
    this.pongTimer = setTimeout(() => {
      this.terminateAndReconnect()
    }, PONG_TIMEOUT_MS)
  }

  private terminateAndReconnect(): void {
    if (!this.ws) return
    try {
      // Browsers reject close codes outside 1000 and 3000-4999 with
      // InvalidAccessError, leaving the WS OPEN and looping until the
      // peer's pong-timeout fires. 4005 (protocol_violation) is in range.
      this.ws.close(WS_CLOSE_CODES.protocol_violation, "pong_timeout")
    } catch {
      // close handler will still run.
    }
  }

  private scheduleReconnect(): void {
    if (this.explicitlyClosed) return
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.consecutiveFailedAttempts += 1
    if (this.consecutiveFailedAttempts > MAX_CONSECUTIVE_FAILED_ATTEMPTS) {
      void trackEvent(ConsoleEvent.MCP_CONNECT_FAILED)
      this.setStatus("disconnected")
      return
    }
    this.setStatus("reconnecting")
    if (this.explicitlyClosed || this.ws) return
    const delay = jittered(RECONNECT_INTERVAL_MS)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.openSocket()
    }, delay)
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.consecutiveFailedAttempts = 0
  }

  // Background tabs throttle setInterval/setTimeout, so foregrounding
  // the tab triggers an immediate retry instead of waiting up to several
  // seconds for the scheduled one.
  private attachVisibilityListener(): void {
    if (typeof document === "undefined" || this.onVisibilityChange) return
    const handler = (): void => {
      if (document.visibilityState !== "visible") return
      if (this.explicitlyClosed) return
      if (this._status === "connected" || this._status === "connecting") return
      // An open or opening retry already owns this attempt and its budget.
      if (this.ws) return
      // Don't resurrect a gave-up session on tab focus — the user must
      // click "Try again" to opt back in.
      if (this.consecutiveFailedAttempts > MAX_CONSECUTIVE_FAILED_ATTEMPTS) {
        return
      }
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer)
        this.reconnectTimer = null
      }
      // Foregrounding can speed up a retry, not restart its budget.
      this.openSocket()
    }
    document.addEventListener("visibilitychange", handler)
    this.onVisibilityChange = handler
  }

  private detachVisibilityListener(): void {
    if (typeof document === "undefined" || !this.onVisibilityChange) return
    document.removeEventListener("visibilitychange", this.onVisibilityChange)
    this.onVisibilityChange = null
  }

  private send(msg: AnyMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      console.warn(
        "[MCPBridgeClient] send dropped — ws not OPEN, type =",
        msg.type,
        "readyState =",
        this.ws?.readyState,
      )
      return false
    }
    try {
      this.ws.send(JSON.stringify(msg))
      return true
    } catch (err) {
      console.error("[MCPBridgeClient] send threw:", err)
      this.emit("error", new Error("Could not send to your agent."))
      return false
    }
  }
}
