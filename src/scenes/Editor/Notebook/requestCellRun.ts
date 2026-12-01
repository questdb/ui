import type {
  QueryExecutionManager,
  QueryExecutionRequest,
} from "../../../utils/questdb/queryExecutionManager"
import type { RunCellGate } from "../../../utils/tools/permissions"

// Hands a cell's run to the console's query execution manager. A run with a
// signal (the agent's) replaces the cell's run in flight. The console's own
// automatic run never asks the user: a cell whose run is in flight is left to
// that run, and the request is dismissed. Any other run asks the user before
// it cancels the cell's run in flight.
export const requestCellRun = (
  questExecution: QueryExecutionManager,
  request: QueryExecutionRequest & { scopeKey: string; onDismiss: () => void },
  signal: AbortSignal | undefined,
  gate: RunCellGate | undefined,
): void => {
  const { scopeKey } = request
  if (signal) {
    questExecution.dismissPending(scopeKey)
    questExecution.abortActiveByScope(scopeKey, "superseded")
  } else if (
    gate?.kind === "autoRun" &&
    gate.initiator === "user" &&
    questExecution.isAnyRunning(scopeKey)
  ) {
    request.onDismiss()
    return
  }
  questExecution.requestExecution(request)
}
