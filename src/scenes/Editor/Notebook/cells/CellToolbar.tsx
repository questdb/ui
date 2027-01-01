import React, { type Ref, useMemo, useRef, useState } from "react"
import { flushSync } from "react-dom"
import styled, { css } from "styled-components"
import { ChevronUp, ChevronDown, Reset } from "../../../../components/icons"
import {
  ClockIcon,
  DotsThreeVerticalIcon,
  CornersOutIcon,
  CornersInIcon,
  CopyIcon,
  ArrowClockwiseIcon,
  GearIcon,
  TableIcon,
  ChartLineIcon,
  PlayIcon,
  FileSqlIcon,
} from "@phosphor-icons/react"
import { DropdownMenu, IconButton, Tooltip } from "../../../../components"
import { AutoRefreshOptions } from "./AutoRefreshOptions"
import { useTriggerTooltip } from "./useTriggerTooltip"
import { useTransferMonitorMenu } from "./useTransferMonitorMenu"
import {
  autoRefreshLabel,
  cellToolbarMenuFlags,
  hasActiveResultGrid,
  resolveAutoRefresh,
  resolveCellView,
} from "../notebookUtils"
import type { SettingsDrawerRequest } from "../settingsDrawer/settingsDrawerSessions"
import type { CellToolbarTier } from "../notebookUtils"
import type { CellPaneLayout } from "../cellSizing"
import type { AutoRefresh, NotebookCell } from "../../../../store/notebook"
import {
  useNotebookActions,
  useNotebookBufferId,
  useNotebookPreview,
} from "../NotebookProvider"
import {
  selectWriteBlocked,
  useCellFetchSelector,
} from "../cellRefresh/CellRefreshContext"
import {
  emitUserAction,
  signalUserEdit,
} from "../../../../utils/notebooks/notebookAIBridge"
import { eventBus } from "../../../../modules/EventBus"
import { EventType } from "../../../../modules/EventBus/types"
import { useNotebookTelemetry } from "../useNotebookTelemetry"
import { ConsoleEvent } from "../../../../modules/ConsoleEventTracker/events"
import { useCellViewActions } from "./useCellViewActions"
import {
  CellEditMenuItems,
  keepFocusInAnotherCell,
} from "../cellEditing/CellEditMenuItems"
import { CELL_SHORTCUT_LABELS } from "../cellEditing/cellShortcut"
import { useCopiedCells } from "../cellEditing/copiedCellsStore"
import { useCellEditActions } from "../cellEditing/useCellEditActions"
import { describeCellTime, hasCellTime } from "../variables/cellTime"
import { TIME_PRESETS } from "../../TimeRangePicker/presets"

const ToolbarWrapper = styled.div<{
  $inline?: boolean
  $forceVisible?: boolean
}>`
  display: flex;
  align-items: center;
  gap: 0.8rem;
  flex-shrink: 0;

  ${({ $inline, $forceVisible }) =>
    $inline
      ? ""
      : css`
          position: absolute;
          top: 0.4rem;
          right: 0.6rem;
          z-index: 2;
          opacity: ${$forceVisible ? 1 : 0};
          transition: opacity 0.1s;
        `}
`

export const CellIconButton = styled(IconButton)`
  &&:hover:not(:disabled):not([aria-disabled="true"]) {
    background: ${({ theme }) =>
      theme.mode === "light"
        ? theme.color.surfaceBase
        : theme.color.surfaceRaised};
  }
`

const CopyCellButton = ({ cellId }: { cellId: string }) => {
  const { copyCell } = useCellEditActions()
  return (
    <Tooltip content={`Copy cell (${CELL_SHORTCUT_LABELS.copy})`}>
      <CellIconButton
        label="Copy cell"
        variant="ghost"
        onClick={() => copyCell(cellId, "button")}
      >
        <CopyIcon size={20} />
      </CellIconButton>
    </Tooltip>
  )
}

const ChartRefreshDetails = styled.div`
  padding: 0.2rem 0.8rem 0.4rem;
  color: ${({ theme }) => theme.color.contentMuted};
  font-size: ${({ theme }) => theme.fontSize.xs};
  font-variant-numeric: tabular-nums;

  &:empty {
    display: none;
  }
`

// Two dates wrap instead of widening the menu.
const CellTimeSummary = styled.span`
  display: block;
  max-width: 24rem;
`

type Props = {
  cellId: string
  cell: NotebookCell
  cellIndex: number
  totalCells: number
  layoutMode: "list" | "grid"
  autoRefreshDefault?: AutoRefresh
  isMaximized: boolean
  isCellBusy?: boolean
  inline?: boolean
  toolbarTier?: CellToolbarTier
  paneLayout?: CellPaneLayout
  chartZoomed?: boolean
  onOpenTimeRange?: () => void
  chartFreshnessRef?: Ref<HTMLDivElement>
}

export const CellToolbar: React.FC<Props> = ({
  cellId,
  cell,
  cellIndex,
  totalCells,
  layoutMode,
  autoRefreshDefault,
  isMaximized,
  isCellBusy = false,
  inline,
  toolbarTier,
  paneLayout,
  chartZoomed = false,
  onOpenTimeRange,
  chartFreshnessRef,
}) => {
  const { moveCellUp, moveCellDown, setMaximizedCellId, setCellRefresh } =
    useNotebookActions()
  const bufferId = useNotebookBufferId()
  const preview = useNotebookPreview()
  const tier = toolbarTier ?? "compact"
  const showInlineCopy = isMaximized || tier !== "compact"
  const trackEvent = useNotebookTelemetry(cellId)

  // Grid positions cells via settings.layout, so swapping array order doesn't
  // move them visually — hide move up/down there.
  const isGridMode = layoutMode === "grid"
  // Markdown cells have no run/draw views — keep their menu to move/dup/delete.
  const isMarkdown = cell.type === "markdown"
  const view = resolveCellView(cell)
  const isChartView = view === "chart"
  const isGridView = view === "grid"
  const isNoneView = view === "none"
  const hasResultGrid = useMemo(() => hasActiveResultGrid(cell), [cell])
  const resultOnly = paneLayout === "result"
  const autoRefresh = resolveAutoRefresh(cell.autoRefresh, autoRefreshDefault)
  const timeSummary = describeCellTime(cell, TIME_PRESETS)
  // A write cell never ticks, so the menu must not offer an interval the
  // engine would ignore — same gate the inline selector applies.
  const autoRefreshBlocked = useCellFetchSelector(cellId, selectWriteBlocked)
  const copiedCells = useCopiedCells()
  const [menuOpen, setMenuOpen] = useState(false)
  // The menu refocuses its trigger as it closes; a popover opened before that
  // reads the focus move as an outside interaction. Open it from the close hook.
  const openTimeRangeOnCloseRef = useRef(false)
  const [refreshMenuOpen, setRefreshMenuOpen] = useState(false)
  const moreActionsTooltip = useTriggerTooltip()
  const {
    viewTable: handleViewTable,
    viewChart: handleViewChart,
    toggleEditor: handleToggleEditor,
    resetZoom: handleResetZoom,
  } = useCellViewActions({
    cellId,
    view,
    paneLayout: paneLayout ?? "split",
    isCellBusy,
    method: "menu",
  })

  const {
    showViewTable,
    showViewChart,
    showEditorToggleItem,
    showResetZoom,
    showAutoRefreshItem,
    showRefreshItem,
    showChartSettings,
    showHighlightSettings,
    showMoveUp,
    showMoveDown,
    showDuplicate,
    showCopy,
    showCut,
    showPaste,
    showDelete,
    dividerAfterGroupA,
    dividerAfterGroupB,
    menuHasItems,
  } = cellToolbarMenuFlags({
    tier,
    view,
    isMarkdown,
    chartZoomed,
    hasResultGrid,
    isGridMode,
    cellIndex,
    totalCells,
    copiedCellCount: copiedCells?.cells.length ?? 0,
    preview,
  })

  useTransferMonitorMenu(
    cellId,
    showAutoRefreshItem && !autoRefreshBlocked && !isMaximized,
    () => {
      // The Auto-refresh submenu opens inside the rendered overflow menu: one
      // batched render of both leaves the submenu closed.
      flushSync(() => setMenuOpen(true))
      setRefreshMenuOpen(true)
      moreActionsTooltip.onMenuOpenChange(true)
    },
  )

  const handleMaximizeCell = () => {
    void trackEvent(ConsoleEvent.NOTEBOOK_CELL_MAXIMIZE, {
      action: isMaximized ? "restore" : "maximize",
      cellType: cell.type ?? "sql",
    })
    signalUserEdit(bufferId)
    setMaximizedCellId(isMaximized ? null : cellId)
  }
  const handleRefreshNow = () => {
    signalUserEdit(bufferId)
    if (isChartView) {
      void trackEvent(ConsoleEvent.NOTEBOOK_CELL_DRAW, {
        phase: "requested",
        trigger: "manual",
      })
      eventBus.publish(EventType.NOTEBOOK_CELL_REFRESH_CHART, { cellId })
      return
    }
    eventBus.publish(EventType.NOTEBOOK_CELL_RUN, { cellId })
  }
  const handleChartSettings = (mode: SettingsDrawerRequest["mode"]) => {
    eventBus.publish(EventType.NOTEBOOK_CELL_OPEN_CHART_SETTINGS, {
      cellId,
      mode,
    })
  }
  const handleHighlightSettings = (mode: SettingsDrawerRequest["mode"]) => {
    eventBus.publish(EventType.NOTEBOOK_CELL_OPEN_HIGHLIGHT_SETTINGS, {
      cellId,
      mode,
    })
  }
  const handleMenuOpenChange = (open: boolean) => {
    setMenuOpen(open)
    if (!open) setRefreshMenuOpen(false)
    moreActionsTooltip.onMenuOpenChange(open)
  }
  const handleRefreshSelect = (value: AutoRefresh | undefined) => {
    if (value === cell.autoRefresh) return
    void trackEvent(ConsoleEvent.NOTEBOOK_CELL_AUTOREFRESH_CHANGE, {
      from: autoRefreshLabel(autoRefresh),
      to: value === undefined ? "default" : autoRefreshLabel(value),
      trigger: "menu",
    })
    signalUserEdit(bufferId)
    setCellRefresh(cellId, value)
  }

  const handleMoveUp = () => {
    void trackEvent(ConsoleEvent.NOTEBOOK_CELL_MOVE, { method: "menu" })
    moveCellUp(cellId)
    emitUserAction({ kind: "user_moved_cell", bufferId, cellId })
  }
  const handleMoveDown = () => {
    void trackEvent(ConsoleEvent.NOTEBOOK_CELL_MOVE, { method: "menu" })
    moveCellDown(cellId)
    emitUserAction({ kind: "user_moved_cell", bufferId, cellId })
  }

  return (
    <ToolbarWrapper
      className="cell-toolbar"
      data-hook="cell-toolbar"
      $inline={inline}
      $forceVisible={menuOpen}
    >
      {isMaximized && (isChartView || hasResultGrid) && (
        <Tooltip content={isChartView ? "Chart settings" : "Grid settings"}>
          <CellIconButton
            label={isChartView ? "Chart settings" : "Grid settings"}
            variant="ghost"
            onClick={() =>
              isChartView
                ? handleChartSettings("toggle")
                : handleHighlightSettings("toggle")
            }
          >
            <GearIcon size={20} />
          </CellIconButton>
        </Tooltip>
      )}
      {isMaximized &&
        !preview &&
        !isMarkdown &&
        onOpenTimeRange &&
        !hasCellTime(cell) && (
          <CellIconButton
            label="Cell time range"
            tooltip="Cell time range"
            variant="ghost"
            dataHook="cell-time-range-button"
            onClick={onOpenTimeRange}
          >
            <ClockIcon size={20} />
          </CellIconButton>
        )}
      {!preview && showInlineCopy && <CopyCellButton cellId={cellId} />}
      <Tooltip content={isMaximized ? "Restore" : "Maximize"}>
        <CellIconButton
          label={isMaximized ? "Restore" : "Maximize"}
          variant="ghost"
          onClick={handleMaximizeCell}
        >
          {isMaximized ? (
            <CornersInIcon size={20} />
          ) : (
            <CornersOutIcon size={20} />
          )}
        </CellIconButton>
      </Tooltip>
      {!isMaximized && menuHasItems && (
        <DropdownMenu.Root open={menuOpen} onOpenChange={handleMenuOpenChange}>
          <Tooltip content="More actions" {...moreActionsTooltip.tooltipProps}>
            <DropdownMenu.Trigger asChild>
              <CellIconButton label="More actions" variant="ghost">
                <DotsThreeVerticalIcon size={20} weight="bold" />
              </CellIconButton>
            </DropdownMenu.Trigger>
          </Tooltip>
          <DropdownMenu.Portal>
            <DropdownMenu.Content
              align="end"
              sideOffset={4}
              onCloseAutoFocus={(event) => {
                if (!openTimeRangeOnCloseRef.current) {
                  keepFocusInAnotherCell(cellId)(event)
                  return
                }
                openTimeRangeOnCloseRef.current = false
                event.preventDefault()
                onOpenTimeRange?.()
              }}
            >
              {showViewTable &&
                (isNoneView ? (
                  <DropdownMenu.Item
                    onSelect={handleViewTable}
                    disabled={isCellBusy}
                    icon={<PlayIcon size={16} />}
                  >
                    Run
                  </DropdownMenu.Item>
                ) : (
                  <DropdownMenu.CheckboxItem
                    checked={isGridView}
                    onSelect={handleViewTable}
                    disabled={isCellBusy}
                    icon={<TableIcon size={16} />}
                  >
                    View table
                  </DropdownMenu.CheckboxItem>
                ))}
              {showViewChart &&
                (isNoneView ? (
                  <DropdownMenu.Item
                    onSelect={handleViewChart}
                    disabled={isCellBusy}
                    icon={<ChartLineIcon size={16} />}
                  >
                    Draw
                  </DropdownMenu.Item>
                ) : (
                  <DropdownMenu.CheckboxItem
                    checked={isChartView}
                    onSelect={handleViewChart}
                    disabled={isCellBusy}
                    icon={<ChartLineIcon size={16} />}
                  >
                    View chart
                  </DropdownMenu.CheckboxItem>
                ))}
              {showEditorToggleItem && (
                <DropdownMenu.CheckboxItem
                  checked={!resultOnly}
                  onSelect={handleToggleEditor}
                  icon={<FileSqlIcon size={16} />}
                >
                  Show editor
                </DropdownMenu.CheckboxItem>
              )}

              {dividerAfterGroupA && <DropdownMenu.Divider />}

              {showResetZoom && (
                <DropdownMenu.Item
                  onSelect={handleResetZoom}
                  icon={<Reset size={16} />}
                >
                  Reset zoom
                </DropdownMenu.Item>
              )}
              {showChartSettings && (
                <DropdownMenu.Item
                  onSelect={() => handleChartSettings("open")}
                  icon={<GearIcon size={16} />}
                >
                  Chart settings
                </DropdownMenu.Item>
              )}
              {showAutoRefreshItem && (
                <DropdownMenu.Sub
                  open={refreshMenuOpen}
                  onOpenChange={setRefreshMenuOpen}
                >
                  <DropdownMenu.SubTrigger disabled={autoRefreshBlocked}>
                    {autoRefreshBlocked
                      ? "Auto-refresh (contains DDL/DML)"
                      : `Auto-refresh (${autoRefreshLabel(autoRefresh)})`}
                  </DropdownMenu.SubTrigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.SubContent>
                      <AutoRefreshOptions
                        value={cell.autoRefresh}
                        onSelect={handleRefreshSelect}
                        onClose={() => handleMenuOpenChange(false)}
                        inheritedValue={resolveAutoRefresh(
                          undefined,
                          autoRefreshDefault,
                        )}
                      />
                    </DropdownMenu.SubContent>
                  </DropdownMenu.Portal>
                </DropdownMenu.Sub>
              )}
              {showRefreshItem && (
                <DropdownMenu.Item
                  onSelect={handleRefreshNow}
                  icon={<ArrowClockwiseIcon size={16} />}
                >
                  Refresh now
                </DropdownMenu.Item>
              )}
              {isChartView && chartFreshnessRef && (
                <ChartRefreshDetails ref={chartFreshnessRef} />
              )}
              {showHighlightSettings && (
                <DropdownMenu.Item
                  onSelect={() => handleHighlightSettings("open")}
                  icon={<GearIcon size={16} />}
                >
                  Grid settings
                </DropdownMenu.Item>
              )}
              {!isMarkdown && onOpenTimeRange && (
                <DropdownMenu.Item
                  onSelect={() => {
                    openTimeRangeOnCloseRef.current = true
                  }}
                  icon={<ClockIcon size={16} />}
                  subtitle={
                    timeSummary && (
                      <CellTimeSummary>{timeSummary}</CellTimeSummary>
                    )
                  }
                  data-hook="cell-time-range-item"
                >
                  Cell time range
                </DropdownMenu.Item>
              )}

              {dividerAfterGroupB && <DropdownMenu.Divider />}

              {showMoveUp && (
                <DropdownMenu.Item
                  onSelect={handleMoveUp}
                  icon={<ChevronUp size={16} />}
                >
                  Move up
                </DropdownMenu.Item>
              )}
              {showMoveDown && (
                <DropdownMenu.Item
                  onSelect={handleMoveDown}
                  icon={<ChevronDown size={16} />}
                >
                  Move down
                </DropdownMenu.Item>
              )}
              <CellEditMenuItems
                cellId={cellId}
                showDuplicate={showDuplicate}
                showCopy={showCopy}
                showCut={showCut}
                showPaste={showPaste}
                showDelete={showDelete}
                onClose={() => handleMenuOpenChange(false)}
              />
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      )}
    </ToolbarWrapper>
  )
}
