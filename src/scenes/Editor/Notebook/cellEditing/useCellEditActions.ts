import { useCallback } from "react"
import { MAX_NOTEBOOK_CELLS } from "../../../../store/notebook"
import { toast } from "../../../../components/Toast"
import { useNotebookTelemetry } from "../useNotebookTelemetry"
import { ConsoleEvent } from "../../../../modules/ConsoleEventTracker/events"
import {
  emitUserAction,
  signalUserEdit,
} from "../../../../utils/notebooks/notebookAIBridge"
import { useNotebookActions, useNotebookBufferId } from "../NotebookProvider"
import {
  buildCellClipboardPayload,
  CELL_CLIPBOARD_MIME,
  cellClipboardPlainText,
  serializeCellClipboardPayload,
  shouldRunAfterPaste,
  type CellClipboardPayload,
} from "./cellClipboardPayload"
import {
  CELL_SHORTCUT_LABELS,
  hasOpenModalIn,
  type CellActionShortcut,
} from "./cellShortcut"
import { setCopiedCells } from "./copiedCellsStore"
import { showUndoToast } from "./undoToast"
import { peekRedoEntry, peekUndoEntry } from "../undo/notebookUndoHistory"
import { neighbourOfRemovedCells, resolveCellView } from "../notebookUtils"
import type { NotebookCell, NotebookSettings } from "../../../../store/notebook"
import type { Arrangement } from "../undo/cellArrangement"
import { writeClipboardData } from "./systemClipboard"
import { findMissingVariables } from "./missingVariables"
import { cellTimeEntries } from "../variables/cellTime"
import { useGlobalVariablesActions } from "../variables/globals/GlobalVariablesProvider"
import {
  markCellActionStart,
  userMovedOnSince,
  type CellActionStart,
} from "./cellActionStart"

export type CellEditMethod = "shortcut" | "menu" | "button" | "toast"

const PASTE_HINT = `${CELL_SHORTCUT_LABELS.paste} to paste.`

// Confirmations and warnings close sooner than the default. The cut and
// delete toasts keep the default, to leave time for their Undo button.
const BRIEF_TOAST_MS = 2000

type HistoryDirection = "undo" | "redo"

// One warning at a time, however often the user presses the key.
const warnCannotStep = (direction: HistoryDirection) =>
  toast.warning(`Cannot ${direction} this change.`, {
    toastId: "notebook-history-stale",
    autoClose: BRIEF_TOAST_MS,
  })

// Why an undo or redo may not run now. A step can change any cell, so it
// runs only while the user sees the notebook's cells: not behind a settings
// drawer, whose unsaved settings a removed cell would take with it, and not
// in a maximized cell, which hides the others.
type HistoryStepBlock = "drawer" | "maximized"

const historyStepBlockOf = (
  maximizedCellId: string | null,
): HistoryStepBlock | null => {
  if (hasOpenModalIn(document.querySelector("[data-notebook-root]"))) {
    return "drawer"
  }
  return maximizedCellId === null ? null : "maximized"
}

const HISTORY_STEP_BLOCK_HINT: Record<HistoryStepBlock, string> = {
  drawer: "Close the settings drawer",
  maximized: "Restore the maximized cell",
}

const warnBlockedStep = (
  direction: HistoryDirection,
  block: HistoryStepBlock,
) =>
  toast.warning(`${HISTORY_STEP_BLOCK_HINT[block]} to ${direction}.`, {
    toastId: "notebook-history-blocked",
    autoClose: BRIEF_TOAST_MS,
  })

// Duplicate, cut and paste wait while a cell is maximized, from every entry,
// so that no copy, cut or paste happens behind the maximized view. Each says
// so, as an undo does. Delete and copy still run there.
type CellListEdit = "duplicate" | "cut" | "paste"

// One warning per edit at a time: a toast id that is up drops a new toast,
// so the edits do not share one.
const warnEditInMaximizedCell = (edit: CellListEdit) =>
  toast.warning(`${HISTORY_STEP_BLOCK_HINT.maximized} to ${edit}.`, {
    toastId: `notebook-cell-${edit}-blocked`,
    autoClose: BRIEF_TOAST_MS,
  })

// The notebook as the user sees it: its cells, and how it shows them.
type NotebookView = { cells: NotebookCell[]; settings: NotebookSettings }

const cellWrapperOf = (cellId: string) =>
  document.querySelector<HTMLElement>(
    `[data-notebook-cell][data-cell-id="${CSS.escape(cellId)}"]`,
  )

export const useCellEditActions = () => {
  const {
    getCellsSnapshot,
    getSettings,
    deleteCell: removeFromNotebook,
    duplicateCell: duplicateInNotebook,
    pasteCells: pasteCellsAt,
    undo: undoInNotebook,
    redo: redoInNotebook,
    runCell,
    setFocusedCell,
    getMaximizedCellId,
    canEditStructure,
  } = useNotebookActions()
  const globals = useGlobalVariablesActions()
  const bufferId = useNotebookBufferId()
  const trackEvent = useNotebookTelemetry()

  // DOM focus keeps the shortcuts in the notebook: a menu action leaves it on
  // the page body, and a removed cell takes it with it. A cell that moved, or
  // took a removed cell's place, is also scrolled into view. A cell that is
  // not rendered, e.g. behind a maximized one, is not selected: the shortcuts
  // would act on it unseen. Nor is any cell once the user has moved on since
  // the action started, e.g. clicked into an editor while a duplicate copies
  // its rows: selection and focus stay where the user put them. These
  // actions select within their own call, which marks their start; an action
  // that awaits uses selectCellSetAfterAwait below.
  const selectCell = useCallback(
    (cellId: string, { reveal = false }: { reveal?: boolean } = {}) => {
      const start = markCellActionStart()
      requestAnimationFrame(() => {
        const wrapper = cellWrapperOf(cellId)
        if (!wrapper || userMovedOnSince(start)) return
        setFocusedCell(cellId)
        wrapper.focus({ preventScroll: true })
        if (reveal) wrapper.scrollIntoView({ block: "nearest" })
      })
    },
    [setFocusedCell],
  )

  // A cell list set after an await, outside any event handler, is rendered
  // by React in a task of its own, which can come after the next frame and
  // comes before the one after it. The cell is selected at once, since the
  // next shortcut acts on the selected cell, and gets DOM focus in the first
  // of those two frames that shows it.
  const selectCellSetAfterAwait = useCallback(
    (cellId: string, start: CellActionStart) => {
      if (userMovedOnSince(start) || getMaximizedCellId() !== null) return
      setFocusedCell(cellId)
      const focusOnceRendered = (framesLeft: number) =>
        requestAnimationFrame(() => {
          if (userMovedOnSince(start)) return
          const wrapper = cellWrapperOf(cellId)
          if (wrapper) {
            setFocusedCell(cellId)
            wrapper.focus({ preventScroll: true })
          } else if (framesLeft > 0) focusOnceRendered(framesLeft - 1)
        })
      focusOnceRendered(1)
    },
    [getMaximizedCellId, setFocusedCell],
  )

  // Whether a maximized cell stops the edit; if so, the user is told why.
  const refusedInMaximizedCell = useCallback(
    (edit: CellListEdit): boolean => {
      if (getMaximizedCellId() === null) return false
      warnEditInMaximizedCell(edit)
      return true
    },
    [getMaximizedCellId],
  )

  const viewOfNotebook = useCallback(
    (): NotebookView => ({
      cells: getCellsSnapshot(),
      settings: getSettings(),
    }),
    [getCellsSnapshot, getSettings],
  )

  // Every removal (delete, cut, an undo or redo) selects the cell the user
  // saw next to the removed ones, read from the view before they went: in a
  // grid, the layout places it, not the notebook's order. The next shortcut
  // acts on that cell, so it is scrolled into view.
  const announceRemoved = useCallback(
    (cellIds: string[], viewBefore: NotebookView) => {
      cellIds.forEach((cellId) =>
        emitUserAction({ kind: "user_deleted_cell", bufferId, cellId }),
      )
      const neighbourId = neighbourOfRemovedCells(
        viewBefore.cells,
        viewBefore.settings,
        cellIds,
      )
      if (neighbourId) selectCell(neighbourId, { reveal: true })
    },
    [bufferId, selectCell],
  )

  const announceInserted = useCallback(
    (cellIds: string[]) => {
      cellIds.forEach((cellId) =>
        emitUserAction({ kind: "user_added_cell", bufferId, cellId }),
      )
      selectCell(cellIds[cellIds.length - 1])
    },
    [bufferId, selectCell],
  )

  const announceArranged = useCallback(
    (cellIds: string[], arrangement: Arrangement) => {
      if (arrangement.order) {
        cellIds.forEach((cellId) =>
          emitUserAction({ kind: "user_moved_cell", bufferId, cellId }),
        )
      }
      if (arrangement.layout) {
        emitUserAction({ kind: "user_changed_grid_layout", bufferId })
      }
      if (arrangement.sizes) signalUserEdit(bufferId)
      selectCell(cellIds[0], { reveal: true })
    },
    [bufferId, selectCell],
  )

  // Every undo and redo entry (the toolbar, the shortcuts and the toast's
  // Undo) steps here, so they all run, refuse or say why alike. A step that
  // runs selects the cell it changed; one that does not run says why.
  const stepHistory = useCallback(
    (direction: HistoryDirection, method: CellEditMethod) => {
      if (!canEditStructure()) return
      const pending =
        direction === "undo" ? peekUndoEntry(bufferId) : peekRedoEntry(bufferId)
      if (!pending) return
      const block = historyStepBlockOf(getMaximizedCellId())
      if (block) {
        warnBlockedStep(direction, block)
        return
      }
      const viewBefore = viewOfNotebook()
      const step = direction === "undo" ? undoInNotebook() : redoInNotebook()
      if (step.kind === "empty") return
      if (step.kind === "stale") {
        warnCannotStep(direction)
        return
      }
      void trackEvent(
        direction === "undo"
          ? ConsoleEvent.NOTEBOOK_UNDO
          : ConsoleEvent.NOTEBOOK_REDO,
        { change: step.kind, method },
      )
      if (step.kind === "inserted") announceInserted(step.cellIds)
      else if (step.kind === "removed") {
        announceRemoved(step.cellIds, viewBefore)
      } else announceArranged(step.cellIds, step.arrangement)
    },
    [
      bufferId,
      canEditStructure,
      getMaximizedCellId,
      viewOfNotebook,
      trackEvent,
      undoInNotebook,
      redoInNotebook,
      announceInserted,
      announceRemoved,
      announceArranged,
    ],
  )

  const undo = useCallback(
    (method: CellEditMethod) => stepHistory("undo", method),
    [stepHistory],
  )

  const redo = useCallback(
    (method: CellEditMethod) => stepHistory("redo", method),
    [stepHistory],
  )

  // The toast is up only while its change is the newest one, so its Undo
  // steps that change.
  const offerUndo = useCallback(
    (message: string) => showUndoToast(bufferId, message, () => undo("toast")),
    [bufferId, undo],
  )

  // The cell that takes the removed cell's place becomes the selected one.
  // A notebook keeps its only cell, so that removal returns false.
  const removeCell = useCallback(
    (cellId: string): boolean => {
      const viewBefore = viewOfNotebook()
      if (viewBefore.cells.length <= 1) return false
      removeFromNotebook(cellId)
      announceRemoved([cellId], viewBefore)
      return true
    },
    [viewOfNotebook, removeFromNotebook, announceRemoved],
  )

  const putOnClipboard = useCallback(
    (cellId: string): CellClipboardPayload | null => {
      const cell = getCellsSnapshot().find((c) => c.id === cellId)
      if (!cell) return null
      const payload = buildCellClipboardPayload([cell], getSettings())
      setCopiedCells(payload)
      writeClipboardData({
        [CELL_CLIPBOARD_MIME]: serializeCellClipboardPayload(payload),
        "text/plain": cellClipboardPlainText(payload),
      })
      return payload
    },
    [getCellsSnapshot, getSettings],
  )

  const copyCell = useCallback(
    (cellId: string, method: CellEditMethod) => {
      if (!canEditStructure()) return
      const payload = putOnClipboard(cellId)
      if (!payload) return
      void trackEvent(ConsoleEvent.NOTEBOOK_CELL_COPY, {
        cellId,
        cellType: payload.cells[0].cell.type ?? "sql",
        method,
      })
      toast.success(`Cell copied. ${PASTE_HINT}`, {
        toastId: "notebook-cell-copied",
        autoClose: BRIEF_TOAST_MS,
      })
    },
    [canEditStructure, putOnClipboard, trackEvent],
  )

  const cutCell = useCallback(
    (cellId: string, method: CellEditMethod) => {
      if (!canEditStructure() || refusedInMaximizedCell("cut")) return
      const payload = putOnClipboard(cellId)
      if (!payload) return
      if (!removeCell(cellId)) {
        toast.warning(
          "Cannot remove the only cell. The cell is copied to clipboard.",
          { toastId: "notebook-cell-cut-blocked", autoClose: BRIEF_TOAST_MS },
        )
        return
      }
      void trackEvent(ConsoleEvent.NOTEBOOK_CELL_CUT, {
        cellId,
        cellType: payload.cells[0].cell.type ?? "sql",
        method,
      })
      offerUndo(`Cell cut. ${PASTE_HINT}`)
    },
    [
      canEditStructure,
      refusedInMaximizedCell,
      putOnClipboard,
      removeCell,
      offerUndo,
      trackEvent,
    ],
  )

  const warnCellLimit = useCallback(() => {
    void trackEvent(ConsoleEvent.NOTEBOOK_CELL_LIMIT_REACHED)
    toast.warning(`Notebook limit of ${MAX_NOTEBOOK_CELLS} cells reached`, {
      autoClose: BRIEF_TOAST_MS,
    })
  }, [trackEvent])

  // The copy lands right below the original and becomes the selected cell,
  // unless the user moved on while its stored rows were copied.
  const duplicateCell = useCallback(
    async (cellId: string, method: CellEditMethod) => {
      if (!canEditStructure() || refusedInMaximizedCell("duplicate")) return
      const cells = getCellsSnapshot()
      const cell = cells.find((c) => c.id === cellId)
      if (!cell) return
      if (cells.length >= MAX_NOTEBOOK_CELLS) {
        warnCellLimit()
        return
      }
      const start = markCellActionStart()
      const newCellId = await duplicateInNotebook(cellId)
      void trackEvent(ConsoleEvent.NOTEBOOK_CELL_DUPLICATE, {
        cellId,
        cellType: cell.type ?? "sql",
        view: resolveCellView(cell),
        newCellId,
        outcome: newCellId ? "success" : "not_created",
        method,
      })
      if (!newCellId) return
      emitUserAction({
        kind: "user_duplicated_cell",
        bufferId,
        cellId,
        newCellId,
      })
      selectCellSetAfterAwait(newCellId, start)
    },
    [
      canEditStructure,
      refusedInMaximizedCell,
      getCellsSnapshot,
      duplicateInNotebook,
      bufferId,
      selectCellSetAfterAwait,
      warnCellLimit,
      trackEvent,
    ],
  )

  const deleteCell = useCallback(
    (cellId: string, method: CellEditMethod) => {
      if (!canEditStructure()) return
      const cell = getCellsSnapshot().find((c) => c.id === cellId)
      if (!cell) return
      if (!removeCell(cellId)) {
        toast.warning("Cannot remove the only cell.", {
          toastId: "notebook-cell-delete-blocked",
          autoClose: BRIEF_TOAST_MS,
        })
        return
      }
      void trackEvent(ConsoleEvent.NOTEBOOK_CELL_DELETE, {
        cellId,
        cellType: cell.type ?? "sql",
        method,
      })
      offerUndo("Cell deleted.")
    },
    [canEditStructure, getCellsSnapshot, removeCell, offerUndo, trackEvent],
  )

  // The auto-run gate never executes DDL/DML; those cells wait for the user.
  // The paste is the user's, and so is the run it starts.
  const fetchPastedCell = useCallback(
    (cellId: string) =>
      void runCell(cellId, undefined, undefined, false, {
        kind: "autoRun",
        initiator: "user",
      }).then((outcome) => {
        if (outcome.skipped !== undefined) {
          toast.info(
            "The pasted cell has DDL/DML statements, so it was not run.",
            {
              toastId: "notebook-cell-paste-skipped",
              autoClose: BRIEF_TOAST_MS,
            },
          )
        } else if (outcome.denied !== undefined) {
          toast.warning(
            "The pasted cell could not be checked, so it was not run.",
            {
              toastId: "notebook-cell-paste-denied",
              autoClose: BRIEF_TOAST_MS,
            },
          )
        }
      }),
    [runCell],
  )

  const pasteCells = useCallback(
    (
      payload: CellClipboardPayload,
      afterCellId: string | undefined,
      method: CellEditMethod,
    ) => {
      // A paste from the system clipboard lands after the key press: the
      // notebook may have left Edit since.
      if (!canEditStructure() || refusedInMaximizedCell("paste")) return
      if (
        getCellsSnapshot().length + payload.cells.length >
        MAX_NOTEBOOK_CELLS
      ) {
        warnCellLimit()
        return
      }
      const { variables = [], timeRange } = getSettings()
      const declared = [...variables, ...globals.getVariables()]
      const missing = new Set<string>()
      const missingByCell = payload.cells.map(({ cell }) => {
        const names =
          cell.type === "markdown"
            ? []
            : findMissingVariables(
                cell.value,
                [...declared, ...cellTimeEntries(timeRange, cell)].map(
                  ({ name }) => name,
                ),
              )
        names.forEach((name) => missing.add(name))
        return names.length > 0
      })
      // Draw cells start on mount, independent of the explicit paste auto-run.
      // Keep the config, but show the SQL editor if a chart cannot run yet.
      const cells = payload.cells.map((item, index) =>
        missingByCell[index] && item.cell.mode === "draw"
          ? {
              ...item,
              cell: {
                ...item.cell,
                mode: undefined,
                paneView: "editor_result" as const,
              },
            }
          : item,
      )
      const pastedIds = pasteCellsAt(afterCellId, cells)
      if (pastedIds.length === 0) return
      void trackEvent(ConsoleEvent.NOTEBOOK_CELL_PASTE, {
        count: pastedIds.length,
        method,
      })
      announceInserted(pastedIds)
      pastedIds.forEach((cellId, index) => {
        if (!missingByCell[index] && shouldRunAfterPaste(cells[index])) {
          fetchPastedCell(cellId)
        }
      })
      if (missing.size > 0) {
        const names = [...missing].map((name) => `@${name}`).join(", ")
        toast.warning(
          `Pasted cells use variables this notebook does not declare: ${names}. Cells with missing variables were not run.`,
          { toastId: "notebook-cell-paste-missing-variables" },
        )
      }
    },
    [
      canEditStructure,
      refusedInMaximizedCell,
      getCellsSnapshot,
      getSettings,
      globals,
      pasteCellsAt,
      announceInserted,
      fetchPastedCell,
      trackEvent,
      warnCellLimit,
    ],
  )

  // A shortcut on one cell, from the notebook or from the cell's open menu.
  const runCellShortcut = useCallback(
    (shortcut: CellActionShortcut, cellId: string) => {
      const actOnCell = {
        copy: copyCell,
        cut: cutCell,
        duplicate: duplicateCell,
        delete: deleteCell,
      }
      void actOnCell[shortcut](cellId, "shortcut")
    },
    [copyCell, cutCell, duplicateCell, deleteCell],
  )

  return {
    copyCell,
    cutCell,
    duplicateCell,
    deleteCell,
    pasteCells,
    undo,
    redo,
    runCellShortcut,
  }
}
