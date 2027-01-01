import { db } from "./db"
import type { NotebookVariable } from "./notebook"
import { refuse, refuseIfStopped, type StoreOutcome } from "./storeChange"
import type { PreparedVariables } from "../scenes/Editor/Notebook/variables/prepareVariables"

export type NotebookGlobals = {
  id: string
  variables: NotebookVariable[]
  // Rows saved before revision tracking start at zero.
  revision?: number
}

const GLOBALS_ID = "globals"

const revisionOf = (stored: NotebookGlobals | null): number =>
  stored?.revision ?? 0

export const getNotebookGlobals = async (): Promise<NotebookGlobals | null> =>
  (await db.notebook_globals.get(GLOBALS_ID)) ?? null

/** Refuses a change that was prepared with other globals than the stored. */
export const requireGlobalsRevision = async (
  expectedRevision: number,
): Promise<void> => {
  if (revisionOf(await getNotebookGlobals()) !== expectedRevision)
    refuse({ kind: "globals_changed" })
}

// Work that waits for the server can outlive the globals it started with:
// another tab, an agent or a pick can save new ones. It starts over then.
export const untilGlobalsHold = async (
  attempt: () => Promise<StoreOutcome>,
): Promise<StoreOutcome> => {
  for (;;) {
    const outcome = await attempt()
    if (outcome.kind !== "globals_changed") return outcome
  }
}

// The comparison and write share a transaction, including edits from the UI
// and other browser tabs. Network validation must finish before calling this.
export const replaceNotebookGlobals = (
  variables: NotebookVariable[],
  expectedRevision?: number,
  signal?: AbortSignal,
): Promise<number> =>
  db.transaction("rw", db.notebook_globals, async () => {
    const revision = revisionOf(await getNotebookGlobals())
    if (expectedRevision !== undefined && revision !== expectedRevision)
      refuse({ kind: "globals_changed" })
    refuseIfStopped(signal)
    const nextRevision = revision + 1
    await db.notebook_globals.put({
      id: GLOBALS_ID,
      variables,
      revision: nextRevision,
    })
    return nextRevision
  })

const localGlobalRevisions = new Set<number>()

export const noteLocalGlobalRevision = (revision: number): void => {
  localGlobalRevisions.add(revision)
}

export const isLocalGlobalRevision = (revision: number): boolean =>
  localGlobalRevisions.has(revision)

export const clearLocalGlobalRevision = (revision: number): void => {
  localGlobalRevisions.delete(revision)
}

type GlobalsReader = (
  prepared?: PreparedVariables,
  revision?: number,
) => Promise<void>

// What shows the stored globals. An agent's write waits until each of them has
// it, so that a run right after uses the new values.
const readers = new Set<GlobalsReader>()

export const registerGlobalsReader = (read: GlobalsReader) => {
  readers.add(read)
  return () => {
    readers.delete(read)
  }
}

export const whenGlobalsRead = async (
  prepared?: PreparedVariables,
  revision?: number,
): Promise<void> => {
  await Promise.all([...readers].map((read) => read(prepared, revision)))
}
