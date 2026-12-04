import { parseReference } from "../Notebook/CellChart/chartReferences"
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
  NotebookCell,
  NotebookSettings,
  NotebookVariable,
  NotebookViewState,
} from "../../../store/notebook"
import {
  CHART_TYPES,
  PIE_SHAPES,
  type ChartConfig,
  type QueryChart,
  type ValueAxisConfig,
} from "../Notebook/CellChart/chartTypes"
import { isAutoRefresh } from "../Notebook/notebookUtils"
import {
  clampPaneHeight,
  foldLegacyMaximizedHeights,
  minBottomHeightFor,
  minTopHeightFor,
} from "../Notebook/cellSizing"
import { LINE_NUMBER_HARD_LIMIT } from "./index"
import {
  isCellPaneView,
  MAX_NOTEBOOK_CELLS,
  MAX_CELL_LINES,
  MAX_CELL_NAME_LENGTH,
  exceedsCellLineLimit,
  sanitizeHighlightConfig,
} from "../../../store/notebook"
import {
  migrateNotebookFormat,
  sanitizeChartSync,
  sanitizeCustomChart,
  sanitizeEventColumns,
  sanitizeGridMode,
  sanitizeInteractions,
  sanitizeColumnColors,
  sanitizeQueryCategoryColors,
  sanitizeRoleColors,
  sanitizeVisualConfig,
  isSourceIndex,
} from "../../../store/notebookFormat"
import { sanitizeColumnFormats } from "../../../utils/formats/columnFormat"
import { isHighlightHue } from "../../../components/ResultGrid/highlight/types"
import {
  DEFAULT_METRIC_COLOR_TOKEN,
  toMetricColorToken,
} from "../Metrics/metricColors"

type ValidationResult = true | string

const METRIC_TYPES = Object.values(MetricType)
const METRIC_VIEW_MODES = Object.values(MetricViewMode)
const SAMPLE_BY_VALUES = Object.values(SampleBy)
const REFRESH_RATE_VALUES = Object.values(RefreshRate)

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"])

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

const validateNotebookCell = (
  item: unknown,
  index: number,
): ValidationResult => {
  if (typeof item !== "object" || item === null)
    return `cells[${index}]: must be an object`
  const obj = item as Record<string, unknown>

  if (typeof obj.id !== "string" || obj.id.length === 0)
    return `cells[${index}].id: must be a non-empty string`
  if (typeof obj.value !== "string")
    return `cells[${index}].value: must be a string`
  if (obj.type !== "markdown" && exceedsCellLineLimit(obj.value))
    return `cells[${index}].value: exceeds line limit (line count > ${MAX_CELL_LINES})`
  if (obj.type !== undefined && obj.type !== "sql" && obj.type !== "markdown")
    return `cells[${index}].type: invalid value ${JSON.stringify(obj.type)}`
  if (obj.mode !== undefined && obj.mode !== "run" && obj.mode !== "draw")
    return `cells[${index}].mode: invalid value ${JSON.stringify(obj.mode)}`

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

const sanitizeScatterColumns = (
  value: unknown,
): QueryChart["scatter"] | undefined => {
  if (typeof value !== "object" || value === null) return undefined
  const { size, color } = value as Record<string, unknown>
  const out: NonNullable<QueryChart["scatter"]> = {}
  if (typeof size === "string" && size) out.size = size
  if (typeof color === "string" && color) out.color = color
  return out.size || out.color ? out : undefined
}

const sanitizeValueAxis = (value: unknown): ValueAxisConfig | undefined => {
  if (typeof value !== "object" || value === null) return
  const { name, min, max } = value as Record<string, unknown>
  const axis: ValueAxisConfig = {
    ...(typeof name === "string" && { name }),
    ...(typeof min === "number" && Number.isFinite(min) && { min }),
    ...(typeof max === "number" && Number.isFinite(max) && { max }),
  }
  return Object.keys(axis).length ? axis : undefined
}

const sanitizeChartConfig = (item: unknown): ChartConfig | undefined => {
  if (typeof item !== "object" || item === null) return undefined
  const obj = item as Record<string, unknown>
  // Legacy (pre-`queries`) configs are dropped on load anyway.
  if (!Array.isArray(obj.queries)) return undefined

  const config: ChartConfig = {
    xColumn: typeof obj.xColumn === "string" ? obj.xColumn : null,
    queries: obj.queries.map((q) => {
      if (typeof q !== "object" || q === null) return null
      const query = q as QueryChart
      // An unknown type would reach code that looks it up by name.
      if (!(CHART_TYPES as readonly unknown[]).includes(query.type)) return null
      const events = sanitizeEventColumns(query.events)
      const {
        events: _raw,
        percentStack,
        pieShape,
        scatter,
        colorScale,
        seriesColors,
        categoryColors,
        roleColors,
        ...rest
      } = query
      const next: QueryChart = events ? { ...rest, events } : rest
      if (percentStack === true) next.percentStack = true
      if ((PIE_SHAPES as readonly unknown[]).includes(pieShape))
        next.pieShape = pieShape
      const points = sanitizeScatterColumns(scatter)
      if (points) next.scatter = points
      if (isHighlightHue(colorScale)) next.colorScale = colorScale
      const seriesHues = sanitizeColumnColors(seriesColors)
      if (seriesHues) next.seriesColors = seriesHues
      const categoryHues = sanitizeQueryCategoryColors(categoryColors)
      if (categoryHues) next.categoryColors = categoryHues
      const roleHues = sanitizeRoleColors(roleColors)
      if (roleHues) next.roleColors = roleHues
      return next
    }),
  }
  if (isSourceIndex(obj.singleQuery)) config.singleQuery = obj.singleQuery
  const leftAxis = sanitizeValueAxis(obj.leftAxis)
  const rightAxis = sanitizeValueAxis(obj.rightAxis)
  if (leftAxis) config.leftAxis = leftAxis
  if (rightAxis) config.rightAxis = rightAxis
  if (obj.horizontal === true) config.horizontal = true
  const scatterColorScales = sanitizeColumnColors(obj.scatterColorScales)
  if (scatterColorScales) config.scatterColorScales = scatterColorScales
  if (Array.isArray(obj.references)) {
    const refs = obj.references
      .map(parseReference)
      .filter((r) => typeof r !== "string")
    if (refs.length) config.references = refs
  }
  const visual = sanitizeVisualConfig(obj.visual)
  if (visual) config.visual = visual
  const custom = sanitizeCustomChart(obj.custom)
  if (custom) config.custom = custom
  return config
}

// The same pane floors and ceiling every UI writer enforces, so a hand-authored
// file can't pin an invisible editor or an overlapping pane.
const clampPaneHeights = (cell: NotebookCell): NotebookCell => ({
  ...cell,
  ...(cell.topHeight !== undefined
    ? { topHeight: clampPaneHeight(minTopHeightFor(cell), cell.topHeight) }
    : {}),
  ...(cell.bottomHeight !== undefined
    ? {
        bottomHeight: clampPaneHeight(
          minBottomHeightFor(cell),
          cell.bottomHeight,
        ),
      }
    : {}),
})

// Whitelists notebook content fields; session/display state (results,
// editorViewState) is intentionally dropped so an imported notebook starts
// fresh and malformed payloads can't crash the renderers.
const sanitizeNotebookCell = (
  item: Record<string, unknown>,
  index: number,
): NotebookCell => {
  const cell: NotebookCell = {
    id: item.id as string,
    position: index,
    value: item.value as string,
  }
  // Cell name, with a fallback to the legacy chart title (chartConfig.name),
  // capped to the same length the UI and MCP tools enforce.
  const legacyChartName = (item.chartConfig as { name?: unknown } | undefined)
    ?.name
  const rawName =
    typeof item.name === "string"
      ? item.name
      : typeof legacyChartName === "string"
        ? legacyChartName
        : undefined
  if (rawName !== undefined) cell.name = rawName.slice(0, MAX_CELL_NAME_LENGTH)
  // Whitelist the kind so a hand-crafted import can't smuggle a bogus type
  // (anything other than "markdown" collapses to the SQL default).
  if (item.type === "markdown") cell.type = "markdown"
  // Markdown cells carry no run/draw sub-state — gating it here keeps a
  // hand-crafted import from producing a cell apply_notebook_state rejects.
  const inferredMaximized =
    item.type !== "markdown" &&
    !isCellPaneView(item.paneView) &&
    item.isViewMaximized === true
  if (item.type !== "markdown") {
    if (item.mode === "draw") cell.mode = "draw"
    const chartConfig = sanitizeChartConfig(item.chartConfig)
    if (chartConfig) cell.chartConfig = chartConfig
    const highlightConfig = sanitizeHighlightConfig(item.highlightConfig)
    if (highlightConfig) cell.highlightConfig = highlightConfig
    if (isAutoRefresh(item.autoRefresh)) cell.autoRefresh = item.autoRefresh
    const formats = sanitizeColumnFormats(item.formats)
    if (formats) cell.formats = formats
    const interactions = sanitizeInteractions(item.interactions)
    if (interactions) cell.interactions = interactions
    const gridMode = sanitizeGridMode(item.gridMode)
    if (gridMode) cell.gridMode = gridMode
    cell.paneView = isCellPaneView(item.paneView)
      ? item.paneView
      : inferredMaximized
        ? "result"
        : "editor_result"
  }
  if (typeof item.topHeight === "number" && Number.isFinite(item.topHeight))
    cell.topHeight = item.topHeight
  if (
    typeof item.bottomHeight === "number" &&
    Number.isFinite(item.bottomHeight)
  )
    cell.bottomHeight = item.bottomHeight
  if (typeof item.topResized === "boolean") cell.topResized = item.topResized
  if (typeof item.bottomResized === "boolean")
    cell.bottomResized = item.bottomResized
  if (typeof item.spotlightEditorRatio === "number")
    cell.spotlightEditorRatio = item.spotlightEditorRatio
  // Fold the raw legacy heights before the clamp, as the in-place read does,
  // so an import lands at the same size as opening the notebook.
  return clampPaneHeights(
    inferredMaximized ? foldLegacyMaximizedHeights(cell) : cell,
  )
}

const sanitizeNotebookSettings = (
  item: Record<string, unknown>,
): NotebookSettings => {
  const settings: NotebookSettings = {}
  if (item.layoutMode === "list" || item.layoutMode === "grid")
    settings.layoutMode = item.layoutMode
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
  if (Array.isArray(item.variables)) {
    settings.variables = item.variables.filter((v): v is NotebookVariable => {
      if (typeof v !== "object" || v === null) return false
      const o = v as Record<string, unknown>
      return typeof o.name === "string" && typeof o.value === "string"
    })
  }
  if (isAutoRefresh(item.autoRefreshDefault))
    settings.autoRefreshDefault = item.autoRefreshDefault
  const chartSync = sanitizeChartSync(item.chartSync)
  if (chartSync) settings.chartSync = chartSync
  return settings
}

const sanitizeNotebookViewState = (
  item: Record<string, unknown>,
): NotebookViewState => {
  const cells = (item.cells as unknown[]).map((c, i) =>
    sanitizeNotebookCell(c as Record<string, unknown>, i),
  )
  const state: NotebookViewState = { cells }
  if (
    typeof item.maximizedCellId === "string" &&
    cells.some((c) => c.id === item.maximizedCellId)
  )
    state.maximizedCellId = item.maximizedCellId
  if (typeof item.settings === "object" && item.settings !== null)
    state.settings = sanitizeNotebookSettings(
      item.settings as Record<string, unknown>,
    )
  if (typeof item.formatVersion === "number")
    state.formatVersion = item.formatVersion
  return migrateNotebookFormat(state).state
}

export const sanitizeBuffer = (
  item: Record<string, unknown>,
): Omit<Buffer, "id"> => {
  const hasMetricsViewState = item.metricsViewState !== undefined
  const hasNotebookViewState = item.notebookViewState !== undefined

  const sanitized: Omit<Buffer, "id"> = {
    label: item.label as string,
    value: item.value as string,
    position: item.position as number,
  }

  if (hasNotebookViewState) {
    sanitized.notebookViewState = sanitizeNotebookViewState(
      item.notebookViewState as Record<string, unknown>,
    )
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

  return sanitized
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
  formats: true,
  interactions: true,
  gridMode: true,
  paneView: false,
  lastRunStatus: false,
  lastRunError: false,
}

const SETTINGS_IDENTITY: Record<keyof NotebookSettings, boolean> = {
  layoutMode: false,
  layout: false,
  variables: true,
  autoRefreshDefault: true,
  chartSync: true,
}

const VIEW_IDENTITY: Record<keyof NotebookViewState, boolean> = {
  formatVersion: false,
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
    )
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
