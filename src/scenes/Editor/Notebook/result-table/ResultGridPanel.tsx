import React, { useCallback, useMemo, useRef, useState } from "react"
import { queryKeyFor } from "../queryKey"
import {
  ResultGrid,
  inMemoryDataSource,
  type ResultGridHandle,
  type ResultGridViewport,
} from "../../../../components/ResultGrid"
import type { DqlQueryResult } from "../../../../store/notebook"
import { useNotebookTelemetry } from "../useNotebookTelemetry"
import { ConsoleEvent } from "../../../../modules/ConsoleEventTracker/events"
import {
  loadNotebookColumnLayout,
  registerNotebookColumnSizingFlush,
  saveNotebookColumnLayout,
  removeNotebookColumnLayout,
} from "../notebookColumnLayoutStore"
import { ResultActionsBar } from "./ResultActionsBar"
import {
  HighlightSettingsDrawer,
  type GridSettingsSave,
} from "../CellHighlight/HighlightSettingsDrawer"
import { columnsAndSamplesOf } from "../CellFormats/formatSummary"
import { eventBus } from "../../../../modules/EventBus"
import { highlightSettingsSessions } from "../settingsDrawer/settingsDrawerSessions"
import { useSettingsDrawerSession } from "../settingsDrawer/useSettingsDrawerSession"
import type { SettingsDismissMethod } from "../settingsDrawer/SettingsDrawerShell"
import {
  useNotebookActions,
  useNotebookMode,
  useNotebookSettings,
} from "../NotebookProvider"
import { signalUserEdit } from "../../../../utils/notebooks/notebookAIBridge"
import { EventType } from "../../../../modules/EventBus/types"
import type { ResultGridViewportStore } from "./resultGridViewportStore"
import { useResultTrendStore } from "./ResultTrendContext"
import {
  gridSettingsPatch,
  resolveHighlightConfig,
  sameGridSettings,
  type GridSettings,
} from "./highlightConfig"
import { flashDurationFor } from "./flashDuration"
import {
  columnRangeOf,
  duplicateRowCount,
  evaluateHighlights,
  useRe2Ready,
  usesPatterns,
  type HighlightConfig,
} from "../../../../components/ResultGrid/highlight"
import type { ColumnDefinition } from "../../../../utils/questdb/types"
import { useLocalStorage } from "../../../../providers/LocalStorageProvider"
import type { ColumnFormats } from "../../../../utils/formats/columnFormat"
import type { CellInteractions } from "../../../../store/notebook"
import type { ResultGridRow } from "../../../../components/ResultGrid"
import { pickLiteral, pickOf } from "../interactions/selection"
import { withNewVariables } from "../interactions/InteractionsEditor"
import { findVariable, normalizeVariables } from "../declareUtils"

type Props = {
  data: DqlQueryResult
  // Statement identity for the viewport store and the re-run action. The
  // column layout stays keyed by query text alone — duplicate statements
  // share identical columns.
  statementKey: string
  runToken: number
  isFocused: boolean
  bufferId: number
  cellId: string
  isRunning: boolean
  onReRun?: (statementKey: string) => void
  onYieldFocus: () => void
  viewportStore: ResultGridViewportStore
  highlightConfig: HighlightConfig | undefined
  newRowsExpired?: boolean
  // Every column any result of the cell has, for the rule pickers.
  cellColumns: ColumnDefinition[]
  refreshIntervalMs: number | undefined
  formats?: ColumnFormats
  interactions?: CellInteractions
}

const useInitialGridState = ({
  bufferId,
  cellId,
  data,
  statementKey,
  runToken,
  viewportStore,
}: Pick<
  Props,
  "bufferId" | "cellId" | "data" | "statementKey" | "runToken" | "viewportStore"
>) =>
  useMemo(() => {
    const queryKey = queryKeyFor(data.query)
    return {
      queryKey,
      columnLayout: loadNotebookColumnLayout(bufferId, cellId, queryKey),
      viewport: viewportStore.load(statementKey, runToken),
    }
  }, [bufferId, cellId, data.query, statementKey, runToken, viewportStore])

const ResultGridPanelInner: React.FC<Props> = ({
  data,
  statementKey,
  runToken,
  isFocused,
  bufferId,
  cellId,
  isRunning,
  onReRun,
  onYieldFocus,
  viewportStore,
  highlightConfig: savedHighlightConfig,
  newRowsExpired = false,
  cellColumns,
  refreshIntervalMs,
  formats,
  interactions,
}) => {
  const trackEvent = useNotebookTelemetry(cellId)
  const trackHighlightOpen = useCallback(
    () =>
      void trackEvent(ConsoleEvent.GRID_HIGHLIGHT_OPEN, { source: "notebook" }),
    [trackEvent],
  )

  const trackHighlightCancel = useCallback(
    (method: SettingsDismissMethod) =>
      void trackEvent(ConsoleEvent.GRID_HIGHLIGHT_CANCEL, {
        source: "notebook",
        method,
      }),
    [trackEvent],
  )

  const { queryKey, columnLayout, viewport } = useInitialGridState({
    bufferId,
    cellId,
    data,
    statementKey,
    runToken,
    viewportStore,
  })
  const { maxColumnWidth } = useLocalStorage()
  const { setCellSettings, setVariableValues, updateSettings, getVariables } =
    useNotebookActions()
  const previewing = useNotebookMode() === "preview"
  const trendStore = useResultTrendStore()
  // What the grid drawer edits; compared field by field, so a remount
  // keeps an open drawer and a change made elsewhere closes it.
  const savedGridSettings: GridSettings = useMemo(
    () => ({
      highlightConfig: savedHighlightConfig,
      formats,
      interactions,
    }),
    [savedHighlightConfig, formats, interactions],
  )
  const highlightDrawer = useSettingsDrawerSession({
    sessions: highlightSettingsSessions,
    cellId,
    config: savedGridSettings,
    sameConfig: sameGridSettings,
    openEvent: EventType.NOTEBOOK_CELL_OPEN_HIGHLIGHT_SETTINGS,
    onOpen: trackHighlightOpen,
    onCancel: trackHighlightCancel,
    changedWhileOpenMessage:
      "Grid settings were updated since last check. Reopen grid settings to edit.",
  })
  const [hasSelection, setHasSelection] = useState(false)
  const [pinnedCount, setPinnedCount] = useState(
    columnLayout?.pinnedColumns?.length ?? 0,
  )
  const gridRef = useRef<ResultGridHandle | null>(null)
  const registerColumnSizingFlush = useCallback(
    (flush: () => void) => registerNotebookColumnSizingFlush(bufferId, flush),
    [bufferId],
  )
  const highlightConfig = useMemo(
    () => resolveHighlightConfig(savedHighlightConfig, data),
    [savedHighlightConfig, data],
  )
  const dataSource = useMemo(
    () => inMemoryDataSource(data.columns, data.dataset, data.timestamp ?? -1),
    [data.columns, data.dataset, data.timestamp],
  )
  // The grid's statement, as a click reads it.
  const statements = useMemo(
    () => [{ columns: data.columns, rows: data.dataset }],
    [data.columns, data.dataset],
  )
  const cellAction = useMemo(() => {
    const click = interactions?.click
    if (!click) return undefined
    return (row: ResultGridRow, column: number) => {
      const literal = pickLiteral(pickOf(0, [0], column), click.column, [
        { columns: data.columns, rows: [row] },
      ])
      if (literal === undefined) return
      return {
        keepFocus:
          findVariable(getVariables(), click.variable)?.value !== literal,
        // The provider treats a repeated value as a request to refresh stale dependents.
        run: () => setVariableValues({ [click.variable]: literal }),
      }
    }
  }, [interactions, data.columns, getVariables, setVariableValues])
  const saveViewport = useCallback(
    (nextViewport: ResultGridViewport) =>
      viewportStore.save(statementKey, runToken, nextViewport),
    [viewportStore, statementKey, runToken],
  )
  // Captured when the cells state changed, before this render.
  const trend = trendStore.get(cellId, statementKey)
  const previous = trend?.result === data ? trend.previous : null
  const capturedAt = trend?.capturedAt ?? 0
  const revision = trend?.revision ?? 0
  const columnRange = useMemo(
    () => columnRangeOf(data.columns, data.dataset),
    [data],
  )
  const duplicateCountOf = useCallback(
    (identityColumns: string[]) =>
      duplicateRowCount(data.columns, data.dataset, identityColumns),
    [data],
  )
  // Pattern rules match nothing until RE2 has loaded, then evaluate again.
  const re2Ready = useRe2Ready(usesPatterns(highlightConfig))
  const evaluated = useMemo(
    () =>
      evaluateHighlights({
        columns: data.columns,
        dataset: data.dataset,
        config: highlightConfig,
        previous,
        newRowsExpired,
      }),
    [data, highlightConfig, previous, newRowsExpired, re2Ready],
  )
  // The row a click selected: its column holds the variable's value.
  const settings = useNotebookSettings()
  const variables = useMemo(
    () => normalizeVariables(settings.variables),
    [settings.variables],
  )
  const selectedValue = findVariable(
    variables,
    interactions?.click?.variable,
  )?.value
  // Only a bound click names the column its value comes from.
  const selectedColumn = interactions?.click?.column
  const selectedRows = useMemo(() => {
    if (selectedValue === undefined || selectedColumn === undefined) return
    return new Set(
      statements[0].rows.flatMap((_, i) =>
        pickLiteral(pickOf(0, [i]), selectedColumn, statements) ===
        selectedValue
          ? [i]
          : [],
      ),
    )
  }, [statements, selectedColumn, selectedValue])

  const defaultIdentity = useMemo(
    () => resolveHighlightConfig(undefined, data).identityColumns,
    [data],
  )

  const formatColumns = useMemo(() => {
    const activeTypes = new Map(
      data.columns.map((column) => [column.name, column]),
    )
    return cellColumns.map((column) => activeTypes.get(column.name) ?? column)
  }, [cellColumns, data.columns])

  const saveGridSettings = (save: GridSettingsSave) => {
    const { highlight, newVariables } = save
    const highlightChanged =
      JSON.stringify(highlight ?? null) !==
      JSON.stringify(savedHighlightConfig ?? null)
    if (highlightChanged && highlight && highlight.rules.length > 0)
      void trackEvent(ConsoleEvent.GRID_HIGHLIGHT_SAVE, {
        source: "notebook",
        ruleCount: highlight.rules.length,
        kinds: highlight.rules.map((rule) => rule.kind),
      })
    else if (highlightChanged && (savedHighlightConfig?.rules.length ?? 0) > 0)
      void trackEvent(ConsoleEvent.GRID_HIGHLIGHT_CLEAR, { source: "notebook" })
    // Only the fields the save changed; one that changed none writes nothing.
    const patch = gridSettingsPatch(savedGridSettings, save)
    if (newVariables.length > 0 || Object.keys(patch).length > 0)
      signalUserEdit(bufferId)
    if (newVariables.length > 0)
      updateSettings({
        variables: withNewVariables(
          normalizeVariables(getVariables()),
          newVariables,
        ),
      })
    if (Object.keys(patch).length > 0) setCellSettings(cellId, patch)
    highlightDrawer.close()
  }

  const formatColumn = useCallback(
    (column: string) =>
      eventBus.publish(EventType.NOTEBOOK_CELL_OPEN_HIGHLIGHT_SETTINGS, {
        cellId,
        mode: "open",
        focus: { section: "formats", column },
      }),
    [cellId],
  )
  const samples = useMemo(
    () =>
      columnsAndSamplesOf([{ columns: data.columns, rows: data.dataset }])
        .samples,
    [data],
  )

  return (
    <>
      {!previewing && (
        <ResultActionsBar
          cellId={cellId}
          data={data}
          gridRef={gridRef}
          isFrozen={pinnedCount > 0}
          hasSelection={hasSelection}
          isRunning={isRunning}
          onReRun={onReRun && (() => onReRun(statementKey))}
        />
      )}
      <ResultGrid
        ref={gridRef}
        dataSource={dataSource}
        maxColumnWidth={maxColumnWidth}
        columnFormats={formats}
        onFormatColumn={formatColumn}
        cellAction={cellAction}
        runToken={runToken}
        rowIdentityColumns={highlightConfig.identityColumns}
        selectedRows={selectedRows}
        cellHighlights={evaluated.lookup}
        flashParity={revision % 2 === 0 ? 0 : 1}
        // A flash is timed from the result's landing: a result read back from
        // storage, or a remounted live view, never replays it.
        flashStartedAt={capturedAt}
        flashDurationMs={flashDurationFor(refreshIntervalMs)}
        isFocused={isFocused}
        lockColumnLayout={previewing}
        initialColumnSizing={columnLayout?.columnSizing}
        registerColumnSizingFlush={registerColumnSizingFlush}
        initialColumnOrder={columnLayout?.columnOrder}
        initialPinnedColumns={columnLayout?.pinnedColumns}
        initialViewport={viewport ?? undefined}
        onViewportSave={saveViewport}
        onColumnSizingCommit={(sizing) =>
          saveNotebookColumnLayout(bufferId, cellId, queryKey, {
            columnSizing: sizing,
          })
        }
        onColumnOrderCommit={(order) =>
          saveNotebookColumnLayout(bufferId, cellId, queryKey, {
            columnOrder: order,
          })
        }
        onPinnedColumnsCommit={(pinned) => {
          saveNotebookColumnLayout(bufferId, cellId, queryKey, {
            pinnedColumns: pinned,
          })
          setPinnedCount(pinned.length)
        }}
        onResetLayout={() =>
          removeNotebookColumnLayout(bufferId, cellId, queryKey)
        }
        onSelectionChange={setHasSelection}
        onYieldFocus={onYieldFocus}
        onCellCopy={() =>
          void trackEvent(ConsoleEvent.GRID_CELL_COPY, { source: "notebook" })
        }
        onColumnCopy={() =>
          void trackEvent(ConsoleEvent.GRID_COLUMN_COPY, {
            source: "notebook",
          })
        }
      />
      {!previewing && (
        <HighlightSettingsDrawer
          key={highlightDrawer.generation}
          open={highlightDrawer.open}
          appearInPlace={highlightDrawer.appearInPlace}
          initialDraft={highlightDrawer.initialDraft}
          onDraftChange={highlightDrawer.keepDraft}
          columns={cellColumns}
          formatColumns={formatColumns}
          columnRange={columnRange}
          config={highlightConfig}
          formats={formats}
          interactions={interactions}
          variables={variables}
          samples={samples}
          focus={highlightDrawer.request?.focus}
          defaultIdentity={defaultIdentity}
          savedConfig={savedHighlightConfig}
          duplicateCountOf={duplicateCountOf}
          onSave={saveGridSettings}
          onCancel={highlightDrawer.cancel}
        />
      )}
    </>
  )
}

export const ResultGridPanel = React.memo(ResultGridPanelInner)
