import { Dexie } from "dexie"
import { db } from "./db"

/** Why nothing of a change was stored. */
export type Refusal =
  | { kind: "full" | "storage_error"; accepted?: boolean }
  | { kind: "archived" | "deleted" | "stopped" }
  // The shared variables are not the ones the change was prepared with.
  | { kind: "globals_changed" }

/** What came of a change of a notebook, its variables or the shared ones. */
export type StoreOutcome = { kind: "stored" } | Refusal

class Refused extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.kind)
  }
}

/** Ends the `write` of `storeChange`, which then stores nothing of it. */
export const refuse = (refusal: Refusal): never => {
  throw new Refused(refusal)
}

/**
 * For `write`, in place of an AbortError: Dexie turns that into an error of its
 * own there, which would count as full storage.
 */
export const refuseIfStopped = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted) refuse({ kind: "stopped" })
}

const isStorageFullError = (
  error: unknown,
  seen = new Set<unknown>(),
): boolean => {
  if (!error || typeof error !== "object" || seen.has(error)) return false
  seen.add(error)
  const { name, inner, failures } = error as {
    name?: unknown
    inner?: unknown
    failures?: unknown
  }
  if (name === "QuotaExceededError" || name === "AbortError") return true
  if (inner !== undefined && isStorageFullError(inner, seen)) return true
  if (
    (error instanceof Dexie.ModifyError ||
      error instanceof Dexie.BulkError ||
      name === "ModifyError" ||
      name === "BulkError") &&
    Array.isArray(failures)
  ) {
    return failures.some((failure) => isStorageFullError(failure, seen))
  }
  return false
}

/**
 * The one way to store such a change: a single transaction that stores all of
 * it, or nothing and says why. `write` reads what it changes itself, so that
 * nothing can be stored in between. It never waits for the server, which would
 * end the transaction. An error that is not a refusal is thrown as it is.
 */
export const storeChange = async (
  write: () => Promise<unknown>,
  signal?: AbortSignal,
): Promise<StoreOutcome> => {
  try {
    await db.transaction(
      "rw",
      db.buffers,
      db.notebook_options,
      db.notebook_globals,
      write,
    )
    return { kind: "stored" }
  } catch (error) {
    if (error instanceof Refused) return error.refusal
    if (
      signal?.aborted &&
      (error instanceof Dexie.DexieError ||
        error === signal.reason ||
        (error instanceof DOMException && error.name === "AbortError"))
    ) {
      return { kind: "stopped" }
    }
    // The browser can refuse a write, or accept it and end the transaction.
    if (error instanceof Dexie.DexieError) {
      if (isStorageFullError(error)) return { kind: "full" }
      console.warn("Could not save changes to browser storage:", error)
      return { kind: "storage_error" }
    }
    throw error
  }
}

/** What the user is told. */
export const refusalMessage = (refusal: Refusal): string => {
  switch (refusal.kind) {
    case "full":
      return "The change could not be saved. Your browser storage may be full."
    case "storage_error":
      return "The change could not be saved to browser storage."
    case "archived":
    case "deleted":
      return "Notebook is no longer available."
    case "globals_changed":
      return "Global variables changed at the same time. Pick the value again."
    case "stopped":
      return "Aborted"
  }
}
