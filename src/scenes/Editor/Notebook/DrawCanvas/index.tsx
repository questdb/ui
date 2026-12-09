import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import styled from "styled-components"
import type { QueryExecResult } from "../../../../hooks/useQueryExecution"
import type { CellResult, NotebookCell } from "../../../../store/notebook"
import type { ChartConfig } from "../CellChart/chartTypes"
import { buildEchartsOption } from "../CellChart/buildEchartsOption"
import { FULL_ZOOM_WINDOW, type ZoomValues } from "../CellChart/chartZoomWindow"
import {
  ChartRenderer,
  type ChartRendererHandle,
} from "../CellChart/ChartRenderer"
import { chartSettingsSessions } from "../settingsDrawer/settingsDrawerSessions"
import { useSettingsDrawerSession } from "../settingsDrawer/useSettingsDrawerSession"
import type { SettingsDismissMethod } from "../settingsDrawer/SettingsDrawerShell"
import { ChartSettingsDrawer } from "../CellChart/ChartSettingsDrawer"
import {
  oldestPlottedFetchTime,
  resolveDraw,
  toChartResult,
} from "./drawCanvasUtils"
import { ResultFreshness } from "../cells/ResultFreshness"
import { Button } from "../../../../components/Button"
import { CircleNotchSpinner } from "../../Monaco/icons"
import { eventBus } from "../../../../modules/EventBus"
import { EventType } from "../../../../modules/EventBus/types"
import {
  shallowEqual,
  useCellFetchSelector,
} from "../cellRefresh/CellRefreshContext"
import {
  pendingCellFetchState,
  type CellFetchState,
} from "../cellRefresh/cellRefreshEngine"
import { useChartLoading } from "../cells/useChartLoading"
import {
  getChartZoom,
  setChartZoom,
  type StoredChartZoom,
} from "../cellVirtualization/chartZoomStore"
import {
  getChartLegend,
  setChartLegend,
} from "../cellVirtualization/chartLegendStore"
import { useNotebookTelemetry } from "../useNotebookTelemetry"
import { ConsoleEvent } from "../../../../modules/ConsoleEventTracker/events"
import type { ChartSettingsTelemetry } from "../CellChart/chartSettingsTelemetry"
import { signalUserEdit } from "../../../../utils/notebooks/notebookAIBridge"
import {
  useNotebookActions,
  useNotebookBufferId,
  useNotebookMode,
} from "../NotebookProvider"
import { PaneEmptyState } from "../PaneEmptyState"

const NO_RESULTS: QueryExecResult[] = []

const MIN_ANIMATED_REFRESH_INTERVAL_MS = 500

const animatesAt = (refreshIntervalMs: number | undefined) =>
  refreshIntervalMs === undefined ||
  refreshIntervalMs >= MIN_ANIMATED_REFRESH_INTERVAL_MS

type DrawState = Pick<
  CellFetchState,
  "queries" | "queriesKey" | "settledKey" | "classifyBlock" | "fetchCancelled"
>

// Leaves out `fetching`: the canvas reads it only through `loading`, so a
// refresh of a drawn chart does not re-render it.
const selectDrawState = (
  state: CellFetchState | undefined,
): DrawState | undefined =>
  state && {
    queries: state.queries,
    queriesKey: state.queriesKey,
    settledKey: state.settledKey,
    classifyBlock: state.classifyBlock,
    fetchCancelled: state.fetchCancelled,
  }

const Wrapper = styled.div`
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  position: relative;
  background: ${({ theme }) => theme.color.surfaceInset};
`

const Canvas = styled.div`
  flex: 1;
  min-height: 0;
  position: relative;
  overflow: hidden;
  background: ${({ theme }) => theme.color.surfaceInset};
`

const CancelledState = styled(PaneEmptyState)`
  flex-direction: column;
  gap: 1rem;
`

// Announces loading/empty transitions. Stays mounted with only its text
// changing — inserting an already-populated live region announces
// inconsistently across screen readers.
const VisuallyHiddenStatus = styled.span`
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
`

// Verification of unchanged rows should update the label, not the canvas.
const selectVerifiedAt = (state: CellFetchState | undefined) =>
  state?.slotVerifiedAt

const ChartFreshness = ({
  cellId,
  frame,
  queries,
  plotted,
  target,
  previewing,
}: {
  cellId: string
  frame: CellResult
  queries: string[]
  plotted: number[]
  target: HTMLElement
  previewing: boolean
}) => {
  const verifiedAt = useCellFetchSelector(cellId, selectVerifiedAt)
  const fetchedAt = useMemo(
    () => oldestPlottedFetchTime(frame, queries, plotted, verifiedAt),
    [frame, queries, plotted, verifiedAt],
  )
  return fetchedAt === undefined ? null : (
    <ResultFreshness
      fetchedAt={fetchedAt}
      target={target}
      display={previewing ? "clock" : "text"}
    />
  )
}

type Props = {
  cell: NotebookCell
  refreshIntervalMs: number | undefined
  onConfigChange: (config: ChartConfig) => void
  onRetryUnmountWhileFocused: () => void
  resultFreshnessTarget?: HTMLElement | null
}

export const DrawCanvas: React.FC<Props> = ({
  cell,
  refreshIntervalMs,
  onConfigChange,
  onRetryUnmountWhileFocused,
  resultFreshnessTarget,
}) => {
  const trackEvent = useNotebookTelemetry(cell.id)
  const notebookChartSettingsTelemetry = useMemo<ChartSettingsTelemetry>(
    () => ({
      onCancel: (method) => {
        void trackEvent(ConsoleEvent.NOTEBOOK_CHART_SETTINGS_CANCEL, { method })
      },
      onSave: (payload) => {
        void trackEvent(ConsoleEvent.NOTEBOOK_CHART_SETTINGS_SAVE, payload)
      },
      onSaveBlocked: (reason) => {
        void trackEvent(ConsoleEvent.NOTEBOOK_CHART_SAVE_BLOCKED, { reason })
      },
      onTypeChange: (from, to) => {
        void trackEvent(ConsoleEvent.NOTEBOOK_CHART_TYPE_CHANGE, { from, to })
      },
      onResetAuto: (chartType) => {
        void trackEvent(ConsoleEvent.NOTEBOOK_CHART_RESET_AUTO, { chartType })
      },
    }),
    [trackEvent],
  )

  const trackChartSettingsCancel = useCallback(
    (method: SettingsDismissMethod) =>
      notebookChartSettingsTelemetry.onCancel?.(method),
    [notebookChartSettingsTelemetry],
  )

  const trackSettingsOpen = useCallback(() => {
    void trackEvent(ConsoleEvent.NOTEBOOK_CHART_SETTINGS_OPEN, {
      chartType: cell.chartConfig?.queries.find((q) => q != null)?.type,
    })
  }, [trackEvent, cell.chartConfig])
  const settingsDrawer = useSettingsDrawerSession({
    sessions: chartSettingsSessions,
    cellId: cell.id,
    config: cell.chartConfig,
    openEvent: EventType.NOTEBOOK_CELL_OPEN_CHART_SETTINGS,
    onOpen: trackSettingsOpen,
    onCancel: trackChartSettingsCancel,
    changedWhileOpenMessage:
      "Chart settings were updated by the assistant. Reopen chart configuration to edit.",
  })
  const bufferId = useNotebookBufferId()
  const previewing = useNotebookMode() === "preview"
  const drawState = useCellFetchSelector(cell.id, selectDrawState, shallowEqual)
  const { loading } = useChartLoading(cell)

  const [zoom, setZoom] = useState<StoredChartZoom>(
    () => getChartZoom(cell.id) ?? FULL_ZOOM_WINDOW,
  )

  const chartRendererRef = useRef<ChartRendererHandle | null>(null)

  const state: DrawState = useMemo(
    () => drawState ?? pendingCellFetchState(cell.value),
    [drawState, cell.value],
  )
  const { queries, queriesKey, settledKey, classifyBlock } = state
  const chartResult = useMemo(
    () => toChartResult(cell.result, queries),
    [cell.result, queries],
  )
  const results =
    chartResult.kind === "settled" ? chartResult.results : NO_RESULTS
  const hadError = chartResult.kind === "settled" && chartResult.hadError

  // A transferred chart defers only its initial draw. Once a frame for the
  // current SQL is on screen, it is an ordinary chart: an empty result reads
  // "No data to plot", not the transfer prompt.
  const { updateCell } = useNotebookActions()
  const drawnOnce =
    cell.deferInitialDraw === true && chartResult.kind === "settled"
  useEffect(() => {
    if (drawnOnce) updateCell(cell.id, { deferInitialDraw: undefined })
  }, [drawnOnce, cell.id, updateCell])

  const resolution = useMemo(
    () => resolveDraw(queries, results, cell.chartConfig),
    [queries, results, cell.chartConfig],
  )
  const { option, plotted } = useMemo(() => {
    const plotted: number[] = []
    const option = buildEchartsOption(
      resolution.chart,
      resolution.renderQueries,
      (index) => plotted.push(index),
    )
    return { option, plotted }
  }, [resolution])
  const xAxis = Array.isArray(option.xAxis) ? option.xAxis[0] : option.xAxis
  const xAxisKey = JSON.stringify([resolution.chart.xColumn, xAxis?.type])
  // Raw drag bounds belong to the axis that produced them. For a new axis,
  // start a fresh ECharts instance and carry over only the percentage window.
  const zoomToRestore =
    zoom.values && zoom.xAxisKey !== xAxisKey
      ? { start: zoom.start, end: zoom.end }
      : zoom

  const handleZoomChange = useCallback(
    (start: number, end: number, values?: ZoomValues) => {
      const axisValues = values ? { values, xAxisKey } : undefined
      setZoom({ start, end, ...axisValues })
      setChartZoom(cell.id, start, end, axisValues)
    },
    [cell.id, xAxisKey],
  )

  const handleResetZoom = useCallback(() => {
    chartRendererRef.current?.resetZoom()
    setZoom(FULL_ZOOM_WINDOW)
    setChartZoom(cell.id, 0, 100)
  }, [cell.id])

  // The refresh replaces the cancelled state, and Retry with it; a focused
  // Retry hands its focus on first, like the Stop button does on unmount.
  const handleRetry = (e: React.MouseEvent) => {
    if (e.currentTarget.matches(":focus-visible")) onRetryUnmountWhileFocused()
    signalUserEdit(bufferId)
    void trackEvent(ConsoleEvent.NOTEBOOK_CELL_DRAW, {
      phase: "requested",
      trigger: "manual",
    })
    eventBus.publish(EventType.NOTEBOOK_CELL_REFRESH_CHART, { cellId: cell.id })
  }

  const getLegendSelection = useCallback(
    () => getChartLegend(cell.id),
    [cell.id],
  )
  const handleLegendSelect = useCallback(
    (selected: Record<string, boolean>) => setChartLegend(cell.id, selected),
    [cell.id],
  )

  const hasSeries =
    option.series != null &&
    (!Array.isArray(option.series) || option.series.length > 0)
  const empty = classifyBlock !== null || queries.length === 0 || !hasSeries
  const settledForCurrentQueries = settledKey === queriesKey
  const cancelled = state.fetchCancelled && results.length === 0 && !loading
  const waitingForDraw =
    cell.deferInitialDraw &&
    !loading &&
    !hadError &&
    !state.fetchCancelled &&
    queries.length > 0 &&
    results.length === 0 &&
    classifyBlock === null
  let emptyMessage: string
  if (classifyBlock?.kind === "write") {
    emptyMessage = `Cannot draw a write query ('${classifyBlock.queryType}'). Switch to Run mode to execute this SQL.`
  } else if (classifyBlock?.kind === "failed") {
    emptyMessage = `Cannot classify cell SQL (${classifyBlock.message}). Refusing to draw until the query can be classified safely.`
  } else if (queries.length === 0) {
    emptyMessage = "Type a query to draw."
  } else if (!settledForCurrentQueries) {
    emptyMessage = "Drawing…"
  } else if (hadError) {
    emptyMessage = "Query failed: check the SQL editor for the error."
  } else if (results.length > 0) {
    emptyMessage = "No chartable series."
  } else {
    emptyMessage = "No data to plot."
  }

  useEffect(() => {
    const reset = (payload?: { cellId?: string }) => {
      if (payload?.cellId === cell.id) handleResetZoom()
    }
    eventBus.subscribe(EventType.NOTEBOOK_CELL_RESET_ZOOM, reset)
    return () => eventBus.unsubscribe(EventType.NOTEBOOK_CELL_RESET_ZOOM, reset)
  }, [cell.id, handleResetZoom])

  return (
    <Wrapper>
      <VisuallyHiddenStatus role="status">
        {loading
          ? "Loading chart data"
          : cancelled
            ? "Chart loading was cancelled"
            : empty
              ? emptyMessage
              : ""}
      </VisuallyHiddenStatus>
      {loading ? (
        <PaneEmptyState aria-hidden="true">
          <CircleNotchSpinner size={24} />
        </PaneEmptyState>
      ) : cancelled ? (
        <CancelledState data-hook="draw-canvas-cancelled">
          <span aria-hidden="true">Chart loading was cancelled.</span>
          <Button
            variant="secondary"
            size="sm"
            onClick={handleRetry}
            dataHook="draw-canvas-retry"
          >
            Retry
          </Button>
        </CancelledState>
      ) : waitingForDraw ? (
        <CancelledState data-hook="draw-canvas-transferred">
          <span>Chart saved. Draw to load its data.</span>
          <Button variant="secondary" size="sm" onClick={handleRetry}>
            Draw
          </Button>
        </CancelledState>
      ) : empty ? (
        <PaneEmptyState aria-hidden="true">{emptyMessage}</PaneEmptyState>
      ) : (
        <Canvas data-hook="draw-canvas">
          {resultFreshnessTarget && cell.result && (
            <ChartFreshness
              cellId={cell.id}
              frame={cell.result}
              queries={queries}
              plotted={plotted}
              target={resultFreshnessTarget}
              previewing={previewing}
            />
          )}
          <ChartRenderer
            key={xAxisKey}
            ref={chartRendererRef}
            option={option}
            onZoomChange={handleZoomChange}
            getLegendSelection={getLegendSelection}
            onLegendSelect={handleLegendSelect}
            animate={animatesAt(refreshIntervalMs)}
            zoomWindow={zoomToRestore}
          />
        </Canvas>
      )}
      {!previewing && (
        <ChartSettingsDrawer
          open={settingsDrawer.open}
          appearInPlace={settingsDrawer.appearInPlace}
          onClose={settingsDrawer.close}
          initialDraft={settingsDrawer.initialDraft}
          onDraftChange={settingsDrawer.keepDraft}
          tabs={resolution.tabs}
          config={resolution.effectiveConfig}
          onSave={onConfigChange}
          telemetry={notebookChartSettingsTelemetry}
        />
      )}
    </Wrapper>
  )
}
