import {
  AIOperationStatus,
  type StatusArgs,
} from "../../providers/AIStatusProvider"
import type { RunCellSummary } from "../notebooks/notebookController"
import { ownValue } from "../ownValue"
import { runDenialForAgent } from "./agentReadPolicy"

// The status each tool shows while it runs; dispatchTool sets the same ones
// with the call's details. Shown as soon as the model starts a call, before
// its arguments have streamed.
// Built on first use: this module is part of an import cycle with the
// status provider, whose enum is not ready while the cycle loads.
let toolStatuses: Record<string, AIOperationStatus> | null = null

const buildToolStatuses = (): Record<string, AIOperationStatus> => ({
  get_tables: AIOperationStatus.RetrievingTables,
  get_table_schema: AIOperationStatus.InvestigatingTable,
  get_table_details: AIOperationStatus.InvestigatingTable,
  validate_query: AIOperationStatus.ValidatingQuery,
  run_query: AIOperationStatus.RunningQuery,
  get_questdb_toc: AIOperationStatus.RetrievingDocumentation,
  get_questdb_documentation: AIOperationStatus.InvestigatingDocs,
  create_notebook: AIOperationStatus.BuildingNotebook,
  apply_notebook_state: AIOperationStatus.BuildingNotebook,
  apply_global_variables: AIOperationStatus.UpdatingGlobalVariables,
  activate_notebook: AIOperationStatus.InspectingNotebook,
  list_cells: AIOperationStatus.InspectingNotebook,
  get_cell: AIOperationStatus.InspectingNotebook,
  get_notebook_state: AIOperationStatus.InspectingNotebook,
  get_cell_image: AIOperationStatus.InspectingNotebook,
  get_global_variables: AIOperationStatus.InspectingNotebook,
  duplicate_notebook: AIOperationStatus.DuplicatingNotebook,
  archive_tab: AIOperationStatus.ClosingTab,
  restore_tab: AIOperationStatus.RestoringTab,
  activate_tab: AIOperationStatus.ActivatingTab,
  rename_tab: AIOperationStatus.RenamingTab,
  delete_tab: AIOperationStatus.DeletingTab,
  add_cell: AIOperationStatus.AddingCell,
  duplicate_cell: AIOperationStatus.AddingCell,
  update_cell: AIOperationStatus.UpdatingCell,
  set_cell_name: AIOperationStatus.UpdatingCell,
  set_cell_time_range: AIOperationStatus.UpdatingCell,
  delete_cell: AIOperationStatus.DeletingCell,
  run_cell: AIOperationStatus.RunningCell,
  move_cell_up: AIOperationStatus.ConfiguringLayout,
  move_cell_down: AIOperationStatus.ConfiguringLayout,
  set_cell_dimensions: AIOperationStatus.ConfiguringLayout,
  set_cell_layout: AIOperationStatus.ConfiguringLayout,
  set_cell_maximized: AIOperationStatus.ConfiguringLayout,
  set_cell_mode: AIOperationStatus.ConfiguringLayout,
  set_layout_mode: AIOperationStatus.ConfiguringLayout,
  set_notebook_mode: AIOperationStatus.ConfiguringLayout,
  set_notebook_chart_sync: AIOperationStatus.ConfiguringLayout,
  set_cell_autorefresh: AIOperationStatus.ConfiguringAutoRefresh,
  set_notebook_autorefresh: AIOperationStatus.ConfiguringAutoRefresh,
  set_cell_chart_config: AIOperationStatus.ConfiguringChart,
  set_cell_visual: AIOperationStatus.ConfiguringChart,
  set_cell_custom_chart: AIOperationStatus.ConfiguringChart,
  set_cell_interactions: AIOperationStatus.ConfiguringChart,
  set_cell_highlight_config: AIOperationStatus.ConfiguringHighlight,
  set_cell_formats: AIOperationStatus.ConfiguringHighlight,
})

export const toolStatusOf = (toolName: string): AIOperationStatus | null => {
  toolStatuses ??= buildToolStatuses()
  return ownValue(toolStatuses, toolName) ?? null
}

// Why the bridge provider aborts a call whose answer goes on.
export const TOOL_DEADLINE_REASON = "deadline_exceeded"
export const PERMISSIONS_REVOKED_REASON = "permissions_revoked"

// How the step of a call that was cut off ends, for the user.
export const cutOffOutcome = (reason: unknown): StatusArgs => {
  switch (reason) {
    case TOOL_DEADLINE_REASON:
      return { failed: "Timed out." }
    case PERMISSIONS_REVOKED_REASON:
      return { cancelled: "Stopped: a permission was lowered." }
    default:
      return { cancelled: "Cancelled." }
  }
}

const ERROR_DETAIL_LIMIT = 300

// A refusal tells the agent what to do next. The user needs only the reason.
const REFUSALS_FOR_USER: [code: string, text: string][] = [
  ["STATE_STALE:", "Not done: the notebook changed in the meantime."],
  ["STATE_NOT_FETCHED:", "Not done: the notebook had not been read first."],
]
const GLOBAL_VARIABLE_REFUSALS: Record<string, string> = {
  state_stale: "Not done: global variables changed in the meantime.",
  state_not_fetched: "Not done: global variables had not been read first.",
}
const RE_SYNC_INSTRUCTION = /\s*Call get_\w+ (?:to|first) [\s\S]*$/
const TELL_USER_INSTRUCTION = /\s*Tell the user [\s\S]*$/
const PERMISSION_LABELS: Record<string, string> = {
  grantSchemaAccess: "Schema access",
  read: "Read",
  write: "Write",
}
const NEXT_TURN_GRANT_RE =
  /\s*The '(grantSchemaAccess|read|write)' permission is granted, but it starts with the user's next message\.?$/

const permissionDenialForUser = (detail: string): string => {
  const nextTurnMatch = NEXT_TURN_GRANT_RE.exec(detail)
  const base = nextTurnMatch ? detail.slice(0, nextTurnMatch.index) : detail
  const permissionMatch = /'(grantSchemaAccess|read|write)'/.exec(base)
  const label = permissionMatch
    ? PERMISSION_LABELS[permissionMatch[1]]
    : base.includes("Read permission")
      ? "Read"
      : null
  if (nextTurnMatch) {
    const nextLabel = PERMISSION_LABELS[nextTurnMatch[1]]
    if (label && label !== nextLabel) {
      return `Not allowed in this turn: ${label} permission is off. ${nextLabel} permission starts with your next message.`
    }
    return `Not allowed in this turn: ${nextLabel} permission starts with your next message.`
  }
  return label
    ? `Not allowed: ${label} permission is off.`
    : "Not allowed: missing required permission."
}

const forUser = (
  detail: string,
  errorCode: string | undefined,
  toolName: string | undefined,
): string => {
  if (detail.startsWith("PERMISSION_DENIED:")) {
    return permissionDenialForUser(detail)
  }
  const refusal = REFUSALS_FOR_USER.find(([code]) => detail.startsWith(code))
  if (refusal) {
    return refusal[1]
  }
  if (toolName === "apply_global_variables" && errorCode) {
    const globalRefusal = ownValue(GLOBAL_VARIABLE_REFUSALS, errorCode)
    if (globalRefusal) {
      return globalRefusal
    }
    if (errorCode === "persist_failed") {
      return detail
        .replace(TELL_USER_INSTRUCTION, "")
        .replace(RE_SYNC_INSTRUCTION, "")
    }
  }
  return detail.replace(RE_SYNC_INSTRUCTION, "")
}

// The short reason a failed tool result gives, for the user. Tools return
// either plain text or JSON with a message.
export const toolErrorDetail = (content: string, toolName?: string): string => {
  let detail = content.trim()
  let errorCode: string | undefined
  try {
    const parsed: unknown = JSON.parse(detail)
    if (parsed && typeof parsed === "object") {
      const { error_code, message, error, reason } = parsed as Record<
        string,
        unknown
      >
      if (typeof error_code === "string") errorCode = error_code
      const text = [message, error, reason].find(
        (value): value is string => typeof value === "string",
      )
      if (text) detail = text
    }
  } catch {
    // Plain text
  }
  detail = forUser(detail, errorCode, toolName)
  return detail.length > ERROR_DETAIL_LIMIT
    ? `${detail.slice(0, ERROR_DETAIL_LIMIT - 1)}…`
    : detail
}

// A run whose result was not recorded because the notebook changed under it
// was interrupted; it did not fail.
const UNRECORDED_RUN_STEP: Record<
  NonNullable<RunCellSummary["interruption"]>,
  string
> = {
  cell_changed: "Result not recorded: the cell's SQL changed.",
  user_changed: "Result not recorded: the notebook changed.",
  mounted: "Result not recorded: the notebook was opened.",
  agent_opened: "Result not recorded: the notebook was opened.",
}

export type CellRunOutcome = { failed: string } | { cancelled: string }

export const cellRunFailure = (
  canRead: boolean,
  detail: string | undefined,
): CellRunOutcome => ({
  failed:
    canRead && detail ? toolErrorDetail(detail) : "Cell execution failed.",
})

// How the step of a cell run ends, for the user: null for a run that
// succeeded, undefined for a cell without a query, like a lone comment.
export const cellRunOutcome = (
  summary: RunCellSummary,
  canRead: boolean,
): CellRunOutcome | null | undefined => {
  if (summary.denied !== undefined)
    return {
      failed: toolErrorDetail(
        runDenialForAgent(canRead, summary.denied, summary.deniedCode),
      ),
    }
  if (summary.skipped !== undefined)
    return {
      cancelled: "Not run: write statements are never run automatically.",
    }
  if (summary.success) return null
  const error = summary.results.find((result) => result.startsWith("ERROR:"))
  if (
    !error &&
    (summary.cancelled !== undefined || summary.results.includes("cancelled"))
  )
    // A discarded result can also have zero queries. Only a verified
    // pre-launch cancellation tells us that nothing ran.
    return {
      cancelled:
        summary.queryCount === 0 && !summary.unverified
          ? "Cell run cancelled before it started."
          : "Cell run cancelled.",
    }
  if (!error && summary.interruption !== undefined)
    return { cancelled: UNRECORDED_RUN_STEP[summary.interruption] }
  if (summary.queryCount === 0 && !summary.unverified) return undefined
  return cellRunFailure(canRead, error)
}

// One outcome for the step of a call that ran several cells: each reason
// once, with the number of cells it applies to, failures first. A cell without
// a query does not count.
export const cellRunsOutcome = (
  runs: (CellRunOutcome | null | undefined)[],
): CellRunOutcome | null => {
  const outcomes = runs.filter((outcome) => outcome !== undefined)
  const reasonsOf = (kind: "failed" | "cancelled") => {
    const counts = new Map<string, number>()
    for (const outcome of outcomes) {
      if (!outcome || !(kind in outcome)) continue
      const reason = Object.values(outcome)[0]
      counts.set(reason, (counts.get(reason) ?? 0) + 1)
    }
    return Array.from(counts, ([reason, count]) =>
      outcomes.length === 1
        ? reason
        : `${count} of ${outcomes.length} cells: ${reason}`,
    ).join("\n")
  }
  const failed = toolErrorDetail(reasonsOf("failed"))
  const cancelled = reasonsOf("cancelled")
  if (failed) return { failed: cancelled ? `${failed}\n${cancelled}` : failed }
  return cancelled ? { cancelled } : null
}
