import React, { useCallback, useContext, useEffect, useMemo } from "react"
import type { NotebookCell } from "../../../../store/notebook"
import type { DrawSettings } from "../CellChart/drawSettings"
import type { CellContentMode } from "../cellVirtualization/cellVirtualizationEngine"
import {
  useNotebookActions,
  useNotebookBufferId,
  useNotebookState,
} from "../NotebookProvider"
import {
  shallowEqual,
  useCellFetchSelector,
  useCellRefresh,
} from "../cellRefresh/CellRefreshContext"
import type { CellFetchState } from "../cellRefresh/cellRefreshEngine"
import { DrawCanvas } from "../DrawCanvas"
import { PaneEmptyState } from "../PaneEmptyState"
import { InlineResultTable } from "../result-table"
import {
  buildStatementSlotViews,
  type SlotRefreshChannel,
} from "../result-table/statementSlotView"
import { ChartPlaceholder } from "../cellVirtualization/ChartPlaceholder"
import { GridShimmer } from "../cellVirtualization/GridShimmer"
import { useCellResultStatus } from "../resultHydration/CellResultHydrationContext"
import {
  createResultGridViewportStore,
  ResultGridViewportContext,
} from "../result-table/resultGridViewportStore"
import { cellColumnsOf } from "../result-table/highlightConfig"
import { getQueriesFromText } from "../../Monaco/utils"
import {
  derivePositionalFrame,
  deriveStatementFrame,
} from "../statementIdentity"

const selectSlotChannel = (
  state: CellFetchState | undefined,
): SlotRefreshChannel | undefined =>
  state && {
    slotFetching: state.slotFetching,
    manualGridRefresh: state.manualGridRefresh,
    slotRefreshTiming: state.slotRefreshTiming,
    slotErrors: state.slotErrors,
    slotVerifiedAt: state.slotVerifiedAt,
    slotVerifiedTimings: state.slotVerifiedTimings,
  }

// A chart draws its own frame, so a draw cell selects nothing here.
const selectNoSlotChannel = (): SlotRefreshChannel | undefined => undefined

type Props = {
  cell: NotebookCell
  contentMode: CellContentMode
  expectingResult: boolean
  isFocused: boolean
  isRunning: boolean
  refreshIntervalMs: number | undefined
  onSettingsChange: (patch: Partial<DrawSettings>) => void
  onRetryUnmountWhileFocused: () => void
  onYieldFocus: () => void
  resultFreshnessTarget?: HTMLElement | null
}

export const CellBottomContent: React.FC<Props> = ({
  cell,
  contentMode,
  expectingResult,
  isFocused,
  isRunning,
  refreshIntervalMs,
  onSettingsChange,
  onRetryUnmountWhileFocused,
  onYieldFocus,
  resultFreshnessTarget,
}) => {
  const { setActiveStatement, cancelQuery, reRunResultAt } =
    useNotebookActions()
  const { batchRun } = useNotebookState()
  const batchIndex = batchRun?.cellIds.indexOf(cell.id) ?? -1
  const queued =
    batchRun !== null && batchRun.index !== null && batchIndex > batchRun.index
  const cancellation =
    cell.lastRunStatus === "cancelled" && !isRunning
      ? cell.lastRunError
      : undefined
  const retainedResultStatus = queued ? "Queued." : cancellation
  const bufferId = useNotebookBufferId()
  const cellRefresh = useCellRefresh()
  const fetchState = useCellFetchSelector(
    cell.id,
    cell.mode === "draw" ? selectNoSlotChannel : selectSlotChannel,
    shallowEqual,
  )
  const resultStatus = useCellResultStatus(cell.id)
  // The cell's store outlives this content when the mode switches; a content
  // rendered outside a cell keeps its own.
  const ownViewportStore = useMemo(() => createResultGridViewportStore(), [])
  const viewportStore =
    useContext(ResultGridViewportContext) ?? ownViewportStore

  // Tabs follow the editor's statements; results attach to them by content.
  // A statement with no result renders the neutral "Not run" slot. A frame no
  // statement claims (selection run) falls back to the results' own tabs.
  const frame = useMemo(
    () =>
      cell.mode === "draw"
        ? null
        : (deriveStatementFrame(getQueriesFromText(cell.value), cell.result) ??
          derivePositionalFrame(cell.result)),
    [cell.mode, cell.value, cell.result],
  )
  const slots = useMemo(
    () => (frame ? buildStatementSlotViews(frame, fetchState) : []),
    [frame, fetchState],
  )

  const resultIndexOf = useCallback(
    (statementKey: string): number => {
      const slotResult = frame?.slots.find(
        (slot) => slot.key === statementKey,
      )?.result
      return slotResult && cell.result
        ? cell.result.results.indexOf(slotResult)
        : -1
    },
    [frame, cell.result],
  )
  const reRunStatement = useCallback(
    (statementKey: string) => {
      const index = resultIndexOf(statementKey)
      if (index !== -1) void reRunResultAt(cell.id, index)
    },
    [resultIndexOf, reRunResultAt, cell.id],
  )

  const cellColumns = useMemo(
    () => cellColumnsOf(slots.map((slot) => slot.result)),
    [slots],
  )

  useEffect(
    () => () => {
      ownViewportStore.clear()
    },
    [ownViewportStore],
  )

  if (cell.mode === "draw") {
    return contentMode === "full" ? (
      <DrawCanvas
        cell={cell}
        refreshIntervalMs={refreshIntervalMs}
        onSettingsChange={onSettingsChange}
        onRetryUnmountWhileFocused={onRetryUnmountWhileFocused}
        resultFreshnessTarget={resultFreshnessTarget}
        isFocused={isFocused}
      />
    ) : (
      <ChartPlaceholder />
    )
  }
  if (cell.result && frame) {
    return contentMode === "full" ? (
      <InlineResultTable
        slots={slots}
        activeSlotIndex={frame.activeSlotIndex}
        runToken={cell.result.timestamp}
        isFocused={isFocused}
        onTabChange={(statementKey) =>
          setActiveStatement(cell.id, statementKey)
        }
        onCancelQuery={(statementKey) => {
          if (fetchState?.slotFetching.has(statementKey)) {
            cellRefresh?.cancelSlot(cell.id, statementKey)
            return
          }
          const index = resultIndexOf(statementKey)
          if (index !== -1) cancelQuery(cell.id, index)
        }}
        bufferId={bufferId}
        cellId={cell.id}
        isRunning={isRunning}
        onReRun={batchIndex === -1 ? reRunStatement : undefined}
        retainedResultStatus={retainedResultStatus}
        onYieldFocus={onYieldFocus}
        viewportStore={viewportStore}
        highlightConfig={cell.highlightConfig}
        cellColumns={cellColumns}
        refreshIntervalMs={refreshIntervalMs}
        formats={cell.formats}
        interactions={cell.interactions}
        previewFreshnessTarget={resultFreshnessTarget}
      />
    ) : (
      <GridShimmer
        statementCount={slots.length}
        activeResult={slots[frame.activeSlotIndex]?.result ?? undefined}
        bufferId={bufferId}
        cellId={cell.id}
        formats={cell.formats}
      />
    )
  }
  if (
    cell.reserveResultPane &&
    cell.lastRunError &&
    !isRunning &&
    !queued &&
    (!cancellation || !expectingResult)
  ) {
    return (
      <PaneEmptyState role="alert" aria-live="assertive" aria-atomic="true">
        {cell.lastRunError}
      </PaneEmptyState>
    )
  }
  if (!expectingResult) {
    if (!cell.reserveResultPane) return null
    const hadResult = cell.lastRunStatus && cell.lastRunStatus !== "none"
    return (
      <PaneEmptyState>
        {queued
          ? "Queued"
          : hadResult
            ? "Result is no longer available"
            : "Not run"}
      </PaneEmptyState>
    )
  }
  if (resultStatus === "failed") {
    return (
      <PaneEmptyState role="alert" aria-live="assertive" aria-atomic="true">
        Result failed to load. Run the cell again to restore it.
      </PaneEmptyState>
    )
  }
  return (
    <GridShimmer
      statementCount={0}
      bufferId={bufferId}
      cellId={cell.id}
      formats={cell.formats}
    />
  )
}
