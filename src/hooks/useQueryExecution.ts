import type { QueryExecResult } from "../utils/executeSingleRaw"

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
