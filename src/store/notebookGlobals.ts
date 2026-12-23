import { db } from "./db"
import type { NotebookVariable } from "./notebook"
import { GLOBAL_OPTIONS_OWNER } from "./notebookOptions"
import {
  changedVariableNames,
  redefinedVariableNames,
} from "../scenes/Editor/Notebook/variables/variableChanges"
import { listsAffectedByChange } from "../scenes/Editor/Notebook/variables/options/affectedLists"

export type NotebookGlobals = {
  id: string
  variables: NotebookVariable[]
  // Rows saved before revision tracking start at zero.
  revision?: number
}

const GLOBALS_ID = "globals"

export class GlobalsChangedError extends Error {
  constructor() {
    super(
      "Global variables changed. Call get_global_variables and retry with its revision.",
    )
    this.name = "GlobalsChangedError"
  }
}

const revisionOf = (stored: NotebookGlobals | null): number =>
  stored?.revision ?? 0

export const getNotebookGlobals = async (): Promise<NotebookGlobals | null> =>
  (await db.notebook_globals.get(GLOBALS_ID)) ?? null

export const assertNotebookGlobalsRevision = async (
  expectedRevision: number,
  signal?: AbortSignal,
): Promise<void> => {
  const revision = revisionOf(await getNotebookGlobals())
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
  if (revision !== expectedRevision) throw new GlobalsChangedError()
}

// Work that waits for the server can outlive the globals it started with:
// another tab, an agent or a pick can save new ones. It checks the revision
// again as it commits, and starts over when that moved.
export const retryOnGlobalsChange = async <T>(
  attempt: () => Promise<T>,
): Promise<T> => {
  for (;;) {
    try {
      return await attempt()
    } catch (error) {
      if (!(error instanceof GlobalsChangedError)) throw error
    }
  }
}

// The comparison and write share a transaction, including edits from the UI
// and other browser tabs. Network validation must finish before calling this.
export const replaceNotebookGlobals = (
  variables: NotebookVariable[],
  expectedRevision?: number,
  signal?: AbortSignal,
): Promise<number> =>
  db.transaction("rw", db.notebook_globals, db.notebook_options, async () => {
    const previous = await getNotebookGlobals()
    const revision = revisionOf(previous)
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
    if (expectedRevision !== undefined && revision !== expectedRevision) {
      throw new GlobalsChangedError()
    }
    const before = previous?.variables ?? []
    const changed = changedVariableNames(before, variables)
    const invalidated = new Set([
      ...redefinedVariableNames(before, variables),
      ...listsAffectedByChange(variables, changed, []).map((v) => v.name),
    ])
    await db.notebook_options.bulkDelete(
      [...invalidated].map((name) => [GLOBAL_OPTIONS_OWNER, name]),
    )
    const nextRevision = revision + 1
    await db.notebook_globals.put({
      id: GLOBALS_ID,
      variables,
      revision: nextRevision,
    })
    return nextRevision
  })

// What shows the stored globals. An agent's write waits until each of them has
// it, so that a run right after uses the new values.
const readers = new Set<() => Promise<void>>()

export const registerGlobalsReader = (read: () => Promise<void>) => {
  readers.add(read)
  return () => {
    readers.delete(read)
  }
}

export const whenGlobalsRead = async (): Promise<void> => {
  await Promise.all([...readers].map((read) => read()))
}

/** Writes the globals over whatever is stored. */
export const saveNotebookGlobals = async (
  variables: NotebookVariable[],
): Promise<void> => {
  await replaceNotebookGlobals(variables)
}
