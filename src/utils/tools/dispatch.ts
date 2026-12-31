import {
  autoRunSkipNoteForAgent,
  diagnosticForAgent,
  readDenied,
  readNotice,
  readResult,
  runDenialForAgent,
  tableDetailsForAgent,
  toolExecutionErrorForAgent,
  VALIDATION_REQUEST_FAILED,
} from "./agentReadPolicy"
import type { ModelToolsClient, StatusCallback } from "../ai/aiAssistant"
import { loadRe2 } from "../../components/ResultGrid/highlight"
import {
  AIOperationStatus,
  type StatusArgs,
} from "../../providers/AIStatusProvider"
import {
  cellRunOutcome,
  cutOffOutcome,
  toolErrorDetail,
  toolStatusOf,
} from "./toolStatus"
import {
  backgroundOf,
  bringCellIntoView,
  cellChartInstance,
  pictureOf,
  settled,
  waitForCellChart,
  type CellChartPicture,
} from "../../scenes/Editor/Notebook/cellChartImages"
import { findVariable } from "../../scenes/Editor/Notebook/declareUtils"
import {
  getRenderReport,
  reportFrameVersion,
} from "../../scenes/Editor/Notebook/renderReports"
import {
  cellImage,
  denyReasonForCellImage,
  type CellImageDeps,
} from "./cellImageTool"
import {
  getQuestDBTableOfContents,
  getSpecificDocumentation,
  parseDocItems,
  DocCategory,
} from "../questdbDocsRetrieval"
import { NotebookToolError } from "../notebooks/notebookToolError"
import { requireCellIn } from "../notebooks/notebookDexieView"
import type {
  AgentCellView,
  CellMode,
  NotebookCell,
  NotebookMode,
} from "../../store/notebook"
import {
  MAX_CELL_NAME_LENGTH,
  exceedsCellNameLimit,
  isNotebookMode,
} from "../../store/notebook"
import {
  MAX_BUFFER_NAME_LENGTH,
  exceedsBufferNameLimit,
} from "../../store/buffers"
import {
  candlestickMissingOhlc,
  type ChartConfig,
} from "../../scenes/Editor/Notebook/CellChart/chartTypes"
import {
  classifyAndCheckSqlForRunQuery,
  denyReasonUnresolvedSql,
  denyReasonForReadSql,
  requireAllDQL,
  runPermissionGate,
  GRANT_PERMISSION_HINT,
  grantStartsNextTurn,
  withReadGrantTiming,
  type PermissionName,
  type Permissions,
  type RunCellGate,
} from "./permissions"
import type { ValidateQueryResult } from "../questdb/types"
import { stringifyWithBigInts } from "../questdb/serialize"
import {
  categoryFor,
  createsNotebook,
  mutatesNotebook,
  mutatesWorkspace,
  requiresFreshNotebookRead,
} from "./tools"
import { getQueriesFromText } from "../../scenes/Editor/Monaco/utils"
import {
  isAutoRefresh,
  isUnverifiableExecError,
  sameChartQueries,
  UNVERIFIED_RUN_NOTE,
} from "../../scenes/Editor/Notebook/notebookUtils"
import { snapshotResultsMatchQueries } from "../../scenes/Editor/Notebook/statementIdentity"
import { buildRunQueryPayload, RUN_QUERY_DEFAULT_LIMIT } from "./runQuery"
import { eventBus } from "../../modules/EventBus"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"
import { EventType } from "../../modules/EventBus/types"
import type { ToolExecutionContext } from "../ai/shared"
import { formatSql } from "../formatSql"
import {
  dispatchApplyGlobalVariables,
  readGlobalVariables,
} from "./globalVariables"
import { dispatchApplyNotebookState } from "./applyNotebookState"
import {
  OVERLAY_VISIBILITY_NOTE,
  mapQueryChart,
  mapChartOptions,
  mapValueAxis,
  withSavedVolumes,
  type ToolQueryChart,
  type ToolChartOptions,
  type ToolValueAxis,
} from "./chartConfigWire"
import {
  type HighlightConfigWire,
  parseHighlightConfigFor,
  regexLiteralNotes,
  shownResultsOf,
  wireUsesPatterns,
} from "./highlightConfigWire"
import { loadCellSnapshot } from "../../store/notebookResults"
import { chartClickSettingsFor } from "./notebookInteractionsWire"
import {
  WireError,
  assertClickTarget,
  parseChartSync,
  parseCustomOption,
  parseFormats,
  parseInteractions,
  parseVisual,
  footprintCandleAuthoringProblem,
  withSavedBookSides,
  type FormatWire,
  type InteractionsWire,
  type VisualWire,
} from "./dashboardWire"
import { lightColors } from "../../theme"
import {
  checkCustomOption,
  rootCustomOptionError,
} from "../../scenes/Editor/Notebook/customChart/prepareCustomOption"
import {
  invalidBufferIdResult,
  notebookToolErrorResult,
  notFetchedNotebookResult,
  staleNotebookResult,
  validationErrorResult,
} from "../notebooks/notebookToolMessages"
import { toolArgumentsError } from "./toolArguments"
import {
  captureMutationBaseline,
  captureReadSeq,
  mutationBaselineChange,
  notebookGeneration,
  NotebookStateChangedError,
  recordNotebookCreation,
  signalNotebookMutation,
  type NotebookMutationBaseline,
} from "../notebooks/notebookFreshness"
import {
  withBoundNotebook,
  withBoundNotebookReadOnly,
  addCellTransition,
  clearCellAutoRefreshTransition,
  deleteCellTransition,
  duplicateCellTransition,
  getController,
  moveCellDownTransition,
  moveCellUpTransition,
  setCellChartConfigTransition,
  setCellDashboardTransition,
  setCellHighlightConfigTransition,
  setNotebookSettingsTransition,
  setCellDimensionsTransition,
  setCellLayoutTransition,
  setCellMaximizedTransition,
  setCellModeTransition,
  setLayoutModeTransition,
  setNotebookAutoRefreshTransition,
  setNotebookModeTransition,
  updateCellTransition,
  waitForController,
  type ViewParts,
  type NotebookTransitionResult,
} from "../notebooks/notebookController"
import {
  isQueryList,
  type VariableValuesEntry,
} from "../../scenes/Editor/Notebook/variables/options/fetchVariableOptions"
import {
  loadNotebookResultStatusReader,
  readNotebookState,
  readVariableValues,
  serializeCell,
  summarizeCells,
} from "../ai/notebookSnapshot"
import type { CellResultStatusReader } from "../../scenes/Editor/Notebook/cellSizing"
import { generateId } from "../../scenes/Editor/Notebook/notebookUtils"
import {
  parseTimeShift,
  TIME_SHIFT_ERROR,
} from "../../scenes/Editor/Notebook/variables/cellTime"
import { sameCellTimeSetting } from "../../scenes/Editor/Notebook/cells/time/cellTimeForm"
import {
  acceptsTimeRange,
  NEW_TIME_RANGE_ERROR,
} from "../../scenes/Editor/Notebook/variables/timeRange"
import { normalizeVariables } from "../../scenes/Editor/Notebook/variables/normalizeVariables"
import { getNotebookGlobals } from "../../store/notebookGlobals"
import { storedCellDeclareEntries } from "../notebooks/notebookVariableOptions"
import {
  copyNotebookSnapshots,
  deleteCellSnapshot,
} from "../../store/notebookResults"

// Runs a transition on the bound notebook (live or passive) — the one path
// every mutation takes. The transition validates and throws typed errors
// identically on both routes.
class DuplicateSourceChangedError extends Error {}

const requireBaselineUnchanged = (
  baseline: NotebookMutationBaseline | undefined,
): void => {
  if (!baseline) return
  const change = mutationBaselineChange(baseline)
  if (change) throw new NotebookStateChangedError(change)
}

// Opening a notebook does not wait for a slow list query: its cells do.
const VARIABLE_VALUES_WAIT_MS = 5000

const settledWithin = async <T>(
  work: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<T | undefined> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const stopped = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined)
    timer = setTimeout(onAbort, timeoutMs)
    if (signal?.aborted) onAbort()
    signal?.addEventListener("abort", onAbort, { once: true })
  })
  try {
    return await Promise.race([work, stopped])
  } finally {
    clearTimeout(timer)
    if (onAbort) signal?.removeEventListener("abort", onAbort)
  }
}

// What the query lists of a notebook just opened have, as get_notebook_state
// says it, and what else failed. Undefined while they still load. The notebook
// mounts after the tab switch has returned.
const openedListValues = async (
  bufferId: number,
  signal: AbortSignal | undefined,
): Promise<VariableValuesEntry[] | undefined> => {
  const hasQueryLists = await withBoundNotebookReadOnly(
    bufferId,
    (view) =>
      Promise.resolve(view.settings?.variables?.some(isQueryList) === true),
    signal,
  ).catch(() => false)
  if (!hasQueryLists) return []
  return settledWithin(
    waitForController(bufferId, VARIABLE_VALUES_WAIT_MS, signal)
      .then(async (controller) => {
        const told = await controller.waitForVariableOptions()
        const { settings } = await controller.readView()
        const lists = await readVariableValues(bufferId, settings, controller)
        const names = lists.map(({ name }) => name)
        return [...lists, ...told.filter(({ name }) => !names.includes(name))]
      })
      .catch(() => undefined),
    VARIABLE_VALUES_WAIT_MS,
    signal,
  )
}

const commitTransition = async <T>(
  bufferId: number,
  transition: (parts: ViewParts) => NotebookTransitionResult<T>,
  signal?: AbortSignal,
  mutationBaseline?: NotebookMutationBaseline,
  onMutated?: () => void,
): Promise<T> => {
  let mutated = false
  const markMutated = () => {
    if (mutated) return
    mutated = true
    onMutated?.()
  }
  let changed = false
  const result = await withBoundNotebook(
    bufferId,
    (ctrl) => {
      changed = false
      requireBaselineUnchanged(mutationBaseline)
      return ctrl.mutate(
        (parts) => {
          requireBaselineUnchanged(mutationBaseline)
          const out = transition(parts)
          changed = out.parts !== parts
          return out.parts === parts ? out : { ...out, clearUndoHistory: true }
        },
        { signal, onMutated: markMutated },
      )
    },
    signal,
  )
  if (changed) markMutated()
  return result
}

const commitTransitionWithResultStatus = async <T>(
  bufferId: number,
  transition: (
    parts: ViewParts,
    resultStatusOf: CellResultStatusReader,
  ) => NotebookTransitionResult<T>,
  signal?: AbortSignal,
  mutationBaseline?: NotebookMutationBaseline,
  onMutated?: () => void,
): Promise<T> => {
  let mutated = false
  const markMutated = () => {
    if (mutated) return
    mutated = true
    onMutated?.()
  }
  let changed = false
  const result = await withBoundNotebook(
    bufferId,
    (ctrl) => {
      changed = false
      requireBaselineUnchanged(mutationBaseline)
      return ctrl.mutateWithResultStatus(
        (parts, resultStatusOf) => {
          requireBaselineUnchanged(mutationBaseline)
          const out = transition(parts, resultStatusOf)
          changed = out.parts !== parts
          return out.parts === parts ? out : { ...out, clearUndoHistory: true }
        },
        { signal, onMutated: markMutated },
      )
    },
    signal,
  )
  if (changed) markMutated()
  return result
}

// Reads the bound notebook's cells without moving the user's tab.
const readCells = (
  bufferId: number,
  signal?: AbortSignal,
): Promise<NotebookCell[]> =>
  withBoundNotebookReadOnly(
    bufferId,
    (view) => Promise.resolve(view.cells),
    signal,
  )

const readSettings = (
  bufferId: number,
  signal?: AbortSignal,
): Promise<NonNullable<ViewParts["settings"]>> =>
  withBoundNotebookReadOnly(
    bufferId,
    (view) => Promise.resolve(view.settings ?? {}),
    signal,
  )

const validationResult = validationErrorResult

const routeNotebookResponse = async <T>(
  canRead: boolean,
  op: () => Promise<T>,
): Promise<{ content: string; is_error?: boolean }> => {
  try {
    const result = await op()
    return { content: JSON.stringify(result ?? { ok: true }) }
  } catch (e) {
    if (e instanceof NotebookStateChangedError) {
      return staleNotebookResult(e.causeKind)
    }
    if (e instanceof NotebookToolError) {
      return notebookToolErrorResult(e, canRead)
    }
    const message = e instanceof Error ? e.message : String(e)
    return {
      is_error: true,
      content: toolExecutionErrorForAgent(canRead, message),
    }
  }
}

const documentationReply = async (
  load: () => Promise<string>,
): Promise<DispatchOutput> => {
  try {
    return { content: await load() }
  } catch {
    return {
      content:
        "QuestDB documentation request failed. Check the connection and retry.",
      is_error: true,
    }
  }
}

const notebookBufferIdOf = (input: unknown): number | null => {
  const id = (input as { buffer_id?: unknown } | null | undefined)?.buffer_id
  return typeof id === "number" ? id : null
}

// The query a status shows; the raw SQL if the formatter cannot parse it.
const formatSqlForStatus = (sql: string): string => {
  try {
    return formatSql(sql)
  } catch {
    return sql
  }
}

const dispatchRunQuery = async (
  input: unknown,
  modelToolsClient: ModelToolsClient,
  setStatus: StatusCallback,
  perms: Permissions,
  validateSql: (sql: string) => Promise<ValidateQueryResult>,
  signal: AbortSignal | undefined,
  toolContext: ToolExecutionContext | undefined,
): Promise<ToolOutcome> => {
  const { sql, limit } =
    (input as { sql?: string; limit?: number | null }) || {}
  if (typeof sql !== "string" || sql.trim().length === 0) {
    return validationErrorResult("sql must be a non-empty SQL statement.")
  }
  if (!perms.read) return refused(denyReasonForReadSql(), "read")
  const decision = await classifyAndCheckSqlForRunQuery(sql, perms, validateSql)
  if (!decision.granted) {
    return refused(decision.reason, decision.missing)
  }
  setStatus(AIOperationStatus.RunningQuery, {
    content: formatSqlForStatus(sql),
  })
  try {
    const requestedLimit =
      typeof limit === "number" && Number.isFinite(limit)
        ? limit
        : RUN_QUERY_DEFAULT_LIMIT
    const raw = await modelToolsClient.runQueryRaw(sql, requestedLimit, signal)
    // Schema panel listens for MSG_QUERY_SCHEMA and refreshes its cache.
    if (raw.type === "ddl" || raw.type === "dml") {
      if (toolContext) {
        toolContext.sqlWriteExecuted = true
      }
      eventBus.publish(EventType.MSG_QUERY_SCHEMA)
    }
    const payload = buildRunQueryPayload(raw, requestedLimit)
    const unverified = raw.type === "error" && isUnverifiableExecError(raw)
    return {
      content: JSON.stringify(
        unverified
          ? { ...payload, unverified: true, note: UNVERIFIED_RUN_NOTE }
          : payload,
      ),
      is_error: raw.type === "error" ? true : undefined,
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    const unverified = isUnverifiableExecError({
      type: "error",
      error: message,
    })
    return {
      content: JSON.stringify({
        error: `run_query failed: ${message}`,
        ...(unverified ? { unverified: true, note: UNVERIFIED_RUN_NOTE } : {}),
      }),
      is_error: true,
    }
  }
}

/** A picture a tool returns besides its text (get_cell_image). */
export type ToolImage = { data: string; mimeType: "image/png" }

export type DispatchOutput = {
  content: string
  is_error?: boolean
  images?: ToolImage[]
}

// A refusal names the permission it lacks; dispatchTool says how to get it.
type ToolOutcome = DispatchOutput & { missing?: PermissionName }

const refused = (content: string, missing?: PermissionName): ToolOutcome => ({
  content,
  is_error: true,
  missing,
})

/** A tool's result with a picture beside its text, unless it failed. */
export const withPicture = (
  out: DispatchOutput,
  picture: CellChartPicture | null,
): DispatchOutput =>
  out.is_error || !picture
    ? out
    : { ...out, images: [{ data: picture.data, mimeType: "image/png" }] }

const savedReportFrameVersion: CellImageDeps["savedFrameVersion"] = async (
  bufferId,
  cellId,
) => {
  const snapshot = await loadCellSnapshot(bufferId, cellId)
  if (
    !snapshot ||
    getController(bufferId)?.readResultStatus?.(cellId) === "missing"
  )
    return undefined
  return reportFrameVersion(
    snapshot.runToken ?? snapshot.savedAt,
    snapshot.results,
  )
}

// The page side of get_cell_image (see cellImageTool).
const cellImageDeps: CellImageDeps = {
  readView: (bufferId, signal) =>
    withBoundNotebookReadOnly(
      bufferId,
      (view) => Promise.resolve(view),
      signal,
    ),
  liveView: (bufferId) => getController(bufferId)?.readLiveView?.() ?? null,
  liveEntries: (bufferId, cellId) =>
    getController(bufferId)?.readDeclareEntries?.(cellId),
  storedEntries: async (bufferId, view, cellId) => {
    const cell = view.cells.find((c) => c.id === cellId)
    return cell
      ? storedCellDeclareEntries(bufferId, view.settings ?? {}, cell)
      : undefined
  },
  savedFrameVersion: savedReportFrameVersion,
  chartOf: cellChartInstance,
  bringIntoView: bringCellIntoView,
  waitForChart: (bufferId, cellId, signal) =>
    waitForCellChart(bufferId, cellId, 4000, signal),
  settle: (instance, signal) => settled(instance, 1500, signal),
  picture: (instance) => pictureOf(instance, backgroundOf(instance.getDom())),
  reportOf: getRenderReport,
  heldStatements: (bufferId, cellId) =>
    getController(bufferId)?.readRefreshState?.().get(cellId)?.heldStatements,
}

const dispatchToolInner = async (
  toolName: string,
  input: unknown,
  modelToolsClient: ModelToolsClient,
  setStatus: StatusCallback,
  resolvePermissions: () => Permissions,
  rawValidateSql: (
    sql: string,
    signal?: AbortSignal,
  ) => Promise<ValidateQueryResult>,
  signal?: AbortSignal,
  toolContext?: ToolExecutionContext,
  onCommitted: (bufferId: number) => void = () => undefined,
  localConversationId?: string,
): Promise<ToolOutcome> => {
  const perms = resolvePermissions()
  const targetBufferId = notebookBufferIdOf(input)
  const mutationBaseline =
    requiresFreshNotebookRead(toolName) &&
    !createsNotebook(toolName) &&
    targetBufferId !== null
      ? captureMutationBaseline(targetBufferId, localConversationId)
      : undefined
  // A committed edit counts at once via onMutated, even if the tool then fails,
  // as add_cell does when its run is stopped after the cell is added.
  const runTransition = <T>(
    bufferId: number,
    transition: (parts: ViewParts) => NotebookTransitionResult<T>,
    signal?: AbortSignal,
  ): Promise<T> =>
    commitTransition(bufferId, transition, signal, mutationBaseline, () =>
      onCommitted(bufferId),
    )
  const runTransitionWithResultStatus = <T>(
    bufferId: number,
    transition: (
      parts: ViewParts,
      resultStatusOf: CellResultStatusReader,
    ) => NotebookTransitionResult<T>,
    signal?: AbortSignal,
  ): Promise<T> =>
    commitTransitionWithResultStatus(
      bufferId,
      transition,
      signal,
      mutationBaseline,
      () => onCommitted(bufferId),
    )
  const requireCurrentRead = () => {
    if (perms.read && !resolvePermissions().read) {
      throw new NotebookToolError("validation", diagnosticForAgent(false, ""))
    }
  }
  const validationUnavailable = () =>
    new NotebookToolError("validation_unavailable", VALIDATION_REQUEST_FAILED)
  const validateRequest = async <T>(request: () => Promise<T>): Promise<T> => {
    requireCurrentRead()
    try {
      return await request()
    } catch (error) {
      if (perms.read) throw error
      throw validationUnavailable()
    }
  }
  const validateSql = (sql: string) =>
    validateRequest(() =>
      signal ? rawValidateSql(sql, signal) : rawValidateSql(sql),
    )
  const runCell = async (
    bufferId: number,
    cellId: string,
    sql: string,
    gate: RunCellGate,
    onRunCommitted?: () => void,
  ) => {
    let committed = false
    const markCommitted = onRunCommitted
      ? () => {
          if (committed) return
          committed = true
          onRunCommitted()
        }
      : undefined
    const summary = await withBoundNotebook(
      bufferId,
      (ctrl) =>
        markCommitted
          ? ctrl.runCell(cellId, signal, sql, gate, markCommitted)
          : ctrl.runCell(cellId, signal, sql, gate),
      signal,
    )
    // Fallback for test mock controllers that ignore the onCommitted callback.
    if (
      markCommitted &&
      summary.queryCount > 0 &&
      summary.interruption === undefined &&
      summary.storageFull !== true &&
      summary.cancelled === undefined &&
      summary.skipped === undefined &&
      summary.denied === undefined
    ) {
      markCommitted()
    }
    // The tool returns the structured summary even for a cell that did not run.
    const outcome = cellRunOutcome(summary, resolvePermissions().read)
    if (outcome) setStatus(AIOperationStatus.RunningCell, outcome)
    return summary
  }
  const routeNotebookTool = <T>(op: () => Promise<T>) =>
    routeNotebookResponse(perms.read, op)

  const gate = runPermissionGate(toolName, {
    permissions: perms,
    categoryFor,
  })
  if (!gate.granted) {
    return refused(gate.reason, gate.missing)
  }
  // Any user-visible side effect makes the turn unsafe to replay on a
  // retryable provider error (see tryWithRetries' isReplaySafe).
  if (
    toolContext &&
    (mutatesNotebook(toolName) || mutatesWorkspace(toolName))
  ) {
    toolContext.notebookMutated = true
  }
  // Read-before-write gate, same predicate as the MCP surface: every
  // buffer-mutating call is blind until the flow has read the target
  // notebook. apply_notebook_state additionally re-checks its baseline
  // mid-apply (an edit landing between validation and commit still rejects).
  if (toolContext !== undefined && requiresFreshNotebookRead(toolName)) {
    const target = notebookBufferIdOf(input)
    if (target === null) {
      return invalidBufferIdResult()
    }
    switch (
      toolContext.notebookFreshness?.assertFresh(target) ??
      "not_fetched"
    ) {
      case "not_fetched":
        return notFetchedNotebookResult()
      case "stale":
        return staleNotebookResult()
    }
  }
  // Every handler below reads its arguments as its schema declares them.
  const argumentsError = toolArgumentsError(toolName, input)
  if (argumentsError) {
    return notebookToolErrorResult(argumentsError)
  }
  try {
    switch (toolName) {
      case "get_global_variables":
        setStatus(AIOperationStatus.InspectingNotebook)
        return routeNotebookTool(() => readGlobalVariables(perms.read))
      case "apply_global_variables":
        setStatus(AIOperationStatus.UpdatingGlobalVariables)
        return await dispatchApplyGlobalVariables(
          input,
          validateSql,
          resolvePermissions,
          signal,
          localConversationId,
        )
      case "suggest_query": {
        const query = (input as { query: string })?.query
        if (!query) {
          return validationErrorResult("query must be a non-empty string.")
        }
        if (toolContext) {
          toolContext.suggestedSQL = query
        }
        return {
          content:
            "Query suggestion registered. It will be shown to the user as a suggestion they can accept or reject.",
        }
      }
      case "get_tables": {
        setStatus(AIOperationStatus.RetrievingTables)
        if (!modelToolsClient.getTables) {
          return {
            content:
              "Error: Schema access is not granted. This tool is not available.",
            is_error: true,
          }
        }
        const result = await modelToolsClient.getTables()
        const MAX_TABLES = 1000
        if (result.length > MAX_TABLES) {
          const truncated = result.slice(0, MAX_TABLES)
          return {
            content: stringifyWithBigInts(
              {
                tables: truncated,
                total_count: result.length,
                truncated: true,
                message: `Showing ${MAX_TABLES} of ${result.length} tables. Use get_table_schema with a specific table name to get details if you are interested in a specific table.`,
              },
              2,
            ),
          }
        }
        return { content: stringifyWithBigInts(result, 2) }
      }
      case "get_table_schema": {
        const tableName = (input as { table_name: string })?.table_name
        if (!modelToolsClient.getTableSchema) {
          return {
            content:
              "Error: Schema access is not granted. This tool is not available.",
            is_error: true,
          }
        }
        if (!tableName) {
          return validationErrorResult("table_name must be a non-empty string.")
        }
        setStatus(AIOperationStatus.InvestigatingTable, {
          name: tableName,
          tableOpType: "schema",
        })
        const result = await modelToolsClient.getTableSchema(tableName)
        return {
          content:
            result || `Table '${tableName}' not found or schema unavailable`,
        }
      }
      case "get_table_details": {
        const tableName = (input as { table_name: string })?.table_name
        if (!modelToolsClient.getTableDetails) {
          return {
            content:
              "Error: Schema access is not granted. This tool is not available.",
            is_error: true,
          }
        }
        if (!tableName) {
          return validationErrorResult("table_name must be a non-empty string.")
        }
        setStatus(AIOperationStatus.InvestigatingTable, {
          name: tableName,
          tableOpType: "details",
        })
        const result = await modelToolsClient.getTableDetails(tableName)
        return {
          content: result
            ? stringifyWithBigInts(tableDetailsForAgent(result, perms.read), 2)
            : "Table details not found",
          is_error: !result,
        }
      }
      case "validate_query": {
        const query = (input as { query: string })?.query
        if (!query) {
          setStatus(AIOperationStatus.ValidatingQuery)
          return validationErrorResult("query must be a non-empty string.")
        }
        const step = { content: formatSqlForStatus(query) }
        setStatus(AIOperationStatus.ValidatingQuery, step)
        const result = await validateRequest(() =>
          signal
            ? modelToolsClient.validateQuery(query, signal)
            : modelToolsClient.validateQuery(query),
        )
        if (result.valid)
          return { content: JSON.stringify({ valid: true }, null, 2) }
        if (result.requestFailed) throw validationUnavailable()

        // An invalid query is a result for the model, but a failed step for
        // the user, who sees why.
        setStatus(AIOperationStatus.ValidatingQuery, {
          ...step,
          failed: result.error,
        })
        // Read gates the diagnostic, while validation itself is available.
        const details = perms.read
          ? { error: result.error, position: result.position }
          : readNotice(false)
        return {
          content: JSON.stringify({ valid: false, ...details }, null, 2),
        }
      }
      case "get_questdb_toc": {
        setStatus(AIOperationStatus.RetrievingDocumentation)
        return documentationReply(getQuestDBTableOfContents)
      }
      case "get_questdb_documentation": {
        const { category, items } =
          (input as { category: string; items: string[] }) || {}
        if (!category || !items || !Array.isArray(items)) {
          return validationErrorResult(
            "category and items are required: a documentation category and an array of item names.",
          )
        }
        const parsedItems = parseDocItems(items)

        if (parsedItems.length > 0) {
          setStatus(AIOperationStatus.InvestigatingDocs, { items: parsedItems })
        } else {
          setStatus(AIOperationStatus.InvestigatingDocs)
        }
        return documentationReply(() =>
          getSpecificDocumentation(category as DocCategory, items),
        )
      }

      case "create_notebook": {
        const { label } = (input as { label?: string }) || {}
        if (typeof label === "string" && exceedsBufferNameLimit(label)) {
          return validationErrorResult(
            `label must be at most ${MAX_BUFFER_NAME_LENGTH} characters.`,
          )
        }
        setStatus(AIOperationStatus.BuildingNotebook, { label })
        const readGeneration = notebookGeneration()
        return routeNotebookTool(async () => {
          const res = await modelToolsClient.createNotebook(label, signal)
          recordNotebookCreation(
            toolContext?.notebookFreshness,
            res.bufferId,
            readGeneration,
          )
          return {
            ...res,
            hint: "Created in the background — the tab was not switched. The user is notified and can open it. Only call activate_notebook if they explicitly ask to be taken there.",
          }
        })
      }
      case "duplicate_notebook": {
        const { buffer_id } = (input as { buffer_id: number }) || {}
        setStatus(AIOperationStatus.DuplicatingNotebook)
        const readGeneration = notebookGeneration()
        return routeNotebookTool(async () => {
          const res = await modelToolsClient.duplicateNotebook(
            buffer_id,
            signal,
          )
          recordNotebookCreation(
            toolContext?.notebookFreshness,
            res.bufferId,
            readGeneration,
          )
          return {
            ...res,
            hint: "Duplicated in the background — the tab was not switched. Run history is preserved; matching saved result snapshots copy best-effort in the background and hydrate when opened. The user is notified and can open it. Only call activate_notebook if they explicitly ask to be taken there.",
          }
        })
      }
      case "archive_tab":
      case "delete_tab":
      case "restore_tab":
      case "activate_tab":
      case "activate_notebook":
      case "rename_tab": {
        const { buffer_id } = input as { buffer_id: number }
        const signalArgs = signal ? [signal] : []
        setStatus(toolStatusOf(toolName))
        if (toolName === "activate_notebook") {
          const { cell_to_focus } = input as { cell_to_focus?: string | null }
          return routeNotebookTool(async () => {
            const ok = await modelToolsClient.activateNotebook(
              buffer_id,
              cell_to_focus,
              ...signalArgs,
            )
            if (!ok) {
              throw new NotebookToolError(
                "activation_failed",
                `Could not activate notebook ${buffer_id}.`,
              )
            }
            // The result of a run_cell before the mount would not be shown.
            if (!perms.read)
              await waitForController(
                buffer_id,
                VARIABLE_VALUES_WAIT_MS,
                signal,
              ).catch(() => undefined)
            const values =
              perms.read && (await openedListValues(buffer_id, signal))
            return {
              activated: true,
              buffer_id,
              ...readResult(perms.read, () =>
                values
                  ? { variable_values: values }
                  : { variable_values_pending: true },
              ),
            }
          })
        }
        if (toolName === "rename_tab") {
          const { label } = input as { label: string }
          return routeNotebookTool(async () => {
            await modelToolsClient.renameTab(buffer_id, label, ...signalArgs)
            return { buffer_id, label: label.trim() }
          })
        }
        const method = {
          archive_tab: "archiveTab",
          delete_tab: "deleteTab",
          restore_tab: "restoreTab",
          activate_tab: "activateTab",
        } as const
        return routeNotebookTool(() =>
          modelToolsClient[method[toolName]](buffer_id, ...signalArgs),
        )
      }
      case "list_cells": {
        const { buffer_id } = (input as { buffer_id: number }) || {}
        setStatus(AIOperationStatus.InspectingNotebook)
        return routeNotebookTool(async () => ({
          ...readNotice(perms.read),
          cells: await withBoundNotebookReadOnly(
            buffer_id,
            async (view, controller) => {
              const resultStatusOf = perms.read
                ? await loadNotebookResultStatusReader(buffer_id, controller)
                : () => "unrequested" as const
              return summarizeCells(
                view.cells,
                controller?.readRefreshState?.(),
                resultStatusOf,
                perms.read,
              )
            },
            signal,
          ),
        }))
      }
      case "get_cell": {
        const { buffer_id, cell_id, get_full_content } =
          (input as {
            buffer_id: number
            cell_id: string
            get_full_content?: boolean | null
          }) || {}
        setStatus(AIOperationStatus.InspectingNotebook, { cellId: cell_id })
        return routeNotebookTool(() =>
          withBoundNotebookReadOnly(
            buffer_id,
            async (view, controller) => {
              const cell = requireCellIn(view.cells, cell_id, buffer_id)
              const resultStatusOf = perms.read
                ? await loadNotebookResultStatusReader(buffer_id, controller)
                : () => "unrequested" as const
              const drawEntries = async () =>
                controller?.readDeclareEntries?.(cell_id) ??
                (await storedCellDeclareEntries(
                  buffer_id,
                  view.settings ?? {},
                  cell,
                ))
              const frame =
                perms.read &&
                cell.mode === "draw" &&
                !cell.result &&
                getRenderReport(buffer_id, cell_id)?.visualSource?.frame
                  ? await savedReportFrameVersion(buffer_id, cell_id).catch(
                      () => undefined,
                    )
                  : undefined
              return serializeCell(
                view.cells,
                cell_id,
                buffer_id,
                get_full_content === true,
                controller?.readRefreshState?.(),
                resultStatusOf(cell_id),
                perms.read,
                perms.read && cell.mode === "draw"
                  ? await drawEntries()
                  : undefined,
                frame,
              )
            },
            signal,
          ),
        )
      }
      case "get_cell_image": {
        const { buffer_id, cell_id } =
          (input as { buffer_id: number; cell_id: string }) || {}
        // A picture shows query results, which only a read grant may see.
        if (!perms.read) return refused(denyReasonForCellImage(), "read")
        setStatus(AIOperationStatus.InspectingNotebook, { cellId: cell_id })
        // The picture travels beside the JSON text, not inside it.
        const taken: { picture: CellChartPicture | null } = { picture: null }
        const out = await routeNotebookTool(async () => {
          const result = await cellImage(
            buffer_id,
            cell_id,
            cellImageDeps,
            signal,
          )
          taken.picture = result.picture
          return result.body
        })
        return resolvePermissions().read
          ? withPicture(out, taken.picture)
          : readDenied()
      }
      case "get_notebook_state": {
        const { buffer_id } = (input as { buffer_id: number }) || {}
        setStatus(AIOperationStatus.InspectingNotebook)
        const generationBeforeRead = notebookGeneration()
        const seqBeforeRead = captureReadSeq(buffer_id)
        const res = await routeNotebookTool(() =>
          readNotebookState(buffer_id, perms.read),
        )
        if (!res.is_error) {
          toolContext?.notebookFreshness?.recordRead(
            buffer_id,
            seqBeforeRead,
            generationBeforeRead,
          )
        }
        return res
      }
      case "add_cell": {
        const { buffer_id, sql, after_cell_id, run, type } =
          (input as {
            buffer_id: number
            sql: string
            after_cell_id?: string | null
            run?: boolean | null
            type?: "sql" | "markdown" | null
          }) || {}
        setStatus(AIOperationStatus.AddingCell)
        const cellType = type === "markdown" ? "markdown" : undefined
        return routeNotebookTool(async () => {
          const cellId = await runTransition(
            buffer_id,
            (parts) =>
              addCellTransition(parts, buffer_id, {
                id: generateId(),
                value: sql,
                afterCellId: after_cell_id ?? undefined,
                type: cellType,
              }),
            signal,
          )
          if (cellType === "markdown") {
            // Markdown cells hold prose and are never executed — ignore `run`.
            return run
              ? {
                  cellId,
                  ran: false,
                  skipped: true,
                  note: "Markdown cells are not executable; `run` was ignored.",
                }
              : { cellId }
          }
          if (run) {
            setStatus(AIOperationStatus.RunningCell, { cellId })
            // The runner's barrier classification decides auto-run
            // eligibility — writes are skipped at launch, never pre-checked.
            const r = await runCell(buffer_id, cellId, sql, {
              kind: "autoRun",
            })
            if (r.denied !== undefined) {
              return {
                cellId,
                ran: false,
                error: runDenialForAgent(perms.read, r.denied, r.deniedCode),
              }
            }
            if (r.skipped !== undefined) {
              return {
                cellId,
                ran: false,
                skipped: true,
                note: autoRunSkipNoteForAgent(perms.read, r.skipped),
              }
            }
            if (!perms.read) return { cellId, ...readNotice(false) }
            return {
              cellId,
              ran: r.success,
              queryCount: r.queryCount,
              results: r.results,
              ...(r.cancelled !== undefined ? { cancelled: r.cancelled } : {}),
              ...(r.unverified ? { unverified: r.unverified } : {}),
              ...(r.note ? { note: r.note } : {}),
            }
          }
          return { cellId }
        })
      }
      case "update_cell": {
        const { buffer_id, cell_id, value } =
          (input as {
            buffer_id: number
            cell_id: string
            value: string
          }) || {}
        setStatus(AIOperationStatus.UpdatingCell, { cellId: cell_id })
        const current = (await readCells(buffer_id, signal)).find(
          (c) => c.id === cell_id,
        )
        if (current?.mode === "draw") {
          const decision = await requireAllDQL(value, validateSql)
          if (!decision.granted) {
            return { content: decision.reason, is_error: true }
          }
        }
        // The read above awaits a round-trip; re-check the baseline so an edit
        // landing mid-probe still rejects.
        const baselineChange = mutationBaseline
          ? mutationBaselineChange(mutationBaseline)
          : null
        if (baselineChange) {
          return staleNotebookResult(baselineChange)
        }
        return routeNotebookTool(() =>
          runTransition(
            buffer_id,
            (parts) =>
              updateCellTransition(parts, buffer_id, cell_id, { value }),
            signal,
          ),
        )
      }
      case "delete_cell": {
        const { buffer_id, cell_id } =
          (input as { buffer_id: number; cell_id: string }) || {}
        setStatus(AIOperationStatus.DeletingCell, { cellId: cell_id })
        return routeNotebookTool(() =>
          runTransition(
            buffer_id,
            (parts) => deleteCellTransition(parts, buffer_id, cell_id),
            signal,
          ),
        )
      }
      case "move_cell_up": {
        const { buffer_id, cell_id } =
          (input as { buffer_id: number; cell_id: string }) || {}
        setStatus(AIOperationStatus.ConfiguringLayout, { cellId: cell_id })
        return routeNotebookTool(() =>
          runTransition(
            buffer_id,
            (parts) => moveCellUpTransition(parts, buffer_id, cell_id),
            signal,
          ),
        )
      }
      case "move_cell_down": {
        const { buffer_id, cell_id } =
          (input as { buffer_id: number; cell_id: string }) || {}
        setStatus(AIOperationStatus.ConfiguringLayout, { cellId: cell_id })
        return routeNotebookTool(() =>
          runTransition(
            buffer_id,
            (parts) => moveCellDownTransition(parts, buffer_id, cell_id),
            signal,
          ),
        )
      }
      case "duplicate_cell": {
        const { buffer_id, cell_id } =
          (input as { buffer_id: number; cell_id: string }) || {}
        setStatus(AIOperationStatus.AddingCell, { cellId: cell_id })
        return routeNotebookTool(async () => {
          const { cells, controller } = await withBoundNotebookReadOnly(
            buffer_id,
            (view, ctrl) =>
              Promise.resolve({ cells: view.cells, controller: ctrl }),
            signal,
          )
          const sourceCell = cells.find((cell) => cell.id === cell_id)
          const newId = generateId()
          const queries = getQueriesFromText(sourceCell?.value ?? "")
          let snapshotsCopied = 0
          if (sourceCell) {
            try {
              await controller?.flushChartSnapshots?.()
            } catch {
              // best-effort — the copy proceeds with the last persisted frame
            }
            try {
              snapshotsCopied = await copyNotebookSnapshots(
                buffer_id,
                buffer_id,
                new Map([[cell_id, newId]]),
                (snapshot) =>
                  snapshotResultsMatchQueries(snapshot.results, queries),
              )
            } catch {
              // A copy failure (e.g. IndexedDB quota) must not block the
              // duplicate; the cell is still created, just without a result.
              snapshotsCopied = 0
            }
          }

          const duplicateCurrentCell = (guardCopiedSnapshot: boolean) =>
            runTransition(
              buffer_id,
              (parts) => {
                if (
                  guardCopiedSnapshot &&
                  controller?.kind === "live" &&
                  parts.cells.find((cell) => cell.id === cell_id) !== sourceCell
                ) {
                  throw new DuplicateSourceChangedError()
                }
                return duplicateCellTransition(parts, buffer_id, cell_id, newId)
              },
              signal,
            )

          try {
            return {
              cellId: await duplicateCurrentCell(snapshotsCopied > 0),
            }
          } catch (error) {
            if (snapshotsCopied > 0) {
              await deleteCellSnapshot(buffer_id, newId).catch(() => undefined)
              snapshotsCopied = 0
            }
            if (error instanceof DuplicateSourceChangedError) {
              return { cellId: await duplicateCurrentCell(false) }
            }
            throw error
          }
        })
      }
      case "run_cell": {
        const { buffer_id, cell_id } =
          (input as { buffer_id: number; cell_id: string }) || {}
        setStatus(AIOperationStatus.RunningCell, { cellId: cell_id })
        const cell = (await readCells(buffer_id, signal)).find(
          (c) => c.id === cell_id,
        )
        const value = cell?.value ?? null
        if (cell?.type === "markdown") {
          setStatus(AIOperationStatus.RunningCell, {
            cancelled: "Not run: Markdown cells are not executable.",
          })
          return routeNotebookTool(() =>
            Promise.resolve({
              cellId: cell_id,
              ran: false,
              skipped: true,
              note: "Markdown cells are not executable.",
            }),
          )
        }
        if (value === null) {
          return {
            content: denyReasonUnresolvedSql("run_cell"),
            is_error: true,
          }
        }
        // The runner's barrier classification enforces the permission — one
        // classification per launch, shared with strategy selection.
        let refusal: ToolOutcome | undefined
        const routed = await routeNotebookTool(async () => {
          const summary = await runCell(
            buffer_id,
            cell_id,
            value,
            {
              kind: "explicit",
              permissions: perms,
            },
            () => onCommitted(buffer_id),
          )
          if (summary.denied !== undefined) {
            refusal = refused(
              runDenialForAgent(perms.read, summary.denied, summary.deniedCode),
              summary.deniedCode === "permission" ? "write" : undefined,
            )
            return {}
          }
          if (!perms.read) return { cellId: cell_id, ...readNotice(false) }
          return summary
        })
        return refusal ?? routed
      }
      case "set_layout_mode": {
        const { buffer_id, mode } =
          (input as { buffer_id: number; mode: "list" | "grid" }) || {}
        setStatus(AIOperationStatus.ConfiguringLayout)
        return routeNotebookTool(() =>
          runTransition(
            buffer_id,
            (parts) => setLayoutModeTransition(parts, mode),
            signal,
          ),
        )
      }
      case "set_cell_layout": {
        const { buffer_id, cell_id, x, y, w } =
          (input as {
            buffer_id: number
            cell_id: string
            x: number
            y: number
            w: number
          }) || {}
        setStatus(AIOperationStatus.ConfiguringLayout, { cellId: cell_id })
        return routeNotebookTool(() =>
          runTransitionWithResultStatus(
            buffer_id,
            (parts, resultStatusOf) =>
              setCellLayoutTransition(parts, buffer_id, cell_id, {
                x,
                y,
                w,
                resultStatus: resultStatusOf(cell_id),
              }),
            signal,
          ).then((result) =>
            perms.read ? result : { grid: result.grid, ...readNotice(false) },
          ),
        )
      }
      case "set_cell_dimensions": {
        const { buffer_id, cell_id, editor_height, result_height, view } =
          (input as {
            buffer_id: number
            cell_id: string
            editor_height: number | "auto" | null
            result_height: number | "auto" | null
            view: AgentCellView | null
          }) || {}
        setStatus(AIOperationStatus.ConfiguringLayout, { cellId: cell_id })
        return routeNotebookTool(() =>
          runTransitionWithResultStatus(
            buffer_id,
            (parts, resultStatusOf) =>
              setCellDimensionsTransition(
                parts,
                buffer_id,
                cell_id,
                {
                  editorHeight: editor_height,
                  resultHeight: result_height,
                  view,
                  resultStatus: resultStatusOf(cell_id),
                },
                perms.read,
              ),
            signal,
          ).then((result) => ({ ...result, ...readNotice(perms.read) })),
        )
      }
      case "set_cell_mode": {
        const { buffer_id, cell_id, mode } =
          (input as {
            buffer_id: number
            cell_id: string
            mode: CellMode
          }) || {}
        setStatus(AIOperationStatus.ConfiguringLayout, { cellId: cell_id })
        if (mode === "draw") {
          const modeCell = (await readCells(buffer_id, signal)).find(
            (c) => c.id === cell_id,
          )
          // Markdown holds prose, not SQL: the transition rejects it with the
          // typed error instead of a misleading DQL verdict on the prose.
          if (modeCell?.type !== "markdown") {
            const cellSql = modeCell?.value ?? null
            if (cellSql === null) {
              return {
                content: denyReasonUnresolvedSql("set_cell_mode"),
                is_error: true,
              }
            }
            const decision = await requireAllDQL(cellSql, validateSql)
            if (!decision.granted) {
              return { content: decision.reason, is_error: true }
            }
          }
        }
        return routeNotebookTool(() =>
          runTransition(
            buffer_id,
            (parts) => setCellModeTransition(parts, buffer_id, cell_id, mode),
            signal,
          ),
        )
      }
      case "set_cell_chart_config": {
        const {
          buffer_id,
          cell_id,
          x_column,
          fit_x_axis_to_data,
          queries,
          left_axis,
          right_axis,
          single_query,
          horizontal,
          references,
          scatter_color_scales,
        } =
          (input as {
            buffer_id: number
            cell_id: string
            x_column?: string | null
            fit_x_axis_to_data?: boolean | null
            queries?: (ToolQueryChart | null)[] | null
            single_query?: number | null
            left_axis?: ToolValueAxis | null
            right_axis?: ToolValueAxis | null
          } & ToolChartOptions) || {}
        setStatus(AIOperationStatus.ConfiguringChart, { cellId: cell_id })
        // Patch: top-level null = preserve; a non-null queries array replaces
        // all per-query configs (queries:[] clears them, back to inference).
        const patch: Partial<ChartConfig> = {}
        if (x_column !== undefined && x_column !== null)
          patch.xColumn = x_column
        if (typeof fit_x_axis_to_data === "boolean")
          patch.fitXAxisToData = fit_x_axis_to_data || undefined
        if (single_query != null) {
          if (!Number.isSafeInteger(single_query) || single_query < -1)
            return validationResult(
              "single_query must be a statement index or -1 for overlays.",
            )
          patch.singleQuery = single_query === -1 ? undefined : single_query
        } else if (queries?.length === 0) patch.singleQuery = undefined
        try {
          if (left_axis != null) patch.leftAxis = mapValueAxis(left_axis)
          if (right_axis != null) patch.rightAxis = mapValueAxis(right_axis)
          if (queries != null) {
            patch.queries = queries.map((q) => (q ? mapQueryChart(q) : null))
            // Preset series replace a visual or custom option.
            patch.visual = undefined
            patch.custom = undefined
          }
          Object.assign(
            patch,
            mapChartOptions({ horizontal, references, scatter_color_scales }),
          )
        } catch (e) {
          if (e instanceof WireError) return validationResult(e.message)
          throw e
        }
        if (patch.queries && patch.queries.length > 0) {
          const cell = (await readCells(buffer_id, signal)).find(
            ({ id }) => id === cell_id,
          )
          if (
            !sameChartQueries(
              withSavedVolumes(patch.queries, queries, cell?.chartConfig),
              cell?.chartConfig?.queries,
            )
          ) {
            if (patch.queries.some(candlestickMissingOhlc))
              return validationResult(
                "A candlestick query requires an ohlc mapping (open/high/low/close) with four distinct columns.",
              )
            const statementCount = cell
              ? getQueriesFromText(cell.value).length
              : 0
            if (statementCount > 0 && patch.queries.length !== statementCount) {
              return validationResult(
                `queries has ${patch.queries.length} ${
                  patch.queries.length === 1 ? "entry" : "entries"
                } but the cell has ${statementCount} \`;\`-split statement${
                  statementCount === 1 ? "" : "s"
                }. A non-null queries array replaces all per-query configs, so send exactly one entry per statement (index-aligned). Use queries:[] to reset to inference, or omit queries to preserve the existing config.`,
              )
            }
          }
        }
        return routeNotebookTool(async () => {
          await runTransition(
            buffer_id,
            (parts) =>
              setCellChartConfigTransition(parts, buffer_id, cell_id, {
                ...patch,
                ...(patch.queries && {
                  queries: withSavedVolumes(
                    patch.queries,
                    queries,
                    parts.cells.find(({ id }) => id === cell_id)?.chartConfig,
                  ),
                }),
              }),
            signal,
          )
          if (
            queries?.some(
              (query) => query?.enabled === false && query.type !== "events",
            )
          )
            return { notes: [OVERLAY_VISIBILITY_NOTE] }
        })
      }
      case "set_cell_visual": {
        const { buffer_id, cell_id, visual } =
          (input as {
            buffer_id: number
            cell_id: string
            visual?: VisualWire | null
          }) || {}
        setStatus(AIOperationStatus.ConfiguringChart, { cellId: cell_id })
        let parsed: ReturnType<typeof parseVisual> | undefined
        try {
          parsed = visual
            ? parseVisual(visual, "visual", { patch: true })
            : undefined
        } catch (e) {
          if (e instanceof WireError) return validationResult(e.message)
          throw e
        }
        return routeNotebookTool(async () => {
          const cell = (await readCells(buffer_id, signal)).find(
            (c) => c.id === cell_id,
          )
          const visualProblem = footprintCandleAuthoringProblem(
            parsed,
            cell?.chartConfig?.visual,
          )
          if (visualProblem)
            throw new NotebookToolError("validation", visualProblem)
          await runTransition(
            buffer_id,
            (parts) => {
              requireCurrentRead()
              const sides = withSavedBookSides(
                parsed,
                requireCellIn(parts.cells, cell_id, buffer_id).chartConfig
                  ?.visual,
                visual?.order_book,
                perms.read,
              )
              if (sides.problem)
                throw new NotebookToolError(
                  "validation",
                  `visual.${sides.problem}`,
                )
              return setCellChartConfigTransition(parts, buffer_id, cell_id, {
                visual: sides.visual,
                ...(sides.visual ? { custom: undefined } : {}),
              })
            },
            signal,
          )
          return {
            ok: true,
            ...(cell?.mode !== "draw"
              ? {
                  note: "The visual shows once the cell is in draw mode: call set_cell_mode with mode 'draw'.",
                }
              : {}),
            ...(perms.read
              ? {
                  hint: "Read render_report with get_cell to see what was drawn and any missing columns.",
                }
              : readNotice(false)),
          }
        })
      }
      case "set_cell_custom_chart": {
        const { buffer_id, cell_id, option_json } =
          (input as {
            buffer_id: number
            cell_id: string
            option_json?: string | null
          }) || {}
        setStatus(AIOperationStatus.ConfiguringChart, { cellId: cell_id })
        let option: Record<string, unknown> | undefined
        try {
          option = option_json
            ? parseCustomOption(option_json, "option_json")
            : undefined
        } catch (e) {
          if (e instanceof WireError) return validationResult(e.message)
          throw e
        }
        return routeNotebookTool(async () => {
          const cell = (await readCells(buffer_id, signal)).find(
            (c) => c.id === cell_id,
          )
          const problems = option
            ? checkCustomOption(
                option,
                lightColors,
                cell && getQueriesFromText(cell.value).length,
              )
            : []
          const error = rootCustomOptionError(problems)
          if (error) throw new NotebookToolError("validation", error.message)
          await runTransition(
            buffer_id,
            (parts) =>
              setCellChartConfigTransition(parts, buffer_id, cell_id, {
                custom: option ? { option } : undefined,
                ...(option ? { visual: undefined } : {}),
              }),
            signal,
          )
          return {
            ok: true,
            ...(problems.length > 0 ? { problems } : {}),
            ...(cell?.mode !== "draw"
              ? {
                  note: "The chart shows once the cell is in draw mode: call set_cell_mode with mode 'draw'.",
                }
              : {}),
            ...(perms.read
              ? {
                  hint: "Read render_report with get_cell after the chart draws: it lists data problems such as encode columns that are not in a dataset.",
                }
              : readNotice(false)),
          }
        })
      }
      case "set_cell_formats": {
        const { buffer_id, cell_id, formats } =
          (input as {
            buffer_id: number
            cell_id: string
            formats?: FormatWire[] | null
          }) || {}
        setStatus(AIOperationStatus.ConfiguringHighlight, { cellId: cell_id })
        const patch: Parameters<typeof setCellDashboardTransition>[3] = {}
        try {
          if (formats != null) {
            const parsed = parseFormats(formats, "formats")
            patch.formats = Object.keys(parsed).length > 0 ? parsed : undefined
          }
        } catch (e) {
          if (e instanceof WireError) return validationResult(e.message)
          throw e
        }
        return routeNotebookTool(() =>
          runTransition(
            buffer_id,
            (parts) =>
              setCellDashboardTransition(parts, buffer_id, cell_id, patch),
            signal,
          ).then(() => ({ ok: true })),
        )
      }
      case "set_cell_interactions": {
        const { buffer_id, cell_id, click } =
          (input as {
            buffer_id: number
            cell_id: string
            click?: InteractionsWire["click"]
          }) || {}
        setStatus(AIOperationStatus.ConfiguringChart, { cellId: cell_id })
        let interactions: ReturnType<typeof parseInteractions>
        try {
          interactions = parseInteractions({ click }, "interactions")
        } catch (e) {
          if (e instanceof WireError) return validationResult(e.message)
          throw e
        }
        return routeNotebookTool(async () => {
          const settings = await readSettings(buffer_id, signal)
          const snapshot =
            perms.read && interactions?.click?.column
              ? await loadCellSnapshot(buffer_id, cell_id)
              : undefined
          const variable = interactions?.click?.variable
          const missing =
            variable &&
            !findVariable(settings.variables, variable) &&
            !findVariable(
              normalizeVariables((await getNotebookGlobals())?.variables),
              variable,
            )
          await runTransition(
            buffer_id,
            (parts) => {
              requireCurrentRead()
              const cell = requireCellIn(parts.cells, cell_id, buffer_id)
              assertClickTarget(
                interactions,
                cell.interactions,
                parts.settings,
                "interactions",
              )
              return setCellDashboardTransition(parts, buffer_id, cell_id, {
                interactions: chartClickSettingsFor(
                  { ...cell, interactions },
                  cell,
                  readResult(perms.read, () =>
                    shownResultsOf(cell, snapshot),
                  ) ?? [],
                ),
              })
            },
            signal,
          )
          return {
            ok: true,
            ...readNotice(perms.read),
            ...(missing
              ? {
                  note: `A click creates @${variable}. Declare it with apply_notebook_state variables to give cells a starting value.`,
                }
              : {}),
          }
        })
      }
      case "set_notebook_chart_sync": {
        const { buffer_id, crosshair, zoom } =
          (input as {
            buffer_id: number
            crosshair?: string | null
            zoom?: boolean | null
          }) || {}
        setStatus(AIOperationStatus.ConfiguringLayout)
        const sync = parseChartSync({ crosshair, zoom })
        return routeNotebookTool(() =>
          runTransition(
            buffer_id,
            (parts) =>
              setNotebookSettingsTransition(parts, {
                chartSync:
                  sync.crosshair === "off" && !sync.zoom ? undefined : sync,
              }),
            signal,
          ).then(() => ({ ok: true })),
        )
      }
      case "set_cell_highlight_config": {
        const { buffer_id, cell_id, highlight_config } =
          (input as {
            buffer_id: number
            cell_id: string
            highlight_config?: HighlightConfigWire | null
          }) || {}
        setStatus(AIOperationStatus.ConfiguringHighlight, { cellId: cell_id })
        if (highlight_config && wireUsesPatterns(highlight_config)) {
          await loadRe2()
        }
        const notes = highlight_config
          ? regexLiteralNotes(highlight_config)
          : []
        return routeNotebookTool(async () => {
          const snapshot =
            perms.read && highlight_config
              ? await loadCellSnapshot(buffer_id, cell_id)
              : undefined
          await runTransition(
            buffer_id,
            (parts) => {
              requireCurrentRead()
              return setCellHighlightConfigTransition(
                parts,
                buffer_id,
                cell_id,
                highlight_config
                  ? parseHighlightConfigFor(
                      highlight_config,
                      readResult(perms.read, () =>
                        shownResultsOf(
                          requireCellIn(parts.cells, cell_id, buffer_id),
                          snapshot,
                        ),
                      ) ?? [],
                      "highlight_config",
                    )
                  : null,
              )
            },
            signal,
          )
          return {
            ok: true,
            ...readNotice(perms.read),
            ...(notes.length > 0 && { notes }),
          }
        })
      }
      case "set_cell_name": {
        const { buffer_id, cell_id, name } =
          (input as {
            buffer_id: number
            cell_id: string
            name?: string | null
          }) || {}
        if (typeof name === "string" && exceedsCellNameLimit(name)) {
          return validationErrorResult(
            `name must be at most ${MAX_CELL_NAME_LENGTH} characters.`,
          )
        }
        setStatus(AIOperationStatus.UpdatingCell, { cellId: cell_id })
        return routeNotebookTool(() =>
          runTransition(
            buffer_id,
            (parts) =>
              updateCellTransition(parts, buffer_id, cell_id, {
                name: name ?? undefined,
              }),
            signal,
          ),
        )
      }
      case "set_cell_time_range": {
        const { buffer_id, cell_id, time_range, time_shift } =
          (input as {
            buffer_id: number
            cell_id: string
            time_range?: { from?: unknown; to?: unknown } | null
            time_shift?: string | null
          }) || {}
        if (typeof time_shift === "string" && !parseTimeShift(time_shift)) {
          return validationErrorResult(`time_shift: ${TIME_SHIFT_ERROR}`)
        }
        setStatus(AIOperationStatus.UpdatingCell, { cellId: cell_id })
        return routeNotebookTool(() =>
          runTransition(
            buffer_id,
            (parts) => {
              const target = parts.cells.find((c) => c.id === cell_id)
              if (target?.type === "markdown") {
                throw new NotebookToolError(
                  "validation",
                  "markdown cells have no time range.",
                )
              }
              if (!acceptsTimeRange(time_range, target?.timeRange)) {
                throw new NotebookToolError(
                  "validation",
                  `time_range ${NEW_TIME_RANGE_ERROR}`,
                )
              }
              // As in apply_notebook_state: null clears a setting, and one that
              // the call leaves out keeps its saved value.
              const timeRange =
                time_range === undefined
                  ? target?.timeRange
                  : time_range
                    ? { from: time_range.from, to: time_range.to }
                    : undefined
              const timeShift =
                time_shift === undefined
                  ? target?.timeShift
                  : (time_shift ?? undefined)
              if (
                target &&
                sameCellTimeSetting(target, { timeRange, timeShift })
              ) {
                return { parts, result: undefined }
              }
              return updateCellTransition(parts, buffer_id, cell_id, {
                timeRange,
                timeShift,
              })
            },
            signal,
          ),
        )
      }
      case "set_cell_autorefresh": {
        const { buffer_id, cell_id, value } =
          (input as {
            buffer_id: number
            cell_id: string
            value: unknown
          }) || {}
        if (value !== null && !isAutoRefresh(value)) {
          return validationErrorResult(
            `value must be true, false, null, or an interval of digits plus ms, s or m from 50ms to 60m, e.g. "250ms", "5s", "15m".`,
          )
        }
        // Markdown cells hold prose and never run, so an interval on them is
        // meaningless — mirrors run_cell's markdown refusal.
        const autoRefreshCell = (await readCells(buffer_id, signal)).find(
          (c) => c.id === cell_id,
        )
        if (autoRefreshCell?.type === "markdown") {
          return validationErrorResult(
            "markdown cells are never executed, so auto-refresh does not apply to them.",
          )
        }
        setStatus(AIOperationStatus.ConfiguringAutoRefresh, { cellId: cell_id })
        return routeNotebookTool(() =>
          runTransition(
            buffer_id,
            (parts) =>
              value === null
                ? clearCellAutoRefreshTransition(parts, buffer_id, cell_id)
                : updateCellTransition(parts, buffer_id, cell_id, {
                    autoRefresh: value,
                  }),
            signal,
          ),
        )
      }
      case "set_notebook_autorefresh": {
        const { buffer_id, value, reset_cell_overrides } =
          (input as {
            buffer_id: number
            value: unknown
            reset_cell_overrides?: boolean
          }) || {}
        if (!isAutoRefresh(value)) {
          return validationErrorResult(
            `value must be true, false, or an interval of digits plus ms, s or m from 50ms to 60m, e.g. "250ms", "5s", "15m".`,
          )
        }
        setStatus(AIOperationStatus.ConfiguringAutoRefresh)
        return routeNotebookTool(() =>
          runTransition(
            buffer_id,
            (parts) =>
              setNotebookAutoRefreshTransition(
                parts,
                value,
                reset_cell_overrides === true,
              ),
            signal,
          ),
        )
      }
      case "apply_notebook_state": {
        const bufferId = (input as { buffer_id: number }).buffer_id
        return await dispatchApplyNotebookState(
          input,
          setStatus,
          perms,
          validateSql,
          signal,
          resolvePermissions,
          onCommitted,
          mutationBaseline ??
            captureMutationBaseline(bufferId, localConversationId),
        )
      }

      case "set_cell_maximized": {
        const { buffer_id, cell_id } =
          (input as { buffer_id: number; cell_id: string | null }) || {}
        setStatus(AIOperationStatus.ConfiguringLayout, {
          cellId: cell_id ?? undefined,
        })
        return routeNotebookTool(() =>
          runTransition(
            buffer_id,
            (parts) => setCellMaximizedTransition(parts, buffer_id, cell_id),
            signal,
          ),
        )
      }
      case "set_notebook_mode": {
        const { buffer_id, mode } =
          (input as { buffer_id: number; mode: NotebookMode }) || {}
        if (!isNotebookMode(mode)) {
          return {
            content: `Invalid mode: ${String(mode)}. Use "edit" or "preview".`,
            is_error: true,
          }
        }
        setStatus(AIOperationStatus.ConfiguringLayout)
        return routeNotebookTool(async () => {
          const changed = await runTransition(
            buffer_id,
            (parts) => setNotebookModeTransition(parts, mode),
            signal,
          )
          if (changed) {
            void trackEvent(ConsoleEvent.NOTEBOOK_MODE_CHANGE, {
              notebookId: buffer_id,
              mode,
              trigger: "agent",
            })
          }
        })
      }
      case "run_query": {
        return dispatchRunQuery(
          input,
          modelToolsClient,
          setStatus,
          perms,
          validateSql,
          signal,
          toolContext,
        )
      }
      default:
        return { content: `Unknown tool: ${toolName}`, is_error: true }
    }
  } catch (error) {
    // A handler that reads the notebook before routeNotebookTool (run_cell,
    // set_cell_autorefresh, apply_notebook_state…) throws its typed errors here.
    if (error instanceof NotebookToolError) {
      return notebookToolErrorResult(error, perms.read)
    }
    return {
      content: toolExecutionErrorForAgent(
        perms.read,
        error instanceof Error ? error.message : "Unknown error",
      ),
      is_error: true,
    }
  }
}

const failedStep = (content: string, toolName?: string) => ({
  failed: toolErrorDetail(content, toolName),
})

// A gate can refuse the call before its handler shows a step, including
// the MCP notebook freshness check that runs before dispatchTool.
export const reportToolRefusal = (
  toolName: string,
  content: string,
  setStatus: StatusCallback,
  callId = generateId(),
) => {
  const status = toolStatusOf(toolName)
  if (!status) return
  setStatus(status, { callId })
  setStatus(status, { callId, ...failedStep(content, toolName) })
}

/**
 * Runs a tool for the model. Checks Read again at egress, including replies
 * from asynchronous controllers. A tool that fails marks the step it shows as
 * failed, with the reason; a call refused before it showed one gets its step.
 */
export const dispatchTool = async (
  toolName: string,
  input: unknown,
  client: ModelToolsClient,
  setStatus: StatusCallback,
  permsOrResolver: Permissions | (() => Permissions),
  validateSql: (
    sql: string,
    signal?: AbortSignal,
  ) => Promise<ValidateQueryResult>,
  signal?: AbortSignal,
  toolContext?: ToolExecutionContext,
  localConversationId?: string,
): Promise<DispatchOutput> => {
  const resolve =
    typeof permsOrResolver === "function"
      ? permsOrResolver
      : () => permsOrResolver
  const initial = resolve()
  const effective = () => {
    const live = resolve()
    return {
      grantSchemaAccess: initial.grantSchemaAccess && live.grantSchemaAccess,
      read: initial.read && live.read,
      write: initial.write && live.write,
    }
  }
  const callId = generateId()
  const shown: {
    current: { status: AIOperationStatus; args: StatusArgs } | null
  } = { current: null }
  let outcome: StatusArgs = { ended: true }
  const report: StatusCallback = (status, args) => {
    if (signal?.aborted) return
    // Some tools return a structured result even for a failed or cancelled
    // step. Publish its outcome only once, after the final Read check.
    if (args?.failed !== undefined || args?.cancelled !== undefined) {
      outcome = args
      return
    }
    // A call that adds or writes cells can go on to run them.
    if (shown.current && shown.current.status !== status) {
      setStatus(shown.current.status, { ...shown.current.args, ...outcome })
      outcome = { ended: true }
    }
    if (status === null) {
      shown.current = null
      setStatus(null)
      return
    }
    const step = { ...args, callId }
    shown.current = { status, args: step }
    setStatus(status, step)
  }
  // The call can be cut off while the answer goes on: its deadline, a cancel
  // from the bridge, or a permission the user lowered. The tool may still be
  // waiting for the server, so close its step now, never as a success. After
  // Stop the caller drops this, and the answer marks its open steps itself.
  const closeCutOffStep = () => {
    if (!shown.current) return
    const { status, args } = shown.current
    shown.current = null
    setStatus(status, { ...args, ...cutOffOutcome(signal?.reason) })
  }
  signal?.addEventListener("abort", closeCutOffStep, { once: true })
  // An edit counts even if its reply is withheld or cancelled. Duplicate
  // only reads its source; it doesn't change that buffer.
  const writer = localConversationId ?? toolContext?.notebookFreshness?.writer
  const signalsEdit =
    requiresFreshNotebookRead(toolName) && !createsNotebook(toolName)
  const onCommitted = (bufferId: number) => {
    if (!signalsEdit) return
    signalNotebookMutation(bufferId, writer)
  }
  let result: ToolOutcome
  try {
    result = await dispatchToolInner(
      toolName,
      input,
      client,
      report,
      effective,
      validateSql,
      signal,
      toolContext,
      onCommitted,
      writer,
    )
  } finally {
    signal?.removeEventListener("abort", closeCutOffStep)
  }
  const { missing, ...out }: ToolOutcome =
    initial.read && !effective().read ? readDenied() : result
  // The model and the user's step both say when a grant starts. Asking the
  // user for a grant is only the model's part.
  const live = resolve()
  const startsNextTurn = missing && live.nextTurn?.[missing]
  if (startsNextTurn) out.content += ` ${grantStartsNextTurn(missing)}`
  out.content = withReadGrantTiming(out.content, live)
  const stepReason = out.content
  if (missing && !startsNextTurn) out.content += ` ${GRANT_PERMISSION_HINT}`
  if (signal?.aborted) return out
  if (out.is_error) {
    if (!shown.current) {
      reportToolRefusal(toolName, stepReason, setStatus, callId)
      return out
    }
    outcome = failedStep(stepReason, toolName)
  }
  if (shown.current) {
    setStatus(shown.current.status, { ...shown.current.args, ...outcome })
  }
  return out
}
