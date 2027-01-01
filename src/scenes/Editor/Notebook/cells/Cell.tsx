import React, { useState, useCallback, useEffect, useRef } from "react"
import styled, { css, useTheme } from "styled-components"
import { useDelayedFlag } from "../../../../hooks"
import { color } from "../../../../utils"
import { Editor } from "@monaco-editor/react"
import { QuestDBLanguageName, stripSQLComments } from "../../Monaco/utils"
import {
  useNotebookActions,
  useNotebookBufferId,
  useNotebookCellsState,
} from "../NotebookProvider"
import { useGlobalVariablesActions } from "../variables/globals/GlobalVariablesProvider"
import { variableSuggestions } from "../variables/variableSuggestions"
import { CellDragHeader } from "./CellDragHeader"
import { CellRunDrawToggles } from "./CellRunDrawToggles"
import { CellWideActions } from "./CellWideActions"
import { CellViewToggle } from "./CellViewToggle"
import { CloseResultsButton } from "./CloseResultsButton"
import { CellStopButton } from "./CellStopButton"
import { CellNameLabel } from "./CellNameLabel"
import { CellTimeControl } from "./time/CellTimeControl"
import { CellTimeDialog } from "./time/CellTimeDialog"
import { useChartLoading } from "./useChartLoading"
import { useChartZoomed } from "./useChartZoomed"
import { useCellToolbarTier } from "./useCellToolbarTier"
import { useCellWrapperInteractions } from "./useCellWrapperInteractions"
import { ResizeHandle } from "../resize"
import { CellWrapper } from "./CellWrapper"
import type { DrawSettings } from "../CellChart/drawSettings"
import type { AutoRefresh, NotebookCell } from "../../../../store/notebook"
import { exceedsCellLineLimit } from "../../../../store/notebook"
import { hasPendingResult } from "../statementIdentity"
import { useCellSelectionDecoration } from "./useCellSelectionDecoration"
import { useMonacoCellEditor } from "./useMonacoCellEditor"
import { useCellReveal } from "./useCellReveal"
import { signalUserEdit } from "../../../../utils/notebooks/notebookAIBridge"
import { toast } from "../../../../components/Toast"
import {
  autoRefreshIntervalMs,
  resolveAutoRefresh,
  resolveCellView,
} from "../notebookUtils"
import {
  CELL_EDITOR_LINE_HEIGHT,
  CELL_EDITOR_PADDING,
  MAX_PANE_HEIGHT_PX,
  MIN_EDITOR_HEIGHT,
  clampPaneHeight,
  hasResultPane,
  isDoubleView,
  isExpectingResult,
  minBottomHeightFor,
  resolveCellPaneLayout,
} from "../cellSizing"
import {
  useCellContentMode,
  useCellVirtualizationEngine,
} from "../cellVirtualization/CellVirtualizationContext"
import { useCellResultStatus } from "../resultHydration/CellResultHydrationContext"
import { EditorShimmer } from "../cellVirtualization/EditorShimmer"
import { useValidateWithGlobals } from "../variables/useValidateWithGlobals"
import { useCellRunActions } from "./useCellRunActions"
import { useNotebookTelemetry } from "../useNotebookTelemetry"
import { ConsoleEvent } from "../../../../modules/ConsoleEventTracker/events"
import { useCellResizeOrchestration } from "./useCellResizeOrchestration"
import { CellBottomContent } from "./CellBottomContent"
import {
  CellOverlayProvider,
  CellOverlaySlot,
} from "../settingsDrawer/CellOverlayContext"
import { getMonacoThemeName } from "../../../../utils/monacoInit"

const EditorContainer = styled.div<{ $spotlight: boolean }>`
  overflow: hidden;
  background: ${color("editorCanvas")};

  .cursorQueryDecoration {
    width: 0.2rem !important;
    background: ${color("statusSuccess")};
    margin-left: 0.5rem;
  }

  .notebookSearchHighlight {
    background-color: ${({ theme }) => theme.color.editorSearchHighlight};
    border-radius: 2px;
  }

  ${({ $spotlight }) =>
    $spotlight
      ? css`
          min-height: 0;
        `
      : css`
          min-height: ${MIN_EDITOR_HEIGHT}px;
          flex-shrink: 0;
        `}
`

export const BottomSlot = styled.div<{ $spotlight: boolean }>`
  position: relative;
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  ${({ $spotlight }) =>
    $spotlight
      ? null
      : css`
          flex-shrink: 0;
        `}
`

// Most runs send their statements sooner, and Stop would only flash.
const RUN_STOP_DELAY_MS = 300

// Wraps the (overflow-clipped) cell card in list mode so the bottom-edge resize
// handle can straddle the cell border with its chip showing outside the card.
const CellShell = styled.div`
  position: relative;
`

// Screen-reader-only: the shimmer placeholders are aria-hidden, so a
// browse-mode cursor landing on a virtualized cell needs an announced state.
const HiddenCellStatus = styled.span`
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
`

type Props = {
  cell: NotebookCell
  index: number
  totalCells: number
  layoutMode?: "list" | "grid"
  autoRefreshDefault: AutoRefresh | undefined
  isFocused: boolean
  isMaximized: boolean
  isRunning: boolean
}

const CellInner: React.FC<Props> = ({
  cell,
  index,
  totalCells,
  layoutMode = "list",
  autoRefreshDefault,
  isFocused,
  isMaximized,
  isRunning,
}) => {
  const {
    setCellSettings,
    updateCell,
    scheduleSqlEditDigest,
    setFocusedCell,
    getVariables,
    getCellDeclareEntries,
  } = useNotebookActions()
  const { batchRun, firstRunCellIds } = useNotebookCellsState()
  const isGridLoading = firstRunCellIds.has(cell.id)
  const batchIndex = batchRun?.cellIds.indexOf(cell.id) ?? -1
  const inBatch = batchIndex !== -1
  const globals = useGlobalVariablesActions()
  const theme = useTheme()
  const bufferIdForEvents = useNotebookBufferId()
  const trackEvent = useNotebookTelemetry(cell.id)
  const [timeRangeOpen, setTimeRangeOpen] = useState(false)
  const isDrawMode = cell.mode === "draw"

  const { wrapperRef, wrapperHandlers } = useCellWrapperInteractions({
    cellId: cell.id,
    layoutMode,
    isMaximized,
    isFocused,
  })
  const editorContainerRef = useRef<HTMLDivElement | null>(null)
  const resultRef = useRef<HTMLDivElement | null>(null)
  const [overlayElement, setOverlayElement] = useState<HTMLDivElement | null>(
    null,
  )
  const headerRef = useRef<HTMLDivElement | null>(null)
  const [chartFreshnessTarget, setChartFreshnessTarget] =
    useState<HTMLDivElement | null>(null)

  const toolbarTier = useCellToolbarTier(headerRef, isMaximized)
  const { loading: chartLoading, stopVisible: chartStopVisible } =
    useChartLoading(cell)
  const chartZoomed = useChartZoomed(bufferIdForEvents, cell.id)
  const contentMode = useCellContentMode(cell.id)
  const virtualizationEngine = useCellVirtualizationEngine()
  const resultStatus = useCellResultStatus(cell.id)

  const contentHeightGetterRef = useRef<() => number | null>(() => null)
  const getEditorContentHeight = useCallback(
    () => contentHeightGetterRef.current(),
    [],
  )

  const validation = useValidateWithGlobals(cell.id)

  // A run cell that had a persisted result (lastRunStatus is set, known
  // synchronously from the view state) reserves its result area from the FIRST
  // render while the snapshot hydrates; computeCellGridH reserves the same space
  // in the grid item's height (both go through computeCellHeights).
  const expectingResult = isExpectingResult(cell, resultStatus)
  const doubleView = isDoubleView(cell) || expectingResult
  const paneLayout = resolveCellPaneLayout(cell, expectingResult)

  const resultOnly = paneLayout === "result"
  const showBottomSlot = hasResultPane(paneLayout)
  const isSplit = paneLayout === "split"
  const isCellBusy = isRunning || (isDrawMode && chartLoading)
  const runActive = !isDrawMode && (cell.result != null || expectingResult)
  const view = resolveCellView(cell)
  const canRun = !inBatch && !!stripSQLComments(cell.value).trim()
  const effectiveAutoRefresh = resolveAutoRefresh(
    cell.autoRefresh,
    autoRefreshDefault,
  )

  const {
    topHeight,
    bottomHeight,
    spotlightEditorRatio,
    splitMaxHeight,
    topResize,
    bottomResize,
    splitResizeLive,
    splitResizeEnd,
    resetSplit,
    resetBottomArea,
  } = useCellResizeOrchestration({
    cell,
    layoutMode,
    isMaximized,
    isSplit,
    showBottomSlot,
    expectingResult,
    editorContainerRef,
    resultRef,
    getEditorContentHeight,
  })

  // Editor height pipeline (hard-cap model):
  //   - When NOT user-resized: cell.topHeight tracks Monaco's content height
  //     exactly. Editor auto-grows / auto-shrinks with content.
  //   - When user-resized (topResized === true): cell.topHeight is FIXED at
  //     the user's drag value. Monaco's content-size events are ignored;
  //     content overflow is handled by Monaco's internal scrollbar.
  // Per user spec: configured top-height should not expand to fit content —
  // the user's resize is a hard cap, scrolling stays inside Monaco.
  const handleContentHeightChange = useCallback(
    (px: number) => {
      if (isMaximized) return
      if (cell.topResized) return
      const next = clampPaneHeight(MIN_EDITOR_HEIGHT, px)
      if (next === cell.topHeight) return
      updateCell(cell.id, { topHeight: next })
    },
    [isMaximized, cell.id, cell.topResized, cell.topHeight, updateCell],
  )

  const { editorRef, monacoRef, handleEditorMount } = useMonacoCellEditor({
    cellId: cell.id,
    editorMounted: !resultOnly && contentMode === "full",
    editorViewState: cell.editorViewState,
    onFocus: useCallback(
      () => setFocusedCell(cell.id),
      [cell.id, setFocusedCell],
    ),
    onSaveViewState: useCallback(
      (state) => updateCell(cell.id, { editorViewState: state }),
      [cell.id, updateCell],
    ),
    onRunAtCursor: () => runSingleFromEditor(),
    onRunAll: () => runAll(),
    onContentHeightChange: handleContentHeightChange,
    validation,
    getVariableSuggestions: () =>
      variableSuggestions(
        globals.getVariables(),
        getVariables() ?? [],
        getCellDeclareEntries(cell.id),
      ),
  })

  const { applyHighlight, clearHighlight } = useCellSelectionDecoration(
    editorRef,
    monacoRef,
  )

  const { applyReveal } = useCellReveal(
    editorRef,
    monacoRef,
    cell.id,
    bufferIdForEvents,
  )

  const handleRevealMount = useCallback<typeof handleEditorMount>(
    (ed, monaco) => {
      handleEditorMount(ed, monaco)
      applyReveal()
    },
    [handleEditorMount, applyReveal],
  )

  const focusCellToolbar = () => {
    headerRef.current
      ?.querySelector<HTMLButtonElement>('[data-hook="cell-toolbar"] button')
      ?.focus()
  }

  // A save writes the fields it changed; one that changed none writes nothing.
  const handleDrawSettingsChange = (patch: Partial<DrawSettings>) => {
    if (Object.keys(patch).length === 0) return
    signalUserEdit(bufferIdForEvents)
    setCellSettings(cell.id, patch)
  }

  // Install the content-height getter that `topResize.resetHeight`
  // reads (declared above, before `editorRef` is in scope). The
  // closure over the stable `editorRef` means we don't need to
  // re-install when `editorRef.current` later transitions from null
  // to the mounted instance.
  useEffect(() => {
    contentHeightGetterRef.current = () =>
      editorRef.current?.getContentHeight() ?? null
  }, [editorRef])

  const { runAll, runSingleFromEditor, runSingleFromResult, handleDrawClick } =
    useCellRunActions({
      cell,
      isRunning,
      editorRef,
      applyHighlight,
      clearHighlight,
    })

  // A run locks the cell, whoever started it, also while it waits, e.g. for a
  // list. In a table, its statements show Stop themselves once they are sent.
  const isRunWithoutStop = useDelayedFlag(
    isRunning && (isDrawMode || !hasPendingResult(cell.result)),
    RUN_STOP_DELAY_MS,
    0,
  )
  const showsRunStop = isGridLoading || isRunWithoutStop
  // Otherwise Stop exists for the first chart fetch only: a refresh keeps its
  // rows or frame on screen and never locks the cell.
  const showStopButton = !inBatch && (showsRunStop || chartStopVisible)

  const isExternalSyncRef = useRef(false)

  const handleEditorChange = useCallback(
    (value: string | undefined) => {
      if (isExternalSyncRef.current) return
      if (value === undefined) return
      if (exceedsCellLineLimit(value)) {
        // Reject the edit (e.g. an oversized paste) by undoing it, mirroring
        // the SQL editor's hard line cap.
        editorRef.current?.trigger("line-limit", "undo", null)
        toast.error("Maximum line limit reached")
        return
      }
      const viewState = editorRef.current?.saveViewState() ?? undefined
      updateCell(cell.id, { value, editorViewState: viewState })
      signalUserEdit(bufferIdForEvents)
      scheduleSqlEditDigest(cell.id)
    },
    [cell.id, bufferIdForEvents, updateCell, editorRef, scheduleSqlEditDigest],
  )

  // <Editor defaultValue> only seeds on mount — push external edits (AI
  // tools, duplicate clone, remote load) through executeEdits so undo
  // history survives.
  useEffect(() => {
    const ed = editorRef.current
    if (!ed) return
    if (ed.getValue() === cell.value) return
    const model = ed.getModel()
    if (!model) return
    isExternalSyncRef.current = true
    try {
      ed.executeEdits("external-sync", [
        {
          range: model.getFullModelRange(),
          text: cell.value,
          forceMoveMarkers: true,
        },
      ])
    } finally {
      isExternalSyncRef.current = false
    }
  }, [cell.value, editorRef])

  useEffect(() => {
    editorRef.current?.updateOptions({
      scrollbar: { handleMouseWheel: isFocused },
    })
  }, [isFocused, editorRef])

  useEffect(() => {
    if (!isFocused && !isMaximized) return
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key !== "Enter") return
      // Focus inside Monaco: its own action handles the key (same resolver), so
      // bail to avoid running twice.
      if (editorContainerRef.current?.contains(document.activeElement)) return
      if (e.shiftKey) {
        e.preventDefault()
        runAll()
        return
      }
      if (resultRef.current?.contains(document.activeElement)) {
        e.preventDefault()
        runSingleFromResult()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [isFocused, isMaximized, runAll, runSingleFromResult])

  const cellEl = (
    <CellWrapper
      ref={wrapperRef}
      data-cell-id={cell.id}
      tabIndex={-1}
      $focused={isFocused}
      $maximized={isMaximized}
      $gridMode={layoutMode === "grid" && !isMaximized}
      {...wrapperHandlers}
      // Any focus landing in the cell pins it (keyboard/SR users reach grid
      // and chart controls without mousedown or Monaco focus), so the focused
      // subtree can't virtualize away beneath them.
      onFocusCapture={(e) => {
        if (!e.currentTarget.contains(e.target)) return
        wrapperHandlers.onFocusCapture(e)
        if (contentMode !== "full")
          virtualizationEngine?.ensureFullContent(cell.id)
      }}
      // Focus moved outside the cell: always release the reveal pin (its drop
      // request no-ops while in-band, and mount-band entry is the only other
      // path that clears it), but only an out-of-band cell loses its focused
      // state so it can virtualize away.
      onBlurCapture={(e) => {
        const next = e.relatedTarget as Node | null
        if (!next || e.currentTarget.contains(next)) return
        virtualizationEngine?.releaseRevealPin(cell.id)
        if (virtualizationEngine?.isInBand(cell.id) ?? true) return
        if (isFocused) setFocusedCell(null)
      }}
    >
      <CellOverlaySlot ref={setOverlayElement} />
      {contentMode === "placeholder" && (
        <HiddenCellStatus>
          Cell content is unloaded while off screen; focus the cell to load it.
        </HiddenCellStatus>
      )}
      <CellDragHeader
        cellId={cell.id}
        cell={cell}
        cellIndex={index}
        totalCells={totalCells}
        layoutMode={layoutMode}
        autoRefreshDefault={autoRefreshDefault}
        isMaximized={isMaximized}
        isCellBusy={isCellBusy}
        headerRef={headerRef}
        toolbarTier={toolbarTier}
        paneLayout={paneLayout}
        chartZoomed={chartZoomed}
        onOpenTimeRange={() => setTimeRangeOpen(true)}
        chartFreshnessRef={setChartFreshnessTarget}
        left={
          <>
            <CellNameLabel
              name={cell.name}
              onRename={(name) => {
                void trackEvent(ConsoleEvent.NOTEBOOK_CELL_RENAME, {
                  cellType: cell.type ?? "sql",
                  hadName: !!cell.name,
                })
                updateCell(cell.id, { name: name || undefined })
                signalUserEdit(bufferIdForEvents)
              }}
            />
            <CellTimeControl
              cell={cell}
              onClick={() => setTimeRangeOpen(true)}
              iconOnly={toolbarTier === "compact"}
            />
          </>
        }
        right={
          <>
            {toolbarTier === "compact" ? null : view === "none" ? (
              // Neutral: action verbs (Run / Draw) — labelled only when expanded.
              <CellRunDrawToggles
                isCellBusy={isCellBusy}
                isChartLoading={chartLoading}
                runActive={runActive}
                isDrawMode={isDrawMode}
                canRun={canRun}
                autoRefreshOn={effectiveAutoRefresh !== false}
                showLabels={toolbarTier === "expanded"}
                onRun={runAll}
                onDraw={() => {
                  void trackEvent(ConsoleEvent.NOTEBOOK_DRAW_TOGGLE, {
                    mode: isDrawMode ? "run" : "draw",
                  })
                  void handleDrawClick()
                }}
              />
            ) : toolbarTier === "expanded" ? (
              <CellWideActions
                cellId={cell.id}
                view={view}
                cellAutoRefresh={cell.autoRefresh}
                autoRefreshDefault={autoRefreshDefault}
                paneLayout={paneLayout}
                isRunning={isRunning}
                isGridLoading={isGridLoading}
                isChartLoading={chartLoading}
                isCellBusy={isCellBusy}
                chartZoomed={chartZoomed}
                onResetZoomFocus={focusCellToolbar}
              />
            ) : (
              // Standard tier with a result: the compact (label-less) view toggle.
              <CellViewToggle
                cellId={cell.id}
                view={view}
                paneLayout={paneLayout}
                isGridLoading={isGridLoading}
                isChartLoading={chartLoading}
                isCellBusy={isCellBusy}
                chartZoomed={chartZoomed}
                showLabels={false}
                onResetZoomFocus={focusCellToolbar}
              />
            )}
            {showStopButton && (
              <CellStopButton
                cellId={cell.id}
                view={showsRunStop ? "grid" : "chart"}
                onUnmountWhileFocused={focusCellToolbar}
              />
            )}
          </>
        }
      />
      {timeRangeOpen && (
        <CellTimeDialog cell={cell} onClose={() => setTimeRangeOpen(false)} />
      )}
      {!resultOnly && (
        <EditorContainer
          ref={editorContainerRef}
          $spotlight={isMaximized}
          style={
            isMaximized
              ? { flex: showBottomSlot ? spotlightEditorRatio : 1 }
              : { height: topHeight }
          }
        >
          {contentMode === "full" ? (
            <Editor
              defaultValue={cell.value}
              language={QuestDBLanguageName}
              theme={getMonacoThemeName(theme.mode)}
              // Default is the literal text "loading..."; the container already
              // shows the editor background, so render nothing until Monaco mounts
              // instead of a flashing placeholder.
              loading={null}
              onMount={handleRevealMount}
              onChange={handleEditorChange}
              options={{
                readOnly: inBatch,
                useShadowDOM: false,
                automaticLayout: true,
                occurrencesHighlight: "off",
                overviewRulerLanes: 0,
                minimap: { enabled: false },
                stickyScroll: {
                  enabled: false,
                },
                scrollbar: {
                  useShadows: false,
                  handleMouseWheel: isFocused,
                  alwaysConsumeMouseWheel: false,
                },
                folding: false,
                renderLineHighlight: "gutter",
                glyphMargin: toolbarTier !== "compact",
                lineDecorationsWidth: toolbarTier === "compact" ? 16 : 24,
                lineNumbers: toolbarTier === "compact" ? "off" : "on",
                lineNumbersMinChars: 3,
                scrollBeyondLastLine: false,
                wordWrap: "off",
                padding: CELL_EDITOR_PADDING,
                fontSize: 14,
                lineHeight: CELL_EDITOR_LINE_HEIGHT,
                fixedOverflowWidgets: true,
              }}
            />
          ) : (
            <EditorShimmer
              value={cell.value}
              compact={toolbarTier === "compact"}
            />
          )}
        </EditorContainer>
      )}
      {/* Split handle (between editor and bottom slot). Only rendered in
          double-view, since there's nothing below in single-view. Renders in
          every layout mode (list / grid / spotlight) and owns the editor
          height only; spotlight moves the editor/result ratio instead. */}
      {isSplit && (
        <ResizeHandle
          background={theme.color.editorCanvas}
          targetRef={editorContainerRef}
          onResize={splitResizeLive}
          onResizeEnd={(height) => {
            void trackEvent(ConsoleEvent.NOTEBOOK_CELL_RESIZE, {
              region: "mid",
            })
            splitResizeEnd(height)
          }}
          onDoubleClick={() => {
            void trackEvent(ConsoleEvent.NOTEBOOK_CELL_SIZE_RESET)
            resetSplit()
          }}
          minHeight={MIN_EDITOR_HEIGHT}
          maxHeight={splitMaxHeight}
          ariaLabel="Resize editor pane"
          doubleView={doubleView}
        />
      )}
      {/* Bottom slot: result grid OR chart. Hiding the editor preserves this
          pane's own height instead of borrowing the editor allocation. */}
      {showBottomSlot && (
        <BottomSlot
          data-hook="notebook-cell-result-pane"
          ref={resultRef}
          $spotlight={isMaximized}
          style={
            isMaximized
              ? { flex: resultOnly ? 1 : 1 - spotlightEditorRatio }
              : { height: bottomHeight }
          }
        >
          <CellOverlayProvider value={overlayElement}>
            <CellBottomContent
              cell={cell}
              contentMode={contentMode}
              expectingResult={expectingResult}
              isFocused={isFocused}
              isRunning={isRunning}
              refreshIntervalMs={autoRefreshIntervalMs(effectiveAutoRefresh)}
              onSettingsChange={handleDrawSettingsChange}
              onRetryUnmountWhileFocused={focusCellToolbar}
              onYieldFocus={() => editorRef.current?.focus()}
              resultFreshnessTarget={chartFreshnessTarget}
            />
          </CellOverlayProvider>
          <CloseResultsButton
            cellId={cell.id}
            view={view}
            paneLayout={paneLayout}
            contentMode={contentMode}
            isCellBusy={isCellBusy}
            onClosedWhileFocused={focusCellToolbar}
          />
        </BottomSlot>
      )}
    </CellWrapper>
  )

  // The bottom-edge handle lives outside CellWrapper (which clips its content)
  // so its chip can straddle the cell border, mirroring grid's `s` handle.
  const bottomHandle =
    !isMaximized && layoutMode !== "grid" ? (
      <ResizeHandle
        overlay
        targetRef={showBottomSlot ? resultRef : editorContainerRef}
        onResize={
          showBottomSlot ? bottomResize.resizeLive : topResize.resizeLive
        }
        onResizeEnd={(height) => {
          void trackEvent(ConsoleEvent.NOTEBOOK_CELL_RESIZE, { region: "s" })
          if (showBottomSlot) bottomResize.resizeEnd(height)
          else topResize.resizeEnd(height)
        }}
        onDoubleClick={() => {
          void trackEvent(ConsoleEvent.NOTEBOOK_CELL_SIZE_RESET)
          resetBottomArea()
        }}
        minHeight={
          showBottomSlot ? minBottomHeightFor(cell) : MIN_EDITOR_HEIGHT
        }
        maxHeight={MAX_PANE_HEIGHT_PX}
        ariaLabel={showBottomSlot ? "Resize result pane" : "Resize editor pane"}
      />
    ) : null

  if (bottomHandle) {
    return (
      <CellShell>
        {cellEl}
        {bottomHandle}
      </CellShell>
    )
  }

  return cellEl
}

export const Cell = React.memo(CellInner)
