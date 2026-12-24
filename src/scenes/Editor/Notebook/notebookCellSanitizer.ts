import {
  exceedsCellLineLimit,
  isCellPaneView,
  MAX_CELL_LINES,
  MAX_CELL_NAME_LENGTH,
  sanitizeHighlightConfig,
  migrateGridHighlights,
  type NotebookCell,
} from "../../../store/notebook"
import {
  CHART_TYPES,
  PIE_SHAPES,
  type ChartConfig,
  type QueryChart,
  type ValueAxisConfig,
} from "./CellChart/chartTypes"
import {
  sanitizeCustomChart,
  sanitizeEventColumns,
  sanitizeInteractions,
  sanitizeColumnColors,
  sanitizeQueryCategoryColors,
  sanitizeRoleColors,
  sanitizeVisualConfig,
  isSourceIndex,
} from "../../../store/notebookFormat"
import { sanitizeColumnFormats } from "../../../utils/formats/columnFormat"
import { isHighlightHue } from "../../../components/ResultGrid/highlight/types"
import { parseReference } from "./CellChart/chartReferences"
import { isAutoRefresh } from "./notebookUtils"
import { readCellTime } from "./variables/cellTime"
import { hasExcessTimePrecision } from "./variables/timeRange"
import {
  clampPaneHeight,
  foldLegacyMaximizedHeights,
  minBottomHeightFor,
  minTopHeightFor,
} from "./cellSizing"

export type ValidationResult = true | string

export const validateNotebookCell = (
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
  if (obj.type !== "markdown" && hasExcessTimePrecision(obj.timeRange))
    return `cells[${index}].timeRange: use at most six fractional digits`

  return true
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
  if (obj.fitXAxisToData === true) config.fitXAxisToData = true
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
export const sanitizeNotebookCell = (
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
    if (item.reserveResultPane === true) cell.reserveResultPane = true
    const chartConfig = sanitizeChartConfig(item.chartConfig)
    if (chartConfig) cell.chartConfig = chartConfig
    const highlightConfig = migrateGridHighlights(
      item.gridMode,
      sanitizeHighlightConfig(item.highlightConfig),
    )
    if (highlightConfig) cell.highlightConfig = highlightConfig
    if (isAutoRefresh(item.autoRefresh)) cell.autoRefresh = item.autoRefresh
    Object.assign(cell, readCellTime(item, cell.type))
    const formats = sanitizeColumnFormats(item.formats)
    if (formats) cell.formats = formats
    const interactions = sanitizeInteractions(item.interactions)
    if (interactions) cell.interactions = interactions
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
