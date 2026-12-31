import { mcpNotebookTelemetry } from "../../modules/ConsoleEventTracker/mcpNotebookTelemetry"
import { READ_DETAILS_WITHHELD } from "../tools/agentReadPolicy"
import type { ModelToolsClient, StatusCallback } from "../ai/aiAssistant"
import type { ToolExecutionContext } from "../ai/shared"
import {
  AIOperationStatus,
  type StatusArgs,
} from "../../providers/AIStatusProvider"
import { generateId } from "../../scenes/Editor/Notebook/notebookUtils"
import {
  dispatchTool,
  reportToolRefusal,
  type DispatchOutput,
} from "../tools/dispatch"
import {
  INVALID_BUFFER_ID_MESSAGE,
  notebookToolErrorResult,
  STATE_NOT_FETCHED_MESSAGE,
  STATE_STALE_MESSAGE,
} from "../notebooks/notebookToolMessages"
import { toolArgumentsError } from "../tools/toolArguments"
import { cutOffOutcome, TOOL_DEADLINE_REASON } from "../tools/toolStatus"
import { formatDigest } from "../ai/notebookSnapshot"
import { sanitizeForPromptContext } from "../ai/sanitizeForPromptContext"
import type { UserActionDigest } from "../../providers/AIConversationProvider/types"
import {
  resolveGetRecentUserActions,
  resolveGetWorkspaceState,
  type MetaToolContext,
} from "./metaResolvers"
import { withReadGrantTiming, type Permissions } from "../tools/permissions"
import type { ToolCallMessage, ToolContent, ToolResultPayload } from "./types"
import type { ValidateQueryResult } from "../questdb/types"
import {
  createsNotebook,
  isMcpMetaToolName,
  requiresFreshNotebookRead,
} from "../tools/tools"
import {
  captureReadSeq,
  recordNotebookCreation,
  type NotebookFreshness,
} from "../notebooks/notebookFreshness"

export type PermissionsRefs = {
  get: () => Permissions
  // True when permissions changed since the agent was last told. The wrapper
  // then adds a notice to this result, also to an error, so the model learns
  // mid-session. The caller counts it as told only once it sends the result
  // (deferUntilSent).
  consumeDirty: () => boolean
}

export type DispatchContext = {
  onNotebookTelemetry?: (payload: Record<string, unknown>) => void
  modelToolsClient: ModelToolsClient
  freshness: NotebookFreshness
  metaToolContext: MetaToolContext
  permissions: PermissionsRefs
  validateSql: (
    sql: string,
    signal?: AbortSignal,
  ) => Promise<ValidateQueryResult>
  // Receives the tool's progress status, as the in-app assistant shows it.
  setStatus?: StatusCallback
  // Shows a suggest_query as the suggested change of the chat answer the call
  // belongs to. Only a chat agent's running turn has one.
  onSuggestedQuery?: (sql: string) => void
  signal?: AbortSignal
}

const SUGGEST_QUERY_WITHOUT_CHAT_ANSWER_MESSAGE =
  "suggest_query works only during an AI Assistant chat answer; nothing was shown to the user."

const bufferIdOf = (args: unknown): number | null => {
  const id = (args as { buffer_id?: unknown } | null | undefined)?.buffer_id
  return typeof id === "number" ? id : null
}

const createdBufferIdOf = (content: string): number | null => {
  try {
    const parsed = JSON.parse(content) as { bufferId?: unknown }
    return typeof parsed.bufferId === "number" ? parsed.bufferId : null
  } catch {
    return null
  }
}

const errorPayload = (text: string): ToolResultPayload => ({
  content: [{ type: "text", text }],
  isError: true,
})

const wrapDispatchToolOutput = (out: DispatchOutput): ToolResultPayload => ({
  content: [
    { type: "text", text: out.content },
    ...(out.images ?? []).map((image) => ({
      type: "image" as const,
      data: image.data,
      mimeType: image.mimeType,
    })),
  ],
  isError: out.is_error === true ? true : false,
})

// Includes active_buffer even on a "no events" call so the agent
// notices a tab switch without needing a per-cell event.
const buildSinceLastCheckBlock = (
  meta: MetaToolContext,
  digest: UserActionDigest | null,
  canRead: boolean,
): string => {
  const parts: string[] = []
  const ws = meta.getWorkspace()
  if (ws?.active) {
    const label = sanitizeForPromptContext(ws.active.label)
    const archived = ws.active.archived ? ", archived: true" : ""
    parts.push(
      `  active_buffer: { id: ${ws.active.buffer_id}, label: ${JSON.stringify(label)}, kind: ${ws.active.kind}${archived} }`,
    )
  }
  if (digest) {
    const text = formatDigest(digest, canRead)
    if (text) {
      // Strip formatDigest's own <user_events> wrapper so the outer
      // <since_last_check> stays single-rooted.
      const inner = text
        .split("\n")
        .filter((line) => !/^<\/?user_events/.test(line.trim()))
        .map((line) => "  " + line.replace(/^\s*/, ""))
      parts.push(...inner)
    }
  }
  if (parts.length === 0) return ""
  return [`<since_last_check>`, ...parts, `</since_last_check>`].join("\n")
}

const appendBlock = (
  payload: ToolResultPayload,
  block: string,
): ToolResultPayload => {
  if (!block) return payload
  const content: ToolContent[] = payload.content.map((c) => ({ ...c }))
  if (content.length === 0) {
    content.push({ type: "text", text: block })
  } else {
    const last = content[content.length - 1]
    if (last.type === "text") {
      last.text = `${last.text}\n\n${block}`
    } else {
      content.push({ type: "text", text: block })
    }
  }
  return { ...payload, content }
}

const noopSetStatus = () => undefined

// These tools already emit user-events themselves; skip the suffix.
const DIGEST_OWNING_TOOLS = new Set<string>([
  "get_workspace_state",
  "get_recent_user_actions",
])

const buildPermissionsUpdatedBlock = (perms: Permissions): string =>
  `[Permissions updated since last call: grantSchemaAccess=${perms.grantSchemaAccess}, read=${perms.read}, write=${perms.write}.]`

// An error keeps its reason first: its reader goes by how the text starts.
const addPermissionsNotice = (
  payload: ToolResultPayload,
  notice: string,
): ToolResultPayload => {
  if (payload.isError) return appendBlock(payload, notice)
  const content: ToolContent[] = payload.content.map((c) => ({ ...c }))
  if (content.length === 0 || content[0].type !== "text") {
    content.unshift({ type: "text", text: notice })
  } else {
    content[0] = { ...content[0], text: `${notice}\n\n${content[0].text}` }
  }
  return { ...payload, content }
}

export const dispatchMCPTool = async (
  call: ToolCallMessage,
  ctx: DispatchContext,
): Promise<ToolResultPayload> => {
  const before = ctx.permissions.get()
  const result = await dispatchInner(call, ctx)
  const after = ctx.permissions.get()
  ctx.onNotebookTelemetry?.(
    mcpNotebookTelemetry(call.name, call.arguments, result),
  )
  const readRevoked = before.read && !after.read
  const answer = readRevoked ? errorPayload(READ_DETAILS_WITHHELD) : result
  const withPermsNotice = ctx.permissions.consumeDirty()
    ? addPermissionsNotice(answer, buildPermissionsUpdatedBlock(after))
    : answer

  if (readRevoked || DIGEST_OWNING_TOOLS.has(call.name)) return withPermsNotice

  const digest = ctx.metaToolContext.consumeDigest
    ? ctx.metaToolContext.consumeDigest()
    : ctx.metaToolContext.getDigest()
  const block = buildSinceLastCheckBlock(
    ctx.metaToolContext,
    digest,
    before.read && after.read,
  )
  return appendBlock(withPermsNotice, block)
}

const dispatchInner = async (
  call: ToolCallMessage,
  ctx: DispatchContext,
): Promise<ToolResultPayload> => {
  // Every read below records freshness after an await; the reads are unabortable,
  // so capture the connection generation now and reject a recordRead whose read
  // began before a reconnect reset — otherwise a stale read could seed freshness
  // for a notebook the new connection never saw.
  const readGeneration = ctx.freshness.generation()
  const setStatus = ctx.setStatus ?? noopSetStatus
  if (isMcpMetaToolName(call.name)) {
    // These reads bypass dispatchTool, so their resolver owns the whole step.
    const status = AIOperationStatus.InspectingNotebook
    const callId = generateId()
    setStatus(status, { callId })
    // Let a thrown resolver error propagate to the bridge without recording
    // potentially Read-gated diagnostics in activity.
    let outcome: StatusArgs = { failed: "Notebook inspection failed." }
    try {
      const argumentsError = toolArgumentsError(call.name, call.arguments)
      if (argumentsError) {
        outcome = { failed: argumentsError.message }
        return errorPayload(notebookToolErrorResult(argumentsError).content)
      }
      const canRead = ctx.permissions.get().read
      let content: ToolContent[]
      if (call.name === "get_workspace_state") {
        const activeId = ctx.metaToolContext.getActiveBufferId()
        const seqBeforeRead =
          activeId !== null ? captureReadSeq(activeId) : null
        content = await resolveGetWorkspaceState(
          call.arguments as { include_user_events?: boolean } | undefined,
          ctx.metaToolContext,
          canRead,
        )
        if (activeId !== null && seqBeforeRead !== null) {
          ctx.freshness.recordRead(activeId, seqBeforeRead, readGeneration)
        }
      } else {
        // The digest has IDs but no cell values, so it cannot clear staleness.
        content = resolveGetRecentUserActions(ctx.metaToolContext, canRead)
      }
      outcome =
        canRead && !ctx.permissions.get().read
          ? { failed: READ_DETAILS_WITHHELD }
          : { ended: true }
      const live = ctx.permissions.get()
      return {
        content: content.map((part) =>
          part.type === "text"
            ? { ...part, text: withReadGrantTiming(part.text, live) }
            : part,
        ),
        isError: false,
      }
    } finally {
      if (ctx.signal?.aborted)
        outcome =
          ctx.signal.reason === TOOL_DEADLINE_REASON
            ? cutOffOutcome(ctx.signal.reason)
            : { cancelled: "Notebook inspection cancelled." }
      setStatus(status, { callId, ...outcome })
    }
  }

  if (requiresFreshNotebookRead(call.name)) {
    const refuse = (message: string) => {
      if (ctx.setStatus && !ctx.signal?.aborted) {
        reportToolRefusal(call.name, message, ctx.setStatus)
      }
      return errorPayload(message)
    }
    const mutationTarget = bufferIdOf(call.arguments)
    if (mutationTarget === null) return refuse(INVALID_BUFFER_ID_MESSAGE)
    switch (ctx.freshness.assertFresh(mutationTarget)) {
      case "not_fetched":
        return refuse(STATE_NOT_FETCHED_MESSAGE)
      case "stale":
        return refuse(STATE_STALE_MESSAGE)
    }
  }

  if (call.name === "suggest_query") return suggestQuery(call, ctx, setStatus)

  const fullReadTarget =
    call.name === "get_notebook_state" ? bufferIdOf(call.arguments) : null
  const seqBeforeFullRead =
    fullReadTarget !== null ? captureReadSeq(fullReadTarget) : null
  const out = await dispatchTool(
    call.name,
    call.arguments,
    ctx.modelToolsClient,
    setStatus,
    () => ctx.permissions.get(),
    ctx.validateSql,
    ctx.signal,
    undefined,
    call.conversationId ?? ctx.freshness.writer,
  )
  if (!out.is_error) {
    if (fullReadTarget !== null && seqBeforeFullRead !== null) {
      ctx.freshness.recordRead(
        fullReadTarget,
        seqBeforeFullRead,
        readGeneration,
      )
    } else if (createsNotebook(call.name)) {
      const created = createdBufferIdOf(out.content)
      if (created !== null) {
        recordNotebookCreation(ctx.freshness, created, readGeneration)
      }
    }
  }
  return wrapDispatchToolOutput(out)
}

// The suggestion goes to the chat answer of the call's turn, as an API
// model's does. With no such answer nothing would show it, so the agent is
// told so rather than that the suggestion was registered.
const suggestQuery = async (
  call: ToolCallMessage,
  ctx: DispatchContext,
  setStatus: StatusCallback,
): Promise<ToolResultPayload> => {
  const { onSuggestedQuery } = ctx
  if (!onSuggestedQuery) {
    return errorPayload(SUGGEST_QUERY_WITHOUT_CHAT_ANSWER_MESSAGE)
  }
  const toolContext: ToolExecutionContext = {}
  const out = await dispatchTool(
    call.name,
    call.arguments,
    ctx.modelToolsClient,
    setStatus,
    () => ctx.permissions.get(),
    ctx.validateSql,
    ctx.signal,
    toolContext,
  )
  if (toolContext.suggestedSQL !== undefined) {
    onSuggestedQuery(toolContext.suggestedSQL)
  }
  return wrapDispatchToolOutput(out)
}
