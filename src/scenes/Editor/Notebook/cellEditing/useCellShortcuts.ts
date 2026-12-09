import { useCallback, useEffect, useRef } from "react"
import { cellsToPaste } from "./copiedCellsStore"
import { hasOpenModalIn, unhandledCellShortcutOf } from "./cellShortcut"
import { isPasteSink, redirectNextPaste } from "./systemClipboard"
import { useCellEditActions } from "./useCellEditActions"
import { useCanEditStructure, useNotebookBufferId } from "../NotebookProvider"
import { forgetUserOpenedNotebook, wasOpenedByUser } from "./userOpenedNotebook"

const NOTEBOOK_ROOT_SELECTOR = "[data-notebook-root]"

// While a cell's settings drawer is open, the keys that act on that cell stop,
// wherever focus is: a delete would remove the cell under the drawer and drop
// its unsaved settings. Undo and redo can reach any cell; useCellEditActions
// stops them while any drawer is open, and says so.
const isCellUnderDrawer = (focusedCellId: string | null): boolean =>
  focusedCellId !== null &&
  hasOpenModalIn(
    document.querySelector(
      `[data-notebook-cell][data-cell-id="${CSS.escape(focusedCellId)}"]`,
    ),
  )

// The focused cell id outlives clicks outside the notebook, so the shortcuts
// also require the last pointer or focus interaction to be inside it. A mount
// counts as one only when the user opened the notebook's tab and did nothing
// elsewhere before it mounted (userOpenedNotebook): a notebook the agent, a
// transfer or a dashboard check brought on screen waits for the user to
// interact with it. Picking a search result that selects a cell counts too
// (see enterNotebook), although keyboard focus stays in the Search panel.
const useLastInteractionInNotebook = (bufferId: number) => {
  const insideRef = useRef<boolean | null>(null)
  if (insideRef.current === null) insideRef.current = wasOpenedByUser(bufferId)

  useEffect(() => {
    forgetUserOpenedNotebook(bufferId)
  }, [bufferId])

  useEffect(() => {
    const trackInteraction = (event: Event) => {
      const target = event.target
      if (!(target instanceof Element) || isPasteSink(target)) return
      insideRef.current = target.closest(NOTEBOOK_ROOT_SELECTOR) !== null
    }
    document.addEventListener("pointerdown", trackInteraction, true)
    document.addEventListener("focusin", trackInteraction, true)
    return () => {
      document.removeEventListener("pointerdown", trackInteraction, true)
      document.removeEventListener("focusin", trackInteraction, true)
    }
  }, [])

  return insideRef
}

export const useCellShortcuts = (
  focusedCellId: string | null,
): { enterNotebook: () => void } => {
  const { pasteCells, undo, redo, runCellShortcut } = useCellEditActions()
  const bufferId = useNotebookBufferId()
  const lastInteractionInNotebookRef = useLastInteractionInNotebook(bufferId)
  // Off in Preview and in an archived notebook's preview. Each action also
  // checks the mode when it runs.
  const canEditStructure = useCanEditStructure()

  useEffect(() => {
    if (!canEditStructure) return
    const onKeyDown = (event: KeyboardEvent) => {
      const shortcut = unhandledCellShortcutOf(event)
      if (!shortcut || !lastInteractionInNotebookRef.current) return
      if (shortcut === "undo" || shortcut === "redo") {
        event.preventDefault()
        if (shortcut === "undo") undo("shortcut")
        else redo("shortcut")
        return
      }
      if (isCellUnderDrawer(focusedCellId)) return
      // This tab's copy needs no browser paste; only the system clipboard's
      // cells do.
      if (shortcut === "paste") {
        const afterCellId = focusedCellId ?? undefined
        const copiedCells = cellsToPaste()
        if (copiedCells) {
          event.preventDefault()
          pasteCells(copiedCells, afterCellId, "shortcut")
          return
        }
        redirectNextPaste((data) => {
          // The browser paste lands after the key press: the user may have
          // moved on from the notebook since.
          if (!lastInteractionInNotebookRef.current) return
          const payload = cellsToPaste(data)
          if (payload) pasteCells(payload, afterCellId, "shortcut")
        })
        return
      }
      if (!focusedCellId) return
      event.preventDefault()
      runCellShortcut(shortcut, focusedCellId)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [
    focusedCellId,
    pasteCells,
    undo,
    redo,
    runCellShortcut,
    lastInteractionInNotebookRef,
    canEditStructure,
  ])

  const enterNotebook = useCallback(() => {
    lastInteractionInNotebookRef.current = true
  }, [lastInteractionInNotebookRef])

  return { enterNotebook }
}
