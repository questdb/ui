import isEqual from "lodash.isequal"
import type { NotebookCell } from "../../../store/notebook"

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

export const isCellContent = (field: keyof NotebookCell) =>
  CELL_FIELD_KINDS[field] === "content"

const CELL_CONTENT_FIELDS = (
  Object.keys(CELL_FIELD_KINDS) as (keyof NotebookCell)[]
).filter(isCellContent)

export const sameCellContent = (a: NotebookCell, b: NotebookCell) =>
  CELL_CONTENT_FIELDS.every((field) => isEqual(a[field], b[field]))
