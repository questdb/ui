import type { NotebookCell } from "../../../../store/notebook"
import { sameCellContent } from "../cellContent"
import type { CellPlacement } from "../notebookUtils"
import type { Arrangement } from "./cellArrangement"
import {
  peekRedoEntry,
  peekUndoEntry,
  settleRedo,
  settleUndo,
  type CellListEntry,
  type UndoEntry,
} from "./notebookUndoHistory"

// Undo of an add moves the cells to the redo stack, which the next recorded
// change drops for good. So it never takes a cell whose content the user
// changed since the add, e.g. by typing SQL into it.
const changedSinceAdded = (entry: CellListEntry, cells: NotebookCell[]) =>
  entry.placements.some(({ cell: added }) => {
    const live = cells.find((cell) => cell.id === added.id)
    return live !== undefined && !sameCellContent(live, added)
  })

// What an undo or redo did, so the UI can select and announce it. The UI
// reads the cell that takes the place of removed ones from the notebook as
// the user saw it before the step (neighbourOfRemovedCells).
export type HistoryStep =
  | { kind: "empty" }
  | { kind: "stale" }
  | { kind: "inserted"; cellIds: string[] }
  | { kind: "removed"; cellIds: string[] }
  | { kind: "arranged"; cellIds: string[]; arrangement: Arrangement }

export type HistoryStepDeps = {
  cells: NotebookCell[]
  detach: (cellIds: string[]) => CellPlacement[] | undefined
  attach: (placements: CellPlacement[]) => string[] | undefined
  arrange: (arrangement: Arrangement) => boolean
}

// Undo does the opposite of the entry's change and redo does it again. A
// removal reads the cells as they are now, so a redo brings back the latest
// content. An entry that no longer fits the document is dropped, as is the
// add of a cell the user changed since: the cell stays, and the next undo
// reaches the change before it, which leaves the cell in its place.
export const stepUndoHistory = (
  bufferId: number,
  from: "undo" | "redo",
  deps: HistoryStepDeps,
): HistoryStep => {
  const { cells, detach, attach, arrange } = deps
  const entry =
    from === "undo" ? peekUndoEntry(bufferId) : peekRedoEntry(bufferId)
  if (!entry) return { kind: "empty" }
  const settleStack = from === "undo" ? settleUndo : settleRedo
  // An entry that does not apply leaves the document as it is now.
  const presentCellIds = new Set(cells.map((cell) => cell.id))
  const settle = (applied: UndoEntry | undefined) =>
    settleStack(bufferId, applied, presentCellIds)
  if (entry.change === "arrange") {
    const arrangement = from === "undo" ? entry.before : entry.after
    const arranged = arrange(arrangement)
    settle(arranged ? entry : undefined)
    return arranged
      ? { kind: "arranged", cellIds: entry.cellIds, arrangement }
      : { kind: "stale" }
  }
  const cellIds = entry.placements.map(({ cell }) => cell.id)
  const removes = (entry.change === "insert") === (from === "undo")
  if (removes) {
    if (from === "undo" && changedSinceAdded(entry, cells)) {
      settle(undefined)
      return { kind: "stale" }
    }
    const placements = detach(cellIds)
    settle(placements && { ...entry, placements })
    return placements ? { kind: "removed", cellIds } : { kind: "stale" }
  }
  const attached = attach(entry.placements)
  settle(attached && entry)
  return attached ? { kind: "inserted", cellIds } : { kind: "stale" }
}
