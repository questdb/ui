import { toast } from "../../components/Toast"
import type { ConversationMeta } from "../../store/db"
import {
  aiConversationStore,
  mergeMessages,
  MessageConflictError,
  SuggestionNotApplied,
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
  owner = Symbol()

  revokeDispatch() {
    this.owner = Symbol()
  }

  constructor(
    readonly id: ConversationId,
    public messages: ConversationMessage[],
    private readonly publish: (messages: ConversationMessage[]) => void,
  ) {
    this.base = messages
  }

  get dirty() {
    return !this.deleted && this.messages !== this.base
  }

  get busy() {
    return this.turn !== null
  }

  invalidate() {
    this.deleted = true
    const turn = this.turn
    this.turn = null
    turn?.abort()
  }

  edit(update: (messages: ConversationMessage[]) => ConversationMessage[]) {
    if (this.deleted) return
    const next = update(this.messages)
    if (next === this.messages) return
    this.messages = next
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
        return latest.meta
      })
      if (!meta || !owns()) return null
      return { meta, messages: this.messages, owns, release }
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
      if (local === basedOn && !local.length) return "unchanged"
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
            messages === basedOn
              ? undefined
              : {
                  basedOn,
                  ...(updateTimestamp && { updatedAt: Date.now() }),
                  ...(decision && {
                    suggestionSQL: {
                      messageId: decision.suggestion.id,
                      ...decision.sql,
                    },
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
        if (saved === "unchanged") return "unchanged"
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
        if (!conflict) return "storageError"
        await this.reloadSaved()
        return "conflict"
      }
    })
  }
}
