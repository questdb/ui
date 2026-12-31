import { useCallback, useContext } from "react"
import { QuestContext } from "../providers/QuestProvider"
import type { NotebookVariable } from "../store/notebook"
import { getDefaultQueryTimeoutOptions } from "../utils/queryTimeout"
import {
  executeSingleRaw,
  RESULT_DISPLAY_LIMIT,
  type QueryExecResult,
} from "../utils/executeSingleRaw"

export {
  executeSingleRaw,
  RESULT_DISPLAY_LIMIT,
  type QueryExecResult,
} from "../utils/executeSingleRaw"

export type ExecuteSingle = (
  sql: string,
  signal?: AbortSignal,
  limit?: number,
  options?: { background?: boolean },
) => Promise<QueryExecResult>

export type RunExecutionOptions = { statementTimeoutMs: number | undefined }

// Capture the variables and timeout once per run (including auto-refresh).
// Every statement sent through the executor carries those values, so a
// change applied mid-run reaches the next run only. It reads them live, not
// from the last render, so a run started in the same event that changed them
// still carries them.
export const useQueryExecution = (
  getGlobals: () => NotebookVariable[] | undefined,
) => {
  const { quest } = useContext(QuestContext)

  const executorForRun = useCallback(
    (
      runOptions: RunExecutionOptions = getDefaultQueryTimeoutOptions(),
    ): ExecuteSingle => {
      const globals = getGlobals()
      return (sql, signal, limit = RESULT_DISPLAY_LIMIT, options) =>
        executeSingleRaw(quest, sql, globals, signal, limit, {
          ...options,
          ...runOptions,
        })
    },
    [quest, getGlobals],
  )

  return { executorForRun }
}
