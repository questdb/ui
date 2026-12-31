import { primaryXControls } from "../CellChart/liveZoom"
import { ResultFreshness } from "../cells/ResultFreshness"
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import styled, { useTheme } from "styled-components"
import type { EChartsType } from "echarts"
import type { QueryExecResult } from "../../../../hooks/useQueryExecution"
import type { CellResult, NotebookCell } from "../../../../store/notebook"
import { chartSettingsSessions } from "../settingsDrawer/settingsDrawerSessions"
import { useSettingsDrawerSession } from "../settingsDrawer/useSettingsDrawerSession"
import type { SettingsDismissMethod } from "../settingsDrawer/SettingsDrawerShell"
import { DrawSettingsDrawer } from "../CellChart/DrawSettingsDrawer"
import {
  drawSettingsOf,
  sameDrawSettings,
  type DrawSettings,
} from "../CellChart/drawSettings"
import { changedSettings } from "../cellSettings"
import {
  chartFetchTimes,
  oldestPlottedFetchTime,
  resolveDraw,
  toChartResult,
} from "./drawCanvasUtils"
import { presetDraw } from "./presetOutcome"
import { PieMarkSelection } from "./PieMarkSelection"
import { Button } from "../../../../components/Button"
import { eventBus } from "../../../../modules/EventBus"
import { EventType } from "../../../../modules/EventBus/types"
import {
  shallowEqual,
  useCellFetchSelector,
  useCellRefresh,
} from "../cellRefresh/CellRefreshContext"
import {
  fetchStateIsFor,
  pendingCellFetchState,
  type CellFetchState,
} from "../cellRefresh/cellRefreshEngine"
import { useChartLoading } from "../cells/useChartLoading"
import { useNotebookTelemetry } from "../useNotebookTelemetry"
import { ConsoleEvent } from "../../../../modules/ConsoleEventTracker/events"
import type { ChartSettingsTelemetry } from "../CellChart/chartSettingsTelemetry"
import { signalUserEdit } from "../../../../utils/notebooks/notebookAIBridge"
import {
  useNotebookActions,
  useNotebookBufferId,
  useNotebookMode,
  useNotebookSettings,
  useNotebookVariablesState,
} from "../NotebookProvider"
import { statementResultsOf } from "../visuals/statementRows"
import {
  ChartSuspense,
  LazyChartRenderer,
  LazyCustomChart,
  LazyVisualCanvas,
  preloadChartCode,
} from "../CellChart/lazyCharts"
import {
  applyChartPick,
  interactionEvents,
} from "../interactions/chartInteractions"
import { joinChartSync } from "../interactions/chartSync"
import {
  CHART_CODE_FAILED,
  DRAWING,
  fetchOutcome,
  notDrawn,
  useReportOutcome,
  type DrawOutcome,
} from "../drawOutcome"
import {
  DrawOutcomePane,
  GuideWarnings,
  VisuallyHiddenStatus,
} from "../DrawOutcomePane"
import { registerCellChart } from "../cellChartImages"
import { PaneEmptyState } from "../PaneEmptyState"
import type { DeclareEntry } from "../../../../store/notebook"
import { useHeldValues } from "../variables/useDeclaredVariables"
import { hasCellTime } from "../variables/cellTime"
import { setChartOwnTime } from "../cellVirtualization/chartZoomStore"
import { visualReportSource } from "../renderReports"
import { fitVolumePane, hasVolumePane } from "../CellChart/volumePane"

const NO_RESULTS: QueryExecResult[] = []
const WAITING_FOR_RENDERER = notDrawn("waiting", DRAWING)
const RENDERER_LOAD_FAILED = notDrawn("failed", CHART_CODE_FAILED, {
  structural: true,
})
const TRANSFERRED_CHART = "Chart saved. Draw to load its data."

const ReportOutcome = ({
  args,
}: {
  args: Parameters<typeof useReportOutcome>
}) => {
  useReportOutcome(...args)
  return null
}

const PresetRenderer = ({
  report,
  onInstance,
  ...props
}: React.ComponentProps<typeof LazyChartRenderer> & {
  report: (ready: boolean) => React.ReactNode
}) => {
  const [ready, setReady] = useState(false)
  const handleInstance = useCallback(
    (instance: EChartsType | null) => {
      onInstance?.(instance)
      setReady(instance !== null)
    },
    [onInstance],
  )
  return (
    <>
      <LazyChartRenderer {...props} onInstance={handleInstance} />
      {report(ready)}
    </>
  )
}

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

const chartSettingsTelemetry = (
  trackEvent: ReturnType<typeof useNotebookTelemetry>,
): ChartSettingsTelemetry => ({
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
})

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

// Verification of unchanged rows should update the label, not the canvas.
const selectVerifiedAt = (state: CellFetchState | undefined) =>
  state?.slotVerifiedAt

const ChartFreshness = ({
  cellId,
  frame,
  config,
  queries,
  plotted,
  target,
  previewing,
}: {
  cellId: string
  frame: CellResult
  config: NotebookCell["chartConfig"]
  queries: string[]
  plotted: number[]
  target?: HTMLElement | null
  previewing: boolean
}) => {
  const verifiedAt = useCellFetchSelector(cellId, selectVerifiedAt)
  const fetchedAt = useMemo(
    () => oldestPlottedFetchTime(frame, queries, plotted, verifiedAt),
    [frame, queries, plotted, verifiedAt],
  )
  useLayoutEffect(() => {
    const clock = { config, fetchedAt }
    chartFetchTimes.set(frame, clock)
    return () => {
      if (chartFetchTimes.get(frame) === clock) chartFetchTimes.delete(frame)
    }
  }, [frame, config, fetchedAt])
  return fetchedAt === undefined || !target ? null : (
    <ResultFreshness
      fetchedAt={fetchedAt}
      target={target}
      display={previewing ? "clock" : "text"}
    />
  )
}

type Props = {
  cell: NotebookCell
  isFocused: boolean
  refreshIntervalMs: number | undefined
  // The fields a save changed.
  onSettingsChange: (patch: Partial<DrawSettings>) => void
  onRetryUnmountWhileFocused: () => void
  resultFreshnessTarget?: HTMLElement | null
}

export const DrawCanvas: React.FC<Props> = ({
  cell,
  isFocused,
  refreshIntervalMs,
  onSettingsChange,
  onRetryUnmountWhileFocused,
  resultFreshnessTarget,
}) => {
  // What the drawer edits. An open drawer closes when one of these fields
  // changes elsewhere (the assistant), compared field by field so a remount
  // (maximize, restore) keeps the drawer and its draft.
  const savedSettings: DrawSettings = useMemo(
    () =>
      drawSettingsOf({
        chartConfig: cell.chartConfig,
        formats: cell.formats,
        interactions: cell.interactions,
      }),
    [cell.chartConfig, cell.formats, cell.interactions],
  )
  const trackEvent = useNotebookTelemetry(cell.id)
  const notebookChartSettingsTelemetry = useMemo(
    () => chartSettingsTelemetry(trackEvent),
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
    config: savedSettings,
    sameConfig: sameDrawSettings,
    openEvent: EventType.NOTEBOOK_CELL_OPEN_CHART_SETTINGS,
    onOpen: trackSettingsOpen,
    onCancel: trackChartSettingsCancel,
    changedWhileOpenMessage:
      "Chart settings were updated by the assistant. Reopen chart configuration to edit.",
  })
  const bufferId = useNotebookBufferId()
  const drawState = useCellFetchSelector(cell.id, selectDrawState, shallowEqual)
  const { loading } = useChartLoading(cell)

  const zoomScope = useMemo(
    () => ({ bufferId, cellId: cell.id }),
    [bufferId, cell.id],
  )
  const ownTime = hasCellTime(cell)
  useLayoutEffect(
    () => setChartOwnTime(zoomScope, ownTime),
    [zoomScope, ownTime],
  )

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

  const resolution = useMemo(
    () => resolveDraw(queries, results, cell.chartConfig),
    [queries, results, cell.chartConfig],
  )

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

  const previewing = useNotebookMode() === "preview"
  const theme = useTheme()
  const settings = useNotebookSettings()
  const preciseTimePointer = settings.chartSync?.crosshair === "line"
  const sharedTimePointer =
    preciseTimePointer || settings.chartSync?.crosshair === "tooltip"
  const formats = useMemo(() => cell.formats ?? {}, [cell.formats])
  const {
    setVariableValues,
    updateCell,
    declareVariables,
    getCellDeclareEntries,
  } = useNotebookActions()
  const getDeclareEntries = useCallback(
    () => getCellDeclareEntries(cell.id),
    [getCellDeclareEntries, cell.id],
  )
  // A save adds the variables the Interactions section created, then the
  // settings it changed: the drawer hands back the others as saved.
  const chartInstance = useRef<EChartsType | null>(null)
  const carryXZoom = useRef<
    { column: string | null; start: number; end: number } | undefined
  >(undefined)
  const saveSettings = useCallback(
    (next: DrawSettings, newVariables: DeclareEntry[]) => {
      if (newVariables.length > 0) declareVariables(newVariables)
      const instance = chartInstance.current
      const before = savedSettings.chartConfig
      const after = next.chartConfig
      if (
        before.xColumn !== after.xColumn &&
        !after.visual &&
        !after.custom &&
        instance &&
        !instance.isDisposed()
      ) {
        const range = primaryXControls(instance)[0]?.getPercentRange()
        carryXZoom.current =
          range && (range[0] !== 0 || range[1] !== 100)
            ? { column: after.xColumn, start: range[0], end: range[1] }
            : undefined
      }
      onSettingsChange(changedSettings(savedSettings, next))
    },
    [declareVariables, onSettingsChange, savedSettings],
  )
  const visual = cell.chartConfig?.visual
  const refresh = useCellRefresh()
  const { result, chartConfig, interactions } = cell
  const clickVariableValues = useHeldValues(interactions?.click?.variable)
  // Read from the provider, whose state is a new one each time that a variable,
  // the time range or an answer of the server gives them other values.
  const variablesState = useNotebookVariablesState()
  const reportEntries = useMemo(
    () => (result ? undefined : getDeclareEntries()),
    [result, getDeclareEntries, variablesState, cell.timeRange, cell.timeShift],
  )
  const reportSource = useMemo(
    () =>
      visualReportSource(
        queries,
        { result, chartConfig, interactions, formats: cell.formats },
        reportEntries,
        (r) => refresh?.resultBinding(r),
      ),
    [
      queries,
      result,
      chartConfig,
      interactions,
      cell.formats,
      reportEntries,
      refresh,
    ],
  )
  const custom = cell.chartConfig?.custom
  const drawKind = visual ? "visual" : custom ? "custom" : "chart"
  // The chart code loads while the query runs, not after it.
  useEffect(() => preloadChartCode(drawKind), [drawKind])
  const statementResults = useMemo(
    () => statementResultsOf(cell.result, queries),
    [cell.result, queries],
  )
  const statements =
    statementResults.kind === "settled" ? statementResults.statements : []
  const statementErrors = useMemo(
    () =>
      statementResults.kind === "settled"
        ? cell.result?.results.map((result) =>
            result.type === "error" ? result.error || "Query failed" : null,
          )
        : undefined,
    [cell.result, statementResults],
  )
  // A preset chart's option and what it shows, from the statements that
  // returned rows (visuals and custom charts derive their own).
  const preset = useMemo(() => {
    if (drawKind !== "chart") return null
    return presetDraw({
      results,
      statementErrors,
      resolution,
      statements,
      config: cell.chartConfig,
      formats,
      context: {
        colors: theme.color,
        clickEnabled: cell.interactions?.click !== undefined,
        preciseTimePointer,
        sharedTimePointer,
      },
    })
  }, [
    drawKind,
    results,
    statementErrors,
    resolution,
    statements,
    cell.chartConfig,
    formats,
    theme.color,
    cell.interactions,
    preciseTimePointer,
    sharedTimePointer,
  ])
  const freshness = (plotted: number[]) =>
    cell.result && plotted.length > 0 ? (
      <ChartFreshness
        cellId={cell.id}
        frame={cell.result}
        config={cell.chartConfig}
        queries={queries}
        plotted={plotted}
        target={resultFreshnessTarget}
        previewing={previewing}
      />
    ) : null
  const live = !animatesAt(refreshIntervalMs)

  // Clicks read the rows of the latest settled statements, the ones the chart
  // shows; the handlers stay the same across refreshes, so the chart does not
  // rebind them on every result.
  const statementsRef = useRef(statements)
  useEffect(() => {
    if (statementResults.kind === "settled")
      statementsRef.current = statementResults.statements
  }, [statementResults])
  const events = useMemo(
    () =>
      interactionEvents(
        cell.interactions,
        setVariableValues,
        () => statementsRef.current,
      ),
    [cell.interactions, setVariableValues],
  )
  const click = cell.interactions?.click
  const leaveSyncRef = useRef<(() => void) | null>(null)
  const carryWindow = useCallback(
    (instance: EChartsType) => {
      const window = carryXZoom.current
      if (!window || resolution.chart.xColumn !== window.column) return
      carryXZoom.current = undefined
      const control = primaryXControls(instance)[0]
      if (control)
        instance.dispatchAction({
          type: "dataZoom",
          dataZoomIndex: control.componentIndex,
          start: window.start,
          end: window.end,
        })
    },
    [resolution.chart.xColumn],
  )
  const handleInstance = useCallback(
    (instance: EChartsType | null) => {
      chartInstance.current = instance
      leaveSyncRef.current?.()
      leaveSyncRef.current = null
      if (!instance) return
      const leaveSync = joinChartSync(bufferId, instance)
      // Agents ask for a picture of the chart (get_cell_image).
      const unregister = registerCellChart(bufferId, cell.id, instance)
      leaveSyncRef.current = () => {
        leaveSync()
        unregister()
      }
    },
    [bufferId, cell.id],
  )
  useEffect(() => () => leaveSyncRef.current?.(), [])
  // The engine takes up edited SQL after a short debounce; until then its
  // settled answer is for the old SQL, not for what the cell holds.
  const sqlApplied = useMemo(
    () => fetchStateIsFor(queriesKey, cell.value),
    [queriesKey, cell.value],
  )
  const settledForCurrentSql =
    settledKey === queriesKey && sqlApplied && chartResult.kind === "settled"
  // The handoff defers only the initial draw. Even a zero-row result ends it.
  const drewTransferredChart =
    cell.deferInitialDraw === true &&
    sqlApplied &&
    chartResult.kind === "settled"
  useEffect(() => {
    if (drewTransferredChart)
      updateCell(cell.id, { deferInitialDraw: undefined })
  }, [drewTransferredChart, cell.id, updateCell])
  // Rows to draw: a preset chart draws the statements that returned rows; a
  // visual or custom chart every statement that succeeded, rows or none.
  const hasFrame =
    drawKind === "chart"
      ? results.length > 0
      : statementResults.kind === "settled" &&
        statements.some((s) => s !== null)
  const cancelled = state.fetchCancelled && results.length === 0 && !loading
  const waitingForDraw =
    cell.deferInitialDraw === true &&
    sqlApplied &&
    settledKey === queriesKey &&
    queries.length > 0 &&
    chartResult.kind !== "settled" &&
    !loading &&
    !cancelled &&
    classifyBlock === null
  // The states every kind shares; null once there are settled rows to draw.
  const fetched = useMemo(
    () =>
      fetchOutcome(
        {
          statementCount: queries.length,
          classifyBlock,
          loading,
          cancelled,
          hasFrame,
          settledForCurrentSql,
        },
        visual ? { type: visual.type } : {},
      ),
    [
      queries.length,
      classifyBlock,
      loading,
      cancelled,
      hasFrame,
      settledForCurrentSql,
      visual,
    ],
  )
  // What the pane shows instead of a chart or component, if anything.
  const shown = waitingForDraw
    ? notDrawn("waiting", TRANSFERRED_CHART)
    : (fetched ??
      (preset && preset.outcome.status !== "drawn" ? preset.outcome : null))
  // When a chart is needed, its loader or renderer reports what is on screen.
  useReportOutcome(bufferId, cell.id, drawKind, shown, visual, reportSource)
  const report = (outcome: DrawOutcome) => (
    <ReportOutcome
      args={[bufferId, cell.id, drawKind, outcome, visual, reportSource]}
    />
  )

  return (
    <Wrapper>
      <VisuallyHiddenStatus role="status">
        {shown && shown.status !== "blocked" && shown.status !== "failed"
          ? shown.message
          : ""}
      </VisuallyHiddenStatus>
      {!shown && preset?.warnings && (
        <GuideWarnings messages={preset.warnings} />
      )}
      {!shown && preset && click && (
        <PieMarkSelection
          option={preset.option}
          click={click}
          statements={statements}
          onSelect={(pick) =>
            applyChartPick(pick, click, statements, setVariableValues)
          }
        />
      )}
      {shown?.status === "cancelled" ? (
        <CancelledState data-hook="draw-canvas-cancelled">
          <span aria-hidden="true">{shown.message}</span>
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
          <span aria-hidden="true">{TRANSFERRED_CHART}</span>
          <Button variant="secondary" size="sm" onClick={handleRetry}>
            Draw
          </Button>
        </CancelledState>
      ) : shown ? (
        <DrawOutcomePane outcome={shown} announced />
      ) : (
        <Canvas data-hook="draw-canvas">
          <ChartSuspense
            waitingReport={report(WAITING_FOR_RENDERER)}
            failureReport={report(RENDERER_LOAD_FAILED)}
          >
            {visual ? (
              <LazyVisualCanvas
                bufferId={bufferId}
                cellId={cell.id}
                references={cell.chartConfig?.references}
                visual={visual}
                freshness={freshness([visual.source ?? 0])}
                reportSource={reportSource}
                statements={statements}
                statementErrors={statementErrors}
                formats={formats}
                interactions={cell.interactions}
                clickVariableValues={clickVariableValues}
                queriesKey={queriesKey}
                setVariables={setVariableValues}
                live={live}
                isFocused={isFocused}
                events={events}
                onInstance={handleInstance}
              />
            ) : custom ? (
              <LazyCustomChart
                bufferId={bufferId}
                cellId={cell.id}
                rawOption={custom.option}
                freshness={freshness}
                reportSource={reportSource}
                statements={statements}
                statementErrors={statementErrors}
                interactions={cell.interactions}
                live={live}
                isFocused={isFocused}
                events={events}
                onInstance={handleInstance}
              />
            ) : (
              preset && (
                <PresetRenderer
                  key={JSON.stringify([
                    resolution.chart.xColumn,
                    (Array.isArray(preset.option.xAxis)
                      ? preset.option.xAxis[0]
                      : preset.option.xAxis
                    )?.type,
                  ])}
                  onOptionApplied={carryWindow}
                  option={preset.option}
                  zoomScope={zoomScope}
                  isFocused={isFocused}
                  zoomGestures
                  fit={hasVolumePane(preset.option) ? fitVolumePane : undefined}
                  animate={animatesAt(refreshIntervalMs)}
                  events={events}
                  onInstance={handleInstance}
                  report={(ready) => (
                    <>
                      {report(ready ? preset.outcome : WAITING_FOR_RENDERER)}
                      {ready && preset.plotted && freshness(preset.plotted)}
                    </>
                  )}
                />
              )
            )}
          </ChartSuspense>
        </Canvas>
      )}
      <DrawSettingsDrawer
        open={!previewing && settingsDrawer.open}
        appearInPlace={settingsDrawer.appearInPlace}
        onClose={settingsDrawer.close}
        initialDraft={settingsDrawer.initialDraft}
        onDraftChange={settingsDrawer.keepDraft}
        queries={queries}
        tabs={resolution.tabs}
        saved={savedSettings}
        effective={resolution.effectiveConfig}
        statements={statements}
        onSave={saveSettings}
        getDeclareEntries={getDeclareEntries}
        telemetry={notebookChartSettingsTelemetry}
      />
    </Wrapper>
  )
}
