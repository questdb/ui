import { db } from "../../../../store/db"
import { getNotebookGlobals } from "../../../../store/notebookGlobals"
import {
  deleteStoredOptions,
  enqueueGlobalOptionsTask,
  GLOBAL_OPTIONS_OWNER,
  loadStoredOptions,
  notebookOptionsOwner,
  ownerBufferExists,
  ownerMatchesStoredOptions,
  type StoredVariableOptions,
} from "../../../../store/notebookOptions"
import type { PreparedNotebookVariables } from "../../../../utils/notebooks/notebookVariableOptions"
import type { FetchedVariableOptions } from "./options/fetchVariableOptions"
import type { PreparedVariables } from "./prepareVariables"

export type KeepListValuesOptions = {
  expectedGlobalsRevision?: number
}

const runForOwner = <T>(owner: string, task: () => Promise<T>): Promise<T> =>
  owner === GLOBAL_OPTIONS_OWNER ? enqueueGlobalOptionsTask(task) : task()

const globalsRevisionMatches = async (
  owner: string,
  expectedGlobalsRevision: number | undefined,
): Promise<boolean> => {
  if (owner !== GLOBAL_OPTIONS_OWNER || expectedGlobalsRevision === undefined)
    return true
  const stored = await getNotebookGlobals()
  return (stored?.revision ?? 0) === expectedGlobalsRevision
}

const shouldSkipReplacement = (
  existing: StoredVariableOptions | undefined,
  fetched: FetchedVariableOptions,
  wasReported: boolean,
): boolean => {
  if (!existing || existing.context !== fetched.context) return false
  if (existing.fetchedAt > fetched.fetchedAt) return true
  return (
    existing.context !== undefined &&
    existing.fetchedAt === fetched.fetchedAt &&
    !existing.stale &&
    !fetched.stale &&
    !wasReported
  )
}

const shouldWriteUntouched = (
  existing: StoredVariableOptions | undefined,
  fetched: FetchedVariableOptions,
  wasReported: boolean,
): boolean => {
  if (!existing) return true
  if (existing.context !== fetched.context)
    return wasReported || fetched.fetchedAt > existing.fetchedAt
  if (fetched.fetchedAt > existing.fetchedAt) return true
  return (
    fetched.fetchedAt === existing.fetchedAt &&
    existing.stale === true &&
    !fetched.stale
  )
}

/**
 * Keeps the values of an owner's lists for the next time. Call it once the
 * change they were read for is stored. A row says which query and inputs its
 * values were read with, and is read again when these are others. So a row that
 * is missing or outdated costs one read, and a browser without room for the
 * values is no failure of the change.
 */
export const keepListValues = async (
  owner: string,
  { settings, options, waiting, report }: PreparedVariables,
  // Prepared for some of the owner's variables: the others keep their values.
  partial = false,
  { expectedGlobalsRevision }: KeepListValuesOptions = {},
): Promise<void> => {
  try {
    await runForOwner(owner, () =>
      db.transaction(
        "rw",
        db.buffers,
        db.notebook_globals,
        db.notebook_options,
        async () => {
          if (!(await ownerBufferExists(owner))) return
          if (!(await globalsRevisionMatches(owner, expectedGlobalsRevision)))
            return
          const existingRows = await loadStoredOptions(owner)
          const existingByName = new Map(
            existingRows.map((row) => [row.name, row]),
          )
          const reported = new Set(report.map(({ name }) => name))
          const names = partial
            ? (settings.variables ?? []).map(({ name }) => name)
            : existingRows.map(({ name }) => name)
          // A shared list that waits, such as for a time range, can have its values
          // in another notebook.
          const isKept = (name: string) =>
            owner === GLOBAL_OPTIONS_OWNER && waiting.includes(name)
          const toPut: StoredVariableOptions[] = []
          const preserved = new Set<string>()
          for (const [name, fetched] of Object.entries(options)) {
            const existing = existingByName.get(name)
            if (shouldSkipReplacement(existing, fetched, reported.has(name))) {
              preserved.add(name)
              continue
            }
            toPut.push({ ...fetched, owner, name })
          }
          await deleteStoredOptions(
            owner,
            names.filter(
              (name) =>
                !isKept(name) &&
                !preserved.has(name) &&
                !Object.prototype.hasOwnProperty.call(options, name),
            ),
          )
          if (toPut.length > 0) await db.notebook_options.bulkPut(toPut)
        },
      ),
    )
  } catch (error) {
    console.warn("Could not keep the values of lists:", error)
  }
}

/**
 * Persists only newly fetched list values for a scope whose definitions were
 * not replaced, deleting invalidated local rows whose saved context no longer
 * matches the committed notebook without reverting concurrent refreshes.
 */
export const keepFreshListValues = async (
  owner: string,
  { options, report }: PreparedVariables,
  { expectedGlobalsRevision }: KeepListValuesOptions = {},
): Promise<void> => {
  const entries = Object.entries(options)
  if (entries.length === 0 && owner === GLOBAL_OPTIONS_OWNER) return
  try {
    await runForOwner(owner, () =>
      db.transaction(
        "rw",
        db.buffers,
        db.notebook_globals,
        db.notebook_options,
        async () => {
          if (!(await ownerBufferExists(owner))) return
          if (!(await globalsRevisionMatches(owner, expectedGlobalsRevision)))
            return
          const existingRows = await loadStoredOptions(owner)
          const existingByName = new Map(
            existingRows.map((row) => [row.name, row]),
          )
          const reported = new Set(report.map(({ name }) => name))
          const toPut: StoredVariableOptions[] = []
          const written = new Set<string>()
          for (const [name, fetched] of entries) {
            const row: StoredVariableOptions = { ...fetched, owner, name }
            if (
              !shouldWriteUntouched(
                existingByName.get(name),
                fetched,
                reported.has(name),
              )
            ) {
              continue
            }
            if (!(await ownerMatchesStoredOptions(row))) continue
            toPut.push(row)
            written.add(name)
          }
          if (owner !== GLOBAL_OPTIONS_OWNER) {
            const staleNames: string[] = []
            for (const existing of existingRows) {
              if (written.has(existing.name)) continue
              if (!(await ownerMatchesStoredOptions(existing)))
                staleNames.push(existing.name)
            }
            await deleteStoredOptions(owner, staleNames)
          }
          if (toPut.length > 0) await db.notebook_options.bulkPut(toPut)
        },
      ),
    )
  } catch (error) {
    console.warn("Could not keep the values of lists:", error)
  }
}

/** The same for the lists of a notebook and the shared ones it was given. */
export const keepNotebookListValues = async (
  bufferId: number,
  { global, notebook }: PreparedNotebookVariables,
  partial = false,
  options: KeepListValuesOptions = {},
): Promise<void> => {
  await keepListValues(GLOBAL_OPTIONS_OWNER, global, partial, options)
  await keepListValues(notebookOptionsOwner(bufferId), notebook, partial)
}
