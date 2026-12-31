import { READ_DETAILS_WITHHELD } from "../tools/agentReadPolicy"
import { hasLiveAiRead } from "./settings"
import {
  canReplayMessage,
  leftOutNotice,
  projectApiHistory,
  type ChatCoverage,
  type HistoryAccess,
} from "./historyAccess"
import { normalizeQueryText } from "../../scenes/Editor/Monaco/utils"
import type { UserActionDigestCapture } from "../../providers/AIConversationProvider/userActionDigest"
import type { AgentConfig, AgentPromptImage } from "../localAgent/protocol"
import type { Client } from "../questdb/client"
import type { Table } from "../questdb/types"
import type {
  ConversationCompaction,
  ConversationId,
  ConversationMessage,
  UserMessageDisplayType,
  SchemaDisplayData,
  HealthIssueDisplayData,
  UserActionDigest,
} from "../../providers/AIConversationProvider/types"
import {
  formatNotebookContextPrefix,
  type NotebookContextSnapshot,
} from "./notebookSnapshot"
import type {
  OperationHistory,
  StatusEntry,
  StatusArgs,
  TranscriptBlock,
} from "../../providers/AIStatusProvider"
import {
  AIOperationStatus,
  STEERED_ABORT_REASON,
  dropTransientTail,
} from "../../providers/AIStatusProvider"
import { toolStatusOf } from "../tools/toolStatus"
import { extendContentSlices } from "./turnView"
import {
  createApiWriter,
  createNotebookFreshness,
  type NotebookFreshness,
} from "../notebooks/notebookFreshness"
import type { ToolCall } from "./index"
import {
  SCHEMA_ACCESS_OFF,
  continueConversation,
  createModelToolsClient,
  isAiAssistantError,
  generateChatTitle,
  type ActiveProviderSettings,
  type GeneratedSQL,
  type AiAssistantAPIError,
  type StreamingCallback,
} from "./aiAssistant"
import { getExplainSchemaPrompt, getHealthIssuePrompt } from "./index"
import { providerForModel, getUtilityModel, getAllModelOptions } from "./index"
import type { AiAssistantSettings } from "../../providers/LocalStorageProvider/types"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import {
  LOCAL_SCHEMA_ACCESS_CHANGED,
  getLocalAgentChannel,
  isCurrentLocalAgentChannel,
  type LocalAgentChannel,
  type LocalAgentSnapshot,
  type NotebookRead,
} from "../localAgent/localAgentChannel"
import {
  buildModelGroups,
  modelOptionLabel,
} from "../../scenes/Editor/AIChatWindow/ComposerControls/modelOptions"
import {
  agentConfigFor,
  effectiveAgentModel,
  isLocalAgentModel,
} from "../localAgent/localAgentModel"
import {
  runLocalAgentTurn,
  type LocalAgentTurnError,
} from "../localAgent/runLocalAgentTurn"
import { localAgentPreferencesOf } from "../localAgent/localAgentSettings"
import {
  canReplayCurrentSQL,
  MAX_PROMPT_IMAGES,
  priorConversationFor,
  hasSeenChat,
  titleFromMessage,
  type AgentReceipt,
  type CanonicalSQLAccess,
} from "../localAgent/priorConversation"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"

// Prepended onto every user turn. buffer_id is internal — the AI must never surface it to the user.
export type NotebookFlowContext = {
  snapshot: NotebookContextSnapshot | null
  digest?: UserActionDigest
  workspace?: WorkspaceInfo
  readSeq?: number
  // The notebook generation taken before readSeq and the snapshot: an agent
  // edit committed after it voids the snapshot as a read.
  generation?: number
}

// "Opus 5.5 · Claude Code", with the model named as in the picker, or just the
// agent name while the model is not known.
const localAgentDisplayName = (
  agent: LocalAgentSnapshot | null,
  preferredModel: string | null,
  config: AgentConfig | null,
): string => {
  if (!agent) return "Agent"
  const { label } = agent.info
  const model = effectiveAgentModel(agent, preferredModel, config)
  if (model === null) return label
  const [{ options }] = buildModelGroups({ providers: {} }, [], agent, config)
  const option = options.find(({ selection }) => selection.model === model)
  return option ? `${modelOptionLabel(option)} · ${label}` : label
}

const localAgentDisplayNameFor = (
  channel: LocalAgentChannel | null,
  settings: AiAssistantSettings | undefined,
  conversationId: string,
  messages: ConversationMessage[],
): string => {
  const agent = channel?.getSnapshot() ?? null
  const preferredModel =
    agent && settings
      ? localAgentPreferencesOf(settings, agent.info.id).model
      : null
  return localAgentDisplayName(
    agent,
    preferredModel,
    channel ? agentConfigFor(channel, conversationId, messages) : null,
  )
}

// Per-turn freshness tracker for the flow. Seeded with the bound notebook's
// action seq when the chat has an up-to-date snapshot that no other writer
// has edited since; otherwise empty. Always
// a real tracker (never undefined) so a flow with no notebook context — a
// Fix/Explain quick action, or a chat before any notebook is open — can still
// record a read (get_notebook_state) and then mutate a notebook. An undefined
// tracker would strand the gate at STATE_NOT_FETCHED forever: recordRead would
// have nowhere to write, so the prescribed recovery could never take effect.
export const buildNotebookFreshness = (
  read: NotebookRead | null,
): NotebookFreshness => {
  const freshness = createNotebookFreshness(undefined, createApiWriter())
  if (read) freshness.recordRead(read.bufferId, read.readSeq, read.generation)
  return freshness
}

import type { WorkspaceInfo } from "./workspaceInfo"

export type { WorkspaceInfo } from "./workspaceInfo"

type BaseFlowConfig = {
  conversationId: ConversationId
  settings: {
    model: string
    apiKey: string
  }
  aiAssistantSettings?: AiAssistantSettings
  localAgentChannel?: LocalAgentChannel | null
  // Quick actions can await the cached turn before taking the active transcript.
  canDispatch?: () => boolean
  questClient: Client
  tables?: Array<Table>
  hasSchemaAccess: boolean
  abortSignal?: AbortSignal
  useLastMessage?: boolean
  // The turns before this one. A quick action's prompt leaves them out; it
  // needs them only for an agent that lost its session.
  conversationHistory?: ConversationMessage[]
  // Set only when the conversation has a notebookBufferId; absent keeps non-notebook flows unchanged.
  notebookContext?: NotebookFlowContext
}

type ChatFlowConfig = BaseFlowConfig & {
  type: "chat"
  userMessage: string
  // Images the user attached, for an agent that reads them.
  images?: AgentPromptImage[]
  // One of the agent's commands, like /review: it goes to the agent as the
  // user wrote it, since an agent reads a command only at the start.
  agentCommand?: boolean
  currentSQL?: string
  currentSQLAccess?: CanonicalSQLAccess
  conversationHistory: ConversationMessage[]
  isFirstMessage: boolean
}

type ExplainFlowConfig = BaseFlowConfig & {
  type: "explain"
  queryText: string
}

type FixFlowConfig = BaseFlowConfig & {
  type: "fix"
  queryText: string
  errorMessage?: string
  errorWord?: string
}

type SchemaExplainFlowConfig = BaseFlowConfig & {
  type: "schema_explain"
  tableName: string
  schema: string
  kindLabel: string
  schemaDisplayData: SchemaDisplayData
}

type HealthIssueFlowConfig = BaseFlowConfig & {
  type: "health_issue"
  tableName: string
  issue: {
    id: string
    field: string
    message: string
    currentValue?: string
    severity: "critical" | "warning"
  }
  tableDetails: string
  diagnosticDetails?: {
    source: "materialized_views()" | "live_views()"
    data: string
  }
  issueGuidance?: string
  monitoringDocs: string
  trendSamples?: Array<{ value: bigint; timestamp: number }>
}

export type AIFlowConfig =
  | ChatFlowConfig
  | ExplainFlowConfig
  | FixFlowConfig
  | SchemaExplainFlowConfig
  | HealthIssueFlowConfig

type AIFlowUserMessage = {
  content: string
  displayType?: UserMessageDisplayType
  sql?: string
  displayUserMessage?: string
  displaySchemaData?: SchemaDisplayData
  displayHealthIssueData?: HealthIssueDisplayData
}

export type AIFlowCallbacks = {
  addMessage: (message: ConversationMessage) => void
  // Acknowledge the user turn only after any required save and transcript add.
  onUserMessageAccepted?: () => void
  removeMessages?: (messageIdsToRemove: string[]) => void
  updateMessage: (
    conversationId: string,
    messageId: string,
    updates: Partial<ConversationMessage>,
  ) => void
  // Marks what an agent session received, also in a chat the user has left
  // since.
  markReceived?: (conversationId: ConversationId, receipt: AgentReceipt) => void
  setStatus: (
    status: AIOperationStatus | null,
    args?: StatusArgs,
    onUpdate?: (history: OperationHistory) => void,
  ) => void
  setIsStreaming: (streaming: boolean) => void
  persistMessages: (conversationId: string) => Promise<void>
  // Nothing is added or sent when this returns false.
  saveBeforeSend?: (
    conversationId: ConversationId,
    message: ConversationMessage,
  ) => Promise<boolean>
  updateConversationName?: (
    conversationId: string,
    name: string,
    isGeneratedByAI?: boolean,
  ) => Promise<void>
  updateMessagesWithCompaction?: (compaction: ConversationCompaction) => void
  getLastRoundMessages?: (conversationId: ConversationId) => Promise<{
    lastUserMessage?: ConversationMessage
    lastAssistantMessage?: ConversationMessage
  }>
  bindConversationToNotebook?: (
    conversationId: ConversationId,
    bufferId: number,
  ) => Promise<void>
  captureUserActionDigest?: (
    conversationId: ConversationId,
  ) => UserActionDigestCapture | undefined
}

export type AIFlowResult = {
  success: boolean
  cached?: boolean
  cachedMessageId?: string
  error?: string
  sql?: string
  waitingForTransport?: boolean
  agentDisconnected?: boolean
  notebookDeleted?: boolean
}

// What a model reads for a tool call its answer made before the user
// stopped it: every call needs a result before the next message goes out.
export const INTERRUPTED_TOOL_RESULT =
  "The user stopped this answer before the tool returned."

function cleanupOrphanedToolCallsForTurn(params: {
  conversationId: ConversationId
  callbacks: Pick<AIFlowCallbacks, "updateMessage" | "removeMessages">
  emittedToolCallsByMessage: Map<string, Map<string, ToolCall>>
  resolvedToolCallIds: Set<string>
  toolResultMessages: Array<{ messageId: string; toolCallId: string }>
}) {
  const {
    conversationId,
    callbacks,
    emittedToolCallsByMessage,
    resolvedToolCallIds,
    toolResultMessages,
  } = params

  const emittedToolCallIds = new Set<string>()
  for (const [messageId, callsById] of emittedToolCallsByMessage.entries()) {
    const allCalls = [...callsById.values()]
    for (const call of allCalls) emittedToolCallIds.add(call.id)
    const resolvedCalls = allCalls.filter((call) =>
      resolvedToolCallIds.has(call.id),
    )

    if (resolvedCalls.length !== allCalls.length) {
      callbacks.updateMessage(conversationId, messageId, {
        tool_calls: resolvedCalls.length > 0 ? resolvedCalls : undefined,
      })
    }
  }

  if (!callbacks.removeMessages) return

  const orphanedToolResultMessageIds = toolResultMessages
    .filter((result) => !emittedToolCallIds.has(result.toolCallId))
    .map((result) => result.messageId)

  if (orphanedToolResultMessageIds.length > 0) {
    callbacks.removeMessages(orphanedToolResultMessageIds)
  }
}

// A message the user typed as one of the local agent's own commands.
const isAgentCommandFlow = (
  config: AIFlowConfig,
): config is ChatFlowConfig & { agentCommand: true } =>
  config.type === "chat" && config.agentCommand === true

// Whether a turn of this model may read query results. An agent has its own
// permission, the one the user sets where they connect it; an API model has
// its provider's.
export const hasLiveReadForModel = (
  settings: AiAssistantSettings | undefined,
  model: string | null,
): boolean =>
  model !== null && isLocalAgentModel(model)
    ? (getLocalAgentChannel()?.canRead ?? false)
    : hasLiveAiRead(settings, model)

export function buildUserMessage(
  config: AIFlowConfig,
  canRead = hasLiveReadForModel(
    config.aiAssistantSettings,
    config.settings.model,
  ),
  canAccessSchema = config.localAgentChannel?.canAccessSchema ??
    config.hasSchemaAccess,
): AIFlowUserMessage & { notebookRead: NotebookRead | null } {
  if (isAgentCommandFlow(config)) {
    return {
      content: config.userMessage,
      displayUserMessage: config.userMessage,
      notebookRead: null,
    }
  }
  // Read may have changed during preparation. Only the snapshot in this
  // prompt can vouch for an edit, even when the workspace or digest remains.
  const { snapshot, readSeq, generation, digest, workspace } =
    config.notebookContext ?? {}
  const included =
    snapshot?.status === "ok" && !canRead && !snapshot.read_withheld
      ? null
      : (snapshot ?? null)
  const prefix = formatNotebookContextPrefix(
    included,
    digest,
    workspace,
    canRead,
  )
  const msg = buildFlowSpecificUserMessage(config, canRead, canAccessSchema)
  return {
    ...msg,
    content: `${prefix}${msg.content}`,
    notebookRead:
      included?.status === "ok" && readSeq !== undefined
        ? {
            bufferId: included.buffer_id,
            readSeq,
            ...(generation !== undefined && { generation }),
          }
        : null,
  }
}

// Whether a message the API model reads back already has the query. Every
// prompt and note that quotes it does so in a fence; a suggestion the model
// made itself is in its tool call, formatted differently.
const modelHasQuery = (
  history: ConversationMessage[],
  access: HistoryAccess,
  sql: string,
): boolean => {
  const query = normalizeQueryText(sql)
  return projectApiHistory(history, access).messages.some(
    ({ content, isRejected, sql: ownSQL = "" }) =>
      (!isRejected && normalizeQueryText(ownSQL) === query) ||
      Array.from(
        content?.matchAll(/```sql\n([\s\S]*?)```/g) ?? [],
        ([, quoted]) => normalizeQueryText(quoted),
      ).includes(query),
  )
}

function buildFlowSpecificUserMessage(
  config: AIFlowConfig,
  canRead: boolean,
  canAccessSchema: boolean,
): AIFlowUserMessage {
  switch (config.type) {
    case "chat": {
      const {
        userMessage,
        conversationHistory,
        currentSQL,
        currentSQLAccess,
        isFirstMessage,
      } = config
      const access = { canRead, canAccessSchema }
      // On a chat's first turn (no assistant messages yet), unstamped
      // currentSQL is the user's own starting editor query; only withhold it
      // when provenance explicitly records granted access exceeding this turn's.
      const allowedCurrentSQL =
        !currentSQLAccess ||
        (isFirstMessage &&
          currentSQLAccess.readAccess !== "granted" &&
          currentSQLAccess.schemaAccess !== "granted") ||
        canReplayCurrentSQL(currentSQLAccess, access)
          ? currentSQL
          : undefined

      // A later prompt to an agent has the query in front of it
      // (priorConversationFor).
      if (
        allowedCurrentSQL?.trim() &&
        (isLocalAgentModel(config.settings.model)
          ? isFirstMessage
          : !modelHasQuery(conversationHistory, access, allowedCurrentSQL))
      ) {
        return {
          content: `Current SQL query:\n\`\`\`sql\n${allowedCurrentSQL}\n\`\`\`\n\nUser request: ${userMessage}`,
          // The chat shows the query with its first message only.
          ...(isFirstMessage && {
            displayType: "ask_request",
            sql: allowedCurrentSQL.trim(),
          }),
          displayUserMessage: userMessage,
        }
      }

      // displayUserMessage preserves the raw user input so prefix tags don't leak into chat bubbles.
      return { content: userMessage, displayUserMessage: userMessage }
    }

    case "explain":
      return {
        content: `Using your tools when necessary, explain this SQL query in detail.:\n\n\`\`\`sql\n${config.queryText}\n\`\`\``,
        displayType: "explain_request",
        sql: config.queryText,
      }

    case "fix": {
      const { queryText, errorMessage, errorWord } = config
      const hasErrorInfo = errorMessage || errorWord
      // An API model reads this in its system prompt; an agent does not get it.
      const suggestion = isLocalAgentModel(config.settings.model)
        ? "\n\nPropose the fixed query with the suggest_query tool, so that the user can accept or reject it."
        : ""
      if (canRead && hasErrorInfo) {
        return {
          displayType: "fix_request",
          sql: queryText,
          content: `Fix this SQL query that has an error:\n\n\`\`\`sql\n${queryText}\n\`\`\`\n\nError: ${errorMessage}${errorWord ? `\n\nError near: "${errorWord}"` : ""}${suggestion}`,
        }
      }
      return {
        displayType: "fix_request",
        sql: queryText,
        content: `Fix this SQL query:\n\n\`\`\`sql\n${queryText}\n\`\`\`\n\n${canRead ? "Use validate_query to inspect validation diagnostics." : `Use validate_query to check whether the revision is valid. ${READ_DETAILS_WITHHELD}`}${suggestion}`,
      }
    }

    case "schema_explain":
      return {
        content: getExplainSchemaPrompt(
          config.tableName,
          config.schema,
          config.kindLabel,
        ),
        displayType: "schema_explain_request",
        displaySchemaData: config.schemaDisplayData,
      }

    case "health_issue":
      return {
        content: canRead
          ? getHealthIssuePrompt({
              tableName: config.tableName,
              issue: config.issue,
              tableDetails: config.tableDetails,
              diagnosticDetails: config.diagnosticDetails,
              issueGuidance: config.issueGuidance,
              monitoringDocs: config.monitoringDocs,
              trendSamples: config.trendSamples,
            })
          : `Explain how to investigate table health for ${config.tableName}. ${READ_DETAILS_WITHHELD}`,
        displayType: "health_issue_request",
        displayHealthIssueData: {
          tableName: config.tableName,
          issueMessage: config.issue.message,
          severity: config.issue.severity,
        },
      }
  }
}

function formatErrorMessage(error: AiAssistantAPIError): string {
  if (error.message) return error.message
  return error.type === "aborted"
    ? AIOperationStatus.Aborted
    : "An unexpected error occurred"
}

type ProcessResultConfig = {
  type: AIFlowConfig["type"]
  response: GeneratedSQL | LocalAgentTurnError
  conversationId: string
  anchorMessageId: string
  streamingAssistantMessageId: string
  callbacks: AIFlowCallbacks
  // The user replaced this answer with a new message.
  steered?: boolean
  // The agent suggested a query, which finishTranscript adds to the answer.
  hasSuggestion: boolean
}

function processResult(config: ProcessResultConfig): AIFlowResult {
  const {
    type,
    response,
    conversationId,
    anchorMessageId,
    streamingAssistantMessageId,
    callbacks,
    steered,
    hasSuggestion,
  } = config

  if (isAiAssistantError(response) && response.type === "aborted" && steered) {
    callbacks.updateMessage(conversationId, anchorMessageId, {
      interrupted: "replaced",
      incomplete: true,
    })
    if (streamingAssistantMessageId !== anchorMessageId) {
      callbacks.updateMessage(conversationId, streamingAssistantMessageId, {
        incomplete: true,
      })
    }
    return { success: false, error: formatErrorMessage(response) }
  }
  if (isAiAssistantError(response)) {
    const errorMessage = formatErrorMessage(response)
    const errorCommand =
      "command" in response && typeof response.command === "string"
        ? response.command
        : undefined
    callbacks.updateMessage(conversationId, anchorMessageId, {
      error: errorMessage,
      ...(errorCommand && { errorCommand }),
      ...(response.type === "aborted" && { interrupted: "cancelled" }),
      incomplete: true,
    })
    if (streamingAssistantMessageId !== anchorMessageId) {
      callbacks.updateMessage(conversationId, streamingAssistantMessageId, {
        incomplete: true,
      })
    }
    return { success: false, error: errorMessage }
  }

  if (response.compaction) {
    callbacks.updateMessagesWithCompaction?.(response.compaction)
  }

  const hasSQLInResult = response.sql && response.sql.trim() !== ""

  if (streamingAssistantMessageId !== anchorMessageId) {
    // Multi-message turn (tool calls): anchor holds metadata, last assistant holds content
    callbacks.updateMessage(conversationId, anchorMessageId, {
      ...(hasSQLInResult && { sql: response.sql as string }),
      ...(response.incomplete && { incomplete: true }),
      tokenUsage: response.tokenUsage,
      ...(response.contextUsage && { contextUsage: response.contextUsage }),
    })
    if (response.explanation || response.incomplete) {
      callbacks.updateMessage(conversationId, streamingAssistantMessageId, {
        ...(response.explanation && { content: response.explanation }),
        ...(response.incomplete && { incomplete: true }),
      })
    }
  } else {
    // Single assistant message — anchor IS the current message
    callbacks.updateMessage(conversationId, anchorMessageId, {
      ...(response.explanation && { content: response.explanation }),
      ...(response.incomplete && { incomplete: true }),
      ...(hasSQLInResult && { sql: response.sql as string }),
      tokenUsage: response.tokenUsage,
      ...(response.contextUsage && { contextUsage: response.contextUsage }),
    })
  }

  if (
    type === "fix" &&
    !hasSQLInResult &&
    !hasSuggestion &&
    !response.explanation
  ) {
    callbacks.updateMessage(conversationId, anchorMessageId, {
      error: "No fixed query or explanation received from AI Assistant",
    })
    return {
      success: false,
      error: "No fixed query or explanation received",
    }
  }

  return {
    success: true,
    sql: hasSQLInResult ? response.sql! : undefined,
  }
}

async function generateChatTitleIfNeeded(
  config: AIFlowConfig,
  userMessageContent: string,
  callbacks: AIFlowCallbacks,
): Promise<void> {
  if (config.type === "schema_explain" || !callbacks.updateConversationName) {
    return
  }

  const provider = providerForModel(
    config.settings.model,
    config.aiAssistantSettings,
  )
  if (!provider) return

  const utilityModel = getUtilityModel(provider, config.aiAssistantSettings)
  if (!utilityModel) return

  try {
    const title = await generateChatTitle({
      firstUserMessage: userMessageContent,
      settings: {
        model: utilityModel,
        provider,
        apiKey: config.settings.apiKey,
        aiAssistantSettings: config.aiAssistantSettings,
      },
    })

    if (title) {
      await callbacks.updateConversationName(config.conversationId, title, true)
    }
  } catch (_error) {
    // Silently fail - title generation is not critical
  }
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

export const localAgentDispatchError = (
  model: string | null,
  channel: LocalAgentChannel | null,
): string | null => {
  if (model === null || !isLocalAgentModel(model)) return null
  if (!isCurrentLocalAgentChannel(channel)) {
    return "Your agent is no longer connected."
  }
  return channel.isTransportReady()
    ? null
    : `Waiting for ${channel.info.label}. Try again after it reconnects.`
}

export async function executeAIFlow(
  config: AIFlowConfig,
  callbacks: AIFlowCallbacks,
): Promise<AIFlowResult> {
  const {
    conversationId,
    settings,
    questClient,
    tables,
    hasSchemaAccess,
    abortSignal,
    useLastMessage,
  } = config

  const usesLocalAgent = isLocalAgentModel(settings.model)
  const localAgentChannel = usesLocalAgent
    ? (config.localAgentChannel ?? null)
    : null
  if (isAgentCommandFlow(config) && !usesLocalAgent) {
    return {
      success: false,
      error: "This command only works when your agent is selected.",
    }
  }
  const dispatchFailure = (): AIFlowResult | null => {
    if (abortSignal?.aborted || config.canDispatch?.() === false)
      return { success: false, error: "The request is no longer active." }
    const error = localAgentDispatchError(settings.model, localAgentChannel)
    if (!error) return null
    if (isCurrentLocalAgentChannel(localAgentChannel)) {
      return { success: false, error, waitingForTransport: true }
    }
    return { success: false, error, agentDisconnected: true }
  }
  const initialFailure = dispatchFailure()
  if (initialFailure) return initialFailure

  const canRead = hasLiveReadForModel(
    config.aiAssistantSettings,
    config.settings.model,
  )
  // Schema and health requests were prepared with schema access. Keep that
  // requirement even if the grant was revoked during the asynchronous fetch.
  const requiresSchema =
    config.type === "schema_explain" || config.type === "health_issue"
  if (requiresSchema && !hasSchemaAccess)
    return { success: false, error: "Enable schema access before retrying." }
  const canAccessSchema =
    requiresSchema || (localAgentChannel?.canAccessSchema ?? hasSchemaAccess)
  const access = { canRead, canAccessSchema }
  // Revocation limits new prompts and calls, but cannot erase agent memory.
  const historyAccess = {
    readAccess:
      canRead || localAgentChannel?.hasHistory(conversationId, "readAccess")
        ? "granted"
        : "restricted",
    schemaAccess:
      canAccessSchema ||
      localAgentChannel?.hasHistory(conversationId, "schemaAccess")
        ? "granted"
        : "restricted",
  } as const

  const isAgentCommand = isAgentCommandFlow(config)
  const captureDigest = () =>
    isAgentCommand
      ? undefined
      : callbacks.captureUserActionDigest?.(conversationId)
  const buildUserMessageWith = (digest: UserActionDigestCapture | undefined) =>
    buildUserMessage(
      digest
        ? {
            ...config,
            notebookContext: {
              snapshot: null,
              ...config.notebookContext,
              digest: digest.digest,
            },
          }
        : config,
      canRead,
      canAccessSchema,
    )

  if (useLastMessage && callbacks.getLastRoundMessages) {
    const { lastUserMessage, lastAssistantMessage } =
      await callbacks.getLastRoundMessages(conversationId)

    const preparedFailure = dispatchFailure()
    if (preparedFailure) return preparedFailure

    // Showing an answer again sends nothing. The agent session that gave it
    // has read it; any other model must be allowed to.
    const maySeeLastRound =
      (localAgentChannel !== null &&
        lastAssistantMessage?.addressedToLocalAgentSessionId ===
          localAgentChannel.sessionId) ||
      [lastUserMessage, lastAssistantMessage].every(
        (message) =>
          message && canReplayMessage(message, localAgentChannel ?? access),
      )
    const question = buildUserMessageWith(undefined)
    const warning = question.displayHealthIssueData?.issueMessage
    // The saved question can start with the user's actions before it. They
    // are not part of what it asks. Without Read, its text does not name the
    // warning it is about.
    if (
      maySeeLastRound &&
      typeof lastUserMessage?.content === "string" &&
      lastUserMessage.content.endsWith(question.content) &&
      (lastUserMessage.displayHealthIssueData?.issueMessage ?? warning) ===
        warning &&
      lastAssistantMessage &&
      !lastAssistantMessage.error &&
      !lastAssistantMessage.interrupted &&
      !lastAssistantMessage.incomplete
    ) {
      return {
        success: true,
        cached: true,
        cachedMessageId: lastUserMessage.id,
      }
    }
  }

  let capturedDigest = captureDigest()
  let userMsg = buildUserMessageWith(capturedDigest)
  const localAgentSessionId = localAgentChannel?.sessionId
  // Which session the turn is meant for, not that it arrived: only acceptance
  // (onPromptAccepted) shows that.
  const addressedTo = (): Partial<ConversationMessage> =>
    localAgentSessionId === undefined
      ? {}
      : { addressedToLocalAgentSessionId: localAgentSessionId, receivedBy: [] }
  const message: ConversationMessage = {
    id: crypto.randomUUID(),
    role: "user",
    ...historyAccess,
    content: userMsg.content,
    timestamp: Date.now(),
    ...addressedTo(),
    ...(config.type === "chat" &&
      config.images?.length && { images: config.images }),
    ...(isAgentCommand && { agentCommand: true }),
    ...(userMsg.displayType && { displayType: userMsg.displayType }),
    ...(userMsg.sql && { sql: userMsg.sql }),
    ...(userMsg.displayUserMessage !== undefined && {
      displayUserMessage: userMsg.displayUserMessage,
    }),
    ...(userMsg.displaySchemaData && {
      displaySchemaData: userMsg.displaySchemaData,
    }),
    ...(userMsg.displayHealthIssueData && {
      displayHealthIssueData: userMsg.displayHealthIssueData,
    }),
  }
  if (
    callbacks.saveBeforeSend &&
    !(await callbacks.saveBeforeSend(conversationId, message))
  ) {
    capturedDigest?.finish(false)
    return dispatchFailure() ?? { success: false }
  }
  // Each provider has its own operation signal; another drawer's activity
  // must not cancel this turn or keep this drawer locked.
  const ownsLiveFlow = () => !abortSignal?.aborted
  callbacks.addMessage(message)
  callbacks.onUserMessageAccepted?.()

  // Create turn anchor — first assistant message of this turn
  const anchorMessageId = crypto.randomUUID()
  const modelLabel = usesLocalAgent
    ? localAgentDisplayNameFor(
        localAgentChannel,
        config.aiAssistantSettings,
        conversationId,
        config.conversationHistory ?? [],
      )
    : (getAllModelOptions(config.aiAssistantSettings).find(
        (m) => m.value === settings.model,
      )?.label ?? settings.model)
  const turnStartedAt = performance.now()
  callbacks.addMessage({
    id: anchorMessageId,
    role: "assistant",
    ...historyAccess,
    content: null,
    timestamp: Date.now(),
    model: modelLabel,
    ...addressedTo(),
  })

  const provider = usesLocalAgent
    ? null
    : providerForModel(settings.model, config.aiAssistantSettings)
  if (!usesLocalAgent && !provider) {
    capturedDigest?.finish(false)
    callbacks.updateMessage(conversationId, anchorMessageId, {
      error: `No provider found for model: ${settings.model}`,
    })
    return {
      success: false,
      error: `No provider found for model: ${settings.model}`,
    }
  }
  const providerSettings: ActiveProviderSettings | null = provider
    ? {
        model: settings.model,
        provider,
        apiKey: settings.apiKey,
        aiAssistantSettings: config.aiAssistantSettings,
      }
    : null

  // Threads conversationId + bind callback so an AI-initiated notebook auto-binds an unbound chat.
  // abortSignal lets a pending registration wait reject the moment the user presses Abort.
  const modelToolsClient = createModelToolsClient(
    questClient,
    hasSchemaAccess ? tables : undefined,
    {
      conversationId,
      bindNotebook: callbacks.bindConversationToNotebook,
      abortSignal,
    },
  )

  let latestOperationHistory: OperationHistory = []
  let stepsBeforeFirstAttempt: number | null = null

  // Records and notices decorate this turn's saved timeline, not the shared status or
  // the reply Markdown. If the same step keeps streaming, render its full
  // Markdown before the notice instead of splitting an open fence.
  const transcriptBlocks: Array<{
    after: number
    entry: OperationHistory[number]
  }> = []
  const cloneStatusEntry = (entry: StatusEntry): StatusEntry => ({
    ...entry,
    ...(entry.contentSlices && {
      contentSlices: entry.contentSlices.map((slice) => ({ ...slice })),
    }),
  })
  const publishHistory = () => {
    const history = latestOperationHistory.map(cloneStatusEntry)
    for (let i = transcriptBlocks.length - 1; i >= 0; i--) {
      const { after, entry } = transcriptBlocks[i]
      history.splice(after, 0, cloneStatusEntry(entry))
    }
    callbacks.updateMessage(conversationId, anchorMessageId, {
      operationHistory: history,
    })
  }
  const handleStatusUpdate = (history: OperationHistory) => {
    latestOperationHistory = history
    publishHistory()
  }

  // The status belongs to the running answer. A stopped flow may still wind
  // down after the next one started; it must not touch that one's status.
  const setStatusWithHistory = (
    nextStatus: AIOperationStatus | null,
    args?: StatusArgs,
  ) => {
    // A provider can clear its own status before the turn is finished. Keep
    // ownership until this flow settles; only the latest flow can release it.
    if (nextStatus === null || !ownsLiveFlow()) return
    callbacks.setStatus(nextStatus, args, handleStatusUpdate)
  }

  // Streaming state — mutable accumulators, flushed to React state via RAF
  let streamingAssistantMessageId = anchorMessageId
  let accumulatedReasoning = ""
  let reasoningTimestamp = 0
  let lastThoughtAt = 0
  let accumulatedToolCalls: ToolCall[] = []
  let accumulatedText = ""
  // Where the streamed text ends in the message's content, which also holds
  // the agent's answered questions.
  let streamedTextEnd = 0
  let contentTimestamp = 0
  let getQuestionTranscript: (() => string) | undefined
  let suggestedSQL: string | undefined

  let rafId = 0
  let hasPendingStreamingUpdate = false
  let hasPendingOperationHistoryUpdate = false
  const emittedToolCallsByMessage = new Map<string, Map<string, ToolCall>>()
  const resolvedToolCallIds = new Set<string>()
  const toolResultMessages: Array<{ messageId: string; toolCallId: string }> =
    []
  const streamingMessageIds: string[] = []

  const flushStreamingUpdate = () => {
    rafId = 0
    if (hasPendingStreamingUpdate) {
      hasPendingStreamingUpdate = false
      const updates: Partial<ConversationMessage> = {}
      if (accumulatedReasoning)
        updates.reasoning = {
          timestamp: reasoningTimestamp,
          content: accumulatedReasoning,
        }
      if (accumulatedToolCalls.length > 0)
        updates.tool_calls = [...accumulatedToolCalls]
      const content = getQuestionTranscript?.() ?? accumulatedText
      // A retracted answer may have been the entire reply.
      if (content || getQuestionTranscript) {
        updates.content = content || null
        if (contentTimestamp) updates.contentTimestamp = contentTimestamp
      }
      callbacks.updateMessage(
        conversationId,
        streamingAssistantMessageId,
        updates,
      )
    }
    if (hasPendingOperationHistoryUpdate) {
      hasPendingOperationHistoryUpdate = false
      publishHistory()
    }
  }

  const scheduleUpdate = () => {
    if (!rafId) {
      rafId = requestAnimationFrame(flushStreamingUpdate)
    }
  }

  // The step that text or a thought streams into: the turn's last step, if it
  // is of that type, or a new one. A transient step after it does not count.
  const streamingStep = (
    type: AIOperationStatus.GeneratingResponse | AIOperationStatus.Thinking,
    startNew: boolean,
  ): StatusEntry | undefined => {
    const steps = dropTransientTail(latestOperationHistory)
    const last = steps.at(-1)
    const goesOn = last?.type === type && !startNew
    if (!goesOn || steps !== latestOperationHistory)
      setStatusWithHistory(
        type,
        goesOn ? last.args : { stepIndex: steps.length },
      )
    return latestOperationHistory.at(-1)
  }

  const shouldGenerateTitle =
    (config.type === "chat" && config.isFirstMessage) ||
    config.type === "explain" ||
    config.type === "fix"

  if (shouldGenerateTitle && usesLocalAgent) {
    const title = titleFromMessage(
      userMsg.displayUserMessage ?? userMsg.sql ?? "",
    )
    if (title) {
      void callbacks.updateConversationName?.(conversationId, title, true)
    }
  } else if (shouldGenerateTitle) {
    const titleInput =
      config.type === "chat"
        ? config.userMessage
        : config.type === "fix" || config.type === "explain"
          ? config.queryText
          : undefined
    if (titleInput)
      void generateChatTitleIfNeeded(config, titleInput, callbacks)
  }

  const transcriptEntry = (transcriptBlock: TranscriptBlock) => ({
    type: AIOperationStatus.GeneratingResponse,
    transcriptBlock,
    timestamp: Date.now(),
  })

  const appendTranscriptBlock = (block: TranscriptBlock) => {
    if (!ownsLiveFlow()) return
    transcriptBlocks.push({
      after: dropTransientTail(latestOperationHistory).length,
      entry: transcriptEntry(block),
    })
    publishHistory()
  }

  const streamingCallback: StreamingCallback = {
    // The agent's context fills as it works; the composer shows it live.
    onContextUsage: (contextUsage) => {
      if (!ownsLiveFlow()) return
      callbacks.updateMessage(conversationId, anchorMessageId, { contextUsage })
    },
    onSuggestedQuery: (sql) => {
      if (ownsLiveFlow()) suggestedSQL = sql
    },
    onBeforeStream: () => {
      if (!ownsLiveFlow()) return
      // A retry starts over from the steps shown before the first attempt, so
      // the failed attempt's steps and text are not shown twice.
      if (stepsBeforeFirstAttempt === null) {
        stepsBeforeFirstAttempt = latestOperationHistory.length
      } else {
        setStatusWithHistory(AIOperationStatus.Processing, {
          truncateTo: stepsBeforeFirstAttempt,
        })
      }
      // Cancel any pending RAF from a previous failed attempt
      if (rafId) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
      hasPendingStreamingUpdate = false
      hasPendingOperationHistoryUpdate = false

      // Remove messages created during a previous failed streaming attempt
      if (streamingMessageIds.length > 0) {
        callbacks.removeMessages?.(streamingMessageIds)
        streamingMessageIds.length = 0
      }

      // Reset tracking state
      emittedToolCallsByMessage.clear()
      resolvedToolCallIds.clear()
      toolResultMessages.length = 0

      // Reset accumulators to initial state
      streamingAssistantMessageId = anchorMessageId
      accumulatedReasoning = ""
      reasoningTimestamp = 0
      accumulatedToolCalls = []
      accumulatedText = ""
      streamedTextEnd = 0
      contentTimestamp = 0
      suggestedSQL = undefined

      // Clear any partial content flushed to the anchor during the failed attempt
      callbacks.updateMessage(conversationId, anchorMessageId, {
        content: null,
        reasoning: undefined,
        tool_calls: undefined,
      })
    },
    onNotice: (notice) => appendTranscriptBlock({ kind: "notice", notice }),
    onQuestionRecord: (record, getTranscript) => {
      if (!ownsLiveFlow()) return
      getQuestionTranscript = getTranscript
      // Thinking ends when the agent asks, not when the user answers, unless
      // the agent thought on meanwhile.
      const step = dropTransientTail(latestOperationHistory).at(-1)
      if (step?.type === AIOperationStatus.Thinking && record.askedAt)
        step.endedAt ??= Math.max(record.askedAt, lastThoughtAt)
      appendTranscriptBlock({ kind: "question", record })
      hasPendingStreamingUpdate = true
      scheduleUpdate()
    },
    onQuestionRetracted: (record, removed) => {
      if (!ownsLiveFlow()) return
      const index = transcriptBlocks.findIndex(
        ({ entry }) =>
          entry.transcriptBlock?.kind === "question" &&
          entry.transcriptBlock.record === record,
      )
      if (index < 0) return
      transcriptBlocks.splice(index, 1)
      if (removed) {
        streamedTextEnd -= removed.length
        for (const entry of latestOperationHistory) {
          if (!entry.contentSlices) continue
          entry.contentSlices = entry.contentSlices.map((slice) =>
            slice.messageId === streamingAssistantMessageId &&
            slice.start >= removed.start + removed.length
              ? {
                  ...slice,
                  start: slice.start - removed.length,
                  end: slice.end - removed.length,
                }
              : slice,
          )
        }
      }
      hasPendingStreamingUpdate = true
      hasPendingOperationHistoryUpdate = true
      scheduleUpdate()
    },
    onTextChunk: (chunk, { startSection = false, interrupted, at } = {}) => {
      if (!ownsLiveFlow()) return
      if (interrupted !== undefined) {
        // Local replies use one message. Keep the old attempt in its timeline
        // steps before reusing that message for Copy and future prompts.
        for (const step of latestOperationHistory) {
          if (!step.contentSlices) continue
          step.content = step.contentSlices
            .map(({ start, end }) => interrupted.slice(start, end))
            .join("")
          delete step.contentSlices
        }
        accumulatedText = ""
        streamedTextEnd = 0
      }
      if (contentTimestamp === 0) contentTimestamp = Date.now()
      const step = streamingStep(
        AIOperationStatus.GeneratingResponse,
        startSection,
      )
      accumulatedText += chunk
      const start = at ?? streamedTextEnd
      streamedTextEnd = start + chunk.length
      callbacks.setIsStreaming(true)
      hasPendingStreamingUpdate = true
      scheduleUpdate()
      if (step) {
        // The step shows its part of the message's content, not a copy.
        step.contentSlices = extendContentSlices(step.contentSlices, {
          messageId: streamingAssistantMessageId,
          start,
          end: streamedTextEnd,
        })
        hasPendingOperationHistoryUpdate = true
      }
    },
    onThinkingChunk: (chunk: string) => {
      if (!ownsLiveFlow()) return
      lastThoughtAt = Date.now()
      if (reasoningTimestamp === 0) reasoningTimestamp = lastThoughtAt
      // Unlike text, a thought does not go on before a question or notice.
      const step = streamingStep(
        AIOperationStatus.Thinking,
        transcriptBlocks.at(-1)?.after ===
          dropTransientTail(latestOperationHistory).length,
      )
      if (step) {
        // A new response's first thought can go on in the last one's step.
        const wasEmpty = !step.content
        const isNewThought = step.content && !accumulatedReasoning
        step.content = step.content
          ? `${step.content}${isNewThought ? "\n\n" : ""}${chunk}`
          : chunk.trimStart()
        if (wasEmpty) publishHistory()
        else hasPendingOperationHistoryUpdate = true
      }
      accumulatedReasoning += chunk
      callbacks.setIsStreaming(true)
      hasPendingStreamingUpdate = true
      scheduleUpdate()
    },
    onToolCallStart: (name) => {
      if (!ownsLiveFlow()) return
      const status = toolStatusOf(name)
      // Replaced by the tool's own status once it runs.
      if (status) setStatusWithHistory(status, { transient: true })
    },
    onToolCall: (call) => {
      if (!ownsLiveFlow()) return
      const toolCall: ToolCall = {
        id: call.id,
        name: call.name,
        arguments: call.arguments,
        timestamp: Date.now(),
      }
      accumulatedToolCalls.push(toolCall)
      let callsForMessage = emittedToolCallsByMessage.get(
        streamingAssistantMessageId,
      )
      if (!callsForMessage) {
        callsForMessage = new Map<string, ToolCall>()
        emittedToolCallsByMessage.set(
          streamingAssistantMessageId,
          callsForMessage,
        )
      }
      callsForMessage.set(toolCall.id, toolCall)
      hasPendingStreamingUpdate = true
      scheduleUpdate()
    },
    onToolResult: (result) => {
      if (!ownsLiveFlow()) return
      resolvedToolCallIds.add(result.tool_call_id)
      const toolResultMessageId = crypto.randomUUID()
      toolResultMessages.push({
        messageId: toolResultMessageId,
        toolCallId: result.tool_call_id,
      })
      streamingMessageIds.push(toolResultMessageId)
      // Flush any pending updates for current assistant message before adding tool message
      if (hasPendingStreamingUpdate) {
        if (rafId) {
          cancelAnimationFrame(rafId)
          rafId = 0
        }
        flushStreamingUpdate()
      }
      callbacks.addMessage({
        id: toolResultMessageId,
        role: "tool",
        ...historyAccess,
        tool_call_id: result.tool_call_id,
        name: result.name,
        content: result.content,
        timestamp: Date.now(),
        hideFromUI: true,
      })
      // The tool is done; until the model's next step, "Working" shows.
      setStatusWithHistory(AIOperationStatus.GeneratingResponse, {
        transient: true,
      })
    },
    onResponseStart: () => {
      if (!ownsLiveFlow()) return
      // Flush pending updates for current assistant before creating new one
      if (hasPendingStreamingUpdate) {
        if (rafId) {
          cancelAnimationFrame(rafId)
          rafId = 0
        }
        flushStreamingUpdate()
      }
      // Create new assistant message for the follow-up response
      const newId = crypto.randomUUID()
      callbacks.addMessage({
        id: newId,
        role: "assistant",
        ...historyAccess,
        content: null,
        timestamp: Date.now(),
      })
      streamingMessageIds.push(newId)
      // Reset accumulators
      streamingAssistantMessageId = newId
      accumulatedReasoning = ""
      reasoningTimestamp = 0
      accumulatedToolCalls = []
      accumulatedText = ""
      streamedTextEnd = 0
      contentTimestamp = 0
    },
  }

  // The agent reports the chat's session once it is open and set up, before it
  // runs the message. That names the answer however it ends: the name it was
  // sent with is a guess, and a report after the agent exits has no session.
  const stopNaming = localAgentChannel?.subscribe(() => {
    const agent = localAgentChannel.getSnapshot()
    const own = agent.conversationConfigs?.[conversationId]
    if (own)
      callbacks.updateMessage(conversationId, anchorMessageId, {
        model: localAgentDisplayName(agent, null, own),
      })
  })

  const finishTranscript = () => {
    stopNaming?.()
    if (rafId) {
      cancelAnimationFrame(rafId)
      rafId = 0
    }
    const settledHistory = dropTransientTail(latestOperationHistory)
    if (settledHistory !== latestOperationHistory) {
      latestOperationHistory = settledHistory
      hasPendingOperationHistoryUpdate = true
    }
    flushStreamingUpdate()
    cleanupOrphanedToolCallsForTurn({
      conversationId,
      callbacks,
      emittedToolCallsByMessage,
      resolvedToolCallIds,
      toolResultMessages,
    })
    // Every ending comes here. Not earlier: until then the user can still
    // decide on an earlier suggestion, which changes what this one compares to.
    callbacks.updateMessage(conversationId, anchorMessageId, {
      ...(suggestedSQL !== undefined && { sql: suggestedSQL }),
      turnDurationMs: Math.round(performance.now() - turnStartedAt),
    })
    // Stop can replace the operation signal while the final save is pending.
    // Release streaming while this flow still owns it, not after the await.
    callbacks.setIsStreaming(false)
    return callbacks.persistMessages(conversationId)
  }

  // A model reads its own earlier tool calls, so a call left without a
  // result would make the provider reject the next message. A local agent
  // keeps its own history and ends the stopped turn itself.
  const closeOpenToolCalls = () => {
    if (usesLocalAgent) return
    for (const calls of emittedToolCallsByMessage.values()) {
      for (const call of calls.values()) {
        if (resolvedToolCallIds.has(call.id)) continue
        resolvedToolCallIds.add(call.id)
        const messageId = crypto.randomUUID()
        toolResultMessages.push({ messageId, toolCallId: call.id })
        callbacks.addMessage({
          id: messageId,
          role: "tool",
          ...historyAccess,
          tool_call_id: call.id,
          name: call.name,
          content: INTERRUPTED_TOOL_RESULT,
          timestamp: Date.now(),
          hideFromUI: true,
        })
      }
    }
  }

  let stoppedTranscript: Promise<void> | undefined
  let cancellationResult: AIFlowResult | undefined
  // Stop settles and saves the transcript at once, while this chat still owns
  // it: the next message can go out, or another chat open, while the stopped
  // provider call or bridge turn still winds down. Whatever that call still
  // reports is dropped (see ownsLiveFlow above).
  const stopTranscript = () => {
    // The agent may have received a stopped prompt: its digest stays open until
    // the bridge says so (onPromptAccepted) or the turn settles (finally below).
    if (!usesLocalAgent) capturedDigest?.finish(false)
    cancellationResult = processResult({
      type: config.type,
      response: { type: "aborted", message: "" },
      conversationId,
      anchorMessageId,
      streamingAssistantMessageId,
      callbacks,
      steered: abortSignal?.reason === STEERED_ABORT_REASON,
      hasSuggestion: suggestedSQL !== undefined,
    })
    closeOpenToolCalls()
    stoppedTranscript = finishTranscript()
  }

  // The answer starts with what its model lacks of the chat. The prompt that
  // restores a lost session takes along other messages than the one before it.
  const tellLeftOut = (coverage: ChatCoverage, currentSQLOmitted = false) => {
    const first = transcriptBlocks[0]?.entry.transcriptBlock
    const isTold = first?.kind === "notice" && first.notice.leftOut
    if (isTold) transcriptBlocks.shift()
    const name = localAgentChannel?.info.label ?? modelLabel
    const baseNotice = leftOutNotice(
      config.conversationHistory ?? [],
      coverage,
      access,
      {
        name,
        agentSessionId: localAgentSessionId,
      },
    )
    const notice = baseNotice
      ? currentSQLOmitted && !baseNotice.description?.includes("too long")
        ? {
            ...baseNotice,
            description: [
              baseNotice.description,
              "The current editor query was also omitted because this prompt is too long.",
            ]
              .filter(Boolean)
              .join(" "),
          }
        : baseNotice
      : currentSQLOmitted
        ? {
            severity: "info" as const,
            title: `${name} can't see your current SQL query`,
            description:
              "This prompt is too long to include the current editor query. Repeat what matters in a shorter message.",
            leftOut: [],
          }
        : null
    if (notice) {
      transcriptBlocks.unshift({
        after: 0,
        entry: transcriptEntry({ kind: "notice", notice }),
      })
    }
    if (isTold || notice) publishHistory()
  }

  if (config.type === "chat" && !usesLocalAgent) {
    const { messages } = projectApiHistory(config.conversationHistory, access)
    tellLeftOut(new Map(messages.map(({ id }) => [id, "whole"])))
  }
  setStatusWithHistory(AIOperationStatus.Processing)

  // Until the turn succeeds: a throw leaves it failed too.
  let ending: StatusArgs | undefined = { failed: "The request failed." }
  try {
    if (abortSignal?.aborted) stopTranscript()
    else abortSignal?.addEventListener("abort", stopTranscript, { once: true })
    // A provider call the user stopped before it started sends nothing.
    if (!usesLocalAgent && !abortSignal?.aborted) capturedDigest?.finish(true)
    // The hand-over below depends on whether the agent received a turn that
    // is still stopping.
    const stoppedTurn = localAgentChannel?.stoppedTurnSettled(
      conversationId,
      abortSignal,
    )
    if (stoppedTurn) await stoppedTurn
    // An earlier prompt the user stopped may still tell the agent these
    // actions. The channel sends this prompt only once the stopped turn
    // settles, so this prompt tells what is left then: none of it if the
    // agent ran the stopped prompt, all of it if it did not.
    const earlierDigest = capturedDigest?.earlierFinished
    if (usesLocalAgent && earlierDigest && !abortSignal?.aborted) {
      await raceWithAbort(earlierDigest, abortSignal)
      if (!abortSignal?.aborted) {
        capturedDigest?.finish(false)
        capturedDigest = captureDigest()
        const content = userMsg.content
        userMsg = buildUserMessageWith(capturedDigest)
        if (userMsg.content !== content) {
          callbacks.updateMessage(conversationId, message.id, {
            content: userMsg.content,
          })
        }
      }
    }
    const conversationHistory =
      config.type === "chat" ? config.conversationHistory : []

    const earlierTurns = config.conversationHistory ?? []
    const recorded = localAgentChannel?.receivedMessages(conversationId)
    const chat = config.type === "chat" ? config : undefined
    const images = chat?.images ?? []
    let carried: Pick<AgentReceipt, "messageIds" | "partialIds"> = {
      messageIds: [],
    }
    let replacesLostSession = false
    // Only a regular chat turn carries the earlier transcript, except in the
    // first prompt of a session that replaces a lost one.
    const agentPrompt = (restoreSession = false) => {
      replacesLostSession = restoreSession
      if (
        localAgentSessionId === undefined ||
        !(restoreSession || (chat && !isAgentCommand))
      )
        return { userMessage: userMsg.content, images }
      const currentSQL =
        chat && !chat.isFirstMessage && chat.currentSQL !== undefined
          ? chat.currentSQLAccess
            ? { sql: chat.currentSQL, ...chat.currentSQLAccess }
            : chat.currentSQL
          : undefined
      // An agent reports whether it reads images only once it is ready.
      const agent = localAgentChannel?.getSnapshot()
      const prior = priorConversationFor(
        earlierTurns,
        localAgentSessionId,
        access,
        currentSQL,
        restoreSession,
        {
          recorded,
          promptChars: userMsg.content.length,
          maxImages:
            agent?.state !== "ready" || agent.acceptsImages
              ? MAX_PROMPT_IMAGES - images.length
              : 0,
          currentPrompt: {
            content: userMsg.content,
            displayUserMessage: userMsg.displayUserMessage,
            displayType: userMsg.displayType,
            sql: userMsg.sql,
            images,
            agentCommand: isAgentCommand,
          },
        },
      )
      carried = prior
      tellLeftOut(prior.coverage, prior.currentSQLOmitted)
      return {
        userMessage: prior.text
          ? `${prior.text}\n\n${userMsg.content}`
          : userMsg.content,
        images: [...prior.images, ...images],
      }
    }
    const recordReceipt = (receipt: AgentReceipt) => {
      localAgentChannel?.recordReceived(conversationId, receipt)
      callbacks.markReceived?.(conversationId, receipt)
    }
    const continuesSession = hasSeenChat(
      earlierTurns,
      localAgentSessionId ?? "",
      recorded,
    )
    const result: GeneratedSQL | LocalAgentTurnError = abortSignal?.aborted
      ? { type: "aborted", message: "" }
      : providerSettings
        ? await continueConversation({
            userMessage: userMsg.content,
            conversationHistory,
            ...access,
            settings: providerSettings,
            modelToolsClient,
            setStatus: setStatusWithHistory,
            abortSignal,
            streaming: streamingCallback,
            notebookFreshness: buildNotebookFreshness(userMsg.notebookRead),
          })
        : await runLocalAgentTurn({
            channel: localAgentChannel,
            ...access,
            conversationId,
            ...agentPrompt(),
            continuesSession,
            // The bridge takes a command also in a new session, and asks for
            // the history with the next message.
            restorePrompt:
              continuesSession && !isAgentCommand
                ? () => agentPrompt(true)
                : undefined,
            onModelConfirmed: (model) =>
              callbacks.updateMessage(conversationId, anchorMessageId, {
                model,
              }),
            notebookRead: userMsg.notebookRead,
            setStatus: setStatusWithHistory,
            streaming: streamingCallback,
            onPromptAccepted: () => {
              capturedDigest?.finish(true)
              if (localAgentSessionId === undefined) return
              // The agent has the prompt once the bridge runs it, even if the
              // turn is then stopped or fails. The bridge holds a prompt while
              // a stopped turn still runs, and the user can leave the chat
              // meanwhile. A reload can come before this turn is saved, so what
              // arrived is marked at once.
              recordReceipt({
                sessionId: localAgentSessionId,
                messageIds: [
                  ...carried.messageIds,
                  message.id,
                  anchorMessageId,
                ],
                partialIds: carried.partialIds,
                replacesLostSession,
              })
            },
            onSessionReplaced: () => {
              if (localAgentSessionId === undefined) return
              recordReceipt({
                sessionId: localAgentSessionId,
                messageIds: [],
                replacesLostSession: true,
              })
            },
            abortSignal,
          })

    const isSchemaRequiredRequest =
      userMsg.displayType === "schema_explain_request" ||
      userMsg.displayType === "health_issue_request"
    const normalizedResult =
      isSchemaRequiredRequest && isAiAssistantError(result)
        ? result.message === SCHEMA_ACCESS_OFF
          ? {
              ...result,
              message:
                "Schema access was turned off. Enable schema access to retry.",
            }
          : result.message === LOCAL_SCHEMA_ACCESS_CHANGED
            ? {
                ...result,
                message:
                  "Schema access changed. Enable schema access to retry.",
              }
            : result
        : result

    const flowResult =
      cancellationResult ??
      processResult({
        type: config.type,
        response: normalizedResult,
        conversationId,
        anchorMessageId,
        streamingAssistantMessageId,
        callbacks,
        steered: abortSignal?.reason === STEERED_ABORT_REASON,
        hasSuggestion: suggestedSQL !== undefined,
      })

    if (!flowResult.success) {
      if (flowResult.error) ending = { failed: flowResult.error }
    } else if ("incomplete" in result && result.incomplete) {
      ending = { cancelled: "The reply stopped early." }
    } else ending = undefined

    void trackEvent(ConsoleEvent.AI_FLOW_COMPLETE, {
      type: config.type,
      success: flowResult.success,
      hasSchemaAccess,
    })

    return flowResult
  } finally {
    abortSignal?.removeEventListener("abort", stopTranscript)
    capturedDigest?.finish(false)
    try {
      if (stoppedTranscript !== undefined) await stoppedTranscript
      else await finishTranscript()
    } finally {
      // A stopped flow leaves status and cancellation ownership to Stop.
      if (stoppedTranscript === undefined && !abortSignal?.aborted) {
        if (ending) callbacks.setStatus(null, ending)
        else callbacks.setStatus(null)
      }
    }
  }
}

export function createChatFlowConfig(
  params: Omit<ChatFlowConfig, "type">,
): ChatFlowConfig {
  return { type: "chat", ...params }
}

export function createExplainFlowConfig(
  params: Omit<ExplainFlowConfig, "type">,
): ExplainFlowConfig {
  return { type: "explain", ...params }
}

export function createFixFlowConfig(
  params: Omit<FixFlowConfig, "type">,
): FixFlowConfig {
  return { type: "fix", ...params }
}

export function createSchemaExplainFlowConfig(
  params: Omit<SchemaExplainFlowConfig, "type">,
): SchemaExplainFlowConfig {
  return { type: "schema_explain", ...params }
}

export function createHealthIssueFlowConfig(
  params: Omit<HealthIssueFlowConfig, "type">,
): HealthIssueFlowConfig {
  return { type: "health_issue", ...params }
}
