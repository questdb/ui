import {
  NotebookToolError,
  type NotebookToolErrorCode,
} from "./notebookToolError"

// Agent-facing recovery texts shared by the in-app dispatcher and the MCP
// gate — the deny message doubles as the instruction that unblocks the tool.

// Both the console agent and MCP clients receive these hints. A tool one of
// them lacks (bridge 0.5.0 lacks restore_tab and delete_tab; the console agent
// lacks get_workspace_state) is named "if you have it", next to a way without
// it.
export const notebookErrorHint = (code: NotebookToolErrorCode): string => {
  switch (code) {
    case "archived":
      return "The tab is closed. Ask the user whether to reopen it; if they agree, call restore_tab if you have it (otherwise ask them to reopen it from the Tabs panel), then retry."
    case "deleted":
      return "The tab no longer exists. Re-read <workspace> (call get_workspace_state if you have it) to pick a valid buffer_id, or call create_notebook to start fresh."
    case "unknown_buffer":
      return "The buffer id is unknown. Call create_notebook or confirm the id from <notebook_context>."
    case "not_a_notebook":
      return "The buffer is not a notebook. Use create_notebook to scaffold one."
    case "activation_failed":
      return "Could not switch to the notebook tab. Ask the user to reopen it."
    case "tabs_locked":
      return "A script is running. Wait for it to finish before switching tabs, then retry."
    case "unknown_cell":
      return "The cell id is not in the notebook. Call list_cells to resync, then retry."
    case "workspace_unavailable":
      return "The notebook workspace is not ready yet. Retry in a moment."
    case "last_tab":
      return "This is the only open tab and cannot be closed or deleted. Call create_notebook first, then retry."
    case "tab_limit":
      return "The tab limit is reached. Tell the user and offer to delete closed tabs (archived: true in <workspace>). Delete only the tabs the user explicitly agrees to remove: call delete_tab if you have it, otherwise ask them to delete those tabs from the Tabs panel. Then retry."
    case "last_cell":
      return "A notebook must keep at least one cell. Use update_cell to clear or replace it instead of deleting the last cell."
    case "mounted_mid_edit":
      return "The notebook was opened while this edit was in flight. Call get_notebook_state to re-sync, then retry."
    case "cell_limit":
      return "The notebook is at its cell limit. Delete a cell first, or restructure with apply_notebook_state."
    case "cell_too_large":
      return "The value exceeds the per-cell line limit. Split it across multiple cells."
    case "persist_failed":
      return "The change is not saved to local storage. Tell the user to free up space (clear old query history or notebooks). Call get_notebook_state to re-sync before you repeat the change: an open notebook can hold it already, and saves it with its next edit."
    case "validation_unavailable":
      return "Check the connection to QuestDB, then retry."
    case "validation":
      return "Fix the request as the message describes, then retry."
    default:
      return "Notebook tool failed."
  }
}

const STALE_RETRY_GUIDANCE =
  "When retrying apply_notebook_state, set preserve_value:true for every cell " +
  "you are not changing; re-read cells you will rewrite with " +
  "get_cell (get_full_content: true) first so the user's edits survive."

export const STATE_NOT_FETCHED_MESSAGE =
  "STATE_NOT_FETCHED: Call get_notebook_state for this buffer_id first to " +
  "see its current cells and any user edits. Then retry this tool."

export const STATE_STALE_MESSAGE =
  "STATE_STALE: The user changed this notebook since your last fetch. Call " +
  "get_notebook_state for this buffer_id to re-sync, then retry this tool. " +
  STALE_RETRY_GUIDANCE

type NotebookErrorResult = { content: string; is_error: true }

export const notebookErrorMessageForAgent = (
  error: NotebookToolError,
  canRead: boolean,
) =>
  !canRead && error.code === "persist_failed"
    ? "The notebook change could not be saved to local storage."
    : error.message

// What the agent receives for a NotebookToolError, on both surfaces.
export const notebookToolErrorResult = (
  error: NotebookToolError,
  canRead = true,
): NotebookErrorResult => ({
  is_error: true,
  content: JSON.stringify({
    error_code: error.code,
    message:
      error.code === "validation"
        ? `VALIDATION_ERROR: ${error.message}`
        : notebookErrorMessageForAgent(error, canRead),
    hint: notebookErrorHint(error.code),
  }),
})

export const validationErrorResult = (message: string): NotebookErrorResult =>
  notebookToolErrorResult(new NotebookToolError("validation", message))

const errorResult = (
  error_code: string,
  message: string,
): NotebookErrorResult => ({
  content: JSON.stringify({ error_code, message }),
  is_error: true,
})

export const staleNotebookResult = (
  causeKind: "user" | "other_writer" = "user",
): NotebookErrorResult =>
  errorResult(
    "stale",
    causeKind === "other_writer"
      ? "STATE_STALE: Another edit changed this notebook since your last fetch. Call " +
          "get_notebook_state for this buffer_id to re-sync, then retry this tool. " +
          STALE_RETRY_GUIDANCE
      : STATE_STALE_MESSAGE,
  )

// A full read must refresh the apply target, which may no longer be active.
export const applyStaleNotebookResult = (
  bufferId: number,
  causeKind: "user" | "other_writer" = "user",
): NotebookErrorResult =>
  errorResult(
    "stale",
    (causeKind === "other_writer"
      ? "STATE_STALE: Another edit changed the notebook while applying. "
      : "STATE_STALE: The user changed the notebook while applying. ") +
      `Call get_notebook_state for buffer_id ${bufferId} to re-sync, then retry. ` +
      STALE_RETRY_GUIDANCE,
  )

export const notFetchedNotebookResult = (): NotebookErrorResult =>
  errorResult("state_not_fetched", STATE_NOT_FETCHED_MESSAGE)

// The console's own assistant gets this one. INVALID_BUFFER_ID_MESSAGE is what
// an MCP client gets.
export const invalidBufferIdResult = (): NotebookErrorResult =>
  errorResult(
    "invalid_buffer_id",
    "buffer_id must be the numeric id of an existing notebook. Read " +
      "<workspace> to find it, then retry.",
  )

export const INVALID_BUFFER_ID_MESSAGE =
  "INVALID_BUFFER_ID: buffer_id must be the numeric id of an existing " +
  "notebook. Call get_workspace_state to find it, then retry this tool."
