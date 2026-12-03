import React, { useEffect } from "react"
import { ResultGridPanel } from "./ResultGridPanel"
import { highlightSettingsSessions } from "../settingsDrawer/settingsDrawerSessions"
import { StatusNotification } from "./StatusNotification"
import { TabBar } from "./TabBar"
import { ResultWrapper, SuccessMessage } from "./styles"
import type { StatementSlotView } from "./statementSlotView"
import type { ResultGridViewportStore } from "./resultGridViewportStore"
import type { HighlightConfig } from "../../../../components/ResultGrid/highlight"
import type { ColumnDefinition } from "../../../../utils/questdb/types"
import { useNotebookMode } from "../NotebookProvider"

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
  const showsTabs = !previewing && slots.length > 1
  // Above a grid, Preview keeps only a retained batch status or failed
  // refresh; without a grid the status line is the result itself.
  const showsStatus =
    !previewing ||
    !hasGrid ||
    retainedResultStatus !== undefined ||
    activeSlot.refreshError !== undefined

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

  return (
    <ResultWrapper>
      {showsTabs && (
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
          slot={activeSlot}
          retainedResultStatus={retainedResultStatus}
          onCancelQuery={onCancelQuery}
        />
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
    </ResultWrapper>
  )
}
