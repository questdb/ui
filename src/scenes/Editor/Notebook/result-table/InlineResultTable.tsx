import type { ColumnFormats } from "../../../../utils/formats/columnFormat"
import type { CellInteractions } from "../../../../store/notebook"
import React, { useEffect } from "react"
import { ResultFreshness } from "../cells/ResultFreshness"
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
import { useResultTrendStore } from "./ResultTrendContext"

import { useNotebookMode } from "../NotebookProvider"
import { color } from "../../../../utils"

const PreviewResultWrapper = styled(ResultWrapper)`
  ${TabSpinner},
  [data-hook="result-tab-queued"][data-waiting-for-slot="true"] {
    display: none;
  }
`

const PreviewResultDetails = styled.div`
  flex-shrink: 0;
  padding: 0.4rem 0.8rem;
  background: ${color("surfaceInset")};
  color: ${color("contentPrimary")};
  font-size: ${({ theme }) => theme.fontSize.sm};
  overflow-wrap: anywhere;
`

const PreviewTruncation = styled.div`
  color: ${color("statusWarning")};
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
  formats?: ColumnFormats
  interactions?: CellInteractions
  previewFreshnessTarget?: HTMLElement | null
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
  formats,
  interactions,
  previewFreshnessTarget,
}) => {
  const previewing = useNotebookMode() === "preview"
  const activeSlot = slots[activeSlotIndex] ?? slots[0]
  const activeResult = activeSlot?.result
  const trendStore = useResultTrendStore()
  const trend = activeSlot && trendStore.get(cellId, activeSlot.key)
  const hasGrid =
    activeResult?.type === "dql" && activeResult.columns.length > 0
  const previewFetchedAt =
    previewing && hasGrid ? activeSlot.fetchedAt : undefined
  const previewNotice = previewing && hasGrid ? activeResult.notice : undefined
  const previewTruncation =
    previewing && hasGrid
      ? activeResult.count > activeResult.dataset.length
        ? `${activeResult.dataset.length.toLocaleString()} of ${activeResult.count.toLocaleString()} rows (truncated)`
        : activeResult.truncated
          ? "Results truncated"
          : undefined
      : undefined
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
    (activeResult?.type === "queued" && activeResult.waitingForSlot === true) ||
    (activeResult === null &&
      activeSlot.refreshing !== null &&
      activeSlot.refreshError === undefined)
  const showsStatus =
    !previewing ||
    (!waitingForResult &&
      (!hasGrid ||
        retainedResultStatus !== undefined ||
        activeSlot.refreshError !== undefined))
  const Wrapper = previewing ? PreviewResultWrapper : ResultWrapper

  return (
    <Wrapper>
      {previewFreshnessTarget && previewFetchedAt !== undefined && (
        <ResultFreshness
          fetchedAt={previewFetchedAt}
          target={previewFreshnessTarget}
        />
      )}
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
                  refreshStartedAt: undefined,
                  refreshTimeoutMs: undefined,
                  fetchedAt: undefined,
                  timings: undefined,
                }
              : activeSlot
          }
          retainedResultStatus={retainedResultStatus}
          onCancelQuery={previewing ? undefined : onCancelQuery}
        />
      )}
      {(previewTruncation || previewNotice) && (
        <PreviewResultDetails role="status">
          {previewTruncation && (
            <PreviewTruncation>{previewTruncation}</PreviewTruncation>
          )}
          {previewNotice && <div>{previewNotice}</div>}
        </PreviewResultDetails>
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
          newRowsExpired={
            trend?.result === activeResult && trend?.newRowsExpired === true
          }
          cellColumns={cellColumns}
          refreshIntervalMs={refreshIntervalMs}
          formats={formats}
          interactions={interactions}
        />
      )}
    </Wrapper>
  )
}
