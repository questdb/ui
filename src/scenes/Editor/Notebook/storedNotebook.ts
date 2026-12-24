import isEqual from "lodash.isequal"
import type { NotebookCell, NotebookViewState } from "../../../store/notebook"
import { NotebookStateChangedError } from "../../../utils/notebooks/notebookFreshness"
import { isCellContent, sameCellContent } from "./cellContent"
import { withVariableSettings } from "./variables/storedVariables"

const conflict = () => {
  throw new NotebookStateChangedError(
    "This notebook changed in another tab. Your edits were not saved. Copy them before reopening the notebook.",
  )
}

// Diff against the last document this tab saved, not the last row observed:
// seeing another tab's edit does not put that edit into the mounted editor.
const changedFields = <T extends object>(
  stored: T,
  saved: T,
  current: T,
  isContent: (key: keyof T) => boolean = () => true,
): T => {
  const next = { ...stored }
  for (const key of Object.keys({ ...saved, ...current }) as (keyof T)[]) {
    if (isEqual(current[key], saved[key])) continue
    if (
      !isEqual(stored[key], saved[key]) &&
      !isEqual(stored[key], current[key])
    ) {
      // Different cursors, measured heights or focus are normal across
      // mounted editors. Keep the stored state; do not reject a SQL edit.
      if (isContent(key)) conflict()
      continue
    }
    if (current[key] === undefined) delete next[key]
    else next[key] = current[key]
  }
  return next
}

const byId = (cells: NotebookCell[]) =>
  new Map(cells.map((cell) => [cell.id, cell]))
const sameOrder = (a: NotebookCell[], b: NotebookCell[]) =>
  a.length === b.length && a.every(({ id }, i) => id === b[i].id)

const cellsToStore = (
  stored: NotebookCell[],
  saved: NotebookCell[],
  current: NotebookCell[],
): NotebookCell[] => {
  if (isEqual(saved, stored)) return current
  const reordered = !sameOrder(saved, current)
  if (reordered && !sameOrder(stored, saved) && !sameOrder(stored, current))
    conflict()
  const before = byId(saved)
  const latest = byId(stored)
  const draft = byId(current)
  for (const cell of saved) {
    const local = draft.get(cell.id)
    const peer = latest.get(cell.id)
    if (
      (!local && peer && !sameCellContent(cell, peer)) ||
      (!peer && local && !sameCellContent(cell, local))
    )
      conflict()
  }
  return (reordered ? current : stored).map((cell) => {
    const original = before.get(cell.id)
    const peer = latest.get(cell.id)
    const local = draft.get(cell.id)
    if (!peer || !local) return cell
    if (!original) {
      if (!isEqual(peer, local)) conflict()
      return cell
    }
    return changedFields(peer, original, local, isCellContent)
  })
}

// All three views are persisted payloads (no transient result sets). Variables
// and the time range have a separate baseline and are applied by the caller.
export const notebookDocumentToStore = (
  { cells, settings, ...stored }: NotebookViewState,
  { cells: before, settings: previous, ...saved }: NotebookViewState,
  { cells: edited, settings: next, ...current }: NotebookViewState,
): NotebookViewState => ({
  ...changedFields(stored, saved, current, (key) => key !== "focusedCellId"),
  cells: cellsToStore(cells, before, edited),
  settings: changedFields(
    withVariableSettings(settings ?? {}, {}),
    withVariableSettings(previous ?? {}, {}),
    withVariableSettings(next ?? {}, {}),
  ),
})
