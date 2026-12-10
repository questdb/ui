import { paletteColor } from "../../theme/chartPalette"
import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useVirtualizer, type VirtualItem } from "@tanstack/react-virtual"
import {
  useReactTable,
  getCoreRowModel,
  flexRender,
  type ColumnDef,
  type ColumnPinningState,
  type Header,
} from "@tanstack/react-table"

import type { ColumnDefinition } from "../../utils/questdb/types"
import type {
  CellValue,
  MaxColumnWidth,
  ResultGridDataSource,
  ResultGridRow,
  ResultGridViewport,
} from "./types"
import {
  applyMaxColumnWidth,
  clampColumnWidths,
  columnId,
  COLUMN_ID_PREFIX,
  sampleColumnWidths,
  isLeftAligned,
  formatCellValueForCopy,
  formatColumnType,
  gridCellDisplay,
} from "./inlineGridUtils"
import { useGridKeyboardNav } from "./useGridKeyboardNav"
import { matchFocusedRow } from "./highlight/identityIndex"
import {
  Cell,
  CellDirectionGlyph,
  CellText,
  ColResizer,
  DEFAULT_FLASH_DURATION_MS,
  GridContainer,
  HeaderCell,
  HeaderFormatButton,
  HeaderName,
  HeaderNameRow,
  HeaderRow,
  HeaderType,
  HEADER_HEIGHT,
  FreezeHandle,
  FrozenShadow,
  ResizeGhost,
  ResizerOverlay,
  Row,
  ROW_HEIGHT,
  ScrollContainer,
  StyledCopyButton,
} from "./styles"
import {
  MAX_VIRTUAL_ROWS,
  toAbsoluteIndex,
  toVisibleAbsoluteRange,
} from "./virtualRowMapping"
import { DIRECTION_GLYPH_WIDTH, MIN_COLUMN_WIDTH } from "./dimensions"
import { useContainerWidth } from "./useContainerWidth"
import { useFontsReady } from "./useFontsReady"
import { useScrollShadows } from "./useScrollShadows"
import { useColumnSizing } from "./useColumnSizing"
import { useFreezeDrag } from "./useFreezeDrag"
import { useCellHoverTooltip } from "./useCellHoverTooltip"
import {
  EMPTY_HIGHLIGHT_LOOKUP,
  type CellDirection,
  type CellHighlight,
  type HighlightLookup,
} from "./highlight/types"
import { prefersReducedMotion } from "../../utils/prefersReducedMotion"
import { useTheme } from "styled-components"
import { SlidersHorizontalIcon } from "@phosphor-icons/react"
import {
  formatTargetOf,
  columnToneColor,
  toneTextColor,
  toneOf,
  type ColumnFormat,
  type ColumnFormats,
} from "../../utils/formats/columnFormat"
import {
  CellVisualLayer,
  sparklinePointsOf,
  columnScalesOf,
  type ColumnScale,
} from "./cellVisuals"

declare module "@tanstack/react-table" {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  interface ColumnMeta<TData, TValue> {
    col?: ColumnDefinition
  }
}

const FREEZE_HANDLE_EDGE_INSET = 4

type GridCellProps = {
  gridId: string
  rowIndex: number
  colIndex: number
  rawValue: CellValue
  loaded: boolean
  col: ColumnDefinition | undefined
  colWidth: number
  left: number
  width: number
  isActive: boolean
  rowSelected: boolean
  isPulsing: boolean
  isDesignatedTimestamp: boolean
  frozen?: boolean
  highlight: CellHighlight | undefined
  direction: CellDirection | undefined
  hasDirectionSlot: boolean
  flashParity: 0 | 1
  flashStartedAt: number
  flashDurationMs: number
  onCellMouseDown?: (row: number, col: number, event: React.MouseEvent) => void
  onCellClick: (row: number, col: number, event: React.MouseEvent) => void
  // The column's format and the scale its in-cell visual draws against.
  format?: ColumnFormat
  scale?: ColumnScale
}

const GridCell = React.memo(function GridCell({
  gridId,
  rowIndex,
  colIndex,
  rawValue,
  loaded,
  col,
  colWidth,
  left,
  width,
  isActive,
  rowSelected,
  isPulsing,
  isDesignatedTimestamp,
  frozen,
  highlight,
  direction,
  hasDirectionSlot,
  flashParity,
  flashStartedAt,
  flashDurationMs,
  onCellMouseDown,
  onCellClick,
  format: savedFormat,
  scale,
}: GridCellProps) {
  const theme = useTheme()
  const colType = col?.type ?? ""
  // Formats are saved by name, but a sibling statement can use that name
  // for a different SQL type.
  const format = formatTargetOf(colType) === null ? undefined : savedFormat
  const align = isLeftAligned(colType) ? "left" : "right"
  const sparklinePoints =
    loaded && format?.visual === "sparkline"
      ? sparklinePointsOf(rawValue)
      : undefined
  const display =
    loaded && sparklinePoints === undefined
      ? gridCellDisplay(rawValue, col, format, colWidth)
      : undefined
  const tone = loaded ? toneOf(rawValue, format) : undefined
  const toneCss = tone ? columnToneColor(tone, theme.color) : undefined
  const textTone = toneTextColor(tone, theme.color) ?? toneCss
  const flashes = highlight?.display === "temporary" && !prefersReducedMotion()
  const tint =
    highlight?.display === "temporary" && !flashes
      ? (highlight.underlay ?? highlight)
      : highlight
  const highlightMode = tint ? (flashes ? "temporary" : "always") : undefined
  // The flash is timed from the result, not from the mount: a cell that
  // mounts later joins partway through, or past the end and shows nothing.
  // Fixed per result so a re-render, such as a click, does not move it.
  const flashDelay = useMemo(
    () =>
      highlightMode === "temporary"
        ? `${flashStartedAt - Date.now()}ms`
        : undefined,
    [flashStartedAt, highlightMode],
  )
  return (
    <Cell
      id={`${gridId}-cell-${rowIndex}-${colIndex}`}
      data-grid-coordinate={`cell-${rowIndex}-${colIndex}`}
      data-hook="grid-cell"
      data-pulse={isPulsing ? "true" : undefined}
      data-frozen={frozen ? "true" : undefined}
      data-timestamp={isDesignatedTimestamp ? "true" : undefined}
      data-highlight={highlightMode}
      data-highlight-color={tint?.color}
      data-direction={direction}
      style={{
        position: frozen ? "sticky" : "absolute",
        left,
        width,
        ...(isPulsing ? { zIndex: 4 } : frozen ? { zIndex: 2 } : {}),
        ...(flashDelay
          ? {
              animationDelay: flashDelay,
              animationDuration: `${flashDurationMs}ms`,
            }
          : {}),
      }}
      $isNull={loaded && rawValue === null}
      $isTimestamp={isDesignatedTimestamp}
      $isActive={isActive}
      $rowSelected={rowSelected}
      $isPulsing={isPulsing}
      $frozen={frozen}
      $highlightColor={tint?.color}
      $highlightBlend={tint?.blend}
      $highlightUnderlay={flashes ? highlight?.underlay : undefined}
      $highlightMode={highlightMode}
      $flashParity={flashParity}
      onMouseDown={
        onCellMouseDown &&
        ((event) => onCellMouseDown(rowIndex, colIndex, event))
      }
      onClick={(event) => onCellClick(rowIndex, colIndex, event)}
      role="gridcell"
      aria-label={
        sparklinePoints === undefined
          ? undefined
          : formatCellValueForCopy(rawValue, col)
      }
      aria-colindex={colIndex + 1}
      aria-selected={isActive}
    >
      {loaded && format?.visual && (
        <CellVisualLayer
          visual={format.visual}
          value={rawValue}
          scale={scale}
          color={toneCss ?? paletteColor(theme.color, "blue")}
          sparklinePoints={sparklinePoints}
        />
      )}
      <CellText
        data-hook="grid-cell-text"
        data-formatted={display?.formatted ? "true" : undefined}
        style={{
          textAlign: align,
          ...(textTone ? { color: textTone } : {}),
          ...(format?.visual ? { position: "relative", zIndex: 1 } : {}),
        }}
      >
        {display?.text}
      </CellText>
      {hasDirectionSlot && (
        <CellDirectionGlyph $direction={direction} aria-hidden>
          {direction === "up" ? "▲" : direction === "down" ? "▼" : null}
        </CellDirectionGlyph>
      )}
    </Cell>
  )
})

type CellAction = { run: () => void; keepFocus: boolean }

type Props = {
  dataSource: ResultGridDataSource
  maxColumnWidth: MaxColumnWidth
  // Formats by column name: text, colour thresholds and in-cell visuals.
  columnFormats?: ColumnFormats
  // Resolve without side effects on mouse down, then run on click or Enter.
  // A repeat selection may run an action while allowing normal grid focus.
  cellAction?: (row: ResultGridRow, column: number) => CellAction | undefined
  // Shows a "Format column" button in each header (notebooks).
  onFormatColumn?: (column: string) => void
  runToken?: number // changes per run to reset focus/selection on the grid
  // Follow a unique row across refreshes. Without a match, only grids that
  // cannot activate cells keep their positional focus. Omit for paged grids.
  rowIdentityColumns?: string[]
  selectedRows?: ReadonlySet<number>
  cellHighlights?: HighlightLookup
  // Flips on every highlighted result so a repeated flash restarts.
  flashParity?: 0 | 1
  // When the highlighted result landed, so a flash ends one duration after
  // that whenever its cell mounts.
  flashStartedAt?: number
  flashDurationMs?: number
  isFocused?: boolean
  initialColumnSizing?: Record<string, number>
  onColumnSizingCommit?: (sizing: Record<string, number>) => void
  registerColumnSizingFlush?: (flush: () => void) => () => void
  initialColumnOrder?: string[]
  onColumnOrderCommit?: (order: string[]) => void
  initialPinnedColumns?: string[]
  onPinnedColumnsCommit?: (pinnedLeft: string[]) => void
  initialViewport?: ResultGridViewport
  onViewportSave?: (viewport: ResultGridViewport) => void
  onYieldFocus?: () => void
  onResetLayout?: () => void
  onSelectionChange?: (hasSelection: boolean) => void
  onCellCopy?: () => void
  onColumnCopy?: () => void
  lockColumnLayout?: boolean
}

export type ResultGridHandle = {
  resetLayout: () => void
  shuffleFocusedColumnToFront: () => void
  toggleFreezeLeft: () => void
}

const EMPTY_TABLE_DATA: ResultGridRow[] = []

const EMPTY_HEADERS: Header<ResultGridRow, unknown>[] = []

type CellPosition = { frozen: boolean; left: number; width: number }

const renderFrozenThenCenter = (
  headers: Header<ResultGridRow, unknown>[],
  frozenCount: number,
  virtualColumns: VirtualItem[],
  renderColumn: (
    header: Header<ResultGridRow, unknown>,
    visualIndex: number,
    pos: CellPosition,
  ) => React.ReactNode,
) => (
  <>
    {headers.slice(0, frozenCount).map((header, i) =>
      renderColumn(header, i, {
        frozen: true,
        left: header.column.getStart("left"),
        width: header.getSize(),
      }),
    )}
    {virtualColumns.map((virtualCol) => {
      if (virtualCol.index < frozenCount) return null
      const header = headers[virtualCol.index]
      if (!header) return null
      return renderColumn(header, virtualCol.index, {
        frozen: false,
        left: virtualCol.start,
        width: virtualCol.size,
      })
    })}
  </>
)

export const ResultGrid = forwardRef<ResultGridHandle, Props>(
  (
    {
      dataSource,
      maxColumnWidth,
      columnFormats,
      cellAction,
      onFormatColumn,
      runToken,
      rowIdentityColumns,
      selectedRows,
      cellHighlights = EMPTY_HIGHLIGHT_LOOKUP,
      flashParity = 0,
      flashStartedAt = 0,
      flashDurationMs = DEFAULT_FLASH_DURATION_MS,
      isFocused = true,
      initialColumnSizing,
      onColumnSizingCommit,
      registerColumnSizingFlush,
      initialColumnOrder,
      onColumnOrderCommit,
      initialPinnedColumns,
      onPinnedColumnsCommit,
      initialViewport,
      onViewportSave,
      onYieldFocus,
      onResetLayout,
      onSelectionChange,
      onCellCopy,
      onColumnCopy,
      lockColumnLayout = false,
    },
    ref,
  ) => {
    const {
      columns,
      rowCount,
      designatedTimestamp,
      getRow,
      sampleRows,
      onVisibleRowsChange,
    } = dataSource

    // In-cell bars and meters scale against the loaded rows.
    const columnScales = useMemo(
      () => columnScalesOf(columns, sampleRows, columnFormats),
      [columns, sampleRows, columnFormats],
    )

    const gridId = useId()
    const gridRef = useRef<HTMLDivElement>(null)
    const scrollRef = useRef<HTMLDivElement>(null)

    const saveViewport = useCallback(() => {
      const viewport = scrollRef.current
      if (!viewport) return
      onViewportSave?.({
        scrollTop: viewport.scrollTop,
        scrollLeft: viewport.scrollLeft,
      })
    }, [onViewportSave])

    // Saved on unmount, and on every scroll: a grid that replaces this one in
    // the same commit (a notebook switching Edit and Preview) reads it before
    // this one unmounts.
    useLayoutEffect(() => () => saveViewport(), [saveViewport])

    const containerWidth = useContainerWidth(gridRef)
    const fontsReady = useFontsReady()
    const { scrolledDown, shadowLeft, handleScroll } =
      useScrollShadows(scrollRef)

    const virtualRowCount = Math.min(rowCount, MAX_VIRTUAL_ROWS)

    // Measuring the sampled cells is the expensive part, so it runs once per
    // result and set of number formats — and once more if the webfont
    // finishes loading after a fallback-font measurement.
    const sampledWidths = useMemo(
      () => sampleColumnWidths(columns, sampleRows, columnFormats),
      [columns, sampleRows, columnFormats, fontsReady],
    )

    const cappedWidths = useMemo(
      () => applyMaxColumnWidth(sampledWidths, maxColumnWidth),
      [sampledWidths, maxColumnWidth],
    )

    const clampedWidths = useMemo(
      () =>
        containerWidth === null
          ? null
          : clampColumnWidths(cappedWidths, containerWidth),
      [cappedWidths, containerWidth],
    )

    const columnDefs = useMemo<ColumnDef<ResultGridRow, unknown>[]>(() => {
      const widths = clampedWidths ?? cappedWidths
      return columns.map((col, i) => ({
        id: columnId(i),
        accessorFn: (row: ResultGridRow) => row[i],
        header: col.name,
        size:
          widths[i] +
          (cellHighlights.hasDirection(i) ? DIRECTION_GLYPH_WIDTH : 0),
        minSize: MIN_COLUMN_WIDTH,
        meta: { col },
      }))
    }, [columns, clampedWidths, cappedWidths, cellHighlights])

    const [columnOrder, setColumnOrder] = useState<string[]>([])
    const [columnPinning, setColumnPinning] = useState<ColumnPinningState>({
      left: [],
      right: [],
    })

    const table = useReactTable({
      // Rows come from the windowed data source, not the table — an empty
      // dataset keeps the table from holding every row.
      data: EMPTY_TABLE_DATA,
      columns: columnDefs,
      columnResizeMode: "onEnd",
      state: { columnOrder, columnPinning },
      onColumnOrderChange: setColumnOrder,
      onColumnPinningChange: setColumnPinning,
      getCoreRowModel: getCoreRowModel(),
    })

    // Restore before paint; an empty value clears any prior overrides. A user
    // resize updates TanStack's own columnSizing, not these props, so it stays.
    useLayoutEffect(() => {
      table.setColumnSizing(initialColumnSizing ?? {})
    }, [initialColumnSizing])

    useLayoutEffect(() => {
      setColumnOrder(initialColumnOrder ?? [])
    }, [initialColumnOrder])

    useLayoutEffect(() => {
      setColumnPinning({ left: initialPinnedColumns ?? [], right: [] })
    }, [initialPinnedColumns])

    const leftHeaders = table.getLeftHeaderGroups()[0]?.headers ?? EMPTY_HEADERS
    const centerHeaders =
      table.getCenterHeaderGroups()[0]?.headers ?? EMPTY_HEADERS
    // Memoized so consumers that take `headers` as a dependency (the
    // scroll-context effect, the freeze-drag callback) don't re-run on every
    // render — including every scroll frame, where a fresh array would.
    const headers = useMemo(
      () => [...leftHeaders, ...centerHeaders],
      [leftHeaders, centerHeaders],
    )
    const frozenCount = leftHeaders.length
    const frozenWidth = table.getLeftTotalSize()
    const { columnSizing, commitSizingDebounced, cancelPendingSizing } =
      useColumnSizing(table, onColumnSizingCommit, registerColumnSizingFlush)

    // Must follow the visual layout (pinned columns first), the same order as
    // `headers`. getVisibleLeafColumns() ignores pinning, so deriving the data
    // index from it would mismatch a frozen column whose neighbour was moved.
    const visualLeafIds = useMemo(
      () => headers.map((header) => header.column.id),
      [columnOrder, columnPinning, columnDefs],
    )
    // Parsed once per layout change, not per cell on every render.
    const visualDataIndices = useMemo(
      () =>
        visualLeafIds.map((id) =>
          parseInt(id.slice(COLUMN_ID_PREFIX.length), 10),
        ),
      [visualLeafIds],
    )
    const dataIndexAt = useCallback(
      (visualCol: number): number => visualDataIndices[visualCol] ?? visualCol,
      [visualDataIndices],
    )

    // Prefix sums of column widths, so a column's left offset is an O(1) lookup
    // instead of an O(col) re-sum on every keyboard move and resize render.
    const columnOffsets = useMemo(() => {
      const offsets = [0]
      for (let i = 0; i < headers.length; i++) {
        offsets.push(offsets[i] + headers[i].getSize())
      }
      return offsets
    }, [columnOrder, columnPinning, columnDefs, columnSizing])

    // undefined means the row's page hasn't loaded yet, unlike a SQL null.
    const getData = useCallback(
      (row: number, col: number) =>
        getRow(toAbsoluteIndex(row, rowCount))?.[dataIndexAt(col)],
      [getRow, rowCount, dataIndexAt],
    )

    const getColumn = useCallback(
      (col: number) => columns[dataIndexAt(col)],
      [columns, dataIndexAt],
    )

    const moveColumnToFront = useCallback(
      (visualCol: number): number | null => {
        const id = visualLeafIds[visualCol]
        if (!id) return null
        const frontIndex = visualCol < frozenCount ? 0 : frozenCount
        if (visualCol === frontIndex) return frontIndex
        // A frozen column reorders within the frozen band — its columnOrder is
        // ignored while pinned, so reorder the pin list instead, landing it at
        // visual index 0.
        if (visualCol < frozenCount) {
          const left = columnPinning.left ?? []
          const nextLeft = [id, ...left.filter((other) => other !== id)]
          setColumnPinning({ left: nextLeft, right: [] })
          onPinnedColumnsCommit?.(nextLeft)
          return frontIndex
        }
        const ids = columnOrder.length
          ? columnOrder
          : columnDefs.map((d) => d.id as string)
        const next = [id, ...ids.filter((other) => other !== id)]
        setColumnOrder(next)
        onColumnOrderCommit?.(next)
        return frontIndex
      },
      [
        visualLeafIds,
        frozenCount,
        columnPinning,
        columnOrder,
        columnDefs,
        onColumnOrderCommit,
        onPinnedColumnsCommit,
      ],
    )

    const toggleFreeze = useCallback(() => {
      let next: ColumnPinningState
      if ((columnPinning.left ?? []).length > 0) {
        next = { left: [], right: [] }
      } else {
        const firstId = table.getCenterLeafColumns()[0]?.id
        next = firstId ? { left: [firstId], right: [] } : columnPinning
      }
      setColumnPinning(next)
      onPinnedColumnsCommit?.(next.left ?? [])
    }, [columnPinning, table, onPinnedColumnsCommit])

    const { freezeDragX, onFreezeMouseDown } = useFreezeDrag(
      gridRef,
      scrollRef,
      headers,
      frozenCount,
      visualLeafIds,
      setColumnPinning,
      onPinnedColumnsCommit,
    )

    const resetLayout = useCallback(() => {
      cancelPendingSizing()
      table.setColumnSizing({})
      setColumnOrder([])
      setColumnPinning({ left: [], right: [] })
      onPinnedColumnsCommit?.([])
      if (scrollRef.current) scrollRef.current.scrollLeft = 0
      onResetLayout?.()
    }, [table, onResetLayout, onPinnedColumnsCommit, cancelPendingSizing])

    const scrollContextRef = useRef<{
      scrollElement: HTMLElement
      rowHeight: number
      headerHeight: number
      frozenWidth: number
      frozenColCount: number
      getColumnOffset: (col: number) => number
      getColumnWidth: (col: number) => number
    } | null>(null)

    useEffect(() => {
      if (scrollRef.current) {
        scrollContextRef.current = {
          scrollElement: scrollRef.current,
          rowHeight: ROW_HEIGHT,
          headerHeight: HEADER_HEIGHT,
          frozenWidth,
          frozenColCount: frozenCount,
          getColumnOffset: (col: number) => columnOffsets[col] ?? 0,
          getColumnWidth: (col: number) => headers[col]?.getSize() ?? 0,
        }
      }
    }, [headers, frozenWidth, frozenCount, columnOffsets])

    const {
      focusedCell,
      setFocusedCell,
      copyPulse,
      onCellClick: onGridCellClick,
      onKeyDown,
      onBlur,
    } = useGridKeyboardNav(
      virtualRowCount,
      columns.length,
      getData,
      getColumn,
      scrollContextRef,
      onCellCopy,
    )
    const canActivate = cellAction !== undefined
    const previousFocusSource = useRef({
      dataSource,
      runToken,
      rowIdentityColumns,
      canActivate,
    })
    useLayoutEffect(() => {
      const previous = previousFocusSource.current
      previousFocusSource.current = {
        dataSource,
        runToken,
        rowIdentityColumns,
        canActivate,
      }
      if (rowIdentityColumns === undefined || previous.runToken !== runToken)
        return
      // A newly enabled interaction needs a fresh target. Positional focus
      // may have followed a different record while activation was disabled.
      if (canActivate && !previous.canActivate) {
        setFocusedCell(null)
        return
      }
      if (previous.dataSource === dataSource) return
      const sameIdentity =
        previous.rowIdentityColumns?.length === rowIdentityColumns.length &&
        rowIdentityColumns.every(
          (name, index) => name === previous.rowIdentityColumns?.[index],
        )
      setFocusedCell((cell) => {
        if (!cell) return cell
        const fallback = canActivate ? null : cell
        if (!sameIdentity) return fallback
        // Notebook rows fit the indexed range, where virtual and actual
        // positions coincide. Larger results cannot prove a unique match.
        const row = matchFocusedRow(
          previous.dataSource,
          dataSource,
          cell.row,
          rowIdentityColumns,
        )
        if (row === null) return fallback
        return row === cell.row ? cell : { ...cell, row }
      })
    }, [dataSource, runToken, rowIdentityColumns, canActivate, setFocusedCell])
    // A new page replaces getRow. Keep the click prop passed to every cell
    // stable while activation reads the current rows and column layout.
    const cellActionRef = useRef<
      ((row: number, col: number) => CellAction | undefined) | null
    >(null)
    cellActionRef.current = cellAction
      ? (row, col) => {
          const data = getRow(toAbsoluteIndex(row, rowCount))
          if (data) return cellAction(data, dataIndexAt(col))
        }
      : null
    const onCellMouseDown = useCallback(
      (row: number, col: number, event: React.MouseEvent) => {
        if (event.button !== 0 || !cellActionRef.current?.(row, col)?.keepFocus)
          return
        event.preventDefault()
        event.stopPropagation()
      },
      [],
    )
    const onCellClick = useCallback(
      (row: number, col: number, event: React.MouseEvent) => {
        const action = cellActionRef.current?.(row, col)
        if (action?.keepFocus) {
          event.stopPropagation()
          action.run()
          return
        }
        onGridCellClick(row, col)
        // The variable or the row can change between mouse down and click.
        if (
          cellActionRef.current &&
          !gridRef.current?.contains(document.activeElement)
        )
          gridRef.current?.focus({ preventScroll: true })
        action?.run()
      },
      [onGridCellClick],
    )

    const {
      overlay: cellTooltipOverlay,
      onMouseOver: onCellTooltipMouseOver,
      onMouseLeave: onCellTooltipMouseLeave,
      hideTooltip: hideCellTooltip,
    } = useCellHoverTooltip(getData, getColumn)

    const handleViewportScroll = useCallback(() => {
      hideCellTooltip()
      handleScroll()
      saveViewport()
    }, [hideCellTooltip, handleScroll, saveViewport])

    useEffect(() => {
      hideCellTooltip()
    }, [dataSource, runToken, hideCellTooltip])

    const hasSelection = focusedCell != null
    useEffect(() => {
      onSelectionChange?.(hasSelection)
    }, [hasSelection, onSelectionChange])

    const shuffleFocusedColumnToFront = useCallback(() => {
      if (!focusedCell) return
      const targetCol = moveColumnToFront(focusedCell.col)
      if (targetCol === null) return
      setFocusedCell({ row: focusedCell.row, col: targetCol })
      // The column lands at the left edge of the scrollable area, so scroll
      // there to keep it in view. A frozen target is sticky and already shown.
      if (targetCol >= frozenCount && scrollRef.current) {
        scrollRef.current.scrollLeft = 0
      }
    }, [focusedCell, moveColumnToFront, setFocusedCell, frozenCount])

    const handleGridKeyDown = useCallback(
      (e: React.KeyboardEvent) => {
        if (e.key === "F2") {
          e.preventDefault()
          setFocusedCell(null)
          gridRef.current?.blur()
          onYieldFocus?.()
          return
        }
        // Keep "/" from reaching DocSearch even when column moves are locked.
        if (e.key === "/" && !e.metaKey && !e.ctrlKey && focusedCell) {
          e.preventDefault()
          e.stopPropagation()
          if (!lockColumnLayout) shuffleFocusedColumnToFront()
          return
        }
        // preventDefault stops the browser's bookmark shortcut.
        if ((e.ctrlKey || e.metaKey) && (e.key === "b" || e.key === "B")) {
          e.preventDefault()
          e.stopPropagation()
          if (!lockColumnLayout) resetLayout()
          return
        }
        if (
          e.key === "ArrowDown" &&
          e.target === e.currentTarget &&
          !focusedCell &&
          cellActionRef.current &&
          rowCount > 0 &&
          columns.length > 0
        ) {
          e.preventDefault()
          e.stopPropagation()
          const viewport = scrollRef.current
          const firstVisibleRow = Math.min(
            rowCount - 1,
            Math.max(0, Math.floor((viewport?.scrollTop ?? 0) / ROW_HEIGHT)),
          )
          const firstVisibleColumn =
            frozenCount > 0
              ? 0
              : columnOffsets.findIndex(
                  (_, index) =>
                    columnOffsets[index + 1] > (viewport?.scrollLeft ?? 0),
                )
          setFocusedCell({
            row: firstVisibleRow,
            col: Math.max(firstVisibleColumn, 0),
          })
          return
        }
        if (
          (e.key === "Enter" || e.key === " ") &&
          e.target === e.currentTarget &&
          !e.altKey &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.shiftKey &&
          !e.nativeEvent.isComposing &&
          focusedCell &&
          cellActionRef.current
        ) {
          e.preventDefault()
          e.stopPropagation()
          const active = e.currentTarget.getAttribute("aria-activedescendant")
          const viewport = scrollRef.current
          const rowVisible =
            !viewport ||
            ((focusedCell.row + 1) * ROW_HEIGHT > viewport.scrollTop &&
              focusedCell.row * ROW_HEIGHT + HEADER_HEIGHT <
                viewport.scrollTop + (viewport.clientHeight || Infinity))
          const colVisible =
            !viewport ||
            focusedCell.col < frozenCount ||
            (columnOffsets[focusedCell.col + 1] >
              viewport.scrollLeft + frozenWidth &&
              columnOffsets[focusedCell.col] <
                viewport.scrollLeft + (viewport.clientWidth || Infinity))
          if (
            !e.repeat &&
            rowVisible &&
            colVisible &&
            active === `${gridId}-cell-${focusedCell.row}-${focusedCell.col}`
          )
            cellActionRef.current(focusedCell.row, focusedCell.col)?.run()
          return
        }
        onKeyDown(e)
      },
      [
        onKeyDown,
        focusedCell,
        rowCount,
        columns.length,
        columnOffsets,
        frozenCount,
        frozenWidth,
        gridId,
        shuffleFocusedColumnToFront,
        onYieldFocus,
        setFocusedCell,
        resetLayout,
        lockColumnLayout,
      ],
    )

    useImperativeHandle(
      ref,
      () => ({
        resetLayout,
        toggleFreezeLeft: toggleFreeze,
        shuffleFocusedColumnToFront,
      }),
      [resetLayout, toggleFreeze, shuffleFocusedColumnToFront],
    )

    const prevRunTokenRef = useRef(runToken)

    const isCellFocused = (row: number, col: number) =>
      focusedCell?.row === row && focusedCell?.col === col

    const isCellPulsing = (row: number, col: number) =>
      copyPulse?.row === row && copyPulse?.col === col

    const rowVirtualizer = useVirtualizer({
      count: virtualRowCount,
      getScrollElement: () => scrollRef.current,
      estimateSize: () => ROW_HEIGHT,
      initialOffset: initialViewport?.scrollTop ?? 0,
      overscan: 3,
    })

    const columnVirtualizer = useVirtualizer({
      horizontal: true,
      count: headers.length,
      getScrollElement: () => scrollRef.current,
      estimateSize: (index) => headers[index]?.getSize() ?? 100,
      initialOffset: initialViewport?.scrollLeft ?? 0,
      overscan: 2,
    })

    // Re-measure so a reorder/resize/new-data doesn't leave the virtualizer with
    // stale per-index widths until the next scroll.
    useEffect(() => {
      columnVirtualizer.measure()
    }, [
      columnSizing,
      columnDefs,
      columnOrder,
      columnPinning,
      columnVirtualizer,
    ])

    useEffect(() => {
      if (prevRunTokenRef.current === runToken) return
      prevRunTokenRef.current = runToken
      setFocusedCell(null)
      gridRef.current?.blur()
      if (scrollRef.current) {
        scrollRef.current.scrollTop = 0
        scrollRef.current.scrollLeft = 0
      }
    }, [runToken])

    const totalWidth = columnVirtualizer.getTotalSize()
    const totalHeight = rowVirtualizer.getTotalSize()
    const virtualRows = rowVirtualizer.getVirtualItems()
    const virtualColumns = columnVirtualizer.getVirtualItems()
    const rowsToRender = containerWidth === null ? [] : virtualRows

    const firstVirtual = virtualRows[0]?.index ?? 0
    const lastVirtual = virtualRows[virtualRows.length - 1]?.index ?? 0
    const prevFirstAbsRef = useRef(0)
    useEffect(() => {
      if (!onVisibleRowsChange || virtualRowCount === 0) return
      const { firstIndex, lastIndex } = toVisibleAbsoluteRange(
        firstVirtual,
        lastVirtual,
        rowCount,
      )
      const direction = firstIndex >= prevFirstAbsRef.current ? 1 : -1
      prevFirstAbsRef.current = firstIndex
      onVisibleRowsChange({ firstIndex, lastIndex, direction })
    }, [
      firstVirtual,
      lastVirtual,
      rowCount,
      virtualRowCount,
      onVisibleRowsChange,
    ])

    // Shared by the in-header (center columns) and overlay (frozen columns)
    // resizers. style positions the overlay ones; header ones use the default.
    const renderResizer = useCallback(
      (header: (typeof headers)[number], style?: React.CSSProperties) => (
        <ColResizer
          key={header.id}
          data-hook="grid-col-resizer"
          style={style}
          onMouseDown={header.getResizeHandler()}
          onTouchStart={header.getResizeHandler()}
          onKeyDown={(e) => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return
            e.preventDefault()
            const step = e.shiftKey ? 40 : 10
            const delta = e.key === "ArrowRight" ? step : -step
            const previous = header.getSize()
            const next = Math.max(MIN_COLUMN_WIDTH, previous + delta)
            if (next === previous) return
            const nextSizing = {
              ...table.getState().columnSizing,
              [header.column.id]: next,
            }
            table.setColumnSizing(nextSizing)
            commitSizingDebounced(nextSizing)
          }}
          role="separator"
          aria-orientation="vertical"
          aria-label={`Resize column ${header.column.columnDef.meta?.col?.name ?? ""}`}
          tabIndex={0}
        />
      ),
      [table, commitSizingDebounced],
    )

    const headerSignature = virtualColumns
      .map((c) => `${c.index}:${c.start}:${c.size}`)
      .join("|")

    const headerRow = useMemo(() => {
      const renderHeaderCell = (
        header: (typeof headers)[number],
        visualIndex: number,
        pos: { frozen: boolean; left: number; width: number },
      ) => {
        const col = header.column.columnDef.meta?.col
        const colType = col?.type ?? ""
        const formattedType = col ? formatColumnType(col) : colType
        const align = isLeftAligned(colType) ? "left" : "right"
        return (
          <HeaderCell
            key={header.id}
            $align={align}
            $frozen={pos.frozen}
            style={{
              position: pos.frozen ? "sticky" : "absolute",
              left: pos.left,
              width: pos.width,
              // Above the scrolling center headers (which have no z-index).
              ...(pos.frozen && { zIndex: 2 }),
            }}
            role="columnheader"
            aria-colindex={visualIndex + 1}
          >
            <HeaderNameRow $align={align}>
              <HeaderName data-hook="grid-header-name">
                {flexRender(
                  header.column.columnDef.header,
                  header.getContext(),
                )}
              </HeaderName>
              <StyledCopyButton
                className="header-copy-btn"
                text={
                  typeof header.column.columnDef.header === "string"
                    ? header.column.columnDef.header
                    : ""
                }
                onCopy={onColumnCopy}
                iconOnly
                size="sm"
                variant="ghost"
                copiedMode="replace"
              />
            </HeaderNameRow>
            <HeaderType title={formattedType}>{formattedType}</HeaderType>
            {!lockColumnLayout &&
              onFormatColumn &&
              col &&
              // Formats change how numbers and arrays read: those columns,
              // or one that already has a format.
              (formatTargetOf(col.type) !== null ||
                columnFormats?.[col.name] !== undefined) && (
                <HeaderFormatButton
                  className="header-format-btn"
                  type="button"
                  variant="ghost"
                  size="sm"
                  $align={align}
                  $formatted={columnFormats?.[col.name] !== undefined}
                  aria-label={`Format column ${col.name}`}
                  title={
                    columnFormats?.[col.name]
                      ? `${col.name} has a format: edit it`
                      : `Format ${col.name}`
                  }
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation()
                    onFormatColumn(col.name)
                  }}
                >
                  <SlidersHorizontalIcon size={12} />
                </HeaderFormatButton>
              )}
            {!pos.frozen && !lockColumnLayout && renderResizer(header)}
          </HeaderCell>
        )
      }
      return (
        <HeaderRow
          $shadowBottom={scrolledDown}
          // z-index 3 keeps the sticky header above the frozen body cells (2);
          // it stays below the freeze handle (5), which covers the columns.
          style={{ width: totalWidth, position: "sticky", top: 0, zIndex: 3 }}
          role="row"
          aria-rowindex={1}
        >
          {renderFrozenThenCenter(
            headers,
            frozenCount,
            virtualColumns,
            renderHeaderCell,
          )}
        </HeaderRow>
      )
    }, [
      headerSignature,
      scrolledDown,
      totalWidth,
      columnSizing,
      frozenCount,
      headers,
      onColumnCopy,
      onFormatColumn,
      columnFormats,
      renderResizer,
      lockColumnLayout,
    ])

    const sizingInfo = table.getState().columnSizingInfo
    let resizeGhostLeft: number | null = null
    if (sizingInfo.isResizingColumn) {
      const idx = headers.findIndex(
        (h) => h.column.id === sizingInfo.isResizingColumn,
      )
      if (idx >= 0) {
        const left = columnOffsets[idx] ?? 0
        const futureWidth = Math.max(
          60,
          headers[idx].getSize() + (sizingInfo.deltaOffset ?? 0),
        )
        const scrollLeft =
          idx < frozenCount ? 0 : (scrollRef.current?.scrollLeft ?? 0)
        resizeGhostLeft = left + futureWidth - scrollLeft
      }
    }

    const viewportWidth = scrollRef.current?.clientWidth ?? containerWidth ?? 0
    const freezeHandleLeft = Math.min(
      frozenWidth,
      Math.max(0, viewportWidth - FREEZE_HANDLE_EDGE_INSET),
    )

    const focusedCellRendered =
      focusedCell != null &&
      focusedCell.row >= firstVirtual &&
      focusedCell.row <= lastVirtual &&
      (focusedCell.col < frozenCount ||
        virtualColumns.some((vc) => vc.index === focusedCell.col))

    return (
      <GridContainer
        ref={gridRef}
        tabIndex={0}
        onKeyDown={handleGridKeyDown}
        onBlur={onBlur}
        role="grid"
        aria-rowcount={rowCount + 1}
        aria-colcount={columns.length}
        aria-activedescendant={
          focusedCell && focusedCellRendered
            ? `${gridId}-cell-${focusedCell.row}-${focusedCell.col}`
            : undefined
        }
      >
        <ScrollContainer
          ref={scrollRef}
          data-hook="grid-viewport"
          onScroll={handleViewportScroll}
          onMouseOver={onCellTooltipMouseOver}
          onMouseLeave={onCellTooltipMouseLeave}
          $scrollable={isFocused}
          role="presentation"
        >
          {headerRow}

          <div
            data-hook="grid-canvas"
            role="rowgroup"
            style={{
              height: totalHeight,
              width: totalWidth,
              position: "relative",
            }}
          >
            {rowsToRender.map((virtualRow) => {
              const virtualIndex = virtualRow.index
              const absoluteIndex = toAbsoluteIndex(virtualIndex, rowCount)
              const rowData = getRow(absoluteIndex)
              const rowSelected = selectedRows?.has(absoluteIndex) ?? false
              const rowHighlight = cellHighlights.row(absoluteIndex)
              const renderBodyCell = (
                header: (typeof headers)[number],
                colIdx: number,
                pos: { frozen: boolean; left: number; width: number },
              ) => {
                const dataIndex = dataIndexAt(colIdx)
                return (
                  <GridCell
                    gridId={gridId}
                    key={header.id}
                    rowIndex={virtualIndex}
                    colIndex={colIdx}
                    rawValue={rowData ? (rowData[dataIndex] ?? null) : null}
                    loaded={rowData != null}
                    highlight={
                      cellHighlights.background(absoluteIndex, dataIndex) ??
                      rowHighlight
                    }
                    direction={cellHighlights.direction(
                      absoluteIndex,
                      dataIndex,
                    )}
                    hasDirectionSlot={cellHighlights.hasDirection(dataIndex)}
                    flashParity={flashParity}
                    flashStartedAt={flashStartedAt}
                    flashDurationMs={flashDurationMs}
                    col={header.column.columnDef.meta?.col}
                    colWidth={header.getSize()}
                    left={pos.left}
                    width={pos.width}
                    frozen={pos.frozen}
                    isActive={isCellFocused(virtualIndex, colIdx)}
                    rowSelected={rowSelected}
                    isPulsing={isCellPulsing(virtualIndex, colIdx)}
                    isDesignatedTimestamp={dataIndex === designatedTimestamp}
                    onCellMouseDown={canActivate ? onCellMouseDown : undefined}
                    onCellClick={onCellClick}
                    format={
                      columnFormats?.[
                        header.column.columnDef.meta?.col?.name ?? ""
                      ]
                    }
                    scale={columnScales[dataIndex]}
                  />
                )
              }
              return (
                <Row
                  key={virtualIndex}
                  data-hook="grid-row"
                  data-highlight-row={rowHighlight ? "true" : undefined}
                  $active={focusedCell?.row === virtualIndex}
                  style={{
                    position: "absolute",
                    top: virtualRow.start,
                    width: totalWidth,
                  }}
                  role="row"
                  aria-rowindex={absoluteIndex + 2}
                >
                  {renderFrozenThenCenter(
                    headers,
                    frozenCount,
                    virtualColumns,
                    renderBodyCell,
                  )}
                </Row>
              )
            })}
            {cellTooltipOverlay}
          </div>
        </ScrollContainer>
        {frozenCount > 0 && shadowLeft && (
          <FrozenShadow
            data-hook="grid-frozen-shadow"
            style={{ left: frozenWidth }}
          />
        )}
        {!lockColumnLayout && (frozenCount > 0 || headers.length > 1) && (
          <FreezeHandle
            data-hook="grid-freeze-handle"
            $dragging={freezeDragX !== null}
            $flush={frozenCount === 0}
            style={{ left: freezeHandleLeft }}
            onMouseDown={onFreezeMouseDown}
            aria-label={
              frozenCount > 0
                ? "Drag to freeze more or fewer columns"
                : "Drag to freeze columns"
            }
          />
        )}
        {frozenCount > 0 && !lockColumnLayout && (
          <ResizerOverlay>
            {headers.slice(0, frozenCount).map((header) =>
              renderResizer(header, {
                left: header.column.getStart("left") + header.getSize() - 10,
                right: "auto",
              }),
            )}
          </ResizerOverlay>
        )}
        {freezeDragX !== null && <ResizeGhost style={{ left: freezeDragX }} />}
        {resizeGhostLeft !== null && (
          <ResizeGhost style={{ left: resizeGhostLeft }} />
        )}
      </GridContainer>
    )
  },
)

ResultGrid.displayName = "ResultGrid"
