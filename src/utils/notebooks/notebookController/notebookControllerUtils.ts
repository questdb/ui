import type { NotebookViewState } from "../../../store/notebook"
import { NotebookToolError } from "../notebookToolError"
import { enqueueBufferTask } from "../notebookBufferQueue"
import {
  cancelPendingSearchPublish,
  readNotebookView,
} from "../notebookDexieView"
import { cancelHeadlessBufferRuns } from "../notebookHeadlessRun"
import { forgetBufferSeq } from "../notebookAIBridge"
import { pinNotebookSnapshots } from "../../../store/notebookResults"
import { clearNotebookUndoHistory } from "../../../scenes/Editor/Notebook/undo/notebookUndoHistory"
import type {
  NotebookEndReason,
  NotebookRemovalReason,
  RunCancelReason,
} from "../../../scenes/Editor/Notebook/runCancellation"
import type { NotebookController } from "./notebookController"
import {
  claimLive,
  claimMounting,
  forgetBufferOwnership,
  getMountEpoch,
  releaseBufferEpoch,
  releaseLive,
  releaseMounting,
  __resetBufferOwnershipForTests,
  type NotebookOpener,
} from "./bufferOwnership"

export { getBufferMode, isBufferClaimed } from "./bufferOwnership"

type Waiter = {
  resolve: (c: NotebookController) => void
  reject: (e: Error) => void
  timer: ReturnType<typeof setTimeout>
  // Removes any AbortSignal listener attached when the waiter was created.
  // Called on resolve / timeout / abort so we never leak listeners.
  cleanup?: () => void
}

const controllers = new Map<number, NotebookController>()
const waiters = new Map<number, Waiter[]>()

// What ended a buffer's open notebook: its tab's removal, or an agent's switch
// to another tab. Noted before the console switches away from the tab; the
// switch unmounts the open notebook, whose teardown stops the runs still in
// flight with this reason instead of "the user left". Kept until the buffer
// is mounted again (a restored or reopened tab): the teardown runs in React's
// passive cleanup, which can come after the removal's own bookkeeping
// (forgetBuffer, releaseArchivedBuffer).
const notebookEnds = new Map<number, NotebookEndReason>()

export const noteNotebookRemoval = (
  bufferId: number,
  reason: NotebookRemovalReason,
): void => {
  notebookEnds.set(bufferId, reason)
}

// An agent's activate_tab or activate_notebook switching away from the open
// notebook. A removal noted already says more and is kept.
export const noteAgentSwitchedAway = (bufferId: number): void => {
  if (!notebookEnds.has(bufferId)) notebookEnds.set(bufferId, "agent_switched")
}

// Why the open notebook's runs stop when it unmounts.
export const openNotebookEndReason = (bufferId: number): RunCancelReason =>
  notebookEnds.get(bufferId) ?? "notebook_left"

// The latest tab switch: the tab it brings on screen and who made it (the
// agent's activate_tab or activate_notebook, or its archive_tab or delete_tab
// of the active tab; or the user). Noted by every switch before it renders;
// the mount it causes reads it once, so that a background run of the notebook
// names the agent for its own opening.
let latestOpening: { bufferId: number; opener: NotebookOpener } | null = null

export const noteNotebookOpening = (
  bufferId: number,
  opener: NotebookOpener,
): void => {
  latestOpening = { bufferId, opener }
}

const takeOpener = (bufferId: number): NotebookOpener => {
  if (latestOpening?.bufferId !== bufferId) return "user"
  const { opener } = latestOpening
  latestOpening = null
  return opener
}

// The snapshot pin a mount holds from claim until it either hands off to the
// mounted provider or is abandoned. Keyed by buffer so every exit path releases
// the exact pin, and idempotent so an archive that races the passive-effect
// cleanup can't leave the buffer permanently exempt from pruning.
const mountPinReleases = new Map<number, () => void>()

const releaseMountPin = (bufferId: number): void => {
  const release = mountPinReleases.get(bufferId)
  if (!release) return
  mountPinReleases.delete(bufferId)
  release()
}

// The open notebook let go of an op before the op changed anything: its claim
// was released without a controller, or it was left while an edit waited for
// its variables' values or for earlier writes. withBoundNotebook catches it and
// serves the op again, so never throw it for an edit that can have been stored.
export class MountClaimReleasedError extends NotebookToolError {
  constructor(bufferId: number) {
    super(
      "activation_failed",
      `Notebook ${bufferId} closed before it could serve this call. Retry this tool.`,
    )
  }
}

const rejectWaiters = (bufferId: number, error: Error): void => {
  const pending = waiters.get(bufferId)
  if (!pending) return
  waiters.delete(bufferId)
  for (const w of pending) {
    clearTimeout(w.timer)
    w.cleanup?.()
    w.reject(error)
  }
}

// Claims the buffer for the live side SYNCHRONOUSLY, then reads the mount seed
// through the buffer's queue — FIFO guarantees the seed contains every agent
// write committed before the claim, and the claim reroutes every later agent op
// to `waitForController`. Resolves the typed NotebookToolError (and releases the
// claim) when the buffer is gone, archived, or not a notebook, so the mount UI
// can show its reason; rejects on a real read failure so the caller can offer a
// retry instead of a silently blank notebook.
export const beginNotebookMount = async (
  bufferId: number,
): Promise<NotebookViewState | NotebookToolError> => {
  notebookEnds.delete(bufferId)
  const epoch = claimMounting(bufferId, takeOpener(bufferId))
  releaseMountPin(bufferId)
  mountPinReleases.set(bufferId, pinNotebookSnapshots(bufferId))
  try {
    return await enqueueBufferTask(bufferId, () => readNotebookView(bufferId))
  } catch (error) {
    // Only cancel if no newer mount attempt superseded this one.
    if (getMountEpoch(bufferId) === epoch) {
      cancelNotebookMount(bufferId)
    }
    if (error instanceof NotebookToolError) return error
    throw error
  }
}

// Releases a claim that never became a mounted provider (tab switched away
// before the seed resolved). A no-op once registerController has set the buffer live.
export const cancelNotebookMount = (bufferId: number): void => {
  releaseMountPin(bufferId)
  if (releaseMounting(bufferId)) {
    rejectWaiters(bufferId, new MountClaimReleasedError(bufferId))
  }
}

export const forgetBuffer = (bufferId: number): void => {
  clearNotebookUndoHistory(bufferId)
  releaseMountPin(bufferId)
  forgetBufferSeq(bufferId)
  forgetBufferOwnership(bufferId)
  rejectWaiters(bufferId, new MountClaimReleasedError(bufferId))
  cancelPendingSearchPublish(bufferId)
  cancelHeadlessBufferRuns(bufferId, "notebook_deleted")
}

export const releaseArchivedBuffer = (bufferId: number): void => {
  clearNotebookUndoHistory(bufferId)
  releaseMountPin(bufferId)
  releaseBufferEpoch(bufferId)
  rejectWaiters(bufferId, new MountClaimReleasedError(bufferId))
  cancelPendingSearchPublish(bufferId)
  cancelHeadlessBufferRuns(bufferId, "notebook_archived")
}

export const registerController = (controller: NotebookController): void => {
  controllers.set(controller.bufferId, controller)
  claimLive(controller.bufferId)
  // The mounted provider now holds its own pin, so drop the mount bridge's.
  releaseMountPin(controller.bufferId)
  const pending = waiters.get(controller.bufferId)
  if (pending && pending.length > 0) {
    for (const w of pending) {
      clearTimeout(w.timer)
      w.cleanup?.()
      w.resolve(controller)
    }
    waiters.delete(controller.bufferId)
  }
}

export const unregisterController = (bufferId: number): void => {
  controllers.delete(bufferId)
  if (releaseLive(bufferId)) {
    rejectWaiters(bufferId, new MountClaimReleasedError(bufferId))
  }
}

export const getController = (
  bufferId: number,
): NotebookController | undefined => controllers.get(bufferId)

export const waitForController = (
  bufferId: number,
  timeoutMs = 3000,
  signal?: AbortSignal,
): Promise<NotebookController> => {
  const existing = controllers.get(bufferId)
  if (existing) return Promise.resolve(existing)
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"))
  }
  return new Promise<NotebookController>((resolve, reject) => {
    const removeFromWaiters = () => {
      const list = waiters.get(bufferId)
      if (!list) return
      const filtered = list.filter((w) => w.timer !== timer)
      if (filtered.length === 0) waiters.delete(bufferId)
      else waiters.set(bufferId, filtered)
    }
    const onAbort = () => {
      clearTimeout(timer)
      removeFromWaiters()
      reject(new DOMException("Aborted", "AbortError"))
    }
    const cleanup = signal
      ? () => signal.removeEventListener("abort", onAbort)
      : undefined
    const timer = setTimeout(() => {
      cleanup?.()
      removeFromWaiters()
      reject(
        new NotebookToolError(
          "activation_failed",
          `Notebook ${bufferId} did not finish mounting within ${timeoutMs}ms. Retry this tool.`,
        ),
      )
    }, timeoutMs)
    signal?.addEventListener("abort", onAbort, { once: true })
    const list = waiters.get(bufferId) ?? []
    list.push({ resolve, reject, timer, cleanup })
    waiters.set(bufferId, list)
  })
}

// Test-only reset. Clears the registry / mount-claim slots so vitest runs start
// clean; the coordination slots are cleared by __resetNotebookAIBridgeForTests.
export const __resetNotebookControllerForTests = (): void => {
  for (const [, list] of waiters) {
    for (const w of list) {
      clearTimeout(w.timer)
      w.cleanup?.()
      w.reject(new Error("Controller reset"))
    }
  }
  for (const release of mountPinReleases.values()) release()
  mountPinReleases.clear()
  controllers.clear()
  waiters.clear()
  notebookEnds.clear()
  latestOpening = null
  __resetBufferOwnershipForTests()
}
