import type { Transaction } from "dexie"
import { db } from "../../../../../store/db"
import type { NotebookVariable } from "../../../../../store/notebook"
import {
  GLOBAL_OPTIONS_OWNER,
  loadStoredOptions,
  notebookOptionsOwner,
} from "../../../../../store/notebookOptions"
import { sameValue } from "../../cellContent"
import { localizeGlobals, referencedGlobals } from "../inlineGlobals"
import {
  otherNotebooks,
  referencesIn,
  updateOtherNotebookVariables,
  type GlobalReference,
  type OtherNotebook,
} from "./globalReferences"

export class GlobalReferencesChangedError extends Error {
  constructor(readonly references: GlobalReference[]) {
    super(
      "Global variables or the notebooks using them changed. Review and apply again.",
    )
    this.name = "GlobalReferencesChangedError"
  }
}

const copyIntoNotebooks = async (
  transaction: Transaction,
  globals: NotebookVariable[],
  notebooks: OtherNotebook[],
): Promise<void> => {
  if (globals.length === 0) return
  // Check the ordered inputs in every destination before changing any.
  const copies = notebooks.map((buffer) => {
    const { notebookViewState, label } = buffer
    const locals = notebookViewState.settings?.variables ?? []
    const copied = localizeGlobals(
      referencedGlobals(notebookViewState, globals),
      locals,
      label,
    )
    return { buffer, copied, locals }
  })
  const globalOptions = await loadStoredOptions(GLOBAL_OPTIONS_OWNER)
  for (const { buffer, copied, locals } of copies) {
    if (copied.length === 0) continue
    await updateOtherNotebookVariables(transaction, buffer, [
      ...copied,
      ...locals,
    ])
    const copiedNames = new Set(copied.map((variable) => variable.name))
    await db.notebook_options.bulkPut(
      globalOptions
        .filter((row) => copiedNames.has(row.name))
        .map((row) => ({ ...row, owner: notebookOptionsOwner(buffer.id) })),
    )
  }
}

export const applyGlobalDemotions = (
  removed: NotebookVariable[],
  currentBufferId: number | undefined,
  confirmed: GlobalReference[],
  copy: boolean,
): Promise<void> =>
  db.transaction("rw", db.buffers, db.notebook_options, async (transaction) => {
    if (removed.length === 0 && confirmed.length === 0) return
    const notebooks = await otherNotebooks(currentBufferId)
    // Recheck even removals that had no reference before validation started.
    const references = referencesIn(removed, notebooks)
    if (!sameValue(references, confirmed))
      throw new GlobalReferencesChangedError(references)
    if (!copy || references.length === 0) return
    await copyIntoNotebooks(
      transaction,
      references.map(({ variable }) => variable),
      notebooks,
    )
  })

export const copyGlobalsToLocals = (
  globals: NotebookVariable[],
  currentBufferId?: number,
): Promise<void> =>
  db.transaction("rw", db.buffers, db.notebook_options, async (transaction) => {
    if (globals.length === 0) return
    await copyIntoNotebooks(
      transaction,
      globals,
      await otherNotebooks(currentBufferId),
    )
  })
