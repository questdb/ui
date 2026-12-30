import isEqual from "lodash.isequal"
import { db, ConversationMeta, PersistedMessagePayloads } from "./db"
import { compressMessages, decompressMessages } from "./compression"
import {
  joinMessagePayloads,
  splitMessagePayloads,
  type SplitMessage,
} from "./messagePayloads"
import {
  isUnchangedSuggestion,
  latestRejectionNote,
  startsConversationTurn,
  withoutCompaction,
} from "../providers/AIConversationProvider/utils"
import {
  getQueryInfoFromKey,
  normalizeQueryText,
  type QueryKey,
} from "../scenes/Editor/Monaco/utils"
import type {
  AIConversation,
  ConversationMessage,
  ConversationId,
} from "../providers/AIConversationProvider/types"

const conversationPayloads = (conversationId: ConversationId) =>
  db.ai_message_images.where("conversationId").equals(conversationId)

// A chat replaces a message to change it. So a message keeps the transcript
// form it was split into, and one whose payloads were stored or loaded as
// they are needs no write until it is replaced.
const splitMessages = new WeakMap<ConversationMessage, SplitMessage>()
const storedPayloads = new WeakMap<ConversationMessage, ConversationId>()

// Like messages, the drawer's arrays are immutable. Keep the revision with
// the exact array we opened or committed, not with the live metadata.
const savedTranscripts = new WeakMap<
  ConversationMessage[],
  { conversationId: ConversationId; revision?: string }
>()

// The messagesRevision of the saved chat that these messages are.
export const savedRevisionOf = (messages: ConversationMessage[]) =>
  savedTranscripts.get(messages)?.revision

// Only the transcript goes through JSON, which drops undefined properties.
// IndexedDB stores the payloads separately, without that normalization.
// receivedBy is no edit of the message: mergeReceivedBy merges it.
const editableForm = (message?: ConversationMessage) => {
  if (!message) return
  const { transcript, payloads } = splitOf(message)
  return {
    transcript: JSON.parse(
      JSON.stringify({ ...transcript, receivedBy: undefined }),
    ) as ConversationMessage,
    payloads,
  }
}

const isOnlyDecided = (
  before: ConversationMessage,
  after: ConversationMessage,
) => {
  const undecided = (message: ConversationMessage) =>
    editableForm({ ...message, isAccepted: undefined, isRejected: undefined })
  return (
    (before.isAccepted !== after.isAccepted ||
      before.isRejected !== after.isRejected) &&
    isEqual(undecided(before), undecided(after))
  )
}

// The saved sessions, with those that this tab added and without those that it
// removed.
const mergeReceivedBy = (
  base: string[] = [],
  local: string[] = [],
  saved: string[] = [],
) => [
  ...new Set([
    ...saved.filter((id) => local.includes(id) || !base.includes(id)),
    ...local.filter((id) => !base.includes(id)),
  ]),
]

// A summary and its marks are one cache of a particular transcript, not
// edits to its messages. Rebase only the originals; a later request can
// summarize the merged history, including any changed decisions or removals.
const byId = (messages: ConversationMessage[]) =>
  new Map(withoutCompaction(messages).map((message) => [message.id, message]))

export class MessageConflictError extends Error {}
export class SuggestionNotApplied extends Error {}
export class DeletedNotebookError extends Error {
  constructor() {
    super("The notebook no longer exists.")
  }
}

export type AppliedSuggestion = { queryKey: QueryKey; bufferId?: number }

export type LocalAgentAccessMeta = Pick<
  AIConversation,
  "localAgentHadReadAccess" | "localAgentHadSchemaAccess"
>

const messageHasLocalAgentAccess = (
  message: ConversationMessage,
  permission: "readAccess" | "schemaAccess",
): boolean =>
  message.addressedToLocalAgentSessionId !== undefined &&
  message[permission] !== "restricted"

const messagesHaveLocalAgentAccess = (
  messages: readonly ConversationMessage[] | undefined,
  permission: "readAccess" | "schemaAccess",
): boolean =>
  messages?.some((message) =>
    messageHasLocalAgentAccess(message, permission),
  ) ?? false

export const metaHasLocalAgentAccess = (
  meta: LocalAgentAccessMeta | undefined,
  permission: "readAccess" | "schemaAccess",
): boolean =>
  permission === "readAccess"
    ? meta?.localAgentHadReadAccess === true
    : meta?.localAgentHadSchemaAccess === true

export const mergeLocalAgentAccess = (
  meta: LocalAgentAccessMeta | undefined,
  sources: readonly (readonly ConversationMessage[] | undefined)[],
  extra?: LocalAgentAccessMeta,
): LocalAgentAccessMeta => ({
  ...((meta?.localAgentHadReadAccess ||
    extra?.localAgentHadReadAccess ||
    sources.some((messages) =>
      messagesHaveLocalAgentAccess(messages, "readAccess"),
    )) && { localAgentHadReadAccess: true }),
  ...((meta?.localAgentHadSchemaAccess ||
    extra?.localAgentHadSchemaAccess ||
    sources.some((messages) =>
      messagesHaveLocalAgentAccess(messages, "schemaAccess"),
    )) && { localAgentHadSchemaAccess: true }),
})

export type ResolvedCurrentSQL = {
  currentSQL: string
  currentSQLReadAccess?: "granted" | "restricted"
  currentSQLSchemaAccess?: "granted" | "restricted"
  queryKeyReadAccess?: "granted" | "restricted"
  queryKeySchemaAccess?: "granted" | "restricted"
}

export type PendingCurrentSQL = {
  messageId: string
  currentSQL: string
  currentSQLReadAccess?: "granted" | "restricted"
  currentSQLSchemaAccess?: "granted" | "restricted"
}

const hasNonEmptySQL = (
  message: ConversationMessage,
): message is ConversationMessage & { sql: string } =>
  message.role === "assistant" &&
  typeof message.sql === "string" &&
  message.sql.trim() !== ""

const newestNonRejectedSQLMessage = (
  messages: ConversationMessage[],
): ConversationMessage | undefined => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (hasNonEmptySQL(message) && !message.isRejected) {
      return message
    }
  }
  return undefined
}

export const shouldApplyPendingCurrentSQL = (
  messages: ConversationMessage[],
  pendingSQL: PendingCurrentSQL | undefined,
): pendingSQL is PendingCurrentSQL => {
  if (!pendingSQL) return false
  const newest = newestNonRejectedSQLMessage(messages)
  return newest?.id === pendingSQL.messageId && !newest.isAccepted
}

export const resolveCurrentSQLAfterRejection = (
  committedMeta: ConversationMeta,
  next: ConversationMessage[],
  suggestion: Pick<
    ConversationMessage,
    "id" | "previousSQL" | "previousSQLReadAccess" | "previousSQLSchemaAccess"
  >,
): ResolvedCurrentSQL => {
  const rejectedIndex = next.findIndex((m) => m.id === suggestion.id)
  if (rejectedIndex >= 0) {
    for (let i = next.length - 1; i > rejectedIndex; i--) {
      const message = next[i]
      if (
        !hasNonEmptySQL(message) ||
        (!message.isAccepted &&
          !message.isRejected &&
          isUnchangedSuggestion(message))
      ) {
        continue
      }
      // A newer SQL suggestion or decision in another tab already superseded
      // this suggestion; preserve its committed canonical SQL and provenance.
      if (committedMeta.currentSQL !== undefined) {
        return {
          currentSQL: committedMeta.currentSQL,
          currentSQLReadAccess: committedMeta.currentSQLReadAccess,
          currentSQLSchemaAccess: committedMeta.currentSQLSchemaAccess,
        }
      }
      if (!message.isRejected && !message.isAccepted) {
        return {
          currentSQL: message.sql,
          currentSQLReadAccess: message.readAccess,
          currentSQLSchemaAccess: message.schemaAccess,
        }
      }
      break
    }
  }

  if (committedMeta.queryKey) {
    return {
      currentSQL: getQueryInfoFromKey(committedMeta.queryKey).queryText,
      currentSQLReadAccess: committedMeta.queryKeyReadAccess,
      currentSQLSchemaAccess: committedMeta.queryKeySchemaAccess,
    }
  }
  const currentSQL = suggestion.previousSQL ?? ""
  return currentSQL.trim()
    ? {
        currentSQL,
        currentSQLReadAccess: suggestion.previousSQLReadAccess,
        currentSQLSchemaAccess: suggestion.previousSQLSchemaAccess,
      }
    : {
        currentSQL,
        currentSQLReadAccess: "restricted",
        currentSQLSchemaAccess: "restricted",
      }
}

// Retry removes a reply with its suggestion. The chat then goes back to the
// query it had before, unless the user accepted one since.
export const resolveCurrentSQLAfterRemoval = (
  meta: ConversationMeta,
  saved: ConversationMessage[],
  next: ConversationMessage[],
): ResolvedCurrentSQL | undefined => {
  const removed = saved.findLast(hasNonEmptySQL)
  if (
    !removed?.replacedCurrentSQL ||
    removed.isAccepted ||
    next.some(({ id }) => id === removed.id)
  ) {
    return undefined
  }
  // Without an Accept since, also of this suggestion in another tab, the
  // accepted query is the same, and an undecided suggestion still the current.
  const isSame = (before = "", now = "") =>
    normalizeQueryText(before) === normalizeQueryText(now)
  const { queryText: acceptedSQL } = getQueryInfoFromKey(meta.queryKey)
  if (
    !isSame(removed.previousSQL, acceptedSQL) ||
    (!removed.isRejected && !isSame(removed.sql, meta.currentSQL))
  )
    return undefined
  const { currentSQL, currentSQLReadAccess, currentSQLSchemaAccess } =
    removed.replacedCurrentSQL
  return {
    currentSQL: currentSQL ?? "",
    currentSQLReadAccess,
    currentSQLSchemaAccess,
  }
}

// The queries a new suggestion takes the place of: the accepted one, for its
// diff, and the chat's current one, for Retry.
export const withReplacedQueries = (
  suggestion: ConversationMessage,
  meta: ConversationMeta,
): ConversationMessage => {
  const { currentSQL, currentSQLReadAccess, currentSQLSchemaAccess } = meta
  const { queryKeyReadAccess, queryKeySchemaAccess } = meta
  const next: ConversationMessage = {
    ...suggestion,
    replacedCurrentSQL: {
      currentSQL,
      currentSQLReadAccess,
      currentSQLSchemaAccess,
    },
    previousSQL: getQueryInfoFromKey(meta.queryKey).queryText,
  }
  if (queryKeyReadAccess !== undefined) {
    next.previousSQLReadAccess = queryKeyReadAccess
  } else {
    delete next.previousSQLReadAccess
  }
  if (queryKeySchemaAccess !== undefined) {
    next.previousSQLSchemaAccess = queryKeySchemaAccess
  } else {
    delete next.previousSQLSchemaAccess
  }
  return next
}

// Mirror Dexie table.update() semantics: undefined deletes the property.
export const applyConversationMetaPatch = (
  meta: ConversationMeta,
  patch: Partial<ConversationMeta>,
): ConversationMeta => {
  const next = { ...meta }
  for (const [key, value] of Object.entries(patch) as Array<
    [keyof ConversationMeta, ConversationMeta[keyof ConversationMeta]]
  >) {
    if (value === undefined) delete next[key]
    else (next as Record<string, unknown>)[key] = value
  }
  return next
}

export type SuggestionSQL = {
  // Resolve against the committed metadata and merged transcript, not the
  // drawer's snapshot before the save.
  resolveCurrentSQL: (
    meta: ConversationMeta,
    next: ConversationMessage[],
  ) => ResolvedCurrentSQL
  tableId?: undefined
  // Within the write transaction: a synchronous editor change or an IndexedDB
  // tab insert. Switching tabs and waiting for the editor happen outside it.
  apply?: () => Promise<AppliedSuggestion | null>
}

// Apply the local changes to the latest save. A missing message is a deletion
// only if it was in our base, never if another tab just appended it.
export const mergeMessages = (
  base: ConversationMessage[],
  local: ConversationMessage[],
  saved: ConversationMessage[],
  decidingId?: string,
) => {
  const original = byId(base)
  const proposed = byId(local)
  const latest = byId(saved)
  let changed = false
  for (const id of new Set([...original.keys(), ...proposed.keys()])) {
    const before = original.get(id)
    const message = proposed.get(id)
    if (message === before) continue
    const theirs = latest.get(id)
    const initial = editableForm(before)
    const change = editableForm(message)
    const current = editableForm(theirs)
    // Retry keeps its answer when another tab decides on the reply it removed.
    if (before && theirs && !message && isOnlyDecided(before, theirs)) {
      latest.delete(id)
      const note = theirs.isRejected && latestRejectionNote(saved)
      if (note) latest.delete(note.id)
      changed = true
      continue
    }
    // Even identical decisions would apply the edit and add the note twice.
    const keepsTheirs =
      id !== decidingId &&
      (isEqual(change, initial) || isEqual(current, change))
    if (!keepsTheirs && !isEqual(current, initial))
      throw new MessageConflictError(
        "The message was also changed in another tab.",
      )
    const winner = keepsTheirs ? theirs : message
    if (!winner) {
      if (latest.delete(id)) changed = true
      continue
    }
    const receivedBy = mergeReceivedBy(
      before?.receivedBy,
      message?.receivedBy,
      theirs?.receivedBy,
    )
    const merged = isEqual(receivedBy, winner.receivedBy ?? [])
      ? winner
      : { ...winner, receivedBy }
    if (merged === theirs) continue
    changed = true
    latest.set(id, merged)
  }

  // A mark on a removed message needs the saved transcript (including any
  // compaction) for rebasing, but must not invalidate another drawer's Retry.
  if (!changed) return saved

  // Keep saved turn order, then append new local turns. A continuation of an
  // existing question belongs at the end of its turn, not the end of the chat.
  const leading: ConversationMessage[] = []
  const turns = new Map<string, ConversationMessage[]>()
  for (const transcript of [saved, local]) {
    let turn = leading
    let questionRemoved = false
    for (const message of transcript) {
      const merged = latest.get(message.id)
      if (startsConversationTurn(message)) {
        if (merged) turns.set(message.id, [])
        const owner = turns.get(message.id)
        questionRemoved = !owner
        turn = owner ?? turn
      }
      if (!merged) continue // Deleted or already placed from the saved copy.
      // Retry can remove a failed turn before a decision on an earlier
      // suggestion. Keep that note, but never reassign an orphaned reply.
      if (questionRemoved && merged.role !== "user") {
        throw new MessageConflictError(
          "The question was removed in another tab.",
        )
      }
      turn.push(merged)
      latest.delete(message.id)
    }
  }
  return [leading, ...turns.values()].flat()
}

const splitOf = (message: ConversationMessage) => {
  let split = splitMessages.get(message)
  if (!split) {
    split = splitMessagePayloads(message)
    splitMessages.set(message, split)
  }
  return split
}

// Large payloads stay out of the compressed transcript, in a row per message.
// A save writes the rows of messages whose payloads are not stored as they
// are, and drops those of messages no longer in the chat. Returns the
// messages that gain a stored payload identity once the transaction commits.
const putMessages = async (
  conversationId: ConversationId,
  messages: ConversationMessage[],
  saved?: ConversationMessage[],
) => {
  const storedKeys = await conversationPayloads(conversationId).primaryKeys()
  const stored = new Set(storedKeys.map(([, messageId]) => messageId))
  const previous =
    saved && stored.size > 0
      ? new Map(saved.map((message) => [message.id, message]))
      : undefined
  const withPayloads = new Set<string>()
  const toMark: ConversationMessage[] = []
  const newRows: PersistedMessagePayloads[] = []
  const transcript = messages.map((message) => {
    const { transcript, payloads } = splitOf(message)
    if (!payloads) return transcript
    withPayloads.add(message.id)
    // Compaction and other metadata edits replace the message object. Only
    // inherit a row from the matching saved revision, never by ID alone.
    const source = previous ? previous.get(message.id) : message
    const hasStoredRow =
      stored.has(message.id) &&
      source &&
      storedPayloads.get(source) === conversationId
    if (hasStoredRow && source === message) return transcript
    if (!hasStoredRow || !isEqual(splitOf(source).payloads, payloads)) {
      newRows.push({ conversationId, messageId: message.id, ...payloads })
    }
    toMark.push(message)
    return transcript
  })
  await db.ai_message_images.bulkDelete(
    storedKeys.filter(([, messageId]) => !withPayloads.has(messageId)),
  )
  await db.ai_message_images.bulkPut(newRows)
  await db.ai_conversation_messages.put({
    conversationId,
    data: compressMessages(transcript),
  })
  return toMark
}

const markPayloadsStored = (
  conversationId: ConversationId,
  messages: ConversationMessage[],
) => {
  for (const message of messages) storedPayloads.set(message, conversationId)
}

export const aiConversationStore = {
  getAllMetas: () => db.ai_conversations.toArray(),

  hasNotebookConversation: async (bufferId: number) =>
    (await db.ai_conversations
      .where("notebookBufferId")
      .equals(bufferId)
      // An empty chat (opened, nothing sent) gives nothing to point at.
      .filter((meta) => meta.hasMessages)
      .count()) > 0,

  getMeta: (conversationId: ConversationId) =>
    db.ai_conversations.get(conversationId),

  // Read the revision and its messages together. Reopening an unchanged chat
  // need not reload its attachments.
  async openMessages(
    conversationId: ConversationId,
    current?: ConversationMessage[],
  ): Promise<ConversationMessage[]> {
    return (
      (await aiConversationStore.openSnapshot(conversationId, current))
        ?.messages ?? []
    )
  },

  openSnapshot(
    conversationId: ConversationId,
    current?: ConversationMessage[],
  ): Promise<{
    meta: ConversationMeta
    messages: ConversationMessage[]
  } | null> {
    return db.transaction(
      "r",
      db.ai_conversations,
      db.ai_conversation_messages,
      db.ai_message_images,
      async () => {
        const meta = await db.ai_conversations.get(conversationId)
        if (!meta) return null
        const revision = meta.messagesRevision
        if (current) {
          const snapshot = savedTranscripts.get(current)
          if (
            snapshot?.conversationId === conversationId &&
            snapshot.revision === revision
          )
            return { meta, messages: current }
        }
        const messages = await aiConversationStore.getMessages(conversationId)
        savedTranscripts.set(messages, { conversationId, revision })
        return { meta, messages }
      },
    )
  },

  getMessages(conversationId: ConversationId): Promise<ConversationMessage[]> {
    return db.transaction(
      "r",
      db.ai_conversation_messages,
      db.ai_message_images,
      async () => {
        const record = await db.ai_conversation_messages.get(conversationId)
        if (!record) return []
        const rows = await conversationPayloads(conversationId).toArray()
        const payloadsByMessage = new Map(
          rows.map(({ conversationId: _, messageId, ...payloads }) => [
            messageId,
            payloads,
          ]),
        )
        return decompressMessages(record.data).map((transcript) => {
          const payloads = payloadsByMessage.get(transcript.id) ?? null
          const message = payloads
            ? joinMessagePayloads(transcript, payloads)
            : transcript
          // A transcript an earlier build saved can hold payloads; the next
          // save moves them out.
          if (splitMessagePayloads(transcript).payloads === null) {
            splitMessages.set(message, { transcript, payloads })
            if (payloads) storedPayloads.set(message, conversationId)
          }
          return message
        })
      },
    )
  },

  saveMeta: (meta: ConversationMeta) => db.ai_conversations.put(meta),

  // Overlapping notebook creations can both see an unbound chat in React.
  // Check the saved binding in the same transaction that sets it.
  bindConversationToNotebook: (
    conversationId: ConversationId,
    notebookBufferId: number,
  ) =>
    db.transaction("rw", db.ai_conversations, async () => {
      const meta = await db.ai_conversations.get(conversationId)
      if (!meta || meta.notebookBufferId !== undefined) return
      await db.ai_conversations.update(conversationId, { notebookBufferId })
    }),

  async saveMessages(
    conversationId: ConversationId,
    messages: ConversationMessage[],
    options?: {
      basedOn?: ConversationMessage[]
      updatedAt?: number
      pendingSQL?: PendingCurrentSQL
      suggestionSQL?: SuggestionSQL & { messageId: string }
      onMetaCommitted?: (
        meta: ConversationMeta,
        previousRevision?: string,
      ) => void
    },
  ): Promise<ConversationMessage[] | "unchanged" | "deleted"> {
    if (
      !options?.pendingSQL &&
      !options?.suggestionSQL &&
      savedTranscripts.get(messages)?.conversationId === conversationId
    )
      return "unchanged"
    const revision = crypto.randomUUID()
    const base = options?.basedOn
    const { messageId, apply, resolveCurrentSQL, ...sql } =
      options?.suggestionSQL ?? {}
    const result = await db.transaction(
      "rw",
      [
        db.ai_conversations,
        db.ai_conversation_messages,
        db.ai_message_images,
        // An Accept can save the editor buffer or add a tab.
        ...(apply ? [db.buffers] : []),
      ],
      async () => {
        // Check before replacing either the transcript or any of its side rows.
        const meta = await db.ai_conversations.get(conversationId)
        if (!meta) return
        const previousRevision = meta.messagesRevision
        let next = messages
        let saved = base
        if (
          base &&
          savedTranscripts.get(base)?.revision !== meta.messagesRevision
        ) {
          saved = await aiConversationStore.getMessages(conversationId)
          next = mergeMessages(base, messages, saved, messageId)
          if (next === saved && !options?.suggestionSQL) {
            const metaPatch: Partial<ConversationMeta> =
              shouldApplyPendingCurrentSQL(next, options?.pendingSQL) &&
              (meta.currentSQL !== options.pendingSQL.currentSQL ||
                meta.currentSQLReadAccess !==
                  options.pendingSQL.currentSQLReadAccess ||
                meta.currentSQLSchemaAccess !==
                  options.pendingSQL.currentSQLSchemaAccess)
                ? {
                    currentSQL: options.pendingSQL.currentSQL,
                    currentSQLReadAccess:
                      options.pendingSQL.currentSQLReadAccess,
                    currentSQLSchemaAccess:
                      options.pendingSQL.currentSQLSchemaAccess,
                  }
                : {}
            if (Object.keys(metaPatch).length > 0) {
              await db.ai_conversations.update(conversationId, metaPatch)
            }
            return {
              next,
              toMark: [],
              revision: meta.messagesRevision,
              committedMeta: applyConversationMetaPatch(meta, metaPatch),
              previousRevision,
            }
          }
        }
        const pendingSQLPatch =
          !options?.suggestionSQL &&
          shouldApplyPendingCurrentSQL(next, options?.pendingSQL)
            ? {
                currentSQL: options.pendingSQL.currentSQL,
                currentSQLReadAccess: options.pendingSQL.currentSQLReadAccess,
                currentSQLSchemaAccess:
                  options.pendingSQL.currentSQLSchemaAccess,
              }
            : undefined
        const removalPatch =
          saved && resolveCurrentSQLAfterRemoval(meta, saved, next)
        // Another tab can accept a query just before this save.
        const { queryText: acceptedSQL } = getQueryInfoFromKey(meta.queryKey)
        const suggestion =
          pendingSQLPatch &&
          next.find(({ id }) => id === options?.pendingSQL?.messageId)
        if (
          suggestion?.previousSQL !== undefined &&
          suggestion.previousSQL !== acceptedSQL
        )
          next = next.map((message) =>
            message === suggestion
              ? withReplacedQueries(message, { ...meta, ...removalPatch })
              : message,
          )
        // Stage the transcript first. Only its winning writer may edit; a
        // refused edit aborts the transaction, leaving the suggestion pending.
        const toMark = await putMessages(conversationId, next, saved)
        const target = await apply?.()
        if (target === null) throw new SuggestionNotApplied()
        const metaUpdates: Partial<ConversationMeta> = {
          ...sql,
          ...(resolveCurrentSQL
            ? resolveCurrentSQL(meta, next)
            : (pendingSQLPatch ?? removalPatch)),
          ...target,
          hasMessages: next.length > 0,
          messagesRevision: revision,
          ...(options?.updatedAt !== undefined && {
            updatedAt: options.updatedAt,
          }),
        }
        await db.ai_conversations.update(conversationId, metaUpdates)
        return {
          next,
          toMark,
          revision,
          committedMeta: applyConversationMetaPatch(meta, metaUpdates),
          previousRevision,
        }
      },
    )
    if (!result) return "deleted"
    markPayloadsStored(conversationId, result.toMark)
    savedTranscripts.set(result.next, {
      conversationId,
      revision: result.revision,
    })
    options?.onMetaCommitted?.(result.committedMeta, result.previousRevision)
    return result.next
  },

  // Publish a draft and its first question together. Template close shares
  // this transaction's tables: either the notebook exists, or nothing is sent.
  async saveFirstMessage(
    conversationId: ConversationId,
    first: [ConversationMessage],
    draft?: ConversationMeta,
  ): Promise<boolean> {
    const revision = crypto.randomUUID()
    const toMark = await db.transaction(
      "rw",
      db.buffers,
      db.ai_conversations,
      db.ai_conversation_messages,
      db.ai_message_images,
      async () => {
        const meta = draft ?? (await db.ai_conversations.get(conversationId))
        if (!meta || meta.id !== conversationId || meta.hasMessages) return null
        if (
          meta.notebookBufferId !== undefined &&
          !(await db.buffers.get(meta.notebookBufferId))
        ) {
          throw new DeletedNotebookError()
        }
        const published = {
          ...meta,
          ...mergeLocalAgentAccess(meta, [first]),
          updatedAt: first[0].timestamp,
          hasMessages: true,
          messagesRevision: revision,
        }
        if (draft) await db.ai_conversations.add(published)
        else await db.ai_conversations.put(published)
        return putMessages(conversationId, first)
      },
    )
    if (!toMark) return false
    markPayloadsStored(conversationId, toMark)
    savedTranscripts.set(first, { conversationId, revision })
    return true
  },

  async saveConversation(conversation: AIConversation) {
    const { messages, ...rest } = conversation
    const toMark = await db.transaction(
      "rw",
      db.ai_conversations,
      db.ai_conversation_messages,
      db.ai_message_images,
      async () => {
        const existing = await db.ai_conversations.get(conversation.id)
        const meta: ConversationMeta = {
          ...rest,
          ...mergeLocalAgentAccess(rest, [messages], existing),
          messagesRevision: crypto.randomUUID(),
          hasMessages: messages.length > 0,
        }
        await db.ai_conversations.put(meta)
        return putMessages(conversation.id, messages)
      },
    )
    markPayloadsStored(conversation.id, toMark)
  },

  // Older consoles published the metadata before a first send. A different
  // tab can still send from that draft while this drawer is closing.
  discardLegacyDraft: (id: ConversationId) =>
    db.transaction(
      "rw",
      db.ai_conversations,
      db.ai_conversation_messages,
      async () => {
        const meta = await db.ai_conversations.get(id)
        if (
          meta?.hasMessages === false &&
          !(await db.ai_conversation_messages.get(id))
        )
          await db.ai_conversations.delete(id)
      },
    ),

  deleteConversation: (conversationId: ConversationId) =>
    db.transaction(
      "rw",
      db.ai_conversations,
      db.ai_conversation_messages,
      db.ai_message_images,
      async () => {
        await db.ai_conversations.delete(conversationId)
        await db.ai_conversation_messages.delete(conversationId)
        await conversationPayloads(conversationId).delete()
      },
    ),

  updateMeta: (
    conversationId: ConversationId,
    updates: Partial<ConversationMeta>,
  ) => db.ai_conversations.update(conversationId, updates),
}
