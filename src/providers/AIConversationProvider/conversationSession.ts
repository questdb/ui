import { toast } from "../../components/Toast"
import type { ConversationMeta } from "../../store/db"
import {
  aiConversationStore,
  applyConversationMetaPatch,
  diffLocalAgentAccess,
  hasLocalAgentAccessFlags,
  mergeLocalAgentAccess,
  mergeMessages,
  MessageConflictError,
  metaHasLocalAgentAccess,
  pickLocalAgentAccess,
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

export type CommitResult =
  | "saved"
  | "unchanged"
  | "deleted"
  | "notApplied"
  | "conflict"
  | "storageError"

// One loaded transcript per chat per drawer. Switching evicts a session only
// after its queue has drained. Stop releases the turn as soon as its final
// write is queued; a late completion cannot release a newer turn.
export class ConversationSession {
  private base: ConversationMessage[]
  private queue: Promise<void> = Promise.resolve()
  private turn: { abort: () => void } | null = null
  private deleted = false
  private localAgentAccess: LocalAgentAccessMeta
  private persistedLocalAgentAccess: LocalAgentAccessMeta
  private savingLocalAgentAccess: LocalAgentAccessMeta = {}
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
    this.persistedLocalAgentAccess = pickLocalAgentAccess(initialMeta)
  }

  setPendingCurrentSQL(pendingSQL: PendingCurrentSQL | undefined) {
    if (this.deleted) return
    this._pendingCurrentSQL = pendingSQL
    this.callbacks?.onPendingSQLChange?.(pendingSQL)
  }

  hasLocalAgentAccess(permission: "readAccess" | "schemaAccess"): boolean {
    return metaHasLocalAgentAccess(this.localAgentAccess, permission)
  }

  unpersistedLocalAgentAccess(): LocalAgentAccessMeta {
    return diffLocalAgentAccess(
      this.persistedLocalAgentAccess,
      this.localAgentAccess,
    )
  }

  claimLocalAgentAccessForPersist(): LocalAgentAccessMeta {
    const patch = diffLocalAgentAccess(
      mergeLocalAgentAccess(
        this.persistedLocalAgentAccess,
        [],
        this.savingLocalAgentAccess,
      ),
      this.localAgentAccess,
    )
    if (hasLocalAgentAccessFlags(patch)) {
      this.savingLocalAgentAccess = mergeLocalAgentAccess(
        this.savingLocalAgentAccess,
        [],
        patch,
      )
    }
    return patch
  }

  finishLocalAgentAccessPersist(patch: LocalAgentAccessMeta, saved: boolean) {
    if (saved) {
      this.persistedLocalAgentAccess = mergeLocalAgentAccess(
        this.persistedLocalAgentAccess,
        [],
        patch,
      )
    }
    if (patch.localAgentHadReadAccess) {
      delete this.savingLocalAgentAccess.localAgentHadReadAccess
    }
    if (patch.localAgentHadSchemaAccess) {
      delete this.savingLocalAgentAccess.localAgentHadSchemaAccess
    }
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

  // The other tab wins a conflict: show its version. A running turn still
  // holds its transcript; its final save reloads.
  private async reloadSaved() {
    if (this.busy) return
    let saved = this.base
    try {
      const latest = await aiConversationStore.openSnapshot(this.id, this.base)
      if (!latest) return this.invalidate()
      this.persistedLocalAgentAccess = mergeLocalAgentAccess(
        this.persistedLocalAgentAccess,
        [],
        latest.meta,
      )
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
        if (draft) {
          this.localAgentAccess = mergeLocalAgentAccess(
            this.localAgentAccess,
            [],
            draft,
          )
          return draft
        }
        const latest = await aiConversationStore.openSnapshot(
          this.id,
          this.base,
        )
        if (!latest) {
          this.invalidate()
          return null
        }
        this.persistedLocalAgentAccess = mergeLocalAgentAccess(
          this.persistedLocalAgentAccess,
          [],
          latest.meta,
        )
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

  saveFirst(message: ConversationMessage, draft?: ConversationMeta) {
    return this.enqueue(async () => {
      if (this.deleted || this.messages.length) return false
      const first: [ConversationMessage] = [message]
      try {
        if (
          !(await aiConversationStore.saveFirstMessage(this.id, first, draft))
        ) {
          toast.error("The conversation changed. Reopen it before sending.")
          return false
        }
        const savedAccess = mergeLocalAgentAccess(draft, [first])
        this.localAgentAccess = mergeLocalAgentAccess(
          this.localAgentAccess,
          [],
          savedAccess,
        )
        this.persistedLocalAgentAccess = mergeLocalAgentAccess(
          this.persistedLocalAgentAccess,
          [],
          savedAccess,
        )
        this.base = first
        return !this.deleted
      } catch {
        toast.error("Failed to save conversation")
        return false
      }
    })
  }

  commit(
    updateTimestamp: boolean,
    decision?: SuggestionDecision,
  ): Promise<CommitResult> {
    return this.enqueue(async (): Promise<CommitResult> => {
      if (this.deleted) return "deleted"
      const local = this.messages
      const basedOn = this.base
      const accessPatch = this.unpersistedLocalAgentAccess()
      const hasAccessPatch = hasLocalAgentAccessFlags(accessPatch)
      const pendingSQL = this._pendingCurrentSQL
      if (local === basedOn && !local.length && !hasAccessPatch && !pendingSQL)
        return "unchanged"
      try {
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
            messages === basedOn && !hasAccessPatch && !pendingSQL
              ? undefined
              : {
                  basedOn,
                  ...(updateTimestamp && { updatedAt: Date.now() }),
                  ...(hasAccessPatch && { localAgentAccess: accessPatch }),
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
        if (hasAccessPatch) {
          this.persistedLocalAgentAccess = mergeLocalAgentAccess(
            this.persistedLocalAgentAccess,
            [],
            accessPatch,
          )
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
              ? "Browser storage is full. The latest changes in this chat could not be saved."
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
        await this.reloadSaved()
        return "conflict"
      }
    })
  }
}
