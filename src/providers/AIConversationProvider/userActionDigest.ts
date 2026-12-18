import type { UserActionEvent } from "../../utils/notebooks/notebookAIBridge"
import type { TabChange, UserActionDigest } from "./types"

// Whether a chat hears about a user action. Closing or deleting a tab concerns
// the whole workspace, of which every chat sees the tab list, so it reaches
// every chat; cell-level edits only reach the chat bound to that notebook.
export const routesUserAction = (
  conversation: { notebookBufferId?: number },
  evt: UserActionEvent,
): boolean =>
  evt.kind === "user_archived_tab" ||
  evt.kind === "user_deleted_tab" ||
  conversation.notebookBufferId === evt.bufferId

export const createEmptyDigest = (): UserActionDigest => ({
  added: new Set(),
  deleted: new Set(),
  edited: new Set(),
  ran: new Map(),
  tabChanges: [],
})

const recordTabChange = (digest: UserActionDigest, change: TabChange) => {
  digest.tabChanges = [
    ...digest.tabChanges.filter((c) => c.bufferId !== change.bufferId),
    change,
  ]
}

// Coalesces user-action events into the digest. Notes:
// - delete after add in same digest cancels both (add wins → erased).
// - add after delete is an undo that brought the cell back with its id. The
//   delete dropped the cell's edits and runs, so it counts as edited.
// - edit on an added cell folds into the creation (no-op).
// - move/duplicate/cell-mode/grid-layout aren't tracked here; they ride on the snapshot.
export const applyUserActionToDigest = (
  digest: UserActionDigest,
  evt: UserActionEvent,
): UserActionDigest => {
  switch (evt.kind) {
    case "user_added_cell":
      if (digest.deleted.has(evt.cellId)) {
        digest.deleted.delete(evt.cellId)
        digest.edited.add(evt.cellId)
      } else {
        digest.added.add(evt.cellId)
      }
      return digest
    case "user_deleted_cell":
      if (digest.added.has(evt.cellId)) {
        digest.added.delete(evt.cellId)
      } else {
        digest.deleted.add(evt.cellId)
      }
      digest.edited.delete(evt.cellId)
      digest.ran.delete(evt.cellId)
      return digest
    case "user_updated_cell":
      if (!digest.added.has(evt.cellId)) {
        digest.edited.add(evt.cellId)
      }
      return digest
    case "user_ran_cell":
      digest.ran.set(evt.cellId, evt.status)
      return digest
    case "user_changed_layout_mode":
      digest.layoutModeTo = evt.mode
      return digest
    case "user_changed_autorefresh_default":
      digest.autoRefreshDefaultTo = evt.value
      return digest
    case "user_archived_tab":
      recordTabChange(digest, {
        bufferId: evt.bufferId,
        kind: evt.tabKind,
        label: evt.label,
        status: "closed",
      })
      return digest
    case "user_deleted_tab":
      recordTabChange(digest, {
        bufferId: evt.bufferId,
        kind: evt.tabKind,
        label: evt.label,
        status: "deleted",
      })
      return digest
    default:
      return digest
  }
}

export type UserActionDigestCapture = {
  digest: UserActionDigest
  // finish(true) counts the captured actions as told, also after
  // finish(false): the agent may still run a prompt it was sent, such as one
  // the user stopped, after the turn settled locally. A later capture that
  // was told carried these actions too, which makes this a no-op.
  finish: (sent: boolean) => void
  // Resolves once every capture taken before this one has finished; absent
  // when none was open. Until then an earlier prompt, such as one the user
  // stopped, may still be told these actions: a prompt sent after it
  // captures again to tell only the rest.
  earlierFinished?: Promise<void>
}

// The user's actions one agent has not been told of yet.
export type UserActionDigestSource = {
  capture: () => UserActionDigestCapture | undefined
}

// Reads the actions without counting them as told.
export const peekUserActionDigest = (
  source: UserActionDigestSource,
): UserActionDigest | null => {
  const capture = source.capture()
  capture?.finish(false)
  return capture?.digest ?? null
}

const copyDigest = (digest: UserActionDigest): UserActionDigest => ({
  ...digest,
  added: new Set(digest.added),
  deleted: new Set(digest.deleted),
  edited: new Set(digest.edited),
  ran: new Map(digest.ran),
})

export const isEmptyDigest = (d: UserActionDigest): boolean =>
  d.added.size === 0 &&
  d.deleted.size === 0 &&
  d.edited.size === 0 &&
  d.ran.size === 0 &&
  d.layoutModeTo === undefined &&
  d.autoRefreshDefaultTo === undefined &&
  d.tabChanges.length === 0

type TrackedCapture = {
  // The actions made since the capture.
  suffix: UserActionDigest
  // Until finish: later captures wait for it (earlierFinished).
  open: boolean
  finished: Promise<void>
  close: () => void
}

export const createUserActionDigestState = () => {
  let pending = createEmptyDigest()
  // Captures taken since the last one that was told, oldest first, which
  // may still be told. Several can be open: the tool results of one turn, or
  // a stopped prompt the agent may still run while the next prompt captures.
  let tracked: TrackedCapture[] = []

  return {
    peek: (): UserActionDigest => pending,
    apply(event: UserActionEvent) {
      applyUserActionToDigest(pending, event)
      for (const { suffix } of tracked) applyUserActionToDigest(suffix, event)
    },
    capture(): UserActionDigestCapture | undefined {
      if (isEmptyDigest(pending)) return undefined
      const earlier = tracked.filter(({ open }) => open)
      const earlierFinished =
        earlier.length > 0
          ? Promise.all(earlier.map(({ finished }) => finished)).then(
              () => undefined,
            )
          : undefined
      let resolve = () => {}
      const entry: TrackedCapture = {
        suffix: createEmptyDigest(),
        open: true,
        finished: new Promise<void>((done) => {
          resolve = done
        }),
        close: () => {
          entry.open = false
          resolve()
        },
      }
      tracked.push(entry)
      return {
        digest: copyDigest(pending),
        earlierFinished,
        finish(sent) {
          const at = tracked.indexOf(entry)
          // Told already, or a later capture was told: it carried this
          // capture's actions too.
          if (at < 0) return
          if (!sent) return entry.close()
          pending = entry.suffix
          for (const capture of tracked.slice(0, at + 1)) capture.close()
          tracked = tracked.slice(at + 1)
        },
      }
    },
  }
}
