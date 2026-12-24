import { useCallback, useEffect } from "react"
import type { EventCallback, Layout, LayoutItem } from "react-grid-layout"
import { useEditor } from "../../../providers/EditorProvider"
import type { CellLayoutItem } from "../../../store/notebook"
import { emitUserAction } from "../../../utils/notebooks/notebookAIBridge"
import { eventBus } from "../../../modules/EventBus"
import { EventType } from "../../../modules/EventBus/types"
import { ConsoleEvent } from "../../../modules/ConsoleEventTracker/events"
import { useNotebookActions, useNotebookCellsState } from "./NotebookProvider"
import { useNotebookTelemetry } from "./useNotebookTelemetry"
import { useCellResultHydrationEngine } from "./resultHydration/CellResultHydrationContext"
import {
  isExpectingResult,
  NOTEBOOK_GRID_COLS,
  NOTEBOOK_GRID_MARGIN_Y,
  NOTEBOOK_GRID_ROW_HEIGHT,
  paneHeightsFromGridRows,
} from "./cellSizing"

type GridLayoutGestures = {
  handleDragStop: EventCallback
  handleResizeStop: EventCallback
}

// The grid layout's drag, resize and expand width
// (NOTEBOOK_CELL_EXPAND_WIDTH) save the layout, and each one that moves or
// resizes a cell goes on the undo history.
export const useGridLayoutGestures = (
  currentLayout: LayoutItem[],
  onDragEnd: () => void,
): GridLayoutGestures => {
  const { cells } = useNotebookCellsState()
  const resultHydration = useCellResultHydrationEngine()
  const { updateSettings, updateCell, arrange } = useNotebookActions()
  const { activeBuffer } = useEditor()
  const trackEvent = useNotebookTelemetry()

  const mapLayoutXYW = useCallback(
    (rglLayout: Layout): CellLayoutItem[] => {
      const cellIds = new Set(cells.map((c) => c.id))
      return [...rglLayout]
        .filter((item: LayoutItem) => cellIds.has(item.i))
        .map((item: LayoutItem) => ({
          i: item.i,
          x: item.x,
          y: item.y,
          w: item.w,
          // Persist whatever h react-grid-layout reports; it's recomputed
          // on next render by computeCellGridH anyway. Keeping it here
          // means we don't have to special-case the persisted shape.
          h: item.h,
        }))
    },
    [cells],
  )

  // Drag-stop = move (x/y change). Just persist positions. Only a real move
  // goes on the undo history: a click on the header also stops a drag.
  const handleDragStop = useCallback<EventCallback>(
    (newLayout, oldItem, newItem) => {
      const moved =
        oldItem &&
        newItem &&
        (oldItem.x !== newItem.x || oldItem.y !== newItem.y)
      if (moved) {
        void trackEvent(ConsoleEvent.NOTEBOOK_CELL_MOVE, {
          method: "drag",
          cellId: newItem.i,
        })
      }
      onDragEnd()
      const saveLayout = () =>
        updateSettings({ layout: mapLayoutXYW(newLayout) })
      if (moved) arrange([newItem.i], saveLayout)
      else saveLayout()
      if (typeof activeBuffer.id === "number") {
        emitUserAction({
          kind: "user_changed_grid_layout",
          bufferId: activeBuffer.id,
        })
      }
    },
    [
      trackEvent,
      onDragEnd,
      mapLayoutXYW,
      updateSettings,
      arrange,
      activeBuffer.id,
    ],
  )

  const handleResizeStop = useCallback<EventCallback>(
    (newLayout, oldItem, newItem, _placeholder, _event, element) => {
      const region = element?.dataset.axis
      const resized =
        oldItem &&
        newItem &&
        (oldItem.x !== newItem.x ||
          oldItem.w !== newItem.w ||
          oldItem.h !== newItem.h)
      if (region && resized) {
        void trackEvent(ConsoleEvent.NOTEBOOK_CELL_RESIZE, {
          region,
          cellId: newItem.i,
        })
      }
      const saveResize = () => {
        updateSettings({ layout: mapLayoutXYW(newLayout) })
        if (oldItem && newItem && oldItem.h !== newItem.h) {
          const cell = cells.find((candidate) => candidate.id === newItem.i)
          if (cell) {
            const expectingResult = isExpectingResult(
              cell,
              resultHydration?.statusOf(cell.id) ?? "unrequested",
            )
            const patch = paneHeightsFromGridRows(
              cell,
              newItem.h,
              NOTEBOOK_GRID_ROW_HEIGHT,
              NOTEBOOK_GRID_MARGIN_Y,
              expectingResult,
            )
            if (Object.keys(patch).length > 0) updateCell(cell.id, patch)
          }
        }
      }
      if (resized) arrange([newItem.i], saveResize)
      else saveResize()
      if (typeof activeBuffer.id === "number") {
        emitUserAction({
          kind: "user_changed_grid_layout",
          bufferId: activeBuffer.id,
        })
      }
    },
    [
      trackEvent,
      mapLayoutXYW,
      updateSettings,
      updateCell,
      arrange,
      cells,
      activeBuffer.id,
      resultHydration,
    ],
  )

  useEffect(() => {
    const handler = (payload?: {
      cellId?: string
      kind?: "full" | "right" | "left"
    }) => {
      const cellId = payload?.cellId
      const kind = payload?.kind
      if (!cellId || !kind) return
      const cur = currentLayout.find((l) => l.i === cellId)
      if (!cur) return
      let nextX = cur.x
      let nextW = cur.w
      if (kind === "full") {
        nextX = 0
        nextW = NOTEBOOK_GRID_COLS
      } else if (kind === "right") {
        nextW = NOTEBOOK_GRID_COLS - cur.x
      } else if (kind === "left") {
        nextX = 0
        nextW = cur.x + cur.w
      }
      if (nextX === cur.x && nextW === cur.w) return
      void trackEvent(ConsoleEvent.NOTEBOOK_CELL_EXPAND_WIDTH, { kind, cellId })
      const nextLayout: CellLayoutItem[] = currentLayout.map((l) =>
        l.i === cellId
          ? { i: l.i, x: nextX, y: l.y, w: nextW, h: l.h }
          : { i: l.i, x: l.x, y: l.y, w: l.w, h: l.h },
      )
      arrange([cellId], () => updateSettings({ layout: nextLayout }))
      if (typeof activeBuffer.id === "number") {
        emitUserAction({
          kind: "user_changed_grid_layout",
          bufferId: activeBuffer.id,
        })
      }
    }
    eventBus.subscribe(EventType.NOTEBOOK_CELL_EXPAND_WIDTH, handler)
    return () =>
      eventBus.unsubscribe(EventType.NOTEBOOK_CELL_EXPAND_WIDTH, handler)
  }, [trackEvent, currentLayout, updateSettings, arrange, activeBuffer.id])

  return { handleDragStop, handleResizeStop }
}
