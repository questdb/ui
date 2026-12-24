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
import { changedVariableNames } from "../../scenes/Editor/Notebook/variables/variableChanges"
import {
  sameTimeRange,
  TIME_VARIABLE_NAMES,
  timeRangeToDeclareEntries,
} from "../../scenes/Editor/Notebook/variables/timeRange"
import type { StatusCallback } from "../ai/aiAssistant"
import type { RunCancellation } from "../../scenes/Editor/Notebook/runCancellation"
import { AIOperationStatus } from "../../providers/AIStatusProvider"
import {
  getAgentQuest,
  getBufferActionSeq,
} from "../notebooks/notebookAIBridge"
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
import {
  affectedVariables,
  isValidVariableName,
  findVariable,
  renderDeclareValidationQuery,
  validateVariableShape,
} from "../../scenes/Editor/Notebook/declareUtils"
import { normalizeVariables } from "../../scenes/Editor/Notebook/variables/normalizeVariables"
import { blockingErrors } from "../../scenes/Editor/Notebook/variables/prepareVariables"
import { getNotebookGlobals } from "../../store/notebookGlobals"
import { PROBLEM_MESSAGES } from "../../scenes/Editor/Notebook/variables/variableDrafts"
import { variableToDeclareEntry } from "../../scenes/Editor/Notebook/variables/declareEntries"
import {
  isTimeVariableName,
  isValidTimeRange,
} from "../../scenes/Editor/Notebook/variables/timeRange"
import {
  describeWireVariableError,
  keepsVariableValue,
  resolveVariableWrites,
  type VariableWrite,
} from "./variablesWire"
import {
  referencedDeclareEntries,
  variableReferences,
} from "../../scenes/Editor/Notebook/variables/references"
import type { ToolExecutionContext } from "../ai/shared"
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
  captureReadSeq,
  NotebookStateChangedError,
} from "../notebooks/notebookFreshness"

type ToolResult = { content: string; is_error?: boolean }

const isAbortError = (e: unknown): boolean =>
  e instanceof Error && e.name === "AbortError"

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

// The names of the written variables. The others keep the value they have.
const writtenNames = (
  writes: VariableWrite[],
  saved: NotebookVariable[],
): Set<string> =>
  new Set(
    writes
      .filter(
        (write) => !keepsVariableValue(write, findVariable(saved, write.name)),
      )
      .map(({ name }) => name.toLowerCase()),
  )

// Static checks. They name variables only, never a saved value.
const checkVariableWrites = (
  variables: unknown[],
  saved: NotebookVariable[],
  globals: NotebookVariable[],
  hasTimeRange: boolean,
): ToolResult | null => {
  for (const [idx, raw] of variables.entries()) {
    const problem = describeWireVariableError(raw, saved)
    if (problem) return validationErrorResult(`variables[${idx}] ${problem}.`)
  }
  const writes = variables as VariableWrite[]
  const written = writtenNames(writes, saved)
  const taken = new Set(globals.map(({ name }) => name.toLowerCase()))
  for (const [idx, { name }] of writes.entries()) {
    if (!isValidVariableName(name)) {
      return validationErrorResult(
        `variables[${idx}].name "${name}" is not a valid QuestDB identifier. First char must be a letter, underscore, or non-ASCII Unicode char (U+0080..U+FFFF); remaining chars may also include digits. No leading '@'.`,
      )
    }
    // A variable from before the names were reserved can stay until the
    // notebook gets a time range.
    if (
      isTimeVariableName(name) &&
      (hasTimeRange || !findVariable(saved, name))
    ) {
      return validationErrorResult(
        `variables[${idx}].name "${name}" is reserved for the notebook time range (@timeFrom, @timeTo, @timeFilter). Set time_range instead.`,
      )
    }
    if (taken.has(name.toLowerCase())) {
      return validationErrorResult(
        `Variable ${name}: ${PROBLEM_MESSAGES.duplicateName} Each name may only appear once across the notebook's variables and the globals, ignoring case.`,
      )
    }
    taken.add(name.toLowerCase())
  }
  for (const variable of resolveVariableWrites(writes, saved)) {
    if (!written.has(variable.name.toLowerCase())) continue
    const entry = variableToDeclareEntry(variable, {})
    const shapeError = entry ? validateVariableShape(entry) : null
    if (shapeError) {
      return validationErrorResult(
        `Variable ${variable.name} shape check failed (${shapeError.kind}). Each value must be a single expression with no embedded assignments, top-level commas, or DECLARE syntax. Use parentheses to group expressions if commas are needed.`,
      )
    }
  }
  return null
}

// Without Read, only the written expressions whose dependencies all come from
// the request are checked. The others depend on a kept value, a global or a
// list's values: those never reach the agent's validator, and the reply names
// the variables that were not checked.
const validateWithoutRead = async (
  writes: VariableWrite[],
  saved: NotebookVariable[],
  globals: NotebookVariable[],
  timeRange: TimeRange | undefined,
  validateSql: (sql: string) => Promise<ValidateQueryResult>,
): Promise<ToolResult | { notValidated: string[] }> => {
  const written = writtenNames(writes, saved)
  const next = resolveVariableWrites(writes, saved)
  const isChecked = ({ kind, name }: NotebookVariable) =>
    kind !== "list" && written.has(name.toLowerCase())
  const hidden = affectedVariables(
    [...globals, ...next.filter((variable) => !isChecked(variable))].map(
      ({ name }) => name,
    ),
    next,
  )
  const entries = timeRange ? timeRangeToDeclareEntries(timeRange) : []
  const notValidated: string[] = []
  for (const variable of next.filter(isChecked)) {
    if (hidden.has(variable.name.toLowerCase())) {
      notValidated.push(variable.name)
      continue
    }
    const entry = variableToDeclareEntry(variable, {})
    if (!entry) continue
    const result = await validateSql(
      renderDeclareValidationQuery([
        ...referencedDeclareEntries(entry.value, entries),
        entry,
      ]),
    )
    if ("error" in result) {
      return validationErrorResult(
        `A notebook variable failed QuestDB validation. ${diagnosticForAgent(false, "")}`,
      )
    }
    entries.push(entry)
  }
  return { notValidated }
}

// A list whose values cannot be fetched is saved and reported in
// `variable_values`; so is an expression that only fails because of it.
const invalidWrittenVariable = (
  writes: VariableWrite[],
  saved: NotebookVariable[],
  { global, notebook }: PreparedNotebookVariables,
): { name: string; error: string } | null => {
  const written = writtenNames(writes, saved)
  const failed = new Set(
    [global, notebook]
      .flatMap((prepared) => Object.keys(blockingErrors(prepared)))
      .map((name) => name.toLowerCase()),
  )
  const variable = (notebook.settings.variables ?? []).find(
    (candidate) =>
      candidate.kind !== "list" &&
      written.has(candidate.name.toLowerCase()) &&
      failed.has(candidate.name.toLowerCase()) &&
      ![...variableReferences(candidate)].some((name) => failed.has(name)),
  )
  return variable
    ? { name: variable.name, error: notebook.errors[variable.name] }
    : null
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
): Promise<RunEntry[]> => {
  const settled = await Promise.all(
    resolved.map(async (r): Promise<RunEntry | null> => {
      if (!r.runnable) return null
      try {
        // The runner's barrier classification decides auto-run eligibility —
        // writes are skipped at launch, never pre-checked.
        const result = await withBoundNotebook(
          bufferId,
          (ctrl) =>
            ctrl.runCell(r.cellId, signal, r.value, { kind: "autoRun" }),
          signal,
        )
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
        if (!canRead) return { cellId: r.cellId, ...readNotice(false) }
        const message =
          runErr instanceof Error ? runErr.message : String(runErr)
        return { cellId: r.cellId, success: false, error: message }
      }
    }),
  )
  return settled.filter((outcome): outcome is RunEntry => outcome !== null)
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
  toolContext: ToolExecutionContext | undefined,
  resolvePermissions = () => perms,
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
      variables?: unknown[] | null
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
        show_time_range?: boolean | null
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
  // The MCP freshness gate is checked once before dispatch, but the
  // per-variable/per-cell validation below awaits server round-trips.
  // Pin this request's baseline and re-check before the destructive commit.
  const staleBaseline =
    toolContext?.notebookFreshness?.getReadSeq(buffer_id) ??
    captureReadSeq(buffer_id)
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
    if (c.time_range != null && !isValidTimeRange(c.time_range)) {
      return validationErrorResult(
        `cells[${idx}].time_range must be {from, to} with valid bounds, for example {from: "now-15m", to: "now"}.`,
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
  if (time_range != null && !isValidTimeRange(time_range)) {
    return validationErrorResult(
      'time_range must be {from, to} where each bound is an ISO timestamp or a relative token such as "now-1h" and "now"; pass null to clear it.',
    )
  }
  const timeRange: TimeRange | null | undefined =
    time_range === undefined
      ? undefined
      : isValidTimeRange(time_range)
        ? time_range
        : null
  if (variables != null && !Array.isArray(variables)) {
    return validationErrorResult(
      "variables must be an ordered array of variable objects (or null to preserve).",
    )
  }
  const currentSettings = await withBoundNotebookReadOnly(
    buffer_id,
    (view) => Promise.resolve(view.settings ?? {}),
    signal,
  )
  const settingsAfter = (
    settings: NotebookSettings,
    variableWrites: VariableWrite[] | null,
  ): NotebookSettings => ({
    ...settings,
    ...(variableWrites
      ? {
          variables: resolveVariableWrites(
            variableWrites,
            settings.variables ?? [],
          ),
        }
      : {}),
    ...(timeRange !== undefined ? { timeRange: timeRange ?? undefined } : {}),
  })
  const savedVariables = currentSettings.variables ?? []
  const globals = normalizeVariables((await getNotebookGlobals())?.variables)
  let variableWrites: VariableWrite[] | null = null
  let notValidated: string[] = []
  if (variables) {
    const problem = checkVariableWrites(
      variables,
      savedVariables,
      globals,
      settingsAfter(currentSettings, null).timeRange !== undefined,
    )
    if (problem) return problem
    variableWrites = variables as VariableWrite[]
    if (!perms.read) {
      const result = await validateWithoutRead(
        variableWrites,
        savedVariables,
        globals,
        settingsAfter(currentSettings, null).timeRange,
        validateSql,
      )
      if ("content" in result) return result
      notValidated = result.notValidated
    }
  }
  const variableNotice =
    notValidated.length > 0 ? { variables_not_validated: notValidated } : {}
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
        if (c.show_time_range === true) cell.showTimeRange = true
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
  const nextSettings = settingsAfter(currentSettings, variableWrites)
  const changedNames = changedVariableNames(
    savedVariables,
    nextSettings.variables ?? [],
  )
  const preparedVariables = await prepareNotebookVariables(
    {
      quest: getAgentQuest(),
      signal: signal ?? new AbortController().signal,
      // Without Read, the saved values stay out of the agent's validator.
      validateSql: perms.read ? validateSql : undefined,
      validateAll: true,
      force: new Set(
        [
          ...changedNames,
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
  const invalid =
    perms.read && variableWrites
      ? invalidWrittenVariable(
          variableWrites,
          savedVariables,
          preparedVariables,
        )
      : null
  if (invalid) {
    return validationErrorResult(
      `Variable ${invalid.name} failed QuestDB validation: ${invalid.error}`,
    )
  }
  const requestFor = ({
    cells: existing,
    settings,
  }: ViewParts): ApplyNotebookStateRequest => {
    if (perms.read && !resolvePermissions().read)
      throw new NotebookToolError("validation", diagnosticForAgent(false, ""))
    const byId = new Map(existing.map((cell) => [cell.id, cell]))
    return {
      ...request,
      variables: variableWrites
        ? settingsAfter(settings, variableWrites).variables
        : undefined,
      ...(chart_sync &&
      (chart_sync.crosshair != null || chart_sync.zoom != null)
        ? { chartSync: parseChartSync(chart_sync, settings.chartSync) }
        : {}),
      cells: request.cells.map((cell, index) => {
        const wire = cells[index]
        const live = cell.id ? byId.get(cell.id) : undefined
        // A null type keeps the existing cell kind. Check the original wire
        // fields before applying defaults (including show_time_range:false).
        if (
          (wire.type ?? live?.type) === "markdown" &&
          (wire.time_range != null ||
            wire.time_shift != null ||
            wire.show_time_range != null)
        ) {
          throw new NotebookToolError(
            "validation",
            `cells[${index}] is markdown; time_range, time_shift and show_time_range must be null.`,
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
        if (wire.show_time_range === undefined)
          next.showTimeRange = live?.showTimeRange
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
    return {
      content: JSON.stringify({
        error_code: "aborted",
        message: "ABORTED: notebook state was not applied.",
      }),
      is_error: true,
    }
  }
  if (getBufferActionSeq(buffer_id) !== staleBaseline) {
    return applyStaleNotebookResult(buffer_id)
  }
  let committed: AppliedNotebookState | undefined
  let modeBefore: NotebookMode | undefined
  try {
    committed = await withBoundNotebook(
      buffer_id,
      (ctrl) =>
        ctrl.mutateWithResultStatus(
          (parts, resultStatusOf) => {
            // Controller binding or the buffer queue can yield after the check above.
            if (getBufferActionSeq(buffer_id) !== staleBaseline) {
              throw new NotebookStateChangedError()
            }
            modeBefore = parts.notebookMode
            return {
              ...applyNotebookStateTransition(
                parts,
                requestFor(parts),
                resultStatusOf,
              ),
              preparedVariables,
              clearUndoHistory: true,
            }
          },
          { signal },
        ),
      signal,
    )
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
    const runs = await runAppliedCells(resolved, buffer_id, perms.read, signal)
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
        "The saved variables listed under variables_not_validated depend on preserved values. Checking those expressions requires Read.",
      )
    return {
      content: JSON.stringify({
        ...appliedPayload(out, perms.read && resolvePermissions().read),
        ...variableNotice,
        ...readResult(perms.read && resolvePermissions().read, () => ({
          variable_values: [
            ...preparedVariables.global.report,
            ...preparedVariables.notebook.report,
          ],
        })),
        runs,
        ...(notes.length > 0 ? { notes } : {}),
      }),
    }
  } catch (e) {
    if (e instanceof NotebookStateChangedError) {
      return applyStaleNotebookResult(buffer_id)
    }
    // Once withBoundNotebook resolved the mutation is durably committed, so an
    // abort during the post-apply read/auto-run must report the state as applied
    // — a generic failure would invite an ambiguous full re-PUT that duplicates
    // the newly added cells.
    if (committed && isAbortError(e)) {
      return {
        content: JSON.stringify({
          ...appliedPayload(committed, perms.read && resolvePermissions().read),
          ...variableNotice,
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
    const message = e instanceof Error ? e.message : String(e)
    return {
      is_error: true,
      content: toolExecutionErrorForAgent(perms.read, message),
    }
  }
}
