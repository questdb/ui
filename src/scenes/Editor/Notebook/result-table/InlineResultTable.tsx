import React, { useEffect } from "react"
import styled from "styled-components"
import { ResultGridPanel } from "./ResultGridPanel"
import { highlightSettingsSessions } from "../settingsDrawer/settingsDrawerSessions"
import { StatusNotification } from "./StatusNotification"
import { TabBar } from "./TabBar"
import { ResultWrapper, SuccessMessage, TabSpinner } from "./styles"
import type { StatementSlotView } from "./statementSlotView"
import type { ResultGridViewportStore } from "./resultGridViewportStore"
import type { HighlightConfig } from "../../../../components/ResultGrid/highlight"
import type { ColumnDefinition } from "../../../../utils/questdb/types"
import { useNotebookMode } from "../NotebookProvider"

const PreviewResultWrapper = styled(ResultWrapper)`
  ${TabSpinner} {
    display: none;
  }
`

type Props = {
  slots: StatementSlotView[]
  activeSlotIndex: number
  runToken: number
  isFocused: boolean
  onTabChange: (statementKey: string) => void
  onCancelQuery: (statementKey: string) => void
  bufferId: number
  cellId: string
  isRunning: boolean
  onReRun?: (statementKey: string) => void
  retainedResultStatus?: string
  onYieldFocus: () => void
  viewportStore: ResultGridViewportStore
  highlightConfig: HighlightConfig | undefined
  cellColumns: ColumnDefinition[]
  refreshIntervalMs: number | undefined
}

export const InlineResultTable: React.FC<Props> = ({
  slots,
  activeSlotIndex,
  runToken,
  isFocused,
  onTabChange,
  onCancelQuery,
  bufferId,
  cellId,
  isRunning,
  onReRun,
  retainedResultStatus,
  onYieldFocus,
  viewportStore,
  highlightConfig,
  cellColumns,
  refreshIntervalMs,
}) => {
  const previewing = useNotebookMode() === "preview"
  const activeSlot = slots[activeSlotIndex] ?? slots[0]
  const activeResult = activeSlot?.result
  const hasGrid =
    activeResult?.type === "dql" && activeResult.columns.length > 0
  // A run or an error takes the grid away; the drawer session it carried must
  // not bring the drawer back when a later result mounts a grid again.
  useEffect(() => {
    if (!hasGrid) highlightSettingsSessions.clear(cellId)
  }, [hasGrid, cellId])

  if (slots.length === 0) {
    return (
      <ResultWrapper>
        <SuccessMessage>OK</SuccessMessage>
      </ResultWrapper>
    )
  }

  // Preview's header owns progress. The result pane keeps settled statuses
  // without timing or execution controls, even when changing tabs mid-run.
  const waitingForResult =
    activeResult?.type === "running" ||
    (activeResult === null &&
      activeSlot.refreshing !== null &&
      activeSlot.refreshError === undefined)
  const showsStatus =
    !previewing ||
    (!waitingForResult &&
      (!hasGrid ||
        retainedResultStatus !== undefined ||
        activeSlot.refreshError !== undefined))
  // Column headers alone cannot distinguish an empty success. Keep a short
  // cue in Preview wherever no other status takes precedence.
  const showsEmptyResult =
    !showsStatus &&
    hasGrid &&
    activeResult.dataset.length === 0 &&
    activeResult.count <= 0
  const Wrapper = previewing ? PreviewResultWrapper : ResultWrapper

  return (
    <Wrapper>
      {slots.length > 1 && (
        <TabBar
          cellId={cellId}
          slots={slots}
          activeSlotIndex={activeSlotIndex}
          onTabChange={onTabChange}
        />
      )}

      {showsStatus && (
        <StatusNotification
          cellId={cellId}
          key={`status-${activeSlot.key}`}
          slot={
            previewing
              ? {
                  ...activeSlot,
                  refreshing: null,
                  fetchedAt: undefined,
                  timings: undefined,
                }
              : activeSlot
          }
          retainedResultStatus={retainedResultStatus}
          onCancelQuery={previewing ? undefined : onCancelQuery}
        />
      )}
      {showsEmptyResult && (
        <SuccessMessage role="status">No rows</SuccessMessage>
      )}

      {hasGrid && (
        <ResultGridPanel
          key={activeSlot.key}
          data={activeResult}
          statementKey={activeSlot.key}
          runToken={runToken}
          isFocused={isFocused}
          bufferId={bufferId}
          cellId={cellId}
          isRunning={isRunning}
          onReRun={onReRun}
          onYieldFocus={onYieldFocus}
          viewportStore={viewportStore}
          highlightConfig={highlightConfig}
          cellColumns={cellColumns}
          refreshIntervalMs={refreshIntervalMs}
        />
      )}
    </Wrapper>
  )
}
