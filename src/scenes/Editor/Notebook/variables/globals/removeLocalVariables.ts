import isEqual from "lodash.isequal"
import { bufferStore } from "../../../../../store/buffers"
import { db } from "../../../../../store/db"
import {
  deleteStoredOptions,
  notebookOptionsOwner,
} from "../../../../../store/notebookOptions"
import { storedVariableSettings } from "../storedVariables"
import { conflictsIn, type GlobalNameConflict } from "./globalNameConflict"
import { otherNotebooks } from "./globalReferences"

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
  db.transaction("rw", db.buffers, db.notebook_options, async () => {
    if (names.length === 0) return
    const notebooks = await otherNotebooks(currentBufferId)
    // Recheck even names that had no conflict before validation started.
    const conflicts = conflictsIn(names, notebooks)
    if (!isEqual(conflicts, confirmed))
      throw new LocalVariablesChangedError(conflicts)
    if (conflicts.length === 0) return
    const removedNames = new Set(names.map((name) => name.toLowerCase()))
    for (const { id, notebookViewState } of notebooks) {
      const variables =
        storedVariableSettings(notebookViewState).variables ?? []
      const removed = variables.filter(
        (variable) =>
          typeof variable.name === "string" &&
          removedNames.has(variable.name.toLowerCase()),
      )
      if (removed.length === 0) continue
      await bufferStore.update(id, {
        notebookViewState: {
          ...notebookViewState,
          settings: {
            ...notebookViewState.settings,
            variables: variables.filter(
              (variable) => !removed.includes(variable),
            ),
          },
        },
      })
      await deleteStoredOptions(
        notebookOptionsOwner(id),
        removed.map((variable) => variable.name),
      )
    }
  })
