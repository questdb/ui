import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { MutableRefObject } from "react"
import type { CapturedExecution } from "./variables/captureExecution"
import type {
  CellResult,
  NotebookCell,
  SingleQueryResult,
} from "../../../store/notebook"
import type {
  ExecuteSingle,
  QueryExecResult,
} from "../../../hooks/useQueryExecution"
import { eventBus } from "../../../modules/EventBus"
import { EventType } from "../../../modules/EventBus/types"
import { getQueriesFromText } from "../Monaco/utils"
import {
  hasWriteStatement,
  requireAllDQL,
  resolveRunBarrier,
  type ClassifiedStatement,
  type PermissionDecision,
  type RunBarrierOutcome,
  type RunCellGate,
} from "../../../utils/tools/permissions"
import { statementRequestLimiter } from "../../../utils/questdb/requestLimiter"
import {
  buildInitialScriptResults,
  type CellRunOutcome,
  errorResult,
  NOTEBOOK_ROW_CAP,
  resolveRunCompletion,
  singleResultFromExec,
} from "./notebookUtils"
import { runHistoryPatch } from "./runHistory"
import {
  cancelledResult,
  cancelReasonOf,
  runCancellationOf,
  runCancelReasonOf,
  type RunCancellation,
  type RunCancelReason,
} from "./runCancellation"
import { hasPendingResult, statementKeysFor } from "./statementIdentity"
import { persistCellSnapshot } from "./persistCellSnapshot"
import { updateCellSnapshotActiveIndex } from "../../../store/notebookResults"
import {
  authSessionState,
  type AuthSession,
} from "../../../modules/OAuth2/authSessionState"
import {
  isSessionEnded,
  sessionEndedQueryMessage,
} from "../../../modules/OAuth2/session"
import {
  trackNotebookExecution,
  type NotebookExecutionOutcome,
} from "../../../modules/ConsoleEventTracker/notebookExecutionEvents"
import { openNotebookEndReason } from "../../../utils/notebooks/notebookController"

export type DrawGateOutcome =
  | { granted: true }
  | { granted: false; reason?: string }

const publishSchemaIfMutating = (exec: QueryExecResult): void => {
  if (exec.type === "ddl" || exec.type === "dml") {
    eventBus.publish(EventType.MSG_QUERY_SCHEMA)
  }
}

const beginCellRun = (runGenerations: Map<string, number>, cellId: string) => {
  const generation = (runGenerations.get(cellId) ?? 0) + 1
  runGenerations.set(cellId, generation)

  return () => runGenerations.get(cellId) === generation
}

// The reason the cell's controllers were aborted with, when any were.
const cancellationOf = (
  controllers: readonly AbortController[],
): RunCancellation | undefined => {
  const aborted = controllers.find((c) => c.signal.aborted)
  return aborted ? runCancellationOf(aborted.signal) : undefined
}

// The outcome of a run that settled before another run took the cell over. A
// newer run aborts this one first and starts once its variables are read, so
// a run it stopped can still settle as the cell's current one.
const settledRunOutcome = (
  ok: boolean,
  controllers: readonly AbortController[],
  result: CellResult,
): CellRunOutcome =>
  controllers.some((c) => runCancelReasonOf(c.signal.reason) === "superseded")
    ? { ok, superseded: true, cancelled: "superseded", result }
    : { ok, superseded: false, result }

const supersedeCellRun = (
  runGenerations: Map<string, number>,
  cellId: string,
) => {
  runGenerations.set(cellId, (runGenerations.get(cellId) ?? 0) + 1)
}

// `reason` names why the runs stop, before or after their SQL is sent.
export const abortCellRunsOnUnmount = (
  barrierControllers: Map<string, Set<AbortController>>,
  requestControllers: Map<string, AbortController[]>,
  runGenerations: Map<string, number>,
  reason?: RunCancelReason,
): void => {
  const cellIds = new Set([
    ...barrierControllers.keys(),
    ...requestControllers.keys(),
  ])
  cellIds.forEach((cellId) => supersedeCellRun(runGenerations, cellId))
  barrierControllers.forEach((claims) => {
    claims.forEach((controller) => controller.abort(reason))
  })
  requestControllers.forEach((controllers) => {
    controllers.forEach((controller) => controller.abort(reason))
  })
  barrierControllers.clear()
  requestControllers.clear()
}

// A pending frame can belong to either a first run or a refresh. Keep that
// distinction on its execution, independently of whether Edit started it.
type RunPresentation = "first-edit" | "first-other" | "refresh"

const cancelledExecResult = (query: string): QueryExecResult => ({
  type: "error",
  query,
  columns: [],
  dataset: [],
  count: 0,
  error: "Cancelled by user",
})

type StatementLaunch =
  | { launched: true; exec: QueryExecResult }
  | { launched: false }

const interruptedRunMessage = (
  launch: StatementLaunch,
  session: AuthSession,
) => {
  if (session.isCurrent()) return undefined
  if (!launch.launched) {
    return sessionEndedQueryMessage({ requestNotSent: true })
  }
  if (isSessionEnded(launch.exec)) return sessionEndedQueryMessage(launch.exec)
}

// The limiter rejects a queued statement when its signal aborts, before any
// request exists. Only a launched statement can have reached the server, so
// only that one lands as the unverifiable "Cancelled by user" error; a queued
// one is plainly cancelled.
export const launchStatement = async (
  execute: () => Promise<QueryExecResult>,
  signal: AbortSignal,
  query: string,
): Promise<StatementLaunch> => {
  let launched = false
  try {
    const exec = await statementRequestLimiter(() => {
      launched = true
      return execute()
    }, signal)
    return { launched: true, exec }
  } catch {
    return launched
      ? { launched: true, exec: cancelledExecResult(query) }
      : { launched: false }
  }
}

type Options = {
  loadMissingLists?: (sql: string) => void
  captureExecution: (
    cellId: string,
    sql: string,
    signal?: AbortSignal,
  ) => Promise<CapturedExecution>
  bufferId: number
  cellsRef: MutableRefObject<NotebookCell[]>
  updateCellResult: (
    cellId: string,
    index: number,
    result: SingleQueryResult,
    activeIndex?: number,
  ) => void
  updateCell: (cellId: string, updates: Partial<NotebookCell>) => void
  updateCells: (updater: (prev: NotebookCell[]) => NotebookCell[]) => void
  setScriptSummary: (
    cellId: string,
    summary: { successCount: number; failedCount: number; durationMs: number },
  ) => void
  onSnapshotPersisted: (cellId: string, results: SingleQueryResult[]) => void
}

export const useCellExecution = ({
  loadMissingLists,
  captureExecution,
  bufferId,
  cellsRef,
  updateCellResult,
  updateCell,
  updateCells,
  setScriptSummary,
  onSnapshotPersisted,
}: Options) => {
  const [runningCells, setRunningCells] = useState<
    Map<string, RunPresentation>
  >(() => new Map())
  const { runningCellIds, firstRunCellIds } = useMemo(() => {
    const firstRunCellIds = new Set<string>()
    for (const [cellId, presentation] of runningCells) {
      if (presentation === "first-edit") firstRunCellIds.add(cellId)
    }
    return { runningCellIds: new Set(runningCells.keys()), firstRunCellIds }
  }, [runningCells])

  const abortControllersRef = useRef<Map<string, AbortController[]>>(new Map())

  // Barrier-phase claims: a run that is still validating has no per-query
  // controllers yet, so cancel and delete reach it through this map.
  const barrierAbortsRef = useRef<Map<string, Set<AbortController>>>(new Map())

  const runGenerationRef = useRef<Map<string, number>>(new Map())

  const autoFocusRef = useRef<Map<string, boolean>>(new Map())

  const presentationByOwner = useRef(
    new WeakMap<AbortController | AbortController[], RunPresentation>(),
  )

  // Prefer the newest validation claim over a previous request that's still
  // unwinding. Either phase can finish without clearing the other's UI.
  const publishRunningCell = useCallback((cellId: string) => {
    let owner: AbortController | AbortController[] | undefined =
      abortControllersRef.current.get(cellId)
    barrierAbortsRef.current.get(cellId)?.forEach((claim) => {
      owner = claim
    })
    const presentation = owner && presentationByOwner.current.get(owner)
    setRunningCells((prev) => {
      if (prev.get(cellId) === presentation) return prev
      const next = new Map(prev)
      if (presentation === undefined) next.delete(cellId)
      else next.set(cellId, presentation)
      return next
    })
  }, [])

  const registerRequest = useCallback(
    (
      cellId: string,
      controllers: AbortController[],
      presentation: RunPresentation,
    ) => {
      presentationByOwner.current.set(controllers, presentation)
      abortControllersRef.current.set(cellId, controllers)
      publishRunningCell(cellId)
    },
    [publishRunningCell],
  )

  const clearRunningCell = useCallback(
    (cellId: string) => {
      abortControllersRef.current.delete(cellId)
      autoFocusRef.current.delete(cellId)
      publishRunningCell(cellId)
    },
    [publishRunningCell],
  )

  // Persist a byte-capped copy of the cell's result so it survives tab-switch /
  // reload. One record per cell, restored by cell id alone.
  const persistSnapshot = useCallback(
    (cellId: string, explicitResult?: CellResult) => {
      const cell = cellsRef.current.find((c) => c.id === cellId)
      if (!cell) return
      const result = explicitResult ?? cell.result
      if (!result) return
      void persistCellSnapshot({
        bufferId,
        cellId,
        results: result.results,
        savedAt: Date.now(),
        runToken: result.timestamp,
        activeResultIndex: result.activeResultIndex,
        ...(result.activeStatementKey !== undefined
          ? { activeStatementKey: result.activeStatementKey }
          : {}),
        ...(result.script ? { script: result.script } : {}),
      }).then((saved) => {
        if (saved) onSnapshotPersisted(cellId, result.results)
      })
    },
    [bufferId, cellsRef, onSnapshotPersisted],
  )

  // Recorded run history: only checked run commits write it, always right
  // after the commit's generation-and-SQL checks passed, from the frame the
  // run just landed.
  const stampRunHistory = useCallback(
    (cellId: string) => {
      const cell = cellsRef.current.find((c) => c.id === cellId)
      if (!cell?.result) return
      updateCell(cellId, runHistoryPatch(cell.result))
    },
    [cellsRef, updateCell],
  )

  const runScript = useCallback(
    async (
      cellId: string,
      queries: string[],
      externalSignal: AbortSignal | undefined,
      expectFullValue: boolean,
      valueAtRunStart: string,
      executeSingle: ExecuteSingle,
      presentation: RunPresentation,
    ): Promise<CellRunOutcome> => {
      if (queries.length === 0) return { ok: false, superseded: false }

      const prior = abortControllersRef.current.get(cellId)
      prior?.forEach((c) => c.abort("superseded" satisfies RunCancelReason))

      const isCurrentRun = beginCellRun(runGenerationRef.current, cellId)
      const startCell = cellsRef.current.find((c) => c.id === cellId)
      const priorResult = hasPendingResult(startCell?.result)
        ? undefined
        : startCell?.result

      // One AbortController per query so `cancelQuery(index)` cancels just that slot.
      const controllers = queries.map(() => new AbortController())
      const onExternalAbort = () =>
        controllers.forEach((c) => c.abort(externalSignal?.reason))
      if (externalSignal?.aborted) {
        onExternalAbort()
      } else {
        externalSignal?.addEventListener("abort", onExternalAbort, {
          once: true,
        })
      }
      registerRequest(cellId, controllers, presentation)
      autoFocusRef.current.set(cellId, true)

      const startTime = Date.now()

      const initialCellResult: CellResult = {
        results: buildInitialScriptResults(queries),
        activeResultIndex: 0,
        timestamp: Date.now(),
      }
      updateCell(cellId, { result: initialCellResult })

      const finalResults = buildInitialScriptResults(queries)

      let successCount = 0
      let failedCount = 0
      let cancelledCount = 0
      const runSucceeded = () => failedCount === 0 && cancelledCount === 0
      const cancelFrom = (index: number, signal: AbortSignal) => {
        for (let j = index; j < queries.length; j++) {
          const cancelled = cancelledResult(queries[j], cancelReasonOf(signal))
          finalResults[j] = cancelled
          updateCellResult(cellId, j, cancelled)
        }
        cancelledCount += queries.length - index
      }

      try {
        for (let i = 0; i < queries.length; i++) {
          const perQuery = controllers[i]
          if (perQuery.signal.aborted) {
            cancelFrom(i, perQuery.signal)
            break
          }

          const sql = queries[i]
          const isAuto = autoFocusRef.current.get(cellId)
          updateCellResult(
            cellId,
            i,
            { type: "running", query: sql },
            isAuto ? i : undefined,
          )

          const launch = await launchStatement(
            () => executeSingle(sql, perQuery.signal, NOTEBOOK_ROW_CAP),
            perQuery.signal,
            sql,
          )
          if (!isCurrentRun()) {
            return {
              ok: runSucceeded(),
              superseded: true,
              cancelled: cancellationOf(controllers),
            }
          }
          if (!launch.launched) {
            cancelFrom(i, perQuery.signal)
            break
          }
          const result = launch.exec
          const landed = singleResultFromExec(result, sql, perQuery.signal)
          finalResults[i] = landed
          updateCellResult(cellId, i, landed)
          publishSchemaIfMutating(result)

          if (result.type === "error") {
            failedCount++
            // An aborted statement was stopped, it did not fail: the rest is
            // cancelled, not skipped.
            if (perQuery.signal.aborted) {
              cancelFrom(i + 1, perQuery.signal)
            } else {
              for (let j = i + 1; j < queries.length; j++) {
                const skipped = cancelledResult(queries[j], "priorFailure")
                finalResults[j] = skipped
                updateCellResult(cellId, j, skipped)
              }
            }
            break
          }
          successCount++
        }

        const liveCell = cellsRef.current.find((c) => c.id === cellId)
        if (!liveCell) {
          return {
            ok: runSucceeded(),
            superseded: false,
            resultCleared: true,
          }
        }
        const completion = resolveRunCompletion(
          liveCell,
          valueAtRunStart,
          expectFullValue,
        )
        if (completion === "result_cleared") {
          return {
            ok: runSucceeded(),
            superseded: false,
            resultCleared: true,
          }
        }
        if (completion === "cell_changed") {
          updateCell(cellId, { result: priorResult })
          return {
            ok: runSucceeded(),
            superseded: false,
            cellChanged: true,
          }
        }
        if (!liveCell.result) {
          updateCell(cellId, {
            result: {
              results: finalResults,
              activeResultIndex: 0,
              timestamp: Date.now(),
            },
          })
        }
        setScriptSummary(cellId, {
          successCount,
          failedCount,
          durationMs: Date.now() - startTime,
        })
        stampRunHistory(cellId)
        persistSnapshot(cellId)
      } finally {
        externalSignal?.removeEventListener("abort", onExternalAbort)
        if (isCurrentRun()) {
          clearRunningCell(cellId)
        }
      }

      return settledRunOutcome(runSucceeded(), controllers, {
        results: finalResults,
        activeResultIndex: 0,
        timestamp: Date.now(),
      })
    },
    [
      cellsRef,
      updateCell,
      updateCellResult,
      setScriptSummary,
      stampRunHistory,
      persistSnapshot,
      registerRequest,
      clearRunningCell,
    ],
  )

  // One running window covers the whole phase: the barrier (validation) and
  // the request. A claim opens it; the window closes once the cell has
  // neither a pending claim nor an in-flight request. Cancel, delete and an
  // agent mode change reach a validating phase through the claim's signal.
  const claimBarrier = useCallback(
    (
      cellId: string,
      externalSignal: AbortSignal | undefined,
      presentation: RunPresentation,
    ) => {
      const ac = new AbortController()
      const onExternalAbort = () => ac.abort(externalSignal?.reason)
      externalSignal?.addEventListener("abort", onExternalAbort, { once: true })
      const claims =
        barrierAbortsRef.current.get(cellId) ?? new Set<AbortController>()
      claims.add(ac)
      barrierAbortsRef.current.set(cellId, claims)
      presentationByOwner.current.set(ac, presentation)
      publishRunningCell(cellId)
      return {
        signal: ac.signal,
        release: () => {
          externalSignal?.removeEventListener("abort", onExternalAbort)
          claims.delete(ac)
          if (
            claims.size === 0 &&
            barrierAbortsRef.current.get(cellId) === claims
          ) {
            barrierAbortsRef.current.delete(cellId)
          }
        },
      }
    },
    [publishRunningCell],
  )

  // Parallel run for refreshable (non-write) cells: every DQL statement
  // launches at once through the shared limiter; an invalid statement is
  // skipped with its validation error as the slot result; one failure skips
  // nothing. No tab auto-advance — completion order is random.
  const runParallel = useCallback(
    async (
      cellId: string,
      queries: string[],
      classified: ClassifiedStatement[],
      externalSignal: AbortSignal | undefined,
      expectFullValue: boolean,
      valueAtRunStart: string,
      executeSingle: ExecuteSingle,
      effectiveQueryFor: CapturedExecution["effectiveQueryFor"],
      presentation: RunPresentation,
    ): Promise<CellRunOutcome> => {
      const prior = abortControllersRef.current.get(cellId)
      prior?.forEach((c) => c.abort("superseded" satisfies RunCancelReason))

      const isCurrentRun = beginCellRun(runGenerationRef.current, cellId)
      const startCell = cellsRef.current.find((c) => c.id === cellId)
      const priorResult = hasPendingResult(startCell?.result)
        ? undefined
        : startCell?.result

      const controllers = queries.map(() => new AbortController())
      const onExternalAbort = () =>
        controllers.forEach((c) => c.abort(externalSignal?.reason))
      if (externalSignal?.aborted) {
        onExternalAbort()
      } else {
        externalSignal?.addEventListener("abort", onExternalAbort, {
          once: true,
        })
      }
      registerRequest(cellId, controllers, presentation)
      autoFocusRef.current.set(cellId, false)

      const startTime = Date.now()
      updateCell(cellId, {
        result: {
          results: buildInitialScriptResults(queries),
          activeResultIndex: 0,
          timestamp: Date.now(),
        },
      })
      const finalResults = buildInitialScriptResults(queries)

      let failedCount = 0
      let cancelledCount = 0
      let sessionEndedError: string | undefined
      const session = authSessionState.capture()
      const runSucceeded = () => failedCount === 0 && cancelledCount === 0
      const cancelStatement = (index: number, sql: string) => {
        cancelledCount++
        const cancelled = cancelledResult(
          sql,
          cancelReasonOf(controllers[index].signal),
        )
        finalResults[index] = cancelled
        if (isCurrentRun()) updateCellResult(cellId, index, cancelled)
      }
      try {
        await Promise.all(
          queries.map(async (sql, index) => {
            const stmt = classified[index]
            if (stmt?.klass === "ERROR") {
              failedCount++
              const invalid = errorResult(
                sql,
                stmt.error ?? "Invalid statement",
                effectiveQueryFor?.(sql),
              )
              finalResults[index] = invalid
              if (isCurrentRun()) updateCellResult(cellId, index, invalid)
              return
            }
            const perQuery = controllers[index]
            if (perQuery.signal.aborted) {
              cancelStatement(index, sql)
              return
            }
            updateCellResult(cellId, index, { type: "running", query: sql })
            const launch = await launchStatement(
              () => executeSingle(sql, perQuery.signal, NOTEBOOK_ROW_CAP),
              perQuery.signal,
              sql,
            )
            if (!isCurrentRun()) {
              if (queries.length === 1) {
                sessionEndedError = interruptedRunMessage(launch, session)
              }
              return
            }
            if (!launch.launched) {
              cancelStatement(index, sql)
              return
            }
            const result = launch.exec
            const mapped = singleResultFromExec(result, sql, perQuery.signal)
            const landed =
              perQuery.signal.aborted && mapped.type === "error"
                ? { ...mapped, stoppedByUser: true as const }
                : mapped
            finalResults[index] = landed
            updateCellResult(cellId, index, landed)
            if (result.type === "error") failedCount++
          }),
        )

        if (!isCurrentRun()) {
          return {
            ok: runSucceeded(),
            superseded: true,
            cancelled: cancellationOf(controllers),
            ...(sessionEndedError && { sessionEndedError }),
          }
        }
        const liveCell = cellsRef.current.find((c) => c.id === cellId)
        if (!liveCell) {
          return {
            ok: runSucceeded(),
            superseded: false,
            resultCleared: true,
          }
        }
        const completion = resolveRunCompletion(
          liveCell,
          valueAtRunStart,
          expectFullValue,
        )
        if (completion === "result_cleared") {
          return {
            ok: runSucceeded(),
            superseded: false,
            resultCleared: true,
          }
        }
        if (completion === "cell_changed") {
          updateCell(cellId, { result: priorResult })
          return {
            ok: runSucceeded(),
            superseded: false,
            cellChanged: true,
          }
        }
        if (!liveCell.result) {
          updateCell(cellId, {
            result: {
              results: finalResults,
              activeResultIndex: 0,
              timestamp: Date.now(),
            },
          })
        }
        if (queries.length > 1) {
          setScriptSummary(cellId, {
            successCount: queries.length - failedCount - cancelledCount,
            failedCount,
            durationMs: Date.now() - startTime,
          })
        }
        stampRunHistory(cellId)
        persistSnapshot(cellId)
      } finally {
        externalSignal?.removeEventListener("abort", onExternalAbort)
        if (isCurrentRun()) {
          clearRunningCell(cellId)
        }
      }

      return settledRunOutcome(runSucceeded(), controllers, {
        results: finalResults,
        activeResultIndex: 0,
        timestamp: Date.now(),
      })
    },
    [
      cellsRef,
      updateCell,
      updateCellResult,
      setScriptSummary,
      stampRunHistory,
      persistSnapshot,
      registerRequest,
      clearRunningCell,
    ],
  )

  const runCell = useCallback(
    async (
      cellId: string,
      sql?: string,
      externalSignal?: AbortSignal,
      expectFullValue: boolean = false,
      gate?: RunCellGate,
      fromEdit = false,
    ): Promise<CellRunOutcome> => {
      const notRun: CellRunOutcome = { ok: false, superseded: false }
      const cell = cellsRef.current.find((c) => c.id === cellId)
      if (!cell) return notRun
      // Markdown cells hold prose, not SQL — never execute them.
      if (cell.type === "markdown") return notRun

      const queryText = sql ?? cell.value
      if (!queryText.trim()) return notRun
      if (externalSignal?.aborted) return notRun

      if (expectFullValue && queryText !== cell.value) {
        return {
          ok: false,
          superseded: false,
          cellChanged: true,
          notStarted: true,
        }
      }

      const queries = getQueriesFromText(queryText)
      if (queries.length === 0) return notRun

      // The run claims the cell before the barrier: the attribution baseline
      // is the gesture-time value, and the claim keeps the running window open
      // while the run is still validating. A replacement inherits a pending
      // frame's provenance, not its predecessor's Edit/agent presentation.
      const valueAtRunStart = cell.value
      const priorControllers = abortControllersRef.current.get(cellId)
      const priorPresentation =
        priorControllers && presentationByOwner.current.get(priorControllers)
      const firstFrame =
        cell.result == null ||
        (hasPendingResult(cell.result) &&
          priorPresentation !== undefined &&
          priorPresentation !== "refresh")
      const presentation: RunPresentation = firstFrame
        ? fromEdit
          ? "first-edit"
          : "first-other"
        : "refresh"
      const claim = claimBarrier(cellId, externalSignal, presentation)
      // Both list preparation and validation can outlive the cell, the SQL
      // the agent read, or the run itself. Check before each submission.
      const interruption = (): CellRunOutcome | undefined => {
        if (claim.signal.aborted || externalSignal?.aborted)
          return {
            ...notRun,
            notStarted: true,
            cancelled: runCancellationOf(claim.signal),
          }
        const live = cellsRef.current.find((c) => c.id === cellId)
        if (!live || live.type === "markdown") return notRun
        if (expectFullValue && live.value !== valueAtRunStart)
          return { ...notRun, cellChanged: true, notStarted: true }
      }
      const bail = (outcome: CellRunOutcome): CellRunOutcome => {
        claim.release()
        publishRunningCell(cellId)
        return outcome
      }

      // The run starts with the values of this moment. They are captured once,
      // so validation and the run see the same ones.
      let barrier: RunBarrierOutcome
      let captured: CapturedExecution
      try {
        // An agent's run retries failed lists. Capturing waits for them.
        if (gate && (gate.kind === "explicit" || !gate.initiator))
          loadMissingLists?.(queryText)
        captured = await captureExecution(cellId, queryText, claim.signal)
        const beforeValidation = interruption()
        if (beforeValidation) return bail(beforeValidation)
        barrier = await resolveRunBarrier(
          queryText,
          queries.length,
          gate,
          (stmt) =>
            statementRequestLimiter(
              () => captured.validateWithGlobals(stmt, claim.signal),
              claim.signal,
            ),
        )
      } catch (error) {
        const stopped = interruption()
        if (stopped) return bail(stopped)
        claim.release()
        publishRunningCell(cellId)
        throw error
      }

      const beforeLaunch = interruption()
      if (beforeLaunch) return bail(beforeLaunch)
      if (barrier.action === "denied") {
        return bail({
          ok: false,
          superseded: false,
          denied: barrier.reason,
          deniedCode: barrier.code,
        })
      }
      if (barrier.action === "skipped") {
        return bail({ ok: false, superseded: false, skipped: barrier.reason })
      }
      // The request takes over the running window synchronously.
      claim.release()
      const classified = barrier.classified

      if (classified && !hasWriteStatement(classified)) {
        return runParallel(
          cellId,
          queries,
          classified,
          externalSignal,
          expectFullValue,
          valueAtRunStart,
          captured.executeSingle,
          captured.effectiveQueryFor,
          presentation,
        )
      }
      if (queries.length > 1) {
        return runScript(
          cellId,
          queries,
          externalSignal,
          expectFullValue,
          valueAtRunStart,
          captured.executeSingle,
          presentation,
        )
      }

      const prior = abortControllersRef.current.get(cellId)
      prior?.forEach((c) => c.abort("superseded" satisfies RunCancelReason))

      const isCurrentRun = beginCellRun(runGenerationRef.current, cellId)
      const priorRaw = cellsRef.current.find((c) => c.id === cellId)?.result
      const priorResult = hasPendingResult(priorRaw) ? undefined : priorRaw

      const ac = new AbortController()
      const onExternalAbort = () => ac.abort(externalSignal?.reason)
      externalSignal?.addEventListener("abort", onExternalAbort, {
        once: true,
      })
      registerRequest(cellId, [ac], presentation)

      // Record the parsed statement, never the raw cell text: display and
      // carryover attach results by statement content, and comments around the
      // statement would orphan the frame. Execution still sends queryText.
      const recordedQuery = queries[0]
      const runningResult: CellResult = {
        results: [{ type: "running", query: recordedQuery }],
        activeResultIndex: 0,
        timestamp: Date.now(),
      }
      updateCell(cellId, { result: runningResult })

      const session = authSessionState.capture()
      try {
        const launch = await launchStatement(
          () => captured.executeSingle(queryText, ac.signal, NOTEBOOK_ROW_CAP),
          ac.signal,
          queryText,
        )
        const ok = launch.launched && launch.exec.type !== "error"
        // A newer run (or a cancel) superseded this one; don't write its result.
        if (!isCurrentRun()) {
          const sessionEndedError = interruptedRunMessage(launch, session)
          return {
            ok,
            superseded: true,
            cancelled: cancellationOf([ac]),
            ...(sessionEndedError && { sessionEndedError }),
          }
        }
        if (launch.launched) publishSchemaIfMutating(launch.exec)
        const liveCell = cellsRef.current.find((c) => c.id === cellId)
        if (!liveCell) {
          return { ok, superseded: false, resultCleared: true }
        }
        const completion = resolveRunCompletion(
          liveCell,
          valueAtRunStart,
          expectFullValue,
        )
        if (completion === "result_cleared") {
          return { ok, superseded: false, resultCleared: true }
        }
        if (completion === "cell_changed") {
          updateCell(cellId, { result: priorResult })
          return { ok, superseded: false, cellChanged: true }
        }
        const recorded = launch.launched
          ? singleResultFromExec(launch.exec, recordedQuery, ac.signal)
          : cancelledResult(recordedQuery, cancelReasonOf(ac.signal))
        const cellResult: CellResult = {
          results: [
            ac.signal.aborted && recorded.type === "error"
              ? { ...recorded, stoppedByUser: true }
              : recorded,
          ],
          activeResultIndex: 0,
          timestamp: Date.now(),
        }
        updateCell(cellId, {
          result: cellResult,
          ...runHistoryPatch(cellResult),
        })
        persistSnapshot(cellId, cellResult)
        return settledRunOutcome(ok, [ac], cellResult)
      } finally {
        externalSignal?.removeEventListener("abort", onExternalAbort)
        if (isCurrentRun()) {
          clearRunningCell(cellId)
        }
      }
    },
    [
      cellsRef,
      loadMissingLists,
      captureExecution,
      updateCell,
      runScript,
      runParallel,
      persistSnapshot,
      claimBarrier,
      publishRunningCell,
      registerRequest,
      clearRunningCell,
    ],
  )

  // The per-tab rerun keeps its presentation (the slot blanks to a running
  // placeholder) but joins the run/refresh arbiter: it enters the run
  // generation, marks the cell running so refresh ticks skip, and its commit
  // is generation-checked. `committed` and `ok` separate: a committed error
  // result is still newer than any stale refresh error the slot carries.
  const reRunResultAt = useCallback(
    async (
      cellId: string,
      index: number,
    ): Promise<{ committed: boolean; ok: boolean }> => {
      const notCommitted = { committed: false, ok: false }
      const cell = cellsRef.current.find((c) => c.id === cellId)
      if (!cell?.result) return notCommitted
      const target = cell.result.results[index]
      if (!target || !target.query.trim()) return notCommitted
      const sql = target.query
      const session = authSessionState.capture()
      const startedAt = performance.now()
      let executionOutcome: NotebookExecutionOutcome = "not_started"

      const isCurrentRun = beginCellRun(runGenerationRef.current, cellId)
      const controllers = abortControllersRef.current.get(cellId) ?? []
      controllers[index]?.abort()
      const ac = new AbortController()
      controllers[index] = ac
      registerRequest(cellId, controllers, "refresh")

      updateCellResult(cellId, index, { type: "running", query: sql })

      try {
        let execResult: QueryExecResult
        try {
          const captured = await captureExecution(cellId, sql, ac.signal)
          execResult = await statementRequestLimiter(
            () => captured.executeSingle(sql, ac.signal, NOTEBOOK_ROW_CAP),
            ac.signal,
          )
        } catch {
          execResult = {
            type: "error",
            query: sql,
            columns: [],
            dataset: [],
            count: 0,
            error: "Cancelled by user",
          }
        }
        if (ac.signal.aborted || !isCurrentRun()) {
          executionOutcome = ac.signal.aborted ? "cancelled" : "superseded"
          return notCommitted
        }
        publishSchemaIfMutating(execResult)
        const liveCell = cellsRef.current.find((c) => c.id === cellId)
        if (!liveCell?.result) {
          executionOutcome = "unverified"
          return notCommitted
        }
        executionOutcome = execResult.requestNotSent
          ? "unverified"
          : execResult.type === "error"
            ? "error"
            : "success"
        updateCellResult(cellId, index, singleResultFromExec(execResult, sql))
        stampRunHistory(cellId)
        persistSnapshot(cellId)
        return { committed: true, ok: execResult.type !== "error" }
      } finally {
        if (session.isCurrent())
          trackNotebookExecution({
            notebookId: bufferId,
            cellId,
            mode: "grid",
            trigger: "manual_refresh",
            outcome: executionOutcome,
            durationMs: performance.now() - startedAt,
          })
        if (isCurrentRun()) {
          clearRunningCell(cellId)
        }
      }
    },
    [
      bufferId,
      cellsRef,
      captureExecution,
      updateCellResult,
      stampRunHistory,
      persistSnapshot,
      registerRequest,
      clearRunningCell,
    ],
  )

  // The Draw gesture's phase: the same claim and running window as a run,
  // ending at the mode flip instead of a request. The gate commits only
  // against the SQL and mode it saw — an edit or an agent mode change during
  // validation wins over the gesture.
  const validateForDraw = useCallback(
    async (
      cellId: string,
      externalSignal?: AbortSignal,
    ): Promise<DrawGateOutcome> => {
      const cell = cellsRef.current.find((c) => c.id === cellId)
      if (!cell || cell.type === "markdown") return { granted: false }
      const valueAtStart = cell.value
      const modeAtStart = cell.mode
      const claim = claimBarrier(
        cellId,
        externalSignal,
        cell.result == null ? "first-edit" : "refresh",
      )
      let decision: PermissionDecision
      try {
        // The cell's own entries, so a per-cell time range validates too.
        const captured = await captureExecution(
          cellId,
          valueAtStart,
          claim.signal,
        )
        decision = await requireAllDQL(valueAtStart, (stmt) =>
          statementRequestLimiter(
            () => captured.validateWithGlobals(stmt, claim.signal),
            claim.signal,
          ),
        )
      } catch (error) {
        if (claim.signal.aborted || externalSignal?.aborted) {
          return { granted: false }
        }
        throw error
      } finally {
        claim.release()
        publishRunningCell(cellId)
      }
      if (claim.signal.aborted || externalSignal?.aborted) {
        return { granted: false }
      }
      if (!decision.granted) return { granted: false, reason: decision.reason }
      const live = cellsRef.current.find((c) => c.id === cellId)
      if (!live || live.value !== valueAtStart || live.mode !== modeAtStart) {
        return { granted: false }
      }
      return { granted: true }
    },
    [cellsRef, claimBarrier, publishRunningCell, captureExecution],
  )

  // Silently discard an in-flight run: no cancelled markers, no snapshot
  // delete. For ownership hand-offs (run→draw) where the chart engine takes
  // over, and for a deleted cell; the run stops writing and reports the
  // reason it was aborted with.
  const abortCellRun = useCallback(
    (cellId: string, reason: RunCancelReason) => {
      barrierAbortsRef.current.get(cellId)?.forEach((ac) => ac.abort(reason))
      const controllers = abortControllersRef.current.get(cellId)
      if (!controllers) return
      // Supersede the in-flight run so its late resolution can't write back
      supersedeCellRun(runGenerationRef.current, cellId)
      controllers.forEach((ac) => ac.abort(reason))
      clearRunningCell(cellId)
    },
    [clearRunningCell],
  )

  const cancelCell = useCallback((cellId: string, reason?: RunCancelReason) => {
    barrierAbortsRef.current.get(cellId)?.forEach((ac) => ac.abort(reason))
    const controllers = abortControllersRef.current.get(cellId)
    if (!controllers) return
    controllers.forEach((ac) => ac.abort(reason))
  }, [])

  const cancelQuery = useCallback(
    (cellId: string, index: number) => {
      const controllers = abortControllersRef.current.get(cellId)
      if (!controllers || !controllers[index]) return
      controllers[index].abort()
      const target = cellsRef.current.find((c) => c.id === cellId)?.result
        ?.results[index]
      if (target?.type === "running") {
        updateCellResult(cellId, index, {
          ...errorResult(target.query, "Cancelled by user"),
          stoppedByUser: true,
        })
      }
    },
    [cellsRef, updateCellResult],
  )

  // The active tab is a STATEMENT, not a position: a tab the user selects may
  // hold no result yet (added since the last run), and the compact array's
  // indices shift as statements come and go.
  const setActiveStatement = useCallback(
    (cellId: string, statementKey: string) => {
      autoFocusRef.current.set(cellId, false)
      const result = cellsRef.current.find((c) => c.id === cellId)?.result
      if (!result) return
      const resultIndex = statementKeysFor(
        result.results.map((r) => r.query),
      ).indexOf(statementKey)
      const activeResultIndex =
        resultIndex === -1 ? result.activeResultIndex : resultIndex
      updateCells((prev) =>
        prev.map((c) => {
          if (c.id !== cellId || !c.result) return c
          return {
            ...c,
            result: {
              ...c.result,
              activeResultIndex,
              activeStatementKey: statementKey,
            },
          }
        }),
      )
      // Keep the snapshot on the tab the user is viewing, so a release or a
      // reload restores this tab instead of snapping back to the first.
      void updateCellSnapshotActiveIndex(
        bufferId,
        cellId,
        activeResultIndex,
        statementKey,
      ).catch(() => undefined)
    },
    [cellsRef, updateCells, bufferId],
  )

  useEffect(() => {
    const barrierControllersMap = barrierAbortsRef.current
    const controllersMap = abortControllersRef.current
    const runGenerations = runGenerationRef.current
    // Supersede before aborting so both validation- and request-phase
    // continuations bail instead of launching after teardown or overwriting
    // the cell's last good snapshot with an abort result.
    const abortRuns = (reason?: RunCancelReason) =>
      abortCellRunsOnUnmount(
        barrierControllersMap,
        controllersMap,
        runGenerations,
        reason,
      )
    // Session end aborts every request before React runs this cleanup, so
    // the aborted results would still count as current runs. Supersede them
    // as soon as the session ends instead.
    const stopOnSessionEnd = authSessionState.beforeEnd(() => abortRuns())
    // The unmount names why the notebook went away: its tab's deletion or
    // archive when one was noted, or else the user leaving it.
    return () => {
      stopOnSessionEnd()
      abortRuns(openNotebookEndReason(bufferId))
    }
  }, [bufferId])

  return {
    runningCellIds,
    firstRunCellIds,
    isCellRunning: (cellId: string) => abortControllersRef.current.has(cellId),
    runCell,
    validateForDraw,
    reRunResultAt,
    abortCellRun,
    cancelCell,
    cancelQuery,
    setActiveStatement,
  }
}
