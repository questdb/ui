import {
  getBufferActionSeq,
  INITIAL_BUFFER_ACTION_SEQ,
} from "./notebookAIBridge"

// A buffer's action seq advances only on user edits (see notebookAIBridge).
// Agent edits and resets advance one generation clock shared by every
// dispatcher. A read vouches for a buffer from the generation taken before
// it began, until a writer other than the reader edits that buffer.

// A writer is a local agent chat's conversation, or undefined for an API
// model or an agent in MCP mode. Only a local writer keeps a local chat's
// baseline: API models have their own per-turn reads, even if the user
// switches models in one chat.
let generation = 0
let lastUserGlobalEditAt = 0
const lastEditByWriter = new Map<number, Map<string | undefined, number>>()
const lastGlobalEditByWriter = new Map<string | undefined, number>()

export const notebookGeneration = (): number => generation

export const signalUserGlobalVariablesEdit = (): void => {
  lastUserGlobalEditAt = ++generation
}

export const signalGlobalVariablesMutation = (localWriter?: string): void => {
  lastGlobalEditByWriter.set(localWriter, ++generation)
}

export const signalNotebookMutation = (
  bufferId: number,
  localWriter?: string,
): void => {
  let writers = lastEditByWriter.get(bufferId)
  if (!writers) {
    writers = new Map()
    lastEditByWriter.set(bufferId, writers)
  }
  writers.set(localWriter, ++generation)
}

const editedByOtherSince = (
  bufferId: number,
  reader: string | undefined,
  since: number,
): boolean => {
  for (const [writer, at] of lastEditByWriter.get(bufferId) ?? []) {
    if (writer !== reader && at > since) return true
  }
  for (const [writer, at] of lastGlobalEditByWriter) {
    if (writer !== reader && at > since) return true
  }
  return false
}

export type NotebookMutationBaseline = {
  bufferId: number
  seq: number
  generation: number
  writer: string | undefined
}

export const captureMutationBaseline = (
  bufferId: number,
  writer?: string,
): NotebookMutationBaseline => ({
  bufferId,
  seq: getBufferActionSeq(bufferId),
  generation,
  writer,
})

export const mutationBaselineChange = (
  baseline: NotebookMutationBaseline,
): "user" | "other_writer" | null => {
  if (getBufferActionSeq(baseline.bufferId) !== baseline.seq) {
    return "user"
  }
  if (
    editedByOtherSince(baseline.bufferId, baseline.writer, baseline.generation)
  ) {
    return "other_writer"
  }
  return null
}

export class NotebookStateChangedError extends Error {
  constructor(readonly causeKind: "user" | "other_writer" = "user") {
    super("Notebook state changed")
  }
}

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

// The read baselines of one reader: a local agent chat, an API model's turn,
// or the agent in MCP mode. A read without a generation counts from now.
export const createNotebookFreshness = (
  seed?: Iterable<readonly [number, number]>,
  reader?: string,
): NotebookFreshness => {
  const reads = new Map<number, { seq: number; at: number }>()
  for (const [bufferId, seq] of seed ?? []) {
    reads.set(bufferId, { seq, at: generation })
  }
  let resetAt = 0
  const currentRead = (bufferId: number) => {
    const read = reads.get(bufferId)
    if (read && editedByOtherSince(bufferId, reader, read.at)) {
      reads.delete(bufferId)
      return undefined
    }
    return read
  }
  return {
    recordRead: (bufferId, seq, readAtGeneration = generation) => {
      // A read already in flight must not restore a dropped baseline.
      if (
        readAtGeneration < resetAt ||
        editedByOtherSince(bufferId, reader, readAtGeneration)
      ) {
        return
      }
      reads.set(bufferId, { seq, at: readAtGeneration })
    },
    getReadSeq: (bufferId) => currentRead(bufferId)?.seq,
    assertFresh: (bufferId) => {
      const read = currentRead(bufferId)
      if (read === undefined) return "not_fetched"
      return getBufferActionSeq(bufferId) === read.seq &&
        lastUserGlobalEditAt <= read.at
        ? "fresh"
        : "stale"
    },
    generation: () => generation,
    reset: () => {
      reads.clear()
      resetAt = ++generation
    },
  }
}
