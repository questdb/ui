import { findVariable } from "../Notebook/declareUtils"
import {
  Buffer,
  defaultEditorViewState,
  Metric,
  MetricsViewState,
} from "../../../store/buffers"
import {
  MetricType,
  MetricViewMode,
  SampleBy,
  RefreshRate,
} from "../Metrics/utils"
import type {
  CellLayoutItem,
  NotebookSettings,
  NotebookVariable,
  NotebookViewState,
} from "../../../store/notebook"
import { normalizeVariableList } from "../Notebook/variables/normalizeVariables"
import { localizeGlobals } from "../Notebook/variables/inlineGlobals"
import {
  hasExcessTimePrecision,
  isValidTimeRange,
} from "../Notebook/variables/timeRange"
import { isAutoRefresh } from "../Notebook/notebookUtils"
import {
  sanitizeNotebookCell,
  validateNotebookCell,
  type ValidationResult,
} from "../Notebook/notebookCellSanitizer"
import { LINE_NUMBER_HARD_LIMIT } from "./index"
import {
  isNotebookMode,
  MAX_NOTEBOOK_CELLS,
  type NotebookCell,
} from "../../../store/notebook"
import {
  migrateNotebookFormat,
  sanitizeChartSync,
} from "../../../store/notebookFormat"
import {
  DEFAULT_METRIC_COLOR_TOKEN,
  toMetricColorToken,
} from "../Metrics/metricColors"
import { DANGEROUS_KEYS } from "../../../utils/dangerousKeys"

const METRIC_TYPES = Object.values(MetricType)
const METRIC_VIEW_MODES = Object.values(MetricViewMode)
const SAMPLE_BY_VALUES = Object.values(SampleBy)
const REFRESH_RATE_VALUES = Object.values(RefreshRate)

export const DEFAULT_METRIC_COLOR: string = DEFAULT_METRIC_COLOR_TOKEN

const validateMetric = (item: unknown, index: number): ValidationResult => {
  if (typeof item !== "object" || item === null)
    return `metrics[${index}]: must be an object`
  const obj = item as Record<string, unknown>

  if (obj.tableId !== undefined && typeof obj.tableId !== "number")
    return `metrics[${index}].tableId: must be a number`
  if (!METRIC_TYPES.includes(obj.metricType as MetricType))
    return `metrics[${index}].metricType: invalid value "${obj.metricType}"`
  if (typeof obj.position !== "number")
    return `metrics[${index}].position: must be a number`
  if (typeof obj.color !== "string")
    return `metrics[${index}].color: must be a string`
  if (obj.removed !== undefined && typeof obj.removed !== "boolean")
    return `metrics[${index}].removed: must be a boolean`

  return true
}

const validateMetricsViewState = (item: unknown): ValidationResult => {
  if (typeof item !== "object" || item === null)
    return "metricsViewState: must be an object"
  const obj = item as Record<string, unknown>

  if (obj.dateFrom !== undefined && typeof obj.dateFrom !== "string")
    return "metricsViewState.dateFrom: must be a string"
  if (obj.dateTo !== undefined && typeof obj.dateTo !== "string")
    return "metricsViewState.dateTo: must be a string"
  if (
    obj.refreshRate !== undefined &&
    !REFRESH_RATE_VALUES.includes(obj.refreshRate as RefreshRate)
  )
    return `metricsViewState.refreshRate: invalid value ${JSON.stringify(obj.refreshRate)}`
  if (
    obj.sampleBy !== undefined &&
    !SAMPLE_BY_VALUES.includes(obj.sampleBy as SampleBy)
  )
    return `metricsViewState.sampleBy: invalid value ${JSON.stringify(obj.sampleBy)}`
  if (
    obj.viewMode !== undefined &&
    !METRIC_VIEW_MODES.includes(obj.viewMode as MetricViewMode)
  )
    return `metricsViewState.viewMode: invalid value ${JSON.stringify(obj.viewMode)}`
  if (obj.metrics !== undefined) {
    if (!Array.isArray(obj.metrics))
      return "metricsViewState.metrics: must be an array"
    for (let i = 0; i < obj.metrics.length; i++) {
      const result = validateMetric(obj.metrics[i], i)
      if (result !== true) return `metricsViewState.${result}`
    }
  }

  return true
}

const validateNotebookViewState = (item: unknown): ValidationResult => {
  if (typeof item !== "object" || item === null)
    return "notebookViewState: must be an object"
  const obj = item as Record<string, unknown>

  if (!Array.isArray(obj.cells))
    return "notebookViewState.cells: must be an array"
  if (obj.cells.length > MAX_NOTEBOOK_CELLS)
    return `notebookViewState.cells: exceeds cell limit (${obj.cells.length} > ${MAX_NOTEBOOK_CELLS})`
  const settings = obj.settings as Record<string, unknown> | undefined
  if (hasExcessTimePrecision(settings?.timeRange))
    return "notebookViewState.settings.timeRange: use at most six fractional digits"
  const ids = new Set<string>()
  for (let i = 0; i < obj.cells.length; i++) {
    const result = validateNotebookCell(obj.cells[i], i)
    if (result !== true) return `notebookViewState.${result}`
    const id = (obj.cells[i] as Record<string, unknown>).id as string
    if (ids.has(id))
      return `notebookViewState.cells[${i}].id: duplicate "${id}"`
    ids.add(id)
  }

  return true
}

export const validateBufferItem = (item: unknown): ValidationResult => {
  if (typeof item !== "object" || item === null) return "must be an object"
  const obj = item as Record<string, unknown>

  for (const key of Object.keys(obj)) {
    if (DANGEROUS_KEYS.has(key)) {
      return `contains forbidden key "${key}"`
    }
  }

  if (typeof obj.label !== "string") return "label must be a string"
  if (typeof obj.value !== "string") return "value must be a string"
  const lineCount = obj.value.split("\n").length
  if (lineCount > LINE_NUMBER_HARD_LIMIT)
    return `exceeds line limit (line count > ${LINE_NUMBER_HARD_LIMIT})`
  if (typeof obj.position !== "number") return "position must be a number"

  const hasEditorViewState = obj.editorViewState !== undefined
  const hasMetricsViewState = obj.metricsViewState !== undefined
  const hasNotebookViewState = obj.notebookViewState !== undefined
  if (!hasEditorViewState && !hasMetricsViewState && !hasNotebookViewState)
    return "must have editorViewState, metricsViewState, or notebookViewState"

  if (hasMetricsViewState) {
    const result = validateMetricsViewState(obj.metricsViewState)
    if (result !== true) return result
  }

  if (hasNotebookViewState) {
    const result = validateNotebookViewState(obj.notebookViewState)
    if (result !== true) return result
  }

  return true
}

const sanitizeMetric = (item: Record<string, unknown>): Metric => {
  const color =
    typeof item.color === "string"
      ? toMetricColorToken(item.color)
      : DEFAULT_METRIC_COLOR

  const metric: Metric = {
    metricType: item.metricType as MetricType,
    position: item.position as number,
    color,
    removed: (item.removed as boolean) ?? false,
  }
  if (item.tableId !== undefined) {
    metric.tableId = item.tableId as number
  }
  return metric
}

const sanitizeMetricsViewState = (
  item: Record<string, unknown>,
): MetricsViewState => {
  const state: MetricsViewState = {}

  if (item.dateFrom !== undefined) {
    state.dateFrom = item.dateFrom as string
  }
  if (item.dateTo !== undefined) {
    state.dateTo = item.dateTo as string
  }
  if (item.refreshRate !== undefined) {
    state.refreshRate = item.refreshRate as RefreshRate
  }
  if (item.sampleBy !== undefined) {
    state.sampleBy = item.sampleBy as SampleBy
  }
  if (item.viewMode !== undefined) {
    state.viewMode = item.viewMode as MetricViewMode
  }
  if (item.metrics !== undefined && Array.isArray(item.metrics)) {
    state.metrics = item.metrics.map((m) =>
      sanitizeMetric(m as Record<string, unknown>),
    )
  }

  return state
}

type VariableImportNotes = {
  reusedGlobals: string[]
  localizedGlobals: string[]
  // The notebook's own variables that share their name with a global.
  sharedNames: string[]
  dropped: string[]
}

export type VariableImportReport = VariableImportNotes & { label: string }

type ImportedVariables = VariableImportNotes & {
  variables: NotebookVariable[]
}

const hasMatchingGlobal = (
  globals: NotebookVariable[],
  variable: NotebookVariable,
): boolean =>
  globals.some(
    (g) =>
      g.name.toLowerCase() === variable.name.toLowerCase() &&
      g.kind === variable.kind,
  )

export const importNotebookVariables = (
  item: Record<string, unknown>,
  globals: NotebookVariable[],
): ImportedVariables => {
  const exported = normalizeVariableList(
    Array.isArray(item.globals) ? item.globals : [],
  )
  const local = normalizeVariableList(
    Array.isArray(item.variables) ? item.variables : [],
  )
  const reused: string[] = []
  const missing: NotebookVariable[] = []
  for (const variable of exported.variables) {
    if (hasMatchingGlobal(globals, variable)) reused.push(variable.name)
    else missing.push(variable)
  }
  const localized = localizeGlobals(missing, local.variables)
  return {
    variables: [...localized, ...local.variables],
    reusedGlobals: reused,
    localizedGlobals: localized.map((v) => v.name),
    sharedNames: [...localized, ...local.variables]
      .filter((v) => findVariable(globals, v.name))
      .map((v) => v.name),
    dropped: [...exported.dropped, ...local.dropped],
  }
}

const sanitizeNotebookSettings = (
  item: Record<string, unknown>,
  globals: NotebookVariable[],
): {
  settings: NotebookSettings
  variables: VariableImportNotes
} => {
  const settings: NotebookSettings = {}
  if (item.layoutMode === "list" || item.layoutMode === "grid")
    settings.layoutMode = item.layoutMode
  if (item.previewMarkdownFillGrid === true)
    settings.previewMarkdownFillGrid = true
  if (Array.isArray(item.layout)) {
    settings.layout = item.layout.filter((l): l is CellLayoutItem => {
      if (typeof l !== "object" || l === null) return false
      const o = l as Record<string, unknown>
      return (
        typeof o.i === "string" &&
        typeof o.x === "number" &&
        typeof o.y === "number" &&
        typeof o.w === "number" &&
        typeof o.h === "number"
      )
    })
  }
  const { variables, ...report } = importNotebookVariables(item, globals)
  // An empty list is the same as none. With it, the notebook would differ from
  // the one it was exported from, which is then imported again.
  if (variables.length > 0) settings.variables = variables
  if (isValidTimeRange(item.timeRange))
    settings.timeRange = { from: item.timeRange.from, to: item.timeRange.to }
  if (isAutoRefresh(item.autoRefreshDefault))
    settings.autoRefreshDefault = item.autoRefreshDefault
  const chartSync = sanitizeChartSync(item.chartSync)
  if (chartSync) settings.chartSync = chartSync
  return { settings, variables: report }
}

const EMPTY_VARIABLE_REPORT: VariableImportNotes = {
  reusedGlobals: [],
  localizedGlobals: [],
  sharedNames: [],
  dropped: [],
}

const sanitizeNotebookViewState = (
  item: Record<string, unknown>,
  globals: NotebookVariable[],
): {
  state: NotebookViewState
  variables: VariableImportNotes
} => {
  const cells = (item.cells as unknown[]).map((c, i) =>
    sanitizeNotebookCell(c as Record<string, unknown>, i),
  )
  const state: NotebookViewState = { cells }
  if (
    typeof item.maximizedCellId === "string" &&
    cells.some((c) => c.id === item.maximizedCellId)
  )
    state.maximizedCellId = item.maximizedCellId
  // Fullscreen is how one browser showed the notebook; it is not imported.
  if (isNotebookMode(item.notebookMode)) state.notebookMode = item.notebookMode
  let variables = EMPTY_VARIABLE_REPORT
  if (typeof item.settings === "object" && item.settings !== null) {
    const sanitized = sanitizeNotebookSettings(
      item.settings as Record<string, unknown>,
      globals,
    )
    state.settings = sanitized.settings
    variables = sanitized.variables
  }
  if (typeof item.formatVersion === "number")
    state.formatVersion = item.formatVersion
  return { state: migrateNotebookFormat(state).state, variables }
}

export type SanitizedBuffer = {
  buffer: Omit<Buffer, "id">
  variables: VariableImportReport | null
}

const hasVariableNotes = (report: VariableImportNotes) =>
  report.reusedGlobals.length > 0 ||
  report.localizedGlobals.length > 0 ||
  report.sharedNames.length > 0 ||
  report.dropped.length > 0

export const sanitizeBuffer = (
  item: Record<string, unknown>,
  globals: NotebookVariable[],
): SanitizedBuffer => {
  const hasMetricsViewState = item.metricsViewState !== undefined
  const hasNotebookViewState = item.notebookViewState !== undefined

  const sanitized: Omit<Buffer, "id"> = {
    label: item.label as string,
    value: item.value as string,
    position: item.position as number,
  }

  let variables: VariableImportReport | null = null
  if (hasNotebookViewState) {
    const notebook = sanitizeNotebookViewState(
      item.notebookViewState as Record<string, unknown>,
      globals,
    )
    sanitized.notebookViewState = notebook.state
    if (hasVariableNotes(notebook.variables)) {
      variables = { label: sanitized.label, ...notebook.variables }
    }
  } else if (hasMetricsViewState) {
    sanitized.metricsViewState = sanitizeMetricsViewState(
      item.metricsViewState as Record<string, unknown>,
    )
  } else {
    sanitized.editorViewState = defaultEditorViewState
  }

  if (item.archived === true) {
    sanitized.archived = true
  }
  if (typeof item.archivedAt === "number") {
    sanitized.archivedAt = item.archivedAt
  }

  return { buffer: sanitized, variables }
}

export const validateBufferSchema = (data: unknown): ValidationResult => {
  if (!Array.isArray(data)) return "Data must be an array"
  if (data.length === 0) return "File contains no tabs"

  for (let i = 0; i < data.length; i++) {
    const result = validateBufferItem(data[i])
    if (result !== true) return `Item [${i}]: ${result}`
  }

  return true
}

// Canonicalize JSON so reordered settings in a hand-edited export do not
// turn an otherwise identical visual into a new copy.
const canonicalSettings = (_key: string, value: unknown): unknown => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value
  const record = value as Record<string, unknown>
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, record[key]]),
  )
}

// What makes two notebooks the same for import's duplicate check: their
// content, not where panes sit, which cell has focus or what last ran. Every
// field is listed, so a field added to the notebook model has to be placed on
// one side or the other before this compiles.
const CELL_IDENTITY: Record<keyof NotebookCell, boolean> = {
  id: false,
  position: false,
  value: true,
  name: true,
  type: true,
  editorViewState: false,
  result: false,
  topHeight: false,
  bottomHeight: false,
  topResized: false,
  bottomResized: false,
  spotlightEditorRatio: false,
  mode: true,
  chartConfig: true,
  highlightConfig: true,
  autoRefresh: true,
  timeRange: true,
  timeShift: true,
  formats: true,
  interactions: true,
  paneView: false,
  deferInitialDraw: false,
  reserveResultPane: false,
  lastRunStatus: false,
  lastRunError: false,
}

const SETTINGS_IDENTITY: Record<keyof NotebookSettings, boolean> = {
  layoutMode: false,
  layout: false,
  variables: true,
  timeRange: true,
  autoRefreshDefault: true,
  chartSync: true,
  previewMarkdownFillGrid: false,
}

const VIEW_IDENTITY: Record<keyof NotebookViewState, boolean> = {
  formatVersion: false,
  notebookMode: false,
  fullscreen: false,
  cells: true,
  focusedCellId: false,
  maximizedCellId: false,
  settings: true,
}

const pick = <T extends object>(
  value: T,
  policy: Record<keyof T, boolean>,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(value).filter(
      ([key, field]) => policy[key as keyof T] === true && field !== undefined,
    ),
  )

// Both sides of the comparison go through the import sanitizer: an imported
// row is sanitized before keying, a stored one here.
const notebookIdentity = (state: NotebookViewState): unknown => {
  let sanitized = state
  try {
    sanitized = sanitizeNotebookViewState(
      state as unknown as Record<string, unknown>,
      [],
    ).state
  } catch {
    // A stored row the importer would reject keys as it is.
  }
  const settings = sanitized.settings
    ? pick(sanitized.settings, SETTINGS_IDENTITY)
    : {}
  return {
    ...pick(sanitized, VIEW_IDENTITY),
    cells: (sanitized.cells ?? []).map((cell) => pick(cell, CELL_IDENTITY)),
    settings: Object.keys(settings).length > 0 ? settings : undefined,
  }
}

export const createBufferContentKey = (
  buffer: Pick<
    Buffer,
    "label" | "value" | "metricsViewState" | "notebookViewState"
  >,
): string => {
  if (buffer.notebookViewState) {
    return `${buffer.label}|${JSON.stringify(
      notebookIdentity(buffer.notebookViewState),
      canonicalSettings,
    )}`
  }
  const metricsViewState = buffer.metricsViewState
  if (metricsViewState) {
    const { metrics } = metricsViewState
    const normalized = Array.isArray(metrics)
      ? {
          ...metricsViewState,
          metrics: metrics.map((metric) =>
            typeof metric?.color === "string"
              ? { ...metric, color: toMetricColorToken(metric.color) }
              : metric,
          ),
        }
      : metricsViewState
    return `${buffer.label}|${JSON.stringify(normalized)}`
  }
  return `${buffer.label}|${buffer.value}`
}
