import { isReservedClick } from "../../scenes/Editor/Notebook/interactions/interactionsToSave"
import { NotebookToolError } from "../notebooks/notebookToolError"
import { READ_DETAILS_WITHHELD, settingChange } from "./agentReadPolicy"
import {
  sanitizeInteractions,
  sanitizeVisualCategoryColors,
  sanitizeVolumeBarColors,
} from "../../store/notebookFormat"
import { isHighlightHue } from "../../components/ResultGrid/highlight/types"
import {
  CELL_VISUALS,
  FORMAT_KINDS,
  MAX_FORMAT_AFFIX,
  MAX_FORMAT_DECIMALS,
  TONES,
  isTone,
  type ColumnFormat,
  type ColumnFormats,
} from "../formats/columnFormat"
import {
  CANDLE_ROLES,
  footprintMappingProblem,
  isStatCalculation,
  mappingsFromSeverity,
  hasStateMappings,
  hasVisualBaseColor,
  isUptimeClass,
  orderBookSidesProblem,
  stateMappingProblem,
  storesVisualColorScale,
  STATE_SEVERITIES,
  VISUAL_TYPES,
  type EventColumns,
  type OrderBookConfig,
  type StateSeverity,
  type VisualColumns,
  type VisualConfig,
} from "../../scenes/Editor/Notebook/CellChart/chartTypes"
import type {
  CellInteractions,
  ChartSync,
  NotebookCell,
  NotebookSettings,
} from "../../store/notebook"
import {
  copyPlainOption,
  isSourceIndex,
  isVariableName,
} from "../../store/notebookFormat"

// Snake-case shapes of the dashboard features on the agent tools, and their
// mapping to and from the notebook's camelCase model. Shared by the per-cell
// tools, apply_notebook_state and get_cell.

export class WireError extends Error {}

const fail = (message: string): never => {
  throw new WireError(message)
}

const hasAggregateCandles = (visual: VisualConfig | undefined) =>
  visual?.type === "footprint" &&
  !visual.footprintTrades &&
  CANDLE_ROLES.some((role) => visual.columns?.[role])

export const footprintCandleAuthoringProblem = (
  next: VisualConfig | undefined,
  saved: VisualConfig | undefined,
) =>
  hasAggregateCandles(next) && !hasAggregateCandles(saved)
    ? "To show candles on a new Footprint, use individual trades and enable show_candle."
    : undefined

// ── Visuals ───────────────────────────────────────────────────────────────

export type VisualColumnsWire = {
  [K in Exclude<keyof VisualColumns, "path">]?: string | null
} & { path?: string[] | null }

export type VisualWire = {
  type: string
  columns?: VisualColumnsWire | null
  min?: number | null
  max?: number | null
  source?: number | null
  order_book?: {
    side?: string | null
    ask_value?: string | null
    bid_value?: string | null
    clear_ask_value?: boolean | null
    clear_bid_value?: boolean | null
    total?: string | null
  } | null
  footprint_trades?: {
    bar_seconds?: number | null
    buy_value?: string | null
    sell_value?: string | null
    show_candle?: boolean | null
  } | null
  price_interval?: number | null
  map_mode?: string | null
  color_scale?: VisualConfig["colorScale"] | null
  point_color?: VisualConfig["pointColor"] | null
  base_color?: VisualConfig["baseColor"] | null
  category_colors?:
    | (Omit<NonNullable<VisualConfig["categoryColors"]>[number], "to"> & {
        to?: string | null
      })[]
    | null
  bar_colors?: VisualConfig["barColors"] | null
  stat_series?: {
    calculation: string
    show_sparkline?: boolean | null
    show_change?: boolean | null
  } | null
  animate_digits?: boolean | null
  buckets?: number | null
  state_mappings?:
    | {
        value: string
        color?: string | null
        label?: string | null
        counts_as?: string | null
      }[]
    | null
  severity?: { state: string; level: string }[] | null
}

export const parseVisual = (
  wire: VisualWire,
  at: string,
  { patch = false } = {},
): VisualConfig => {
  if (!(VISUAL_TYPES as readonly string[]).includes(wire.type))
    fail(`${at}.type must be one of ${VISUAL_TYPES.join(", ")}.`)
  const visual: VisualConfig = { type: wire.type as VisualConfig["type"] }
  if (wire.color_scale != null) {
    if (
      !storesVisualColorScale(visual.type) ||
      !isHighlightHue(wire.color_scale)
    )
      throw new WireError(
        `${at}.color_scale requires Liquidity heatmap or World map and a named color.`,
      )
    visual.colorScale = wire.color_scale
  }
  if (wire.point_color != null) {
    if (visual.type !== "map" || !isHighlightHue(wire.point_color))
      throw new WireError(
        `${at}.point_color requires World map and a named color.`,
      )
    visual.pointColor = wire.point_color
  }
  if (wire.base_color != null) {
    if (!hasVisualBaseColor(visual.type) || !isHighlightHue(wire.base_color))
      throw new WireError(
        `${at}.base_color requires Gauge or Bullet bars and a named color.`,
      )
    visual.baseColor = wire.base_color
  } else if (
    patch &&
    wire.base_color === null &&
    hasVisualBaseColor(visual.type)
  ) {
    // An absent patch field keeps the saved hue; an explicit null clears it.
    visual.baseColor = undefined
  }
  if (wire.category_colors != null) {
    const pins = sanitizeVisualCategoryColors(wire.category_colors, visual.type)
    if (
      !Array.isArray(wire.category_colors) ||
      (pins?.length ?? 0) !== wire.category_colors.length
    )
      fail(
        `${at}.category_colors must give one named hue per category and binding for a hierarchy, node chart or split Volume profile.`,
      )
    visual.categoryColors = pins
  }
  if (wire.bar_colors != null) {
    const bars = sanitizeVolumeBarColors(wire.bar_colors)
    if (
      !Array.isArray(wire.bar_colors) ||
      (bars?.length ?? 0) !== wire.bar_colors.length
    )
      fail(
        `${at}.bar_colors must give one named hue per source for Volume profile bars.`,
      )
    if (visual.type === "volumeProfile") visual.barColors = bars
    else if (bars?.length) fail(`${at}.bar_colors requires a Volume profile.`)
  }
  if (wire.footprint_trades != null) {
    const { bar_seconds, buy_value, sell_value, show_candle } =
      wire.footprint_trades
    if (
      visual.type !== "footprint" ||
      typeof wire.footprint_trades !== "object" ||
      Array.isArray(wire.footprint_trades) ||
      (buy_value != null && typeof buy_value !== "string") ||
      (sell_value != null && typeof sell_value !== "string") ||
      (show_candle != null && typeof show_candle !== "boolean")
    )
      fail(`${at}.footprint_trades requires Footprint trade settings.`)
    visual.footprintTrades = {
      ...(bar_seconds != null && { barSeconds: bar_seconds }),
      ...(buy_value != null && { buyValue: buy_value }),
      ...(sell_value != null && { sellValue: sell_value }),
      ...(show_candle != null && { showCandle: show_candle }),
    }
  }
  if (wire.price_interval != null) {
    if (
      (visual.type !== "volumeProfile" && !visual.footprintTrades) ||
      !Number.isFinite(wire.price_interval) ||
      wire.price_interval <= 0
    )
      fail(
        `${at}.price_interval requires Volume profile or individual Footprint trades and a positive interval.`,
      )
    visual.priceInterval = wire.price_interval
  }
  if (wire.map_mode != null) {
    if (
      visual.type !== "map" ||
      (wire.map_mode !== "countries" && wire.map_mode !== "points")
    )
      throw new WireError(
        `${at}.map_mode requires World map and must be countries or points.`,
      )
    visual.mapMode = wire.map_mode
  }
  if (wire.stat_series) {
    const { calculation, show_change, show_sparkline } = wire.stat_series
    if (visual.type !== "stat" || !isStatCalculation(calculation))
      throw new WireError(
        `${at}.stat_series requires Stat tiles and a valid calculation.`,
      )
    visual.statSeries = {
      calculation,
      ...(typeof show_change === "boolean" && { showChange: show_change }),
      ...(typeof show_sparkline === "boolean" && {
        showSparkline: show_sparkline,
      }),
    }
  }
  if (wire.source != null) {
    if (!isSourceIndex(wire.source))
      fail(`${at}.source must be a statement index (0-based).`)
    visual.source = wire.source
  }
  // The side values are checked once the saved ones an agent was not shown
  // are kept (withSavedBookSides).
  if (wire.order_book) {
    const { side, ask_value, bid_value, total } = wire.order_book
    visual.book = {
      ...(side && { side }),
      ...(ask_value != null && { askValue: ask_value }),
      ...(bid_value != null && { bidValue: bid_value }),
      ...(total && { total }),
    }
  }
  if (wire.columns) {
    const columns: VisualColumns = {}
    for (const [key, value] of Object.entries(wire.columns)) {
      if (value === null || value === undefined) continue
      if (key === "path") {
        if (!Array.isArray(value) || value.some((v) => typeof v !== "string"))
          fail(`${at}.columns.path must be an array of column names.`)
        if ((value as string[]).length > 0) columns.path = value as string[]
      } else if (typeof value === "string" && value.length > 0) {
        ;(columns as Record<string, string>)[key] = value
      }
    }
    if (Object.keys(columns).length > 0) visual.columns = columns
  }
  if (typeof wire.min === "number") visual.min = wire.min
  if (typeof wire.max === "number") visual.max = wire.max
  if (
    typeof wire.min === "number" &&
    typeof wire.max === "number" &&
    wire.min >= wire.max
  )
    fail(`${at}: min must be below max.`)
  if (typeof wire.animate_digits === "boolean")
    visual.animateDigits = wire.animate_digits
  if (wire.state_mappings != null) {
    if (!hasStateMappings(visual.type) || !Array.isArray(wire.state_mappings))
      fail(
        `${at}.state_mappings requires a State timeline or Uptime chart and an array.`,
      )
    const mappings = wire.state_mappings.map((item) => {
      if (
        !item ||
        typeof item.value !== "string" ||
        (item.counts_as != null &&
          (visual.type !== "uptime" || !isUptimeClass(item.counts_as))) ||
        (item.color != null && !isHighlightHue(item.color)) ||
        (item.label != null && typeof item.label !== "string")
      )
        throw new WireError(
          `${at}.state_mappings contains an invalid value, color, label or uptime classification.`,
        )
      return {
        value: item.value,
        ...(item.counts_as && { countsAs: item.counts_as }),
        ...(item.color && { color: item.color }),
        ...(item.label && { label: item.label }),
      }
    })
    const problem = stateMappingProblem(mappings)
    if (problem) fail(`${at}: ${problem}`)
    if (mappings.length) visual.stateMappings = mappings
  }
  if (Array.isArray(wire.severity) && wire.severity.length > 0) {
    const severity = Object.create(null) as Record<string, StateSeverity>
    wire.severity.forEach((item, i) => {
      if (
        typeof item?.state !== "string" ||
        !(STATE_SEVERITIES as readonly string[]).includes(item.level)
      )
        fail(
          `${at}.severity[${i}] needs a state and a level (${STATE_SEVERITIES.join(", ")}).`,
        )
      severity[item.state] = item.level as StateSeverity
    })
    if (hasStateMappings(visual.type) && wire.state_mappings == null)
      visual.stateMappings = mappingsFromSeverity(severity, visual.type)
  }
  const footprintError = footprintMappingProblem(visual)
  if (footprintError) fail(`${at}: ${footprintError}`)
  return visual
}

// ── Order book side values ─────────────────────────────────────────────────

/**
 * Null or omitted sides preserve the saved mapping. Access is checked against
 * the requested operation before validation can depend on a saved side.
 * The native picker and legacy writers can supply result values, so writable
 * snapshots never echo these values as replacements.
 */
export const withSavedBookSides = (
  next: VisualConfig | undefined,
  saved: VisualConfig | undefined,
  wire: VisualWire["order_book"] | undefined,
  canReadResults: boolean,
): { visual: VisualConfig | undefined; problem?: string } => {
  if (next?.type !== "orderBook") return { visual: next }
  const savedBook = saved?.type === "orderBook" ? saved.book : undefined
  if (!next.book && !savedBook) return { visual: next }

  const { ask_value, bid_value, clear_ask_value, clear_bid_value } = wire ?? {}
  if (
    (ask_value != null && clear_ask_value) ||
    (bid_value != null && clear_bid_value)
  ) {
    return {
      visual: next,
      problem: "order_book: Set or clear each side, not both.",
    }
  }
  const ask = settingChange(ask_value, clear_ask_value === true)
  const bid = settingChange(bid_value, clear_bid_value === true)
  const keepBoth = ask.kind === "keep" && bid.kind === "keep"
  if (
    saved?.type === "orderBook" &&
    !keepBoth &&
    (ask.kind === "keep" || bid.kind === "keep") &&
    !canReadResults
  ) {
    return {
      visual: next,
      problem: `order_book: ${READ_DETAILS_WITHHELD} Set or clear both Ask and Bid together to replace the mapping.`,
    }
  }

  const merged: OrderBookConfig = { ...(next.book ?? savedBook) }
  for (const [side, change] of [
    ["askValue", ask],
    ["bidValue", bid],
  ] as const) {
    if (change.kind === "set") merged[side] = change.value
    else if (change.kind === "clear") delete merged[side]
    else if (savedBook?.[side] !== undefined) merged[side] = savedBook[side]
  }
  delete merged.fromResult
  const preservedSources = savedBook?.fromResult?.filter((side) =>
    side === "askValue" ? ask.kind === "keep" : bid.kind === "keep",
  )
  if (preservedSources?.length) merged.fromResult = preservedSources
  const problem = !keepBoth ? orderBookSidesProblem(merged) : undefined
  return {
    visual: { ...next, book: merged },
    ...(problem && { problem: `order_book: ${problem}` }),
  }
}

export const visualToWire = (visual: VisualConfig) => ({
  type: visual.type,
  ...(visual.source !== undefined ? { source: visual.source } : {}),
  ...(visual.book
    ? {
        order_book: {
          side: visual.book.side,
          ask_value: null,
          bid_value: null,
          total: visual.book.total,
        },
      }
    : {}),
  columns: visual.columns ?? null,
  min: visual.min ?? null,
  max: visual.max ?? null,
  ...(visual.footprintTrades && {
    footprint_trades: {
      bar_seconds: visual.footprintTrades.barSeconds ?? null,
      buy_value: visual.footprintTrades.buyValue ?? null,
      sell_value: visual.footprintTrades.sellValue ?? null,
      show_candle: visual.footprintTrades.showCandle ?? null,
    },
  }),
  ...(visual.priceInterval !== undefined && {
    price_interval: visual.priceInterval,
  }),
  ...(visual.mapMode && { map_mode: visual.mapMode }),
  ...(isHighlightHue(visual.colorScale) && { color_scale: visual.colorScale }),
  ...(isHighlightHue(visual.pointColor) && { point_color: visual.pointColor }),
  ...(isHighlightHue(visual.baseColor) && { base_color: visual.baseColor }),
  ...(visual.categoryColors?.length && {
    category_colors: visual.categoryColors.map((pin) => ({
      ...pin,
      to: pin.to ?? null,
    })),
  }),
  ...(visual.barColors?.length && { bar_colors: visual.barColors }),
  ...(visual.statSeries && {
    stat_series: {
      calculation: visual.statSeries.calculation,
      show_sparkline: visual.statSeries.showSparkline ?? null,
      show_change: visual.statSeries.showChange ?? null,
    },
  }),
  animate_digits: visual.animateDigits ?? null,
  ...(visual.stateMappings && {
    state_mappings: visual.stateMappings.map(
      ({ value, color, label, countsAs }) => ({
        value,
        counts_as: countsAs ?? null,
        color: color ?? null,
        label: label ?? null,
      }),
    ),
  }),
})

// ── Custom ECharts options ────────────────────────────────────────────────

export const parseCustomOption = (
  json: string,
  at: string,
): Record<string, unknown> => {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch (e) {
    fail(
      `${at} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
    )
  }
  const option = copyPlainOption(parsed)
  if (!option)
    fail(
      `${at} must be a JSON object (an ECharts option), at most 20,000 values.`,
    )
  return option as Record<string, unknown>
}

// ── Formats ───────────────────────────────────────────────────────────────

export type FormatWire = {
  column: string
  kind?: string | null
  decimals?: number | null
  compact?: boolean | null
  prefix?: string | null
  suffix?: string | null
  thresholds?: { value: number; tone: string }[] | null
  base_tone?: string | null
  sign_tone?: boolean | null
  visual?: string | null
}

export const parseFormats = (wire: FormatWire[], at: string): ColumnFormats => {
  const formats: ColumnFormats = {}
  wire.forEach((f, i) => {
    const here = `${at}[${i}]`
    if (typeof f.column !== "string" || f.column.length === 0)
      fail(`${here}.column is required.`)
    const format: ColumnFormat = {}
    if (f.kind != null) {
      if (!(FORMAT_KINDS as readonly string[]).includes(f.kind))
        fail(`${here}.kind must be one of ${FORMAT_KINDS.join(", ")}.`)
      format.kind = f.kind as ColumnFormat["kind"]
    }
    if (f.decimals != null) {
      if (
        !Number.isInteger(f.decimals) ||
        f.decimals < 0 ||
        f.decimals > MAX_FORMAT_DECIMALS
      )
        fail(
          `${here}.decimals must be an integer from 0 to ${MAX_FORMAT_DECIMALS}.`,
        )
      format.decimals = f.decimals
    }
    if (f.compact) format.compact = true
    if (f.prefix) format.prefix = f.prefix.slice(0, MAX_FORMAT_AFFIX)
    if (f.suffix) format.suffix = f.suffix.slice(0, MAX_FORMAT_AFFIX)
    if (f.thresholds && f.thresholds.length > 0) {
      for (const t of f.thresholds) {
        if (typeof t.value !== "number" || !isTone(t.tone))
          fail(
            `${here}.thresholds: each needs a numeric value and a tone (${TONES.join(", ")}).`,
          )
      }
      format.thresholds = [...f.thresholds]
        .map((t) => ({
          value: t.value,
          tone: t.tone as ColumnFormat["baseTone"] & string,
        }))
        .sort((a, b) => a.value - b.value) as ColumnFormat["thresholds"]
    }
    if (f.base_tone != null) {
      if (!isTone(f.base_tone))
        fail(`${here}.base_tone must be one of ${TONES.join(", ")}.`)
      format.baseTone = f.base_tone as ColumnFormat["baseTone"]
    }
    if (f.sign_tone) format.signTone = true
    if (f.visual != null) {
      if (!(CELL_VISUALS as readonly string[]).includes(f.visual))
        fail(`${here}.visual must be one of ${CELL_VISUALS.join(", ")}.`)
      format.visual = f.visual as ColumnFormat["visual"]
    }
    formats[f.column] = format
  })
  return formats
}

export const formatsToWire = (formats: ColumnFormats): FormatWire[] =>
  Object.entries(formats).map(([column, f]) => ({
    column,
    kind: f.kind ?? null,
    decimals: f.decimals ?? null,
    compact: f.compact ?? null,
    prefix: f.prefix ?? null,
    suffix: f.suffix ?? null,
    thresholds: f.thresholds ?? null,
    base_tone: f.baseTone ?? null,
    sign_tone: f.signTone ?? null,
    visual: f.visual ?? null,
  }))

// ── Interactions and grid mode ────────────────────────────────────────────

export type InteractionsWire = {
  click?: { variable: string; column?: string | null } | null
}

export const parseInteractions = (
  wire: InteractionsWire,
  at: string,
): CellInteractions | undefined => {
  if (!wire.click) return undefined
  const variable = wire.click.variable.replace(/^@/, "")
  if (!isVariableName(variable))
    fail(`${at}.click.variable must be a variable name (letters, digits, _).`)
  const { column } = wire.click
  return { click: { variable, ...(column ? { column } : {}) } }
}

// Check the binding in the transition, against the cell and locals being saved.
export const assertClickTarget = (
  interactions: CellInteractions | null | undefined,
  saved: CellInteractions | undefined,
  settings: NotebookSettings,
  at: string,
  before = settings,
) => {
  const click = interactions?.click
  if (click && isReservedClick(click, saved, settings, before))
    throw new NotebookToolError(
      "validation",
      `${at}.click.variable "${click.variable}" is declared by the notebook time range. A click cannot set it.`,
    )
}

export const interactionsToWire = (i: CellInteractions) => ({
  click: i.click
    ? { variable: i.click.variable, column: i.click.column ?? null }
    : null,
})

// ── Event queries ─────────────────────────────────────────────────────────

export type EventsWire = {
  time?: string | null
  end?: string | null
  label?: string | null
  tone?: string | null
}

export const parseEvents = (wire: EventsWire): EventColumns => {
  const out: EventColumns = {}
  for (const key of ["time", "end", "label", "tone"] as const) {
    const value = wire[key]
    if (typeof value === "string" && value.length > 0) out[key] = value
  }
  return out
}

// ── Chart sync ─────────────────────────────────────────────────────────────

export const parseChartSync = (
  wire: { crosshair?: string | null; zoom?: boolean | null },
  saved?: ChartSync,
): ChartSync => {
  const crosshair = wire.crosshair ?? saved?.crosshair
  return {
    crosshair:
      crosshair === "line" || crosshair === "tooltip" ? crosshair : "off",
    zoom: wire.zoom ?? saved?.zoom ?? false,
  }
}

/** The dashboard fields of a cell, for get_cell and the notebook snapshot. */
export const cellDashboardWire = (cell: NotebookCell) => {
  const out: Record<string, unknown> = {}
  if (cell.formats) out.formats = formatsToWire(cell.formats)
  const interactions = sanitizeInteractions(cell.interactions)
  if (interactions) out.interactions = interactionsToWire(interactions)
  return out
}
