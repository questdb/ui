import React, { useMemo, useRef, useState } from "react"
import type { AutoRefresh, NotebookCell } from "../../../../store/notebook"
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
import { usePreviewCellHeaderLayout } from "./useCellToolbarTier"
import { useCellWrapperInteractions } from "./useCellWrapperInteractions"

const noop = () => undefined

type Props = {
  cell: NotebookCell
  layoutMode: "list" | "grid"
  autoRefreshDefault: AutoRefresh | undefined
  isFocused: boolean
  isMaximized: boolean
  isRunning: boolean
}

const PreviewCellInner = ({
  cell,
  layoutMode,
  autoRefreshDefault,
  isFocused,
  isMaximized,
  isRunning,
}: Props) => {
  const { wrapperRef, wrapperHandlers } = useCellWrapperInteractions({
    cellId: cell.id,
    layoutMode,
    isMaximized,
    isFocused,
    readOnly: true,
  })
  const scrollable = isFocused || isMaximized
  const headerRef = useRef<HTMLDivElement>(null)
  const [freshnessTarget, setFreshnessTarget] =
    useState<HTMLSpanElement | null>(null)
  const { toolbarTier, compactTime } = usePreviewCellHeaderLayout(
    headerRef,
    isMaximized,
  )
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

  return (
    <CellWrapper
      ref={wrapperRef}
      data-cell-id={cell.id}
      data-hook="notebook-preview-cell"
      $focused={isFocused && !isMaximized}
      $maximized={isMaximized}
      $gridMode={layoutMode === "grid" && !isMaximized}
      {...wrapperHandlers}
    >
      <PreviewCellHeader
        cell={cell}
        autoRefresh={autoRefresh}
        showsSql={showsSql}
        isMaximized={isMaximized}
        isRunning={isRunning}
        iconOnly={compactTime}
        headerRef={headerRef}
        freshnessRef={setFreshnessTarget}
      />
      {showsSql && (
        <ReadOnlyCellSql
          value={cell.value}
          contentMode={contentMode}
          lineNumbers={toolbarTier !== "compact"}
          scrollable={scrollable}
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
            isFocused={scrollable}
            isRunning={isRunning}
            refreshIntervalMs={autoRefreshIntervalMs(autoRefresh)}
            onSettingsChange={noop}
            onRetryUnmountWhileFocused={noop}
            onYieldFocus={noop}
            resultFreshnessTarget={freshnessTarget}
          />
        </BottomSlot>
      )}
    </CellWrapper>
  )
}

export const PreviewCell = React.memo(PreviewCellInner)
