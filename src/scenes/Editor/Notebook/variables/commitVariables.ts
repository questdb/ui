import { db } from "../../../../store/db"
import {
  deleteAllStoredOptions,
  deleteStoredOptions,
} from "../../../../store/notebookOptions"
import { requireNotAborted, type PreparedVariables } from "./prepareVariables"

export const commitVariables = (
  owner: string,
  prepared: PreparedVariables,
  saveSettings: () => Promise<void>,
  signal: AbortSignal,
  // Prepared for some of the owner's variables: the others keep their values.
  partial = false,
): Promise<void> =>
  db.transaction(
    "rw",
    db.buffers,
    db.notebook_options,
    db.notebook_globals,
    async () => {
      requireNotAborted(signal)
      await saveSettings()
      if (partial)
        await deleteStoredOptions(
          owner,
          (prepared.settings.variables ?? []).map(({ name }) => name),
        )
      else await deleteAllStoredOptions(owner)
      await db.notebook_options.bulkPut(
        Object.entries(prepared.options).map(([name, fetched]) => ({
          ...fetched,
          owner,
          name,
        })),
      )
      requireNotAborted(signal)
    },
  )
