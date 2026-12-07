import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import styled, { css } from "styled-components"
import {
  ResponsiveGridLayout,
  useContainerWidth,
  type EventCallback,
  type Layout,
  type LayoutItem,
  verticalCompactor,
} from "react-grid-layout"
import { absoluteStrategy } from "react-grid-layout/core"
import "react-grid-layout/css/styles.css"
import "react-resizable/css/styles.css"
import { useNotebookTelemetry } from "./useNotebookTelemetry"
import { useNotebookOpenTelemetry } from "../../../hooks/useNotebookOpenTelemetry"
import { notebookFailureReason } from "../../../utils/notebooks/notebookFailureReason"
import { useEditor } from "../../../providers/EditorProvider"
import type { CellLayoutItem, NotebookViewState } from "../../../store/notebook"
import {
  beginNotebookMount,
  cancelNotebookMount,
  migratePersistedNotebookView,
} from "../../../utils/notebooks/notebookController"
import { NotebookToolError } from "../../../utils/notebooks/notebookToolError"
import { color } from "../../../utils"
import { withAlpha } from "../../../theme"
import {
  NotebookProvider,
  useNotebookActions,
  useNotebookBufferId,
  useNotebookMode,
  useNotebookState,
} from "./NotebookProvider"
import { Cell } from "./cells/Cell"
import { MarkdownCell } from "./cells/MarkdownCell"
import { PreviewCell } from "./cells/PreviewCell"
import { PreviewMarkdownCell } from "./cells/PreviewMarkdownCell"
import type { AutoRefresh, NotebookCell } from "../../../store/notebook"
import { AddCellBottom, AddCellBetween } from "./cells/AddCellButton"
import { Button, LoadingSpinner } from "../../../components"
import {
  MaximizedNotebookBatchControls,
  NotebookToolbar,
} from "./NotebookToolbar"
import { NotebookMcpPromo } from "./NotebookMcpPromo"
import { PaneEmptyState } from "./PaneEmptyState"
import { renderEdgeHandle } from "./resize"
import {
  generateDefaultLayout as generateDefaultLayoutPure,
  mergeCellLayout,
  shownMaximizedCell,
} from "./notebookUtils"
import { CellViewportScope } from "./result-table/CellViewportScope"
import {
  paneHeightsFromGridRows,
  computeCellGridBounds,
  isExpectingResult,
  NOTEBOOK_GRID_COLS,
  NOTEBOOK_GRID_MARGIN_Y,
  NOTEBOOK_GRID_ROW_HEIGHT,
  NOTEBOOK_PREVIEW_GRID_GAP,
  NOTEBOOK_PREVIEW_GRID_ROW_HEIGHT,
  previewMarkdownGridRows,
} from "./cellSizing"
import {
  emitUserAction,
  on as onUserAction,
} from "../../../utils/notebooks/notebookAIBridge"
import { eventBus } from "../../../modules/EventBus"
import { EventType } from "../../../modules/EventBus/types"
import { trackEvent } from "../../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../modules/ConsoleEventTracker/events"
import { consumeReveal, getPendingReveal } from "./cellReveal"
import { useCellBandObservers } from "./useCellBandObservers"
import { useCellRefresh } from "./cellRefresh/CellRefreshContext"
import { useCellVirtualizationEngine } from "./cellVirtualization/CellVirtualizationContext"
import {
  useCellResultHydrationEngine,
  useResultStatusVersion,
} from "./resultHydration/CellResultHydrationContext"
import { editorStageSurfaceStyles } from "../sharedStyles"

const GRID_COLS = NOTEBOOK_GRID_COLS
const ROW_HEIGHT = NOTEBOOK_GRID_ROW_HEIGHT
const DEFAULT_CELL_H = 30 // 30 × 10 = 300 px (was 6 × 50 = 300 px)

const NotebookWrapper = styled.div.attrs({ "data-notebook-root": "true" })`
  display: flex;
  flex-direction: column;
  height: 100%;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
`

const CellListContainer = styled.div<{
  $maximized?: boolean
  $previewing?: boolean
}>`
  display: flex;
  flex-direction: column;
  flex: 1;
  overflow-y: ${({ $maximized }) => ($maximized ? "hidden" : "auto")};
  padding: ${({ $maximized, $previewing }) =>
    $maximized ? "0" : $previewing ? "0.8rem" : "3rem"};
  gap: ${({ $previewing }) => ($previewing ? "0.8rem" : "2.4rem")};
  ${editorStageSurfaceStyles}
  /* Scroll anchoring fights arrow-key reordering: on a move-up React keeps the
     focused cell's DOM node in place, the browser anchors to it and adjusts
     scrollTop so the cell looks frozen while the cells above shuffle. Disabled
     so the moved cell visibly travels and scrollIntoView can pin it. */
  overflow-anchor: none;
`

const PromoGridSlot = styled.div`
  &:not(:empty) {
    margin-bottom: 2rem;
  }
`

const CellItem = styled.div<{ $maximized?: boolean }>`
  display: flex;
  flex-direction: column;
  min-width: 0;
  ${({ $maximized }) => $maximized && `flex: 1; min-height: 0;`}
`

type GridCellWrapperProps = React.HTMLAttributes<HTMLDivElement> & {
  cellId: string
  focused?: boolean
}
const GridCellWrapper = React.forwardRef<HTMLDivElement, GridCellWrapperProps>(
  ({ children, style, className, cellId, focused, ...rest }, ref) => (
    <div
      ref={ref}
      data-cell-id={cellId}
      data-cell-focused={focused ? "true" : undefined}
      style={{
        ...style,
        display: "flex",
        flexDirection: "column",
        // visible (not hidden) so the resize handle chips, which render as
        // children here and sit on/outside the cell edge, aren't clipped. The
        // inner CellWrapper still clips the cell's own content.
        overflow: "visible",
      }}
      className={className}
      {...rest}
    >
      {children}
    </div>
  ),
)

const GridScrollContainer = styled.div<{
  $suppressTransitions: boolean
  $previewing: boolean
}>`
  flex: 1;
  overflow-y: auto;
  padding: ${({ $previewing }) => ($previewing ? "0.8rem" : "3rem")};
  ${editorStageSurfaceStyles}

  .react-grid-item.react-grid-placeholder {
    background: ${({ theme }) =>
      withAlpha(
        theme.color.contentPrimary,
        theme.mode === "light" ? 0.08 : 0.1,
      )};
    opacity: 1;
  }

  .react-grid-item {
    border-radius: 0.4rem;
  }

  /* A selected cell keeps its corner resize handles visible without hover. */
  [data-cell-focused="true"] .edge-handle--corner {
    opacity: 1;
  }

  /* Height is excluded: a pane switch mounts its content in the same commit
     the item height changes, so the two must land together. */
  .react-grid-item {
    transition-property: left, top, width;
  }

  /* While the container is being resized the geometry tracks every frame;
     react-grid-layout's stock transitions would chase each one. */
  ${({ $suppressTransitions }) =>
    $suppressTransitions &&
    css`
      .react-grid-layout,
      .react-grid-item {
        transition: none !important;
      }
    `}
`

const renderResizeHandle = renderEdgeHandle

const MIN_CELL_W = 2
// Minimum grid rows. Sized so the rendered floor is ~editor + chrome
// (`DEFAULT_TOP_HEIGHT 72 + CELL_BASE_CHROME_PX 44 = 116 px`), letting the
// user collapse a cell down to "just the editor". Rendered px for
// h rows in rgl with our margins = h*rowHeight + (h-1)*marginY
// = 5*10 + 4*20 = 130 px. Earlier value (20 rows) translated to 580 px
// once the marginY-aware math landed, which the user reported as an
// unwanted hard floor in grid mode.
const MIN_CELL_H = 5

const GRID_MARGIN_X = 20
const GRID_MARGIN_Y = NOTEBOOK_GRID_MARGIN_Y
const GRID_MARGIN: [number, number] = [GRID_MARGIN_X, GRID_MARGIN_Y]
const PREVIEW_GRID_MARGIN: [number, number] = [
  NOTEBOOK_PREVIEW_GRID_GAP,
  NOTEBOOK_PREVIEW_GRID_GAP,
]
const GRID_CONTAINER_PADDING: [number, number] = [0, 0]
const GRID_BREAKPOINTS = { lg: 0 }
const GRID_COLS_MAP = { lg: GRID_COLS }
const DRAG_CONFIG = {
  enabled: true,
  handle: ".cell-drag-handle",
  cancel: "button, a, input, select, textarea, .cell-toolbar",
}
const RESIZE_CONFIG = {
  enabled: true,
  handles: ["se", "sw", "s", "e", "w"] as const,
  handleComponent: renderResizeHandle,
}
const DISABLED_GRID_INTERACTION = { enabled: false }

const LAYOUT_OPTS = {
  gridCols: GRID_COLS,
  defaultCellH: DEFAULT_CELL_H,
  minW: MIN_CELL_W,
  minH: MIN_CELL_H,
}

const generateDefaultLayout = (cells: { id: string }[]): CellLayoutItem[] =>
  generateDefaultLayoutPure(cells, LAYOUT_OPTS)

const CONTAINER_RESIZE_SETTLE_MS = 200

const useContainerResizeInFlight = (containerWidth: number): boolean => {
  const [inFlight, setInFlight] = useState(true)

  useLayoutEffect(() => {
    setInFlight(true)
    const timer = window.setTimeout(
      () => setInFlight(false),
      CONTAINER_RESIZE_SETTLE_MS,
    )
    return () => window.clearTimeout(timer)
  }, [containerWidth])

  return inFlight
}

const ADDED_CELL_SCROLL_SETTLE_MS = 250
const ADDED_CELL_SCROLL_BOTTOM_GAP_PX = 20

const useScrollUserAddedCellIntoView = () => {
  const bufferId = useNotebookBufferId()
  const virtualizationEngine = useCellVirtualizationEngine()
  useEffect(() => {
    let timer = 0
    const unsubscribe = onUserAction("user-action", (evt) => {
      const addedId =
        evt.kind === "user_added_cell" && evt.bufferId === bufferId
          ? evt.cellId
          : evt.kind === "user_duplicated_cell" && evt.bufferId === bufferId
            ? evt.newCellId
            : null
      if (!addedId) return
      virtualizationEngine?.ensureFullContent(addedId)
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        const node = document.querySelector<HTMLElement>(
          `[data-notebook-cell][data-cell-id="${CSS.escape(addedId)}"]`,
        )
        if (!node) return
        node.style.scrollMarginBottom = `${ADDED_CELL_SCROLL_BOTTOM_GAP_PX}px`
        node.scrollIntoView({ block: "nearest", behavior: "smooth" })
        node.style.scrollMarginBottom = ""
      }, ADDED_CELL_SCROLL_SETTLE_MS)
    })
    return () => {
      window.clearTimeout(timer)
      unsubscribe()
    }
  }, [bufferId, virtualizationEngine])
}

// Restoring a maximized cell re-renders the full list at scrollTop 0; scroll the
// just-restored cell back into view so the user lands where they left off.
const useScrollRestoredCellIntoView = (maximizedCellId: string | null) => {
  const virtualizationEngine = useCellVirtualizationEngine()
  const prev = React.useRef<string | null>(maximizedCellId)
  useEffect(() => {
    const restoredId = prev.current
    prev.current = maximizedCellId
    if (!restoredId || maximizedCellId) return
    virtualizationEngine?.ensureFullContent(restoredId)
    requestAnimationFrame(() => {
      document
        .querySelector<HTMLElement>(
          `[data-notebook-cell][data-cell-id="${CSS.escape(restoredId)}"]`,
        )
        ?.scrollIntoView({ block: "nearest" })
    })
  }, [maximizedCellId, virtualizationEngine])
}

const readClientY = (event: Event): number | null => {
  if ("clientY" in event) return (event as MouseEvent).clientY
  const touch =
    (event as TouchEvent).touches?.[0] ??
    (event as TouchEvent).changedTouches?.[0]
  return touch ? touch.clientY : null
}

const EDGE_ZONE_PX = 64
const MAX_SCROLL_SPEED_PX = 18

const useGridDragAutoScroll = (
  containerRef: React.RefObject<HTMLElement | null>,
) => {
  const pointerYRef = useRef<number | null>(null)
  const rafRef = useRef<number | null>(null)

  const stop = useCallback(() => {
    pointerYRef.current = null
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
  }, [])

  const tick = useCallback(() => {
    const el = containerRef.current
    const y = pointerYRef.current
    if (!el || y === null) {
      rafRef.current = null
      return
    }
    const rect = el.getBoundingClientRect()
    const distTop = y - rect.top
    const distBottom = rect.bottom - y
    let dy = 0
    if (distTop < EDGE_ZONE_PX) {
      dy = -MAX_SCROLL_SPEED_PX * (1 - Math.max(distTop, 0) / EDGE_ZONE_PX)
    } else if (distBottom < EDGE_ZONE_PX) {
      dy = MAX_SCROLL_SPEED_PX * (1 - Math.max(distBottom, 0) / EDGE_ZONE_PX)
    }
    if (dy !== 0) el.scrollBy(0, dy)
    rafRef.current = requestAnimationFrame(tick)
  }, [containerRef])

  const onDragStart = useCallback<EventCallback>(
    (_l, _o, _n, _p, event) => {
      pointerYRef.current = readClientY(event)
      if (rafRef.current === null) rafRef.current = requestAnimationFrame(tick)
    },
    [tick],
  )

  const onDrag = useCallback<EventCallback>((_l, _o, _n, _p, event) => {
    pointerYRef.current = readClientY(event)
  }, [])

  useEffect(() => stop, [stop])

  return { onDragStart, onDrag, stop }
}

// Routes each cell to its kind. The single branch point keeps all three
// render sites (list, grid, maximized) in sync.
type CellViewProps = {
  cell: NotebookCell
  index: number
  totalCells: number
  layoutMode: "list" | "grid"
  autoRefreshDefault: AutoRefresh | undefined
  isFocused: boolean
  isMaximized: boolean
  isRunning: boolean
  previewMarkdownFillGrid?: boolean
  onPreviewMarkdownHeight?: (cellId: string, height: number) => void
}

const CellForMode: React.FC<CellViewProps> = ({
  autoRefreshDefault,
  previewMarkdownFillGrid,
  onPreviewMarkdownHeight,
  ...props
}) => {
  const notebookMode = useNotebookMode()
  if (notebookMode === "preview") {
    return props.cell.type === "markdown" ? (
      <PreviewMarkdownCell
        cell={props.cell}
        layoutMode={props.layoutMode}
        isFocused={props.isFocused}
        fillGridSlot={previewMarkdownFillGrid}
        onContentHeight={onPreviewMarkdownHeight}
      />
    ) : (
      <PreviewCell
        cell={props.cell}
        layoutMode={props.layoutMode}
        autoRefreshDefault={autoRefreshDefault}
        isFocused={props.isFocused}
        isMaximized={props.isMaximized}
        isRunning={props.isRunning}
      />
    )
  }
  return props.cell.type === "markdown" ? (
    <MarkdownCell {...props} />
  ) : (
    <Cell {...props} autoRefreshDefault={autoRefreshDefault} />
  )
}

const CellView: React.FC<CellViewProps> = (props) => (
  <CellViewportScope cellId={props.cell.id}>
    <CellForMode {...props} />
  </CellViewportScope>
)

const ListLayout: React.FC = () => {
  const {
    cells,
    settings,
    focusedCellId,
    maximizedCellId,
    runningCellIds,
    notebookMode,
  } = useNotebookState()
  const { setFocusedCell } = useNotebookActions()
  const previewing = notebookMode === "preview"
  useScrollUserAddedCellIntoView()

  return (
    <CellListContainer
      id="notebook-scroll-container"
      $previewing={previewing}
      onMouseDown={(e) => {
        const target = e.target as HTMLElement
        if (!previewing && !target.closest("[data-notebook-cell]"))
          setFocusedCell(null)
      }}
    >
      {!previewing && <NotebookMcpPromo />}
      {cells.map((cell, index) => (
        <React.Fragment key={cell.id}>
          <CellItem>
            <CellView
              cell={cell}
              index={index}
              totalCells={cells.length}
              layoutMode="list"
              autoRefreshDefault={settings.autoRefreshDefault}
              isFocused={focusedCellId === cell.id}
              isMaximized={maximizedCellId === cell.id}
              isRunning={runningCellIds.has(cell.id)}
            />
          </CellItem>
          {!previewing && index < cells.length - 1 && (
            <AddCellBetween afterCellId={cell.id} />
          )}
        </React.Fragment>
      ))}
      {!previewing && (
        <AddCellBottom
          afterCellId={
            cells.length > 0 ? cells[cells.length - 1].id : undefined
          }
        />
      )}
    </CellListContainer>
  )
}

const GridLayout: React.FC = () => {
  const trackEvent = useNotebookTelemetry()
  const {
    cells,
    settings,
    focusedCellId,
    maximizedCellId,
    runningCellIds,
    notebookMode,
  } = useNotebookState()
  const previewing = notebookMode === "preview"
  const resultHydration = useCellResultHydrationEngine()
  // Re-render when a cell's known-missing state flips — the only status
  // boundary the layout math below reads (via statusOf).
  const resultStatusVersion = useResultStatusVersion()
  const { setFocusedCell, updateSettings, updateCell } = useNotebookActions()
  const { activeBuffer } = useEditor()
  // measureBeforeMount: don't render the grid until the container width is
  // measured, so cells first paint at their real width instead of animating
  // from the guessed initialWidth (react-grid-layout transitions the change).
  const {
    width: containerWidth,
    containerRef,
    mounted: gridMeasured,
  } = useContainerWidth({ measureBeforeMount: true })
  const suppressTransitions = useContainerResizeInFlight(containerWidth)
  const autoScroll = useGridDragAutoScroll(
    containerRef as React.RefObject<HTMLElement | null>,
  )
  useScrollUserAddedCellIntoView()

  // Preview measurements are local to this grid, not notebook edits.
  const [markdownRows, setMarkdownRows] = useState<Record<string, number>>({})
  const measurePreviewMarkdown = useCallback(
    (cellId: string, height: number) => {
      const rows = previewMarkdownGridRows(height)
      setMarkdownRows((current) =>
        current[cellId] === rows ? current : { ...current, [cellId]: rows },
      )
    },
    [],
  )

  // Derive grid height instead of reusing the h stored in settings.layout.
  const { computedLayout, layoutKey } = useMemo(() => {
    const mergedLayout = mergeCellLayout(
      settings.layout && settings.layout.length > 0
        ? settings.layout
        : generateDefaultLayout(cells),
      cells,
      LAYOUT_OPTS,
    ) as LayoutItem[]
    const cellById = new Map(cells.map((c) => [c.id, c]))
    const computed = mergedLayout.map((item) => {
      const cell = cellById.get(item.i)
      if (!cell) return item
      if (previewing && cell.type === "markdown" && !cell.topResized) {
        const h = markdownRows[cell.id]
        if (typeof h === "number") return { ...item, h, minH: h, maxH: h }
      }
      const expectingResult = isExpectingResult(
        cell,
        resultHydration?.statusOf(cell.id) ?? "unrequested",
      )
      return {
        ...item,
        ...computeCellGridBounds(
          cell,
          ROW_HEIGHT,
          GRID_MARGIN_Y,
          expectingResult,
        ),
      }
    })
    return {
      computedLayout: computed,
      layoutKey: computed
        .map(
          (item) =>
            `${item.i}:${item.x}:${item.y}:${item.w}:${item.h}:${item.minH}:${item.maxH}`,
        )
        .join("|"),
    }
  }, [
    settings.layout,
    cells,
    resultHydration,
    resultStatusVersion,
    previewing,
    markdownRows,
  ])

  const currentLayout = useMemo(() => computedLayout, [layoutKey])
  const gridLayouts = useMemo(
    () => ({ lg: currentLayout as unknown as Layout }),
    [currentLayout],
  )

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

  // Drag-stop = move (x/y change). Just persist positions.
  const handleDragStop = useCallback<EventCallback>(
    (newLayout, oldItem, newItem) => {
      if (
        oldItem &&
        newItem &&
        (oldItem.x !== newItem.x || oldItem.y !== newItem.y)
      ) {
        void trackEvent(ConsoleEvent.NOTEBOOK_CELL_MOVE, {
          method: "drag",
          cellId: newItem.i,
        })
      }
      autoScroll.stop()
      updateSettings({ layout: mapLayoutXYW(newLayout) })
      if (typeof activeBuffer.id === "number") {
        emitUserAction({
          kind: "user_changed_grid_layout",
          bufferId: activeBuffer.id,
        })
      }
    },
    [trackEvent, autoScroll, mapLayoutXYW, updateSettings, activeBuffer.id],
  )

  const handleResizeStop = useCallback<EventCallback>(
    (newLayout, oldItem, newItem, _placeholder, _event, element) => {
      const region = element?.dataset.axis
      if (
        region &&
        oldItem &&
        newItem &&
        (oldItem.x !== newItem.x ||
          oldItem.w !== newItem.w ||
          oldItem.h !== newItem.h)
      ) {
        void trackEvent(ConsoleEvent.NOTEBOOK_CELL_RESIZE, {
          region,
          cellId: newItem.i,
        })
      }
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
            ROW_HEIGHT,
            GRID_MARGIN_Y,
            expectingResult,
          )
          if (Object.keys(patch).length > 0) updateCell(cell.id, patch)
        }
      }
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
        nextW = GRID_COLS
      } else if (kind === "right") {
        nextW = GRID_COLS - cur.x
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
      updateSettings({ layout: nextLayout })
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
  }, [trackEvent, currentLayout, updateSettings, activeBuffer.id])

  return (
    <GridScrollContainer
      ref={containerRef}
      id="notebook-scroll-container"
      $suppressTransitions={suppressTransitions}
      $previewing={previewing}
      onMouseDown={(e) => {
        if (previewing) return
        const target = e.target as HTMLElement
        const gridItem = target.closest<HTMLElement>("[data-cell-id]")
        if (gridItem?.dataset.cellId) {
          setFocusedCell(gridItem.dataset.cellId)
        } else {
          setFocusedCell(null)
        }
      }}
    >
      {!previewing && (
        <PromoGridSlot>
          <NotebookMcpPromo />
        </PromoGridSlot>
      )}
      {/* No `key` on ResponsiveGridLayout: keying it on cellIds would
       * unmount every Cell/DrawCanvas on add/remove and wipe chart state.
       * rgl reconciles children by their own key matched against
       * layouts.lg[].i. */}
      {gridMeasured && (
        <ResponsiveGridLayout
          width={containerWidth}
          layouts={gridLayouts}
          breakpoints={GRID_BREAKPOINTS}
          cols={GRID_COLS_MAP}
          rowHeight={previewing ? NOTEBOOK_PREVIEW_GRID_ROW_HEIGHT : ROW_HEIGHT}
          margin={previewing ? PREVIEW_GRID_MARGIN : GRID_MARGIN}
          containerPadding={GRID_CONTAINER_PADDING}
          dragConfig={previewing ? DISABLED_GRID_INTERACTION : DRAG_CONFIG}
          resizeConfig={previewing ? DISABLED_GRID_INTERACTION : RESIZE_CONFIG}
          compactor={verticalCompactor}
          onDragStart={autoScroll.onDragStart}
          onDrag={autoScroll.onDrag}
          onDragStop={handleDragStop}
          onResizeStop={handleResizeStop}
          positionStrategy={absoluteStrategy}
        >
          {cells.map((cell, index) => (
            <GridCellWrapper
              key={cell.id}
              cellId={cell.id}
              focused={!previewing && focusedCellId === cell.id}
            >
              <CellView
                cell={cell}
                index={index}
                totalCells={cells.length}
                layoutMode="grid"
                previewMarkdownFillGrid={settings.previewMarkdownFillGrid}
                onPreviewMarkdownHeight={measurePreviewMarkdown}
                autoRefreshDefault={settings.autoRefreshDefault}
                isFocused={focusedCellId === cell.id}
                isMaximized={maximizedCellId === cell.id}
                isRunning={runningCellIds.has(cell.id)}
              />
            </GridCellWrapper>
          ))}
        </ResponsiveGridLayout>
      )}
      {!previewing && (
        <AddCellBottom
          afterCellId={
            cells.length > 0 ? cells[cells.length - 1].id : undefined
          }
        />
      )}
    </GridScrollContainer>
  )
}

const REVEAL_SCROLL_RETRIES = 8

const REVEAL_FLASH_MS = 2000

// The cell may not be in the DOM yet on a cold (grid) mount; retry across frames
// until it appears. A cell that no longer exists (deleted while away) never
// resolves and is silently skipped once the retries are exhausted.
const withNotebookCellNode = (
  cellId: string,
  apply: (node: HTMLElement) => void,
): (() => void) => {
  let frame: number | undefined
  const find = (attempt: number) => {
    frame = undefined
    const node = document.querySelector<HTMLElement>(
      `[data-notebook-cell][data-cell-id="${CSS.escape(cellId)}"]`,
    )
    if (node) {
      apply(node)
    } else if (attempt < REVEAL_SCROLL_RETRIES) {
      frame = requestAnimationFrame(() => find(attempt + 1))
    }
  }
  find(0)
  return () => {
    if (frame !== undefined) cancelAnimationFrame(frame)
  }
}

// Cell geometry derives synchronously from stored heights + lastRunStatus, so
// the restored position is exact on the first frame — no waiting on result
// hydration.
const useScrollFocusedCellIntoViewOnOpen = (focusedCellId: string | null) => {
  const focusedOnOpenRef = useRef(focusedCellId)

  useEffect(() => {
    const cellId = focusedOnOpenRef.current
    if (!cellId || getPendingReveal()) return
    return withNotebookCellNode(cellId, (node) =>
      node.scrollIntoView({ block: "center" }),
    )
  }, [])
}

// Scroll + glow the cell a search result points at, drained on mount and on the nudge.
const useNotebookSearchReveal = () => {
  const { activeBuffer, isNavigatingFromSearchRef } = useEditor()
  const {
    setFocusedCell,
    setMaximizedCellId,
    setNotebookMode,
    getCellsSnapshot,
  } = useNotebookActions()
  const { maximizedCellId, notebookMode } = useNotebookState()

  const bufferId = activeBuffer.id
  const maximizedCellIdRef = useRef(maximizedCellId)
  const notebookModeRef = useRef(notebookMode)
  useEffect(() => {
    maximizedCellIdRef.current = maximizedCellId
  }, [maximizedCellId])
  useEffect(() => {
    notebookModeRef.current = notebookMode
  }, [notebookMode])

  useEffect(() => {
    // Monaco/Metrics reset isNavigatingFromSearchRef on mount; notebooks must too.
    isNavigatingFromSearchRef.current = false

    const flashTimers = new Map<HTMLElement, number>()
    let cancelScroll: (() => void) | undefined
    const clearFlash = (node: HTMLElement) => {
      const timer = flashTimers.get(node)
      if (timer !== undefined) window.clearTimeout(timer)
      flashTimers.delete(node)
      delete node.dataset.revealed
    }

    const applyReveal = () => {
      const request = getPendingReveal()
      if (!request || request.bufferId !== bufferId) return
      if (!getCellsSnapshot().some((cell) => cell.id === request.cellId)) return
      if (
        maximizedCellIdRef.current &&
        maximizedCellIdRef.current !== request.cellId
      ) {
        setMaximizedCellId(null)
      }
      const previewing = notebookModeRef.current === "preview"
      const flash = previewing && request.mode === "highlight"
      if (previewing && request.mode === "edit") setNotebookMode("edit")
      if (flash) consumeReveal(request.token)
      else setFocusedCell(request.cellId)
      cancelScroll?.()
      cancelScroll = withNotebookCellNode(request.cellId, (node) => {
        node.scrollIntoView({ block: "center" })
        if (!flash) return
        // Preview highlights the whole cell. Restart only this node's timer.
        clearFlash(node)
        node.dataset.revealed = "true"
        flashTimers.set(
          node,
          window.setTimeout(() => clearFlash(node), REVEAL_FLASH_MS),
        )
      })
      // SQL cell matches flash in their own editor (which consumes the request);
      // markdown/chart matches have no in-editor consumer, so clear here.
      if (
        request.notebookField === "chartName" ||
        request.cellType === "markdown"
      ) {
        consumeReveal(request.token)
      }
    }

    applyReveal()
    eventBus.subscribe(EventType.NOTEBOOK_REVEAL_CELL, applyReveal)
    return () => {
      eventBus.unsubscribe(EventType.NOTEBOOK_REVEAL_CELL, applyReveal)
      cancelScroll?.()
      for (const node of flashTimers.keys()) clearFlash(node)
    }
  }, [
    bufferId,
    getCellsSnapshot,
    setFocusedCell,
    setMaximizedCellId,
    setNotebookMode,
    isNavigatingFromSearchRef,
  ])
}

const NotebookContent: React.FC = () => {
  const {
    cells,
    settings,
    focusedCellId,
    maximizedCellId,
    runningCellIds,
    batchRun,
    batchSummary,
    notebookMode,
    fullscreen,
  } = useNotebookState()
  const { setFocusedCell } = useNotebookActions()
  const clearPreviewFocusOutsideCell = (
    e: React.MouseEvent<HTMLDivElement>,
  ) => {
    if (notebookMode !== "preview" || !focusedCellId) return
    const target = e.target as HTMLElement
    if (
      e.currentTarget.contains(target) &&
      !target.closest("[data-notebook-cell]")
    )
      setFocusedCell(null)
  }
  const chartEngine = useCellRefresh()
  const virtualizationEngine = useCellVirtualizationEngine()
  const layoutMode = settings.layoutMode ?? "list"
  useScrollRestoredCellIntoView(maximizedCellId)
  useScrollFocusedCellIntoViewOnOpen(focusedCellId)
  useNotebookSearchReveal()
  useCellBandObservers({
    onNearBand: useCallback(
      (cellId, inBand, distancePx) => {
        chartEngine?.setVisible(cellId, inBand)
        virtualizationEngine?.reportMountBand(cellId, inBand, distancePx)
      },
      [chartEngine, virtualizationEngine],
    ),
    onFarBand: useCallback(
      (cellId, inBand) => {
        virtualizationEngine?.reportRetainBand(cellId, inBand)
      },
      [virtualizationEngine],
    ),
    onUnrooted: useCallback(
      (cellIds) => {
        chartEngine?.setOnlyVisible(cellIds)
        for (const cellId of cellIds) {
          virtualizationEngine?.ensureFullContent(cellId)
        }
      },
      [chartEngine, virtualizationEngine],
    ),
  })

  if (cells.length === 0) {
    return (
      <NotebookWrapper>
        <NotebookToolbar />
        {notebookMode === "preview" ? (
          <CellListContainer $previewing>
            <PaneEmptyState>No cells yet</PaneEmptyState>
          </CellListContainer>
        ) : (
          <CellListContainer>
            <NotebookMcpPromo />
            <AddCellBottom alignCenter />
          </CellListContainer>
        )}
      </NotebookWrapper>
    )
  }

  const maximizedCell = shownMaximizedCell(cells, maximizedCellId, notebookMode)
  if (maximizedCell) {
    const cell = maximizedCell
    return (
      <NotebookWrapper onMouseDown={clearPreviewFocusOutsideCell}>
        {fullscreen ? (
          <NotebookToolbar />
        ) : (
          (batchRun || batchSummary) && <MaximizedNotebookBatchControls />
        )}
        <CellListContainer $maximized>
          <CellItem $maximized>
            <CellView
              cell={cell}
              index={cells.indexOf(maximizedCell)}
              totalCells={cells.length}
              layoutMode={layoutMode}
              autoRefreshDefault={settings.autoRefreshDefault}
              isFocused={focusedCellId === cell.id}
              isMaximized
              isRunning={runningCellIds.has(cell.id)}
            />
          </CellItem>
        </CellListContainer>
      </NotebookWrapper>
    )
  }

  return (
    <NotebookWrapper onMouseDown={clearPreviewFocusOutsideCell}>
      <NotebookToolbar />
      {layoutMode === "grid" ? <GridLayout /> : <ListLayout />}
    </NotebookWrapper>
  )
}

const NotebookArea = styled.div`
  display: flex;
  flex-direction: column;
  background-color: ${color("surfaceStage")};
  height: 100%;
  min-height: 0;
  min-width: 0;
  width: 100%;
  max-width: 100%;
  overflow: hidden;
`

const SeedFallback = styled.div`
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 1.6rem;
  height: 100%;
  width: 100%;
  color: ${color("contentSecondary")};
`

const VisuallyHiddenStatus = styled.span`
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
`

const SEED_SPINNER_DELAY_MS = 200

type SeedError = { message: string; retryable: boolean }

// Seeds from a queued Dexie read instead of the (potentially lagging) React
// buffer object: the queue orders the read behind every committed agent write,
// and the mount claim reroutes later agent ops to the live controller.
export const Notebook: React.FC = () => {
  const { activeBuffer, takeNotebookBatch } = useEditor()
  const [seed, setSeed] = useState<NotebookViewState | null>(null)
  const [seedError, setSeedError] = useState<SeedError | null>(null)
  const [seedAttempt, setSeedAttempt] = useState(0)
  const [showSeedSpinner, setShowSeedSpinner] = useState(false)

  const bufferId = typeof activeBuffer.id === "number" ? activeBuffer.id : null
  const isNotebook = !!activeBuffer.notebookViewState
  const archived = !!activeBuffer.archived
  const mounted = isNotebook && !archived && !!seed && !seedError
  useNotebookOpenTelemetry(bufferId, mounted)
  const previewView = activeBuffer.notebookViewState

  const previewSeed = useMemo(
    () =>
      archived && previewView
        ? migratePersistedNotebookView(previewView)
        : null,
    [archived, previewView],
  )

  const retrySeed = () => {
    void trackEvent(ConsoleEvent.NOTEBOOK_LOAD_RETRY, { notebookId: bufferId })
    setSeedAttempt((attempt) => attempt + 1)
  }

  useEffect(() => {
    if (bufferId === null || !isNotebook || archived) return
    let cancelled = false
    setSeedError(null)
    setShowSeedSpinner(false)
    const spinnerTimer = window.setTimeout(() => {
      if (!cancelled) setShowSeedSpinner(true)
    }, SEED_SPINNER_DELAY_MS)
    beginNotebookMount(bufferId).then(
      (result) => {
        if (cancelled) return
        if (result instanceof NotebookToolError) {
          takeNotebookBatch(bufferId)
          void trackEvent(ConsoleEvent.NOTEBOOK_OPEN_FAILED, {
            notebookId: bufferId,
            stage: "load",
            reason: notebookFailureReason(result),
          })
          setSeedError({ message: result.message, retryable: false })
        } else {
          setSeed(result)
        }
      },
      (error) => {
        if (!cancelled) {
          takeNotebookBatch(bufferId)
          void trackEvent(ConsoleEvent.NOTEBOOK_OPEN_FAILED, {
            notebookId: bufferId,
            stage: "load",
            reason: notebookFailureReason(error),
          })
          setSeedError({
            message: "Could not load this notebook.",
            retryable: true,
          })
        }
      },
    )
    return () => {
      cancelled = true
      window.clearTimeout(spinnerTimer)
      cancelNotebookMount(bufferId)
    }
  }, [
    trackEvent,
    bufferId,
    isNotebook,
    archived,
    seedAttempt,
    takeNotebookBatch,
  ])

  if (bufferId === null || !isNotebook) {
    return null
  }

  if (archived) {
    return (
      <NotebookArea>
        {previewSeed && (
          <NotebookProvider
            initialState={previewSeed}
            bufferId={bufferId}
            preview
          >
            <NotebookContent />
          </NotebookProvider>
        )}
      </NotebookArea>
    )
  }

  if (seedError) {
    return (
      <NotebookArea>
        <SeedFallback role="alert" aria-live="assertive" aria-atomic="true">
          <span>{seedError.message}</span>
          {seedError.retryable && (
            <Button variant="secondary" onClick={retrySeed}>
              Retry
            </Button>
          )}
        </SeedFallback>
      </NotebookArea>
    )
  }

  if (!seed) {
    return (
      <NotebookArea>
        <VisuallyHiddenStatus role="status">
          {showSeedSpinner ? "Loading notebook…" : ""}
        </VisuallyHiddenStatus>
        {showSeedSpinner && (
          <SeedFallback aria-hidden="true">
            <LoadingSpinner />
          </SeedFallback>
        )}
      </NotebookArea>
    )
  }

  return (
    <NotebookArea>
      <NotebookProvider initialState={seed} bufferId={bufferId}>
        <NotebookContent />
      </NotebookProvider>
    </NotebookArea>
  )
}
