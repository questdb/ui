import { refuse, storeChange } from "../../store/storeChange"
import { eventBus } from "../../modules/EventBus"
import { EventType } from "../../modules/EventBus/types"
import {
  authSessionState,
  type AuthSession,
} from "../../modules/OAuth2/authSessionState"
import { SESSION_ENDED_MESSAGE } from "../../modules/OAuth2/session"
import type {
  CellResult,
  DeclareEntry,
  NotebookCell,
  NotebookVariable,
  NotebookViewState,
  SingleQueryResult,
} from "../../store/notebook"
import type { Client } from "../questdb/client"
import type { RunCellSummary } from "./notebookController"
import { NotebookToolError } from "./notebookToolError"
import { enqueueBufferTask } from "./notebookBufferQueue"
import { emitAgentEdit } from "./agentActivity"
import { executeSingleRaw, type QueryExecResult } from "../executeSingleRaw"
import { getQueriesFromText } from "../../scenes/Editor/Monaco/utils"
import {
  createValidateWithGlobals,
  effectiveQueryOf,
  variablesParameterFor,
} from "../../scenes/Editor/Notebook/declareUtils"
import {
  hasWriteStatement,
  resolveRunBarrier,
  type ClassifiedStatement,
  type RunCellGate,
} from "../tools/permissions"
import { statementRequestLimiter } from "../questdb/requestLimiter"
import {
  AGENT_OPENED_MID_RUN_NOTE,
  buildInitialScriptResults,
  CELL_CHANGED_BEFORE_RUN_NOTE,
  CELL_CHANGED_MID_RUN_NOTE,
  errorResult,
  MOUNTED_MID_RUN_NOTE,
  NOTEBOOK_ROW_CAP,
  RESULT_NOT_SAVED_RUN_NOTE,
  singleResultFromExec,
  STORAGE_FULL_RUN_NOTE,
  summarizeCellResults,
  USER_CHANGED_MID_RUN_NOTE,
} from "../../scenes/Editor/Notebook/notebookUtils"
import { patchCellRunResult } from "../../scenes/Editor/Notebook/cellSizing"
import {
  cancelledBeforeLaunchSummary,
  midRunCancellationNote,
  runCancellationOf,
  type NotebookRemovalReason,
  type RunCancellation,
  type RunCancelReason,
  cancelledResult,
  cancelReasonOf,
  CELL_DELETED_MID_RUN_NOTE,
  NOTEBOOK_ARCHIVED_MID_RUN_NOTE,
  NOTEBOOK_DELETED_MID_RUN_NOTE,
} from "../../scenes/Editor/Notebook/runCancellation"
import { persistCellSnapshot } from "../../scenes/Editor/Notebook/persistCellSnapshot"
import { pruneToRecentNotebooks } from "../../store/notebookResults"
import {
  readStoredGlobals,
  resolveHeadlessDeclareEntries,
} from "./notebookVariableOptions"
import { withCellTime } from "../../scenes/Editor/Notebook/variables/cellTime"
import {
  commitView,
  partsOf,
  readNotebookBufferMeta,
  readNotebookView,
  requireCellIn,
  requireCommitted,
} from "./notebookDexieView"
import {
  getMountEpoch,
  mountOpenerSince,
  __resetBufferOwnershipForTests,
} from "./notebookController/bufferOwnership"

// Headless cell execution for unmounted notebook buffers: run the SQL outside
// the buffer queue, then commit the result behind every invalidation check
// that could make it stale (mount, user edit, newer run, rewritten SQL).

export type DexieControllerDeps = {
  // True while the buffer's provider is mounting or mounted; a run result must
  // not be recorded underneath a live owner.
  isBufferClaimed: () => boolean
  // Fresh accessor (reconnect-safe); undefined until the agent runtime registers.
  getQuest: () => Client | undefined
  // The buffer's user-action seq. A run result is not recorded when it advanced
  // between prep and commit — the user visited and changed the notebook mid-run.
  getBufferSeq: () => number
  // The notebook as it is now: on screen if it is open by then, else stored.
  readView: () => Promise<NotebookViewState>
}

type NotRecordedReason =
  | "mounted"
  | "agent_opened"
  | "notebook_archived"
  | "notebook_gone"
  | "cell_gone"
  | "cell_changed"
  | "user_changed"
  | "storage_full"
  | RunCancellation

type RunCommitOutcome =
  | { committed: true; snapshotSaved: boolean }
  | { committed: false; reason: NotRecordedReason }

type HeadlessClaim = {
  controller: AbortController
  generation: number
  launched: boolean
  // Set at launch: classification found no write among the run's statements.
  readOnly: boolean
}

type HeadlessCellClaims = {
  claims: Set<HeadlessClaim>
  nextGeneration: number
  latestLaunchedGeneration: number
}

type HeadlessRunClaim = {
  signal: AbortSignal
  launch: (readOnly: boolean) => boolean
  isCurrent: () => boolean
  release: () => void
}

// One claim covers a headless run's whole phase, validation through commit.
// Cancellation reaches it through the signal, whose reason names the cause
// (a transition, an archive, a supersession). Generations are assigned when
// validation begins, but a claim becomes authoritative only when it launches:
// a newer invocation that is denied or skipped must not cancel an in-flight
// statement. Launching stops honouring the external signal so a statement
// already in flight records its real outcome.
const headlessClaims = new Map<number, Map<string, HeadlessCellClaims>>()

const claimHeadlessRun = (
  bufferId: number,
  cellId: string,
  session: AuthSession,
  externalSignal?: AbortSignal,
): HeadlessRunClaim => {
  const perBuffer =
    headlessClaims.get(bufferId) ?? new Map<string, HeadlessCellClaims>()
  const state = perBuffer.get(cellId) ?? {
    claims: new Set<HeadlessClaim>(),
    nextGeneration: 0,
    latestLaunchedGeneration: 0,
  }
  const generation = state.nextGeneration + 1
  const claim: HeadlessClaim = {
    controller: new AbortController(),
    generation,
    launched: false,
    readOnly: false,
  }
  state.nextGeneration = generation
  state.claims.add(claim)
  perBuffer.set(cellId, state)
  headlessClaims.set(bufferId, perBuffer)
  // Ending the session cancels the claims that have not launched, but not one
  // taken after the session of its run had already ended.
  if (!session.isCurrent()) claim.controller.abort()

  const abortFromExternal = () => claim.controller.abort(externalSignal?.reason)
  if (externalSignal?.aborted) abortFromExternal()
  else
    externalSignal?.addEventListener("abort", abortFromExternal, { once: true })
  const stopExternal = () =>
    externalSignal?.removeEventListener("abort", abortFromExternal)

  return {
    signal: claim.controller.signal,
    launch: (readOnly) => {
      stopExternal()
      if (
        claim.controller.signal.aborted ||
        claim.generation < state.latestLaunchedGeneration
      ) {
        if (!claim.controller.signal.aborted) {
          claim.controller.abort("superseded" satisfies RunCancelReason)
        }
        return false
      }

      state.latestLaunchedGeneration = claim.generation
      claim.launched = true
      claim.readOnly = readOnly
      for (const older of state.claims) {
        if (older.generation < claim.generation) {
          older.controller.abort("superseded" satisfies RunCancelReason)
        }
      }
      return true
    },
    isCurrent: () =>
      !claim.controller.signal.aborted &&
      claim.generation === state.latestLaunchedGeneration,
    release: () => {
      stopExternal()
      state.claims.delete(claim)
      if (state.claims.size === 0 && perBuffer.get(cellId) === state) {
        perBuffer.delete(cellId)
      }
      if (perBuffer.size === 0 && headlessClaims.get(bufferId) === perBuffer) {
        headlessClaims.delete(bufferId)
      }
    },
  }
}

export const cancelHeadlessBufferRuns = (
  bufferId: number,
  reason: NotebookRemovalReason,
): void => {
  const perBuffer = headlessClaims.get(bufferId)
  if (!perBuffer) return
  for (const state of perBuffer.values()) {
    for (const claim of state.claims) claim.controller.abort(reason)
  }
  headlessClaims.delete(bufferId)
}

export const cancelHeadlessCellRuns = (
  bufferId: number,
  cellIds: readonly string[],
  reason: RunCancelReason,
): void => {
  const perBuffer = headlessClaims.get(bufferId)
  if (!perBuffer) return
  for (const cellId of cellIds) {
    const state = perBuffer.get(cellId)
    if (!state) continue
    for (const claim of state.claims) claim.controller.abort(reason)
  }
}

// Ending the session aborts every request. A run that has not launched is
// cancelled before it executes anything. So is a read-only run: its reads in
// flight could only come back as interrupted, and the rest as not executed,
// which would replace the previous run on record and its rows. A launched
// run that writes still records its outcome: the statements that completed
// did run, and dropping them would leave the previous run on record, so that
// an agent could repeat writes that already committed. The statement in
// flight records that the session ended around it, which leaves its outcome
// unverified, and the rest are not sent.
authSessionState.beforeEnd(() => {
  for (const perBuffer of headlessClaims.values()) {
    for (const state of perBuffer.values()) {
      for (const claim of state.claims) {
        if (!claim.launched || claim.readOnly) claim.controller.abort()
      }
    }
  }
})

// A run's statements belong to the login that started it. Once its session
// has ended, a statement is not sent, as it would run without that login's
// credentials, and is recorded as not executed.
const executeInSession = (
  session: AuthSession,
  quest: Client,
  query: string,
  variables: DeclareEntry[] | undefined,
  definedVariables: readonly NotebookVariable[],
  signal: AbortSignal,
): Promise<QueryExecResult> =>
  session.isCurrent()
    ? executeSingleRaw(quest, query, variables, signal, NOTEBOOK_ROW_CAP, {
        definedVariables,
      })
    : Promise.resolve({
        type: "error",
        query,
        columns: [],
        dataset: [],
        count: 0,
        error: SESSION_ENDED_MESSAGE,
        sessionEnded: true,
        requestNotSent: true,
      })

const emptySummary = (): RunCellSummary => ({
  success: false,
  queryCount: 0,
  results: [],
})

export const cellChangedBeforeRunSummary = (): RunCellSummary => ({
  ...emptySummary(),
  unverified: true,
  interruption: "cell_changed",
  note: CELL_CHANGED_BEFORE_RUN_NOTE,
})

const executeCellQueries = async (args: {
  queries: string[]
  queryText: string
  variables: DeclareEntry[] | undefined
  definedVariables: readonly NotebookVariable[]
  quest: Client
  session: AuthSession
  signal?: AbortSignal
  supersedeSignal: AbortSignal
}): Promise<CellResult> => {
  const {
    queries,
    queryText,
    variables,
    definedVariables,
    quest,
    session,
    signal,
    supersedeSignal,
  } = args
  const runAbort = new AbortController()
  const abortSignals = signal ? [signal, supersedeSignal] : [supersedeSignal]
  const onAbort = () =>
    runAbort.abort(abortSignals.find(({ aborted }) => aborted)?.reason)
  for (const abortSignal of abortSignals) {
    if (abortSignal.aborted) onAbort()
    else abortSignal.addEventListener("abort", onAbort, { once: true })
  }

  const isScript = queries.length > 1
  const startTime = Date.now()
  const results: SingleQueryResult[] = isScript
    ? buildInitialScriptResults(queries)
    : [{ type: "running", query: queryText }]

  try {
    let successCount = 0
    let failedCount = 0
    for (let i = 0; i < queries.length; i++) {
      // Aborted before this statement started: cancel it and the rest (live
      // parity: runScript's loop-top check). A statement that was already in
      // flight when the abort landed still records its REAL awaited outcome
      // below — it may have completed server-side, and reporting it as
      // cancelled would push the agent into re-running a committed write.
      if (runAbort.signal.aborted) {
        for (let j = i; j < queries.length; j++) {
          results[j] = cancelledResult(
            queries[j],
            cancelReasonOf(runAbort.signal),
          )
        }
        break
      }
      const exec = await executeInSession(
        session,
        quest,
        queries[i],
        variables,
        definedVariables,
        runAbort.signal,
      )
      if (exec.type === "ddl" || exec.type === "dml") {
        eventBus.publish(EventType.MSG_QUERY_SCHEMA)
      }
      results[i] = singleResultFromExec(exec, queries[i], runAbort.signal)
      if (exec.type === "error") {
        failedCount++
        const trailingReason = runAbort.signal.aborted
          ? cancelReasonOf(runAbort.signal)
          : "priorFailure"
        for (let j = i + 1; j < queries.length; j++) {
          results[j] = cancelledResult(queries[j], trailingReason)
        }
        break
      }
      successCount++
    }

    const result: CellResult = {
      results,
      activeResultIndex: 0,
      timestamp: startTime,
    }
    if (isScript) {
      result.script = {
        successCount,
        failedCount,
        durationMs: Date.now() - startTime,
      }
    }
    return result
  } finally {
    for (const abortSignal of abortSignals) {
      abortSignal.removeEventListener("abort", onAbort)
    }
  }
}

// Parallel execution for refreshable (non-write) cells — live-path parity:
// every DQL statement launches at once through the shared limiter, an invalid
// statement is skipped with its validation error as the slot result, and one
// failure skips nothing.
const executeCellQueriesParallel = async (args: {
  queries: string[]
  classified: ClassifiedStatement[]
  variables: DeclareEntry[] | undefined
  definedVariables: readonly NotebookVariable[]
  quest: Client
  session: AuthSession
  signal?: AbortSignal
  supersedeSignal: AbortSignal
}): Promise<CellResult> => {
  const {
    queries,
    classified,
    variables,
    definedVariables,
    quest,
    session,
    signal,
    supersedeSignal,
  } = args
  const runAbort = new AbortController()
  const abortSignals = signal ? [signal, supersedeSignal] : [supersedeSignal]
  const onAbort = () =>
    runAbort.abort(abortSignals.find(({ aborted }) => aborted)?.reason)
  for (const abortSignal of abortSignals) {
    if (abortSignal.aborted) onAbort()
    else abortSignal.addEventListener("abort", onAbort, { once: true })
  }

  const startTime = Date.now()
  const results: SingleQueryResult[] = buildInitialScriptResults(queries)
  let successCount = 0
  let failedCount = 0

  try {
    await Promise.all(
      queries.map(async (query, index) => {
        const stmt = classified[index]
        if (stmt?.klass === "ERROR") {
          failedCount++
          results[index] = errorResult(
            query,
            stmt.error ?? "Invalid statement",
            effectiveQueryOf(query, variablesParameterFor(query, variables)),
          )
          return
        }
        if (runAbort.signal.aborted) {
          results[index] = cancelledResult(
            query,
            cancelReasonOf(runAbort.signal),
          )
          return
        }
        let exec: QueryExecResult
        try {
          exec = await statementRequestLimiter(
            () =>
              executeInSession(
                session,
                quest,
                query,
                variables,
                definedVariables,
                runAbort.signal,
              ),
            runAbort.signal,
          )
        } catch {
          results[index] = cancelledResult(
            query,
            cancelReasonOf(runAbort.signal),
          )
          return
        }
        results[index] = singleResultFromExec(exec, query, runAbort.signal)
        if (exec.type === "error") failedCount++
        else successCount++
      }),
    )

    const result: CellResult = {
      results,
      activeResultIndex: 0,
      timestamp: startTime,
    }
    if (queries.length > 1) {
      result.script = {
        successCount,
        failedCount,
        durationMs: Date.now() - startTime,
      }
    }
    return result
  } finally {
    for (const abortSignal of abortSignals) {
      abortSignal.removeEventListener("abort", onAbort)
    }
  }
}

export const runHeadlessCell = async (
  bufferId: number,
  deps: DexieControllerDeps,
  cellId: string,
  signal?: AbortSignal,
  sql?: string,
  gate?: RunCellGate,
  onCommitted?: () => void,
): Promise<RunCellSummary> => {
  const session = authSessionState.capture()
  const prep = await enqueueBufferTask(bufferId, async () => {
    const view = await readNotebookView(bufferId)
    return {
      cell: requireCellIn(view.cells, cellId, bufferId),
      settings: view.settings ?? {},
      globals: await readStoredGlobals(),
      seqAtPrep: deps.getBufferSeq(),
      mountEpochAtPrep: getMountEpoch(bufferId),
    }
  })
  if (prep.cell.type === "markdown") return emptySummary()
  if (sql !== undefined && sql !== prep.cell.value) {
    return cellChangedBeforeRunSummary()
  }
  const queryText = sql ?? prep.cell.value
  if (!queryText.trim() || signal?.aborted) return emptySummary()
  const queries = getQueriesFromText(queryText)
  if (queries.length === 0) return emptySummary()

  const quest = deps.getQuest()
  if (!quest) {
    throw new NotebookToolError(
      "workspace_unavailable",
      "Notebook agent runtime is not ready yet.",
    )
  }

  // The runner's barrier classification is the single decision for permission
  // enforcement, auto-run eligibility, and strategy — dispatch never
  // classifies separately (live-path parity). The claim opens the run's
  // phase here, so a concurrent transition can stop it before it launches.
  const claim = claimHeadlessRun(bufferId, cellId, session, signal)
  // The waits below can outlive the cell or the SQL that the agent read, and
  // typing in the open notebook aborts no claim. So the cell is compared before
  // each submission, as in an open notebook.
  const interruption = async (): Promise<RunCellSummary | undefined> => {
    const cells = claim.signal.aborted ? [] : (await deps.readView()).cells
    if (claim.signal.aborted)
      return cancelledBeforeLaunchSummary(runCancellationOf(claim.signal))
    const current = cells.find(({ id }) => id === cellId)
    if (!current) return cancelledBeforeLaunchSummary("cell_deleted")
    if (current.value !== queryText) return cellChangedBeforeRunSummary()
  }
  try {
    // Resolved under the claim, so a transition that lands while list values
    // load still cancels the run. Failed lists are not surfaced here on
    // purpose: a cell may DECLARE the name itself, so QuestDB decides
    // (undeclared-variable error vs. shadowed list).
    let variables: DeclareEntry[]
    let definedVariables: NotebookVariable[]
    try {
      const declarations = await resolveHeadlessDeclareEntries({
        bufferId,
        quest,
        settings: prep.settings,
        globals: prep.globals,
        signal: claim.signal,
        sql: queryText,
      })
      variables = withCellTime(declarations, prep.cell)
      definedVariables = [...declarations.globals, ...declarations.variables]
    } catch (error) {
      if (claim.signal.aborted) {
        return cancelledBeforeLaunchSummary(runCancellationOf(claim.signal))
      }
      throw error
    }
    const beforeValidation = await interruption()
    if (beforeValidation) return beforeValidation
    const validate = createValidateWithGlobals(
      quest,
      () => variables,
      () => definedVariables,
    )
    const barrier = await resolveRunBarrier(
      queryText,
      queries.length,
      gate,
      (stmt) =>
        statementRequestLimiter(
          () => validate(stmt, claim.signal),
          claim.signal,
        ),
    )
    const beforeLaunch = await interruption()
    if (beforeLaunch) return beforeLaunch
    if (barrier.action === "denied") {
      return {
        ...emptySummary(),
        denied: barrier.reason,
        deniedCode: barrier.code,
      }
    }
    if (barrier.action === "skipped") {
      return { ...emptySummary(), skipped: barrier.reason }
    }
    const classified = barrier.classified
    // Without a classification, the run may write.
    const readOnlyStatements =
      classified && !hasWriteStatement(classified) ? classified : null

    if (!claim.launch(readOnlyStatements !== null)) {
      return cancelledBeforeLaunchSummary(runCancellationOf(claim.signal))
    }
    // The queue is NOT held during execution, so runs on other cells of the
    // same notebook proceed in parallel; the commit re-reads and patches only
    // this cell.
    const ranResult =
      readOnlyStatements !== null
        ? await executeCellQueriesParallel({
            queries,
            classified: readOnlyStatements,
            variables,
            definedVariables,
            quest,
            session,
            signal,
            supersedeSignal: claim.signal,
          })
        : await executeCellQueries({
            queries,
            queryText,
            variables,
            definedVariables,
            quest,
            session,
            signal,
            supersedeSignal: claim.signal,
          })

    // The notebook was opened while this run was in flight: by the agent's
    // own tab tool (activate_tab, activate_notebook, or archive_tab or
    // delete_tab of the active tab), or by the user.
    const opened = (): NotRecordedReason =>
      mountOpenerSince(bufferId, prep.mountEpochAtPrep) === "agent"
        ? "agent_opened"
        : "mounted"
    // Why the result does not belong in the notebook as it is stored now.
    const reasonAgainst = (
      cells: NotebookCell[],
    ): NotRecordedReason | undefined => {
      const currentCell = cells.find((c) => c.id === cellId)
      if (!currentCell) return "cell_gone"
      // The notebook was opened (and possibly already closed) while this
      // run was executing — whatever the live session recorded wins.
      if (getMountEpoch(bufferId) !== prep.mountEpochAtPrep) return opened()
      if (!claim.isCurrent()) return runCancellationOf(claim.signal)
      // The user visited the notebook and edited or ran something while
      // this run was executing — their newer state wins over a stale result.
      if (deps.getBufferSeq() !== prep.seqAtPrep) return "user_changed"
      // A concurrent agent edit rewrote the cell's SQL — before prep (the
      // dispatch gate classified `sql` from an earlier read) or mid-run.
      // Recording would attribute this result to SQL that never produced it.
      if (currentCell.value !== queryText) return "cell_changed"
    }
    const outcome = await enqueueBufferTask(
      bufferId,
      async (): Promise<RunCommitOutcome> => {
        if (deps.isBufferClaimed())
          return { committed: false, reason: opened() }
        let reason: NotRecordedReason | undefined
        const { kind } = await storeChange(async () => {
          const meta = await readNotebookBufferMeta(bufferId)
          if (meta.kind !== "ok")
            return refuse({
              kind: meta.kind === "archived" ? "archived" : "deleted",
            })
          const parts = partsOf(meta.view)
          reason = reasonAgainst(parts.cells)
          if (reason) return
          requireCommitted(
            await commitView(bufferId, {
              ...parts,
              cells: patchCellRunResult(parts.cells, cellId, ranResult),
            }),
          )
        })
        if (kind === "archived") reason = "notebook_archived"
        else if (kind === "deleted") reason = "notebook_gone"
        else if (kind !== "stored") reason = "storage_full"
        if (reason) return { committed: false, reason }
        onCommitted?.()
        const snapshotSaved = await persistCellSnapshot({
          bufferId,
          cellId,
          results: ranResult.results,
          savedAt: Date.now(),
          activeResultIndex: ranResult.activeResultIndex,
          ...(ranResult.script ? { script: ranResult.script } : {}),
        })
        // Headless saves land on unmounted buffers
        void pruneToRecentNotebooks()
        return { committed: true, snapshotSaved }
      },
    )

    const summary = summarizeCellResults({ ...prep.cell, result: ranResult })
    if (outcome.committed) {
      const startedByUser =
        gate?.kind === "autoRun" && gate.initiator === "user"
      if (!signal?.aborted && !startedByUser)
        emitAgentEdit({ bufferId, cellId }, signal)
      return outcome.snapshotSaved
        ? summary
        : { ...summary, note: RESULT_NOT_SAVED_RUN_NOTE }
    }
    switch (outcome.reason) {
      case "mounted":
      case "agent_opened":
      case "user_changed":
      case "cell_changed":
        return {
          ...summary,
          unverified: true,
          interruption: outcome.reason,
          note: {
            mounted: MOUNTED_MID_RUN_NOTE,
            agent_opened: AGENT_OPENED_MID_RUN_NOTE,
            user_changed: USER_CHANGED_MID_RUN_NOTE,
            cell_changed: CELL_CHANGED_MID_RUN_NOTE,
          }[outcome.reason],
        }
      case "storage_full":
        return {
          ...summary,
          unverified: true,
          storageFull: true,
          note: STORAGE_FULL_RUN_NOTE,
        }
      // A cell or notebook removed while the run was in flight ends it as the
      // removal's cancellation does, whether or not the cancellation reached
      // the run before its commit.
      case "cell_gone":
        return {
          ...summary,
          unverified: true,
          cancelled: "cell_deleted",
          note: CELL_DELETED_MID_RUN_NOTE,
        }
      case "notebook_gone":
        return {
          ...summary,
          unverified: true,
          cancelled: "notebook_deleted",
          note: NOTEBOOK_DELETED_MID_RUN_NOTE,
        }
      case "notebook_archived":
        return {
          ...summary,
          unverified: true,
          cancelled: "notebook_archived",
          note: NOTEBOOK_ARCHIVED_MID_RUN_NOTE,
        }
      default:
        return {
          ...summary,
          unverified: true,
          cancelled: outcome.reason,
          note: midRunCancellationNote(outcome.reason),
        }
    }
  } finally {
    claim.release()
  }
}

export const __resetNotebookHeadlessRunsForTests = (): void => {
  for (const bufferId of [...headlessClaims.keys()]) {
    cancelHeadlessBufferRuns(bufferId, "notebook_deleted")
  }
  __resetBufferOwnershipForTests()
}
