import type { CapturedExecution } from "../variables/captureExecution"
import type { QueryExecResult } from "../../../../hooks/useQueryExecution"
import { runAdaptivePollLoop } from "../../../../hooks/useAdaptivePoll"
import { runFixedIntervalPollLoop } from "../../../../utils/runFixedIntervalPollLoop"
import { sleep } from "../../../../utils/sleep"
import type {
  AutoRefresh,
  CellResult,
  DqlQueryResult,
  NotebookCell,
  SingleQueryResult,
} from "../../../../store/notebook"
import type { Timings } from "../../../../utils/questdb/types"
import {
  classifyStatements,
  type ClassifiedStatement,
} from "../../../../utils/tools/permissions"
import {
  statementRequestLimiter,
  type RequestLimiter,
} from "../../../../utils/questdb/requestLimiter"
import { eventBus } from "../../../../modules/EventBus"
import { EventType } from "../../../../modules/EventBus/types"
import { authSessionState } from "../../../../modules/OAuth2/authSessionState"
import { getQueriesFromText, normalizeQueryText } from "../../Monaco/utils"
import {
  autoRefreshIntervalMs,
  frameFetchedAt,
  NOTEBOOK_ROW_CAP,
  resolveAutoRefresh,
  singleResultFromExec,
  sqlHash,
} from "../notebookUtils"
import {
  reconcileCellResultForStatements,
  statementKeysFor,
  type StatementKey,
} from "../statementIdentity"
import {
  type ChartResult,
  resultsEquivalent,
  successResults,
  toChartResult,
  toExecResult,
} from "../DrawCanvas/drawCanvasUtils"
import {
  hasRunMarker,
  type CellResultStatus,
} from "../resultHydration/cellResultHydration"
import type { CellRefreshView as CellRefreshAgentView } from "../../../../utils/notebooks/notebookController/notebookController"
import {
  deleteCellSnapshot,
  type SnapshotRefreshState,
} from "../../../../store/notebookResults"
import { persistCellSnapshot } from "../persistCellSnapshot"
import { PerKeyListeners } from "../perKeyListeners"
import { resetChartZoom } from "../cellVirtualization/chartZoomStore"
import {
  trackNotebookExecution,
  type NotebookExecutionOutcome,
} from "../../../../modules/ConsoleEventTracker/notebookExecutionEvents"
import {
  trackMonitoringChartFailure,
  type InitialChartFailure,
} from "../../../../utils/monitoring/telemetry"

const REFRESH_MIN_MS = 2000
const REFRESH_MAX_MS = 60000
const SQL_DEBOUNCE_MS = 300
// Auto-refresh can poll every few seconds; throttle snapshot writes so a live
// cell doesn't churn IndexedDB. A reload restores the last saved frame. A
// round that leaves failures bypasses the throttle: the failure state must
// survive an immediate reload.
const SNAPSHOT_THROTTLE_MS = 10000
const INITIAL_FETCH_JITTER_MS = 300

export type CellEntryKind = "chart" | "grid"

export type CellClassifyBlock =
  | { kind: "write"; queryType: string }
  | { kind: "failed"; message: string }

export type CellFetchState = {
  queries: string[]
  queriesKey: string
  fetching: boolean
  settledKey: string | null
  // While an edited cell awaits reclassification the UI keeps showing the last
  // known class; the fresh barrier classification stays the enforcement gate.
  classifyBlock: CellClassifyBlock | null
  // Per-statement refresh channel. Grid slots report their own in-flight and
  // failure state here (old rows stay visible); chart entries re-derive
  // slotErrors from their settled frame so both views feed one
  // last_refresh_error surface.
  slotFetching: ReadonlySet<StatementKey>
  manualGridRefresh: boolean
  slotErrors: ReadonlyMap<StatementKey, string>
  cancelledSlots: ReadonlySet<StatementKey>
  // Session overlay: when a poll last returned identical rows for a slot. The
  // durable time is the result's own fetchedAt, stamped when its rows were
  // written; the status line shows the later of the two. Never persisted,
  // seeded or carried — a reload or a new entry shows the rows' fetch time
  // until the next tick.
  slotVerifiedAt: ReadonlyMap<StatementKey, number>
  // Timing of the verifying response, even when its rows are unchanged. An
  // explicit undefined means the latest response supplied no timing data.
  slotVerifiedTimings: ReadonlyMap<StatementKey, Timings | undefined>
  // The user stopped the in-flight round. Until the next round starts, a
  // chart with no data settles on a cancelled state instead of loading.
  fetchCancelled: boolean
}

// Refreshes only run statements the write gate classified as reads.
const REFRESH_READ = { background: true }

export type CellRefreshDeps = {
  // Called once per round: the variables the SQL uses are read once they
  // settle, and validation and every statement of the round are sent with them.
  captureExecution: (
    cellId: string,
    sql: string,
    signal?: AbortSignal,
    onCapture?: (bindingFor: (statement: string) => string) => void,
  ) => Promise<CapturedExecution>
  // Checks the values again that the SQL uses and whose check got no answer.
  recheckValues?: (sql: string, options: { isByUser: boolean }) => void
  setCellResult: (cellId: string, result: CellResult | undefined) => void
  getCellResult: (cellId: string) => CellResult | null | undefined
  onUnchangedGridResult?: (
    cellId: string,
    key: StatementKey,
    result: DqlQueryResult,
  ) => void
  // The variable values a cell's statement reads now, and a result was read
  // with. A statement has no binding while a value that it names can change.
  statementBinding?: (cellId: string, sql: string) => string | undefined
  // Its binding until then, if it is known what the values were.
  lastKnownBinding?: (cellId: string, sql: string) => string | undefined
  // What it reads as the user or an agent set it, known also in the meantime,
  // but not before the definitions and the stored values of lists are read.
  statementInputs?: (cellId: string, sql: string) => string | undefined
  resultBinding?: (result: SingleQueryResult) => string | undefined
  isDrawCell: (cellId: string) => boolean
  isCellRunning: (cellId: string) => boolean
  resultLoadStatus: (cellId: string) => CellResultStatus
  subscribeResultLoad: (cellId: string, listener: () => void) => () => void
  requestResultLoad: (cellId: string) => void
  noteResultMissing: (cellId: string) => void
  reviveResultLoad: (cellId: string) => void
  onSnapshotPersisted: (cellId: string, results: SingleQueryResult[]) => void
}

const QUERIES_KEY_SEPARATOR = "\u0001"

const joinQueriesKey = (queries: string[]): string =>
  queries.join(QUERIES_KEY_SEPARATOR)

const normalizedQueriesKey = (queriesKey: string): string =>
  queriesKey
    .split(QUERIES_KEY_SEPARATOR)
    .map(normalizeQueryText)
    .join(QUERIES_KEY_SEPARATOR)

const initialFetchState = (queries: string[]): CellFetchState => ({
  queries,
  queriesKey: joinQueriesKey(queries),
  fetching: false,
  settledKey: null,
  classifyBlock: null,
  slotFetching: new Set(),
  manualGridRefresh: false,
  slotErrors: new Map(),
  cancelledSlots: new Set(),
  slotVerifiedAt: new Map(),
  slotVerifiedTimings: new Map(),
  fetchCancelled: false,
})

// The chart's pending answer before the engine holds the cell's entry.
export const pendingCellFetchState = (sql: string): CellFetchState =>
  initialFetchState(getQueriesFromText(sql))

/** Whether a fetch state's queries are the statements of `sql`. */
export const fetchStateIsFor = (queriesKey: string, sql: string): boolean =>
  normalizedQueriesKey(joinQueriesKey(getQueriesFromText(sql))) ===
  normalizedQueriesKey(queriesKey)

export const deriveChartLoading = (
  state: CellFetchState,
  chartResult: ChartResult,
  resultLoading: boolean,
): boolean => {
  const hasData =
    chartResult.kind === "settled" && chartResult.results.length > 0
  const cancelled = state.fetchCancelled && !resultLoading
  return (
    state.queries.length > 0 &&
    state.classifyBlock === null &&
    !hasData &&
    !cancelled &&
    (state.settledKey !== state.queriesKey ||
      resultLoading ||
      (state.fetching && chartResult.kind !== "settled"))
  )
}

// "reconcile" re-reads the slots whose rows are not current.
type FetchReason = "settle" | "poll" | "manual" | "reconcile"

const isChartableResult = (result: SingleQueryResult): boolean =>
  result.type === "dql" && !result.truncated && result.dataset.length > 0

const resultsByKey = (
  frame: CellResult | null | undefined,
): Map<StatementKey, SingleQueryResult> => {
  const results = frame?.results ?? []
  const keys = statementKeysFor(results.map((r) => r.query))
  return new Map(keys.map((key, index) => [key, results[index]]))
}

// An executed slot whose rows came back unchanged keeps the result it has and
// records the verifying poll in the overlay. Carried and failed slots were not
// verified by this round.
const verifiedSlots = (
  entry: Entry,
  out: QueryExecResult[],
  carriedResults: Array<SingleQueryResult | undefined>,
): Pick<CellFetchState, "slotVerifiedAt" | "slotVerifiedTimings"> => {
  const now = Date.now()
  const slotKeys = statementKeysFor(entry.state.queries)
  const slotVerifiedAt = new Map(entry.state.slotVerifiedAt)
  const slotVerifiedTimings = new Map(entry.state.slotVerifiedTimings)
  out.forEach((result, index) => {
    if (result.type === "error" || carriedResults[index]) return
    slotVerifiedAt.set(slotKeys[index], now)
    slotVerifiedTimings.set(slotKeys[index], result.timings)
  })
  return { slotVerifiedAt, slotVerifiedTimings }
}

const errorMessage = (cause: unknown): string => {
  if (typeof cause === "string" && cause) return cause
  if (cause instanceof Error && cause.message) return cause.message
  return "Query failed"
}

// The server never executed the statement, e.g. because the SSO session could
// not be renewed. Like an aborted request, it says nothing about the data.
const isNotExecuted = (result: QueryExecResult): boolean =>
  result.type === "error" && result.requestNotSent === true

const errorExecResult = (
  query: string,
  cause: unknown,
  effectiveQuery?: string,
): QueryExecResult => ({
  type: "error",
  query,
  ...(effectiveQuery !== undefined && { effectiveQuery }),
  columns: [],
  dataset: [],
  count: 0,
  error: errorMessage(cause),
})

export type CellRefreshEngineOptions = {
  initialFetchJitterMs?: number
  requestLimiter?: RequestLimiter
}

const coversEditorStatements = (
  result: CellResult | null | undefined,
  queries: string[],
): boolean =>
  result != null &&
  result.results.length === queries.length &&
  result.results.every(
    (entry, i) =>
      normalizeQueryText(entry.query) === normalizeQueryText(queries[i]),
  )

// Editor-only cells are never entries: charts are entries by mode, grids only
// while they show (or expect) a result frame. The grid engine never
// bootstraps — the first frame always comes from the run path.
const entryKindFor = (cell: NotebookCell): CellEntryKind | null => {
  if (cell.type === "markdown") return null
  if (cell.mode === "draw") return "chart"
  if (cell.result != null || hasRunMarker(cell)) return "grid"
  return null
}

type EntrySyncKey = Pick<
  NotebookCell,
  "id" | "value" | "autoRefresh" | "deferInitialDraw"
> & {
  kind: CellEntryKind
}

const sameEntryCells = (
  previous: EntrySyncKey[],
  eligible: Array<{ cell: NotebookCell; kind: CellEntryKind }>,
): boolean =>
  previous.length === eligible.length &&
  eligible.every(
    ({ cell, kind }, index) =>
      previous[index].id === cell.id &&
      previous[index].value === cell.value &&
      previous[index].autoRefresh === cell.autoRefresh &&
      previous[index].deferInitialDraw === cell.deferInitialDraw &&
      previous[index].kind === kind,
  )

const slotErrorsSignature = (
  slotErrors: ReadonlyMap<StatementKey, string>,
): string =>
  JSON.stringify(
    [...slotErrors.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  )

const NO_ERRORS_SIG = slotErrorsSignature(new Map())

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  Object.getPrototypeOf(value) === Object.prototype

const sameStateValue = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true
  if (a instanceof Set && b instanceof Set) {
    return a.size === b.size && [...a].every((value) => b.has(value))
  }
  if (a instanceof Map && b instanceof Map) {
    return (
      a.size === b.size &&
      [...a].every(([key, value]) => b.has(key) && Object.is(b.get(key), value))
    )
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return (
      a.length === b.length && a.every((value, i) => Object.is(value, b[i]))
    )
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a)
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => Object.is(a[key], b[key]))
    )
  }
  return false
}

// A statement slot's rows are current when read with the variable values the
// statement reads now. `desired` is the last target whose values were all known,
// and `inputs` what was set for it. While other inputs are set and their values
// are still to come, these inputs are the target: a round starts, and waits. For
// a slot that is first seen in the meantime, the target is `lastKnown`, if any.
// A slot that the user stopped, or whose read failed, is on hold until the user
// asks for it or the statement reads something else: other inputs are set, or its
// target is another one. If that was not known yet, it is the first one to come.
type SlotTarget = {
  desired?: string
  lastKnown?: string
  inputs?: string
  hold?: { inputs?: string; target?: string }
}

type RoundExecution = {
  outcome: NotebookExecutionOutcome
  // When the variables of the round had their values. The wait for them says
  // nothing about how often its statements can be read.
  startedAt?: number
}

type Entry = {
  kind: CellEntryKind
  cellId: string
  sql: string
  autoRefresh: AutoRefresh
  deferInitialDraw: boolean
  visible: boolean
  pendingManualRefresh: boolean
  manualRefreshInFlight: boolean
  // Only slots this round intends to read. Their targets can be unknown
  // until the round captures the declarations for validation and execution.
  roundTargets: Map<StatementKey, string | undefined>
  // A grid round swapped rows in that are not on disk yet.
  unsavedCommit: boolean
  // A zero-survivor collapse dropped the display but kept the disk snapshot;
  // the next settle with no result asks hydration for a non-destructive
  // revive, so undo gets its rows back.
  snapshotRetained: boolean
  ensureAttempted: boolean
  lastFetchedAt: number
  // The interval the running loop last settled on, back to the floor on an
  // auto-refresh change. A restarted loop waits out the rest of it before its
  // first tick.
  pollIntervalMs: number
  state: CellFetchState
  sqlDebounce: ReturnType<typeof setTimeout> | null
  pendingSql: string | null
  inFlight: AbortController | null
  execution: RoundExecution
  slotAborts: Map<StatementKey, AbortController>
  classifyAbort: AbortController | null
  poll: AbortController | null
  pollKey: string | null
  resultLoadUnsubscribe: (() => void) | null
  lastSnapshotAt: number
  persistedResults: WeakMap<SingleQueryResult[], string>
  lastPersistedErrorsSig: string | null
  lastClearedSqlHash: string | null
  pendingSnapshot: { results: SingleQueryResult[]; durationMs: number } | null
  snapshotTimer: ReturnType<typeof setTimeout> | null
}

// Until then a round has sent nothing, and it reads whatever values come.
const hasValues = ({ inFlight, execution }: Entry): boolean =>
  inFlight !== null && execution.startedAt !== undefined

// The check of a cell says that it writes, and before that the result of one of
// its statements does. One that was deleted during its run leaves a result.
const hasWrite = ({ state }: Entry, frame: CellResult | null | undefined) =>
  state.classifyBlock?.kind === "write" ||
  (frame &&
    reconcileCellResultForStatements(frame, state.queries)?.results.some(
      ({ type }) => type === "ddl" || type === "dml",
    ))

// What a round marks before the check: a statement without rows can be a write.
const marks = ({ roundTargets }: Entry, frame?: CellResult | null) => {
  const rows = resultsByKey(frame)
  return [...roundTargets.keys()].filter((key) => rows.get(key)?.type === "dql")
}

export class CellRefreshEngine {
  private initialExecutions = new Set<string>()
  private initialChartOutcomes = new Set<string>()
  private entries = new Map<string, Entry>()
  private listeners = new PerKeyListeners()
  private visibilityByCell = new Map<string, boolean>()
  private lastSyncedEntryCells: EntrySyncKey[] | null = null
  private autoRefreshDefault: AutoRefresh | undefined
  private documentHidden = false
  private limitRequest: RequestLimiter
  private initialFetchJitterMs: number
  private pendingRefreshSeeds = new Map<string, SnapshotRefreshState>()
  // Runs in flight per cell, from noteRunStarted to noteRunFinished. A count,
  // not a flag: a superseded run's finish must not reopen the gate while its
  // replacement still runs. Keyed outside the entries so a run on a cell whose
  // entry appears mid-run (first run of an editor-only cell) is still covered.
  private pendingRunCounts = new Map<string, number>()
  // Per cell, so a Stop outlives an entry that appears or changes kind.
  private targets = new Map<string, Map<StatementKey, SlotTarget>>()
  // Rows that do not say what they were read with (an error, an old result)
  // count as read for what was set when the engine first saw them.
  private assumedBindings = new WeakMap<SingleQueryResult, string | undefined>()
  private stopOnSessionEnd: (() => void) | null = null

  private refreshHandler = (payload?: { cellId?: string }) => {
    if (payload?.cellId) void this.refresh(payload.cellId)
  }

  private documentVisibilityHandler = () => {
    const hidden = document.hidden
    if (hidden === this.documentHidden) return
    this.documentHidden = hidden
    for (const entry of this.entries.values()) {
      if (hidden) this.updatePoll(entry)
      else if (entry.visible) this.resume(entry)
    }
  }

  constructor(
    private bufferId: number,
    private getDeps: () => CellRefreshDeps,
    options: CellRefreshEngineOptions = {},
  ) {
    this.limitRequest = options.requestLimiter ?? statementRequestLimiter
    this.initialFetchJitterMs =
      options.initialFetchJitterMs ?? INITIAL_FETCH_JITTER_MS
  }

  attach() {
    eventBus.subscribe(
      EventType.NOTEBOOK_CELL_REFRESH_CHART,
      this.refreshHandler,
    )
    // Session end aborts every request before React unmounts this engine.
    // Rounds settling with those aborts would be recorded as refresh errors
    // or delete chart snapshots, so tear down first and drop them.
    this.stopOnSessionEnd?.()
    this.stopOnSessionEnd = authSessionState.beforeEnd(() => this.destroy())
    if (typeof document !== "undefined") {
      this.documentHidden = document.hidden
      document.addEventListener(
        "visibilitychange",
        this.documentVisibilityHandler,
      )
    }
  }

  destroy() {
    this.stopOnSessionEnd?.()
    this.stopOnSessionEnd = null
    eventBus.unsubscribe(
      EventType.NOTEBOOK_CELL_REFRESH_CHART,
      this.refreshHandler,
    )
    if (typeof document !== "undefined") {
      document.removeEventListener(
        "visibilitychange",
        this.documentVisibilityHandler,
      )
    }
    for (const cellId of [...this.entries.keys()]) {
      this.removeEntry(cellId, "teardown")
    }
    this.visibilityByCell.clear()
    this.pendingRefreshSeeds.clear()
    this.pendingRunCounts.clear()
    this.targets.clear()
    this.lastSyncedEntryCells = null
  }

  sync(cells: NotebookCell[], autoRefreshDefault?: AutoRefresh) {
    const eligible = cells.flatMap((cell) => {
      const kind = entryKindFor(cell)
      return kind === null ? [] : [{ cell, kind }]
    })
    const defaultChanged = autoRefreshDefault !== this.autoRefreshDefault
    this.autoRefreshDefault = autoRefreshDefault
    if (
      !defaultChanged &&
      this.lastSyncedEntryCells &&
      sameEntryCells(this.lastSyncedEntryCells, eligible)
    )
      return
    this.lastSyncedEntryCells = eligible.map(({ cell, kind }) => ({
      id: cell.id,
      value: cell.value,
      autoRefresh: cell.autoRefresh,
      deferInitialDraw: cell.deferInitialDraw,
      kind,
    }))
    const present = new Set<string>()
    for (const { cell, kind } of eligible) {
      present.add(cell.id)
      const entry = this.entries.get(cell.id)
      if (entry && entry.kind !== kind) {
        this.removeEntry(cell.id, "modeExited")
        this.createEntry(cell, kind)
      } else if (entry) {
        this.updateEntry(entry, cell)
      } else {
        this.createEntry(cell, kind)
      }
    }
    const cellIds = new Set(cells.map((cell) => cell.id))
    for (const cellId of [...this.entries.keys()]) {
      if (!present.has(cellId)) {
        this.removeEntry(
          cellId,
          cellIds.has(cellId) ? "modeExited" : "cellDeleted",
        )
      }
    }
    // Visibility follows the CELL, not the entry: a chart→grid→chart toggle
    // recreates the entry while the cell never leaves the viewport, so the
    // observer won't re-report it. Only a deleted cell drops its record.
    for (const cellId of [...this.visibilityByCell.keys()]) {
      if (!cellIds.has(cellId)) this.visibilityByCell.delete(cellId)
    }
    for (const cellId of [...this.pendingRefreshSeeds.keys()]) {
      if (!cellIds.has(cellId)) this.pendingRefreshSeeds.delete(cellId)
    }
    for (const cellId of [...this.pendingRunCounts.keys()]) {
      if (!cellIds.has(cellId)) this.pendingRunCounts.delete(cellId)
    }
    for (const cellId of [...this.targets.keys()]) {
      if (!cellIds.has(cellId)) this.targets.delete(cellId)
    }
  }

  // The cell's refresh button: a deliberate user action, so a pending edit is
  // promoted past its debounce and the frame is persisted immediately rather
  // than waiting out the poll throttle. The manual flag shields the round
  // from the poll loop's ticks until it settles.
  refresh(cellId: string): Promise<void> {
    const entry = this.entries.get(cellId)
    if (!entry) return Promise.resolve()
    this.promotePendingSql(entry)
    entry.manualRefreshInFlight = true
    return this.fetchOnce(entry, "manual").then(() => undefined)
  }

  // Cancel acts per statement. After the barrier it aborts that slot's
  // execution; before the barrier it drops the execution intent only — the
  // validation still completes, so the barrier settles with every class known
  // and one DDL/DML statement still blocks the cell. A round that waits for its
  // values with nothing left to read ends.
  // Stops a chart's in-flight round. The marker lets a chart with no data
  // settle on a cancelled state instead of spinning; the next round clears it.
  // The stop counts as the round's end, so a poll restarted by a reveal waits
  // a full interval instead of re-sending the stopped query at once.
  cancelChartFetch(cellId: string) {
    const entry = this.entries.get(cellId)
    if (!entry || entry.kind !== "chart" || !entry.inFlight) return
    this.holdStopped(cellId, entry.state.queries)
    this.abortRound(entry)
    entry.manualRefreshInFlight = false
    entry.lastFetchedAt = Date.now()
    this.setState(entry, { fetchCancelled: true })
  }

  cancelSlot(cellId: string, statementKey: StatementKey) {
    const entry = this.entries.get(cellId)
    if (!entry || entry.kind !== "grid") return
    if (!entry.inFlight) return
    entry.slotAborts.get(statementKey)?.abort()
    if (entry.roundTargets.delete(statementKey))
      this.holdStopped(cellId, entry.state.queries, statementKey)
    const cancelledSlots = new Set(entry.state.cancelledSlots)
    cancelledSlots.add(statementKey)
    this.setState(entry, { cancelledSlots })
    this.endSlotFetching(entry, statementKey)
    if (entry.roundTargets.size === 0 && !hasValues(entry))
      entry.inFlight.abort()
  }

  refreshAll(): { refreshed: number; skippedWrites: number } {
    let refreshed = 0
    let skippedWrites = 0
    for (const entry of this.entries.values()) {
      if (
        entry.kind === "grid" &&
        entry.state.classifyBlock?.kind === "write"
      ) {
        skippedWrites++
        continue
      }
      refreshed++
      if (!entry.visible || this.documentHidden) {
        entry.pendingManualRefresh = true
        continue
      }
      // A repeat click must not abort the fetch the previous click started; a
      // background poll fetch queried pre-click state, so supersede it.
      if (hasValues(entry) && entry.manualRefreshInFlight) continue
      this.forceRefresh(entry)
    }
    return { refreshed, skippedWrites }
  }

  // The variables changed: visible cells re-read the rows read with other
  // values.
  variablesChanged() {
    for (const entry of this.entries.values()) this.reconcile(entry)
  }

  // A selection repeated the current value: the matching cells drop their
  // holds and re-read rows read with other values.
  refreshStale(match: (cellId: string, sql: string) => boolean) {
    for (const entry of this.entries.values()) {
      if (!match(entry.cellId, entry.pendingSql ?? entry.sql)) continue
      this.releaseHolds(entry.cellId)
      const hadFailedClassify = entry.state.classifyBlock?.kind === "failed"
      if (hadFailedClassify)
        this.clearFailedClassify(
          entry,
          this.getDeps().getCellResult(entry.cellId),
        )
      this.reconcile(entry, hadFailedClassify)
    }
  }

  /** The user stopped the cell's run: its rows stay for the current values. */
  noteCellStopped(cellId: string, cell?: NotebookCell) {
    const entry = this.entries.get(cellId)
    const queries =
      entry?.state.queries ?? getQueriesFromText(cell?.value ?? "")
    if (
      entry?.kind === "chart" &&
      entry.state.settledKey !== entry.state.queriesKey
    )
      this.setState(entry, { fetchCancelled: true })
    this.holdStopped(cellId, queries)
  }

  private holdStopped(cellId: string, queries: string[], only?: StatementKey) {
    const { getCellResult, statementBinding, statementInputs } = this.getDeps()
    this.noteTargets(cellId, queries, getCellResult(cellId))
    statementKeysFor(queries).forEach((key, index) => {
      if (only !== undefined && key !== only) return
      this.slotTarget(cellId, key).hold = {
        inputs: statementInputs?.(cellId, queries[index]),
        target: statementBinding?.(cellId, queries[index]),
      }
    })
  }

  private releaseHolds(cellId: string) {
    for (const slot of this.targets.get(cellId)?.values() ?? [])
      slot.hold = undefined
  }

  private slotTarget(cellId: string, key: StatementKey): SlotTarget {
    const slots =
      this.targets.get(cellId) ?? new Map<StatementKey, SlotTarget>()
    this.targets.set(cellId, slots)
    const slot = slots.get(key) ?? {}
    slots.set(key, slot)
    return slot
  }

  resultBinding(result: SingleQueryResult): string | undefined {
    return (
      this.getDeps().resultBinding?.(result) ?? this.assumedBindings.get(result)
    )
  }

  // What a slot's rows were read with; a stopped statement has none.
  private observedBinding(
    result: SingleQueryResult | undefined,
    slot: SlotTarget,
    assumed = slot.desired,
  ): string | undefined {
    if (result?.type !== "dql" && result?.type !== "error") return undefined
    if (result.type === "error" && result.stoppedByUser) return undefined
    const read = this.resultBinding(result) ?? slot.desired ?? assumed
    this.assumedBindings.set(result, read)
    return read
  }

  private clearFailedClassify(
    entry: Entry,
    frame: CellResult | null | undefined,
  ) {
    if (entry.state.classifyBlock?.kind !== "failed") return
    const unframedChart =
      entry.kind === "chart" &&
      !coversEditorStatements(frame, entry.state.queries)
    this.setState(entry, {
      classifyBlock: null,
      ...(unframedChart ? { settledKey: null } : {}),
    })
  }

  // Moves each slot to the current target, ends the hold of anything else, and
  // returns the targets that are not on hold. What a grid's refresh failed with
  // ends with the hold, on disk too. A released grid has an empty hold until its
  // rows are back: that fits no value, so both end then.
  private noteTargets(
    cellId: string,
    queries: string[],
    frame: CellResult | null | undefined,
  ): Map<StatementKey, string> {
    const deps = this.getDeps()
    const results = resultsByKey(frame)
    const targets = new Map<StatementKey, string>()
    const entry = this.entries.get(cellId)
    const errors = entry?.state.slotErrors
    let bindingsChanged = false
    statementKeysFor(queries).forEach((key, index) => {
      const sql = queries[index]
      const desired = deps.statementBinding?.(cellId, sql)
      const inputs = deps.statementInputs?.(cellId, sql)
      const slot = this.slotTarget(cellId, key)
      const prevDesired = slot.desired
      const prevInputs = slot.inputs
      slot.lastKnown ??= deps.lastKnownBinding?.(cellId, sql)
      slot.inputs ??= inputs
      const assumed = slot.inputs === inputs ? desired : slot.inputs
      this.observedBinding(results.get(key), slot, desired && assumed)
      const { hold } = slot
      let holdReleased = false
      if (hold) {
        hold.target ??= desired
        if (
          hold.inputs !== inputs ||
          hold.target !== (desired ?? hold.target)
        ) {
          const isGrid = entry?.kind === "grid"
          if (isGrid) this.clearSlotError(entry, key)
          slot.hold = frame || !isGrid ? undefined : {}
          holdReleased = true
        }
      }
      if (desired !== undefined) Object.assign(slot, { desired, inputs })
      if (
        holdReleased ||
        (!slot.hold &&
          ((prevInputs !== undefined && prevInputs !== inputs) ||
            (prevDesired !== undefined &&
              desired !== undefined &&
              prevDesired !== desired)))
      )
        bindingsChanged = true
      const known = slot.desired ?? slot.lastKnown
      const target = slot.inputs === inputs ? known : inputs
      if (!slot.hold && target !== undefined) targets.set(key, target)
    })
    if (entry && bindingsChanged) this.clearFailedClassify(entry, frame)
    if (entry && entry.state.slotErrors !== errors)
      this.persistGridFrame(entry, true)
    return targets
  }

  // A visible cell the foreground does not own re-reads stale results by
  // statement identity unless the slot holds its target. Grids can carry
  // executed results across edits. Charts reconcile a complete frame.
  // A round for an older target is superseded, and the next one also reads what
  // a refresh or a tick asked it for. One that still waits for its values, seen
  // or not, reads these too. Any other ends first, and its end reconciles again.
  private reconcile(entry: Entry, failedClassifyCleared = false) {
    const { cellId } = entry
    const { queries, queriesKey } = entry.state
    const frame = this.getDeps().getCellResult(cellId)
    const hadFailedClassify = entry.state.classifyBlock?.kind === "failed"
    const targets = this.noteTargets(cellId, queries, frame)
    const retryClassify =
      failedClassifyCleared ||
      (hadFailedClassify && entry.state.classifyBlock === null)
    const isWaiting = entry.inFlight !== null && !hasValues(entry)
    const isEdited =
      entry.pendingSql !== null &&
      joinQueriesKey(getQueriesFromText(entry.pendingSql)) !== queriesKey
    if (
      (!isWaiting && (!entry.visible || this.documentHidden || isEdited)) ||
      this.foregroundOwnsCell(cellId) ||
      (entry.kind === "grid" && hasWrite(entry, frame))
    )
      return
    if (entry.kind === "chart" && !coversEditorStatements(frame, queries)) {
      const needsSettle =
        entry.ensureAttempted &&
        entry.resultLoadUnsubscribe === null &&
        entry.state.settledKey !== queriesKey &&
        entry.state.classifyBlock === null &&
        !entry.deferInitialDraw
      // A chart stopped or blocked on a failed classify before drawing draws for new values.
      if (
        (entry.state.fetchCancelled || retryClassify || needsSettle) &&
        !entry.inFlight &&
        targets.size > 0
      )
        void this.fetchOnce(entry, "settle")
      return
    }
    const outdated = [...targets].some(
      ([key, target]) => (entry.roundTargets.get(key) ?? target) !== target,
    )
    const results = resultsByKey(frame)
    const readWith = (key: StatementKey) =>
      this.observedBinding(results.get(key), this.slotTarget(cellId, key))
    const stale = new Map<StatementKey, string | undefined>()
    if (outdated) {
      // A pick by itself only reads rows that were read with another value, and
      // none that are on hold.
      for (const [key, target] of entry.roundTargets)
        if (
          target === undefined ||
          this.slotTarget(cellId, key).hold ||
          (readWith(key) ?? target) === target
        )
          stale.set(key, undefined)
      this.abortRound(entry)
      entry.manualRefreshInFlight = false
    }
    targets.forEach((target, key) => {
      if (stale.has(key) || entry.roundTargets.get(key) === target) return
      const read = readWith(key)
      if (read !== undefined && read !== target) stale.set(key, target)
    })
    if (stale.size === 0) return
    if (entry.inFlight && !hasValues(entry)) {
      entry.roundTargets = new Map([...stale, ...entry.roundTargets])
      entry.manualRefreshInFlight = true
      this.setState(entry, {
        slotFetching: new Set(marks(entry, frame)),
        manualGridRefresh: true,
      })
      return
    }
    if (entry.inFlight || entry.manualRefreshInFlight) return
    entry.manualRefreshInFlight = true
    void this.fetchOnce(entry, "reconcile", stale)
  }

  private forceRefresh(entry: Entry) {
    if (!entry.visible || this.documentHidden) {
      entry.pendingManualRefresh = true
      return
    }
    entry.pendingManualRefresh = false
    this.promotePendingSql(entry)
    this.abortRound(entry)
    entry.manualRefreshInFlight = true
    if (this.shouldPoll(entry)) {
      entry.lastFetchedAt = 0
      entry.poll?.abort()
      entry.poll = null
      entry.pollKey = null
      this.updatePoll(entry)
    } else {
      void this.fetchOnce(entry, "manual")
    }
  }

  private promotePendingSql(entry: Entry) {
    if (entry.sqlDebounce) {
      clearTimeout(entry.sqlDebounce)
      entry.sqlDebounce = null
    }
    const sql = entry.pendingSql
    entry.pendingSql = null
    if (sql == null || sql === entry.sql) return
    this.applySqlState(entry, sql)
  }

  // Called by the notebook's cell visibility observer. Hiding pauses the poll
  // (in-flight fetches finish and land); revealing resumes it, fetching
  // immediately when the data is older than the cell's interval.
  setVisible(cellId: string, visible: boolean) {
    this.visibilityByCell.set(cellId, visible)
    const entry = this.entries.get(cellId)
    if (!entry || entry.visible === visible) return
    entry.visible = visible
    if (visible) this.resume(entry)
    else this.updatePoll(entry)
  }

  setOnlyVisible(cellIds: string[]) {
    const visible = new Set(cellIds)
    for (const cellId of this.entries.keys()) {
      if (!visible.has(cellId)) this.setVisible(cellId, false)
    }
    for (const cellId of cellIds) this.setVisible(cellId, true)
  }

  requestHydrate(cellId: string) {
    const entry = this.entries.get(cellId)
    if (!entry || entry.ensureAttempted) return
    this.ensureData(entry)
  }

  private resume(entry: Entry) {
    if (entry.pendingManualRefresh) {
      this.forceRefresh(entry)
      return
    }
    this.ensureData(entry)
  }

  getState(cellId: string): CellFetchState | undefined {
    const entry = this.entries.get(cellId)
    if (!entry) return undefined
    return entry.state
  }

  isRefreshing(cellId: string): boolean {
    return this.entries.get(cellId)?.state.fetching ?? false
  }

  // The agent-facing view of every live entry: charts and grids alike report
  // in-flight state and their last refresh failure from the same channel.
  readRefreshState(): ReadonlyMap<string, CellRefreshAgentView> {
    const out = new Map<string, CellRefreshAgentView>()
    for (const entry of this.entries.values()) {
      const firstError = [...entry.state.slotErrors.values()][0]
      const targets = this.targets.get(entry.cellId)
      const heldStatements =
        entry.kind === "chart" && !entry.state.fetching && targets
          ? [...targets].flatMap(([key, { hold }]) => (hold ? [key] : []))
          : []
      out.set(entry.cellId, {
        refreshing: entry.state.fetching,
        ...(heldStatements.length > 0 && {
          heldStatements: new Set(heldStatements),
        }),
        ...(firstError !== undefined ? { lastRefreshError: firstError } : {}),
        ...(entry.state.classifyBlock?.kind === "write"
          ? { autoRefreshBlocked: "contains_write" as const }
          : {}),
      })
    }
    return out
  }

  countWriteBlockedGrids(): number {
    let count = 0
    for (const entry of this.entries.values()) {
      if (entry.kind === "grid" && entry.state.classifyBlock?.kind === "write")
        count++
    }
    return count
  }

  subscribe(cellId: string, listener: () => void): () => void {
    return this.listeners.subscribe(cellId, listener)
  }

  // Persisted refresh errors and fetch times re-enter the channel on
  // hydration, so a reload never hides a failed refresh or restamps old rows
  // with the save time. Seeds may arrive before the entry exists.
  seedRefreshState(cellId: string, seed: SnapshotRefreshState) {
    const entry = this.entries.get(cellId)
    if (!entry) {
      this.pendingRefreshSeeds.set(cellId, seed)
      return
    }
    this.applyRefreshSeed(entry, seed)
  }

  // A completed run replaces the frame wholesale — every refresh failure it
  // could describe is gone with it, and so is a throttle-blocked refresh
  // frame: flushing that later would overwrite the run's own snapshot with
  // pre-run rows. The run persisted just now, so the throttle window restarts.
  noteCellRan(cellId: string) {
    const entry = this.entries.get(cellId)
    if (!entry) return
    this.dropPendingSnapshot(entry)
    entry.lastSnapshotAt = Date.now()
    // The run's own record replaced the disk copy, and it carries no
    // refreshErrors.
    entry.lastPersistedErrorsSig = NO_ERRORS_SIG
    // The overlay describes rounds the run just superseded; the run's rows
    // carry their own fetch time.
    if (
      entry.state.slotErrors.size === 0 &&
      entry.state.slotVerifiedAt.size === 0
    )
      return
    this.setState(entry, {
      slotErrors: new Map(),
      slotVerifiedAt: new Map(),
      slotVerifiedTimings: new Map(),
    })
  }

  // A per-statement rerun replaces one slot and persists the whole frame, so
  // a throttle-blocked pre-rerun frame is stale wholesale; only that
  // statement's refresh failure is. The rerun's own record carries no
  // refreshErrors, so surviving sibling failures must be written back here —
  // otherwise a reload would show them as clean over stale rows.
  noteStatementRan(cellId: string, statementKey: StatementKey) {
    const entry = this.entries.get(cellId)
    if (!entry) return
    this.dropPendingSnapshot(entry)
    entry.lastSnapshotAt = Date.now()
    // The rerun's own record replaced the disk copy, and it carries no
    // refreshErrors.
    entry.lastPersistedErrorsSig = NO_ERRORS_SIG
    this.clearSlotError(entry, statementKey)
    this.clearSlotVerified(entry, statementKey)
    if (entry.state.slotErrors.size > 0) this.persistGridFrame(entry, true)
  }

  // A run start always wins over a refresh: the in-flight round is cancelled,
  // and the pending-run count keeps new rounds out for the run's WHOLE span —
  // the classification barrier included, where isCellRunning is still false.
  // A whole-cell Run is an explicit request: it drops the cell's Stops.
  noteRunStarted(cellId: string, singleStatement = false) {
    this.pendingRunCounts.set(
      cellId,
      (this.pendingRunCounts.get(cellId) ?? 0) + 1,
    )
    if (!singleStatement) this.releaseHolds(cellId)
    const entry = this.entries.get(cellId)
    if (!entry) return
    if (!singleStatement && entry.state.fetchCancelled)
      this.setState(entry, { fetchCancelled: false })
    this.abortRound(entry)
    entry.manualRefreshInFlight = false
  }

  // Balances noteRunStarted on EVERY outcome — denied, skipped, superseded,
  // thrown included. A leaked count would not corrupt data; it would silently
  // disable refresh for the cell, so the caller wires this in a finally.
  // Once the last run ends, the cell reconciles against the live editor.
  noteRunFinished(cellId: string, currentCell?: NotebookCell) {
    const count = this.pendingRunCounts.get(cellId) ?? 0
    if (count > 1) {
      this.pendingRunCounts.set(cellId, count - 1)
      return
    }
    this.pendingRunCounts.delete(cellId)
    // A first Run's entry appears with the next sync, which reconciles it.
    const entry = this.entries.get(cellId)
    if (!entry) return
    // The editor can be ahead of the last sync.
    if (currentCell) this.updateEntry(entry, currentCell)
    // A Draw cell first shown or edited during the run still needs to settle.
    if (
      entry.kind === "chart" &&
      entry.state.settledKey !== entry.state.queriesKey &&
      entry.visible &&
      !this.documentHidden &&
      entry.pendingSql === null
    )
      this.ensureData(entry, true)
    this.reconcile(entry)
  }

  private foregroundOwnsCell(cellId: string): boolean {
    return (
      this.pendingRunCounts.has(cellId) || this.getDeps().isCellRunning(cellId)
    )
  }

  private applyRefreshSeed(entry: Entry, seed: SnapshotRefreshState) {
    const slotKeys = new Set(statementKeysFor(entry.state.queries))
    const slotErrors = new Map(entry.state.slotErrors)
    const patch: Partial<CellFetchState> = {}
    for (const { statementKey, message } of seed.refreshErrors ?? []) {
      if (!slotKeys.has(statementKey)) continue
      slotErrors.set(statementKey, message)
      patch.slotErrors = slotErrors
    }
    if (Object.keys(patch).length > 0) this.setState(entry, patch)
  }

  private createEntry(cell: NotebookCell, kind: CellEntryKind) {
    const queries = getQueriesFromText(cell.value)
    const entry: Entry = {
      kind,
      cellId: cell.id,
      deferInitialDraw: cell.deferInitialDraw === true,
      sql: cell.value,
      autoRefresh: resolveAutoRefresh(
        cell.autoRefresh,
        this.autoRefreshDefault,
      ),
      state: initialFetchState(queries),
      visible: this.visibilityByCell.get(cell.id) ?? false,
      pendingManualRefresh: false,
      manualRefreshInFlight: false,
      roundTargets: new Map(),
      unsavedCommit: false,
      snapshotRetained: false,
      ensureAttempted: false,
      lastFetchedAt: 0,
      pollIntervalMs: REFRESH_MIN_MS,
      sqlDebounce: null,
      pendingSql: null,
      inFlight: null,
      execution: { outcome: "not_started" },
      slotAborts: new Map(),
      classifyAbort: null,
      poll: null,
      pollKey: null,
      resultLoadUnsubscribe: null,
      lastSnapshotAt: 0,
      persistedResults: new WeakMap(),
      lastPersistedErrorsSig: null,
      lastClearedSqlHash: null,
      pendingSnapshot: null,
      snapshotTimer: null,
    }
    this.entries.set(cell.id, entry)
    const seed = this.pendingRefreshSeeds.get(cell.id)
    if (seed) {
      this.pendingRefreshSeeds.delete(cell.id)
      this.applyRefreshSeed(entry, seed)
    }
    if (kind === "grid") this.ensureClassified(entry)
    if (entry.visible) this.ensureData(entry)
  }

  private updateEntry(entry: Entry, cell: NotebookCell) {
    // Deferral belongs to the initial transfer. applySqlState clears it when
    // the user edits the SQL, and so does a drawn frame clearing the cell's
    // flag; later unrelated syncs must not re-arm it.
    if (cell.deferInitialDraw !== true) entry.deferInitialDraw = false
    const autoRefresh = resolveAutoRefresh(
      cell.autoRefresh,
      this.autoRefreshDefault,
    )
    if (autoRefresh !== entry.autoRefresh) {
      entry.autoRefresh = autoRefresh
      entry.pollIntervalMs = REFRESH_MIN_MS
      this.updatePoll(entry)
    }
    const target = entry.pendingSql ?? entry.sql
    if (cell.value === target) return
    entry.pendingSql = cell.value
    if (entry.sqlDebounce) clearTimeout(entry.sqlDebounce)
    entry.sqlDebounce = setTimeout(() => {
      entry.sqlDebounce = null
      const sql = entry.pendingSql
      entry.pendingSql = null
      if (sql != null && sql !== entry.sql) this.applySql(entry, sql)
      else if (sql === entry.sql) this.settleUnchangedSql(entry)
    }, SQL_DEBOUNCE_MS)
  }

  private removeEntry(
    cellId: string,
    reason: "cellDeleted" | "modeExited" | "teardown",
  ) {
    const entry = this.entries.get(cellId)
    if (!entry) return
    if (entry.sqlDebounce) clearTimeout(entry.sqlDebounce)
    const pending = entry.pendingSnapshot
    this.dropPendingSnapshot(entry)
    if (reason === "teardown" && pending) {
      entry.lastSnapshotAt = 0
      this.queueSnapshot(entry, pending.results, pending.durationMs)
    }
    this.stopResultLoadWait(entry)
    if (reason !== "teardown") entry.unsavedCommit = false
    this.abortRound(entry)
    entry.classifyAbort?.abort()
    entry.classifyAbort = null
    entry.poll?.abort()
    this.entries.delete(cellId)
    // Subscribers re-derive from the now-missing state and settle on idle, so
    // the toolbar is not stranded spinning after the entry is gone.
    this.notify(cellId)
  }

  // Superseding a round also clears its progress flags: the aborted round's
  // finishRound no-ops (inFlight is nulled here), so nothing else would — a
  // replacement round deferred behind the poll jitter can die with the poll,
  // and `fetching` would stay stuck on for a hidden cell.
  private abortRound(entry: Entry) {
    entry.inFlight?.abort()
    entry.inFlight = null
    entry.roundTargets.clear()
    // The disk copy follows the rows the aborted round already swapped in.
    if (entry.unsavedCommit) this.persistGridFrame(entry, true)
    for (const abort of entry.slotAborts.values()) abort.abort()
    entry.slotAborts.clear()
    if (entry.state.fetching || entry.state.slotFetching.size > 0) {
      this.setState(entry, {
        fetching: false,
        slotFetching: new Set(),
        manualGridRefresh: false,
      })
    }
  }

  private applySqlState(entry: Entry, sql: string) {
    entry.deferInitialDraw = false
    this.abortRound(entry)
    entry.manualRefreshInFlight = false
    this.stopResultLoadWait(entry)
    entry.sql = sql
    entry.lastFetchedAt = 0
    // The snapshot throttle window belongs to the previous SQL, and so does a
    // pending frame it blocked — the next save must not inherit either.
    entry.lastSnapshotAt = 0
    this.dropPendingSnapshot(entry)
    const queries = getQueriesFromText(sql)
    const queriesKey = joinQueriesKey(queries)
    const sameQueries =
      entry.state.settledKey !== null &&
      normalizedQueriesKey(entry.state.settledKey) ===
        normalizedQueriesKey(queriesKey)
    if (
      entry.kind === "chart" &&
      normalizedQueriesKey(entry.state.queriesKey) !==
        normalizedQueriesKey(queriesKey)
    ) {
      resetChartZoom(
        { bufferId: this.bufferId, cellId: entry.cellId },
        { localOnly: true },
      )
    }
    // Refresh errors follow statement content: an edited statement's error
    // clears, an unchanged sibling's survives the edit.
    const slotKeySet = new Set(statementKeysFor(queries))
    const slotErrors = new Map(
      [...entry.state.slotErrors].filter(([key]) => slotKeySet.has(key)),
    )
    const slotVerifiedAt = new Map(
      [...entry.state.slotVerifiedAt].filter(([key]) => slotKeySet.has(key)),
    )
    const slotVerifiedTimings = new Map(
      [...entry.state.slotVerifiedTimings].filter(([key]) =>
        slotKeySet.has(key),
      ),
    )
    const targets = this.targets.get(entry.cellId)
    for (const key of [...(targets?.keys() ?? [])])
      if (!slotKeySet.has(key)) targets?.delete(key)
    this.setState(entry, {
      queries,
      queriesKey,
      fetching: false,
      slotFetching: new Set(),
      cancelledSlots: new Set(),
      fetchCancelled: false,
      slotErrors,
      slotVerifiedAt,
      slotVerifiedTimings,
      ...(sameQueries ? { settledKey: queriesKey } : {}),
    })
    if (entry.kind === "grid") this.ensureClassified(entry)
  }

  private settleUnchangedSql(entry: Entry) {
    if (
      entry.kind === "chart" &&
      entry.visible &&
      !this.documentHidden &&
      entry.state.settledKey !== entry.state.queriesKey &&
      entry.state.classifyBlock === null
    )
      this.ensureData(entry)
    this.reconcile(entry)
  }

  // One render for the whole pass: the statement list and the frame it
  // reconciles into land together, so no consumer sees them disagree.
  private applySql(entry: Entry, sql: string) {
    // Whitespace at the editor boundary doesn't change the parsed SQL or
    // revoke a running read of that same statement set.
    if (joinQueriesKey(getQueriesFromText(sql)) === entry.state.queriesKey) {
      entry.sql = sql
      this.settleUnchangedSql(entry)
      return
    }
    this.applySqlState(entry, sql)
    if (entry.kind === "grid") this.reconcileGridResult(entry)
    if (entry.visible) this.ensureData(entry)
    else entry.ensureAttempted = false
  }

  // Editor typing reshapes the visible frame after the debounce: unchanged
  // statements keep their results, edited ones drop, zero survivors collapse
  // the cell. Agent paths reconcile in their transitions; this pass is
  // idempotent on top of them.
  private reconcileGridResult(entry: Entry) {
    const deps = this.getDeps()
    const current = deps.getCellResult(entry.cellId)
    if (current == null) {
      // A previous collapse kept the snapshot on disk. Now that the SQL has
      // settled again, ask hydration for a non-destructive reload: a matching
      // text (undo, retype) gets its rows back, anything else leaves the
      // snapshot exactly as it was.
      if (entry.snapshotRetained) deps.reviveResultLoad(entry.cellId)
      return
    }
    entry.snapshotRetained = false
    const reconciled = reconcileCellResultForStatements(
      current,
      entry.state.queries,
    )
    if (reconciled === null) {
      // The debounce fires on transient mid-typing text, so a zero-survivor
      // collapse drops the display only — never the disk snapshot. "missing"
      // blocks an in-session reload; the next load reconciles the snapshot
      // against the completed text and deletes it only then.
      deps.setCellResult(entry.cellId, undefined)
      deps.noteResultMissing(entry.cellId)
      entry.snapshotRetained = true
      return
    }
    const unchanged =
      reconciled.results.length === current.results.length &&
      reconciled.results.every((r, index) => r === current.results[index]) &&
      reconciled.activeStatementKey === current.activeStatementKey
    if (!unchanged) deps.setCellResult(entry.cellId, reconciled)
  }

  // Settle from the data already in cell.result — the just-run grid, the
  // engine's own last frame, or a snapshot the hydration engine restored —
  // instead of re-querying. Waits for an in-flight snapshot load. Chart
  // entries fall back to a live fetch when nothing usable exists for the
  // CURRENT queries; grid entries never bootstrap — their first frame always
  // comes from the run path.
  //
  // Never runs for a cell outside the bands: creation and applySql defer it
  // until the retain band (requestHydrate) or a reveal (resume) asks — the
  // same mount/retain contract run-cell results follow.
  private ensureData(entry: Entry, afterRun = false) {
    entry.ensureAttempted = true
    this.stopResultLoadWait(entry)
    const { queries, queriesKey, settledKey, classifyBlock } = entry.state
    if (queries.length === 0) {
      if (entry.kind === "chart" && settledKey !== queriesKey) {
        void this.fetchOnce(entry, "settle")
      }
      this.updatePoll(entry)
      return
    }
    if (classifyBlock !== null && settledKey === queriesKey) {
      this.updatePoll(entry)
      return
    }
    if (entry.kind === "grid") {
      this.ensureGridData(entry)
      return
    }
    const current = this.getDeps().getCellResult(entry.cellId)
    const chartResult = toChartResult(current, queries)
    // A transferred chart shows the captured editor result, even if empty.
    // An ordinary Run → Draw with no rows should fetch on first draw.
    if (
      chartResult.kind === "settled" &&
      (afterRun ||
        chartResult.results.length > 0 ||
        settledKey === queriesKey ||
        current?.results.every(
          (result) => result.type === "dql" && result.capturedForChart === true,
        ))
    ) {
      this.setState(entry, { settledKey: queriesKey })
      this.deriveChartSlotErrors(entry)
      entry.lastFetchedAt = Math.max(
        entry.lastFetchedAt,
        frameFetchedAt(current?.results ?? []),
      )
      this.updatePoll(entry)
      this.reconcile(entry)
      return
    }
    if (this.waitForResultLoad(entry)) return
    if (this.shouldPoll(entry)) {
      // No usable data at this point — a poll still sleeping on a pre-release
      // lastFetchedAt must not defer the refetch, so restart the loop with an
      // immediate first tick. A stopped fetch keeps its stop time: the
      // restarted loop then defers to the next tick.
      if (!entry.state.fetchCancelled) entry.lastFetchedAt = 0
      entry.poll?.abort()
      entry.poll = null
      entry.pollKey = null
      this.updatePoll(entry)
      return
    }
    if (entry.deferInitialDraw) {
      this.setState(entry, { settledKey: queriesKey })
      return
    }
    // A round in flight already reads these statements.
    const idle = !entry.state.fetchCancelled && !entry.inFlight
    if (entry.visible && !this.documentHidden && idle)
      void this.fetchOnce(entry, "settle")
    this.updatePoll(entry)
  }

  private ensureGridData(entry: Entry) {
    const result = this.getDeps().getCellResult(entry.cellId)
    if (result != null) {
      this.setState(entry, { settledKey: entry.state.queriesKey })
      // A reveal must not regress the freshness finishRound stamped.
      entry.lastFetchedAt = Math.max(
        entry.lastFetchedAt,
        frameFetchedAt(result.results),
      )
      this.updatePoll(entry)
      this.reconcile(entry)
      return
    }
    if (this.waitForResultLoad(entry)) return
    // Nothing to refresh (snapshot missing or gone) — stay idle, never fetch.
    this.updatePoll(entry)
  }

  // Returns true when a snapshot load is now pending; resume re-enters on
  // settle, so scheduling — and a pending refresh click — continues only
  // after hydration finishes.
  private waitForResultLoad(entry: Entry): boolean {
    if (this.getDeps().resultLoadStatus(entry.cellId) === "unrequested") {
      this.getDeps().requestResultLoad(entry.cellId)
    }
    if (this.getDeps().resultLoadStatus(entry.cellId) !== "loading") {
      return false
    }
    entry.resultLoadUnsubscribe = this.getDeps().subscribeResultLoad(
      entry.cellId,
      () => {
        const status = this.getDeps().resultLoadStatus(entry.cellId)
        if (status !== "loaded" && status !== "missing" && status !== "failed")
          return
        this.stopResultLoadWait(entry)
        this.resume(entry)
      },
    )
    this.updatePoll(entry)
    return true
  }

  private stopResultLoadWait(entry: Entry) {
    entry.resultLoadUnsubscribe?.()
    entry.resultLoadUnsubscribe = null
  }

  private shouldAutoRefresh(entry: Entry): boolean {
    return (
      entry.autoRefresh !== false &&
      entry.state.queries.length > 0 &&
      // A write grid is a blocked entry: it carries its classification but
      // never ticks. Charts keep their own gate inside the fetch.
      !(entry.kind === "grid" && entry.state.classifyBlock?.kind === "write")
    )
  }

  private shouldPoll(entry: Entry): boolean {
    return (
      this.shouldAutoRefresh(entry) && entry.visible && !this.documentHidden
    )
  }

  private updatePoll(entry: Entry) {
    const enabled = this.shouldPoll(entry)
    const key = enabled
      ? `${entry.state.queriesKey}\u0001${String(entry.autoRefresh)}`
      : null
    if (entry.pollKey === key) return
    entry.poll?.abort()
    entry.poll = null
    entry.pollKey = key
    if (!enabled) {
      // A manual refresh still waiting out the start jitter dies with the
      // poll — hand it back to pending so resume() redeems the click.
      if (entry.manualRefreshInFlight && !entry.inFlight) {
        entry.manualRefreshInFlight = false
        entry.pendingManualRefresh = true
      }
      return
    }
    const abort = new AbortController()
    entry.poll = abort
    void this.runPollLoop(entry, abort)
  }

  // The jitter offsets each loop's start so charts starting together don't tick together.
  private async runPollLoop(entry: Entry, abort: AbortController) {
    if (this.initialFetchJitterMs > 0) {
      const jitter = Math.random() * this.initialFetchJitterMs
      const aborted = await sleep(jitter, abort.signal)
      if (aborted) return
    }
    const fixed = autoRefreshIntervalMs(entry.autoRefresh)
    // A restarted loop resumes the schedule the last round set: its first
    // tick lands when it was due, never at once because the cell was revealed.
    // One interval is the most it waits, so a clock set back cannot stall it.
    const interval = fixed ?? entry.pollIntervalMs
    const untilDue = Math.min(
      interval,
      entry.lastFetchedAt + interval - Date.now(),
    )
    if (untilDue > 0) {
      const aborted = await sleep(untilDue, abort.signal)
      if (aborted) return
    }
    const fetchFn = () => this.fetchOnce(entry, "poll")
    if (fixed !== undefined) {
      await runFixedIntervalPollLoop({
        fetchFn,
        signal: abort.signal,
        intervalMs: fixed,
      })
      return
    }
    await runAdaptivePollLoop({
      fetchFn,
      signal: abort.signal,
      minIntervalMs: REFRESH_MIN_MS,
      maxIntervalMs: REFRESH_MAX_MS,
      onIntervalChange: (intervalMs) => {
        entry.pollIntervalMs = intervalMs
      },
    })
  }

  private async fetchOnce(
    entry: Entry,
    reason: FetchReason,
    only?: Entry["roundTargets"],
  ): Promise<number | void> {
    const manual = reason === "manual" || reason === "reconcile"
    // A poll tick must not abort the round a refresh click started — skip it;
    // the loop resumes on its own schedule once the manual round settles. A
    // round that still waits for its values reads what the tick would.
    if (!manual && entry.inFlight && entry.manualRefreshInFlight) {
      if (!hasValues(entry))
        for (const key of statementKeysFor(entry.state.queries))
          entry.roundTargets.set(key, undefined)
      return
    }
    // A value that is checked again has no target yet, so this comes before the
    // round notes its targets.
    const isByUser = reason === "manual"
    this.getDeps().recheckValues?.(entry.sql, { isByUser })
    // Supersede any in-flight round up front, so a slow earlier response can't
    // land after the query changed — including when it's cleared to empty.
    this.abortRound(entry)
    this.stopResultLoadWait(entry)
    const { queries, queriesKey } = entry.state
    if (queries.length === 0) {
      entry.manualRefreshInFlight = false
      this.setState(entry, {
        fetching: false,
        settledKey: queriesKey,
        classifyBlock: null,
        slotFetching: new Set(),
        slotErrors: new Map(),
        cancelledSlots: new Set(),
        fetchCancelled: false,
      })
      if (entry.kind === "chart") this.clearCellData(entry)
      return
    }
    // A manual run owns the frame through validation and execution.
    if (this.foregroundOwnsCell(entry.cellId)) {
      if (reason === "settle" && entry.kind === "chart")
        this.setState(entry, { settledKey: null })
      entry.manualRefreshInFlight = false
      return
    }
    // A grid refresh re-runs an existing frame; with nothing on screen there
    // is nothing to refresh — the first frame always comes from the run path.
    const frame = this.getDeps().getCellResult(entry.cellId)
    if (entry.kind === "grid" && frame == null) {
      // A snapshot still loading reconciles, and redeems a click, once loaded.
      const userAsked = manual || entry.manualRefreshInFlight
      entry.manualRefreshInFlight = false
      if (this.waitForResultLoad(entry)) {
        if (userAsked) entry.pendingManualRefresh = true
        return
      }
      this.setState(entry, { settledKey: queriesKey })
      return
    }
    const ac = new AbortController()
    entry.inFlight = ac
    entry.roundTargets =
      only ??
      new Map(
        statementKeysFor(queries).map((key, index) => [
          key,
          this.getDeps().statementBinding?.(entry.cellId, queries[index]),
        ]),
      )
    const userAsked = manual || entry.manualRefreshInFlight
    this.setState(entry, {
      fetching: true,
      slotFetching: new Set(hasWrite(entry, frame) ? [] : marks(entry, frame)),
      manualGridRefresh: userAsked,
      cancelledSlots: new Set(),
      fetchCancelled: false,
    })
    const start = performance.now()
    const initial = !this.initialExecutions.has(entry.cellId)
    this.initialExecutions.add(entry.cellId)
    const session = authSessionState.capture()
    const execution: RoundExecution = { outcome: "not_started" }
    entry.execution = execution
    try {
      if (entry.kind === "grid")
        await this.runGridRound(entry, ac, userAsked, execution)
      else await this.runChartFetch(entry, ac, reason, execution)
      const { startedAt } = execution
      return startedAt === undefined ? 0 : performance.now() - startedAt
    } catch (error) {
      execution.outcome = "error"
      throw error
    } finally {
      // Report manual actions and the first fetch, never recurring poll ticks. A
      // pick counts once its values are there.
      const isReported =
        reason === "reconcile"
          ? execution.startedAt !== undefined
          : userAsked || initial
      if (isReported && session.isCurrent())
        trackNotebookExecution({
          notebookId: this.bufferId,
          cellId: entry.cellId,
          mode: entry.kind,
          trigger: userAsked ? "manual_refresh" : "initial_load",
          outcome: ac.signal.aborted ? "cancelled" : execution.outcome,
          durationMs: performance.now() - start,
        })
    }
  }

  // One classification per launch: the barrier result is the single decision
  // for the write gate and slot exclusion. Validation requests are ROUND-owned
  // (a slot cancel never aborts them — the barrier needs every class);
  // execution requests are SLOT-owned.
  // The round's variables are captured once, so validation and every
  // statement of the round see the same values.
  private captureForRound(
    entry: Entry,
    round: AbortController,
  ): Promise<CapturedExecution> {
    return this.getDeps().captureExecution(
      entry.cellId,
      entry.sql,
      round.signal,
      (bindingFor) => {
        if (entry.inFlight !== round) return
        const { queries } = entry.state
        statementKeysFor(queries).forEach((key, index) => {
          if (entry.roundTargets.has(key))
            entry.roundTargets.set(key, bindingFor(queries[index]))
        })
      },
    )
  }

  private classifyForRound(
    entry: Entry,
    round: AbortController,
    captured: CapturedExecution,
  ): Promise<ClassifiedStatement[]> {
    return classifyStatements(entry.sql, (sql) =>
      this.limitRequest(
        () => captured.validateWithGlobals(sql, round.signal),
        round.signal,
      ),
    )
  }

  private async runChartFetch(
    entry: Entry,
    ac: AbortController,
    reason: FetchReason,
    execution: RoundExecution,
  ) {
    const deps = this.getDeps()
    const { queries, queriesKey } = entry.state
    try {
      // Runtime backstop: a user typing DDL into an already-draw cell would
      // otherwise reach executeSingle on the next poll tick. A query failing
      // validation is never executed — re-validating it every tick means an
      // INSERT whose missing table appears later classifies as a write and
      // gets blocked, instead of silently running.
      let captured: CapturedExecution
      let classified: ClassifiedStatement[]
      try {
        captured = await this.captureForRound(entry, ac)
        execution.startedAt = performance.now()
        classified = await this.classifyForRound(entry, ac, captured)
      } catch (e) {
        if (ac.signal.aborted) return
        execution.outcome = "validation_failed"
        const message = e instanceof Error ? e.message : "validate failed"
        this.setState(entry, {
          classifyBlock: { kind: "failed", message },
          settledKey: queriesKey,
        })
        this.recordInitialChartOutcome(entry, "validation_failed")
        return
      }
      if (ac.signal.aborted || !deps.isDrawCell(entry.cellId)) return
      const offender = classified.find((s) => s.klass === "DDL_DML")
      if (offender) {
        execution.outcome = "skipped"
        this.setState(entry, {
          classifyBlock: {
            kind: "write",
            queryType: offender.queryType ?? "write",
          },
          settledKey: queriesKey,
        })
        // The cell now holds a write — drop any stale rows the grid would show.
        this.recordInitialChartOutcome(entry, "write_blocked")
        this.clearCellData(entry)
        return
      }
      this.setState(entry, { classifyBlock: null })
      // A settle keeps the current chartable rows of unchanged statements, a
      // reconcile every statement it does not re-read; others read them all.
      const carried =
        reason === "settle" || reason === "reconcile"
          ? resultsByKey(this.getDeps().getCellResult(entry.cellId))
          : new Map<StatementKey, SingleQueryResult>()
      const carriedResults = statementKeysFor(queries).map((key, index) => {
        const previous = carried.get(key)
        if (!previous) return undefined
        if (reason === "reconcile")
          return entry.roundTargets.has(key) ? undefined : previous
        // A SQL edit can supersede a variable refresh before its frame lands.
        const desired = deps.statementBinding?.(entry.cellId, queries[index])
        const read = deps.resultBinding?.(previous)
        return isChartableResult(previous) &&
          (desired === undefined || read === undefined || read === desired)
          ? previous
          : undefined
      })
      const fetchStartedAt = Date.now()
      const out = await Promise.all(
        queries.map((q, index) => {
          const stmt = classified[index]
          if (stmt?.klass === "ERROR")
            return Promise.resolve(
              errorExecResult(
                q,
                stmt.error ?? "Invalid statement",
                captured.effectiveQueryFor?.(q),
              ),
            )
          const previous = carriedResults[index]
          if (previous) return Promise.resolve(toExecResult(previous))
          return this.limitRequest(
            () =>
              captured.executeSingle(
                q,
                ac.signal,
                NOTEBOOK_ROW_CAP,
                REFRESH_READ,
              ),
            ac.signal,
          ).catch((e) => errorExecResult(q, e, captured.effectiveQueryFor?.(q)))
        }),
      )
      const fetchDurationMs = Date.now() - fetchStartedAt
      if (ac.signal.aborted || !deps.isDrawCell(entry.cellId)) return
      // A round with a statement that was never executed keeps the chart drawn
      // on screen and the saved snapshot until a round reaches the server. With
      // no chart drawn for these statements (no frame yet, one left from edited
      // SQL, or one without rows), it shows the failure, but still leaves the
      // snapshot.
      const notExecuted = out.some(isNotExecuted)
      execution.outcome = notExecuted
        ? "unverified"
        : out.some((result) => result.type === "error")
          ? "error"
          : "success"
      this.recordInitialChartOutcome(
        entry,
        notExecuted
          ? "request_not_sent"
          : out.some((result) => result.type === "error")
            ? "query_error"
            : undefined,
      )
      // Compare against the CURRENT cell.result, not a retained copy — the
      // hydration engine may have released or replaced it since the last tick,
      // and an unchanged frame must still be re-written in that case.
      const currentSqlHash = sqlHash(entry.sql)
      const current = this.getDeps().getCellResult(entry.cellId)
      // Only a settled frame with rows for these statements is drawn, as in
      // deriveChartLoading. Keeping any other would leave the cell on
      // "Drawing…", e.g. a run's error kept when the cell became a chart.
      const kept = toChartResult(current, queries)
      if (notExecuted && kept.kind === "settled" && kept.results.length > 0)
        return
      if (
        current != null &&
        resultsEquivalent(current.results.map(toExecResult), out) &&
        !current.results.some((r, i) => this.bindingChanged(r, out[i]))
      ) {
        this.setState(entry, {
          settledKey: queriesKey,
          ...verifiedSlots(entry, out, carriedResults),
        })
        this.deriveChartSlotErrors(entry)
        // This round repeats the failure an earlier unexecuted round put on
        // screen. Like that round, it leaves the snapshot until a round
        // reaches the server.
        if (notExecuted) return
        if (successResults(out).length === 0) {
          this.clearSnapshot(entry)
          return
        }
        const persisted =
          entry.persistedResults.get(current.results) === currentSqlHash
        if (!persisted) {
          this.queueSnapshot(entry, current.results, fetchDurationMs)
        }
        return
      }
      // Write EVERY statement (not just chartable ones) so a switch to the grid
      // shows the same tabs a real run would — including errors and empty
      // results — instead of dropping them or leaving stale rows behind. A
      // carried slot keeps its result and the fetch time of its rows. The
      // result lands before settledKey flips, so a settled state never renders
      // without data and flashes "No data".
      const written = out.map(
        (r, index) =>
          carriedResults[index] ?? singleResultFromExec(r, queries[index]),
      )
      this.getDeps().setCellResult(entry.cellId, {
        results: written,
        activeResultIndex: 0,
        timestamp: Date.now(),
      })
      // Freshly written rows carry their own timings. Only carried slots may
      // still need an overlay from an earlier verification of those rows.
      const carriedKeys = new Set(
        statementKeysFor(queries).filter((_, index) => carriedResults[index]),
      )
      this.setState(entry, {
        settledKey: queriesKey,
        slotVerifiedAt: new Map(
          [...entry.state.slotVerifiedAt].filter(([key]) =>
            carriedKeys.has(key),
          ),
        ),
        slotVerifiedTimings: new Map(
          [...entry.state.slotVerifiedTimings].filter(([key]) =>
            carriedKeys.has(key),
          ),
        ),
      })
      this.deriveChartSlotErrors(entry)
      if (notExecuted) return
      // The disk copy follows the frame on screen, carried rows included.
      if (written.some(isChartableResult)) {
        this.queueSnapshot(entry, written, fetchDurationMs)
      } else {
        this.clearSnapshot(entry)
      }
    } finally {
      this.finishRound(entry, ac)
    }
  }

  // The refresh unit is the statement: each slot swaps or fails alone while
  // its old rows stay visible. An invalid statement is excluded with its
  // validation error; one DDL/DML class blocks the whole cell (the engine
  // never runs writes); a validate transport failure skips the round.
  private async runGridRound(
    entry: Entry,
    round: AbortController,
    manual: boolean,
    execution: RoundExecution,
  ) {
    const deps = this.getDeps()
    const { queries, queriesKey } = entry.state
    try {
      let captured: CapturedExecution
      let classified: ClassifiedStatement[]
      try {
        captured = await this.captureForRound(entry, round)
        execution.startedAt = performance.now()
        classified = await this.classifyForRound(entry, round, captured)
      } catch (e) {
        if (round.signal.aborted) return
        execution.outcome = "validation_failed"
        const message = e instanceof Error ? e.message : "validate failed"
        this.setState(entry, {
          classifyBlock: { kind: "failed", message },
          settledKey: queriesKey,
        })
        for (const key of entry.roundTargets.keys())
          this.setSlotError(entry, key, message)
        return
      }
      if (round.signal.aborted) return
      const offender = classified.find((s) => s.klass === "DDL_DML")
      if (offender) {
        execution.outcome = "skipped"
        // A write cell is a blocked entry: no execution, old rows stay.
        this.setState(entry, {
          classifyBlock: {
            kind: "write",
            queryType: offender.queryType ?? "write",
          },
          settledKey: queriesKey,
        })
        this.updatePoll(entry)
        return
      }
      const slotKeys = statementKeysFor(queries)
      execution.outcome = "success"
      const invalidSlots: Array<{
        key: StatementKey
        index: number
        message: string
      }> = []
      const launchSlots: Array<{ key: StatementKey; index: number }> = []
      slotKeys.forEach((key, index) => {
        if (!entry.roundTargets.has(key)) return
        const stmt = classified[index]
        if (stmt?.klass === "ERROR") {
          invalidSlots.push({
            key,
            index,
            message: stmt.error ?? "Invalid statement",
          })
        } else {
          launchSlots.push({ key, index })
        }
      })
      const launchPatch: Partial<CellFetchState> = {
        slotFetching: new Set(launchSlots.map(({ key }) => key)),
        classifyBlock: null,
      }
      let errorFrameChanged = false
      if (invalidSlots.length > 0) {
        execution.outcome = "error"
        const slotErrors = new Map(entry.state.slotErrors)
        invalidSlots.forEach(({ key, index, message }) => {
          const trimmed = message.trim()
          slotErrors.set(key, trimmed)
          if (
            this.replaceErrorSlot(
              entry,
              key,
              errorExecResult(
                queries[index],
                trimmed,
                captured.effectiveQueryFor?.(queries[index]),
              ),
              trimmed,
            )
          )
            errorFrameChanged = true
        })
        launchPatch.slotErrors = slotErrors
      }
      this.setState(entry, launchPatch)
      const notExecutedSlots = new Set<StatementKey>()
      await Promise.all(
        launchSlots.map(async ({ key, index }) => {
          if (round.signal.aborted) return
          const slotAbort = new AbortController()
          entry.slotAborts.set(key, slotAbort)
          try {
            const exec = await this.limitRequest(
              () =>
                captured.executeSingle(
                  queries[index],
                  slotAbort.signal,
                  NOTEBOOK_ROW_CAP,
                  REFRESH_READ,
                ),
              slotAbort.signal,
            )
            if (slotAbort.signal.aborted || round.signal.aborted) return
            // Like a cancelled slot, it keeps its rows, and no error is shown
            // or saved for it.
            if (isNotExecuted(exec)) {
              notExecutedSlots.add(key)
              return
            }
            if (exec.type === "error") {
              execution.outcome = "error"
              const message = (exec.error ?? "Query failed").trim()
              if (this.replaceErrorSlot(entry, key, exec, message))
                errorFrameChanged = true
              this.setSlotError(entry, key, message)
            } else {
              // Keep an equivalent frame unless it was fetched with a
              // different variable binding. Restore uses the saved binding,
              // not the row contents, to decide if it needs another read.
              const previous = this.currentSlotResult(entry.cellId, key)
              const unchanged =
                previous !== undefined &&
                resultsEquivalent([toExecResult(previous)], [exec])
              if (!unchanged || this.bindingChanged(previous, exec)) {
                this.commitSlotResult(entry, key, exec)
              } else if (previous.type === "dql") {
                deps.onUnchangedGridResult?.(entry.cellId, key, previous)
              }
              this.settleSlotSuccess(entry, key, exec.timings)
            }
          } catch (e) {
            if (slotAbort.signal.aborted || round.signal.aborted) return
            execution.outcome = "error"
            const message = errorMessage(e).trim()
            if (
              this.replaceErrorSlot(
                entry,
                key,
                errorExecResult(
                  queries[index],
                  message,
                  captured.effectiveQueryFor?.(queries[index]),
                ),
                message,
              )
            )
              errorFrameChanged = true
            this.setSlotError(entry, key, message)
          } finally {
            // A superseded round's late settle must not clobber the slot the
            // replacement round registered under the same key.
            if (entry.slotAborts.get(key) === slotAbort) {
              entry.slotAborts.delete(key)
              this.endSlotFetching(entry, key)
              if (!slotAbort.signal.aborted && !round.signal.aborted)
                this.settleTarget(entry, key, queries[index])
            }
          }
        }),
      )
      if (round.signal.aborted) return
      if (notExecutedSlots.size > 0) execution.outcome = "unverified"
      if (entry.state.cancelledSlots.size > 0) execution.outcome = "cancelled"
      this.setState(entry, { settledKey: queriesKey })
      // A round that could not execute a statement changes nothing on disk.
      if (notExecutedSlots.size === 0)
        this.persistGridFrame(entry, manual || errorFrameChanged)
    } finally {
      this.finishRound(entry, round)
    }
  }

  // A round that ends holds each target it did not land, so a failed read is
  // not retried for the same values; then a slot that waited reads.
  private finishRound(entry: Entry, ac: AbortController) {
    // Only clear when still the active round — a superseded (aborted) one
    // must not flip `fetching` off while its replacement is in flight.
    if (entry.inFlight !== ac) return
    entry.inFlight = null
    entry.manualRefreshInFlight = false
    entry.lastFetchedAt = Date.now()
    this.setState(entry, {
      fetching: false,
      slotFetching: new Set(),
      manualGridRefresh: false,
    })
    for (const [i, key] of statementKeysFor(entry.state.queries).entries())
      this.settleTarget(entry, key, entry.state.queries[i])
    this.reconcile(entry)
  }

  // A slot's read ended: a target it did not land is held as failed.
  private settleTarget(entry: Entry, key: StatementKey, sql: string) {
    const target = entry.roundTargets.get(key)
    entry.roundTargets.delete(key)
    if (target === undefined) return
    const slot = this.slotTarget(entry.cellId, key)
    const result = this.currentSlotResult(entry.cellId, key)
    if (this.observedBinding(result, slot, target) === target) return
    const { statementInputs } = this.getDeps()
    slot.hold = { inputs: statementInputs?.(entry.cellId, sql), target }
  }

  // A slot showing rows keeps them behind a refresh error; one already showing
  // an error replaces it so stale messages and bindings do not survive.
  private replaceErrorSlot(
    entry: Entry,
    key: StatementKey,
    exec: QueryExecResult,
    message: string,
  ): boolean {
    const previous = this.currentSlotResult(entry.cellId, key)
    if (previous?.type !== "error") return false
    if (previous.error === message && !this.bindingChanged(previous, exec))
      return false
    this.commitSlotResult(entry, key, {
      ...exec,
      type: "error",
      error: message,
    })
    return true
  }

  // An unchanged poll advances the verification time without replacing the
  // frame. Its saved binding changes only when this statement read new inputs.
  private bindingChanged(
    previous: SingleQueryResult | undefined,
    next: QueryExecResult,
  ): boolean {
    if (
      (previous?.type !== "dql" && previous?.type !== "error") ||
      previous.type !== next.type ||
      next.effectiveQuery === undefined ||
      previous.effectiveQuery === next.effectiveQuery
    )
      return false
    const binding = this.getDeps().resultBinding
    return (
      !binding ||
      binding(previous) !== binding(singleResultFromExec(next, previous.query))
    )
  }

  private currentSlotResult(
    cellId: string,
    key: StatementKey,
  ): SingleQueryResult | undefined {
    const current = this.getDeps().getCellResult(cellId)
    if (!current) return undefined
    const keys = statementKeysFor(current.results.map((r) => r.query))
    const index = keys.indexOf(key)
    return index === -1 ? undefined : current.results[index]
  }

  // A settled slot swaps its rows into the visible frame in statement order.
  // A statement without a previous result (added since the last run) lands
  // like any other; the active tab follows its statement's content.
  private commitSlotResult(
    entry: Entry,
    key: StatementKey,
    exec: QueryExecResult,
  ) {
    const deps = this.getDeps()
    const current = deps.getCellResult(entry.cellId)
    if (!current) return
    const slotKeys = statementKeysFor(entry.state.queries)
    const slotIndex = slotKeys.indexOf(key)
    if (slotIndex === -1) return
    const currentKeys = statementKeysFor(current.results.map((r) => r.query))
    const byKey = new Map<StatementKey, SingleQueryResult>()
    currentKeys.forEach((currentKey, index) => {
      byKey.set(currentKey, current.results[index])
    })
    byKey.set(key, singleResultFromExec(exec, entry.state.queries[slotIndex]))
    const nextKeys = slotKeys.filter((slotKey) => byKey.has(slotKey))
    const nextResults = nextKeys.map(
      (slotKey) => byKey.get(slotKey) as SingleQueryResult,
    )
    const activeKey =
      current.activeStatementKey ??
      currentKeys[
        Math.min(Math.max(current.activeResultIndex, 0), currentKeys.length - 1)
      ]
    // The frame timestamp is the grid's viewport token for every tab:
    // bumping it per slot settle would reset scroll and focus. A settled
    // slot's freshness advances through slotVerifiedAt instead.
    entry.unsavedCommit = true
    deps.setCellResult(entry.cellId, {
      ...current,
      results: nextResults,
      activeResultIndex: Math.max(0, nextKeys.indexOf(activeKey)),
      ...(activeKey !== undefined ? { activeStatementKey: activeKey } : {}),
    })
  }

  // The snapshot write unit is always the WHOLE visible frame — never an
  // error alone.
  //
  // Every settled round queues a write through the 10s throttle, an unchanged
  // frame included. The throttle is bypassed only when the error set CHANGED
  // (first failure, new message, recovery) — that state must survive an
  // immediate reload — and when the user asked by hand. A repeating failure
  // follows the throttle like any healthy tick; losing a throttled tick is
  // self-correcting — the next one regenerates it. The pagehide flush is a
  // best-effort backstop, not a guarantee: an IndexedDB write started during
  // teardown is routinely dropped, so nothing durable may depend on it.
  private persistGridFrame(entry: Entry, manual: boolean) {
    entry.unsavedCommit = false
    const current = this.getDeps().getCellResult(entry.cellId)
    if (!current || current.results.length === 0) return
    const errorsSig = slotErrorsSignature(entry.state.slotErrors)
    if (manual || errorsSig !== entry.lastPersistedErrorsSig)
      entry.lastSnapshotAt = 0
    this.queueSnapshot(entry, current.results, 0)
  }

  private setSlotError(entry: Entry, key: StatementKey, message: string) {
    const slotErrors = new Map(entry.state.slotErrors)
    slotErrors.set(key, message.trim())
    this.setState(entry, { slotErrors })
  }

  private recordInitialChartOutcome(
    entry: Entry,
    failure?: InitialChartFailure,
  ) {
    if (this.initialChartOutcomes.has(entry.cellId)) return
    this.initialChartOutcomes.add(entry.cellId)
    if (failure)
      void trackMonitoringChartFailure(this.bufferId, entry.cellId, failure)
  }

  private clearSlotError(entry: Entry, key: StatementKey) {
    if (!entry.state.slotErrors.has(key)) return
    const slotErrors = new Map(entry.state.slotErrors)
    slotErrors.delete(key)
    this.setState(entry, { slotErrors })
  }

  private clearSlotVerified(entry: Entry, key: StatementKey) {
    if (!entry.state.slotVerifiedAt.has(key)) return
    const slotVerifiedAt = new Map(entry.state.slotVerifiedAt)
    slotVerifiedAt.delete(key)
    const slotVerifiedTimings = new Map(entry.state.slotVerifiedTimings)
    slotVerifiedTimings.delete(key)
    this.setState(entry, { slotVerifiedAt, slotVerifiedTimings })
  }

  // A settle is one patch — overlay stamp, error clear and fetching flip land
  // in a single notify, so a round of S slots costs S renders, not 3S.
  private settleSlotSuccess(
    entry: Entry,
    key: StatementKey,
    timings: Timings | undefined,
  ) {
    const slotVerifiedAt = new Map(entry.state.slotVerifiedAt)
    slotVerifiedAt.set(key, Date.now())
    const slotVerifiedTimings = new Map(entry.state.slotVerifiedTimings)
    slotVerifiedTimings.set(key, timings)
    const slotFetching = new Set(entry.state.slotFetching)
    slotFetching.delete(key)
    const patch: Partial<CellFetchState> = {
      slotVerifiedAt,
      slotVerifiedTimings,
      slotFetching,
    }
    if (entry.state.slotErrors.has(key)) {
      const slotErrors = new Map(entry.state.slotErrors)
      slotErrors.delete(key)
      patch.slotErrors = slotErrors
    }
    this.setState(entry, patch)
  }

  private endSlotFetching(entry: Entry, key: StatementKey) {
    const slotFetching = new Set(entry.state.slotFetching)
    slotFetching.delete(key)
    this.setState(entry, { slotFetching })
  }

  // Chart refresh failures live inside the settled frame (error results); the
  // channel re-derives from it so both views feed one last_refresh_error
  // surface — including after a reload.
  // Every caller has just matched the frame to the current queries, so its
  // results align with the entry's slot keys by position.
  private deriveChartSlotErrors(entry: Entry) {
    const current = this.getDeps().getCellResult(entry.cellId)
    const slotKeys = statementKeysFor(entry.state.queries)
    const slotErrors = new Map<StatementKey, string>()
    if (current && current.results.length === slotKeys.length) {
      current.results.forEach((result, index) => {
        if (result.type === "error")
          slotErrors.set(slotKeys[index], result.error)
      })
    }
    const previous = entry.state.slotErrors
    const same =
      previous.size === slotErrors.size &&
      [...slotErrors].every(([key, value]) => previous.get(key) === value)
    if (!same) this.setState(entry, { slotErrors })
  }

  // Classification has its own lifecycle, independent of polling: entry
  // creation, hydration completion, and the debounced SQL change all classify
  // — so an Off write grid still carries its block for the disabled selector
  // and auto_refresh_blocked. The shared text cache absorbs the mount burst.
  private ensureClassified(entry: Entry) {
    entry.classifyAbort?.abort()
    if (entry.state.queries.length === 0) {
      entry.classifyAbort = null
      return
    }
    const ac = new AbortController()
    entry.classifyAbort = ac
    // The class of a statement that was checked before is known at once. Only
    // the check of another one waits for its values.
    void classifyStatements(entry.sql, async (sql) => {
      const captured = await this.captureForRound(entry, ac)
      return this.limitRequest(
        () => captured.validateWithGlobals(sql, ac.signal),
        ac.signal,
      )
    }).then(
      (classified) => {
        if (ac.signal.aborted || entry.classifyAbort !== ac) return
        entry.classifyAbort = null
        if (this.entries.get(entry.cellId) !== entry) return
        const offender = classified.find((s) => s.klass === "DDL_DML")
        this.setState(entry, {
          classifyBlock: offender
            ? { kind: "write", queryType: offender.queryType ?? "write" }
            : null,
        })
        this.updatePoll(entry)
      },
      () => {
        // Transport failure: keep the last known class; the next tick, edit,
        // or hydration retries.
        if (entry.classifyAbort === ac) entry.classifyAbort = null
      },
    )
  }

  private clearCellData(entry: Entry) {
    this.getDeps().setCellResult(entry.cellId, undefined)
    this.getDeps().noteResultMissing(entry.cellId)
    this.clearSnapshot(entry)
  }

  // Persist a throttled copy of the chart's frame — shared with run mode (one
  // snapshot per cell) so the chart survives reload without re-fetch. A frame
  // blocked by the throttle is kept pending and saved when the window reopens,
  // so the final frame persists even when polling stops before the next tick.
  private queueSnapshot(
    entry: Entry,
    results: SingleQueryResult[],
    durationMs: number,
  ) {
    const now = Date.now()
    const throttledForMs = SNAPSHOT_THROTTLE_MS - (now - entry.lastSnapshotAt)
    if (throttledForMs > 0) {
      entry.pendingSnapshot = { results, durationMs }
      if (!entry.snapshotTimer) {
        entry.snapshotTimer = setTimeout(() => {
          entry.snapshotTimer = null
          const pending = entry.pendingSnapshot
          entry.pendingSnapshot = null
          if (pending && this.entries.get(entry.cellId) === entry) {
            this.queueSnapshot(entry, pending.results, pending.durationMs)
          }
        }, throttledForMs)
      }
      return
    }
    entry.lastSnapshotAt = now
    void this.persistSnapshot(entry, results, durationMs)
  }

  private persistSnapshot(
    entry: Entry,
    results: SingleQueryResult[],
    durationMs: number,
  ): Promise<void> {
    this.dropPendingSnapshot(entry)
    const persistedSqlHash = sqlHash(entry.sql)
    const persistedErrorsSig = slotErrorsSignature(entry.state.slotErrors)
    const current = this.getDeps().getCellResult(entry.cellId)
    const failedCount = results.filter((r) => r.type === "error").length
    const script =
      entry.kind === "grid"
        ? current?.script
        : results.length > 1
          ? {
              successCount: results.length - failedCount,
              failedCount,
              durationMs,
            }
          : undefined
    // Grid refresh errors persist with the frame so a failed refresh is never
    // hidden behind a reload; charts re-derive theirs from the frame itself.
    const refreshErrors =
      entry.kind === "grid" && entry.state.slotErrors.size > 0
        ? [...entry.state.slotErrors].map(([statementKey, message]) => ({
            statementKey,
            message,
          }))
        : undefined
    return persistCellSnapshot({
      bufferId: this.bufferId,
      cellId: entry.cellId,
      results,
      savedAt: Date.now(),
      ...(current?.results === results ? { runToken: current.timestamp } : {}),
      activeResultIndex: current?.activeResultIndex ?? 0,
      ...(current?.activeStatementKey !== undefined
        ? { activeStatementKey: current.activeStatementKey }
        : {}),
      ...(script ? { script } : {}),
      ...(refreshErrors ? { refreshErrors } : {}),
    }).then((saved) => {
      if (!saved) return
      entry.persistedResults.set(results, persistedSqlHash)
      entry.lastPersistedErrorsSig = persistedErrorsSig
      entry.lastClearedSqlHash = null
      this.getDeps().onSnapshotPersisted(entry.cellId, results)
    })
  }

  async flushPendingSnapshots(): Promise<void> {
    const writes: Promise<void>[] = []
    for (const entry of this.entries.values()) {
      const pending = entry.pendingSnapshot
      if (!pending) continue
      entry.lastSnapshotAt = Date.now()
      writes.push(
        this.persistSnapshot(entry, pending.results, pending.durationMs),
      )
    }
    await Promise.all(writes)
  }

  private clearSnapshot(entry: Entry) {
    this.dropPendingSnapshot(entry)
    const clearedSqlHash = sqlHash(entry.sql)
    if (entry.lastClearedSqlHash === clearedSqlHash) return
    void deleteCellSnapshot(this.bufferId, entry.cellId).then(
      () => {
        entry.lastClearedSqlHash = clearedSqlHash
      },
      () => undefined,
    )
  }

  private dropPendingSnapshot(entry: Entry) {
    entry.pendingSnapshot = null
    if (entry.snapshotTimer) {
      clearTimeout(entry.snapshotTimer)
      entry.snapshotTimer = null
    }
  }

  // Every notify re-renders the cell's subscribers, so a patch that restates
  // the state (a round re-setting its settled key, an empty set replacing an
  // empty set) keeps the current values and notifies no one.
  private setState(entry: Entry, patch: Partial<CellFetchState>) {
    const changes = Object.entries(patch).filter(
      ([field, value]) =>
        !sameStateValue(entry.state[field as keyof CellFetchState], value),
    )
    if (changes.length === 0) return
    entry.state = {
      ...entry.state,
      ...(Object.fromEntries(changes) as Partial<CellFetchState>),
    }
    this.notify(entry.cellId)
  }

  private notify(cellId: string) {
    this.listeners.notify(cellId)
  }
}
