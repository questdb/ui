import {
  getBufferActionSeq,
  INITIAL_BUFFER_ACTION_SEQ,
} from "./notebookAIBridge"

// A buffer's action seq advances only on user edits (see notebookAIBridge).
// Each dispatcher owns its own read baselines. A local agent chat also loses
// its baseline for a buffer when another chat writes to that buffer.

export class NotebookStateChangedError extends Error {}

type FreshnessVerdict = "fresh" | "not_fetched" | "stale"

export type NotebookFreshness = {
  recordRead: (bufferId: number, seq: number, readAtGeneration?: number) => void
  getReadSeq: (bufferId: number) => number | undefined
  assertFresh: (bufferId: number) => FreshnessVerdict
  generation: () => number
  reset: () => void
}

export const captureReadSeq = (bufferId: number): number =>
  getBufferActionSeq(bufferId)

// Create and duplicate describe only the initial tab. The user can edit it
// before chat binding finishes, and a separate read can already have arrived.
export const recordNotebookCreation = (
  freshness: NotebookFreshness | undefined,
  bufferId: number,
  readAtGeneration?: number,
): void => {
  if (!freshness || freshness.getReadSeq(bufferId) !== undefined) return
  freshness.recordRead(bufferId, INITIAL_BUFFER_ACTION_SEQ, readAtGeneration)
}

export const createNotebookFreshness = (
  seed?: Iterable<readonly [number, number]>,
): NotebookFreshness & { invalidate: (bufferId: number) => void } => {
  const readSeq = new Map<number, number>(seed)
  const invalidatedAt = new Map<number, number>()
  let generation = 0
  let resetAt = 0
  return {
    recordRead: (bufferId, seq, readAtGeneration) => {
      if (
        readAtGeneration !== undefined &&
        readAtGeneration < (invalidatedAt.get(bufferId) ?? resetAt)
      ) {
        return
      }
      readSeq.set(bufferId, seq)
    },
    getReadSeq: (bufferId) => readSeq.get(bufferId),
    assertFresh: (bufferId) => {
      const baseline = readSeq.get(bufferId)
      if (baseline === undefined) return "not_fetched"
      return getBufferActionSeq(bufferId) === baseline ? "fresh" : "stale"
    },
    generation: () => generation,
    invalidate: (bufferId) => {
      // A read already in flight must not restore the dropped baseline.
      readSeq.delete(bufferId)
      invalidatedAt.set(bufferId, ++generation)
    },
    reset: () => {
      readSeq.clear()
      invalidatedAt.clear()
      resetAt = ++generation
    },
  }
}
