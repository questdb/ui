import type {
  CancelledQueryResult,
  CancelReason,
} from "../../../store/notebook"
import { TOOL_DEADLINE_REASON } from "../../../utils/tools/toolStatus"

// What a statement says when the deadline of the agent's tool call stopped it.
export const RUN_TIMED_OUT = "The agent's tool call timed out"

export const cancelReasonOf = (signal: AbortSignal): CancelReason =>
  signal.reason === TOOL_DEADLINE_REASON ? "deadline" : "user"

export const cancelledResult = (
  query: string,
  reason: CancelReason,
): CancelledQueryResult => ({
  type: "cancelled",
  query,
  reason,
  fetchedAt: Date.now(),
})

export const SUPERSEDED_RUN_NOTE =
  "Run completed, but a newer run of this cell started before the result " +
  "could be recorded, so it was discarded. The newer run's outcome is " +
  "authoritative; verify before re-running anything with side effects."

export const RESULT_CLEARED_MID_RUN_NOTE =
  "Run completed, but this cell's result was cleared while it was running " +
  "(the notebook state was replaced, or the result view was reset), so the " +
  "result was not recorded. Call get_notebook_state to see the current cell " +
  "state, and verify before re-running anything with side effects."

export const CELL_DELETED_MID_RUN_NOTE =
  "Run completed, but the cell was deleted while it was running, so the " +
  "result was not recorded. Call get_notebook_state to see the current " +
  "notebook state, and verify before re-running anything with side effects."

export const NOTEBOOK_DELETED_MID_RUN_NOTE =
  "Run completed, but the notebook was deleted while it was running, so the " +
  "result was not recorded. Call get_workspace_state to see the current " +
  "workspace, and verify before re-running anything with side effects."

export const NOTEBOOK_ARCHIVED_MID_RUN_NOTE =
  "Run completed, but the notebook was archived while it was running, so the " +
  "result was not recorded. Restore it and call get_notebook_state to see the " +
  "current cell state, and verify before re-running anything with side effects."

// Why an in-flight run was cancelled. Transitions name the cause; the shells
// carry it on the abort signal so both exits can report it.
// "notebook_left": the open notebook unmounted because the user left it; a
// notebook unmounted by its tab's removal is "notebook_archived" or
// "notebook_deleted" instead, and one an agent's activate_tab or
// activate_notebook switched away from is "agent_switched".
// "script_running": a script the user started (a multi-statement run or a
// shared link, run as the notebook's batch) owns the cell, so any other run of
// it is refused before it starts.
export type RunCancelReason =
  | "result_cleared"
  | "mode_changed"
  | "cell_deleted"
  | "notebook_archived"
  | "notebook_deleted"
  | "notebook_left"
  | "agent_switched"
  | "superseded"
  | "script_running"

// The removal of a notebook's tab, which stops the notebook's runs.
export type NotebookRemovalReason = Extract<
  RunCancelReason,
  "notebook_archived" | "notebook_deleted"
>

// Why the open notebook unmounted, when something other than the user leaving
// it did: its tab's removal, or an agent's switch to another tab.
export type NotebookEndReason = NotebookRemovalReason | "agent_switched"

// A signal aborted without a known reason (the tool call itself was aborted).
export type RunCancellation = RunCancelReason | "cancelled"

const RUN_CANCEL_REASONS: ReadonlySet<string> = new Set<RunCancelReason>([
  "result_cleared",
  "mode_changed",
  "cell_deleted",
  "notebook_archived",
  "notebook_deleted",
  "notebook_left",
  "agent_switched",
  "superseded",
  "script_running",
])

export const runCancelReasonOf = (
  reason: unknown,
): RunCancelReason | undefined =>
  typeof reason === "string" && RUN_CANCEL_REASONS.has(reason)
    ? (reason as RunCancelReason)
    : undefined

export const runCancellationOf = (signal: AbortSignal): RunCancellation =>
  runCancelReasonOf(signal.reason) ?? "cancelled"

const describeRunCancellation = (reason: RunCancellation): string => {
  switch (reason) {
    case "result_cleared":
      return "the cell's result view was cleared"
    case "mode_changed":
      return "the cell was switched to chart mode"
    case "cell_deleted":
      return "the cell was deleted"
    case "notebook_archived":
      return "the notebook was archived"
    case "notebook_deleted":
      return "the notebook was deleted"
    case "notebook_left":
      return "the user left the notebook"
    case "agent_switched":
      return "the agent switched to another tab (activate_tab or activate_notebook)"
    case "superseded":
      return "a newer run of this cell started"
    case "script_running":
      return "a script the user started is running this cell"
    case "cancelled":
      return "the request was cancelled"
  }
}

// What the agent can do about a run that never started: a deleted notebook is
// gone and an archived one must be restored first; a cell the user's script
// owns gets its result from the script; any other cell is there to re-run.
const notStartedNextStep = (reason: RunCancellation): string => {
  switch (reason) {
    case "script_running":
      return (
        "Wait for the script to finish, then call get_notebook_state to see " +
        "the cell's result; re-run it only if you still need to."
      )
    case "notebook_deleted":
      return "Call get_workspace_state to see the current workspace."
    case "notebook_archived":
      return (
        "Restore it and call get_notebook_state to see the current cell " +
        "state; it is then safe to re-run."
      )
    default:
      return (
        "Call get_notebook_state to see the current cell state; it is safe " +
        "to re-run."
      )
  }
}

// A run refused because the user's script owns the cell never reached its
// validation; any other cause stopped the run while its SQL was validated.
export const cancelledBeforeRunNote = (reason: RunCancellation): string =>
  `Run NOT started: ${describeRunCancellation(reason)}` +
  `${reason === "script_running" ? "" : " before validation finished"}, ` +
  `so nothing was executed. ${notStartedNextStep(reason)}`

const MODE_CHANGED_MID_RUN_NOTE =
  "Run completed, but the cell was switched to chart mode while it was " +
  "running, so the result was not recorded; the chart now owns the cell. " +
  "Call get_notebook_state to see the current cell state, and verify before " +
  "re-running anything with side effects."

const NOTEBOOK_LEFT_MID_RUN_NOTE =
  "Run completed, but the user left the notebook while it was running, so " +
  "the result was not recorded. Call get_notebook_state to see the current " +
  "cell state, and verify before re-running anything with side effects."

const AGENT_SWITCHED_MID_RUN_NOTE =
  "Run completed, but the agent switched to another tab (activate_tab or " +
  "activate_notebook) while it was running, so the result was not recorded. " +
  "Call get_notebook_state to see the current cell state, and verify before " +
  "re-running anything with side effects."

const SCRIPT_RUNNING_MID_RUN_NOTE =
  "Run completed, but a script the user started took over this cell while " +
  "it was running, so the result was not recorded. Wait for the script to " +
  "finish, then call get_notebook_state to see the current cell state, and " +
  "verify before re-running anything with side effects."

const CANCELLED_MID_RUN_NOTE =
  "Run completed, but it was cancelled while it was running, so the result " +
  "was not recorded. Call get_notebook_state to see the current cell state, " +
  "and verify before re-running anything with side effects."

export const midRunCancellationNote = (reason: RunCancellation): string => {
  switch (reason) {
    case "result_cleared":
      return RESULT_CLEARED_MID_RUN_NOTE
    case "mode_changed":
      return MODE_CHANGED_MID_RUN_NOTE
    case "cell_deleted":
      return CELL_DELETED_MID_RUN_NOTE
    case "notebook_archived":
      return NOTEBOOK_ARCHIVED_MID_RUN_NOTE
    case "notebook_deleted":
      return NOTEBOOK_DELETED_MID_RUN_NOTE
    case "notebook_left":
      return NOTEBOOK_LEFT_MID_RUN_NOTE
    case "agent_switched":
      return AGENT_SWITCHED_MID_RUN_NOTE
    case "superseded":
      return SUPERSEDED_RUN_NOTE
    case "script_running":
      return SCRIPT_RUNNING_MID_RUN_NOTE
    case "cancelled":
      return CANCELLED_MID_RUN_NOTE
  }
}

export const cancelledBeforeLaunchSummary = (reason: RunCancellation) => ({
  success: false,
  queryCount: 0,
  results: [] as string[],
  cancelled: reason,
  note: cancelledBeforeRunNote(reason),
})
