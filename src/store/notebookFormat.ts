import { isValidVariableName } from "../scenes/Editor/Notebook/variableName"
import { normalizeVariables } from "../scenes/Editor/Notebook/variables/normalizeVariables"
import { hasLegacyVariables } from "./notebook"
import type {
  ChartSync,
  CellInteractions,
  NotebookCell,
  NotebookViewState,
} from "./notebook"
import {
  isStatCalculation,
  mappingsFromSeverity,
  hasStateMappings,
  hasVisualBaseColor,
  isUptimeClass,
  storesVisualColorScale,
  SERIES_COLOR_ROLES,
  STATE_SEVERITIES,
  VISUAL_TYPES,
  type CustomChartConfig,
  type StateSeverity,
  type EventColumns,
  type QueryChart,
  type SeriesColor,
  type VisualColumns,
  type VisualConfig,
} from "../scenes/Editor/Notebook/CellChart/chartTypes"
import { isHighlightHue } from "../components/ResultGrid/highlight/types"
import {
  isNodeVisual,
  queryCategoryKey,
  visualCategoryKey,
  type QueryCategoryColor,
  type VisualCategoryColor,
  type VolumeBarColor,
} from "../scenes/Editor/Notebook/CellChart/categoryColors"
import { isHierarchyVisual } from "../scenes/Editor/Notebook/visuals/visualCatalog"
import { isRecord } from "../utils/values"

// The notebook format version, and the steps that bring an older state up to
// it. A state is read through `migrateNotebookFormat` on load and on import;
// the persist path writes the current version.
//
// Version history:
//   1  (no `formatVersion`) everything before dashboards.
//   2  cell formats, interactions and grid modes; chart visuals, custom
//      ECharts options and event queries; chart sync.
//   3  typed variables (`kind`), notebook and cell time ranges.

export const NOTEBOOK_FORMAT_VERSION = 3

type Migration = {
  to: number
  migrate: (state: NotebookViewState) => NotebookViewState
}

const typeVariables = (state: NotebookViewState): NotebookViewState =>
  hasLegacyVariables(state)
    ? {
        ...state,
        settings: {
          ...state.settings,
          variables: normalizeVariables(state.settings?.variables),
        },
      }
    : state

// Each step takes a state at `to - 1` to `to`. Version 2 only adds optional
// fields, so a version 1 state is already valid.
const MIGRATIONS: Migration[] = [
  { to: 2, migrate: (state) => state },
  { to: 3, migrate: typeVariables },
]

// Development builds of version 2 stored notebook chart types (JavaScript
// renderItems) in the settings. The feature was removed before release: a
// state that still carries them loses them on load and on import.
const dropChartTypes = (state: NotebookViewState): NotebookViewState => {
  if (!state.settings || !("chartTypes" in state.settings)) return state
  const settings: Record<string, unknown> = { ...state.settings }
  delete settings.chartTypes
  return { ...state, settings: settings as NotebookViewState["settings"] }
}

// Early dashboard saves may still carry a drag binding. Keep the click
// and any declared variables when opening those notebooks.
const dropDragBindings = (state: NotebookViewState): NotebookViewState => {
  const hasDragBinding = (cell: NotebookCell) =>
    isRecord(cell?.interactions) && Object.hasOwn(cell.interactions, "brush")
  if (!Array.isArray(state.cells) || !state.cells.some(hasDragBinding))
    return state
  return {
    ...state,
    cells: state.cells.map((cell) =>
      hasDragBinding(cell)
        ? { ...cell, interactions: sanitizeInteractions(cell.interactions) }
        : cell,
    ),
  }
}

export type FormatMigration = {
  state: NotebookViewState
  // Written by a newer console: kept as it is, but parts may not show.
  newer: boolean
}

export const migrateNotebookFormat = (
  state: NotebookViewState,
): FormatMigration => {
  const from =
    typeof state.formatVersion === "number" && state.formatVersion >= 1
      ? Math.floor(state.formatVersion)
      : 1
  if (from > NOTEBOOK_FORMAT_VERSION) return { state, newer: true }
  let next = dropDragBindings(dropChartTypes(state))
  for (const step of MIGRATIONS) {
    if (step.to > from) next = step.migrate(next)
  }
  return {
    state:
      next.formatVersion === NOTEBOOK_FORMAT_VERSION
        ? next
        : { ...next, formatVersion: NOTEBOOK_FORMAT_VERSION },
    newer: false,
  }
}

// ── Sanitizers for the version 2 fields, used on import ───────────────────

// These names identify returned SQL columns, not notebook identifiers.
const isColumnName = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0

const ROLE_KEYS: (keyof VisualColumns)[] = [
  "value",
  "label",
  "caption",
  "sparkline",
  "line",
  "open",
  "high",
  "low",
  "close",
  "change",
  "target",
  "time",
  "end",
  "lane",
  "state",
  "from",
  "to",
  "lat",
  "lon",
  "region",
  "group",
  "price",
  "size",
  "buy",
  "sell",
  "text",
]

export const isSourceIndex = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0

export const sanitizeColumnColors = (
  value: unknown,
): SeriesColor[] | undefined => {
  if (!Array.isArray(value)) return undefined
  const scales = new Map<string, SeriesColor>()
  for (const entry of value) {
    if (
      isRecord(entry) &&
      isColumnName(entry.column) &&
      isHighlightHue(entry.color)
    )
      scales.set(entry.column, { column: entry.column, color: entry.color })
  }
  return scales.size ? Array.from(scales.values()) : undefined
}

export const sanitizeRoleColors = (
  value: unknown,
): QueryChart["roleColors"] => {
  if (!isRecord(value)) return
  const colors: NonNullable<QueryChart["roleColors"]> = {}
  for (const role of SERIES_COLOR_ROLES) {
    const hue = value[role]
    if (isHighlightHue(hue)) colors[role] = hue
  }
  return Object.keys(colors).length ? colors : undefined
}

export const sanitizeQueryCategoryColors = (value: unknown) => {
  if (!Array.isArray(value)) return
  const pins = new Map<string, QueryCategoryColor>()
  for (const pin of value) {
    if (
      !isRecord(pin) ||
      !isColumnName(pin.column) ||
      (pin.metric != null && !isColumnName(pin.metric)) ||
      typeof pin.value !== "string" ||
      !isHighlightHue(pin.color)
    )
      continue
    const { column, metric, value, color } = pin
    pins.set(
      JSON.stringify([column, queryCategoryKey(value, metric ?? undefined)]),
      { column, ...(metric != null && { metric }), value, color },
    )
  }
  return pins.size ? [...pins.values()] : undefined
}

export const sanitizeVisualCategoryColors = (
  value: unknown,
  type: VisualConfig["type"],
) => {
  const node = isNodeVisual(type)
  const split = type === "volumeProfile"
  if (!Array.isArray(value) || (!node && !split && !isHierarchyVisual(type)))
    return
  const pins = new Map<string, VisualCategoryColor>()
  for (const pin of value) {
    if (
      !isRecord(pin) ||
      !isSourceIndex(pin.source) ||
      !isColumnName(pin.column) ||
      (node ? !isColumnName(pin.to) : pin.to != null) ||
      (typeof pin.value !== "string" && !(split && pin.value === null)) ||
      !isHighlightHue(pin.color)
    )
      continue
    const entry: VisualCategoryColor = {
      source: pin.source,
      column: pin.column,
      ...(isColumnName(pin.to) && { to: pin.to }),
      value: pin.value,
      color: pin.color,
    }
    pins.set(JSON.stringify([visualCategoryKey(entry), entry.value]), entry)
  }
  return pins.size ? [...pins.values()] : undefined
}

export const sanitizeVolumeBarColors = (value: unknown) => {
  if (!Array.isArray(value)) return
  const colors = new Map<number, VolumeBarColor>()
  for (const entry of value)
    if (
      isRecord(entry) &&
      isSourceIndex(entry.source) &&
      isHighlightHue(entry.color)
    )
      colors.set(entry.source, { source: entry.source, color: entry.color })
  return colors.size ? [...colors.values()] : undefined
}

export const sanitizeVisualConfig = (
  value: unknown,
): VisualConfig | undefined => {
  if (!isRecord(value)) return undefined
  if (!(VISUAL_TYPES as readonly unknown[]).includes(value.type))
    return undefined
  const visual: VisualConfig = { type: value.type as VisualConfig["type"] }
  if (storesVisualColorScale(visual.type) && isHighlightHue(value.colorScale))
    visual.colorScale = value.colorScale
  if (visual.type === "map" && isHighlightHue(value.pointColor))
    visual.pointColor = value.pointColor
  if (hasVisualBaseColor(visual.type) && isHighlightHue(value.baseColor))
    visual.baseColor = value.baseColor
  const pins = sanitizeVisualCategoryColors(value.categoryColors, visual.type)
  if (pins) visual.categoryColors = pins
  if (visual.type === "volumeProfile") {
    const bars = sanitizeVolumeBarColors(value.barColors)
    if (bars) visual.barColors = bars
  }
  if (
    visual.type === "stat" &&
    isRecord(value.statSeries) &&
    isStatCalculation(value.statSeries.calculation)
  ) {
    const { calculation, showSparkline, showChange } = value.statSeries
    visual.statSeries = {
      calculation,
      ...(typeof showSparkline === "boolean" && { showSparkline }),
      ...(typeof showChange === "boolean" && { showChange }),
    }
  }
  if (
    visual.type === "map" &&
    (value.mapMode === "points" || value.mapMode === "countries")
  )
    visual.mapMode = value.mapMode
  if (visual.type === "footprint" && isRecord(value.footprintTrades)) {
    const { barSeconds, buyValue, sellValue, showCandle } =
      value.footprintTrades
    visual.footprintTrades = {
      ...(typeof barSeconds === "number" && { barSeconds }),
      ...(typeof buyValue === "string" && { buyValue }),
      ...(typeof sellValue === "string" && { sellValue }),
      ...(typeof showCandle === "boolean" && { showCandle }),
    }
  }
  if (
    (visual.type === "volumeProfile" || visual.footprintTrades) &&
    typeof value.priceInterval === "number" &&
    Number.isFinite(value.priceInterval) &&
    value.priceInterval > 0
  )
    visual.priceInterval = value.priceInterval
  if (isSourceIndex(value.source)) visual.source = value.source
  if (isRecord(value.book)) {
    const book: NonNullable<VisualConfig["book"]> = {}
    for (const key of ["side", "askValue", "bidValue", "total"] as const) {
      if (isColumnName(value.book[key])) book[key] = value.book[key]
    }
    if (
      !book.total &&
      value.book.mode === "sides" &&
      isColumnName(value.book.askTotal)
    )
      book.total = value.book.askTotal
    const picked: unknown = value.book.fromResult
    if (Array.isArray(picked)) {
      const fromResult = (["askValue", "bidValue"] as const).filter(
        (side) => book[side] !== undefined && picked.includes(side),
      )
      if (fromResult.length) book.fromResult = fromResult
    }
    visual.book = book
  }
  if (isRecord(value.columns)) {
    const columns: VisualColumns = {}
    for (const key of ROLE_KEYS) {
      const column = value.columns[key]
      if (isColumnName(column))
        (columns as Record<string, string>)[key] = column
    }
    if (Array.isArray(value.columns.path)) {
      const path = value.columns.path.filter(isColumnName)
      if (path.length > 0) columns.path = path
    }
    if (Object.keys(columns).length > 0) visual.columns = columns
  }
  if (typeof value.min === "number" && Number.isFinite(value.min))
    visual.min = value.min
  if (typeof value.max === "number" && Number.isFinite(value.max))
    visual.max = value.max
  if (typeof value.animateDigits === "boolean")
    visual.animateDigits = value.animateDigits
  if (hasStateMappings(visual.type) && Array.isArray(value.stateMappings)) {
    const seen = new Set<string>()
    const mappings = value.stateMappings.flatMap((entry) => {
      if (
        !isRecord(entry) ||
        typeof entry.value !== "string" ||
        !entry.value ||
        seen.has(entry.value)
      )
        return []
      seen.add(entry.value)
      return [
        {
          value: entry.value,
          ...(visual.type === "uptime" &&
            isUptimeClass(entry.countsAs) && { countsAs: entry.countsAs }),
          ...(isHighlightHue(entry.color) && { color: entry.color }),
          ...(typeof entry.label === "string" &&
            entry.label && { label: entry.label }),
        },
      ]
    })
    if (mappings.length) visual.stateMappings = mappings
  }
  if (
    hasStateMappings(visual.type) &&
    !Array.isArray(value.stateMappings) &&
    isRecord(value.severity)
  ) {
    const severity = Object.fromEntries(
      Object.entries(value.severity).filter(([, level]) =>
        (STATE_SEVERITIES as readonly unknown[]).includes(level),
      ),
    ) as Record<string, StateSeverity>
    if (Object.keys(severity).length > 0)
      visual.stateMappings = mappingsFromSeverity(severity, visual.type)
  }
  return visual
}

export const sanitizeEventColumns = (
  value: unknown,
): EventColumns | undefined => {
  if (!isRecord(value)) return undefined
  const out: EventColumns = {}
  for (const key of ["time", "end", "label", "tone"] as const) {
    if (isColumnName(value[key])) out[key] = value[key]
  }
  return out
}

export const MAX_OPTION_DEPTH = 32
export const MAX_OPTION_NODES = 20_000

/**
 * A deep copy of a JSON-like option, or undefined when it is not plain data
 * (functions, cycles) or too large. Rendering sanitizes it again.
 */
export const copyPlainOption = (
  value: unknown,
): Record<string, unknown> | undefined => {
  let nodes = 0
  const copy = (node: unknown, depth: number): unknown => {
    if (++nodes > MAX_OPTION_NODES || depth > MAX_OPTION_DEPTH)
      throw new Error("too large")
    if (node === null) return null
    switch (typeof node) {
      case "string":
      case "boolean":
        return node
      case "number":
        return Number.isFinite(node) ? node : null
      case "object":
        if (Array.isArray(node)) return node.map((n) => copy(n, depth + 1))
        return Object.fromEntries(
          Object.entries(node as Record<string, unknown>)
            .filter(
              ([key]) =>
                key !== "__proto__" &&
                key !== "constructor" &&
                key !== "prototype",
            )
            .map(([key, n]) => [key, copy(n, depth + 1)]),
        )
      default:
        throw new Error("not plain data")
    }
  }
  if (!isRecord(value)) return undefined
  try {
    return copy(value, 0) as Record<string, unknown>
  } catch {
    return undefined
  }
}

export const sanitizeCustomChart = (
  value: unknown,
): CustomChartConfig | undefined => {
  if (!isRecord(value)) return undefined
  const option = copyPlainOption(value.option)
  return option ? { option } : undefined
}

/** A variable name as notebooks allow it, at most 64 characters. */
export const isVariableName = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 64 && isValidVariableName(value)

export const sanitizeInteractions = (
  value: unknown,
): CellInteractions | undefined => {
  if (!isRecord(value) || !isRecord(value.click)) return undefined
  const { variable, column } = value.click
  if (!isVariableName(variable)) return undefined
  return { click: { variable, ...(isColumnName(column) ? { column } : {}) } }
}

export const sanitizeChartSync = (value: unknown): ChartSync | undefined => {
  if (!isRecord(value)) return undefined
  const crosshair =
    value.crosshair === "line" || value.crosshair === "tooltip"
      ? value.crosshair
      : "off"
  const zoom = value.zoom === true
  return crosshair === "off" && !zoom ? undefined : { crosshair, zoom }
}
