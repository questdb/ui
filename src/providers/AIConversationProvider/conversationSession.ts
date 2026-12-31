import { toast } from "../../components/Toast"
import type { ConversationMeta } from "../../store/db"
import {
  aiConversationStore,
  applyConversationMetaPatch,
  DeletedNotebookError,
  mergeLocalAgentAccess,
  mergeMessages,
  MessageConflictError,
  metaHasLocalAgentAccess,
  resolveCurrentSQLAfterRemoval,
  shouldApplyPendingCurrentSQL,
  SuggestionNotApplied,
  type LocalAgentAccessMeta,
  type PendingCurrentSQL,
  type SuggestionSQL,
} from "../../store/aiConversations"
import { withoutCompaction } from "./utils"
import type { ConversationId, ConversationMessage } from "./types"

export type SuggestionDecision = {
  suggestion: ConversationMessage
  field: "isAccepted" | "isRejected"
  note: string
  sql: SuggestionSQL
  showNewTab?: () => Promise<void>
}

export const findUnchangedSuggestion = (
  messages: ConversationMessage[],
  suggestion: ConversationMessage,
) =>
  messages.find(
    (m) =>
      m.id === suggestion.id &&
      m.sql === suggestion.sql &&
      m.isAccepted === suggestion.isAccepted &&
      m.isRejected === suggestion.isRejected,
  )

const CHANGED_IN_ANOTHER_TAB =
  "This chat was changed in another tab. Showing its latest saved version."

// Dexie reports a quota abort as an AbortError around the DOMException.
const isStorageFull = (error: unknown) => {
  const { name, inner } = (error ?? {}) as {
    name?: unknown
    inner?: { name?: unknown }
  }
  return name === "QuotaExceededError" || inner?.name === "QuotaExceededError"
}

const STORAGE_FULL =
  "Browser storage is full. The latest changes in this chat could not be saved."

export type CommitResult =
  | "saved"
  | "unchanged"
  | "deleted"
  | "notApplied"
  | "conflict"
  | "storageError"

export type SaveBeforeSendResult = "saved" | "failed" | "notebookDeleted"

// One loaded transcript per chat per drawer. Switching evicts a session only
// after its queue has drained. Stop releases the turn as soon as its final
// write is queued; a late completion cannot release a newer turn.
export class ConversationSession {
  private base: ConversationMessage[]
  private queue: Promise<void> = Promise.resolve()
  private turn: { abort: () => void } | null = null
  private deleted = false
  private localAgentAccess: LocalAgentAccessMeta
  private _pendingCurrentSQL: PendingCurrentSQL | undefined
  private _contentRevision = 0
  owner = Symbol()

  get contentRevision() {
    return this._contentRevision
  }

  revokeDispatch() {
    this.owner = Symbol()
  }

  constructor(
    readonly id: ConversationId,
    public messages: ConversationMessage[],
    private readonly publish: (messages: ConversationMessage[]) => void,
    initialMeta?: LocalAgentAccessMeta,
    private readonly callbacks?: {
      onPendingSQLChange?: (pendingSQL: PendingCurrentSQL | undefined) => void
      onMetaCommitted?: (
        meta: ConversationMeta,
        previousRevision?: string,
      ) => void
    },
  ) {
    this.base = messages
    this.localAgentAccess = mergeLocalAgentAccess(initialMeta, [messages])
  }

  // Until the reply of a Retry is saved, the saved chat keeps the one it
  // replaces, and the current query that came with it.
  shownMeta(meta: ConversationMeta): ConversationMeta {
    return {
      ...meta,
      ...resolveCurrentSQLAfterRemoval(meta, this.base, this.messages),
    }
  }

  setPendingCurrentSQL(pendingSQL: PendingCurrentSQL | undefined) {
    if (this.deleted) return
    this._pendingCurrentSQL = pendingSQL
    this.callbacks?.onPendingSQLChange?.(pendingSQL)
  }

  hasLocalAgentAccess(permission: "readAccess" | "schemaAccess"): boolean {
    return metaHasLocalAgentAccess(this.localAgentAccess, permission)
  }

  // Access only ever goes from unset to true, so saving it again is harmless
  // and writes nothing once it is stored. It is saved before the transcript, on
  // its own: neither a conflict nor a refused edit can roll it back.
  private async saveLocalAgentAccess(access = this.localAgentAccess) {
    if (access.localAgentHadReadAccess || access.localAgentHadSchemaAccess)
      await aiConversationStore.updateMeta(this.id, access)
  }

  get dirty() {
    return (
      !this.deleted &&
      (this.messages !== this.base || this._pendingCurrentSQL !== undefined)
    )
  }

  get busy() {
    return this.turn !== null
  }

  invalidate() {
    this.deleted = true
    if (this._pendingCurrentSQL !== undefined) {
      this._pendingCurrentSQL = undefined
      this.callbacks?.onPendingSQLChange?.(undefined)
    }
    const turn = this.turn
    this.turn = null
    turn?.abort()
  }

  edit(
    update: (messages: ConversationMessage[]) => ConversationMessage[],
    options?: { metadataOnly?: boolean },
  ) {
    if (this.deleted) return
    const next = update(this.messages)
    if (next === this.messages) return
    this.localAgentAccess = mergeLocalAgentAccess(this.localAgentAccess, [
      this.messages,
      next,
    ])
    this.messages = next
    if (
      this._pendingCurrentSQL &&
      !shouldApplyPendingCurrentSQL(next, this._pendingCurrentSQL)
    ) {
      this._pendingCurrentSQL = undefined
      this.callbacks?.onPendingSQLChange?.(undefined)
    }
    if (!options?.metadataOnly) this._contentRevision += 1
    this.publish(next)
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work)
    this.queue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  private rebase(from: ConversationMessage[], saved: ConversationMessage[]) {
    if (saved !== from) {
      this.edit((current) =>
        current === from ? saved : mergeMessages(from, current, saved),
      )
    }
    this.base = saved
  }

  private showSaved(saved: ConversationMessage[]) {
    if (this._pendingCurrentSQL !== undefined) {
      this._pendingCurrentSQL = undefined
      this.callbacks?.onPendingSQLChange?.(undefined)
    }
    this.edit(() => saved)
    this.base = saved
  }

  // The other tab wins a conflict: show its version. Not while a turn runs,
  // which still holds its transcript: its final save reloads.
  private async reloadSaved() {
    let saved = this.base
    try {
      const latest = await aiConversationStore.openSnapshot(this.id, this.base)
      if (!latest) return this.invalidate()
      this.localAgentAccess = mergeLocalAgentAccess(
        this.localAgentAccess,
        [latest.messages],
        latest.meta,
      )
      saved = latest.messages
    } catch (error) {
      console.error("Failed to load conversation:", error)
    }
    this.showSaved(saved)
  }

  // A live metadata update does not advance the snapshot used by the model.
  // Read both together, after earlier writes (including Stop), and rebase
  // unsaved edits before constructing a prompt or selecting a cached answer.
  async beginTurn(abort: () => void, draft?: ConversationMeta) {
    if (this.busy || this.deleted) return null
    const token = { abort }
    this.turn = token
    const owns = () => this.turn === token
    const release = () => {
      if (owns()) this.turn = null
    }
    try {
      const meta = await this.enqueue(async () => {
        if (draft) return draft
        const latest = await aiConversationStore.openSnapshot(
          this.id,
          this.base,
        )
        if (!latest) {
          this.invalidate()
          return null
        }
        this.localAgentAccess = mergeLocalAgentAccess(
          this.localAgentAccess,
          [latest.messages],
          latest.meta,
        )
        if (owns()) {
          try {
            this.rebase(this.base, latest.messages)
          } catch (error) {
            if (!(error instanceof MessageConflictError)) throw error
            // The other tab wins; the turn continues on its version.
            await this.saveLocalAgentAccess()
            this.showSaved(latest.messages)
            toast.error(CHANGED_IN_ANOTHER_TAB)
          }
        }
        return this._pendingCurrentSQL &&
          shouldApplyPendingCurrentSQL(this.messages, this._pendingCurrentSQL)
          ? applyConversationMetaPatch(latest.meta, {
              currentSQL: this._pendingCurrentSQL.currentSQL,
              currentSQLReadAccess:
                this._pendingCurrentSQL.currentSQLReadAccess,
              currentSQLSchemaAccess:
                this._pendingCurrentSQL.currentSQLSchemaAccess,
            })
          : latest.meta
      })
      if (!meta || !owns()) return null
      return {
        meta,
        messages: this.messages,
        contentRevision: this.contentRevision,
        owns,
        release,
      }
    } catch (error) {
      release()
      console.error("Failed to refresh conversation:", error)
      toast.error("Failed to load conversation")
      return null
    }
  }

  // Every prompt waits for this save, which adds its message to the chat. A
  // reload during the answer keeps what is saved, and only a saved message can
  // hold the mark that an agent has it. A retry's message is only shown: until
  // its answer is saved with it, the saved chat keeps the turn it replaces. An
  // agent also keeps what it reads, so the access is stored before that.
  // Once the message is saved, its turn must run and show it, even if
  // `canSend` holds no longer: the caller would keep a second copy.
  saveBeforeSend(
    message: ConversationMessage,
    {
      draft,
      replaced,
      canSend,
    }: {
      draft?: ConversationMeta
      replaced?: ReadonlySet<string>
      canSend: () => boolean
    },
  ): Promise<SaveBeforeSendResult> {
    return this.enqueue(async (): Promise<SaveBeforeSendResult> => {
      if (this.deleted) return "failed"
      const first: [ConversationMessage] = [message]
      const isNewChat = this.messages.length === 0
      const withMessage = (messages: ConversationMessage[]) => [
        ...messages.filter(({ id }) => !replaced?.has(id)),
        message,
      ]
      try {
        if (isNewChat) {
          if (
            !(await aiConversationStore.saveFirstMessage(this.id, first, draft))
          ) {
            toast.error("The conversation changed. Reopen it before sending.")
            return "failed"
          }
          this.base = first
          this.edit(() => first)
          return this.deleted ? "failed" : "saved"
        }
        await this.saveLocalAgentAccess(
          mergeLocalAgentAccess(this.localAgentAccess, [first]),
        )
        if (this.deleted || !canSend()) return "failed"
        if (replaced) {
          this.edit(withMessage)
          return "saved"
        }
        const shown = this.messages
        const next = withMessage(shown)
        const pendingSQL = this._pendingCurrentSQL
        const saved = await aiConversationStore.saveMessages(this.id, next, {
          basedOn: this.base,
          updatedAt: message.timestamp,
          pendingSQL,
          onMetaCommitted: this.callbacks?.onMetaCommitted,
        })
        if (saved === "deleted") {
          this.invalidate()
          return "failed"
        }
        if (pendingSQL && this._pendingCurrentSQL === pendingSQL)
          this.setPendingCurrentSQL(undefined)
        this.edit((current) =>
          current === shown ? next : withMessage(current),
        )
        this.rebase(next, saved === "unchanged" ? next : saved)
        return this.deleted ? "failed" : "saved"
      } catch (error) {
        if (error instanceof MessageConflictError) {
          toast.error(CHANGED_IN_ANOTHER_TAB)
          await this.reloadSaved()
          return "failed"
        }
        if (error instanceof DeletedNotebookError) {
          toast.error("The notebook no longer exists. Start a new chat.")
          return "notebookDeleted"
        }
        // An API model has nothing to mark. Its turn runs unsaved, and the
        // save at its end reports what it could not store.
        if (
          !isNewChat &&
          message.addressedToLocalAgentSessionId === undefined
        ) {
          this.edit(withMessage)
          return this.deleted ? "failed" : "saved"
        }
        toast.error(
          isStorageFull(error) ? STORAGE_FULL : "Failed to save conversation",
        )
        return "failed"
      }
    })
  }

  // Saves at once that the agent received a message: on the saved transcript,
  // without the running turn, which is saved only when it ends.
  commitMark(mark: (messages: ConversationMessage[]) => ConversationMessage[]) {
    const shown = this.messages
    this.edit(mark, { metadataOnly: true })
    const marked = this.messages
    return this.commit(false, undefined, (saved) =>
      saved === shown ? marked : mark(saved),
    )
  }

  commit(
    updateTimestamp: boolean,
    decision?: SuggestionDecision,
    mark?: (messages: ConversationMessage[]) => ConversationMessage[],
  ): Promise<CommitResult> {
    return this.enqueue(async (): Promise<CommitResult> => {
      if (this.deleted) return "deleted"
      const basedOn = this.base
      const local = mark ? mark(basedOn) : this.messages
      const pendingSQL = mark ? undefined : this._pendingCurrentSQL
      try {
        await this.saveLocalAgentAccess()
        if (local === basedOn && (mark || !local.length) && !pendingSQL)
          return "unchanged"
        // Stage the decision inside the save queue. Neither a concurrent flush
        // nor a failed save can publish the note without its SQL, or vice versa.
        let messages = local
        if (decision) {
          const { suggestion, field, note } = decision
          const target = findUnchangedSuggestion(local, suggestion)
          if (!target) return "notApplied"
          // Applying a rejected suggestion replaces that decision.
          const { isAccepted: _a, isRejected: _r, ...undecided } = target
          messages = local.map((m) =>
            m === target ? { ...undecided, [field]: true } : m,
          )
          if (target.isCompacted) messages = withoutCompaction(messages)
          messages.push({
            id: crypto.randomUUID(),
            role: "user",
            readAccess: target.readAccess,
            schemaAccess: target.schemaAccess,
            content: note,
            timestamp: Date.now(),
            hideFromUI: true,
          })
        }

        let saved: ConversationMessage[] | "unchanged" | "deleted"
        let conflict = false
        try {
          saved = await aiConversationStore.saveMessages(
            this.id,
            messages,
            messages === basedOn && !pendingSQL
              ? undefined
              : {
                  basedOn,
                  ...(updateTimestamp && { updatedAt: Date.now() }),
                  ...(pendingSQL && !decision && { pendingSQL }),
                  ...(decision && {
                    suggestionSQL: {
                      messageId: decision.suggestion.id,
                      ...decision.sql,
                    },
                  }),
                  ...(this.callbacks?.onMetaCommitted && {
                    onMetaCommitted: this.callbacks.onMetaCommitted,
                  }),
                },
          )
        } catch (e) {
          if (decision && e instanceof SuggestionNotApplied) return "notApplied"
          if (!decision || !(e instanceof MessageConflictError)) throw e
          // Metadata is live. Refresh the matching transcript too, without
          // replaying the losing decision or dropping unrelated local edits.
          const latest = await aiConversationStore.openSnapshot(this.id)
          saved = latest?.messages ?? "deleted"
          conflict = true
          toast.error(e.message)
        }
        if (saved === "deleted") {
          this.invalidate()
          return "deleted"
        }
        if (saved === "unchanged") {
          if (pendingSQL && this._pendingCurrentSQL === pendingSQL) {
            this._pendingCurrentSQL = undefined
            this.callbacks?.onPendingSQLChange?.(undefined)
          }
          return "unchanged"
        }
        if (!conflict && pendingSQL && this._pendingCurrentSQL === pendingSQL) {
          this._pendingCurrentSQL = undefined
          this.callbacks?.onPendingSQLChange?.(undefined)
        }
        // Activate only a committed tab, before announcing Accepted. A display
        // failure cannot undo the saved edit or leave the drawer on its old base.
        if (!conflict && decision?.showNewTab) {
          try {
            await decision.showNewTab()
          } catch (error) {
            console.error("Failed to show the new SQL tab:", error)
            toast.error("Failed to show the new SQL tab")
          }
        }
        this.rebase(conflict ? basedOn : local, saved)
        return conflict ? "conflict" : "saved"
      } catch (error) {
        console.error("Failed to persist messages:", error)
        const conflict = error instanceof MessageConflictError
        toast.error(
          conflict
            ? CHANGED_IN_ANOTHER_TAB
            : isStorageFull(error)
              ? STORAGE_FULL
              : "The latest changes in this chat could not be saved.",
        )
        // After any other failure the unsaved messages stay in the open chat,
        // for the user to read and for the next save to store.
        if (!conflict) {
          if (pendingSQL && this._pendingCurrentSQL === pendingSQL) {
            this.callbacks?.onPendingSQLChange?.(undefined)
          }
          return "storageError"
        }
        if (!this.busy) await this.reloadSaved()
        return "conflict"
      }
    })
  }
}
