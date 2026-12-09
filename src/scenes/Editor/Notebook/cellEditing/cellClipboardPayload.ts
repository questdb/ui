import type { NotebookCell, NotebookSettings } from "../../../../store/notebook"
import type { PastedCell } from "../../../../utils/notebooks/notebookController"
import { getCellRunStatus } from "../../../../utils/ai/runStatus"
import { getQueriesFromText } from "../../Monaco/utils"
import { snapshotResultsMatchQueries } from "../statementIdentity"
import {
  sanitizeNotebookCell,
  validateNotebookCell,
} from "../notebookCellSanitizer"

export const CELL_CLIPBOARD_MIME = "application/x-questdb-notebook-cells"

const PAYLOAD_FORMAT = "questdb.notebook.cells"
const PAYLOAD_VERSION = 1

export type CopiedCell = PastedCell & {
  // The source's last run succeeded with the SQL the cell holds, so the
  // paste runs it to show the rows again.
  runAfterPaste?: boolean
}

export type CellClipboardPayload = {
  cells: CopiedCell[]
}

// A copy holds the cell's content and presentation, not its rows or run
// history: the pasted cell has not run in its notebook until the paste runs
// it, and that run records its own history. Nor does it wait for a transfer
// snapshot: that belongs to the transferred cell's id, so a pasted chart
// draws like any new one, from this tab or from another.
const toCopiedCell = (cell: NotebookCell): NotebookCell => {
  const {
    result: _result,
    editorViewState: _editorViewState,
    lastRunStatus: _lastRunStatus,
    lastRunError: _lastRunError,
    deferInitialDraw: _deferInitialDraw,
    ...copied
  } = cell
  return copied
}

// Only rows of a successful run of the SQL the cell holds are fetched again.
// A stopped or failed run, a run still in flight, SQL edited since its run,
// or rows not loaded to compare with, leave the run to the user. The status
// is the one agents read as last_run_status: a run in flight reads as
// running, though its cell keeps the previous run's stamp, maybe of other
// SQL, until it ends.
const ranItsSql = (cell: NotebookCell): boolean =>
  getCellRunStatus(cell).status === "success" &&
  cell.result != null &&
  snapshotResultsMatchQueries(
    cell.result.results,
    getQueriesFromText(cell.value),
  )

// A chart fetches by itself, and markdown never runs.
export const shouldRunAfterPaste = ({
  cell,
  runAfterPaste,
}: CopiedCell): boolean =>
  runAfterPaste === true && cell.type !== "markdown" && cell.mode !== "draw"

export const buildCellClipboardPayload = (
  cells: NotebookCell[],
  settings: NotebookSettings,
): CellClipboardPayload => {
  const gridWidthOf = (cellId: string) =>
    settings.layoutMode === "grid"
      ? settings.layout?.find((item) => item.i === cellId)?.w
      : undefined
  return {
    cells: cells.map((cell) => ({
      cell: toCopiedCell(cell),
      gridWidth: gridWidthOf(cell.id),
      runAfterPaste: ranItsSql(cell),
    })),
  }
}

export const serializeCellClipboardPayload = (
  payload: CellClipboardPayload,
): string =>
  JSON.stringify({
    format: PAYLOAD_FORMAT,
    version: PAYLOAD_VERSION,
    cells: payload.cells,
  })

export const cellClipboardPlainText = (payload: CellClipboardPayload): string =>
  payload.cells.map(({ cell }) => cell.value).join("\n\n")

const parseCopiedCell = (item: unknown, index: number): CopiedCell | null => {
  if (typeof item !== "object" || item === null) return null
  const { cell, gridWidth, runAfterPaste } = item as Record<string, unknown>
  if (validateNotebookCell(cell, index) !== true) return null
  return {
    cell: sanitizeNotebookCell(cell as Record<string, unknown>, index),
    gridWidth:
      typeof gridWidth === "number" &&
      Number.isInteger(gridWidth) &&
      gridWidth > 0
        ? gridWidth
        : undefined,
    runAfterPaste: runAfterPaste === true,
  }
}

const parseJson = (raw: string): unknown => {
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

export const parseCellClipboardPayload = (
  raw: string,
): CellClipboardPayload | null => {
  const parsed = parseJson(raw)
  if (typeof parsed !== "object" || parsed === null) return null
  const { format, version, cells } = parsed as Record<string, unknown>
  if (format !== PAYLOAD_FORMAT || version !== PAYLOAD_VERSION) return null
  if (!Array.isArray(cells) || cells.length === 0) return null
  const copiedCells = cells.map(parseCopiedCell)
  if (copiedCells.some((cell) => cell === null)) return null
  return {
    cells: copiedCells as CopiedCell[],
  }
}
