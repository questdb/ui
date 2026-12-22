import type { CapturedExecution } from "../scenes/Editor/Notebook/variables/captureExecution"

/** Captures that run every round through the given request functions. */
export const capturing =
  (execution: CapturedExecution) => (): Promise<CapturedExecution> =>
    Promise.resolve(execution)
