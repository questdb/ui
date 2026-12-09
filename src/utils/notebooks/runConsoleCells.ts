import type { RunCancellation } from "../../scenes/Editor/Notebook/runCancellation"
import type { RunCellGate } from "../tools/permissions"
import type { RunCellSummary } from "./notebookController"
import { NotebookToolError } from "./notebookToolError"
import { runCellsAfterApply, type CellRunOutcome } from "./runCellsAfterApply"

// How the console's automatic run left a cell. "settled": the cell holds the
// run's result, or something else took the cell over (a newer run of it, its
// chart, its deletion or the notebook's). "retry": the result was dropped
// only because the notebook was opened (by the user or the agent's own tab
// tool), left or changed, or an agent switched tabs, while the run was
// in flight, so one more run fills the cell. "notRun": the cell is left
// without a result, and the user is told.
export type ConsoleRunVerdict = "settled" | "retry" | "notRun"

// A cancelled run's verdict follows its cause alone, the same whether the run
// was stopped before its SQL was sent or after.
const cancelledVerdict = (cause: RunCancellation): ConsoleRunVerdict => {
  switch (cause) {
    case "superseded":
    case "mode_changed":
    case "cell_deleted":
    case "notebook_archived":
    case "notebook_deleted":
      return "settled"
    // A script the user started owns the cell and runs it, as a newer run
    // would. Only an agent's run meets such a cell: the console's automatic
    // runs never target the cells of a script.
    case "script_running":
      return "settled"
    case "notebook_left":
    case "agent_switched":
      return "retry"
    case "result_cleared":
      return "notRun"
    case "cancelled":
      // The cell's Stop button, or the end of the session.
      return "notRun"
  }
}

const interruptionVerdict = (
  interruption: NonNullable<RunCellSummary["interruption"]>,
): ConsoleRunVerdict => {
  switch (interruption) {
    // A background result is not recorded under a notebook the user or the
    // agent's own tab tool opened, or the user changed, and the open notebook
    // does not run grid cells by itself.
    case "mounted":
    case "agent_opened":
    case "user_changed":
      return "retry"
    case "cell_changed":
      return "notRun"
  }
}

// A notebook or a cell removed meanwhile leaves nothing to fill.
const isGone = (error: unknown) =>
  error instanceof NotebookToolError &&
  (error.code === "archived" ||
    error.code === "deleted" ||
    error.code === "unknown_cell")

// Reads the run's typed outcome only, never its note. A run the runners did
// not record always carries its reason, so one without a reason holds its own
// result (confirmed or not) or had nothing to run.
export const consoleRunVerdict = (
  outcome: CellRunOutcome,
): ConsoleRunVerdict => {
  if ("error" in outcome) return isGone(outcome.error) ? "settled" : "notRun"
  const { summary } = outcome
  if (summary.denied !== undefined || summary.skipped !== undefined) {
    return "notRun"
  }
  if (summary.cancelled !== undefined) {
    return cancelledVerdict(summary.cancelled)
  }
  if (summary.interruption !== undefined) {
    return interruptionVerdict(summary.interruption)
  }
  if (summary.storageFull) return "notRun"
  return "settled"
}

// Runs the console starts for the user: a write is skipped, never run
// unattended, a cell already running is left to that run without asking the
// user (requestCellRun), and nothing is announced as the agent's.
const CONSOLE_RUN_GATE: RunCellGate = { kind: "autoRun", initiator: "user" }

const runOnce = (bufferId: number, cellIds: string[], signal?: AbortSignal) =>
  runCellsAfterApply(
    bufferId,
    cellIds.map((cellId) => ({ cellId })),
    signal,
    CONSOLE_RUN_GATE,
  )

// The console's own automatic run of a notebook's cells (example dashboards,
// the Schema "Query" notebook, imported notebooks, monitoring dashboards): every cell runs at once,
// in the open notebook or in the background, and a cell whose verdict is
// "retry" runs once more, in the notebook as it is by then. Resolves each
// cell's final outcome, in the order asked.
export const runConsoleCells = async (
  bufferId: number,
  cellIds: string[],
  signal?: AbortSignal,
): Promise<CellRunOutcome[]> => {
  const outcomes = await runOnce(bufferId, cellIds, signal)
  const retryAt = outcomes.flatMap((outcome, index) =>
    consoleRunVerdict(outcome) === "retry" ? [index] : [],
  )
  if (retryAt.length === 0) return outcomes
  const retried = await runOnce(
    bufferId,
    retryAt.map((index) => outcomes[index].cellId),
    signal,
  )
  const final = [...outcomes]
  retryAt.forEach((index, at) => {
    final[index] = retried[at]
  })
  return final
}
