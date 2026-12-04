import React, { useCallback, useMemo, useRef, useState } from "react"
import { queryKeyFor } from "../queryKey"
import {
  ResultGrid,
  inMemoryDataSource,
  type ResultGridHandle,
  type ResultGridViewport,
} from "../../../../components/ResultGrid"
import type { DqlQueryResult } from "../../../../store/notebook"
import { trackEvent } from "../../../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../../modules/ConsoleEventTracker/events"
import {
  loadNotebookColumnLayout,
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
import { useNotebookActions, useNotebookSettings } from "../NotebookProvider"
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
import type { CellInteractions, GridMode } from "../../../../store/notebook"
import type { ResultGridRow } from "../../../../components/ResultGrid"
import type { CellHighlight } from "../../../../components/ResultGrid/highlight/types"
import { pickLiteral, pickOf } from "../interactions/selection"
import { useLiveRows } from "./liveRows"
import { withNewVariables } from "../interactions/InteractionsEditor"
import { findVariable, normalizeVariables } from "../declareUtils"

const SELECTED_ROW_HIGHLIGHT: CellHighlight = {
  color: "dataSeries9",
  display: "always",
}

const NEW_ROW_HIGHLIGHT: CellHighlight = {
  color: "dataSeries2",
  display: "temporary",
}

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
  onReRun: (statementKey: string) => void
  onYieldFocus: () => void
  viewportStore: ResultGridViewportStore
  highlightConfig: HighlightConfig | undefined
  // Every column any result of the cell has, for the rule pickers.
  cellColumns: ColumnDefinition[]
  refreshIntervalMs: number | undefined
  formats?: ColumnFormats
  gridMode?: GridMode
  interactions?: CellInteractions
}

const trackHighlightOpen = () =>
  void trackEvent(ConsoleEvent.GRID_HIGHLIGHT_OPEN, { source: "notebook" })

const trackHighlightCancel = (method: SettingsDismissMethod) =>
  void trackEvent(ConsoleEvent.GRID_HIGHLIGHT_CANCEL, {
    source: "notebook",
    method,
  })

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
  data: rawData,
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
  cellColumns,
  refreshIntervalMs,
  formats,
  gridMode,
  interactions,
}) => {
  const { queryKey, columnLayout, viewport } = useInitialGridState({
    bufferId,
    cellId,
    data: rawData,
    statementKey,
    runToken,
    viewportStore,
  })
  const { maxColumnWidth } = useLocalStorage()
  const { setCellSettings, setVariableValues, updateSettings, getVariables } =
    useNotebookActions()
  const trendStore = useResultTrendStore()
  // What the grid drawer edits; compared field by field, so a remount
  // keeps an open drawer and a change made elsewhere closes it.
  const savedGridSettings: GridSettings = useMemo(
    () => ({
      highlightConfig: savedHighlightConfig,
      formats,
      gridMode,
      interactions,
    }),
    [savedHighlightConfig, formats, gridMode, interactions],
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
  const highlightConfig = useMemo(
    () => resolveHighlightConfig(savedHighlightConfig, rawData),
    [savedHighlightConfig, rawData],
  )
  // Live grid modes reorder rows by identity, and mark rows that are new.
  const {
    data,
    isNew,
    duplicateCount,
    at: liveAt,
    revision: liveRevision,
  } = useLiveRows(
    rawData,
    highlightConfig.identityColumns,
    gridMode,
    gridMode === "stable"
      ? viewportStore.liveRows(statementKey, runToken)
      : undefined,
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
  // A cell activation picks its row of the statement, drawn from the
  // clicked column.
  const onCellActivate = useMemo(() => {
    const click = interactions?.click
    if (!click) return undefined
    return (row: ResultGridRow, column: number) => {
      const index = statements[0].rows.indexOf(row)
      if (index < 0) return
      const literal = pickLiteral(
        pickOf(0, [index], column),
        click.column,
        statements,
      )
      if (literal !== undefined)
        setVariableValues({ [click.variable]: literal })
    }
  }, [interactions, statements, setVariableValues])
  const saveViewport = useCallback(
    (nextViewport: ResultGridViewport) =>
      viewportStore.save(statementKey, runToken, nextViewport),
    [viewportStore, statementKey, runToken],
  )
  // Captured when the cells state changed, before this render.
  const trend = trendStore.get(cellId, statementKey)
  const previous = trend?.result === rawData ? trend.previous : null
  const capturedAt = trend?.capturedAt ?? 0
  const revision = trend?.revision ?? 0
  const columnRange = useMemo(
    () => columnRangeOf(data.columns, data.dataset),
    [data],
  )
  const duplicateCountOf = useCallback(
    (identityColumns: string[]) => {
      const current = highlightConfig.identityColumns
      if (
        duplicateCount !== null &&
        identityColumns.length === current.length &&
        identityColumns.every((column, i) => column === current[i])
      )
        return duplicateCount
      return duplicateRowCount(data.columns, data.dataset, identityColumns)
    },
    [data, duplicateCount, highlightConfig.identityColumns],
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
      }),
    [data, highlightConfig, previous, re2Ready],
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
  const isSelected = useMemo(() => {
    if (selectedValue === undefined || selectedColumn === undefined) return null
    const rows = new Set(
      statements[0].rows.flatMap((_, i) =>
        pickLiteral(pickOf(0, [i]), selectedColumn, statements) ===
        selectedValue
          ? [i]
          : [],
      ),
    )
    return rows.size > 0 ? (row: number) => rows.has(row) : null
  }, [statements, selectedColumn, selectedValue])
  const highlights = useMemo(
    () =>
      isNew || isSelected
        ? {
            ...evaluated,
            lookup: {
              ...evaluated.lookup,
              row: (row: number) =>
                (isSelected?.(row) ? SELECTED_ROW_HIGHLIGHT : undefined) ??
                evaluated.lookup.row(row) ??
                (isNew?.(row) ? NEW_ROW_HIGHLIGHT : undefined),
            },
          }
        : evaluated,
    [evaluated, isNew, isSelected],
  )

  const defaultIdentity = useMemo(
    () => resolveHighlightConfig(undefined, rawData).identityColumns,
    [rawData],
  )

  const formatColumns = useMemo(() => {
    const activeTypes = new Map(
      rawData.columns.map((column) => [column.name, column]),
    )
    return cellColumns.map((column) => activeTypes.get(column.name) ?? column)
  }, [cellColumns, rawData.columns])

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
  const openLiveUpdates = useCallback(
    () =>
      eventBus.publish(EventType.NOTEBOOK_CELL_OPEN_HIGHLIGHT_SETTINGS, {
        cellId,
        mode: "open",
        focus: { section: "highlights" },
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
      <ResultActionsBar
        data={data}
        gridRef={gridRef}
        isFrozen={pinnedCount > 0}
        hasSelection={hasSelection}
        isRunning={isRunning}
        onReRun={() => onReRun(statementKey)}
        gridMode={gridMode}
        liveInactive={gridMode !== undefined && duplicateCount === null}
        liveDuplicateKeys={gridMode === "stream" && (duplicateCount ?? 0) > 0}
        onOpenLiveUpdates={openLiveUpdates}
      />
      <ResultGrid
        ref={gridRef}
        dataSource={dataSource}
        maxColumnWidth={maxColumnWidth}
        columnFormats={formats}
        onFormatColumn={formatColumn}
        onCellActivate={onCellActivate}
        runToken={runToken}
        cellHighlights={highlights.lookup}
        flashParity={(liveRevision || revision) % 2 === 0 ? 0 : 1}
        // A flash is timed from the result's landing: a result read back from
        // storage, or a remounted live view, never replays it.
        flashStartedAt={trend ? capturedAt : liveAt}
        flashDurationMs={flashDurationFor(refreshIntervalMs)}
        isFocused={isFocused}
        initialColumnSizing={columnLayout?.columnSizing}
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
        gridMode={gridMode}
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
    </>
  )
}

export const ResultGridPanel = React.memo(ResultGridPanelInner)
