import type {
  QueryExecutionManager,
  QueryExecutionRequest,
} from "../../../utils/questdb/queryExecutionManager"
import type { RunCellGate } from "../../../utils/tools/permissions"

// Hands a cell's run to the console's query execution manager. The console's
// own automatic run never replaces a run of the cell, with or without a signal
// (a dashboard's first run and a script's shared reads carry one): a cell
// whose run is in flight or waits for the user's answer is left to that run,
// and the request is dismissed. Any other run with a signal (the agent's)
// replaces the cell's run in flight. Any other run asks the user before it
// cancels the cell's run in flight.
export const requestCellRun = (
  questExecution: QueryExecutionManager,
  request: QueryExecutionRequest & { scopeKey: string; onDismiss: () => void },
  signal: AbortSignal | undefined,
  gate: RunCellGate | undefined,
): void => {
  const { scopeKey } = request
  if (
    signal?.aborted ||
    (gate?.kind === "autoRun" &&
      gate.initiator === "user" &&
      (questExecution.getActive(scopeKey) ||
        questExecution.getPending(scopeKey)))
  ) {
    request.onDismiss()
    return
  }
  if (signal) {
    questExecution.dismissPending(scopeKey)
    questExecution.abortActiveByScope(scopeKey, "superseded")
  }
  questExecution.requestExecution(request)
}
