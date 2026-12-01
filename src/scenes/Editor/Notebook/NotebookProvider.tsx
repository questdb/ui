import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import type { MutableRefObject } from "react"
import { unstable_batchedUpdates } from "react-dom"
import { useEditor } from "../../../providers/EditorProvider"
import { QuestContext } from "../../../providers/QuestProvider"
import type {
  CellPaneView,
  CellResult,
  NotebookCell,
  NotebookVariable,
  NotebookViewState,
  NotebookSettings,
  CellMode,
  CellType,
} from "../../../store/notebook"
import type { ChartConfig } from "./CellChart/chartTypes"
import type { HighlightConfig } from "../../../components/ResultGrid/highlight"
import { useQueryExecution } from "../../../hooks/useQueryExecution"
import { useCellsStore } from "./useCellsStore"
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
  moveCellDownTransition,
  moveCellUpTransition,
  pasteCellsTransition,
  registerController,
  setCellMaximizedTransition,
  setCellModeTransition,
  setCellPaneViewTransition,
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
  computeResultBottomHeight,
  discardCellResult,
  releaseCellResultPatch,
} from "./cellSizing"
import { runCancelReasonOf, type RunCancelReason } from "./runCancellation"
import {
  snapshotResultsMatchQueries,
  statementKeysFor,
} from "./statementIdentity"
import type { RunCellGate } from "../../../utils/tools/permissions"
import { signalUserEdit } from "../../../utils/notebooks/notebookAIBridge"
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
import {
  listNotebookCellLayoutIds,
  removeNotebookCellLayouts,
} from "./notebookColumnLayoutStore"
import { persistCellSnapshot } from "./persistCellSnapshot"
import type { QueryKey } from "../../../store/Query/types"
import { createValidateWithGlobals } from "./declareUtils"
import {
  CellRefreshProvider,
  useCellRefreshEngine,
} from "./cellRefresh/CellRefreshContext"
import type { CellRefreshEngine } from "./cellRefresh/cellRefreshEngine"
import {
  CellVirtualizationProvider,
  createVirtualizationEngine,
} from "./cellVirtualization/CellVirtualizationContext"
import {
  clearChartZoom,
  clearChartZooms,
} from "./cellVirtualization/chartZoomStore"
import { clearSettingsDrawerSessions } from "./settingsDrawer/settingsDrawerSessions"
import { createResultTrendStore } from "./result-table/resultTrendStore"
import { captureResultTrends } from "./result-table/resultTrendCapture"
import { ResultTrendProvider } from "./result-table/ResultTrendContext"
import type { CellVirtualizationEngine } from "./cellVirtualization/cellVirtualizationEngine"
import {
  CellResultHydrationEngine,
  hasRunMarker,
} from "./resultHydration/cellResultHydration"
import { CellResultHydrationProvider } from "./resultHydration/CellResultHydrationContext"
import { resetChartEntryAnimation } from "./CellChart/chartEntryAnimation"

// State and actions live in SEPARATE contexts: action-only consumers never
// re-render when state changes (the actions value is ref-stable for life).

export type NotebookState = {
  cells: NotebookCell[]
  settings: NotebookSettings
  focusedCellId: string | null
  maximizedCellId: string | null
  runningCellIds: Set<string>
}

export type NotebookActions = {
  getVariables: () => NotebookVariable[] | undefined
  getSettings: () => NotebookSettings
  updateSettings: (updates: Partial<NotebookSettings>) => void
  addCell: (afterCellId?: string, value?: string, type?: CellType) => string
  deleteCell: (cellId: string) => void
  updateCell: (cellId: string, updates: Partial<NotebookCell>) => void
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
  runCell: (
    cellId: string,
    sql?: string,
    signal?: AbortSignal,
    expectFullValue?: boolean,
    gate?: RunCellGate,
  ) => Promise<CellRunOutcome>
  validateForDraw: (cellId: string) => Promise<DrawGateOutcome>
  reRunResultAt: (cellId: string, index: number) => Promise<boolean>
  cancelCell: (cellId: string) => void
  cancelQuery: (cellId: string, index: number) => void
  setActiveStatement: (cellId: string, statementKey: string) => void
  setCellMode: (cellId: string, mode: CellMode) => void
  clearCellResult: (cellId: string) => void
  setCellChartConfig: (cellId: string, config: ChartConfig) => void
  setCellHighlightConfig: (
    cellId: string,
    config: HighlightConfig | null,
  ) => void
  setCellRefresh: (cellId: string, value: AutoRefresh | undefined) => void
  resetAutoRefreshOverrides: () => void
  refreshAllCells: () => { refreshed: number; skippedWrites: number }
  setCellPaneView: (cellId: string, view: CellPaneView) => void
  setFocusedCell: (cellId: string | null) => void
  setMaximizedCellId: (cellId: string | null) => void
  getMaximizedCellId: () => string | null
  getCellsSnapshot: () => NotebookCell[]
}

type LiveNotebookActions = NotebookActions & NotebookControllerActions

type ActionMap = Record<string, (...args: never[]) => unknown>

const NOOP_ACTIONS: NotebookActions = {
  getVariables: () => undefined,
  getSettings: () => ({}),
  updateSettings: () => undefined,
  addCell: () => "",
  deleteCell: () => undefined,
  updateCell: () => undefined,
  moveCellUp: () => undefined,
  moveCellDown: () => undefined,
  arrange: (_cellIds, apply) => apply(),
  duplicateCell: () => Promise.resolve(""),
  pasteCells: () => [],
  undo: () => ({ kind: "empty" }),
  redo: () => ({ kind: "empty" }),
  runCell: () => Promise.resolve({ ok: false, superseded: false }),
  validateForDraw: () => Promise.resolve({ granted: false }),
  reRunResultAt: () => Promise.resolve(false),
  cancelCell: () => undefined,
  cancelQuery: () => undefined,
  setActiveStatement: () => undefined,
  setCellMode: () => undefined,
  clearCellResult: () => undefined,
  setCellChartConfig: () => undefined,
  setCellHighlightConfig: () => undefined,
  setCellRefresh: () => undefined,
  resetAutoRefreshOverrides: () => undefined,
  refreshAllCells: () => ({ refreshed: 0, skippedWrites: 0 }),
  setCellPaneView: () => undefined,
  setFocusedCell: () => undefined,
  setMaximizedCellId: () => undefined,
  getMaximizedCellId: () => null,
  getCellsSnapshot: () => [],
}

const NOOP_LIVE_ACTIONS: LiveNotebookActions = {
  ...NOOP_ACTIONS,
  readRefreshState: () => new Map(),
  readResultStatus: () => "unrequested",
  noteResultMissing: () => undefined,
  flushChartSnapshots: () => Promise.resolve(),
  applyTransition: (run) =>
    Promise.resolve(
      run({
        cells: [],
        settings: {},
        maximizedCellId: null,
        focusedCellId: null,
      }).result,
    ),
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

const EMPTY_STATE: NotebookState = {
  cells: [],
  settings: {},
  focusedCellId: null,
  maximizedCellId: null,
  runningCellIds: new Set(),
}

const createNotebookQueryKey = (
  bufferId: number,
  cellId: string,
  runId: number,
): QueryKey => `notebook:${bufferId}:${cellId}:run-${runId}@0-0` as QueryKey

const createNotebookScopeKey = (bufferId: number, cellId: string): string =>
  `notebook:${bufferId}:${cellId}`

const NotebookStateContext = createContext<NotebookState>(EMPTY_STATE)
const NotebookActionsContext = createContext<NotebookActions>(NOOP_ACTIONS)
const NotebookBufferIdContext = createContext<number>(0)
const NotebookPreviewContext = createContext<boolean>(false)

export const useNotebookState = () => useContext(NotebookStateContext)
export const useNotebookActions = () => useContext(NotebookActionsContext)
export const useNotebookBufferId = () => useContext(NotebookBufferIdContext)
// An archived notebook shown as a preview is never saved, so the cell edit
// actions (shortcuts, menu items, Paste Cell) stay off in it.
export const useNotebookPreview = () => useContext(NotebookPreviewContext)

export const NotebookProvider: React.FC<{
  initialState: NotebookViewState
  bufferId: number
  preview?: boolean
}> = ({ initialState, bufferId, preview = false, children }) => {
  const { updateBuffer } = useEditor()
  const { quest, questExecution } = useContext(QuestContext)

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

  const focusedCellIdRef = useRef(focusedCellId)
  const maximizedCellIdRef = useRef(maximizedCellId)
  const settingsRef = useRef(settings)
  const activeCellQueryKeysRef = useRef<Map<string, QueryKey>>(new Map())
  const notebookRunIdRef = useRef(0)
  const liveActionsRef = useRef<LiveNotebookActions>(NOOP_LIVE_ACTIONS)

  const getVariables = useCallback(() => settingsRef.current.variables, [])
  const { executorForRun } = useQueryExecution(getVariables)

  const cellRefreshEngineRef = useRef<CellRefreshEngine | null>(null)

  const { persistCells, persistImmediately, persistDebounced } =
    useNotebookPersistence({
      bufferId,
      updateBuffer,
      focusedCellIdRef,
      maximizedCellIdRef,
      settingsRef,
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

  // The undo toast acts on this provider, so it goes when the notebook does.
  useEffect(() => () => dismissUndoToast(bufferId), [bufferId])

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
        loadSnapshot: (cellId) => loadCellSnapshot(bufferId, cellId),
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
              !snapshotIds.has(cell.id),
          )
          .forEach((cell) => resultHydration.noteMissing(cell.id))
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [bufferId, cellsRef])

  const validateWithGlobals = useMemo(
    () => createValidateWithGlobals(quest, () => settingsRef.current.variables),
    [quest],
  )

  const execution = useCellExecution({
    bufferId,
    cellsRef,
    executorForRun,
    validateWithGlobals,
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

  const updateSettings = useCallback(
    (updates: Partial<NotebookSettings>) => {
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
      execution.cancelCell(cellId, reason)
      releaseCellExecution(cellId)
    },
    [execution, releaseCellExecution],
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
      const out = run({
        cells: cellsBefore,
        settings: settingsRef.current,
        maximizedCellId: maximizedCellIdRef.current,
        focusedCellId: focusedCellIdRef.current,
      })
      const { parts } = out
      // Sync refs so a second transition in the same tick composes on top of
      // this one (cells is kept current by the store's setters).
      settingsRef.current = parts.settings
      maximizedCellIdRef.current = parts.maximizedCellId
      focusedCellIdRef.current = parts.focusedCellId
      // Close the old view's drawer before publishing cells, so a mode
      // change cannot remount a panel with an obsolete session. Maximizing
      // or restoring the same view keeps its draft.
      const modeBefore = new Map(cellsBefore.map((c) => [c.id, c.mode]))
      for (const cell of parts.cells) {
        if (modeBefore.has(cell.id) && modeBefore.get(cell.id) !== cell.mode) {
          clearSettingsDrawerSessions(cell.id)
        }
      }
      unstable_batchedUpdates(() => {
        store.hydrateCells(() => parts.cells)
        setSettingsState(parts.settings)
        setMaximizedCellIdState(parts.maximizedCellId)
        setFocusedCellState(parts.focusedCellId)
      })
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
      // A deleted cell's in-flight run is discarded, not cancelled: superseding
      // it makes a late completion report the deletion instead of a cleared
      // result. The transition reports deleted cells via cleanup, so every
      // delete route (UI or agent) lands here rather than at each call site.
      if (out.cleanup) {
        for (const cellId of out.cleanup.cellIds) {
          abortCellRun(cellId, "cell_deleted")
          removeNotebookCellLayouts(bufferId, cellId)
          clearChartZoom(cellId)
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
        (cellId) => deleteCellSnapshot(bufferId, cellId),
      )
      return { result: out.result, persisted }
    },
    [
      store,
      persistImmediately,
      bufferId,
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

  const detachCells = useCallback(
    (cellIds: string[]): CellPlacement[] | undefined => {
      const placements = silently(() =>
        applyTransition((parts) =>
          detachCellsTransition(parts, bufferId, { cellIds }),
        ),
      )
      if (!placements) return undefined
      for (const cellId of cellIds) {
        clearChartZoom(cellId)
        clearSettingsDrawerSessions(cellId)
      }
      return placements
    },
    [applyTransition, bufferId],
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
      writesUndoHistory()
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
      executorForRun,
      validateWithGlobals,
      setCellResult,
      getCellResult: (cellId) =>
        store.cellsRef.current.find((c) => c.id === cellId)?.result,
      isDrawCell: (cellId) =>
        store.cellsRef.current.find((c) => c.id === cellId)?.mode === "draw",
      isCellRunning: (cellId) => execution.runningCellIds.has(cellId),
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
      clearChartZooms(cellsRef.current.map((c) => c.id))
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
        )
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
            bottomHeight: computeResultBottomHeight(cell.result, cell.value),
          })
        }

        return outcome
      } finally {
        // Balance noteRunStarted on every outcome — denied, skipped,
        // superseded, thrown included — or refresh stays gated forever.
        cellRefreshEngineRef.current?.noteRunFinished(cellId)
        if (activeCellQueryKeysRef.current.get(cellId) === queryKey) {
          activeCellQueryKeysRef.current.delete(cellId)
          questExecution.releaseExecution(queryKey, scopeKey)
        }
      }
    },
    [execution, questExecution, store],
  )

  const runCell = useCallback(
    async (
      cellId: string,
      sql?: string,
      signal?: AbortSignal,
      expectFullValue: boolean = false,
      gate?: RunCellGate,
    ) => {
      const runId = ++notebookRunIdRef.current
      const queryKey = createNotebookQueryKey(bufferId, cellId, runId)
      const scopeKey = createNotebookScopeKey(bufferId, cellId)

      return new Promise<CellRunOutcome>((resolve) => {
        const execute = () => {
          void runCellNow(
            cellId,
            queryKey,
            scopeKey,
            sql,
            signal,
            expectFullValue,
            gate,
          ).then(resolve)
        }
        const request = () =>
          questExecution.requestExecution({
            abort: (reason) => cancelCell(cellId, runCancelReasonOf(reason)),
            bufferId,
            execute,
            onDismiss: () => resolve({ ok: false, superseded: false }),
            queryKey,
            scopeKey,
          })

        if (signal) {
          questExecution.dismissPending(scopeKey)
          questExecution.abortActiveByScope(scopeKey, "superseded")
          request()
          return
        }

        request()
      })
    },
    [bufferId, cancelCell, questExecution, runCellNow],
  )

  // A user delete keeps the cell's stored results and column layout for undo;
  // the history lets them go when it drops the entry.
  const deleteCell = useCallback(
    (cellId: string) => {
      const placements = detachCells([cellId])
      if (placements && writesUndoHistory()) {
        recordUndoEntry(bufferId, {
          change: "remove",
          placements,
        })
      }
    },
    [detachCells, bufferId, writesUndoHistory],
  )

  const duplicateCell = useCallback(
    async (cellId: string): Promise<string> => {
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
      // A notebook that unmounted while the rows were copied is never saved
      // again, so the duplicate is not made and its copied rows go.
      const applied = mountedRef.current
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
    ],
  )

  const pasteCells = useCallback(
    (afterCellId: string | undefined, cells: PastedCell[]): string[] => {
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
    [applyTransition, bufferId, recordInsertedCells],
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
      count,
    })
  }, [bufferId, store])

  liveActionsRef.current = {
    getVariables,
    updateSettings,
    addCell,
    deleteCell,
    updateCell: store.updateCell,
    moveCellUp,
    moveCellDown,
    arrange,
    duplicateCell,
    pasteCells,
    undo: () => stepHistory("undo"),
    redo: () => stepHistory("redo"),
    runCell,
    validateForDraw: execution.validateForDraw,
    reRunResultAt: (cellId, index) => {
      // A per-tab rerun is a manual run: it cancels the refresh round, and
      // any COMMIT clears that statement's refresh error — a committed error
      // result is newer than the stale refresh failure it replaces.
      const engine = cellRefreshEngineRef.current
      engine?.noteRunStarted(cellId)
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
          cellRefreshEngineRef.current?.noteRunFinished(cellId)
        })
    },
    cancelCell,
    cancelQuery: execution.cancelQuery,
    setActiveStatement: execution.setActiveStatement,
    setCellMode,
    clearCellResult,
    setCellChartConfig: store.setCellChartConfig,
    setCellHighlightConfig: store.setCellHighlightConfig,
    setCellRefresh: store.setCellRefresh,
    resetAutoRefreshOverrides,
    refreshAllCells: () => cellRefreshEngine.refreshAll(),
    setCellPaneView,
    setFocusedCell,
    setMaximizedCellId,
    getCellsSnapshot: () => store.cellsRef.current.slice(),
    getSettings: () => ({ ...settingsRef.current }),
    getMaximizedCellId: () => maximizedCellIdRef.current,
    readRefreshState: () => cellRefreshEngine.readRefreshState(),
    readResultStatus: (cellId) => resultHydration.statusOf(cellId),
    noteResultMissing,
    flushChartSnapshots: () => cellRefreshEngine.flushPendingSnapshots(),
    applyTransition: applyTransitionPersisted,
  }

  const stateValue = useMemo<NotebookState>(
    () => ({
      cells: store.cells,
      settings,
      focusedCellId,
      maximizedCellId,
      runningCellIds: execution.runningCellIds,
    }),
    [
      store.cells,
      settings,
      focusedCellId,
      maximizedCellId,
      execution.runningCellIds,
    ],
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

  return (
    <NotebookBufferIdContext.Provider value={bufferId}>
      <NotebookPreviewContext.Provider value={preview}>
        <NotebookActionsContext.Provider value={actionsValue}>
          <NotebookStateContext.Provider value={stateValue}>
            <CellRefreshProvider value={cellRefreshEngine}>
              <CellVirtualizationProvider value={cellVirtualizationEngine}>
                <CellResultHydrationProvider value={resultHydration}>
                  <ResultTrendProvider value={resultTrendStore}>
                    {children}
                  </ResultTrendProvider>
                </CellResultHydrationProvider>
              </CellVirtualizationProvider>
            </CellRefreshProvider>
          </NotebookStateContext.Provider>
        </NotebookActionsContext.Provider>
      </NotebookPreviewContext.Provider>
    </NotebookBufferIdContext.Provider>
  )
}
