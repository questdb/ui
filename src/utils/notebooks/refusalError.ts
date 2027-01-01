import type { Refusal } from "../../store/storeChange"
import { NotebookToolError } from "./notebookToolError"

/**
 * What an agent is told of an edit of a notebook that was not stored. Its text
 * holds nothing that needs Read.
 */
export const refusalError = (
  bufferId: number,
  refusal: Refusal,
  // An open notebook shows an edit that storage has no room for, and keeps it.
  { isOpen }: { isOpen: boolean },
): Error => {
  switch (refusal.kind) {
    case "full":
      return new NotebookToolError(
        "persist_failed",
        isOpen
          ? "The change is applied in the open notebook but was not saved. The browser storage may be full."
          : "The change could not be saved, and nothing was changed. The browser storage may be full.",
      )
    case "storage_error":
      return new NotebookToolError(
        "persist_failed",
        isOpen
          ? "The change is applied in the open notebook but was not saved due to a browser storage error."
          : "The change could not be saved due to a browser storage error, and nothing was changed.",
      )
    case "archived":
      return new NotebookToolError(
        "archived",
        `Notebook ${bufferId} was archived while this edit was in flight; nothing was changed. Call get_notebook_state to re-sync, then retry.`,
      )
    case "deleted":
      return new NotebookToolError(
        "deleted",
        `Notebook ${bufferId} no longer exists.`,
      )
    // An edit is made again when the shared variables changed, so only a
    // stopped one ends with this.
    case "globals_changed":
    case "stopped":
      return new DOMException("Aborted", "AbortError")
  }
}
