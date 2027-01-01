import isEqual from "lodash.isequal"
import type { NotebookCell } from "../../../store/notebook"
import { isRecord } from "../../../utils/values"

type CellField = keyof NotebookCell

// What each cell field holds: what the user wrote into the cell ("content"),
// also as a part of its time, which is one value ("time"), or what the notebook
// keeps about it: its place, runs, sizes and view ("state"). Every field is
// listed, so a new one has to say it.
const CELL_FIELDS: Record<CellField, "content" | "time" | "state"> = {
  id: "state",
  position: "state",
  value: "content",
  name: "content",
  type: "content",
  editorViewState: "state",
  result: "state",
  topHeight: "state",
  topResized: "state",
  bottomHeight: "state",
  bottomResized: "state",
  // The notebook sets and clears these itself: the result pane's reserved
  // space, and a transferred chart's wait for its first frame.
  reserveResultPane: "state",
  deferInitialDraw: "state",
  spotlightEditorRatio: "state",
  // A cell keeps its chart while it shows a table, so each is valid alone.
  mode: "content",
  chartConfig: "content",
  highlightConfig: "content",
  autoRefresh: "content",
  timeRange: "time",
  timeShift: "time",
  formats: "content",
  interactions: "content",
  paneView: "state",
  lastRunStatus: "state",
  lastRunError: "state",
}

const fieldsOf = (kind: "content" | "time"): CellField[] =>
  (Object.keys(CELL_FIELDS) as CellField[]).filter(
    (field) => CELL_FIELDS[field] === kind,
  )
const CONTENT_PIECES = [
  ...fieldsOf("content").map((field) => [field]),
  fieldsOf("time"),
]

const withoutUndefined = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withoutUndefined)
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, entry]) =>
      entry === undefined ? [] : [[key, withoutUndefined(entry)]],
    ),
  )
}

// A cleared setting can be stored as undefined or left out: both are unset.
export const sameValue = (a: unknown, b: unknown): boolean =>
  isEqual(a, b) || isEqual(withoutUndefined(a), withoutUndefined(b))

const sameFields = (
  a: NotebookCell,
  b: NotebookCell,
  fields: CellField[],
): boolean => fields.every((field) => sameValue(a[field], b[field]))

export const sameCellContent = (a: NotebookCell, b: NotebookCell) =>
  CONTENT_PIECES.every((piece) => sameFields(a, b, piece))

// Whether the same content of a cell was changed to different values in two
// versions of it. `before` is the cell that both started from, if there is one.
const contentConflicts = (
  current: NotebookCell,
  before: NotebookCell | undefined,
  next: NotebookCell,
): boolean =>
  CONTENT_PIECES.some(
    (piece) =>
      !sameFields(current, next, piece) &&
      (!before ||
        (!sameFields(current, before, piece) &&
          !sameFields(next, before, piece))),
  )

const byId = (cells: NotebookCell[]) =>
  new Map(cells.map((cell) => [cell.id, cell]))

/**
 * Whether a change of `cells` that was made for `before`, and gives `after`,
 * replaces or deletes what was written into a cell since.
 */
export const undoesCellEdit = (
  before: NotebookCell[],
  cells: NotebookCell[],
  after: NotebookCell[],
): boolean => {
  const [old, next] = [byId(before), byId(after)]
  return cells.some((cell) => {
    const [was, own] = [old.get(cell.id), next.get(cell.id)]
    if (own) return contentConflicts(cell, was, own)
    return !was || !sameCellContent(was, cell)
  })
}
