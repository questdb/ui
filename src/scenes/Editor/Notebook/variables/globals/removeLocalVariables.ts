import { db } from "../../../../../store/db"
import {
  deleteStoredOptions,
  notebookOptionsOwner,
} from "../../../../../store/notebookOptions"
import { sameValue } from "../../cellContent"
import { conflictsIn, type GlobalNameConflict } from "./globalNameConflict"
import {
  otherNotebooks,
  updateOtherNotebookVariables,
} from "./globalReferences"

export class LocalVariablesChangedError extends Error {
  constructor(readonly conflicts: GlobalNameConflict[]) {
    super(
      "Local variables changed in another notebook. Review and apply again.",
    )
    this.name = "LocalVariablesChangedError"
  }
}

export const removeLocalVariables = (
  names: string[],
  currentBufferId: number | undefined,
  confirmed: GlobalNameConflict[],
): Promise<void> =>
  db.transaction("rw", db.buffers, db.notebook_options, async (transaction) => {
    if (names.length === 0 && confirmed.length === 0) return
    const notebooks = await otherNotebooks(currentBufferId)
    // Recheck even names that had no conflict before validation started.
    const conflicts = conflictsIn(names, notebooks)
    if (!sameValue(conflicts, confirmed))
      throw new LocalVariablesChangedError(conflicts)
    if (conflicts.length === 0) return
    const removedNames = new Set(names.map((name) => name.toLowerCase()))
    for (const buffer of notebooks) {
      const variables = buffer.notebookViewState.settings?.variables ?? []
      const removed = variables.filter(({ name }) =>
        removedNames.has(name.toLowerCase()),
      )
      if (removed.length === 0) continue
      await updateOtherNotebookVariables(
        transaction,
        buffer,
        variables.filter((variable) => !removed.includes(variable)),
      )
      await deleteStoredOptions(
        notebookOptionsOwner(buffer.id),
        removed.map((variable) => variable.name),
      )
    }
  })
