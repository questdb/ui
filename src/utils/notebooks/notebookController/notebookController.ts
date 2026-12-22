import { retryOnGlobalsChange } from "../../../store/notebookGlobals"
import { untilReadyOrAborted } from "../../../scenes/Editor/Notebook/variables/captureExecution"
import { TIME_VARIABLE_NAMES } from "../../../scenes/Editor/Notebook/variables/timeRange"
import type { ColumnFormats } from "../../formats/columnFormat"
import type {
  CellInteractions,
  ChartSync,
  DeclareEntry,
} from "../../../store/notebook"
import type {
  AgentCellView,
  AutoRefresh,
  CellType,
  NotebookCell,
  NotebookMode,
  NotebookVariable,
  TimeRange,
  NotebookViewState,
} from "../../../store/notebook"
import type { ChartConfig } from "../../../scenes/Editor/Notebook/CellChart/chartTypes"
import type { HighlightConfig } from "../../../components/ResultGrid/highlight/types"
import type { CellResultStatus } from "../../../scenes/Editor/Notebook/notebookUtils"
import type {
  AgentHeightValue,
  CellResultStatusReader,
} from "../../../scenes/Editor/Notebook/cellSizing"
import {
  type CellRunOutcome,
  AGENT_OPENING_WAYS,
  CELL_CHANGED_BEFORE_RUN_NOTE,
  CELL_CHANGED_MID_RUN_NOTE,
  cellPlacementsOf,
  summarizeCellResults,
} from "../../../scenes/Editor/Notebook/notebookUtils"
import {
  cancelledBeforeLaunchSummary,
  midRunCancellationNote,
  type RunCancellation,
  RESULT_CLEARED_MID_RUN_NOTE,
} from "../../../scenes/Editor/Notebook/runCancellation"
import {
  snapshotResultsHaveMatchingStatement,
  type StatementKey,
} from "../../../scenes/Editor/Notebook/statementIdentity"
import { removeNotebookCellLayouts } from "../../../scenes/Editor/Notebook/notebookColumnLayoutStore"
import { clearChartZoom } from "../../../scenes/Editor/Notebook/cellVirtualization/chartZoomStore"
import {
  deleteCellSnapshot,
  loadCellSnapshot,
} from "../../../store/notebookResults"
import { getQueriesFromText } from "../../../scenes/Editor/Monaco/utils"
import { loadPassiveResultStatusReader } from "../notebookResultStatus"
import { NotebookToolError } from "../notebookToolError"
import { enqueueBufferTask } from "../notebookBufferQueue"
import { emitAgentEdit } from "../agentActivity"
import {
  __resetNotebookDexieViewForTests,
  commitView,
  partsOf,
  readNotebookView,
  requireCellIn,
  type ViewParts,
} from "../notebookDexieView"
import {
  __resetNotebookHeadlessRunsForTests,
  cancelHeadlessCellRuns,
  runHeadlessCell,
  type DexieControllerDeps,
} from "../notebookHeadlessRun"
import type { RunCellGate, RunDenialCode } from "../../tools/permissions"
import type { VariableValuesEntry } from "../../../scenes/Editor/Notebook/variables/options/fetchVariableOptions"
import {
  readStoredGlobals,
  syncHeadlessVariableOptions,
  prepareNotebookVariables,
  commitNotebookVariables,
  preparedForSettings,
} from "../notebookVariableOptions"
import type {
  NotebookTransitionResult,
  VariableSettingsDiff,
} from "./notebookTransitions"
import {
  clearNotebookUndoHistory,
  recordUndoEntry,
} from "../../../scenes/Editor/Notebook/undo/notebookUndoHistory"
import { getMountEpoch, mountOpenerSince } from "./bufferOwnership"

// The two NotebookController implementations, side by side. Both expose the same
// tiny interface — `mutate` runs a transition, `readView` reads the document,
// `runCell` executes a cell. The only difference is the runner: React state
// (applyTransition) for the live one, a queued Dexie read→commit for the passive
// one. Callers build the transition; the controller just runs it.

export type RunCellSummary = {
  success: boolean
  queryCount: number
  results: string[]
  unverified?: boolean
  note?: string
  // Why a cancelled run stopped; with queryCount 0 nothing was executed.
  cancelled?: RunCancellation
  // Barrier decisions for gated (agent) runs: a permission denial or an
  // auto-run write skip. Nothing executed when either is set.
  denied?: string
  deniedCode?: RunDenialCode
  skipped?: string
  // A run whose result was not recorded because the notebook changed under
  // it: the user opened it ("mounted"), the agent's own tab tool opened it
  // ("agent_opened": activate_tab or activate_notebook, or archive_tab or
  // delete_tab of the active tab), or the user edited it or the cell.
  interruption?: "mounted" | "agent_opened" | "user_changed" | "cell_changed"
  // A background run whose result could not be recorded: the browser's
  // storage is full.
  storageFull?: true
}

// `initiator: "user"` marks an edit the console makes for the user (a query
// added to a notebook): like a run with that initiator, it is not reported as
// an agent change. Agent edits leave it unset.
// The signal cancels an edit still waiting for its variables' values.
export type NotebookMutateOptions = {
  initiator?: "user"
  signal?: AbortSignal
}

// Runs a transition against the bound document and resolves its result. A
// transition's typed throw (unknown_cell, last_cell, …) surfaces as a rejection,
// identically on both routes.
export type NotebookMutate = <T>(
  transition: (parts: ViewParts) => NotebookTransitionResult<T>,
  options?: NotebookMutateOptions,
) => Promise<T>

// For the transitions that size a result pane: they also receive the cell
// result status, which the passive route reads from the snapshot index. Only
// this entry pays for that read.
export type NotebookMutateWithResultStatus = <T>(
  transition: (
    parts: ViewParts,
    resultStatusOf: CellResultStatusReader,
  ) => NotebookTransitionResult<T>,
  options?: NotebookMutateOptions,
) => Promise<T>

// Live-only refresh state, read straight off the refresh engine. Absent for
// unmounted notebooks — the tool docs say so, so an agent never reads absence
// as "not refreshing" or "not blocked".
export type CellRefreshView = {
  refreshing: boolean
  // Only for render-report freshness checks, never projected as a wire field.
  heldStatements?: ReadonlySet<StatementKey>
  lastRefreshError?: string
  autoRefreshBlocked?: "contains_write"
}

export type NotebookController = {
  bufferId: number
  // Route discriminant — a registry identity check would misclassify a live
  // controller as Dexie across a remount race.
  kind: "live" | "dexie"
  mutate: NotebookMutate
  mutateWithResultStatus: NotebookMutateWithResultStatus
  readView: () => Promise<NotebookViewState>
  readLiveView?: () => NotebookViewState
  readRefreshState?: () => ReadonlyMap<string, CellRefreshView>
  // Live-only: the values a cell's statements are sent now.
  readDeclareEntries?: (cellId: string) => DeclareEntry[]
  // Live-only, like readRefreshState: the snapshot-load status of one cell,
  // read off the provider's hydration engine (mount-independent). Passive
  // transitions receive their IndexedDB-backed reader through
  // `mutateWithResultStatus`.
  readResultStatus?: (cellId: string) => CellResultStatus
  runCell: (
    cellId: string,
    signal?: AbortSignal,
    sql?: string,
    gate?: RunCellGate,
  ) => Promise<RunCellSummary>
  syncVariableOptions: (
    diff: VariableSettingsDiff,
  ) => Promise<VariableValuesEntry[]>
  waitForVariableOptions: () => Promise<VariableValuesEntry[]>
  flushChartSnapshots?: () => Promise<void>
}

// The subset of the live provider's actions the live controller composes over.
// `applyTransition` runs a transition against React state (cancelling any run of
// a deleted cell via its cleanup list, and recording its undo entry with the
// commit) and settles once the document is durable; the reads are synchronous
// ref snapshots.
export type NotebookControllerActions = {
  readRefreshState: () => ReadonlyMap<string, CellRefreshView>
  // Live-only: loads the lists the SQL uses that have no values because
  // their last load failed.
  loadMissingLists?: (sql: string) => Promise<void>
  readDeclareEntries?: (cellId: string) => DeclareEntry[]
  readResultStatus: (cellId: string) => CellResultStatus
  noteResultMissing: (cellId: string) => void
  runCell: (
    cellId: string,
    sql?: string,
    signal?: AbortSignal,
    expectFullValue?: boolean,
    gate?: RunCellGate,
  ) => Promise<CellRunOutcome>
  applyVariableTransition?: <T>(
    transition: (parts: ViewParts) => NotebookTransitionResult<T>,
    signal?: AbortSignal,
  ) => Promise<T>
  applyTransition: <T>(
    run: (parts: ViewParts) => NotebookTransitionResult<T>,
  ) => Promise<T>
  getCellsSnapshot: () => NotebookCell[]
  readDocument: () => Omit<ViewParts, "cells">
  flushChartSnapshots: () => Promise<void>
  settleVariableOptions: () => Promise<VariableValuesEntry[]>
}

// Wire shape accepted by `applyNotebookState`. The fields are camelCase here
// (controller-level); the snake_case JSON-schema shape is translated at the
// dispatchTool boundary. Exactly one of value / preserveValue:true per cell.
export type ApplyNotebookStateCellRequest = {
  id?: string | null
  name?: string | null
  value?: string | null
  preserveValue?: boolean | null
  type?: CellType | null
  mode?: "run" | "draw" | null
  autoRefresh?: AutoRefresh | null
  timeRange?: TimeRange | null
  timeShift?: string | null
  showTimeRange?: boolean | null
  editorHeight?: AgentHeightValue
  resultHeight?: AgentHeightValue
  view?: AgentCellView | null
  chartConfig?: ChartConfig | null
  highlightConfig?: HighlightConfig | null
  formats?: ColumnFormats | null
  interactions?: CellInteractions | null
  grid?: { x: number; y: number; w: number } | null
}

export type ApplyNotebookStateRequest = {
  layoutMode?: "list" | "grid" | null
  autoRefreshDefault?: AutoRefresh | null
  maximizedCellId?: string | null
  notebookMode?: NotebookMode | null
  variables?: NotebookVariable[] | null
  timeRange?: TimeRange | null
  // Null or omitted keeps the notebook's current value.
  chartSync?: ChartSync | null
  cells: ApplyNotebookStateCellRequest[]
}

type SqlEdit = { cellId: string; value: string; heldResult: boolean }

const sqlEditsOf = (
  previousCells: NotebookCell[],
  nextCells: NotebookCell[],
): SqlEdit[] => {
  const previousCellsById = new Map(
    previousCells.map((cell) => [cell.id, cell]),
  )
  return nextCells.flatMap((nextCell) => {
    const previousCell = previousCellsById.get(nextCell.id)
    return previousCell &&
      nextCell.type !== "markdown" &&
      previousCell.value !== nextCell.value
      ? [
          {
            cellId: nextCell.id,
            value: nextCell.value,
            heldResult: previousCell.result != null,
          },
        ]
      : []
  })
}

// Edited cells whose stored snapshot keeps none of their new statements.
const snapshotsOutdatedBy = async (
  bufferId: number,
  edits: SqlEdit[],
): Promise<string[]> => {
  const outdated: string[] = []
  for (const { cellId, value } of edits) {
    try {
      const snapshot = await loadCellSnapshot(bufferId, cellId)
      if (
        snapshot &&
        !snapshotResultsHaveMatchingStatement(
          snapshot.results,
          getQueriesFromText(value),
        )
      ) {
        outdated.push(cellId)
      }
    } catch {
      // The document edit is already durable. A later hydration retries
      // reconciliation if IndexedDB could not be inspected here.
    }
  }
  return outdated
}

// The passive route's counterpart of the live commit's undo recording.
const recordCommittedInsertion = (
  bufferId: number,
  { parts, undoInsertCellId }: NotebookTransitionResult<unknown>,
) => {
  if (undoInsertCellId === undefined) return
  recordUndoEntry(bufferId, {
    change: "insert",
    placements: cellPlacementsOf(parts.cells, parts.settings.layout, [
      undoInsertCellId,
    ]),
  })
}

export const createNotebookController = (
  bufferId: number,
  liveActionsRef: { current: NotebookControllerActions },
): NotebookController => {
  // The live surface's transition runner: apply the transition to React state
  // via the provider, which settles once the document is durable. A provider
  // with variable support routes through applyVariableTransition, which
  // commits variable values with the document. A result held only in a
  // snapshot (a released cell) is checked after that, and an outdated one is
  // dropped like on the passive route.
  const applyMutation = async <T>(
    run: (parts: ViewParts) => NotebookTransitionResult<T>,
    signal?: AbortSignal,
  ): Promise<T> => {
    let snapshotEdits: SqlEdit[] = []
    let withSnapshotsCleared: ((cellIds: string[]) => T) | undefined
    const tracked = (parts: ViewParts): NotebookTransitionResult<T> => {
      const out = run(parts)
      if (out.parts === parts) return out
      snapshotEdits = sqlEditsOf(parts.cells, out.parts.cells).filter(
        (edit) => !edit.heldResult,
      )
      withSnapshotsCleared = out.withSnapshotsCleared
      return out
    }
    const { applyVariableTransition, applyTransition } = liveActionsRef.current
    const result = await (applyVariableTransition
      ? applyVariableTransition(tracked, signal)
      : applyTransition(tracked))
    if (!withSnapshotsCleared) return result
    const outdatedSnapshots = await snapshotsOutdatedBy(bufferId, snapshotEdits)
    for (const cellId of outdatedSnapshots) {
      liveActionsRef.current.noteResultMissing(cellId)
    }
    await Promise.all(
      outdatedSnapshots.map((cellId) =>
        deleteCellSnapshot(bufferId, cellId).catch(() => undefined),
      ),
    )
    return withSnapshotsCleared(outdatedSnapshots)
  }
  const mutate: NotebookMutate = (transition, options) =>
    applyMutation(transition, options?.signal)
  const mutateWithResultStatus: NotebookMutateWithResultStatus = (
    transition,
    options,
  ) =>
    applyMutation(
      (parts) => transition(parts, liveActionsRef.current.readResultStatus),
      options?.signal,
    )

  const readLiveView = (): NotebookViewState => {
    const document = liveActionsRef.current.readDocument()
    return {
      cells: liveActionsRef.current.getCellsSnapshot(),
      settings: { ...document.settings },
      maximizedCellId: document.maximizedCellId ?? undefined,
      notebookMode: document.notebookMode,
      fullscreen: document.fullscreen,
    }
  }
  return {
    bufferId,
    kind: "live",
    mutate,
    mutateWithResultStatus,
    readLiveView,
    readView: () => Promise.resolve(readLiveView()),
    readRefreshState: () => liveActionsRef.current.readRefreshState(),
    ...(liveActionsRef.current.readDeclareEntries && {
      readDeclareEntries: (cellId: string) =>
        liveActionsRef.current.readDeclareEntries?.(cellId) ?? [],
    }),
    readResultStatus: (cellId) =>
      liveActionsRef.current.readResultStatus(cellId),
    // runCell is not a transition, so it does not inherit requireCellIn — guard
    // it here, matching the passive route's requireCellIn in runHeadlessCell.
    runCell: async (cellId, signal, sql, gate) => {
      const cellBefore = requireCellIn(
        liveActionsRef.current.getCellsSnapshot(),
        cellId,
        bufferId,
      )

      if (sql !== undefined && sql !== cellBefore.value) {
        return {
          ...summarizeCellResults(undefined),
          unverified: true,
          interruption: "cell_changed",
          note: CELL_CHANGED_BEFORE_RUN_NOTE,
        }
      }

      // An agent's run loads the lists the cell uses whose last load failed,
      // as a run of a notebook that is not open does.
      if (gate?.kind === "explicit")
        await untilReadyOrAborted(async () => {
          await liveActionsRef.current.loadMissingLists?.(cellBefore.value)
        }, signal).catch(() => undefined)

      const outcome = await liveActionsRef.current.runCell(
        cellId,
        sql,
        signal,
        true,
        gate,
      )
      if (outcome.denied !== undefined || outcome.skipped !== undefined) {
        return {
          ...summarizeCellResults(undefined),
          ...(outcome.denied !== undefined
            ? { denied: outcome.denied, deniedCode: outcome.deniedCode }
            : {}),
          ...(outcome.skipped !== undefined
            ? { skipped: outcome.skipped }
            : {}),
        }
      }
      const {
        superseded,
        cellChanged,
        notStarted,
        resultCleared,
        cancelled,
        result,
      } = outcome

      if (cancelled !== undefined && notStarted) {
        return cancelledBeforeLaunchSummary(cancelled)
      }
      if (superseded || cellChanged || resultCleared) {
        // Every run the runner did not record names why: a newer run or a
        // cleared result when nothing aborted it, or its changed SQL.
        const cause =
          cancelled ??
          (superseded
            ? "superseded"
            : resultCleared
              ? "result_cleared"
              : undefined)
        return {
          ...summarizeCellResults(undefined),
          unverified: true,
          ...(cause !== undefined ? { cancelled: cause } : {}),
          ...(cellChanged ? { interruption: "cell_changed" as const } : {}),
          note: notStarted
            ? CELL_CHANGED_BEFORE_RUN_NOTE
            : resultCleared
              ? RESULT_CLEARED_MID_RUN_NOTE
              : cellChanged
                ? CELL_CHANGED_MID_RUN_NOTE
                : midRunCancellationNote(cancelled ?? "superseded"),
        }
      }

      // Summarize the result THIS run produced — never cell.result, which a
      // draw cell's auto-refresh replaces independently of the run.
      const cell = liveActionsRef.current
        .getCellsSnapshot()
        .find((c) => c.id === cellId)
      const freshCell = cell && result ? { ...cell, result } : undefined

      return summarizeCellResults(freshCell)
    },
    syncVariableOptions: () => liveActionsRef.current.settleVariableOptions(),
    waitForVariableOptions: () =>
      liveActionsRef.current.settleVariableOptions(),
    flushChartSnapshots: () => liveActionsRef.current.flushChartSnapshots(),
  }
}

// A stateless NotebookController over the persisted buffer: each op is a
// queued read→transition→write on the buffer's Dexie row, so agent edits to
// unmounted notebooks are durable without ever mounting them.

const notebookGone = (bufferId: number): NotebookToolError =>
  new NotebookToolError("deleted", `Notebook ${bufferId} no longer exists.`)

const notebookArchivedMidEdit = (bufferId: number): NotebookToolError =>
  new NotebookToolError(
    "archived",
    `Notebook ${bufferId} was archived while this edit was in flight; nothing was changed. Call get_notebook_state to re-sync, then retry.`,
  )

export const __resetNotebookDexieControllerForTests = (): void => {
  __resetNotebookDexieViewForTests()
  __resetNotebookHeadlessRunsForTests()
}

export const createDexieNotebookController = (
  bufferId: number,
  deps: DexieControllerDeps,
  signal?: AbortSignal,
): NotebookController => {
  const requireActive = (): void => {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError")
    }
  }

  // Refuses the write if the buffer is being mounted. A mount claims the buffer
  // synchronously, then enqueues its seed read; so a claim already visible here
  // means the seed is queued ahead of this write and won't see it — the mounted
  // provider would then persist over it. If the claim lands after this write is
  // enqueued, the seed is ordered behind it and the write survives, so we allow
  // it. Checked before enqueue to keep that ordering decisive. The error
  // names who opened the notebook: the one whose session holds it now.
  const requireUnclaimed = (): void => {
    if (deps.isBufferClaimed()) {
      const opened =
        mountOpenerSince(bufferId, getMountEpoch(bufferId)) === "agent"
          ? `The agent opened notebook ${bufferId} (${AGENT_OPENING_WAYS})`
          : `The user opened notebook ${bufferId}`
      throw new NotebookToolError(
        "mounted_mid_edit",
        `${opened} while this edit was in flight; nothing was changed. ` +
          "Call get_notebook_state to re-sync, then retry.",
      )
    }
  }

  let variableReport: VariableValuesEntry[] | undefined
  const runMutation = async <T>(
    produce: (parts: ViewParts) => Promise<NotebookTransitionResult<T>>,
    { initiator, signal: mutateSignal }: NotebookMutateOptions = {},
  ): Promise<T> => {
    requireActive()
    requireUnclaimed()
    const { result, touchedCellId, changed } = await enqueueBufferTask(
      bufferId,
      async () => {
        const view = await readNotebookView(bufferId)
        const parts = partsOf(view)
        const out = await produce(parts)
        requireActive()
        if (out.parts === parts) return { result: out.result, changed: false }
        let commit: Awaited<ReturnType<typeof commitView>> = "committed"
        if (out.variables) {
          const diff = out.variables
          const operationSignal =
            mutateSignal ?? signal ?? new AbortController().signal
          const prepared = await retryOnGlobalsChange(async () => {
            const globals = await readStoredGlobals()
            const values =
              preparedForSettings(
                out.preparedVariables,
                out.parts.settings,
                globals.variables,
              ) ??
              (await prepareNotebookVariables(
                {
                  quest: deps.getQuest(),
                  signal: operationSignal,
                  validateAll: true,
                  force: new Set(
                    [
                      ...diff.changed,
                      ...diff.redefined,
                      ...(diff.timeRangeChanged ? TIME_VARIABLE_NAMES : []),
                    ].map((name) => name.toLowerCase()),
                  ),
                },
                bufferId,
                out.parts.settings,
                globals.variables,
              ))
            requireActive()
            requireUnclaimed()
            await commitNotebookVariables(
              bufferId,
              values,
              globals.revision,
              async () => {
                commit = await commitView(bufferId, out.parts)
                if (commit !== "committed") throw notebookGone(bufferId)
              },
              operationSignal,
            )
            return values
          })
          variableReport = [
            ...prepared.global.report,
            ...prepared.notebook.report,
          ]
        } else commit = await commitView(bufferId, out.parts)
        if (commit === "deleted") {
          throw notebookGone(bufferId)
        }
        if (commit === "archived") {
          throw notebookArchivedMidEdit(bufferId)
        }
        if (out.clearUndoHistory) clearNotebookUndoHistory(bufferId)
        recordCommittedInsertion(bufferId, out)
        // Invalidate only after the document commit succeeds. Because this is
        // still inside the per-buffer queue, a completed headless request
        // cannot interleave its result commit between this mutation and the
        // invalidation.
        if (out.cancelRuns) {
          cancelHeadlessCellRuns(
            bufferId,
            out.cancelRuns.cellIds,
            out.cancelRuns.reason,
          )
        }
        if (out.cleanup && out.cleanup.cellIds.length > 0) {
          cancelHeadlessCellRuns(bufferId, out.cleanup.cellIds, "cell_deleted")
        }
        // Runs only after a durable commit and is never awaited: the write is
        // done, and failing the tool over orphaned snapshot/layout cleanup
        // would misreport it.
        if (out.cleanup) {
          for (const cellId of out.cleanup.cellIds) {
            void deleteCellSnapshot(bufferId, cellId).catch(() => undefined)
            removeNotebookCellLayouts(bufferId, cellId)
            clearChartZoom({ bufferId, cellId })
          }
        }
        const outdatedSnapshots = await snapshotsOutdatedBy(
          bufferId,
          sqlEditsOf(view.cells, out.parts.cells),
        )
        const snapshotsToDelete = new Set([
          ...(out.deleteSnapshots?.cellIds ?? []),
          ...outdatedSnapshots,
        ])
        // Semantic invalidation is awaited so an immediate passive read cannot
        // observe a stale snapshot key after the mutation resolves.
        await Promise.all(
          [...snapshotsToDelete].map((cellId) =>
            deleteCellSnapshot(bufferId, cellId).catch(() => undefined),
          ),
        )
        return {
          result: out.withSnapshotsCleared
            ? out.withSnapshotsCleared(outdatedSnapshots)
            : out.result,
          touchedCellId: out.touchedCellId,
          changed: true,
        }
      },
    )
    if (changed && initiator !== "user") {
      emitAgentEdit({ bufferId, cellId: touchedCellId })
    }
    return result
  }
  const mutate: NotebookMutate = (transition, options) =>
    runMutation((parts) => Promise.resolve(transition(parts)), options)
  const mutateWithResultStatus: NotebookMutateWithResultStatus = (
    transition,
    options,
  ) =>
    runMutation(
      async (parts) =>
        transition(parts, await loadPassiveResultStatusReader(bufferId)),
      options,
    )

  return {
    bufferId,
    kind: "dexie",
    mutate,
    mutateWithResultStatus,
    readView: () =>
      enqueueBufferTask(bufferId, () => readNotebookView(bufferId)),
    runCell: (cellId, signal, sql, gate) =>
      runHeadlessCell(bufferId, deps, cellId, signal, sql, gate),
    syncVariableOptions: (diff) =>
      variableReport
        ? Promise.resolve(variableReport)
        : syncHeadlessVariableOptions(bufferId, deps, diff, signal),
    waitForVariableOptions: () => Promise.resolve([]),
  }
}
