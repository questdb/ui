import {
  useNotebookVariableUpdates,
  type OtherNotebooksChange,
} from "./variables/useNotebookVariableUpdates"
import { authSessionState } from "../../../modules/OAuth2/authSessionState"
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useDispatch } from "react-redux"
import { Dexie } from "dexie"
import { toast } from "../../../components/Toast"
import { Text } from "../../../components"
import { actions as storeActions } from "../../../store"
import { NotificationType } from "../../../store/Query/types"
import type { MutableRefObject } from "react"
import {
  discardTransferSnapshot,
  hasTransferSnapshot,
  newerTransferSnapshot,
  peekTransferSnapshot,
  takeTransferSnapshot,
} from "../../../utils/notebooks/notebookTransferState"
import { useEditor } from "../../../providers/EditorProvider"
import { QuestContext } from "../../../providers/QuestProvider"
import type {
  CellPaneView,
  CellResult,
  DeclareEntry,
  NotebookCell,
  NotebookMode,
  NotebookVariable,
  TimeRange,
  NotebookViewState,
  NotebookSettings,
  CellMode,
  CellType,
} from "../../../store/notebook"
import { captureExecution } from "./variables/captureExecution"
import type { VariableErrors, VariableStep } from "./variables/prepareVariables"
import type { VariableApplyBaseline } from "./variables/variableApplyConflict"
import type { CellTime } from "./variables/cellTime"
import type { HighlightConfig } from "../../../components/ResultGrid/highlight"
import { useCellsStore, type CellSettingsPatch } from "./useCellsStore"
import { useCellExecution } from "./useCellExecution"
import type { DrawGateOutcome } from "./useCellExecution"
import { useNotebookPersistence } from "./useNotebookPersistence"
import {
  addCellTransition,
  arrangeCellsTransition,
  attachCellsTransition,
  createNotebookController,
  detachCellsTransition,
  duplicateCellTransition,
  getMountEpoch,
  moveCellDownTransition,
  moveCellUpTransition,
  pasteCellsTransition,
  registerController,
  setCellMaximizedTransition,
  setCellModeTransition,
  setCellPaneViewTransition,
  setFullscreenTransition,
  setNotebookModeTransition,
  unregisterController,
  type NotebookControllerActions,
  type NotebookTransitionResult,
  type PastedCell,
  type ViewParts,
} from "../../../utils/notebooks/notebookController"
import {
  type CellPlacement,
  type CellRunOutcome,
  cellPlacementsOf,
  clearCellAutoRefresh,
  countAutoRefreshOverrides,
  generateId,
} from "./notebookUtils"
import {
  clearNotebookUndoHistory,
  isCellHeldByUndo,
  recordUndoEntry,
} from "./undo/notebookUndoHistory"
import { stepUndoHistory, type HistoryStep } from "./undo/stepUndoHistory"
import type { Arrangement } from "./undo/cellArrangement"
import {
  recordArrangement,
  type ArrangeOptions,
} from "./undo/recordArrangement"
import { dismissUndoToast } from "./cellEditing/undoToast"
import {
  resultBottomHeightFor,
  discardCellResult,
  releaseCellResultPatch,
} from "./cellSizing"
import {
  runCancellationOf,
  runCancelReasonOf,
  type RunCancelReason,
} from "./runCancellation"
import { requestCellRun } from "./requestCellRun"
import {
  snapshotResultsMatchQueries,
  statementKeysFor,
} from "./statementIdentity"
import type { RunCellGate } from "../../../utils/tools/permissions"
import {
  emitUserAction,
  signalUserEdit,
} from "../../../utils/notebooks/notebookAIBridge"
import {
  notebookRunOutcome,
  trackNotebookExecution,
  type NotebookExecutionOutcome,
} from "../../../modules/ConsoleEventTracker/notebookExecutionEvents"
import { trackEvent } from "../../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../modules/ConsoleEventTracker/events"
import { getQueriesFromText } from "../Monaco/utils"
import { silently } from "../../../utils/notebooks/notebookToolError"
import {
  dropSnapshotsAfterPersist,
  droppedSnapshotCellIds,
  persistFailure,
} from "../../../utils/notebooks/notebookSnapshotCleanup"
import type { AutoRefresh } from "../../../store/notebook"
import {
  copyNotebookSnapshots,
  deleteCellSnapshot,
  loadCellSnapshot,
  loadSnapshotCellIds,
  pinNotebookSnapshots,
  pruneToRecentNotebooks,
} from "../../../store/notebookResults"
import { notebookOptionsOwner } from "../../../store/notebookOptions"
import {
  flushNotebookColumnSizing,
  listNotebookCellLayoutIds,
  removeNotebookCellLayouts,
} from "./notebookColumnLayoutStore"
import { persistCellSnapshot } from "./persistCellSnapshot"
import { useImportRunsOnOpen } from "./useImportRunsOnOpen"
import type { QueryKey } from "../../../store/Query/types"
import { buildDeclareEntries } from "./variables/declareEntries"
import { isQueryList } from "./variables/options/fetchVariableOptions"
import { requiredVariableNames } from "./variables/references"
import { useGlobalVariablesActions } from "./variables/globals/GlobalVariablesProvider"
import {
  useVariableOptions,
  showVariableUpdateError,
  type VariableOptionsByName,
} from "./variables/useVariableOptions"
import { variableSettingsOf } from "./variables/storedVariables"
import { createBindingKeys } from "./declareUtils"
import {
  CellRefreshProvider,
  useCellRefreshEngine,
} from "./cellRefresh/CellRefreshContext"
import type {
  CellRefreshDeps,
  CellRefreshEngine,
} from "./cellRefresh/cellRefreshEngine"
import {
  CellVirtualizationProvider,
  createVirtualizationEngine,
} from "./cellVirtualization/CellVirtualizationContext"
import {
  clearChartZoom,
  clearNotebookChartZooms,
} from "./cellVirtualization/chartZoomStore"
import { clearChartLegends } from "./cellVirtualization/chartLegendStore"
import { clearSettingsDrawerSessions } from "./settingsDrawer/settingsDrawerSessions"
import { createResultTrendStore } from "./result-table/resultTrendStore"
import { captureResultTrends } from "./result-table/resultTrendCapture"
import { NotebookViewportScope } from "./result-table/CellViewportScope"
import { ResultTrendProvider } from "./result-table/ResultTrendContext"
import type { CellVirtualizationEngine } from "./cellVirtualization/cellVirtualizationEngine"
import {
  CellResultHydrationEngine,
  hasRunMarker,
} from "./resultHydration/cellResultHydration"
import { CellResultHydrationProvider } from "./resultHydration/CellResultHydrationContext"
import { resetChartEntryAnimation } from "./CellChart/chartEntryAnimation"
import { sameCellTimes, withCellTime } from "./variables/cellTime"
import { sameTimeRange } from "./variables/timeRange"
import { SharedSqlConfirmationDialog } from "../SharedSqlConfirmationDialog"
import { type SharedSqlConfirmation, validateSharedSql } from "../sharedSql"
import { statementRequestLimiter } from "../../../utils/questdb/requestLimiter"
import { formatScriptRunSummary } from "../QueryResult"

// Cell state, variable state and actions live in SEPARATE contexts: a cell
// edit never re-renders variable-only consumers (pickers, dialog, time range),
// and action-only consumers never re-render at all (the actions value is
// ref-stable for life).

type BatchProgress = {
  cellIds: readonly string[]
  // -1 queues every cell before execution; null means the cells run in parallel.
  index: number | null
  label?: string
  stopping: boolean
}

const BATCH_SUMMARY_DURATION_MS = 3000
const SQL_EDIT_DIGEST_DEBOUNCE_MS = 500

export type NotebookCellsState = {
  cells: NotebookCell[]
  focusedCellId: string | null
  maximizedCellId: string | null
  notebookMode: NotebookMode
  fullscreen: boolean
  runningCellIds: Set<string>
  firstRunCellIds: Set<string>
  batchRun: BatchProgress | null
  batchSummary: string | null
}

export type NotebookVariablesState = {
  settings: NotebookSettings
  listOptions: VariableOptionsByName
  variableErrors: VariableErrors
  variablesPending: boolean
}

export type NotebookActions = {
  getVariables: () => NotebookVariable[] | undefined
  getDeclareEntries: () => DeclareEntry[]
  getCellDeclareEntries: (cellId: string) => DeclareEntry[]
  getSettings: () => NotebookSettings
  // Variables and the time range have their own actions, which validate and
  // queue the change.
  updateSettings: (
    updates: Partial<Omit<NotebookSettings, "variables" | "timeRange">>,
  ) => void
  setTimeRange: (
    range: TimeRange | null,
    signal?: AbortSignal,
    onStep?: (step: VariableStep) => void,
  ) => Promise<void>
  applyVariables: (
    variables: NotebookVariable[],
    globals: NotebookVariable[],
    baseline: VariableApplyBaseline,
    signal: AbortSignal,
    onStep: (step: VariableStep) => void,
    otherNotebooks?: OtherNotebooksChange,
  ) => Promise<void>
  // Resolves with whether the change was applied.
  updateVariable: (
    name: string,
    update: (variable: NotebookVariable) => NotebookVariable,
  ) => Promise<boolean>
  refreshVariableOptions: (name: string) => void
  addCell: (afterCellId?: string, value?: string, type?: CellType) => string
  deleteCell: (cellId: string) => void
  updateCell: (cellId: string, updates: Partial<NotebookCell>) => void
  scheduleSqlEditDigest: (cellId: string) => void
  moveCellUp: (cellId: string) => void
  moveCellDown: (cellId: string) => void
  arrange: (
    cellIds: string[],
    apply: () => void,
    options?: ArrangeOptions,
  ) => void
  duplicateCell: (cellId: string) => Promise<string>
  pasteCells: (afterCellId: string | undefined, cells: PastedCell[]) => string[]
  undo: () => HistoryStep
  redo: () => HistoryStep
  canEditStructure: () => boolean
  runCell: (
    cellId: string,
    sql?: string,
    signal?: AbortSignal,
    expectFullValue?: boolean,
    gate?: RunCellGate,
  ) => Promise<CellRunOutcome>
  runCellFromEdit: (cellId: string, sql?: string) => Promise<CellRunOutcome>
  validateForDraw: (cellId: string) => Promise<DrawGateOutcome>
  reRunResultAt: (cellId: string, index: number) => Promise<boolean>
  cancelCell: (cellId: string) => void
  stopBatchRun: () => void
  cancelQuery: (cellId: string, index: number) => void
  setActiveStatement: (cellId: string, statementKey: string) => void
  setCellMode: (cellId: string, mode: CellMode) => void
  clearCellResult: (cellId: string) => void
  // Sets the given fields and removes those passed as undefined, in one
  // update: a settings drawer's save.
  setCellSettings: (cellId: string, patch: CellSettingsPatch) => void
  setCellHighlightConfig: (
    cellId: string,
    config: HighlightConfig | null,
  ) => void
  setCellRefresh: (cellId: string, value: AutoRefresh | undefined) => void
  resetAutoRefreshOverrides: () => void
  refreshAllCells: () => { refreshed: number; skippedWrites: number }
  // Sets variables to the SQL values a click picked: in the notebook, else in
  // the globals, else as new notebook variables. Refreshes the read cells that
  // use them.
  setVariableValues: (values: Record<string, string>) => void
  // Declares the variables a settings drawer created.
  declareVariables: (created: DeclareEntry[]) => void
  setCellTime: (cellId: string, time: CellTime) => void
  setCellPaneView: (cellId: string, view: CellPaneView) => void
  setFocusedCell: (cellId: string | null) => void
  setMaximizedCellId: (cellId: string | null) => void
  getMaximizedCellId: () => string | null
  setNotebookMode: (notebookMode: NotebookMode) => boolean
  setFullscreen: (fullscreen: boolean) => void
  getCellsSnapshot: () => NotebookCell[]
}

type LiveNotebookActions = NotebookActions & NotebookControllerActions

type ActionMap = Record<string, (...args: never[]) => unknown>

const NOOP_ACTIONS: NotebookActions = {
  getVariables: () => undefined,
  getDeclareEntries: () => [],
  getCellDeclareEntries: () => [],
  getSettings: () => ({}),
  updateSettings: () => undefined,
  setTimeRange: () => Promise.resolve(),
  applyVariables: () => Promise.resolve(),
  updateVariable: () => Promise.resolve(false),
  refreshVariableOptions: () => undefined,
  addCell: () => "",
  deleteCell: () => undefined,
  updateCell: () => undefined,
  scheduleSqlEditDigest: () => undefined,
  moveCellUp: () => undefined,
  moveCellDown: () => undefined,
  arrange: (_cellIds, apply) => apply(),
  duplicateCell: () => Promise.resolve(""),
  pasteCells: () => [],
  undo: () => ({ kind: "empty" }),
  redo: () => ({ kind: "empty" }),
  canEditStructure: () => false,
  runCell: () => Promise.resolve({ ok: false, superseded: false }),
  runCellFromEdit: () => Promise.resolve({ ok: false, superseded: false }),
  validateForDraw: () => Promise.resolve({ granted: false }),
  reRunResultAt: () => Promise.resolve(false),
  cancelCell: () => undefined,
  stopBatchRun: () => undefined,
  cancelQuery: () => undefined,
  setActiveStatement: () => undefined,
  setCellMode: () => undefined,
  clearCellResult: () => undefined,
  setCellSettings: () => undefined,
  setCellHighlightConfig: () => undefined,
  setCellRefresh: () => undefined,
  resetAutoRefreshOverrides: () => undefined,
  refreshAllCells: () => ({ refreshed: 0, skippedWrites: 0 }),
  setVariableValues: () => undefined,
  declareVariables: () => undefined,
  setCellTime: () => undefined,
  setCellPaneView: () => undefined,
  setFocusedCell: () => undefined,
  setMaximizedCellId: () => undefined,
  getMaximizedCellId: () => null,
  setNotebookMode: () => false,
  setFullscreen: () => undefined,
  getCellsSnapshot: () => [],
}

const EMPTY_DOCUMENT: Omit<ViewParts, "cells"> = {
  settings: {},
  maximizedCellId: null,
  focusedCellId: null,
  notebookMode: "edit",
  fullscreen: false,
}

const NOOP_LIVE_ACTIONS: LiveNotebookActions = {
  ...NOOP_ACTIONS,
  readDocument: () => EMPTY_DOCUMENT,
  readRefreshState: () => new Map(),
  readResultStatus: () => "unrequested",
  noteResultMissing: () => undefined,
  flushChartSnapshots: () => Promise.resolve(),
  settleVariableOptions: () => Promise.resolve([]),
  applyTransition: (run) =>
    Promise.resolve(run({ ...EMPTY_DOCUMENT, cells: [] }).result),
}

const NOTEBOOK_ACTION_KEYS = Object.keys(NOOP_ACTIONS) as Array<
  keyof NotebookActions
>

const createStableActionProxy = <T extends ActionMap, K extends keyof T>(
  ref: MutableRefObject<T>,
  keys: K[],
): Pick<T, K> =>
  Object.fromEntries(
    keys.map((key) => [
      key,
      (...args: Parameters<T[K]>) => ref.current[key](...args),
    ]),
  ) as Pick<T, K>

const EMPTY_CELLS_STATE: NotebookCellsState = {
  cells: [],
  focusedCellId: null,
  maximizedCellId: null,
  notebookMode: "edit",
  fullscreen: false,
  runningCellIds: new Set(),
  firstRunCellIds: new Set(),
  batchRun: null,
  batchSummary: null,
}

const EMPTY_VARIABLES_STATE: NotebookVariablesState = {
  settings: {},
  listOptions: {},
  variableErrors: {},
  variablesPending: false,
}

const createNotebookQueryKey = (
  bufferId: number,
  cellId: string,
  runId: number,
): QueryKey => `notebook:${bufferId}:${cellId}:run-${runId}@0-0` as QueryKey

// The query log entry of the notebook's script runs, one key per notebook.
const createBatchSummaryQueryKey = (bufferId: number): QueryKey =>
  `notebook:${bufferId}:script-summary@0-0` as QueryKey

const createNotebookScopeKey = (bufferId: number, cellId: string): string =>
  `notebook:${bufferId}:${cellId}`

const NotebookCellsStateContext =
  createContext<NotebookCellsState>(EMPTY_CELLS_STATE)
const NotebookVariablesStateContext = createContext<NotebookVariablesState>(
  EMPTY_VARIABLES_STATE,
)
// The settings alone, for components inside a cell: they must not re-render
// whenever any cell's text or result, or a variable's loading state, changes.
const NotebookSettingsContext = createContext<NotebookSettings>(
  EMPTY_VARIABLES_STATE.settings,
)
const NotebookActionsContext = createContext<NotebookActions>(NOOP_ACTIONS)
const NotebookBufferIdContext = createContext<number>(0)
const NotebookPreviewContext = createContext<boolean>(false)
// Separate from the state so a cell reads its mode without re-rendering on
// every notebook change.
const NotebookModeContext = createContext<NotebookMode>("edit")

export const useNotebookCellsState = () => useContext(NotebookCellsStateContext)
export const useNotebookVariablesState = () =>
  useContext(NotebookVariablesStateContext)
export const useNotebookSettings = () => useContext(NotebookSettingsContext)
export const useNotebookActions = () => useContext(NotebookActionsContext)
export const useNotebookBufferId = () => useContext(NotebookBufferIdContext)
// An archived notebook shown as a preview is never saved, so the cell edit
// actions (shortcuts, menu items, Paste Cell) stay off in it.
export const useNotebookPreview = () => useContext(NotebookPreviewContext)
export const useNotebookMode = () => useContext(NotebookModeContext)
// The user's cell list commands (delete, cut, paste, duplicate, copy cell,
// undo and redo) act only in Edit: Preview presents the notebook, and an
// archived notebook's preview is never saved. The actions read it live
// (canEditStructure), so one that waited checks the mode it would write in.
export const useCanEditStructure = () => {
  const preview = useNotebookPreview()
  const notebookMode = useNotebookMode()
  return !preview && notebookMode === "edit"
}

export const NotebookProvider: React.FC<{
  initialState: NotebookViewState
  bufferId: number
  preview?: boolean
  children: React.ReactNode
}> = ({ initialState, bufferId, preview = false, children }) => {
  const {
    updateBuffer,
    takeNotebookBatch,
    notebookBatchQueued,
    setTabsDisabled,
    runImportedNotebookCells,
  } = useEditor()
  const { quest, questExecution } = useContext(QuestContext)
  const globals = useGlobalVariablesActions()
  const dispatch = useDispatch()
  const batchExecutionRef = useRef<{
    controller: AbortController
    cellIds: ReadonlySet<string>
    activeCellIds: Set<string>
  } | null>(null)
  const [batchRun, setBatchRun] = useState<BatchProgress | null>(null)
  const [batchSummary, setBatchSummary] = useState<string | null>(null)
  const [sharedConfirmation, setSharedConfirmation] = useState<
    (SharedSqlConfirmation & { respond: (approved: boolean) => void }) | null
  >(null)

  const [focusedCellId, setFocusedCellState] = useState<string | null>(
    initialState.focusedCellId ?? null,
  )
  const [maximizedCellId, setMaximizedCellIdState] = useState<string | null>(
    () =>
      initialState.maximizedCellId &&
      initialState.cells.some((c) => c.id === initialState.maximizedCellId)
        ? initialState.maximizedCellId
        : null,
  )
  const [settings, setSettingsState] = useState<NotebookSettings>(
    initialState.settings ?? {},
  )
  // A closed tab shows its SQL, so it opens in Edit and never in Fullscreen.
  const [notebookMode, setNotebookModeState] = useState<NotebookMode>(
    preview ? "edit" : (initialState.notebookMode ?? "edit"),
  )
  const [fullscreen, setFullscreenState] = useState(
    !preview && (initialState.fullscreen ?? false),
  )

  const focusedCellIdRef = useRef(focusedCellId)
  const maximizedCellIdRef = useRef(maximizedCellId)
  const settingsRef = useRef(settings)
  const savedVariablesRef = useRef(variableSettingsOf(settings))
  const notebookModeRef = useRef(notebookMode)
  const fullscreenRef = useRef(fullscreen)
  // The variable values a statement would read now, and the ones a result
  // was read with: the refresh engine compares the two.
  const bindingKeys = useMemo(() => createBindingKeys(), [])
  const activeCellQueryKeysRef = useRef<Map<string, QueryKey>>(new Map())
  const notebookRunIdRef = useRef(0)
  const liveActionsRef = useRef<LiveNotebookActions>(NOOP_LIVE_ACTIONS)

  const cellRefreshEngineRef = useRef<CellRefreshEngine | null>(null)

  const getSettings = useCallback(() => settingsRef.current, [])
  // A pick re-reads the cells that use the variables it changed; any other
  // change (Apply in the Variables dialog, an agent) keeps the rows on screen.
  const onVariablesAdopted = useCallback(
    (_names: string[], selection: boolean) =>
      cellRefreshEngineRef.current?.variablesChanged(!selection),
    [],
  )
  const {
    listOptions,
    listOptionsRef,
    errors: variableErrors,
    pending: variablesPending,
    apply: applyVariableChanges,
    getErrors: getVariableErrors,
    getBlockingErrors: getBlockingVariableErrors,
    isLoaded: areVariablesLoaded,
    refetchWithDependents: refetchVariableOptionsWithDependents,
    load: loadVariableOptions,
    refetchChanged: refetchChangedVariableOptions,
    settle: settleVariableOptions,
    pendingFor: pendingVariableChanges,
  } = useVariableOptions({
    quest,
    owner: notebookOptionsOwner(bufferId),
    getSettings,
    getPrefixEntries: globals.getDeclareEntries,
    getPrefixErrors: globals.getBlockingErrors,
    waitForPrefix: globals.settle,
    onAdopted: onVariablesAdopted,
  })

  const getDeclareEntries = useCallback(() => {
    const errors = getBlockingVariableErrors()
    return buildDeclareEntries(
      {
        ...settingsRef.current,
        variables: settingsRef.current.variables?.filter(
          ({ name }) => !errors[name],
        ),
      },
      listOptionsRef.current,
      globals.getDeclareEntries(),
    )
  }, [globals, listOptionsRef, getBlockingVariableErrors])

  useEffect(() => {
    void loadVariableOptions()
  }, [bufferId, loadVariableOptions])

  // One digest event per cell per typing burst, even if switching to Preview
  // replaces the editor before the burst settles.
  const sqlEditDigestTimersRef = useRef(new Map<string, number>())
  const cancelSqlEditDigest = useCallback((cellId: string) => {
    const timers = sqlEditDigestTimersRef.current
    const timer = timers.get(cellId)
    if (timer === undefined) return
    window.clearTimeout(timer)
    timers.delete(cellId)
  }, [])
  const scheduleSqlEditDigest = useCallback(
    (cellId: string) => {
      cancelSqlEditDigest(cellId)
      const timers = sqlEditDigestTimersRef.current
      const timer = window.setTimeout(() => {
        timers.delete(cellId)
        emitUserAction({ kind: "user_updated_cell", bufferId, cellId })
      }, SQL_EDIT_DIGEST_DEBOUNCE_MS)
      timers.set(cellId, timer)
    },
    [bufferId, cancelSqlEditDigest],
  )
  useLayoutEffect(() => {
    const timers = sqlEditDigestTimersRef.current
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer)
      timers.clear()
    }
  }, [bufferId])

  const readDocument = useCallback(
    (): Omit<ViewParts, "cells"> => ({
      settings: settingsRef.current,
      maximizedCellId: maximizedCellIdRef.current,
      focusedCellId: focusedCellIdRef.current,
      notebookMode: notebookModeRef.current,
      fullscreen: fullscreenRef.current,
    }),
    [],
  )

  const {
    documentToStore,
    persistCells,
    persistImmediately,
    persistDebounced,
    persistInterruptedRun,
  } = useNotebookPersistence({
    bufferId,
    initialState,
    updateBuffer,
    readDocument,
    savedVariablesRef,
    preview,
    flushRefreshSnapshots: () => {
      void cellRefreshEngineRef.current
        ?.flushPendingSnapshots()
        .catch(() => undefined)
    },
  })

  // Baselines for "previous result" highlight rules live with the notebook,
  // so a cell remount (maximize, restore) keeps them.
  const resultTrendStore = useMemo(() => createResultTrendStore(), [])
  // Keep stable row ranks when the layout remounts a cell; scroll stays view-local.
  // Results the hydration engine read back from storage, so their flashes
  // are timed from the save and never replay.
  const restoredResults = useMemo(() => new WeakSet<CellResult>(), [])
  const captureTrends = useCallback(
    (prev: NotebookCell[], next: NotebookCell[]) =>
      captureResultTrends(resultTrendStore, restoredResults, prev, next),
    [resultTrendStore, restoredResults],
  )
  const store = useCellsStore({
    initialCells: initialState.cells,
    persistCells,
    onCellsChange: captureTrends,
  })

  const { hydrateCells, cellsRef } = store
  // Use the current persistence callback without restarting a running batch
  // when the editor provides a new updateBuffer.
  const updateCellsRef = useRef(store.updateCells)
  updateCellsRef.current = store.updateCells

  // The undo toast acts on this provider, so it goes when the notebook does.
  useEffect(() => () => dismissUndoToast(bufferId), [bufferId])

  const getCellDeclareEntries = useCallback(
    (cellId: string) =>
      withCellTime(
        getDeclareEntries(),
        settingsRef.current.timeRange,
        cellsRef.current.find((cell) => cell.id === cellId) ?? {},
      ),
    [getDeclareEntries, cellsRef],
  )

  // The variables the SQL needs, of the globals and the notebook.
  const requiredNames = useCallback(
    (sql: string) =>
      requiredVariableNames(sql, [
        ...globals.getVariables(),
        ...(settingsRef.current.variables ?? []),
      ]),
    [globals],
  )
  // Waits for the changes that can move a value the SQL reads. Others, such as
  // a slow list it does not use, do not hold it back.
  const whenValuesSettle = useCallback(
    async (sql: string) => {
      if (requiredNames(sql).size === 0) return
      await globals.whenDefined()
      for (;;) {
        const names = requiredNames(sql)
        const pending = [
          ...globals.pendingFor(names),
          ...pendingVariableChanges(names),
        ]
        if (pending.length === 0) return
        await Promise.allSettled(pending)
      }
    },
    [globals, pendingVariableChanges, requiredNames],
  )
  // Before the lists have loaded, the values of SQL that reads none are known.
  const areValuesKnown = useCallback(
    (sql: string) => {
      if (areVariablesLoaded()) return true
      const names = requiredNames(sql)
      if (names.size === 0) return true
      return (
        globals.isDefined() &&
        ![
          ...globals.getVariables(),
          ...(settingsRef.current.variables ?? []),
        ].some(
          (variable) =>
            isQueryList(variable) && names.has(variable.name.toLowerCase()),
        )
      )
    },
    [areVariablesLoaded, globals, requiredNames],
  )

  const captureFor = useCallback(
    (sql: string, read: () => DeclareEntry[], signal?: AbortSignal) =>
      captureExecution(quest, () => whenValuesSettle(sql), read, signal),
    [quest, whenValuesSettle],
  )
  const captureVariableExecution = useCallback<
    CellRefreshDeps["captureExecution"]
  >(
    (cellId, sql, signal, onCapture) =>
      captureFor(
        sql,
        () => {
          const entries = getCellDeclareEntries(cellId)
          onCapture?.((statement) => bindingKeys.current(statement, entries))
          return entries
        },
        signal,
      ),
    [bindingKeys, captureFor, getCellDeclareEntries],
  )
  useEffect(() => {
    const unpin = pinNotebookSnapshots(bufferId)
    void pruneToRecentNotebooks()
    return unpin
  }, [bufferId])

  // Results hydrate per cell on scroll approach and release back to
  // IndexedDB-only when the cell leaves the retain band. The virtualization
  // engine drives both directions; the refs break the construction cycles.
  // A refreshing cell never releases: its visible frame is the refresh
  // round's swap target.
  const virtualizationEngineRef = useRef<CellVirtualizationEngine | null>(null)
  const resultHydration = useMemo(
    () =>
      new CellResultHydrationEngine({
        loadSnapshot: async (cellId) => {
          const staged = peekTransferSnapshot(bufferId, cellId)
          if (!staged) return loadCellSnapshot(bufferId, cellId)
          const saved = await loadCellSnapshot(bufferId, cellId).catch(
            () => undefined,
          )
          // The staged frame is released once the disk has (or had) its copy:
          // until its write lands, a later hydration of this cell (a remount,
          // or a release and re-request) still finds it instead of marking it
          // missing. After that, a snapshot deleted since stays deleted.
          if (saved || staged.written) {
            takeTransferSnapshot(bufferId, cellId)
            if (!saved) return undefined
          }
          return newerTransferSnapshot(staged.snapshot, saved)
        },
        rewriteSnapshot: (snapshot) => persistCellSnapshot(snapshot),
        deleteSnapshot: (cellId) => deleteCellSnapshot(bufferId, cellId),
        getCell: (cellId) => cellsRef.current.find((c) => c.id === cellId),
        applyResult: (cellId, result) => {
          restoredResults.add(result)
          hydrateCells((prev) =>
            prev.map((c) =>
              c.id === cellId && c.result == null ? { ...c, result } : c,
            ),
          )
        },
        releaseResult: (cellId) => {
          hydrateCells((prev) =>
            prev.map((c) =>
              c.id === cellId ? { ...c, ...releaseCellResultPatch(c) } : c,
            ),
          )
        },
        canRelease: (cellId) =>
          (virtualizationEngineRef.current?.canReleaseData(cellId) ?? false) &&
          !(cellRefreshEngineRef.current?.isRefreshing(cellId) ?? false),
        seedRefreshState: (cellId, seed) =>
          cellRefreshEngineRef.current?.seedRefreshState(cellId, seed),
      }),
    [],
  )
  useEffect(() => () => resultHydration.destroy(), [])
  useEffect(() => {
    resultHydration.sync(store.cells)
  }, [store.cells])

  // Reconcile live cells against the persisted snapshot index and the column
  // layout store on mount:
  //   - snapshots and column layouts whose cell no longer exists (out-of-band
  //     divergence, e.g. an applied external state, or a user delete the undo
  //     history let go of with a reload) are deleted — index-only read,
  //     payloads untouched. The layouts are swept on their own, as a deleted
  //     cell can have a layout but no snapshot (e.g. its results were closed).
  //     A cell the undo history still holds keeps both.
  //   - a run-marked, resultless cell with no snapshot (e.g. a duplicate whose
  //     stale source snapshot was skipped) is marked missing now, so its
  //     reserved result pane collapses on mount instead of shimmering until it
  //     independently enters the hydration band.
  useEffect(() => {
    const isOrphan = (cellId: string) =>
      !cellsRef.current.some((c) => c.id === cellId) &&
      !isCellHeldByUndo(bufferId, cellId)
    listNotebookCellLayoutIds(bufferId)
      .filter(isOrphan)
      .forEach((cellId) => removeNotebookCellLayouts(bufferId, cellId))
    let cancelled = false
    loadSnapshotCellIds(bufferId)
      .then((snapshotCellIds) => {
        if (cancelled) return
        const snapshotIds = new Set(snapshotCellIds)
        const cells = cellsRef.current
        snapshotCellIds
          .filter(isOrphan)
          .forEach((cellId) => void deleteCellSnapshot(bufferId, cellId))
        cells
          .filter(
            (cell) =>
              cell.result == null &&
              hasRunMarker(cell) &&
              // A load in flight settles the cell itself; it may hold a
              // transferred frame whose disk write has not landed yet.
              resultHydration.statusOf(cell.id) !== "loading" &&
              !hasTransferSnapshot(bufferId, cell.id) &&
              !snapshotIds.has(cell.id),
          )
          .forEach((cell) => resultHydration.noteMissing(cell.id))
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [bufferId, cellsRef])

  const execution = useCellExecution({
    loadMissingLists: (sql) => loadMissingLists(requiredNames(sql)),
    captureExecution: captureVariableExecution,
    bufferId,
    cellsRef,
    updateCellResult: store.updateCellResult,
    updateCell: store.updateCell,
    updateCells: store.updateCells,
    setScriptSummary: store.setScriptSummary,
    onSnapshotPersisted: (cellId, results) =>
      resultHydration.notePersisted(cellId, results),
  })

  const setFocusedCell = useCallback(
    (cellId: string | null) => {
      if (focusedCellIdRef.current === cellId) return
      focusedCellIdRef.current = cellId
      setFocusedCellState(cellId)
      persistDebounced(store.cellsRef.current)
    },
    [persistDebounced, store.cellsRef],
  )

  const warnPersistFailure = useCallback(
    (error: unknown) =>
      console.warn(`notebook ${bufferId}: document write failed`, error),
    [bufferId],
  )

  const updateSettings = useCallback<NotebookActions["updateSettings"]>(
    (updates) => {
      const next = { ...settingsRef.current, ...updates }
      settingsRef.current = next
      setSettingsState(next)
      void persistImmediately(store.cellsRef.current).catch(warnPersistFailure)
    },
    [persistImmediately, store.cellsRef, warnPersistFailure],
  )

  const releaseCellExecution = useCallback(
    (cellId: string) => {
      const queryKey = activeCellQueryKeysRef.current.get(cellId)
      if (queryKey) {
        activeCellQueryKeysRef.current.delete(cellId)
        questExecution.releaseExecution(
          queryKey,
          createNotebookScopeKey(bufferId, cellId),
        )
      }
    },
    [bufferId, questExecution],
  )

  const cancelCell = useCallback(
    (cellId: string, reason?: RunCancelReason) => {
      cellRefreshEngineRef.current?.noteCellStopped(
        cellId,
        store.cellsRef.current.find((c) => c.id === cellId),
      )
      execution.cancelCell(cellId, reason)
      releaseCellExecution(cellId)
    },
    [execution, releaseCellExecution, store.cellsRef],
  )

  const abortCellRun = useCallback(
    (cellId: string, reason: RunCancelReason) => {
      execution.abortCellRun(cellId, reason)
      releaseCellExecution(cellId)
    },
    [execution, releaseCellExecution],
  )

  // A controller invalidation discards the result, unlike a virtualization
  // release or the refresh engine temporarily hiding it during an SQL edit.
  const noteResultMissing = useCallback(
    (cellId: string) => {
      resultTrendStore.clearCell(cellId)
      clearSettingsDrawerSessions(cellId)
      resultHydration.noteMissing(cellId)
    },
    [resultTrendStore, resultHydration],
  )

  // The undo history is kept per notebook for the life of the page, so it
  // outlives this provider. Only a provider whose changes are saved writes it:
  // not a preview, and not one that has unmounted (a tab switch), as its
  // persistence stops with it. A change that reaches it late, e.g. a Duplicate
  // that finished copying stored rows, would leave entries acting on the
  // notebook as it is reopened.
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const writesUndoHistory = useCallback(
    () => !preview && mountedRef.current,
    [preview],
  )
  const canEditStructure = useCallback(
    () => !preview && notebookModeRef.current === "edit",
    [preview],
  )

  // User changes to the cell list go on the notebook's undo history. Reads
  // the document after the change, which commitTransition has already synced.
  const recordInsertedCells = useCallback(
    (cellIds: string[]) => {
      if (!writesUndoHistory() || cellIds.length === 0) return
      recordUndoEntry(bufferId, {
        change: "insert",
        placements: cellPlacementsOf(
          store.cellsRef.current,
          settingsRef.current.layout,
          cellIds,
        ),
      })
    },
    [bufferId, writesUndoHistory, store.cellsRef],
  )

  const commitTransition = useCallback(
    <T,>(
      run: (parts: ViewParts) => NotebookTransitionResult<T>,
    ): { result: T; persisted: Promise<void> } => {
      const cellsBefore = store.cellsRef.current
      const before = { ...readDocument(), cells: cellsBefore }
      const out = run(before)
      const { parts } = out
      if (parts === before) {
        return { result: out.result, persisted: Promise.resolve() }
      }
      // The replacement grid reads its initial widths during render, before
      // the old grid's unmount cleanup would commit a pending resize.
      if (parts.notebookMode !== notebookModeRef.current) {
        flushNotebookColumnSizing(bufferId)
      }
      // Sync refs so a second transition in the same tick composes on top of
      // this one (cells is kept current by the store's setters).
      const variablesChanged =
        parts.settings.variables !== settingsRef.current.variables
      const timeChanged =
        !sameTimeRange(
          parts.settings.timeRange,
          settingsRef.current.timeRange,
        ) || !sameCellTimes(cellsBefore, parts.cells)
      settingsRef.current = parts.settings
      maximizedCellIdRef.current = parts.maximizedCellId
      focusedCellIdRef.current = parts.focusedCellId
      notebookModeRef.current = parts.notebookMode
      fullscreenRef.current = parts.fullscreen
      // Close the old view's drawer before publishing cells, so a mode
      // change cannot remount a panel with an obsolete session. Maximizing
      // or restoring the same view keeps its draft.
      const modeBefore = new Map(cellsBefore.map((c) => [c.id, c.mode]))
      for (const cell of parts.cells) {
        if (modeBefore.has(cell.id) && modeBefore.get(cell.id) !== cell.mode) {
          clearSettingsDrawerSessions(cell.id)
        }
      }
      store.hydrateCells(() => parts.cells)
      setSettingsState(parts.settings)
      // Rows stay on screen when variables change, but not under another time
      // range, which is on screen too. Fetched list values are adopted later,
      // which notifies the engine again. An agent's change gets here inside
      // the transaction that saves it, which the reads must not join.
      if (variablesChanged || timeChanged)
        Dexie.ignoreTransaction(() =>
          cellRefreshEngineRef.current?.variablesChanged(!timeChanged),
        )
      setMaximizedCellIdState(parts.maximizedCellId)
      setFocusedCellState(parts.focusedCellId)
      setNotebookModeState(parts.notebookMode)
      setFullscreenState(parts.fullscreen)
      // Clear only the history preceding an agent edit. Later gestures must
      // survive while its storage write is pending.
      if (out.clearUndoHistory && writesUndoHistory()) {
        clearNotebookUndoHistory(bufferId)
      }
      // An insertion goes on the history with the commit that makes it, not
      // once it is saved, so undo order is commit order.
      if (out.undoInsertCellId !== undefined) {
        recordInsertedCells([out.undoInsertCellId])
      }
      const persisted = persistImmediately(parts.cells, true)
      // The transition reports deleted cells via cleanup, so every delete
      // route (UI or agent) clears pending work here. Supersede a deleted
      // cell's run so a late completion reports deletion, not a cleared result.
      if (out.cleanup) {
        for (const cellId of out.cleanup.cellIds) {
          cancelSqlEditDigest(cellId)
          abortCellRun(cellId, "cell_deleted")
          removeNotebookCellLayouts(bufferId, cellId)
          clearChartZoom({ bufferId, cellId })
          clearSettingsDrawerSessions(cellId)
        }
      }
      if (out.cancelRuns) {
        for (const cellId of out.cancelRuns.cellIds) {
          abortCellRun(cellId, out.cancelRuns.reason)
        }
      }
      // Discard cached display state and collapse the reserved result area
      // immediately; the snapshot itself waits for persistence below.
      if (out.deleteSnapshots) {
        for (const cellId of out.deleteSnapshots.cellIds) {
          noteResultMissing(cellId)
        }
      }
      // Snapshot rows outlive a failed document write: the stored document
      // still references them, so they go only once the new one is durable.
      void dropSnapshotsAfterPersist(
        persisted,
        droppedSnapshotCellIds(out),
        (cellId) => {
          discardTransferSnapshot(bufferId, cellId)
          return deleteCellSnapshot(bufferId, cellId)
        },
      )
      return { result: out.result, persisted }
    },
    [
      store,
      readDocument,
      persistImmediately,
      bufferId,
      cancelSqlEditDigest,
      abortCellRun,
      noteResultMissing,
      recordInsertedCells,
      writesUndoHistory,
    ],
  )

  // A gesture sees its transition land at once; a failed document write only
  // reaches the console, as with every other gesture-driven persist.
  const applyTransition = useCallback(
    <T,>(run: (parts: ViewParts) => NotebookTransitionResult<T>): T => {
      const { result, persisted } = commitTransition(run)
      persisted.catch(warnPersistFailure)
      return result
    },
    [commitTransition, warnPersistFailure],
  )

  // The controller reports success only once the document is durable, and a
  // failed write as a typed error the agent can act on.
  const applyTransitionPersisted = useCallback(
    <T,>(
      run: (parts: ViewParts) => NotebookTransitionResult<T>,
    ): Promise<T> => {
      const { result, persisted } = commitTransition(run)
      return persisted.then(
        () => result,
        (error) => {
          throw persistFailure(error)
        },
      )
    },
    [commitTransition],
  )

  const setMaximizedCellId = useCallback(
    (cellId: string | null) =>
      silently(() =>
        applyTransition((parts) =>
          setCellMaximizedTransition(parts, bufferId, cellId),
        ),
      ),
    [applyTransition, bufferId],
  )

  const setNotebookMode = useCallback(
    (mode: NotebookMode) =>
      applyTransition((parts) => {
        const out = setNotebookModeTransition(parts, mode)
        if (out.result && !preview) signalUserEdit(bufferId)
        return out
      }),
    [applyTransition, bufferId, preview],
  )

  const setFullscreen = useCallback(
    (enabled: boolean) =>
      applyTransition((parts) => setFullscreenTransition(parts, enabled)),
    [applyTransition],
  )

  const detachCells = useCallback(
    (cellIds: string[]): CellPlacement[] | undefined => {
      const placements = silently(() =>
        applyTransition((parts) =>
          detachCellsTransition(parts, bufferId, { cellIds }),
        ),
      )
      if (!placements) return undefined
      // A detached cell stops reporting and showing transient view state, but
      // keeps its stored results and column layout for undo: the history
      // releases them when it drops the entry.
      for (const cellId of cellIds) {
        cancelSqlEditDigest(cellId)
        clearChartZoom({ bufferId, cellId })
        clearChartLegends([cellId])
        clearSettingsDrawerSessions(cellId)
      }
      return placements
    },
    [applyTransition, bufferId, cancelSqlEditDigest],
  )

  const attachCells = useCallback(
    (placements: CellPlacement[]): string[] | undefined =>
      silently(() =>
        applyTransition((parts) =>
          attachCellsTransition(parts, bufferId, { placements }),
        ),
      ),
    [applyTransition, bufferId],
  )

  const arrange = useCallback(
    (cellIds: string[], apply: () => void, options?: ArrangeOptions) =>
      writesUndoHistory()
        ? recordArrangement(
            bufferId,
            () => ({
              cells: store.cellsRef.current,
              layout: settingsRef.current.layout,
            }),
            cellIds,
            apply,
            options,
          )
        : apply(),
    [bufferId, writesUndoHistory, store.cellsRef],
  )

  const applyArrangement = useCallback(
    (arrangement: Arrangement): boolean =>
      silently(() =>
        applyTransition((parts) =>
          arrangeCellsTransition(parts, bufferId, arrangement),
        ),
      ) ?? false,
    [applyTransition, bufferId],
  )

  const stepHistory = useCallback(
    (from: "undo" | "redo"): HistoryStep =>
      writesUndoHistory() && canEditStructure()
        ? stepUndoHistory(bufferId, from, {
            cells: store.cellsRef.current,
            detach: detachCells,
            attach: attachCells,
            arrange: applyArrangement,
          })
        : { kind: "empty" },
    [
      bufferId,
      writesUndoHistory,
      canEditStructure,
      store.cellsRef,
      detachCells,
      attachCells,
      applyArrangement,
    ],
  )

  const addCell = useCallback(
    (afterCellId?: string, value?: string, type?: CellType): string => {
      const cellId =
        silently(() =>
          applyTransition((parts) =>
            addCellTransition(parts, bufferId, {
              id: generateId(),
              value: value ?? "",
              afterCellId,
              type,
            }),
          ),
        ) ?? ""
      if (cellId) recordInsertedCells([cellId])
      return cellId
    },
    [applyTransition, bufferId, recordInsertedCells],
  )

  const setCellMode = useCallback(
    (cellId: string, mode: CellMode) =>
      silently(() =>
        applyTransition((parts) =>
          setCellModeTransition(parts, bufferId, cellId, mode),
        ),
      ),
    [applyTransition, bufferId],
  )

  // Toggle the run grid off: drop the in-memory result and run-status so the
  // cell collapses back to editor-only, and delete the persisted snapshot so it
  // doesn't rehydrate on the next load.
  const clearCellResult = useCallback(
    (cellId: string) => {
      discardTransferSnapshot(bufferId, cellId)
      store.updateCells((cells) =>
        cells.map((cell) =>
          cell.id === cellId ? discardCellResult(cell) : cell,
        ),
      )
      resultHydration.forget(cellId)
      resultTrendStore.clearCell(cellId)
      clearSettingsDrawerSessions(cellId)
      void deleteCellSnapshot(bufferId, cellId)
    },
    [store, bufferId, resultHydration, resultTrendStore],
  )

  const setCellResult = useCallback(
    (cellId: string, result: CellResult | undefined) => {
      hydrateCells((prev) =>
        prev.map((c) => (c.id === cellId ? { ...c, result } : c)),
      )
    },
    [hydrateCells],
  )

  const cellRefreshEngine = useCellRefreshEngine({
    bufferId,
    cells: store.cells,
    autoRefreshDefault: settings.autoRefreshDefault,
    deps: {
      captureExecution: captureVariableExecution,
      setCellResult,
      statementBinding: (cellId, sql) =>
        areValuesKnown(sql)
          ? bindingKeys.current(sql, getCellDeclareEntries(cellId))
          : undefined,
      resultBinding: (result) =>
        result.type === "dql" && result.effectiveQuery !== undefined
          ? bindingKeys.of(result.query, result.effectiveQuery)
          : undefined,
      getCellResult: (cellId) =>
        store.cellsRef.current.find((c) => c.id === cellId)?.result,
      onUnchangedGridResult: resultTrendStore.expireNewRows,
      isDrawCell: (cellId) =>
        store.cellsRef.current.find((c) => c.id === cellId)?.mode === "draw",
      isCellRunning: execution.isCellRunning,
      resultLoadStatus: (cellId) => resultHydration.statusOf(cellId),
      subscribeResultLoad: (cellId, listener) =>
        resultHydration.subscribe(cellId, listener),
      requestResultLoad: (cellId) => resultHydration.request(cellId),
      noteResultMissing: (cellId) => resultHydration.noteMissing(cellId),
      reviveResultLoad: (cellId) => resultHydration.reviveMissing(cellId),
      onSnapshotPersisted: (cellId, results) =>
        resultHydration.notePersisted(cellId, results),
    },
  })

  cellRefreshEngineRef.current = cellRefreshEngine

  const cellVirtualizationEngine = createVirtualizationEngine({
    bufferId,
    cells: store.cells,
    focusedCellId,
    maximizedCellId,
    runningCellIds: execution.runningCellIds,
    onCellDataNeeded: (cellId) => {
      resultHydration.request(cellId)
      cellRefreshEngine.requestHydrate(cellId)
    },
    onCellDataReleasable: (cellId) => resultHydration.noteReleasable(cellId),
  })
  virtualizationEngineRef.current = cellVirtualizationEngine

  useEffect(
    () => () => {
      resetChartEntryAnimation(bufferId)
      clearNotebookChartZooms(bufferId)
      cellsRef.current.forEach((c) => clearSettingsDrawerSessions(c.id))
    },
    [bufferId, cellsRef],
  )

  const runCellNow = useCallback(
    async (
      cellId: string,
      queryKey: QueryKey,
      scopeKey: string,
      sql?: string,
      signal?: AbortSignal,
      expectFullValue: boolean = false,
      gate?: RunCellGate,
      fromEdit = false,
    ) => {
      activeCellQueryKeysRef.current.set(cellId, queryKey)
      // A manual run always wins: cancel the cell's refresh round up front so
      // a settling slot can't race the run's placeholder frame.
      cellRefreshEngineRef.current?.noteRunStarted(cellId)

      try {
        const outcome = await execution.runCell(
          cellId,
          sql,
          signal,
          expectFullValue,
          gate,
          fromEdit,
        )
        if (
          outcome.sessionEndedError ||
          outcome.notStarted ||
          outcome.superseded
        )
          return outcome
        if (outcome.result) {
          cellRefreshEngineRef.current?.noteCellRan(cellId)
        }
        // Size the result-double-view to the result shape, unless the user
        // locked the bottom height (bottomResized).
        const cell = store.cellsRef.current.find((c) => c.id === cellId)
        if (
          cell &&
          cell.mode !== "draw" &&
          cell.type !== "markdown" &&
          !cell.bottomResized
        ) {
          store.updateCell(cellId, {
            bottomHeight: resultBottomHeightFor(cell, cell.result),
          })
        }

        return outcome
      } finally {
        // Balance noteRunStarted on every outcome — denied, skipped,
        // superseded, thrown included — or refresh stays gated forever.
        const ownsRun = activeCellQueryKeysRef.current.get(cellId) === queryKey
        if (signal?.aborted && ownsRun)
          cellRefreshEngineRef.current?.noteCellStopped(
            cellId,
            store.cellsRef.current.find((cell) => cell.id === cellId),
          )
        cellRefreshEngineRef.current?.noteRunFinished(
          cellId,
          store.cellsRef.current.find((cell) => cell.id === cellId),
        )
        if (ownsRun) {
          activeCellQueryKeysRef.current.delete(cellId)
          questExecution.releaseExecution(queryKey, scopeKey)
        }
      }
    },
    [execution, questExecution, store],
  )

  // Only the batch's own signal can authorize a run of an owned cell.
  const isBatchOwned = useCallback((cellId: string, signal?: AbortSignal) => {
    const batch = batchExecutionRef.current
    return (
      batch !== null &&
      batch.cellIds.has(cellId) &&
      batch.controller.signal !== signal
    )
  }, [])

  const runCell = useCallback(
    async (
      cellId: string,
      sql?: string,
      signal?: AbortSignal,
      expectFullValue: boolean = false,
      gate?: RunCellGate,
      fromEdit = false,
    ): Promise<CellRunOutcome> => {
      if (isBatchOwned(cellId, signal))
        return {
          ok: false,
          superseded: false,
          notStarted: true,
          cancelled: "script_running",
        }

      const runId = ++notebookRunIdRef.current
      const queryKey = createNotebookQueryKey(bufferId, cellId, runId)
      const scopeKey = createNotebookScopeKey(bufferId, cellId)

      const session = authSessionState.capture()
      const startedAt = performance.now()
      // Explicit agent runs are already reported by the MCP tool event.
      const track = (outcome: NotebookExecutionOutcome) => {
        if (gate?.kind === "explicit" || !session.isCurrent()) return
        trackNotebookExecution({
          notebookId: bufferId,
          cellId,
          mode: "grid",
          trigger: gate?.kind === "autoRun" ? "auto_run" : "run",
          ...(gate?.kind === "autoRun" && gate.initiator
            ? { initiator: gate.initiator }
            : {}),
          outcome,
          durationMs: performance.now() - startedAt,
        })
      }
      return new Promise<CellRunOutcome>((resolve, reject) => {
        const finish = (outcome: CellRunOutcome, dismissed = false) => {
          track(dismissed ? "cancelled" : notebookRunOutcome(outcome))
          resolve(outcome)
        }
        requestCellRun(
          questExecution,
          {
            abort: (reason) => cancelCell(cellId, runCancelReasonOf(reason)),
            bufferId,
            execute: () => {
              void runCellNow(
                cellId,
                queryKey,
                scopeKey,
                sql,
                signal,
                expectFullValue,
                gate,
                fromEdit,
              ).then(finish, (error: unknown) => {
                track("error")
                reject(error)
              })
            },
            onDismiss: () =>
              finish(
                {
                  ok: false,
                  superseded: false,
                  ...(signal?.aborted && {
                    notStarted: true,
                    cancelled: runCancellationOf(signal),
                  }),
                },
                true,
              ),
            queryKey,
            scopeKey,
          },
          signal,
          gate,
        )
      })
    },
    [bufferId, cancelCell, isBatchOwned, questExecution, runCellNow],
  )

  const refreshStaleCells = useCallback(
    (match: (sql: string) => boolean) =>
      cellRefreshEngine.refreshStale((_cellId, sql) => match(sql)),
    [cellRefreshEngine],
  )

  const {
    adoptStoredVariables,
    setTimeRange,
    applyVariables,
    updateVariable,
    setVariableValues,
    declareVariables,
    applyVariableTransition,
    loadMissingLists,
  } = useNotebookVariableUpdates({
    bufferId,
    quest,
    globals,
    settingsRef,
    savedVariablesRef,
    cellsRef: store.cellsRef,
    listOptionsRef,
    readDocument,
    documentToStore,
    setSettingsState,
    getVariableErrors,
    applyVariableChanges,
    refetchWithDependents: refetchVariableOptionsWithDependents,
    refreshStaleCells,
    applyTransition: applyTransitionPersisted,
  })

  // A closed notebook's preview too: the globals take the values of the time
  // range on screen, or its cells would show another notebook's.
  useEffect(
    () =>
      globals.attachNotebook(bufferId, {
        getTimeRange: () => settingsRef.current.timeRange,
        onGlobalsChanged: (names, selection) => {
          void refetchChangedVariableOptions(names, { selection }).catch(
            showVariableUpdateError,
          )
        },
        onGlobalsReplaced: (names) => {
          void adoptStoredVariables(names).catch(showVariableUpdateError)
        },
      }),
    [bufferId, globals, adoptStoredVariables, refetchChangedVariableOptions],
  )

  const setCellTime = useCallback(
    (cellId: string, time: CellTime) => {
      store.updateCell(cellId, time)
      cellRefreshEngineRef.current?.variablesChanged(false)
      signalUserEdit(bufferId)
    },
    [bufferId, store],
  )

  const stopBatchRun = () => {
    batchExecutionRef.current?.controller.abort()
    setBatchRun((run) => run && { ...run, stopping: true })
  }

  // A user delete keeps the cell's stored results and column layout for undo;
  // the history lets them go when it drops the entry.
  const deleteCell = useCallback(
    (cellId: string) => {
      if (!canEditStructure()) return
      const placements = detachCells([cellId])
      if (placements && writesUndoHistory()) {
        recordUndoEntry(bufferId, {
          change: "remove",
          placements,
        })
      }
    },
    [detachCells, bufferId, writesUndoHistory, canEditStructure],
  )

  const duplicateCell = useCallback(
    async (cellId: string): Promise<string> => {
      if (!canEditStructure()) return ""
      const source = cellsRef.current.find((c) => c.id === cellId)
      const newId = generateId()
      const queries = getQueriesFromText(source?.value ?? "")
      let snapshotsCopied = 0
      if (source) {
        await cellRefreshEngine.flushPendingSnapshots().catch(() => undefined)
        try {
          snapshotsCopied = await copyNotebookSnapshots(
            bufferId,
            bufferId,
            new Map([[cellId, newId]]),
            (snapshot) =>
              snapshotResultsMatchQueries(snapshot.results, queries),
          )
        } catch {
          // A failed copy must not block the duplicate; the cell is still
          // created, just without a carried result.
          snapshotsCopied = 0
        }
      }
      // The transition clones the source's CURRENT state, so ANY change to the
      // cell while the copy ran — an edited query, a rerun or chart refresh, a
      // cleared result, a mode switch — leaves the carried snapshot mismatched.
      if (
        snapshotsCopied > 0 &&
        cellsRef.current.find((c) => c.id === cellId) !== source
      ) {
        await deleteCellSnapshot(bufferId, newId).catch(() => undefined)
        snapshotsCopied = 0
      }
      // A notebook that unmounted, or left Edit, while the rows were copied
      // does not get the duplicate, and its copied rows go.
      const applied =
        mountedRef.current && canEditStructure()
          ? (silently(() =>
              applyTransition((parts) =>
                duplicateCellTransition(parts, bufferId, cellId, newId),
              ),
            ) ?? "")
          : ""
      if (!applied) {
        if (snapshotsCopied > 0) {
          await deleteCellSnapshot(bufferId, newId).catch(() => undefined)
        }
        return ""
      }
      if (snapshotsCopied === 0) resultHydration.noteMissing(newId)
      recordInsertedCells([applied])
      return applied
    },
    [
      applyTransition,
      bufferId,
      cellsRef,
      resultHydration,
      cellRefreshEngine,
      recordInsertedCells,
      canEditStructure,
    ],
  )

  const pasteCells = useCallback(
    (afterCellId: string | undefined, cells: PastedCell[]): string[] => {
      if (!canEditStructure()) return []
      const cellIds =
        silently(() =>
          applyTransition((parts) =>
            pasteCellsTransition(parts, bufferId, {
              afterCellId,
              cells: cells.map(({ cell, gridWidth }) => ({
                cell: { ...cell, id: generateId() },
                gridWidth,
              })),
            }),
          ),
        ) ?? []
      recordInsertedCells(cellIds)
      return cellIds
    },
    [applyTransition, bufferId, recordInsertedCells, canEditStructure],
  )

  const moveCellUp = useCallback(
    (cellId: string) =>
      arrange(
        [cellId],
        () =>
          silently(() =>
            applyTransition((parts) =>
              moveCellUpTransition(parts, bufferId, cellId),
            ),
          ),
        { mergeKey: `move:${cellId}` },
      ),
    [applyTransition, arrange, bufferId],
  )

  const moveCellDown = useCallback(
    (cellId: string) =>
      arrange(
        [cellId],
        () =>
          silently(() =>
            applyTransition((parts) =>
              moveCellDownTransition(parts, bufferId, cellId),
            ),
          ),
        { mergeKey: `move:${cellId}` },
      ),
    [applyTransition, arrange, bufferId],
  )

  const setCellPaneView = useCallback(
    (cellId: string, view: CellPaneView) =>
      silently(() =>
        applyTransition((parts) =>
          setCellPaneViewTransition(parts, bufferId, cellId, view),
        ),
      ),
    [applyTransition, bufferId],
  )

  const resetAutoRefreshOverrides = useCallback(() => {
    const count = countAutoRefreshOverrides(store.cellsRef.current)
    if (count === 0) return
    signalUserEdit(bufferId)
    store.updateCells((prev) => prev.map(clearCellAutoRefresh))
    void trackEvent(ConsoleEvent.NOTEBOOK_AUTOREFRESH_RESET_OVERRIDES, {
      notebookId: bufferId,
      count,
    })
  }, [bufferId, store])

  liveActionsRef.current = {
    getVariables: () => settingsRef.current.variables,
    getDeclareEntries,
    getCellDeclareEntries,
    updateSettings,
    setTimeRange,
    applyVariables,
    updateVariable,
    refreshVariableOptions: (name) =>
      void refetchVariableOptionsWithDependents(name).catch(
        showVariableUpdateError,
      ),
    addCell,
    deleteCell,
    updateCell: store.updateCell,
    scheduleSqlEditDigest,
    moveCellUp,
    moveCellDown,
    arrange,
    duplicateCell,
    pasteCells,
    undo: () => stepHistory("undo"),
    redo: () => stepHistory("redo"),
    canEditStructure,
    runCell,
    runCellFromEdit: (cellId, sql) =>
      runCell(cellId, sql, undefined, false, undefined, true),
    validateForDraw: execution.validateForDraw,
    reRunResultAt: (cellId, index) => {
      if (isBatchOwned(cellId)) return Promise.resolve(false)
      // A per-tab rerun is a manual run: it cancels the refresh round, and
      // any COMMIT clears that statement's refresh error — a committed error
      // result is newer than the stale refresh failure it replaces.
      const engine = cellRefreshEngineRef.current
      engine?.noteRunStarted(cellId, true)
      const result = store.cellsRef.current.find((c) => c.id === cellId)?.result
      const statementKey = result
        ? statementKeysFor(result.results.map((r) => r.query))[index]
        : undefined
      return execution
        .reRunResultAt(cellId, index)
        .then((outcome) => {
          if (outcome.committed && statementKey !== undefined) {
            engine?.noteStatementRan(cellId, statementKey)
          }
          return outcome.ok
        })
        .finally(() => {
          engine?.noteRunFinished(
            cellId,
            store.cellsRef.current.find((cell) => cell.id === cellId),
          )
        })
    },
    cancelCell: (cellId) => {
      if (batchExecutionRef.current?.activeCellIds.has(cellId)) stopBatchRun()
      else cancelCell(cellId)
    },
    // A statement Stop leaves its siblings' refresh alone: the stopped
    // statement has no rows for the engine to re-read.
    cancelQuery: (cellId, index) => {
      if (batchExecutionRef.current?.activeCellIds.has(cellId)) stopBatchRun()
      else execution.cancelQuery(cellId, index)
    },
    stopBatchRun,
    setActiveStatement: execution.setActiveStatement,
    setCellMode,
    clearCellResult,
    setCellSettings: (cellId, patch) => {
      const before = store.cellsRef.current
      store.setCellSettings(cellId, patch)
      // A drawer Save is an explicit commit. Start its document write before
      // the drawer closes, even if the user immediately reloads the page.
      if (store.cellsRef.current !== before)
        void persistImmediately(store.cellsRef.current).catch(
          warnPersistFailure,
        )
    },
    setCellHighlightConfig: store.setCellHighlightConfig,
    setCellRefresh: store.setCellRefresh,
    resetAutoRefreshOverrides,
    refreshAllCells: () => cellRefreshEngine.refreshAll(),
    setVariableValues,
    declareVariables,
    setCellTime,
    setCellPaneView,
    setFocusedCell,
    setMaximizedCellId,
    setNotebookMode,
    setFullscreen,
    getCellsSnapshot: () => store.cellsRef.current.slice(),
    getSettings: () => ({ ...settingsRef.current }),
    getMaximizedCellId: () => maximizedCellIdRef.current,
    readDocument,
    readRefreshState: () => cellRefreshEngine.readRefreshState(),
    readDeclareEntries: getCellDeclareEntries,
    readResultStatus: (cellId) => resultHydration.statusOf(cellId),
    noteResultMissing,
    flushChartSnapshots: () => cellRefreshEngine.flushPendingSnapshots(),
    settleVariableOptions,
    applyTransition: applyTransitionPersisted,
    applyVariableTransition,
  }

  // Takes a batch queued before the notebook mounted, or one queued while it
  // is on screen. A batch is never queued for the open notebook while a
  // script holds the tabs, so this never stops a running batch.
  useEffect(() => {
    if (preview) return
    const plan = takeNotebookBatch(bufferId)
    if (!plan) return

    const controller = new AbortController()
    const { signal } = controller
    const mountEpoch = getMountEpoch(bufferId)
    const cellIds = plan.cells.map(({ id }) => id)
    const batch: NonNullable<typeof batchExecutionRef.current> = {
      controller,
      cellIds: new Set(cellIds),
      activeCellIds: new Set(),
    }
    batchExecutionRef.current = batch
    setBatchSummary(null)
    setTabsDisabled(true)
    let mounted = true
    const unsubscribe = authSessionState.onEnd(() => controller.abort())
    let respondToConfirmation: ((approved: boolean) => void) | undefined
    signal.addEventListener("abort", () => respondToConfirmation?.(false), {
      once: true,
    })

    const setProgress = (label?: string, index: number | null = -1) =>
      setBatchRun({ cellIds, index, label, stopping: false })

    const runOne = async (
      { id, sql }: (typeof plan.cells)[number],
      gate?: RunCellGate,
    ) => {
      if (signal.aborted) return
      const cell = cellsRef.current.find((cell) => cell.id === id)
      if (!cell || cell.value !== sql || cell.mode === "draw") return
      batch.activeCellIds.add(id)
      try {
        const outcome = await liveActionsRef.current.runCell(
          id,
          sql,
          signal,
          true,
          gate,
        )
        if (outcome.sessionEndedError) {
          void persistInterruptedRun(
            id,
            sql,
            outcome.sessionEndedError,
            mountEpoch,
          ).catch(warnPersistFailure)
        }
        return outcome
      } finally {
        batch.activeCellIds.delete(id)
      }
    }

    const run = async () => {
      let sequentialStartedAt: number | null = null
      let nextCellIndex = 0
      let unvisitedMessage = "Not run: the batch stopped."
      let successfulQueries = 0
      let failedQueries = 0
      try {
        const sharedSql = plan.sharedSql
        if (sharedSql !== undefined) {
          setProgress("Checking shared queries…")
          const validationController = new AbortController()
          const abortValidation = () => validationController.abort()
          signal.addEventListener("abort", abortValidation, { once: true })
          const validation = await captureFor(
            plan.cells.map(({ sql }) => sql).join("\n"),
            getDeclareEntries,
            validationController.signal,
          )
            .then((captured) =>
              validateSharedSql(
                plan.cells.map(({ sql }) => sql),
                (sql) =>
                  statementRequestLimiter(
                    () =>
                      captured.validateWithGlobals(
                        sql,
                        validationController.signal,
                      ),
                    validationController.signal,
                  ),
              ),
            )
            .catch(() => null)
            .finally(() => {
              signal.removeEventListener("abort", abortValidation)
              abortValidation()
            })
          if (signal.aborted) return
          const requiresConfirmation =
            !validation || validation.writeQueryTypes.length > 0
          if (requiresConfirmation) {
            setProgress()
            const approved = await new Promise<boolean>((respond) => {
              respondToConfirmation = respond
              setSharedConfirmation({
                sql: sharedSql,
                statementCount: plan.cells.length,
                writeQueryTypes: validation?.writeQueryTypes ?? [],
                unclassified: validation === null,
                respond,
              })
            })
            respondToConfirmation = undefined
            if (!approved || signal.aborted) return
            setSharedConfirmation(null)
          }
          void trackEvent(ConsoleEvent.EDITOR_RUN_MULTIPLE, {
            queryCount: plan.cells.length,
            runAll: false,
          })
          if (!requiresConfirmation) {
            let remaining = plan.cells.length
            setProgress(`Running ${remaining} queries`, null)
            const outcomes = await Promise.allSettled(
              plan.cells.map(async (cell) => {
                try {
                  // The read gate checks the effective SQL and displays
                  // statement validation errors in the affected cells.
                  const outcome = await runOne(cell, {
                    kind: "autoRun",
                    initiator: "user",
                  })
                  if (
                    !signal.aborted &&
                    outcome?.deniedCode === "classify_failed" &&
                    cellsRef.current.some(
                      ({ id, value, mode }) =>
                        id === cell.id && value === cell.sql && mode !== "draw",
                    )
                  ) {
                    liveActionsRef.current.updateCell(cell.id, {
                      lastRunStatus: "error",
                      lastRunError:
                        "Could not validate this query. Run it again to retry.",
                    })
                  }
                } finally {
                  remaining--
                  if (remaining > 0 && !signal.aborted) {
                    setProgress(
                      remaining === 1
                        ? "Running 1 query"
                        : `Running ${remaining} queries`,
                      null,
                    )
                  }
                }
              }),
            )
            const failure = outcomes.find(
              (outcome) => outcome.status === "rejected",
            )
            if (failure?.status === "rejected") throw failure.reason
            return
          }
        }

        sequentialStartedAt = Date.now()
        for (const [index, cell] of plan.cells.entries()) {
          if (signal.aborted) break
          nextCellIndex = index + 1
          setProgress(
            `${successfulQueries + failedQueries}/${cellIds.length} queries completed`,
            index,
          )
          const outcome = await runOne(cell)
          if (signal.aborted) break
          if (!outcome?.result) continue
          if (outcome.ok) successfulQueries++
          else failedQueries++
          if (!outcome.ok && plan.stopAfterFailure) {
            unvisitedMessage = "Skipped: a previous query failed."
            break
          }
        }
      } catch (error) {
        if (!signal.aborted)
          toast.error(
            error instanceof Error
              ? error.message
              : "Could not finish the run.",
          )
      } finally {
        unsubscribe()
        if (batchExecutionRef.current === batch)
          batchExecutionRef.current = null
        if (mounted) {
          if (sequentialStartedAt !== null && nextCellIndex < cellIds.length) {
            const unvisited = new Map(
              plan.cells.slice(nextCellIndex).map(({ id, sql }) => [id, sql]),
            )
            // Stamp the run history, not the snapshot. The older rows remain
            // available, and the diagnosis survives hydration or tab changes.
            updateCellsRef.current((cells) =>
              cells.map((cell) =>
                unvisited.get(cell.id) === cell.value && cell.mode !== "draw"
                  ? {
                      ...cell,
                      lastRunStatus: "cancelled",
                      lastRunError: unvisitedMessage,
                    }
                  : cell,
              ),
            )
          }
          setTabsDisabled(false)
          setBatchRun(null)
          setSharedConfirmation(null)
          if (sequentialStartedAt !== null) {
            const completed =
              successfulQueries + failedQueries === cellIds.length
            const summary = formatScriptRunSummary(
              (Date.now() - sequentialStartedAt) * 1e6,
              successfulQueries,
              failedQueries,
              completed,
            )
            setBatchSummary(summary)
            // The notebook shows the summary briefly; the query log keeps
            // it, as it keeps an editor script's.
            dispatch(
              storeActions.query.addNotification(
                {
                  query: createBatchSummaryQueryKey(bufferId),
                  content: <Text color="contentPrimary">{summary}</Text>,
                  type: completed
                    ? NotificationType.SUCCESS
                    : NotificationType.ERROR,
                },
                bufferId,
              ),
            )
          }
        }
      }
    }
    void run()

    return () => {
      mounted = false
      controller.abort()
      unsubscribe()
      if (batchExecutionRef.current === batch) setTabsDisabled(false)
    }
  }, [
    bufferId,
    captureFor,
    cellsRef,
    dispatch,
    getDeclareEntries,
    persistInterruptedRun,
    preview,
    setTabsDisabled,
    takeNotebookBatch,
    notebookBatchQueued,
    warnPersistFailure,
  ])

  useEffect(() => {
    if (!batchSummary) return
    const timeout = window.setTimeout(
      () => setBatchSummary(null),
      BATCH_SUMMARY_DURATION_MS,
    )
    return () => window.clearTimeout(timeout)
  }, [batchSummary])

  const cellsStateValue = useMemo<NotebookCellsState>(
    () => ({
      cells: store.cells,
      focusedCellId,
      maximizedCellId,
      notebookMode,
      fullscreen,
      runningCellIds: execution.runningCellIds,
      firstRunCellIds: execution.firstRunCellIds,
      batchRun,
      batchSummary,
    }),
    [
      store.cells,
      focusedCellId,
      maximizedCellId,
      notebookMode,
      fullscreen,
      execution.runningCellIds,
      execution.firstRunCellIds,
      batchRun,
      batchSummary,
    ],
  )

  const variablesStateValue = useMemo<NotebookVariablesState>(
    () => ({ settings, listOptions, variableErrors, variablesPending }),
    [settings, listOptions, variableErrors, variablesPending],
  )

  const actionsValue = useMemo<NotebookActions>(
    () => createStableActionProxy(liveActionsRef, NOTEBOOK_ACTION_KEYS),
    [],
  )

  useEffect(() => {
    const activeCellQueryKeys = activeCellQueryKeysRef.current
    return () => {
      activeCellQueryKeys.forEach((queryKey, cellId) => {
        const scopeKey = createNotebookScopeKey(bufferId, cellId)
        questExecution.dismissPending(scopeKey)
        questExecution.releaseExecution(queryKey, scopeKey)
      })
      activeCellQueryKeys.clear()
    }
  }, [bufferId, questExecution])

  useEffect(() => {
    if (preview) return
    const controller = createNotebookController(bufferId, liveActionsRef)
    registerController(controller)
    return () => unregisterController(bufferId)
  }, [bufferId, preview])

  useImportRunsOnOpen(bufferId, preview, runImportedNotebookCells)

  return (
    <NotebookBufferIdContext.Provider value={bufferId}>
      <NotebookPreviewContext.Provider value={preview}>
        <NotebookActionsContext.Provider value={actionsValue}>
          <NotebookCellsStateContext.Provider value={cellsStateValue}>
            <NotebookVariablesStateContext.Provider value={variablesStateValue}>
              <NotebookModeContext.Provider value={notebookMode}>
                <NotebookSettingsContext.Provider value={settings}>
                  <CellRefreshProvider value={cellRefreshEngine}>
                    <CellVirtualizationProvider
                      value={cellVirtualizationEngine}
                    >
                      <CellResultHydrationProvider value={resultHydration}>
                        <ResultTrendProvider value={resultTrendStore}>
                          <NotebookViewportScope cells={store.cells}>
                            {children}
                          </NotebookViewportScope>
                          <SharedSqlConfirmationDialog
                            confirmation={sharedConfirmation}
                            onConfirm={() => sharedConfirmation?.respond(true)}
                            onCancel={() => sharedConfirmation?.respond(false)}
                          />
                        </ResultTrendProvider>
                      </CellResultHydrationProvider>
                    </CellVirtualizationProvider>
                  </CellRefreshProvider>
                </NotebookSettingsContext.Provider>
              </NotebookModeContext.Provider>
            </NotebookVariablesStateContext.Provider>
          </NotebookCellsStateContext.Provider>
        </NotebookActionsContext.Provider>
      </NotebookPreviewContext.Provider>
    </NotebookBufferIdContext.Provider>
  )
}
