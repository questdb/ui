import {
  autoRunSkipNoteForAgent,
  diagnosticForAgent,
  toolExecutionErrorForAgent,
  readNotice,
  readResult,
  runDenialForAgent,
} from "./agentReadPolicy"
import {
  parseTimeShift,
  TIME_SHIFT_ERROR,
} from "../../scenes/Editor/Notebook/variables/cellTime"
import {
  prepareNotebookVariables,
  type PreparedNotebookVariables,
} from "../notebooks/notebookVariableOptions"
import {
  changedVariableNames,
  redefinedVariableNames,
} from "../../scenes/Editor/Notebook/variables/variableChanges"
import {
  sameTimeRange,
  TIME_VARIABLE_NAMES,
  timeRangeToDeclareEntries,
} from "../../scenes/Editor/Notebook/variables/timeRange"
import type { StatusCallback } from "../ai/aiAssistant"
import type { RunCancellation } from "../../scenes/Editor/Notebook/runCancellation"
import { AIOperationStatus } from "../../providers/AIStatusProvider"
import { getAgentQuest } from "../notebooks/notebookAIBridge"
import { NotebookToolError } from "../notebooks/notebookToolError"
import {
  applyNotebookStateTransition,
  withBoundNotebook,
  withBoundNotebookReadOnly,
  type AppliedNotebookState,
  type ViewParts,
  type ApplyNotebookStateCellRequest,
  type ApplyNotebookStateRequest,
} from "../notebooks/notebookController"
import type {
  AgentCellView,
  CellMode,
  CellType,
  NotebookVariable,
  NotebookMode,
  NotebookSettings,
  TimeRange,
} from "../../store/notebook"
import { isNotebookMode } from "../../store/notebook"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"
import type { ChartConfig } from "../../scenes/Editor/Notebook/CellChart/chartTypes"
import {
  checkCustomOption,
  rootCustomOptionError,
} from "../../scenes/Editor/Notebook/customChart/prepareCustomOption"
import { lightColors } from "../../theme"
import { loadRe2 } from "../../components/ResultGrid/highlight"
import {
  denyReasonUnresolvedSql,
  requireAllDQL,
  type PermissionDecision,
  type Permissions,
} from "./permissions"
import { isAutoRefresh } from "../../scenes/Editor/Notebook/notebookUtils"
import { hasExplicitModeForEditor } from "../../scenes/Editor/Notebook/cellSizing"
import type { ValidateQueryResult } from "../questdb/types"
import { renderDeclareValidationQuery } from "../../scenes/Editor/Notebook/declareUtils"
import { normalizeVariables } from "../../scenes/Editor/Notebook/variables/normalizeVariables"
import { blockingErrors } from "../../scenes/Editor/Notebook/variables/prepareVariables"
import { isReplacedByRange } from "../../scenes/Editor/Notebook/variables/resolveVariables"
import { getNotebookGlobals } from "../../store/notebookGlobals"
import {
  isTimeVariableName,
  acceptsTimeRange,
  isValidTimeRange,
  NEW_TIME_RANGE_ERROR,
} from "../../scenes/Editor/Notebook/variables/timeRange"
import {
  readVariableWrites,
  undeclaredForAgent,
  undeclaredVariables,
  type VariableWrite,
} from "./variablesWire"
import {
  findVariableReferences,
  referencedDeclareEntries,
  resolveBindings,
  variableReferences,
} from "../../scenes/Editor/Notebook/variables/references"
import type { VariableValuesEntry } from "../../scenes/Editor/Notebook/variables/options/fetchVariableOptions"
import {
  cellRunFailure,
  cellRunOutcome,
  cellRunsOutcome,
  type CellRunOutcome,
} from "./toolStatus"
import {
  OVERLAY_VISIBILITY_NOTE,
  mapChartOptions,
  mapQueryChart,
  withSavedVolumes,
  mapValueAxis,
  type ToolChartOptions,
  type ToolQueryChart,
  type ToolValueAxis,
} from "./chartConfigWire"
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
  applyStaleNotebookResult,
  notebookErrorHint,
  notebookErrorMessageForAgent,
  validationErrorResult,
} from "../notebooks/notebookToolMessages"
import {
  mutationBaselineChange,
  NotebookStateChangedError,
  type NotebookMutationBaseline,
} from "../notebooks/notebookFreshness"

type ToolResult = { content: string; is_error?: boolean }

const isAbortError = (e: unknown): boolean =>
  (e instanceof Error || e instanceof DOMException) && e.name === "AbortError"

const appliedPayload = (
  { applied, resultsCleared }: AppliedNotebookState,
  canRead: boolean,
) => ({
  applied,
  ...(canRead ? { results_cleared: resultsCleared } : readNotice(false)),
})

const validationError = (message: string): ToolResult => ({
  content: JSON.stringify({
    error_code: "validation",
    message: `VALIDATION_ERROR: ${message}`,
  }),
  is_error: true,
})

const abortedResult = (message: string): ToolResult => ({
  content: JSON.stringify({
    error_code: "aborted",
    message: `ABORTED: ${message}`,
  }),
  is_error: true,
})

const invalidVariableResult = (name: string, error: string): ToolResult =>
  validationErrorResult(`Variable ${name} failed QuestDB validation: ${error}`)

// Without Read, only the given expressions whose inputs all come from the
// request are checked. The others read a kept value, a global, a list's values
// or what has no value yet: those never reach the agent's validator. The reply
// names them, and the given lists: what came of their queries needs Read.
const validateWithoutRead = async (
  given: NotebookVariable[],
  settings: NotebookSettings,
  validateSql: (sql: string) => Promise<ValidateQueryResult>,
): Promise<ToolResult | { notValidated: string[] }> => {
  const entries = settings.timeRange
    ? timeRangeToDeclareEntries(settings.timeRange)
    : []
  const notValidated: string[] = []
  for (const variable of given) {
    const { name } = variable
    const checked = new Set(entries.map((entry) => entry.name.toLowerCase()))
    if (
      variable.kind === "list" ||
      [...variableReferences(variable)].some((input) => !checked.has(input))
    ) {
      notValidated.push(name)
      continue
    }
    const { value } = variable
    // A blank Textbox: there is nothing to check.
    if (value.trim() === "") continue
    const result = await validateSql(
      renderDeclareValidationQuery([
        ...referencedDeclareEntries(value, entries),
        { name, value },
      ]),
    )
    if ("error" in result)
      return invalidVariableResult(name, diagnosticForAgent(false, ""))
    entries.push({ name, value })
  }
  return { notValidated }
}

// A list whose values cannot be fetched is saved and reported in
// `variable_values`. So is an expression that only waits, for a value or a time
// range, or that only fails because of another variable.
const invalidGivenVariable = (
  given: NotebookVariable[],
  { global, notebook }: PreparedNotebookVariables,
): { name: string; error: string } | undefined => {
  const errors = blockingErrors(notebook)
  const failed = new Set(
    Object.keys(blockingErrors(global)).map((name) => name.toLowerCase()),
  )
  const givenNames = new Set(given.map(({ name }) => name.toLowerCase()))
  const hasTimeRange = notebook.settings.timeRange !== undefined
  const excused = (variable: NotebookVariable) =>
    variable.kind === "list" ||
    notebook.waiting.includes(variable.name) ||
    [...variableReferences(variable)].some((name) => failed.has(name))
  for (const variable of notebook.settings.variables ?? []) {
    const { name } = variable
    const key = name.toLowerCase()
    if (
      givenNames.has(key) &&
      errors[name] !== undefined &&
      !excused(variable)
    ) {
      // The server said nothing about it, so nobody knows if it is valid.
      if (notebook.reads?.[name]?.check?.unansweredAt !== undefined)
        throw new NotebookToolError(
          "validation_unavailable",
          `QuestDB validation request failed for variable ${name}: ${errors[name]}`,
        )
      return { name, error: errors[name] }
    }
    if (!isReplacedByRange(variable, hasTimeRange)) {
      if (errors[name] !== undefined) failed.add(key)
      else failed.delete(key)
    }
  }
}

const findInvalidGivenVariable = (
  given: NotebookVariable[],
  prepared: PreparedNotebookVariables,
  canRead: boolean,
): { name: string; error: string } | undefined => {
  const globals = prepared.global.settings.variables ?? []
  const undeclared = undeclaredVariables(
    prepared.notebook.settings,
    globals,
  ).find(({ name }) => given.some((v) => v.name === name && v.kind !== "list"))
  return (
    undeclared ?? (canRead ? invalidGivenVariable(given, prepared) : undefined)
  )
}

// That a shared variable waits, for a value or a time range, is no fault of it,
// and most notebooks do not use it. So it is reported where a cell or a variable
// of the notebook reads it, itself or through another one. One that failed is
// always reported.
const sharedReport = (
  { global, notebook }: PreparedNotebookVariables,
  statements: string[],
): VariableValuesEntry[] => {
  const shared = global.settings.variables ?? []
  const own = notebook.settings.variables ?? []
  const { entries: read } = resolveBindings(
    new Set([
      ...own.map(({ name }) => name.toLowerCase()),
      ...statements.flatMap((sql) => [...findVariableReferences(sql)]),
    ]),
    [...shared, ...own],
    variableReferences,
  )
  const readShared = new Set(
    read.flatMap((variable) =>
      shared.includes(variable) ? [variable.name] : [],
    ),
  )
  return global.report.filter(
    ({ name }) => !global.waiting.includes(name) || readShared.has(name),
  )
}

type ResolvedRun = {
  cellId: string
  value: string
  runnable: boolean
}

type RunEntry = {
  cellId: string
  success?: boolean
  read_withheld?: string
  queryCount?: number
  results?: string[]
  error?: string
  cancelled?: RunCancellation
  unverified?: boolean
  note?: string
  skipped?: boolean
}

const runAppliedCells = async (
  resolved: ResolvedRun[],
  bufferId: number,
  canRead: boolean,
  signal: AbortSignal | undefined,
  setStatus: StatusCallback,
): Promise<RunEntry[]> => {
  const runnable = resolved.filter((r) => r.runnable)
  if (runnable.length === 0) return []
  setStatus(AIOperationStatus.RunningCell)
  const outcomes = runnable.map((): CellRunOutcome | null | undefined => null)
  const runs = await Promise.all(
    runnable.map(async (r, index): Promise<RunEntry> => {
      try {
        // The runner's barrier classification decides auto-run eligibility —
        // writes are skipped at launch, never pre-checked.
        const result = await withBoundNotebook(
          bufferId,
          (ctrl) =>
            ctrl.runCell(r.cellId, signal, r.value, { kind: "autoRun" }),
          signal,
        )
        outcomes[index] = cellRunOutcome(result, canRead)
        if (result.denied !== undefined) {
          return {
            cellId: r.cellId,
            success: false,
            error: runDenialForAgent(canRead, result.denied, result.deniedCode),
          }
        }
        if (result.skipped !== undefined) {
          return {
            cellId: r.cellId,
            success: true,
            skipped: true,
            note: autoRunSkipNoteForAgent(canRead, result.skipped),
          }
        }
        if (!canRead) return { cellId: r.cellId, ...readNotice(false) }
        return {
          cellId: r.cellId,
          success: result.success,
          queryCount: result.queryCount,
          results: result.results,
          ...(result.cancelled !== undefined
            ? { cancelled: result.cancelled }
            : {}),
          ...(result.unverified ? { unverified: result.unverified } : {}),
          ...(result.note ? { note: result.note } : {}),
        }
      } catch (runErr) {
        const message =
          runErr instanceof Error ? runErr.message : String(runErr)
        outcomes[index] = cellRunFailure(canRead, message)
        if (!canRead) return { cellId: r.cellId, ...readNotice(false) }
        return { cellId: r.cellId, success: false, error: message }
      }
    }),
  )
  const outcome = cellRunsOutcome(outcomes)
  if (outcome) setStatus(AIOperationStatus.RunningCell, outcome)
  return runs
}

// The apply_notebook_state handler: wholesale-PUT validation, the draw-cell
// DQL invariant, the stale re-check around server round-trips, and the
// post-apply auto-run loop.
export const dispatchApplyNotebookState = async (
  input: unknown,
  setStatus: StatusCallback,
  perms: Permissions,
  validateSql: (sql: string) => Promise<ValidateQueryResult>,
  signal: AbortSignal | undefined,
  resolvePermissions: () => Permissions,
  onCommitted: (bufferId: number) => void,
  mutationBaseline: NotebookMutationBaseline,
): Promise<{ content: string; is_error?: boolean }> => {
  const {
    buffer_id,
    layout_mode,
    auto_refresh_default,
    maximized_cell_id,
    notebook_mode,
    variables,
    time_range,
    cells,
    chart_sync,
  } =
    (input as {
      buffer_id: number
      layout_mode?: "list" | "grid" | null
      auto_refresh_default?: boolean | string | null
      maximized_cell_id?: string | null
      notebook_mode?: NotebookMode | null
      variables?: VariableWrite[] | null
      time_range?: { from?: unknown; to?: unknown } | null
      cells: Array<{
        id?: string | null
        name?: string | null
        value?: string | null
        preserve_value?: boolean | null
        type?: "sql" | "markdown" | null
        mode?: CellMode | null
        auto_refresh?: boolean | string | null
        time_range?: { from?: unknown; to?: unknown } | null
        time_shift?: string | null
        editor_height?: number | "auto" | null
        result_height?: number | "auto" | null
        view?: AgentCellView | null
        highlight_config?: HighlightConfigWire | null
        chart_config?:
          | (ToolChartOptions & {
              x_column?: string | null
              fit_x_axis_to_data?: boolean | null
              queries?: (ToolQueryChart | null)[] | null
              single_query?: number | null
              left_axis?: ToolValueAxis | null
              right_axis?: ToolValueAxis | null
              visual?: VisualWire | null
              custom_option_json?: string | null
            })
          | null
        formats?: FormatWire[] | null
        interactions?: InteractionsWire | null
        grid?: { x: number; y: number; w: number } | null
      }>
      chart_sync?: { crosshair?: string | null; zoom?: boolean | null } | null
    }) || {}
  setStatus(AIOperationStatus.BuildingNotebook)
  if (notebook_mode != null && !isNotebookMode(notebook_mode))
    return validationErrorResult(
      'notebook_mode must be "edit", "preview", or null.',
    )
  if (!Array.isArray(cells)) {
    return validationErrorResult(
      "cells must be an array of desired cell states.",
    )
  }
  // Refuse the wipe foot-gun even if a misbehaving agent bypasses the
  // bridge's minItems:1. delete_cell per-cell is the explicit path.
  if (cells.length === 0) {
    return validationErrorResult(
      "cells must contain at least one entry. " +
        "To delete every cell, use delete_cell per-cell — apply_notebook_state " +
        "with cells:[] is rejected to prevent accidental wipes.",
    )
  }
  if (
    auto_refresh_default !== undefined &&
    auto_refresh_default !== null &&
    !isAutoRefresh(auto_refresh_default)
  ) {
    return validationErrorResult(
      `auto_refresh_default must be true, false, null, or an interval of digits plus ms, s or m from 50ms to 60m, e.g. "250ms", "5s", "15m".`,
    )
  }
  for (const [idx, c] of cells.entries()) {
    if (hasExplicitModeForEditor(c.mode, c.view)) {
      return validationErrorResult(
        `cells[${idx}].view "editor" cannot be combined with an explicit mode. ` +
          `Editor view clears the stored result and hides the result pane. ` +
          `Set mode to null to request an editor-only view.`,
      )
    }
    if (
      c.auto_refresh !== undefined &&
      c.auto_refresh !== null &&
      !isAutoRefresh(c.auto_refresh)
    ) {
      return validationErrorResult(
        `cells[${idx}].auto_refresh must be true, false, null, or an interval of digits plus ms, s or m from 50ms to 60m, e.g. "250ms", "5s", "15m".`,
      )
    }
    if (typeof c.time_shift === "string" && !parseTimeShift(c.time_shift)) {
      return validationErrorResult(
        `cells[${idx}].time_shift: ${TIME_SHIFT_ERROR}`,
      )
    }
    const hasValue = typeof c.value === "string"
    const preserves = c.preserve_value === true
    if (preserves === hasValue) {
      return validationErrorResult(
        preserves
          ? `cells[${idx}] provides both value and preserve_value:true. Send exactly one per cell.`
          : `cells[${idx}] has no value. Send the full SQL text, or preserve_value:true to keep an existing cell's value unchanged.`,
      )
    }
    if (preserves && !(typeof c.id === "string" && c.id.length > 0)) {
      return validationErrorResult(
        `cells[${idx}] sets preserve_value:true without an existing cell id. New cells must send value.`,
      )
    }
  }
  // One snapshot of every cell per phase: resolving N cells one-by-one would
  // read the whole view N times on a background buffer, so read it once here.
  const readBasics = (): Promise<
    Map<string, { value: string; type: CellType; mode: CellMode | undefined }>
  > =>
    withBoundNotebookReadOnly(
      buffer_id,
      (view) =>
        Promise.resolve(
          new Map(
            view.cells.map((c) => [
              c.id,
              { value: c.value, type: c.type ?? "sql", mode: c.mode },
            ]),
          ),
        ),
      signal,
    )
  // preserve_value cells defer to the committed notebook for their SQL; the
  // gate input must be that same full text, never a truncated read.
  const resolveCellSql = (
    c: (typeof cells)[number],
    basics: Map<string, { value: string }>,
  ): string | null => {
    if (typeof c.value === "string") return c.value
    if (typeof c.id !== "string") return null
    return basics.get(c.id)?.value ?? null
  }
  const { currentSettings, cellRanges } = await withBoundNotebookReadOnly(
    buffer_id,
    (view) =>
      Promise.resolve({
        currentSettings: view.settings ?? {},
        cellRanges: new Map(view.cells.map((c) => [c.id, c.timeRange])),
      }),
    signal,
  )
  if (!acceptsTimeRange(time_range, currentSettings.timeRange)) {
    return validationErrorResult(`time_range ${NEW_TIME_RANGE_ERROR}`)
  }
  const timeRange: TimeRange | null | undefined = time_range
    ? { from: time_range.from, to: time_range.to }
    : time_range
  for (const [idx, c] of cells.entries()) {
    if (!acceptsTimeRange(c.time_range, cellRanges.get(c.id ?? ""))) {
      return validationErrorResult(
        `cells[${idx}].time_range ${NEW_TIME_RANGE_ERROR}`,
      )
    }
  }
  const globals = normalizeVariables((await getNotebookGlobals())?.variables)
  const savedVariables = currentSettings.variables ?? []
  // What the call makes of the settings. Asked now, and again for the settings
  // that are stored when it is applied.
  const proposeSettings = (settings: NotebookSettings) => {
    const writes =
      variables &&
      readVariableWrites(variables, settings.variables ?? [], {
        others: globals,
      })
    const given = writes?.given ?? []
    const next: NotebookSettings = {
      ...settings,
      ...(writes && { variables: writes.variables }),
      ...(timeRange !== undefined && { timeRange: timeRange ?? undefined }),
    }
    // A variable from before the names were reserved can stay as it is. A range
    // replaces it, so neither can be set next to the other.
    const setsRange =
      timeRange != null && !sameTimeRange(timeRange, settings.timeRange)
    const replaced =
      next.timeRange &&
      (setsRange ? (next.variables ?? []) : given).find(({ name }) =>
        isTimeVariableName(name),
      )
    if (replaced)
      throw new NotebookToolError(
        "validation",
        `The name of variable ${replaced.name} is reserved for the notebook time range. Next to a time_range, @timeFrom, @timeTo and @timeFilter are declared by the notebook time range: rename or remove the variable to set one, and set time_range instead of its value.`,
      )
    return { given, settings: next }
  }
  const { settings: nextSettings, given } = proposeSettings(currentSettings)
  const nextVariables = nextSettings.variables ?? []
  // An expression that cannot work, whatever the values it reads are.
  const undeclared = undeclaredVariables(nextSettings, globals).find(
    ({ name }) => given.some((v) => v.name === name && v.kind !== "list"),
  )
  let notValidated: string[] = []
  if (!perms.read) {
    if (undeclared)
      return invalidVariableResult(undeclared.name, undeclared.error)
    const result = await validateWithoutRead(given, nextSettings, validateSql)
    if ("content" in result) return result
    notValidated = result.notValidated
  }
  // Shared by the draw-invariant gate (below) and the post-apply
  // auto-run loop's mode resolution.
  const existingModes = new Map<string, CellMode | undefined>()
  const preApplyBasics = await readBasics()
  for (const c of cells) {
    if (typeof c.id !== "string" || c.id.length === 0) continue
    const existing = preApplyBasics.get(c.id)
    // Unknown ids fall through so applyNotebookState's all-or-nothing
    // validation surfaces the precise error.
    if (existing) existingModes.set(c.id, existing.mode)
  }
  const drawCells = cells.filter((c) => {
    if (c.view === "editor") return false
    const resolved =
      c.mode === undefined || c.mode === null
        ? typeof c.id === "string"
          ? existingModes.get(c.id)
          : undefined
        : c.mode
    return resolved === "draw"
  })
  const decisions = await Promise.all(
    drawCells.map(async (c): Promise<PermissionDecision> => {
      const sql = resolveCellSql(c, preApplyBasics)
      if (sql === null) {
        return {
          granted: false,
          reason: denyReasonUnresolvedSql("apply_notebook_state"),
        }
      }
      return requireAllDQL(sql, validateSql)
    }),
  )
  const denied = decisions.find((d) => !d.granted)
  if (denied && !denied.granted) {
    return { content: denied.reason, is_error: true }
  }
  if (
    cells.some(
      (c) => c.highlight_config && wireUsesPatterns(c.highlight_config),
    )
  ) {
    await loadRe2()
  }
  const snapshots = await Promise.all(
    cells.map(async (c) =>
      perms.read &&
      (c.highlight_config || c.interactions?.click?.column) &&
      c.id
        ? loadCellSnapshot(buffer_id, c.id)
        : undefined,
    ),
  )
  let request: ApplyNotebookStateRequest
  try {
    request = {
      layoutMode: layout_mode ?? null,
      autoRefreshDefault: isAutoRefresh(auto_refresh_default)
        ? auto_refresh_default
        : null,
      maximizedCellId:
        maximized_cell_id === undefined ? undefined : maximized_cell_id,
      timeRange,
      cells: cells.map<ApplyNotebookStateCellRequest>((c, index) => {
        const cell: ApplyNotebookStateCellRequest =
          c.preserve_value === true
            ? { preserveValue: true }
            : { value: c.value }
        if (c.id !== undefined && c.id !== null) cell.id = c.id
        if (c.name !== undefined) cell.name = c.name
        if (c.type === "sql" || c.type === "markdown") cell.type = c.type
        if (c.mode !== undefined && c.mode !== null) cell.mode = c.mode
        if (isAutoRefresh(c.auto_refresh)) cell.autoRefresh = c.auto_refresh
        if (isValidTimeRange(c.time_range)) {
          cell.timeRange = { from: c.time_range.from, to: c.time_range.to }
        }
        if (typeof c.time_shift === "string") cell.timeShift = c.time_shift
        if (c.editor_height !== undefined) cell.editorHeight = c.editor_height
        if (c.result_height !== undefined) cell.resultHeight = c.result_height
        if (c.view !== undefined) cell.view = c.view
        if (c.chart_config) {
          const cfg = c.chart_config
          const chartConfig: ChartConfig = {
            xColumn: cfg.x_column ?? null,
            queries: (cfg.queries ?? []).map((q) =>
              q ? mapQueryChart(q) : null,
            ),
          }
          if (typeof cfg.fit_x_axis_to_data === "boolean")
            chartConfig.fitXAxisToData = cfg.fit_x_axis_to_data
          if (cfg.single_query != null && cfg.single_query !== -1) {
            if (!Number.isSafeInteger(cfg.single_query) || cfg.single_query < 0)
              throw new WireError(
                "single_query must be a statement index or -1 for overlays.",
              )
            chartConfig.singleQuery = cfg.single_query
          }
          if (cfg.left_axis) chartConfig.leftAxis = mapValueAxis(cfg.left_axis)
          if (cfg.right_axis)
            chartConfig.rightAxis = mapValueAxis(cfg.right_axis)
          Object.assign(chartConfig, mapChartOptions(cfg))
          if (cfg.visual)
            chartConfig.visual = parseVisual(
              cfg.visual,
              `cells[${index}].chart_config.visual`,
            )
          if (cfg.custom_option_json) {
            const field = `cells[${index}].chart_config.custom_option_json`
            const option = parseCustomOption(cfg.custom_option_json, field)
            const error = rootCustomOptionError(
              checkCustomOption(option, lightColors),
            )
            if (error) throw new WireError(`${field}: ${error.message}`)
            chartConfig.custom = { option }
          }
          cell.chartConfig = chartConfig
        }
        if (c.formats && c.formats.length > 0)
          cell.formats = parseFormats(c.formats, `cells[${index}].formats`)
        if (c.interactions)
          cell.interactions = parseInteractions(
            c.interactions,
            `cells[${index}].interactions`,
          )
        if (c.grid) cell.grid = c.grid
        return cell
      }),
      ...(notebook_mode != null && { notebookMode: notebook_mode }),
    }
  } catch (e) {
    if (e instanceof WireError) return validationError(e.message)
    throw e
  }
  let preparedVariables = await prepareNotebookVariables(
    {
      quest: getAgentQuest(),
      signal: signal ?? new AbortController().signal,
      // Without Read, the saved values stay out of the agent's validator.
      validateSql: perms.read ? validateSql : undefined,
      validateAll: true,
      changed: changedVariableNames(savedVariables, nextVariables),
      force: new Set(
        [
          ...redefinedVariableNames(savedVariables, nextVariables),
          ...(!sameTimeRange(currentSettings.timeRange, nextSettings.timeRange)
            ? TIME_VARIABLE_NAMES
            : []),
        ].map((name) => name.toLowerCase()),
      ),
    },
    buffer_id,
    nextSettings,
    globals,
  )
  const invalid = findInvalidGivenVariable(given, preparedVariables, perms.read)
  if (invalid) return invalidVariableResult(invalid.name, invalid.error)
  let latestGiven = given
  const variableNoticeFor = (canRead: boolean) => {
    const told = canRead
      ? []
      : undeclaredForAgent(
          preparedVariables.notebook.settings,
          latestGiven,
          preparedVariables.global.settings.variables,
        )
    return {
      ...(notValidated.length > 0 && { variables_not_validated: notValidated }),
      ...(told.length > 0 && { variable_values: told }),
    }
  }
  const requestFor = ({
    cells: existing,
    settings,
  }: ViewParts): ApplyNotebookStateRequest => {
    if (perms.read && !resolvePermissions().read)
      throw new NotebookToolError("validation", diagnosticForAgent(false, ""))
    const byId = new Map(existing.map((cell) => [cell.id, cell]))
    const { settings: proposedSettings, given: nextGiven } =
      proposeSettings(settings)
    latestGiven = nextGiven
    return {
      ...request,
      variables: variables ? proposedSettings.variables : undefined,
      ...(chart_sync &&
      (chart_sync.crosshair != null || chart_sync.zoom != null)
        ? { chartSync: parseChartSync(chart_sync, settings.chartSync) }
        : {}),
      cells: request.cells.map((cell, index) => {
        const wire = cells[index]
        const live = cell.id ? byId.get(cell.id) : undefined
        // A null type keeps the existing cell kind. Check the original wire
        // fields before applying defaults.
        if (
          (wire.type ?? live?.type) === "markdown" &&
          (wire.time_range != null || wire.time_shift != null)
        ) {
          throw new NotebookToolError(
            "validation",
            `cells[${index}] is markdown; time_range and time_shift must be null.`,
          )
        }
        const next = { ...cell }
        if (
          next.chartConfig &&
          wire.chart_config?.left_axis === undefined &&
          live?.chartConfig?.leftAxis
        )
          next.chartConfig = {
            ...next.chartConfig,
            leftAxis: live.chartConfig.leftAxis,
          }
        // An older bridge has no time or volume fields and leaves them out.
        if (wire.time_range === undefined) next.timeRange = live?.timeRange
        if (wire.time_shift === undefined) next.timeShift = live?.timeShift
        if (next.chartConfig)
          next.chartConfig = {
            ...next.chartConfig,
            queries: withSavedVolumes(
              next.chartConfig.queries,
              wire.chart_config?.queries,
              live?.chartConfig,
            ),
          }
        const visualProblem = footprintCandleAuthoringProblem(
          next.chartConfig?.visual,
          live?.chartConfig?.visual,
        )
        if (visualProblem)
          throw new NotebookToolError(
            "validation",
            `cells[${index}].chart_config.visual: ${visualProblem}`,
          )
        if (next.chartConfig?.visual) {
          const sides = withSavedBookSides(
            next.chartConfig.visual,
            live?.chartConfig?.visual,
            wire.chart_config?.visual?.order_book,
            perms.read,
          )
          if (sides.problem)
            throw new NotebookToolError(
              "validation",
              `cells[${index}].chart_config.visual.${sides.problem}`,
            )
          next.chartConfig = { ...next.chartConfig, visual: sides.visual }
        }
        const savedRefs = live?.chartConfig?.references
        if (
          next.chartConfig &&
          wire.chart_config?.references == null &&
          savedRefs !== undefined
        )
          next.chartConfig = { ...next.chartConfig, references: savedRefs }
        // A new cell or an SQL rewrite has no previous columns to validate against.
        const sameSql =
          wire.preserve_value === true || wire.value === live?.value
        const shown =
          readResult(perms.read, () =>
            shownResultsOf(sameSql ? live : undefined, snapshots[index]),
          ) ?? []
        if (wire.highlight_config) {
          next.highlightConfig = parseHighlightConfigFor(
            wire.highlight_config,
            shown,
            `cells[${index}].highlight_config`,
          )
        }
        const mode =
          next.view === "editor" ? undefined : (next.mode ?? live?.mode)
        assertClickTarget(
          next.interactions,
          live?.interactions,
          proposedSettings,
          `cells[${index}].interactions`,
          settings,
        )
        next.interactions = chartClickSettingsFor(
          {
            chartConfig: next.chartConfig ?? undefined,
            interactions: next.interactions ?? undefined,
            mode: mode === "draw" ? mode : undefined,
            value: next.value ?? live?.value ?? "",
          },
          live,
          shown,
        )
        return next
      }),
    }
  }
  if (signal?.aborted) {
    return abortedResult("notebook state was not applied.")
  }
  const baselineChange = mutationBaselineChange(mutationBaseline)
  if (baselineChange) {
    return applyStaleNotebookResult(buffer_id, baselineChange)
  }
  let committed: AppliedNotebookState | undefined
  let modeBefore: NotebookMode | undefined
  let mutated = false
  const markMutated = () => {
    if (mutated) return
    mutated = true
    onCommitted(buffer_id)
  }
  let changed = false
  try {
    committed = await withBoundNotebook(
      buffer_id,
      (ctrl) => {
        changed = false
        const preChange = mutationBaselineChange(mutationBaseline)
        if (preChange) {
          throw new NotebookStateChangedError(preChange)
        }
        return ctrl.mutateWithResultStatus(
          (parts, resultStatusOf) => {
            // Controller binding or the buffer queue can yield after the check above.
            const change = mutationBaselineChange(mutationBaseline)
            if (change) {
              throw new NotebookStateChangedError(change)
            }
            modeBefore = parts.notebookMode
            const out = applyNotebookStateTransition(
              parts,
              requestFor(parts),
              resultStatusOf,
            )
            changed = out.parts !== parts
            return {
              ...out,
              preparedVariables,
              clearUndoHistory: true,
            }
          },
          {
            signal,
            onMutated: markMutated,
            onStored: (stored) => {
              preparedVariables = stored
            },
            validateVariables: (prepared) => {
              const change = mutationBaselineChange(mutationBaseline)
              if (change) {
                throw new NotebookStateChangedError(change)
              }
              const problem = findInvalidGivenVariable(
                latestGiven,
                prepared,
                perms.read && resolvePermissions().read,
              )
              if (problem)
                throw new NotebookToolError(
                  "validation",
                  `Variable ${problem.name} failed QuestDB validation: ${problem.error}`,
                )
            },
          },
        )
      },
      signal,
    )
    if (changed) markMutated()
    if (request.notebookMode && request.notebookMode !== modeBefore) {
      void trackEvent(ConsoleEvent.NOTEBOOK_MODE_CHANGE, {
        notebookId: buffer_id,
        mode: request.notebookMode,
        trigger: "agent",
      })
    }
    const out = committed
    // New-cell ids arrive in request order via `applied.added`.
    const resolved: ResolvedRun[] = []
    const postApplyBasics = await readBasics()
    let newCellIdx = 0
    for (const c of cells) {
      const requestedId =
        typeof c.id === "string" && c.id.length > 0 ? c.id : undefined
      const cellId = requestedId ?? out.applied.added[newCellIdx++]
      if (!cellId) continue
      // Undefined existing mode === "run" (NotebookCell.mode comment).
      const resolvedMode: CellMode =
        c.mode === undefined || c.mode === null
          ? requestedId !== undefined
            ? (existingModes.get(requestedId) ?? "run")
            : "run"
          : c.mode
      // Post-apply, the committed notebook is authoritative, so preserved
      // cells resolve to their kept full value here.
      const value = resolveCellSql(c, postApplyBasics)
      // Cell kind is sticky, so a preserved markdown cell (no type in the
      // request) is still markdown post-apply — read it from the committed
      // notebook and never auto-run prose as SQL.
      const isMarkdown = postApplyBasics.get(cellId)?.type === "markdown"
      const runnable =
        c.view !== "editor" &&
        !isMarkdown &&
        resolvedMode === "run" &&
        value !== null &&
        value.trim().length > 0
      resolved.push({ cellId, value: value ?? "", runnable })
    }
    const runs = await runAppliedCells(
      resolved,
      buffer_id,
      perms.read,
      signal,
      setStatus,
    )
    const notes = cells.flatMap((c, index) => [
      ...(c.highlight_config
        ? regexLiteralNotes(c.highlight_config).map(
            (note) => `cells[${index}].highlight_config ${note}`,
          )
        : []),
      ...(c.chart_config?.queries?.some(
        (query) => query?.enabled === false && query.type !== "events",
      )
        ? [`cells[${index}].chart_config ${OVERLAY_VISIBILITY_NOTE}`]
        : []),
    ])
    if (notValidated.length > 0)
      notes.push(
        "The variables listed under variables_not_validated are saved, but were not checked. That needs Read.",
      )
    const canRead = perms.read && resolvePermissions().read
    return {
      content: JSON.stringify({
        ...appliedPayload(out, canRead),
        ...variableNoticeFor(canRead),
        ...readResult(canRead, () => ({
          variable_values: [
            ...sharedReport(
              preparedVariables,
              [...postApplyBasics.values()].flatMap(({ type, value }) =>
                type === "sql" ? [value] : [],
              ),
            ),
            ...preparedVariables.notebook.report,
          ],
        })),
        runs,
        ...(notes.length > 0 ? { notes } : {}),
      }),
    }
  } catch (e) {
    if (e instanceof NotebookStateChangedError) {
      return applyStaleNotebookResult(buffer_id, e.causeKind)
    }
    // Once withBoundNotebook resolved the mutation is durably committed, so an
    // abort during the post-apply read/auto-run must report the state as applied
    // — a generic failure would invite an ambiguous full re-PUT that duplicates
    // the newly added cells.
    if (committed && isAbortError(e)) {
      const canRead = perms.read && resolvePermissions().read
      return {
        content: JSON.stringify({
          ...appliedPayload(committed, canRead),
          ...variableNoticeFor(canRead),
          runs: [],
          state_applied: true,
          post_apply_aborted: true,
        }),
      }
    }
    if (e instanceof NotebookToolError) {
      return {
        is_error: true,
        content: JSON.stringify({
          error_code: e.code,
          message: notebookErrorMessageForAgent(e, perms.read),
          hint: notebookErrorHint(e.code),
        }),
      }
    }
    if (e instanceof Error && e.name === "ApplyNotebookStateError") {
      return {
        is_error: true,
        content: JSON.stringify({
          error_code: "validation",
          message: `VALIDATION_ERROR: ${e.message}`,
          hint: "No state was changed. Fix the request and retry; remember the cells array is the COMPLETE desired list.",
        }),
      }
    }
    if (isAbortError(e)) return abortedResult("notebook state was not applied.")
    const message = e instanceof Error ? e.message : String(e)
    return {
      is_error: true,
      content: toolExecutionErrorForAgent(perms.read, message),
    }
  }
}
