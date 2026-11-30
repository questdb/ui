import React, { useMemo, useRef } from "react"
import type { AutoRefresh, NotebookCell } from "../../../../store/notebook"
import { useNotebookState } from "../NotebookProvider"
import {
  SPLIT_HANDLE_PX,
  computeCellHeights,
  isExpectingResult,
  resolveCellPaneLayout,
} from "../cellSizing"
import { autoRefreshIntervalMs, resolveAutoRefresh } from "../notebookUtils"
import { useCellContentMode } from "../cellVirtualization/CellVirtualizationContext"
import { useCellResultStatus } from "../resultHydration/CellResultHydrationContext"
import { BottomSlot } from "./Cell"
import { CellBottomContent } from "./CellBottomContent"
import { CellWrapper } from "./CellWrapper"
import { PreviewCellHeader } from "./PreviewCellHeader"
import { ReadOnlyCellSql } from "./ReadOnlyCellSql"
import { useCellToolbarTier } from "./useCellToolbarTier"

const noop = () => undefined

type Props = {
  cell: NotebookCell
  layoutMode: "list" | "grid"
  autoRefreshDefault: AutoRefresh | undefined
  isMaximized: boolean
  isRunning: boolean
}

const PreviewCellInner = ({
  cell,
  layoutMode,
  autoRefreshDefault,
  isMaximized,
  isRunning,
}: Props) => {
  const { batchRun } = useNotebookState()
  const headerRef = useRef<HTMLDivElement>(null)
  const toolbarTier = useCellToolbarTier(headerRef, isMaximized)
  const contentMode = useCellContentMode(cell.id)
  const resultStatus = useCellResultStatus(cell.id)

  const expectingResult = isExpectingResult(cell, resultStatus)
  const paneLayout = resolveCellPaneLayout(cell, expectingResult)
  const showsSql = paneLayout !== "result"
  const showsResult = paneLayout !== "editor"
  const { topHeight, bottomHeight } = useMemo(
    () => computeCellHeights(cell, { expectingResult }),
    [cell, expectingResult],
  )
  const spotlightEditorRatio =
    cell.spotlightEditorRatio ?? topHeight / (topHeight + bottomHeight)
  const autoRefresh = resolveAutoRefresh(cell.autoRefresh, autoRefreshDefault)
  const batchIndex = batchRun?.cellIds.indexOf(cell.id) ?? -1
  const queued = batchRun !== null && batchIndex > batchRun.index

  return (
    <CellWrapper
      data-cell-id={cell.id}
      data-hook="notebook-preview-cell"
      $focused={false}
      $maximized={isMaximized}
      $gridMode={layoutMode === "grid" && !isMaximized}
    >
      <PreviewCellHeader
        cell={cell}
        autoRefresh={autoRefresh}
        showsSql={showsSql}
        isMaximized={isMaximized}
        isRunning={isRunning}
        headerRef={headerRef}
      />
      {showsSql && (
        <ReadOnlyCellSql
          value={cell.value}
          contentMode={contentMode}
          lineNumbers={toolbarTier !== "compact"}
          style={
            isMaximized
              ? { flex: showsResult ? spotlightEditorRatio : 1 }
              : {
                  flexShrink: 0,
                  height: topHeight + (showsResult ? SPLIT_HANDLE_PX : 0),
                }
          }
        />
      )}
      {showsResult && (
        <BottomSlot
          data-hook="notebook-cell-result-pane"
          $spotlight={isMaximized}
          style={
            isMaximized
              ? { flex: showsSql ? 1 - spotlightEditorRatio : 1 }
              : { height: bottomHeight }
          }
        >
          <CellBottomContent
            cell={cell}
            contentMode={contentMode}
            expectingResult={expectingResult}
            queued={queued}
            isFocused={false}
            isRunning={isRunning}
            refreshIntervalMs={autoRefreshIntervalMs(autoRefresh)}
            onConfigChange={noop}
            onRetryUnmountWhileFocused={noop}
            onYieldFocus={noop}
          />
        </BottomSlot>
      )}
    </CellWrapper>
  )
}

export const PreviewCell = React.memo(PreviewCellInner)
