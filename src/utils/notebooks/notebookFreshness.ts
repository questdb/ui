import {
  getBufferActionSeq,
  INITIAL_BUFFER_ACTION_SEQ,
} from "./notebookAIBridge"

// A buffer's action seq advances only on user edits (see notebookAIBridge).
// Agent edits and resets advance one generation clock shared by every
// dispatcher. A read vouches for a buffer from the generation taken before
// it began, until a writer other than the reader edits that buffer.

// A writer is a local agent chat's conversation, an internal API turn token,
// or the terminal MCP session token. Only matching writers keep their own
// baseline across edits.
type WriterEdit = { writer: string | undefined; at: number }
type RecentWriters = { latest?: WriterEdit; previous?: WriterEdit }

let generation = 0
let lastUserGlobalEditAt = 0
let apiWriterSeq = 0
const lastEditByBuffer = new Map<number, RecentWriters>()
const lastGlobalEdits: RecentWriters = {}

export const MCP_TERMINAL_WRITER = "\0mcp"

export const createApiWriter = (): string => `\0api:${++apiWriterSeq}`

const recordWriterEdit = (
  recent: RecentWriters,
  writer: string | undefined,
  at: number,
): void => {
  if (recent.latest && recent.latest.writer === writer) {
    recent.latest = { writer, at }
    return
  }
  recent.previous = recent.latest
  recent.latest = { writer, at }
}

const editedByOtherInRecent = (
  recent: RecentWriters | undefined,
  reader: string | undefined,
  since: number,
): boolean => {
  if (!recent?.latest) return false
  if (recent.latest.writer !== reader) return recent.latest.at > since
  return recent.previous !== undefined && recent.previous.at > since
}

export const notebookGeneration = (): number => generation

export const signalUserGlobalVariablesEdit = (): void => {
  lastUserGlobalEditAt = ++generation
}

export const signalGlobalVariablesMutation = (localWriter?: string): void => {
  recordWriterEdit(lastGlobalEdits, localWriter, ++generation)
}

export const signalNotebookMutation = (
  bufferId: number,
  localWriter?: string,
): void => {
  let recent = lastEditByBuffer.get(bufferId)
  if (!recent) {
    recent = {}
    lastEditByBuffer.set(bufferId, recent)
  }
  recordWriterEdit(recent, localWriter, ++generation)
}

const editedByOtherSince = (
  bufferId: number,
  reader: string | undefined,
  since: number,
): boolean =>
  editedByOtherInRecent(lastEditByBuffer.get(bufferId), reader, since) ||
  editedByOtherInRecent(lastGlobalEdits, reader, since)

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
  readonly writer?: string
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
    writer: reader,
    recordRead: (bufferId, seq, readAtGeneration = generation) => {
      // A read already in flight must not restore a dropped baseline, nor
      // overwrite a newer sequence or a newer generation at the same sequence.
      if (
        readAtGeneration < resetAt ||
        editedByOtherSince(bufferId, reader, readAtGeneration)
      ) {
        return
      }
      const known = currentRead(bufferId)
      if (
        known !== undefined &&
        (seq < known.seq || (seq === known.seq && readAtGeneration < known.at))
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
