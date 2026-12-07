import React, { useCallback, useRef } from "react"
import { useEscapeLayer } from "../../../../hooks/useEscapeLayer"
import { EscapePriority } from "../../../../utils/escapeKey"
import { useNotebookActions, useNotebookBufferId } from "../NotebookProvider"
import { emitUserAction } from "../../../../utils/notebooks/notebookAIBridge"
import { useNotebookTelemetry } from "../useNotebookTelemetry"
import { ConsoleEvent } from "../../../../modules/ConsoleEventTracker/events"

// Wrapper-level interactions shared by every cell kind (SQL and markdown) so
// they behave identically and can't drift: click-to-focus, arrow-key reorder
// (list mode), and Esc-to-blur. The selector that decides "did the user click
// an interactive element" is the single source of truth for both cells.
const INTERACTIVE_SELECTOR =
  "button, a, input, select, textarea, [contenteditable], .monaco-editor"

type Options = {
  cellId: string
  layoutMode: "list" | "grid"
  isMaximized: boolean
  isFocused: boolean
  readOnly?: boolean
}

export const useCellWrapperInteractions = ({
  cellId,
  layoutMode,
  isMaximized,
  isFocused,
  readOnly = false,
}: Options) => {
  const { moveCellUp, moveCellDown, setFocusedCell, getCellsSnapshot } =
    useNotebookActions()
  const bufferIdForEvents = useNotebookBufferId()
  const trackEvent = useNotebookTelemetry(cellId)

  const wrapperRef = useRef<HTMLDivElement | null>(null)
  const canArrowMove = !readOnly && layoutMode !== "grid" && !isMaximized

  // Esc clears the focused cell: an ambient layer (utils/escapeKey.ts), so a
  // grid selection or menu inside the cell closes first, and a side panel that
  // holds the focus closes before the cell is cleared.
  useEscapeLayer(isFocused, {
    priority: EscapePriority.notebookCell,
    scope: () => wrapperRef.current,
    onEscape: () => {
      setFocusedCell(null)
      const active = document.activeElement
      if (active instanceof HTMLElement && wrapperRef.current?.contains(active))
        active.blur()
      return true
    },
  })

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (!canArrowMove || e.target !== e.currentTarget) return
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return
      e.preventDefault()
      const cells = getCellsSnapshot()
      const idx = cells.findIndex((c) => c.id === cellId)
      const canMove =
        e.key === "ArrowUp" ? idx > 0 : idx !== -1 && idx < cells.length - 1
      if (canMove) {
        void trackEvent(ConsoleEvent.NOTEBOOK_CELL_MOVE, { method: "keyboard" })
      }
      if (e.key === "ArrowUp") moveCellUp(cellId)
      else moveCellDown(cellId)
      emitUserAction({
        kind: "user_moved_cell",
        bufferId: bufferIdForEvents,
        cellId,
      })
      requestAnimationFrame(() => {
        const node = wrapperRef.current
        if (!node) return
        node.focus({ preventScroll: true })
        node.scrollIntoView({ block: "nearest" })
      })
    },
    [
      trackEvent,
      canArrowMove,
      cellId,
      moveCellUp,
      moveCellDown,
      getCellsSnapshot,
      bufferIdForEvents,
    ],
  )

  const onMouseDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement
      // React events from portalled menus still bubble through the component
      // tree. They are not cell-canvas interactions: handling them here steals
      // focus on mousedown before Radix can commit the selected menu item.
      if (!e.currentTarget.contains(target)) return
      if (!target.closest?.(".cell-drag-handle")) {
        e.stopPropagation()
      }
      setFocusedCell(cellId)
      if (canArrowMove && !target.closest(INTERACTIVE_SELECTOR)) {
        wrapperRef.current?.focus({ preventScroll: true })
      }
    },
    [canArrowMove, cellId, setFocusedCell],
  )

  const onFocusCapture = useCallback(
    (e: React.FocusEvent<HTMLDivElement>) => {
      if (e.currentTarget.contains(e.target)) setFocusedCell(cellId)
    },
    [cellId, setFocusedCell],
  )

  return {
    wrapperRef,
    canArrowMove,
    wrapperHandlers: { onKeyDown, onMouseDown, onFocusCapture },
  }
}
