import { projectApiHistory } from "./historyAccess"
import { onAiAssistantSettingsChanged } from "../localStorage"
import type { QuestionRecord } from "../localAgent/questionTranscript"
import { readLiveAiAssistantSettings } from "./settings"
import { Client } from "../questdb/client"
import {
  Type,
  Table,
  TableKind,
  ValidateQueryResult,
  getTableKind,
} from "../questdb/types"
import { DEFAULT_DENIED, type Permissions } from "../tools/permissions"
import { mapQueryRawToResult, type RunQueryRawResult } from "../tools/runQuery"
import type { ProviderId } from "./index"
import type { AiAssistantSettings } from "../../providers/LocalStorageProvider/types"
import { normalizeSql } from "../formatSql"
import { AIOperationStatus, StatusArgs } from "../../providers/AIStatusProvider"
import type {
  ConversationCompaction,
  ConversationId,
  ConversationMessage,
} from "../../providers/AIConversationProvider/types"
import { compactConversationIfNeeded, toApiMessages } from "./contextCompaction"
import {
  createProvider,
  toolsForPermission,
  getUnifiedPrompt,
  getAiPermissions,
  readLiveAiPermissions,
  BUILTIN_PROVIDERS,
} from "./index"
import type { AIProvider } from "./index"
import type { ToolExecutionContext } from "./shared"
import type { NotebookFreshness } from "../notebooks/notebookFreshness"
import {
  getWorkspace,
  requireWorkspace,
  type WorkspaceTabActions,
} from "../notebooks/notebookAIBridge"
import { NotebookToolError } from "../notebooks/notebookToolError"
import { setAgentEditAuthor } from "../notebooks/agentActivity"

export type ActiveProviderSettings = {
  model: string
  provider: ProviderId
  apiKey: string
  aiAssistantSettings?: AiAssistantSettings
}

export interface AiAssistantAPIError {
  type: "rate_limit" | "invalid_key" | "network" | "unknown" | "aborted"
  message: string
  details?: string
}

export type AiAssistantValidateQueryResult =
  | { valid: true }
  | { valid: false; error: string; position: number; requestFailed?: true }

export interface TokenUsage {
  inputTokens: number
  outputTokens: number
}

// How full an agent's context is, in tokens, as the agent reports it.
export type ContextUsage = {
  used: number
  size: number
  // The agent session the counts belong to.
  sessionId: string
}

export interface GeneratedSQL {
  sql: string | null
  explanation?: string
  incomplete?: boolean
  compaction?: ConversationCompaction
  tokenUsage?: TokenUsage
  contextUsage?: ContextUsage
}

export interface ModelToolsClient extends WorkspaceTabActions {
  validateQuery: (
    query: string,
    signal?: AbortSignal,
  ) => Promise<AiAssistantValidateQueryResult>
  // The AI-flavored `validateQuery` above lacks queryType needed to classify DDL/DML.
  validateSqlRaw: (
    query: string,
    signal?: AbortSignal,
  ) => Promise<ValidateQueryResult>
  runQueryRaw: (
    sql: string,
    requestedLimit: number,
    signal?: AbortSignal,
  ) => Promise<RunQueryRawResult>
  getTables?: () => Promise<Array<{ name: string; type: TableKind }>>
  getTableSchema?: (tableName: string) => Promise<string | null>
  getTableDetails?: (tableName: string) => Promise<Table | null>

  createNotebook: (
    label?: string,
    signal?: AbortSignal,
  ) => Promise<{ bufferId: number; label: string }>
  duplicateNotebook: (
    bufferId: number,
    signal?: AbortSignal,
  ) => Promise<{ bufferId: number; label: string }>
  activateNotebook: (
    bufferId: number,
    cellToFocus: string | null | undefined,
    signal?: AbortSignal,
  ) => Promise<boolean>
}

export type NotebookClientExtras = {
  conversationId?: ConversationId
  bindNotebook?: (
    conversationId: ConversationId,
    bufferId: number,
  ) => Promise<void>
  // Lets the Abort button cancel a pending waiter instead of blocking for the full waitForController timeout.
  abortSignal?: AbortSignal
}

export type StatusCallback = (
  status: AIOperationStatus | null,
  args?: StatusArgs,
) => void

export type StreamingCallback = {
  onTextChunk: (
    chunk: string,
    options?: {
      startSection?: boolean
      // The attempt this chunk replaces, for display only.
      interrupted?: string
      // Where the new section starts, accounting for any answered questions.
      at?: number
    },
  ) => void
  onQuestionRecord?: (
    record: QuestionRecord,
    getTranscript: () => string,
  ) => void
  onQuestionRetracted?: (
    record: QuestionRecord,
    // When more Markdown followed the record, its slices shift by this span.
    removed?: { start: number; length: number },
  ) => void
  onNotice?: (
    notice: import("../localAgent/noticeTranscript").NoticeRecord,
  ) => void
  onThinkingChunk?: (chunk: string) => void
  onToolCall?: (call: { id: string; name: string; arguments: string }) => void
  // The model has started a tool call; its arguments are still streaming.
  onToolCallStart?: (name: string) => void
  onToolResult?: (result: {
    tool_call_id: string
    name: string
    content: string
  }) => void
  onResponseStart?: () => void
  onBeforeStream?: () => void
  // An agent suggested a query, which its reply shows once it ends.
  onSuggestedQuery?: (sql: string) => void
  // An agent reports how full its context is as it works.
  onContextUsage?: (usage: ContextUsage) => void
}

export function isAiAssistantError(
  response: AiAssistantAPIError | GeneratedSQL | Partial<GeneratedSQL>,
): response is AiAssistantAPIError {
  if ("type" in response && "message" in response) {
    return true
  }
  return false
}

export function createModelToolsClient(
  questClient: Client,
  tables?: Array<Table>,
  extras?: NotebookClientExtras,
): ModelToolsClient {
  const abortSignal = extras?.abortSignal
  return {
    async validateQuery(
      query: string,
      signal?: AbortSignal,
    ): Promise<AiAssistantValidateQueryResult> {
      try {
        const response = await questClient.validateQuery(
          query,
          signal ?? abortSignal,
        )
        if ("error" in response) {
          const errorResponse = response as {
            error: string
            position: number
            query: string
          }
          return {
            valid: false,
            error: String(errorResponse.error),
            position: Number(errorResponse.position),
          }
        }
        return {
          valid: true,
        }
      } catch (err) {
        const errorMessage =
          err instanceof Error
            ? err.message
            : "Failed to validate query. Something went wrong with the server."
        return {
          valid: false,
          error: errorMessage,
          position: -1,
          requestFailed: true,
        }
      }
    },
    validateSqlRaw(
      query: string,
      signal?: AbortSignal,
    ): Promise<ValidateQueryResult> {
      return questClient.validateQuery(query, signal ?? abortSignal)
    },
    runQueryRaw(
      sql: string,
      requestedLimit: number,
      signal?: AbortSignal,
    ): Promise<RunQueryRawResult> {
      return mapQueryRawToResult(questClient, sql, requestedLimit, signal)
    },
    ...(tables
      ? {
          getTables(): Promise<Array<{ name: string; type: TableKind }>> {
            return Promise.resolve(
              tables.map((table) => ({
                name: table.table_name,
                type: getTableKind(table),
              })),
            )
          },

          async getTableSchema(tableName: string): Promise<string | null> {
            try {
              const table = tables.find((t) => t.table_name === tableName)
              if (!table) {
                return null
              }

              const ddlResponse = await questClient.showDDL(
                tableName,
                getTableKind(table),
              )

              if (
                ddlResponse?.type === Type.DQL &&
                ddlResponse.data?.[0]?.ddl
              ) {
                return ddlResponse.data[0].ddl
              }

              return null
            } catch (error) {
              console.error(
                `Failed to fetch schema for table ${tableName}:`,
                error,
              )
              return null
            }
          },
          getTableDetails: async (tableName: string): Promise<Table | null> => {
            try {
              const result = await questClient.getTableDetails(tableName)
              if (result.type === Type.DQL && result.data.length > 0) {
                return result.data[0]
              }
              return null
            } catch (error) {
              console.error(
                `Failed to fetch details for table ${tableName}:`,
                error,
              )
              return null
            }
          },
        }
      : {}),

    async createNotebook(label, signal) {
      const ws = getWorkspace()
      if (!ws) {
        throw new NotebookToolError(
          "workspace_unavailable",
          "Notebook workspace is not mounted.",
        )
      }
      // The agent never steals focus: always create in the background. The user
      // is notified of the new tab and opens it themselves.
      const res = await ws.createNotebook({
        label,
        signal: signal ?? abortSignal,
      })
      // First-binding-wins: bindNotebook no-ops on an already-bound conversation.
      if (extras?.bindNotebook && extras.conversationId) {
        await extras.bindNotebook(extras.conversationId, res.bufferId)
      }
      return res
    },

    async duplicateNotebook(bufferId, signal) {
      const ws = getWorkspace()
      if (!ws) {
        throw new NotebookToolError(
          "workspace_unavailable",
          "Notebook workspace is not mounted.",
        )
      }
      return ws.duplicateNotebook({
        bufferId,
        signal: signal ?? abortSignal,
      })
    },

    async activateNotebook(bufferId, cellToFocus, signal) {
      return requireWorkspace().activateNotebook(
        bufferId,
        cellToFocus,
        "agent",
        signal ?? abortSignal,
      )
    },

    async archiveTab(bufferId, signal) {
      await requireWorkspace().archiveTab(bufferId, signal ?? abortSignal)
    },

    async restoreTab(bufferId, signal) {
      await requireWorkspace().restoreTab(bufferId, signal ?? abortSignal)
    },

    async activateTab(bufferId, signal) {
      await requireWorkspace().activateTab(bufferId, signal ?? abortSignal)
    },

    async renameTab(bufferId, label, signal) {
      await requireWorkspace().renameTab(bufferId, label, signal ?? abortSignal)
    },

    async deleteTab(bufferId, signal) {
      await requireWorkspace().deleteTab(bufferId, signal ?? abortSignal)
    },
  }
}

const MAX_RETRIES = 2
const RETRY_DELAY = 1000

let lastRequestTime = 0
const MIN_REQUEST_INTERVAL = 2000

const handleRateLimit = async () => {
  const now = Date.now()
  const timeSinceLastRequest = now - lastRequestTime
  if (timeSinceLastRequest < MIN_REQUEST_INTERVAL) {
    await new Promise((resolve) =>
      setTimeout(resolve, MIN_REQUEST_INTERVAL - timeSinceLastRequest),
    )
  }
  lastRequestTime = Date.now()
}

const tryWithRetries = async <T>(
  fn: () => Promise<T>,
  provider: AIProvider,
  setStatus: StatusCallback,
  abortSignal?: AbortSignal,
  isReplaySafe?: () => boolean,
): Promise<T | AiAssistantAPIError> => {
  let retries = 0
  while (retries <= MAX_RETRIES) {
    try {
      if (abortSignal?.aborted) {
        return {
          type: "aborted",
          message: "Operation was cancelled",
        } as AiAssistantAPIError
      }

      return await fn()
    } catch (error) {
      console.error(
        "AI Assistant error:",
        error instanceof Error ? error.message : String(error),
        provider.isNonRetryableError(error)
          ? "Non-retryable error."
          : "Remaining retries: " + (MAX_RETRIES - retries) + ".",
      )
      retries++
      if (
        retries > MAX_RETRIES ||
        provider.isNonRetryableError(error) ||
        isReplaySafe?.() === false
      ) {
        return provider.classifyError(error, setStatus)
      }

      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY * retries))
    }
  }

  setStatus(null)
  return {
    type: "unknown",
    message: `Failed to get response after ${retries} retries`,
  }
}

export const generateChatTitle = async ({
  firstUserMessage,
  settings,
}: {
  firstUserMessage: string
  settings: ActiveProviderSettings
}): Promise<string | null> => {
  const isCustom = !BUILTIN_PROVIDERS[settings.provider]
  if ((!isCustom && !settings.apiKey) || !settings.model) {
    return null
  }

  try {
    const provider = createProvider(
      settings.provider,
      settings.apiKey,
      settings.aiAssistantSettings,
    )

    const prompt = `Generate a concise chat title (max 30 characters) for this conversation. The title should capture the main topic or intent. Respond with ONLY the title text, nothing else.

User's message:
${firstUserMessage}`

    const raw = await provider.generateTitle({
      model: settings.model,
      prompt,
    })
    return (
      raw
        ?.trim()
        .replace(/^["']|["']$/g, "")
        .slice(0, 40) || null
    )
  } catch (error) {
    console.warn("Failed to generate chat title:", error)
    return null
  }
}

export type AIOperation =
  | "explain"
  | "fix"
  | "followup"
  | "schema_explain"
  | "health_issue"

// Why an answer ends when the user takes back what its prompt used.
export const SCHEMA_ACCESS_OFF =
  "Schema access was turned off. Retry the request."
const READ_OFF = "Read permission was turned off. Retry the request."

// Removed settings, or a removed provider, are not a permission turned off.
const abortReasonFor = (reason: string, provider: ProviderId): string => {
  const live = readLiveAiAssistantSettings()
  return (live?.providers[provider] ?? live?.customProviders?.[provider])
    ? reason
    : AIOperationStatus.Aborted
}

export const continueConversation = async ({
  userMessage,
  conversationHistory,
  settings,
  modelToolsClient,
  setStatus,
  abortSignal: callerSignal,
  canRead,
  canAccessSchema,
  streaming,
  notebookFreshness,
}: {
  userMessage: string
  conversationHistory: Array<ConversationMessage>
  settings: ActiveProviderSettings
  modelToolsClient: ModelToolsClient
  setStatus: StatusCallback
  abortSignal?: AbortSignal
  canRead?: boolean
  canAccessSchema?: boolean
  conversationId?: ConversationId
  streaming?: StreamingCallback
  notebookFreshness?: NotebookFreshness
}): Promise<GeneratedSQL | AiAssistantAPIError> => {
  const isCustom = !BUILTIN_PROVIDERS[settings.provider]
  if ((!isCustom && !settings.apiKey) || !settings.model) {
    return {
      type: "invalid_key",
      message: "API key or model is missing",
    }
  }

  const configured = settings.aiAssistantSettings
    ? getAiPermissions(settings.aiAssistantSettings, settings.provider)
    : { grantSchemaAccess: false, read: false, write: false }
  const initial = readLiveAiPermissions(configured, settings.provider)
  const turnRead = (canRead ?? configured.read) && initial.read
  const turnSchema =
    (canAccessSchema ?? true) &&
    configured.grantSchemaAccess &&
    initial.grantSchemaAccess
  // If the caller built a privileged prompt and a grant changed while it was
  // preparing the turn, discard the prompt before any provider request.
  if (canAccessSchema && !turnSchema) {
    return {
      type: "aborted",
      message: abortReasonFor(SCHEMA_ACCESS_OFF, settings.provider),
    }
  }
  if (canRead === true && !turnRead) {
    return {
      type: "aborted",
      message: abortReasonFor(READ_OFF, settings.provider),
    }
  }
  const aborter = new AbortController()
  const abortSignal = aborter.signal
  setAgentEditAuthor(abortSignal, "the AI Assistant")
  const abortFromCaller = () => aborter.abort(callerSignal?.reason)
  if (callerSignal?.aborted) abortFromCaller()
  callerSignal?.addEventListener("abort", abortFromCaller, { once: true })
  const abortWithout = (grants: Permissions) => {
    const reason =
      turnSchema && !grants.grantSchemaAccess
        ? SCHEMA_ACCESS_OFF
        : turnRead && !grants.read
          ? READ_OFF
          : null
    if (reason) aborter.abort(abortReasonFor(reason, settings.provider))
  }
  // Without the user's Stop, only abortWithout ends the answer.
  const aborted = () => ({
    type: "aborted" as const,
    message: callerSignal?.aborted
      ? AIOperationStatus.Aborted
      : String(abortSignal.reason),
  })
  const resolvePermissions = () => {
    const live = readLiveAiPermissions(configured, settings.provider)
    abortWithout(live)
    return {
      grantSchemaAccess: turnSchema && live.grantSchemaAccess,
      read: turnRead && live.read,
      write: turnRead && configured.write && initial.write && live.write,
    }
  }
  const stopListening = onAiAssistantSettingsChanged(() => {
    if (!readLiveAiAssistantSettings()) abortWithout(DEFAULT_DENIED)
    resolvePermissions()
  })
  try {
    await handleRateLimit()
    resolvePermissions()
    if (abortSignal.aborted) return aborted()

    let provider: ReturnType<typeof createProvider>
    try {
      provider = createProvider(
        settings.provider,
        settings.apiKey,
        settings.aiAssistantSettings,
      )
    } catch (error) {
      return {
        type: "unknown",
        message:
          error instanceof Error
            ? error.message
            : "Failed to initialize provider",
      }
    }

    const flowToolContext: ToolExecutionContext = {
      notebookFreshness,
    }

    const answer = await tryWithRetries(
      async () => {
        flowToolContext.suggestedSQL = undefined
        const aiPerms = resolvePermissions()
        const grantSchemaAccess =
          aiPerms.grantSchemaAccess && !!modelToolsClient.getTables
        const systemPrompt = getUnifiedPrompt(grantSchemaAccess, {
          read: aiPerms.read,
          write: aiPerms.write,
        })

        const { messages: replayable, withheld } = projectApiHistory(
          conversationHistory,
          {
            canRead: turnRead,
            canAccessSchema: turnSchema,
          },
        )
        const initialUserContent = withheld
          ? `${withheld}\n\n${userMessage}`
          : userMessage
        let workingConversationHistory = replayable
        let compaction: ConversationCompaction | undefined

        if (replayable.length > 0) {
          const compactionResult = await compactConversationIfNeeded(
            replayable,
            provider,
            systemPrompt,
            initialUserContent,
            () => setStatus(AIOperationStatus.Compacting),
            {
              model: settings.model,
              aiAssistantSettings: settings.aiAssistantSettings,
            },
            abortSignal,
          )

          resolvePermissions()
          if (abortSignal.aborted) return aborted()

          if ("error" in compactionResult) {
            setStatus(null)
            console.error(
              "Failed to compact conversation:",
              compactionResult.error,
            )
            return { type: "unknown" as const, message: compactionResult.error }
          }

          if (compactionResult.wasCompacted) {
            const summary: ConversationMessage = {
              id: crypto.randomUUID(),
              role: "user",
              content: compactionResult.compactedMessage,
              readAccess: turnRead ? "granted" : "restricted",
              schemaAccess: turnSchema ? "granted" : "restricted",
              hideFromUI: true,
              timestamp: Date.now(),
            }
            compaction = { sources: replayable, summary }
            workingConversationHistory = [summary]
            setStatus(AIOperationStatus.Processing)
          }
        }

        resolvePermissions()
        if (abortSignal.aborted) return aborted()
        const tools = toolsForPermission(aiPerms, "ai")

        streaming?.onBeforeStream?.()

        const result = await provider.executeFlow({
          model: settings.model,
          config: {
            systemInstructions: systemPrompt,
            initialUserContent,
            conversationHistory: toApiMessages(workingConversationHistory),
          },
          modelToolsClient,
          tools,
          setStatus,
          abortSignal,
          streaming,
          perms: resolvePermissions,
          validateSql: modelToolsClient.validateSqlRaw,
          toolContext: flowToolContext,
        })

        resolvePermissions()
        if (abortSignal.aborted) return aborted()
        if (isAiAssistantError(result)) {
          return result
        }
        const sql = normalizeSql(result.sql ?? "") || null
        return {
          sql,
          explanation: result.explanation,
          tokenUsage: result.tokenUsage,
          compaction,
        }
      },
      provider,
      setStatus,
      abortSignal,
      () =>
        !flowToolContext.notebookMutated && !flowToolContext.sqlWriteExecuted,
    )
    // A provider reports an abort without its reason.
    return abortSignal.aborted ? aborted() : answer
  } finally {
    stopListening()
    callerSignal?.removeEventListener("abort", abortFromCaller)
  }
}
