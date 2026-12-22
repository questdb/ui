import isEqual from "lodash.isequal"
import type { NotebookCell } from "../../../../store/notebook"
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

// What each cell field holds: what the user wrote into the cell ("content"),
// or what the notebook keeps about it: its place, runs, sizes and view
// ("state"). Every field is listed, so a new one has to say which it is.
const CELL_FIELD_KINDS: Record<keyof NotebookCell, "content" | "state"> = {
  id: "state",
  position: "state",
  value: "content",
  name: "content",
  type: "content",
  editorViewState: "state",
  result: "state",
  topHeight: "state",
  bottomHeight: "state",
  topResized: "state",
  bottomResized: "state",
  // The notebook sets and clears these itself: the result pane's reserved
  // space, and a transferred chart's wait for its first frame.
  reserveResultPane: "state",
  deferInitialDraw: "state",
  spotlightEditorRatio: "state",
  mode: "content",
  chartConfig: "content",
  highlightConfig: "content",
  autoRefresh: "content",
  timeRange: "content",
  timeShift: "content",
  showTimeRange: "content",
  formats: "content",
  interactions: "content",
  paneView: "state",
  lastRunStatus: "state",
  lastRunError: "state",
}

const CELL_CONTENT_FIELDS = (
  Object.keys(CELL_FIELD_KINDS) as (keyof NotebookCell)[]
).filter((field) => CELL_FIELD_KINDS[field] === "content")

// Undo of an add moves the cells to the redo stack, which the next recorded
// change drops for good. So it never takes a cell whose content the user
// changed since the add, e.g. by typing SQL into it.
const changedSinceAdded = (entry: CellListEntry, cells: NotebookCell[]) =>
  entry.placements.some(({ cell: added }) => {
    const live = cells.find((cell) => cell.id === added.id)
    return (
      live !== undefined &&
      CELL_CONTENT_FIELDS.some((field) => !isEqual(live[field], added[field]))
    )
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
