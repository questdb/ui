import type { DeclareEntry } from "../../store/notebook"
import { createValidateWithGlobals } from "../../scenes/Editor/Notebook/declareUtils"
import { withCellTime } from "../../scenes/Editor/Notebook/variables/cellTime"
import type { Client } from "../questdb/client"
import {
  IMPORT_CHECK_TIMEOUT_MS,
  type ImportValidateFor,
} from "./importRunPlan"
import {
  readStoredGlobals,
  resolveHeadlessDeclareEntries,
} from "./notebookVariableOptions"

// Checks an imported notebook's cells with the values they would run with:
// the globals, the notebook's own variables and each cell's time range. The
// values are resolved on the notebook's first check, so a notebook with no
// cell to check sends no list query.
export const createImportValidateFor =
  (quest: Client): ImportValidateFor =>
  ({ bufferId, view }) => {
    const settings = view.settings ?? {}
    let resolving: Promise<DeclareEntry[]> | undefined
    const resolve = () =>
      (resolving ??= readStoredGlobals()
        .then((globals) =>
          resolveHeadlessDeclareEntries({
            bufferId,
            quest,
            settings,
            globals,
            signal: AbortSignal.timeout(IMPORT_CHECK_TIMEOUT_MS),
          }),
        )
        .then(({ entries }) => entries))
    return (cell) => async (sql, signal) => {
      const entries = withCellTime(await resolve(), settings.timeRange, cell)
      return createValidateWithGlobals(quest, () => entries)(sql, signal)
    }
  }
