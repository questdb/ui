import isEqual from "lodash.isequal"
import type { StatusCallback } from "../ai/aiAssistant"
import type { ChatCoverage } from "../ai/historyAccess"
import type { MCPBridgeClient } from "../mcp/MCPBridgeClient"
import { AIOperationStatus } from "../../providers/AIStatusProvider"
import { EXPECTED_MCP_VERSION } from "../mcp/protocolVersion"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"
import type {
  AgentPromptImage,
  AgentCommand,
  AgentConfig,
  AgentInfo,
  AgentOutboundMessage,
  AgentQuestionMessage,
  AgentResume,
  AgentState,
  AgentTurnResult,
  AgentUpdate,
} from "./protocol"
import { buildQuestionRecord, type QuestionRecord } from "./questionTranscript"
import type { AgentReceipt } from "./priorConversation"
import { hashString } from "../hashString"

// A turn the channel ended because it lost the agent's connection, not one
// the agent ended.
type ConnectionLostResult = Extract<AgentTurnResult, { outcome: "failed" }> & {
  connectionLost: true
}

export type LocalAgentTurnResult = AgentTurnResult | ConnectionLostResult

const connectionLost = (agentLabel: string): ConnectionLostResult => ({
  outcome: "failed",
  error: `The connection to ${agentLabel} was lost.`,
  connectionLost: true,
})

export const LOCAL_SCHEMA_ACCESS_CHANGED =
  "Schema access changed. Check your permissions and retry."

const TURN_IN_PROGRESS: AgentTurnResult = {
  outcome: "failed",
  error: "The agent is still answering the previous message.",
}

const CANCELLED: AgentTurnResult = {
  outcome: "completed",
  stopReason: "cancelled",
  usage: null,
}

const raceWithAbort = (
  promise: Promise<void>,
  signal: AbortSignal | undefined,
): Promise<void> => {
  if (!signal) return promise
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve()
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      () => {
        signal.removeEventListener("abort", onAbort)
        resolve()
      },
      (error) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

// A notebook snapshot in a prompt. Its generation, taken before the snapshot,
// lets an edit another chat commits before the prompt is accepted void it.
export type NotebookRead = {
  bufferId: number
  readSeq: number
  generation?: number
}

export type LocalAgentUpdate =
  | Exclude<AgentUpdate, { kind: "dispatched" }>
  | { kind: "question_record"; record: QuestionRecord }
  | { kind: "question_retracted"; record: QuestionRecord }

export type LocalAgentPrompt = {
  conversationId: string
  text: string
  continuesSession?: boolean
  // Permission ceilings when the prompt was prepared, before any wait.
  canRead?: boolean
  canAccessSchema?: boolean
  images?: AgentPromptImage[]
  notebookRead: NotebookRead | null
  signal?: AbortSignal
  // Called once the prompt has been written to the bridge.
  onSent?: () => void
  // The bridge reported that the agent has the prompt. Writing it is not
  // enough: the agent can fail to start, and the bridge holds a prompt while
  // the agent still runs a stopped turn.
  onAccepted?: () => void
  // The agent's session for this chat is new, and has not run this prompt.
  onSessionReplaced?: () => void
  onUpdate: (update: LocalAgentUpdate) => void
  onToolStatus: StatusCallback
  // The query the agent suggests with suggest_query, for the chat answer to
  // show as its suggested change. Without it, the turn takes no suggestion.
  onSuggestedQuery?: (sql: string) => void
}

export type LocalAgentPreferencesWire = {
  model: string | null
  effort: string | null
}

// Older bridges and provider errors can suggest downloading a CLI via npx.
// Connection guidance assumes the user already has their agent installed.
const agentErrorForDisplay = (label: string, message: string): string => {
  if (!/\bnpx\b/i.test(message)) return message
  return /sign[ -]?in|log[ -]?in|authenticat/i.test(message)
    ? `Open ${label} in your terminal and sign in, then try again.`
    : `Open ${label} in your terminal to check the error, then try again.`
}

export type LocalAgentSnapshot = {
  info: AgentInfo
  state: AgentState
  error: string | null
  // What a new chat starts with. For a given chat, see agentConfigFor.
  config: AgentConfig | null
  // The configuration of each chat whose agent session is open.
  conversationConfigs?: Record<string, AgentConfig>
  // Questions the agent waits on the user to answer.
  questions: AgentQuestionMessage[]
  // The commands the agent takes, like /review.
  commands: AgentCommand[]
  // Whether the agent reads images the user attaches.
  acceptsImages: boolean
  // The commands and image support are the agent's own report, also when it
  // failed after it made one.
  hasReported?: boolean
}

export type HistoryPermission = "readAccess" | "schemaAccess"

export type LocalAgentChannelOptions = {
  info: AgentInfo
  canRead?: () => boolean
  canAccessSchema?: () => boolean
  hasSavedHistory?: (
    conversationId: string,
    permission: HistoryPermission,
  ) => boolean
  onNotebookRead: (conversationId: string, read: NotebookRead) => void
  // Invoked when the agent loses session context over a live connection:
  // with a conversationId when that chat's session was replaced, or without
  // one when the agent process stopped or restarted.
  onSessionReset?: (conversationId?: string) => void
}

// The turn a tool call that names a conversation belongs to, captured when
// the call arrives. A call of a turn the user stopped is refused before it
// runs: a tool that ignores an aborted signal would still act.
export type ToolRequestTurn =
  | { stopped: true }
  | {
      stopped: false
      canRead: boolean
      canAccessSchema: boolean
      setStatus: StatusCallback
      signal: AbortSignal
      onSuggestedQuery?: (sql: string) => void
    }

type PendingTurn = {
  turnId: string
  canRead: boolean
  canAccessSchema: boolean
  accept: () => void
  onSessionReplaced: LocalAgentPrompt["onSessionReplaced"]
  onUpdate: LocalAgentPrompt["onUpdate"]
  // When each question first arrived. Like the answers, it is kept by request
  // ID only for this turn; the saved records never hold the ID.
  askedAt: Map<string, number>
  sentAnswers: Map<string, QuestionRecord>
  onToolStatus: StatusCallback
  onSuggestedQuery: LocalAgentPrompt["onSuggestedQuery"]
  toolSignal: AbortSignal
  settle: (result: LocalAgentTurnResult) => void
  // Set once the user stops the turn; resolves when the turn is settled.
  stopping: Promise<void> | null
  // Why the console cancelled the prompt. The agent can still get it at that
  // moment and answer, so this replaces only a cancelled end.
  revoked?: AgentTurnResult
  withdrawIfRevoked: () => void
  onCancelSent: () => void
}

// The bridge keeps one agent session per chat for an agent and workspace,
// across reconnects, page reloads and bridge restarts. Its history marker
// names that agent and workspace, not a channel: a prompt that skips history
// the marker has seen continues the session, and a bridge whose session is
// new asks for that history (needsHistory). The bridge keys the session by
// agent ID, not its display name, so a renamed launcher keeps the marker.
const agentSessionMarkerOf = ({ id, cwd }: AgentInfo): string =>
  `agent-session:${hashString(JSON.stringify([id, cwd]))}`

// The console side of one paired agent bridge. It runs turns, keeps the
// agent's status and pending questions for the UI, and forwards preferences.
export class LocalAgentChannel {
  readonly sessionId: string
  private turns = new Map<string, PendingTurn>()
  // The messages the agent received, by chat. The chat has them too
  // (ConversationMessage.receivedBy), but a turn that waits for a stopped one
  // holds an older copy of it, and a mark that could not be saved is lost when
  // the user leaves the chat.
  private received = new Map<string, ChatCoverage>()

  receivedMessages(conversationId: string): ChatCoverage | undefined {
    return this.received.get(conversationId)
  }

  recordReceived(
    conversationId: string,
    { messageIds, partialIds = [], replacesLostSession }: AgentReceipt,
  ) {
    const known = replacesLostSession
      ? []
      : (this.received.get(conversationId) ?? [])
    const received = messageIds.map(
      (id) => [id, partialIds.includes(id) ? "part" : "whole"] as const,
    )
    const next = new Map([...known, ...received])
    if (next.size === 0) this.received.delete(conversationId)
    else this.received.set(conversationId, next)
  }

  // Revoking a grant does not erase the agent's existing context.
  private history = {
    readAccess: new Set<string>(),
    schemaAccess: new Set<string>(),
  }
  // The IDs of the cancelled turns that the agent has not ended yet, by
  // conversation, oldest first. The bridge holds the next prompt until then,
  // and the user can stop that one too.
  private stoppedTurns = new Map<string, Set<string>>()
  private disposed = false
  // The number of the last frame handled, for resumeState.
  private lastSeq = 0
  // Prompts that wait for the bridge to reconnect; dispose ends the wait.
  private transportWaits = new Set<() => void>()
  private preferences: LocalAgentPreferencesWire | null = null
  private snapshot: LocalAgentSnapshot
  private listeners = new Set<() => void>()
  private readonly unsubscribe: () => void

  constructor(
    private readonly client: MCPBridgeClient,
    private readonly options: LocalAgentChannelOptions,
  ) {
    this.sessionId = agentSessionMarkerOf(options.info)
    this.snapshot = {
      info: options.info,
      state: "starting",
      error: null,
      config: null,
      questions: [],
      commands: [],
      acceptsImages: false,
    }
    this.unsubscribe = client.on("agentMessage", (msg) =>
      this.handleMessage(msg),
    )
  }

  get info(): AgentInfo {
    return this.options.info
  }

  get canRead(): boolean {
    return this.options.canRead?.() ?? false
  }

  get canAccessSchema(): boolean {
    return this.options.canAccessSchema?.() ?? this.canRead
  }

  hasHistory(conversationId: string, permission: HistoryPermission): boolean {
    return (
      this.history[permission].has(conversationId) ||
      this.options.hasSavedHistory?.(conversationId, permission) === true
    )
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): LocalAgentSnapshot => this.snapshot

  // Transport readiness is separate from agent state and channel identity.
  // The client publishes connected only after the console judged the hello
  // acknowledgement.
  isTransportReady = (): boolean =>
    !this.disposed && this.client.canSendAgentMessage()

  subscribeToTransport = (listener: () => void): (() => void) =>
    this.client.on("status", listener)

  // The prompt may contain diagnostics or privileged history, so it needs the
  // permissions it was prepared with until the agent has it.
  private revokedAccess(
    canRead: boolean,
    canAccessSchema: boolean,
  ): AgentTurnResult | undefined {
    if (canAccessSchema && !this.canAccessSchema) {
      return {
        outcome: "failed",
        error: LOCAL_SCHEMA_ACCESS_CHANGED,
      }
    }
    if (canRead && !this.canRead) {
      return {
        outcome: "failed",
        error:
          "Read permission changed. Retry to send without the earlier context.",
      }
    }
    return undefined
  }

  // The user turned a permission off. The bridge can hold a prompt for long,
  // while the agent starts or ends a stopped turn.
  withdrawRevokedPrompts(): void {
    for (const turn of this.turns.values()) turn.withdrawIfRevoked()
  }

  prompt({
    conversationId,
    text,
    continuesSession,
    canRead = this.canRead,
    canAccessSchema = this.canAccessSchema,
    images = [],
    notebookRead,
    signal,
    onSent,
    onAccepted,
    onSessionReplaced,
    onUpdate,
    onToolStatus,
    onSuggestedQuery,
  }: LocalAgentPrompt): Promise<LocalAgentTurnResult> {
    if (signal?.aborted) return Promise.resolve(CANCELLED)
    if (this.disposed) {
      return Promise.resolve(connectionLost(this.options.info.label))
    }
    if (this.turns.has(conversationId)) {
      // What a message sent right after Stop tells the agent depends on whether
      // the agent received the stopped one.
      const ended = this.stoppedTurnSettled(conversationId, signal)
      if (!ended) return Promise.resolve(TURN_IN_PROGRESS)
      return ended.then(() =>
        this.prompt({
          conversationId,
          text,
          continuesSession,
          canRead,
          canAccessSchema,
          images,
          notebookRead,
          signal,
          onSent,
          onAccepted,
          onSessionReplaced,
          onUpdate,
          onToolStatus,
          onSuggestedQuery,
        }),
      )
    }
    const revoked = this.revokedAccess(canRead, canAccessSchema)
    if (revoked) return Promise.resolve(revoked)
    const turnId = crypto.randomUUID()
    const sent = this.client.sendAgentMessage({
      v: EXPECTED_MCP_VERSION,
      type: "agent_prompt",
      conversationId,
      turnId,
      ...(continuesSession && { continuesSession: true }),
      prompt: [
        { type: "text", text },
        ...images.map((image) => ({ type: "image" as const, ...image })),
      ],
    })
    if (!sent) return Promise.resolve(connectionLost(this.options.info.label))
    if (canRead) this.history.readAccess.add(conversationId)
    if (canAccessSchema) this.history.schemaAccess.add(conversationId)
    onSent?.()

    let accepted = false
    let cancelSent = false
    // The bridge ends a stopped turn at once if the agent did not get it. If it
    // did, the agent can take long to end it, and only the bridge waits.
    const settleIfStopped = () => {
      if (accepted && cancelSent)
        this.settleTurn(conversationId, turnId, CANCELLED)
    }
    const accept = () => {
      if (accepted) return
      accepted = true
      if (notebookRead)
        this.options.onNotebookRead(conversationId, notebookRead)
      onAccepted?.()
      settleIfStopped()
    }

    return new Promise((resolve) => {
      let stopped = () => {}
      const toolAborter = new AbortController()
      const cancel = () => {
        turn.stopping = new Promise((resolve) => {
          stopped = resolve
        })
        toolAborter.abort(signal?.reason)
        this.addStoppedTurn(conversationId, turnId)
        this.clearQuestions(conversationId)
        this.sendCancel(conversationId, turnId)
      }
      const turn: PendingTurn = {
        turnId,
        canRead,
        canAccessSchema,
        accept,
        onSessionReplaced,
        onUpdate,
        askedAt: new Map(),
        sentAnswers: new Map(),
        onToolStatus,
        onSuggestedQuery,
        toolSignal: toolAborter.signal,
        stopping: null,
        withdrawIfRevoked: () => {
          if (accepted || turn.stopping || turn.revoked) return
          turn.revoked = this.revokedAccess(canRead, canAccessSchema)
          if (!turn.revoked) return
          this.addStoppedTurn(conversationId, turnId)
          this.sendCancel(conversationId, turnId)
        },
        onCancelSent: () => {
          if (!turn.stopping) return
          cancelSent = true
          settleIfStopped()
        },
        settle: (result) => {
          signal?.removeEventListener("abort", cancel)
          toolAborter.abort()
          resolve(result)
          stopped()
        },
      }
      this.turns.set(conversationId, turn)
      if (signal?.aborted) cancel()
      else signal?.addEventListener("abort", cancel, { once: true })
    })
  }

  // Resolves once it is known whether the agent received a stopped turn. The
  // bridge may be reconnecting by then, so the next prompt waits for that too.
  // Undefined when that is known already.
  stoppedTurnSettled(
    conversationId: string,
    signal: AbortSignal | undefined,
  ): Promise<void> | undefined {
    const stopping = this.turns.get(conversationId)?.stopping
    if (!stopping) return undefined
    return raceWithAbort(stopping, signal).then(() =>
      this.transportReady(signal),
    )
  }

  // Resolves once a prompt can be written, the user stops it, or the channel
  // is released.
  private transportReady(signal: AbortSignal | undefined): Promise<void> {
    if (this.isTransportReady() || this.disposed || signal?.aborted) {
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      const done = () => {
        offStatus()
        signal?.removeEventListener("abort", done)
        this.transportWaits.delete(done)
        resolve()
      }
      const offStatus = this.client.on("status", () => {
        if (this.isTransportReady()) done()
      })
      signal?.addEventListener("abort", done, { once: true })
      this.transportWaits.add(done)
    })
  }

  // Capture the exact turn at receipt, not when the tool eventually reports
  // progress. Its ceilings can only narrow the bridge's live permissions.
  captureToolRequest(
    client: MCPBridgeClient,
    conversationId: string,
  ): ToolRequestTurn | undefined {
    if (this.disposed || client !== this.client) return undefined
    // A request that arrives after Stop still belongs to the stopped turn
    // until the agent ends it, also once the next prompt is written.
    if (this.stoppedTurns.has(conversationId)) return { stopped: true }
    const turn = this.liveTurnOf(conversationId)
    if (!turn) return undefined
    let queryId: string | undefined
    const setStatus: StatusCallback = (status, args) => {
      if (this.liveTurnOf(conversationId) !== turn) return
      // Equal SQL may be run more than once in the same turn. Key each
      // console query's progress and outcome without retaining the wire ID.
      if (status === AIOperationStatus.RunningQuery) {
        queryId ??= crypto.randomUUID()
        args = { ...args, callId: queryId }
      }
      turn.onToolStatus(status, args)
    }
    const { onSuggestedQuery } = turn
    // Aborts when the user stops the turn: a call already running stops, and
    // later calls of the turn are refused above.
    return {
      stopped: false,
      canRead: turn.canRead,
      canAccessSchema: turn.canAccessSchema,
      setStatus,
      signal: turn.toolSignal,
      ...(onSuggestedQuery && {
        onSuggestedQuery: (sql: string) => {
          if (this.liveTurnOf(conversationId) === turn) onSuggestedQuery(sql)
        },
      }),
    }
  }

  // What the bridge has to know when it comes back: it can have written frames
  // to a connection that was already lost, and so can this console.
  resumeState(): AgentResume {
    const turns = Array.from(
      this.unfinishedTurns(),
      ([turnId, conversationId]) => ({
        conversationId,
        turnId,
        ...(this.stoppedTurns.get(conversationId)?.has(turnId) && {
          cancelled: true as const,
        }),
      }),
    )
    return { lastSeq: this.lastSeq, turns }
  }

  resume(): void {
    if (this.disposed) return
    if (this.preferences) this.sendPreferences(this.preferences)
    // Also a Stop that was pressed after the hello left.
    for (const [conversationId, stopped] of this.stoppedTurns) {
      for (const turnId of stopped) this.sendCancel(conversationId, turnId)
    }
  }

  sendPreferences(preferences: LocalAgentPreferencesWire): void {
    this.preferences = preferences
    this.client.sendAgentMessage({
      v: EXPECTED_MCP_VERSION,
      type: "agent_settings",
      ...preferences,
    })
  }

  restart(): void {
    if (this.disposed) return
    void trackEvent(ConsoleEvent.LOCAL_AGENT_RESTART, {
      agent: this.options.info.id,
    })
    if (
      this.client.sendAgentMessage({
        v: EXPECTED_MCP_VERSION,
        type: "agent_restart",
      })
    ) {
      this.options.onSessionReset?.()
    }
  }

  // Null skips the question.
  answerQuestion(
    requestId: string,
    answers: Record<string, string | string[]> | null,
  ): boolean {
    const question = this.snapshot.questions.find(
      (pending) => pending.requestId === requestId,
    )
    if (!question) return false
    const sent = this.client.sendAgentMessage({
      v: EXPECTED_MCP_VERSION,
      type: "agent_question_answer",
      requestId,
      answers,
    })
    if (!sent) return false
    void trackEvent(ConsoleEvent.LOCAL_AGENT_QUESTION, {
      agent: this.options.info.id,
      outcome: answers ? "answered" : "skipped",
    })
    const turn = this.turns.get(question.conversationId)
    if (turn) {
      const record = {
        ...buildQuestionRecord(question, answers),
        askedAt: turn.askedAt.get(requestId),
      }
      turn.sentAnswers.set(requestId, record)
      turn.onUpdate({ kind: "question_record", record })
    }
    this.removeQuestion(requestId)
    return true
  }

  // The conversation of each turn the bridge has not ended, by turn ID. A chat
  // can have more than one: the bridge holds a prompt behind a stopped turn.
  unfinishedTurns(): Map<string, string> {
    const unfinished = new Map<string, string>()
    for (const [conversationId, stopped] of this.stoppedTurns) {
      for (const turnId of stopped) unfinished.set(turnId, conversationId)
    }
    for (const [conversationId, { turnId }] of this.turns)
      unfinished.set(turnId, conversationId)
    return unfinished
  }

  // A channel replacing a disposed one on the same bridge stops the turns it
  // left: nothing shows them anymore, and the bridge still runs them.
  stopTurnsLeftBy(previous: Map<string, string>): void {
    for (const [turnId, conversationId] of previous) {
      this.addStoppedTurn(conversationId, turnId)
      this.sendCancel(conversationId, turnId)
    }
  }

  // The user disconnects: the bridge would keep these turns running through
  // the grace it gives a lost connection, unseen.
  cancelUnfinishedTurns(): void {
    if (this.disposed) return
    for (const [turnId, conversationId] of this.unfinishedTurns()) {
      this.sendCancel(conversationId, turnId)
    }
  }

  dispose(): void {
    this.disposed = true
    this.unsubscribe()
    this.stoppedTurns.clear()
    for (const done of Array.from(this.transportWaits)) done()
    for (const [conversationId, turn] of Array.from(this.turns)) {
      this.settleTurn(
        conversationId,
        turn.turnId,
        connectionLost(this.options.info.label),
      )
    }
    this.listeners.clear()
  }

  private sendCancel(conversationId: string, turnId: string): void {
    const sent = this.client.sendAgentMessage({
      v: EXPECTED_MCP_VERSION,
      type: "agent_cancel",
      conversationId,
      turnId,
    })
    if (sent) this.turnOf(conversationId, turnId)?.onCancelSent()
  }

  private addStoppedTurn(conversationId: string, turnId: string): void {
    const entries = this.stoppedTurns.get(conversationId)
    if (entries) entries.add(turnId)
    else this.stoppedTurns.set(conversationId, new Set([turnId]))
  }

  private removeStoppedTurn(conversationId: string, turnId: string): void {
    const entries = this.stoppedTurns.get(conversationId)
    if (!entries) return
    entries.delete(turnId)
    if (entries.size === 0) this.stoppedTurns.delete(conversationId)
  }

  private pruneStoppedTurnsBefore(
    conversationId: string,
    turnId: string,
  ): void {
    const entries = this.stoppedTurns.get(conversationId)
    if (!entries || !entries.has(turnId)) return
    for (const id of entries) {
      if (id === turnId) break
      entries.delete(id)
    }
  }

  private update(patch: Partial<LocalAgentSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch }
    for (const listener of Array.from(this.listeners)) listener()
  }

  private removeQuestion(requestId: string): void {
    const questions = this.snapshot.questions.filter(
      (question) => question.requestId !== requestId,
    )
    if (questions.length !== this.snapshot.questions.length) {
      this.update({ questions })
    }
  }

  private handleMessage(msg: AgentOutboundMessage): void {
    if (this.disposed) return
    if ("seq" in msg && typeof msg.seq === "number") this.lastSeq = msg.seq
    switch (msg.type) {
      case "agent_status": {
        const previousState = this.snapshot.state
        if (
          (previousState === "ready" && msg.state !== "ready") ||
          (previousState !== "error" && msg.state === "error")
        ) {
          this.options.onSessionReset?.()
        }
        this.update({
          state: msg.state,
          error: msg.error && agentErrorForDisplay(this.info.label, msg.error),
          config: msg.config,
          conversationConfigs: msg.conversationConfigs,
          commands: msg.commands ?? [],
          acceptsImages: msg.acceptsImages === true,
          hasReported:
            msg.state === "ready" ||
            (msg.state === "error" && this.snapshot.hasReported === true),
        })
        return
      }
      case "agent_update": {
        const turn = this.turnOf(msg.conversationId, msg.turnId)
        if (this.stoppedTurns.get(msg.conversationId)?.has(msg.turnId)) {
          this.pruneStoppedTurnsBefore(msg.conversationId, msg.turnId)
        } else if (turn) {
          // The bridge runs a later turn only once any stopped turn has ended.
          this.stoppedTurns.delete(msg.conversationId)
        }
        if (msg.update.kind === "dispatched") turn?.accept()
        else turn?.onUpdate(msg.update)
        return
      }
      case "agent_turn_end": {
        this.removeStoppedTurn(msg.conversationId, msg.turnId)
        const current = this.turnOf(msg.conversationId, msg.turnId)
        if (
          current &&
          msg.result.outcome === "failed" &&
          msg.result.needsHistory
        ) {
          // A replacement session proves no older stopped turn can still be
          // running on the bridge.
          this.stoppedTurns.delete(msg.conversationId)
          this.received.delete(msg.conversationId)
          current.onSessionReplaced?.()
          this.options.onSessionReset?.(msg.conversationId)
        }
        if (msg.result.outcome === "failed") {
          this.settleTurn(msg.conversationId, msg.turnId, {
            ...msg.result,
            error: agentErrorForDisplay(this.info.label, msg.result.error),
          })
          return
        }
        this.settleTurn(
          msg.conversationId,
          msg.turnId,
          (msg.result.stopReason === "cancelled" && current?.revoked) ||
            msg.result,
        )
        return
      }
      case "agent_question": {
        // Questions have no wire turn ID. A stopped turn can no longer ask.
        const turn = this.liveTurnOf(msg.conversationId)
        if (!turn) return
        if (!turn.askedAt.has(msg.requestId))
          turn.askedAt.set(msg.requestId, Date.now())
        // A reissued request is still pending at the bridge. Retract the
        // attempted answer now, even if the user stops instead of retrying.
        const record = turn.sentAnswers.get(msg.requestId)
        if (record) {
          turn.sentAnswers.delete(msg.requestId)
          turn.onUpdate({ kind: "question_retracted", record })
        }
        // The drawer keys unsent drafts by the live object. An identical
        // reconnect replay must not replace it or reorder pending questions.
        if (this.snapshot.questions.some((question) => isEqual(question, msg)))
          return
        this.update({
          questions: [
            ...this.snapshot.questions.filter(
              (question) => question.requestId !== msg.requestId,
            ),
            msg,
          ],
        })
        return
      }
      case "agent_question_closed":
        this.removeQuestion(msg.requestId)
        return
    }
  }

  // The turn that owns the conversation's messages without a turn ID: its
  // running turn, unless the agent has not yet ended a turn the user stopped.
  private liveTurnOf(conversationId: string) {
    if (this.stoppedTurns.has(conversationId)) return undefined
    return this.turns.get(conversationId)
  }

  private turnOf(conversationId: string, turnId: string) {
    const turn = this.turns.get(conversationId)
    return turn?.turnId === turnId ? turn : undefined
  }

  private settleTurn(
    conversationId: string,
    turnId: string,
    result: LocalAgentTurnResult,
  ): void {
    const turn = this.turnOf(conversationId, turnId)
    if (!turn) return
    this.turns.delete(conversationId)
    turn.settle(result)
    this.clearQuestions(conversationId)
  }

  private clearQuestions(conversationId: string): void {
    const questions = this.snapshot.questions.filter(
      (question) => question.conversationId !== conversationId,
    )
    if (questions.length !== this.snapshot.questions.length) {
      this.update({ questions })
    }
  }
}

let activeChannel: LocalAgentChannel | null = null

export const registerLocalAgentChannel = (channel: LocalAgentChannel): void => {
  activeChannel = channel
}

export const unregisterLocalAgentChannel = (
  channel: LocalAgentChannel,
): void => {
  if (activeChannel === channel) activeChannel = null
}

export const getLocalAgentChannel = (): LocalAgentChannel | null =>
  activeChannel

export const isCurrentLocalAgentChannel = (
  channel: LocalAgentChannel | null | undefined,
): channel is LocalAgentChannel => channel != null && channel === activeChannel
