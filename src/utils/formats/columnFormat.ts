import {
  isPaletteHue,
  paletteColor,
  paletteHues,
  type PaletteHue,
} from "../../theme/chartPalette"
import type { ColorShape } from "../../types/styled"
import {
  asNumeric,
  compareValues,
} from "../../components/ResultGrid/highlight/comparable"
import { isRecord, toFiniteNumber as toNumber } from "../values"

// One way to format and colour a column's values, shared by the result grid,
// charts, stat tiles, gauges, the order book and every other visual. A format
// is keyed by column name on the cell, so the same column looks the same
// wherever the cell shows it.

const LEGACY_TONES = [
  "positive",
  "negative",
  "warning",
  "info",
  "accent",
  "neutral",
  "muted",
  "series1",
  "series2",
  "series3",
  "series4",
  "series5",
  "series6",
  "series7",
  "series8",
] as const

export const TONES = [...paletteHues, ...LEGACY_TONES]

export type Tone = (typeof TONES)[number]

export const isTone = (value: unknown): value is Tone =>
  typeof value === "string" && (TONES as readonly string[]).includes(value)

export const FORMAT_KINDS = [
  "number",
  "percent",
  "price",
  "bytes",
  "duration",
  "text",
] as const

export type FormatKind = (typeof FORMAT_KINDS)[number]

export const CELL_VISUALS = ["bar", "meter", "sparkline"] as const

export type CellVisual = (typeof CELL_VISUALS)[number]

export type Threshold = { value: number; tone: Tone }

export type ColumnFormat = {
  /**
   * number: grouped digits. percent: the value is a fraction (0.05 → 5%).
   * price: fixed decimals, grouped. bytes: KB/MB/GB. duration: milliseconds
   * as ms/s/m/h. text: as returned.
   */
  kind?: FormatKind
  decimals?: number
  /** 1.2K, 3.4M, 5.6B. */
  compact?: boolean
  prefix?: string
  suffix?: string
  /** Ascending: a value at or above `value` takes `tone`. */
  thresholds?: Threshold[]
  /** Fixed tone, or the fallback for thresholds and sign colouring. */
  baseTone?: Tone
  /** Positive values take the positive tone, negative the negative one. */
  signTone?: boolean
  /** How a result grid cell draws the value besides its text. */
  visual?: CellVisual
}

export type ColumnFormats = Record<string, ColumnFormat>

const NUMBER_TYPES = new Set([
  "BYTE",
  "SHORT",
  "INT",
  "LONG",
  "FLOAT",
  "DOUBLE",
  "DECIMAL",
])

/**
 * What a format can do with a column of `type`: format its numbers, draw its
 * arrays as sparklines, or nothing.
 */
export const formatTargetOf = (type: string): "number" | "array" | null => {
  const t = type.toUpperCase()
  // The server reports a decimal with its precision and scale: DECIMAL(18,2).
  if (NUMBER_TYPES.has(t) || t.startsWith("DECIMAL(")) return "number"
  if (t === "ARRAY") return "array"
  return null
}

const DASH = "—"

const groupedCache = new Map<string, Intl.NumberFormat>()

const grouped = (
  min: number,
  max: number,
  compact = false,
  style: "decimal" | "percent" = "decimal",
): Intl.NumberFormat => {
  const key = `${min}:${max}:${compact}:${style}`
  let formatter = groupedCache.get(key)
  if (!formatter) {
    formatter = new Intl.NumberFormat("en-US", {
      minimumFractionDigits: min,
      maximumFractionDigits: max,
      style,
      ...(compact ? { notation: "compact" as const } : {}),
    })
    groupedCache.set(key, formatter)
  }
  return formatter
}

const significantCache = new Map<number, Intl.NumberFormat>()

// A value below one keeps its first significant digits, so a small non-zero
// value never reads as 0.
const significant = (digits: number): Intl.NumberFormat => {
  let formatter = significantCache.get(digits)
  if (!formatter) {
    formatter = new Intl.NumberFormat("en-US", {
      maximumSignificantDigits: digits,
    })
    significantCache.set(digits, formatter)
  }
  return formatter
}

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB", "PB"]

const formatBytes = (n: number, decimals: number | undefined): string => {
  let value = Math.abs(n)
  let unit = 0
  while (value >= 1000 && unit < BYTE_UNITS.length - 1) {
    value /= 1000
    unit++
  }
  const digits = decimals ?? (unit === 0 ? 0 : 1)
  return `${n < 0 ? "-" : ""}${grouped(0, digits).format(value)} ${BYTE_UNITS[unit]}`
}

const formatDuration = (ms: number, decimals: number | undefined): string => {
  const sign = ms < 0 ? "-" : ""
  const abs = Math.abs(ms)
  if (abs < 1)
    return `${sign}${grouped(0, decimals ?? 3).format(abs * 1000)} µs`
  if (abs < 1000) return `${sign}${grouped(0, decimals ?? 1).format(abs)} ms`
  // Each unit is rounded before it is split, so a remainder that rounds up
  // carries into the larger unit (2 m 0 s, not 1 m 60 s).
  if (Number((abs / 1000).toFixed(decimals ?? 2)) < 60)
    return `${sign}${grouped(0, decimals ?? 2).format(abs / 1000)} s`
  const seconds = Math.round(abs / 1000)
  if (seconds < 3600)
    return `${sign}${Math.floor(seconds / 60)} m ${seconds % 60} s`
  const minutes = Math.round(abs / 60_000)
  return `${sign}${Math.floor(minutes / 60)} h ${minutes % 60} m`
}

type DecimalScale = "preserve" | "auto"

const formatNumberBody = (
  n: number,
  format: ColumnFormat,
  exact: bigint | `${number}` | undefined,
  decimalScale: DecimalScale,
): string => {
  const value = exact ?? n
  const kind = format.kind ?? "number"
  switch (kind) {
    case "percent": {
      const digits = format.decimals ?? 2
      return exact === undefined
        ? `${grouped(digits, digits, format.compact).format(n * 100)}%`
        : grouped(digits, digits, format.compact, "percent").format(exact)
    }
    case "price": {
      const digits = format.decimals ?? 2
      return grouped(digits, digits, format.compact).format(value)
    }
    case "bytes":
      return formatBytes(n, format.decimals)
    case "duration":
      return formatDuration(n, format.decimals)
    default: {
      if (format.decimals !== undefined)
        return grouped(format.decimals, format.decimals, format.compact).format(
          value,
        )
      if (format.compact) return grouped(0, 1, true).format(value)
      if (Number.isInteger(n) && typeof exact !== "string")
        return grouped(0, 0).format(value)
      // Decimal text (a DECIMAL column) keeps its scale: 2.00 stays 2.00.
      if (typeof exact === "string" && decimalScale === "preserve") {
        const scale = exact.split(".")[1]?.length ?? 0
        return grouped(scale, scale).format(exact)
      }
      if (Math.abs(n) < 1) return significant(4).format(value)
      return grouped(0, Math.abs(n) >= 100 ? 2 : 4).format(value)
    }
  }
}

const asText = (value: unknown): string => {
  if (typeof value === "string") return value
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  )
    return String(value)
  return JSON.stringify(value) ?? ""
}

const supportsExactDecimal =
  grouped(0, 1).format("9007199254740993.5") === "9,007,199,254,740,993.5"

/** Fixed-point SQL text keeps its scale. A computed floating-point result
 * may supply exact digits but ask for automatic display precision. */
export const formatValue = (
  value: unknown,
  format: ColumnFormat | undefined,
  decimalScale: DecimalScale = "preserve",
): string => {
  if (value === null || value === undefined) return DASH
  const n = format && format.kind !== "text" ? toNumber(value) : null
  if (n === null) return asText(value)
  const f = format as ColumnFormat
  let exact: bigint | `${number}` | undefined
  // QuestDB sends LONG and DECIMAL values as strings. Do not round them to
  // doubles before Intl applies the user's decimal/compact formatting.
  if (typeof value === "bigint") exact = value
  else if (typeof value === "string") {
    if (/^[+-]?\d+$/.test(value) && !Number.isSafeInteger(n))
      exact = BigInt(value)
    else if (/^[+-]?\d+\.\d+$/.test(value)) {
      if (supportsExactDecimal) exact = value as `${number}`
      else if (String(n) !== value)
        return `${f.prefix ?? ""}${value}${f.suffix ?? ""}`
    }
  }
  return `${f.prefix ?? ""}${formatNumberBody(n, f, exact, decimalScale)}${f.suffix ?? ""}`
}

/**
 * True when the format changes how a number reads: a kind, decimals, compact
 * notation, a prefix or a suffix. A format that only colours a column or
 * draws a visual in it leaves the text as the column shows it.
 */
export const formatsNumbers = (format: ColumnFormat | undefined): boolean =>
  format !== undefined &&
  format.kind !== "text" &&
  (format.kind !== undefined ||
    format.decimals !== undefined ||
    format.compact === true ||
    Boolean(format.prefix) ||
    Boolean(format.suffix))

/** The tone applied by the column's colour format. */
export const toneOf = (
  value: unknown,
  format: ColumnFormat | undefined,
): Tone | undefined => {
  if (!format) return undefined
  const n =
    typeof value === "bigint"
      ? value
      : typeof value === "string" || typeof value === "number"
        ? asNumeric(value)
        : null
  if (n === null) return undefined
  if (format.thresholds && format.thresholds.length > 0) {
    let tone: Tone | undefined = format.baseTone
    for (const threshold of format.thresholds) {
      if (compareValues(n, threshold.value) >= 0) tone = threshold.tone
    }
    return tone
  }
  if (format.signTone) {
    const sign = compareValues(n, 0)
    if (sign > 0) return "positive"
    if (sign < 0) return "negative"
  }
  return format.baseTone
}

const SEMANTIC_TOKENS = {
  positive: "chartUp",
  negative: "chartDown",
  warning: "statusWarning",
  info: "statusInfo",
  accent: "contentAccent",
  neutral: "contentPrimary",
  muted: "contentMuted",
} as const satisfies Record<string, keyof ColorShape>

const FORMAT_HUE_ALIASES: Partial<Record<Tone, PaletteHue>> = {
  positive: "green",
  negative: "red",
  warning: "amber",
  info: "blue",
  accent: "pink",
  neutral: "blue",
  muted: "blue",
  series1: "blue",
  series2: "red",
  series3: "amber",
  series4: "purple",
  series5: "olive",
  series6: "pink",
  series7: "green",
  series8: "orange",
}

const isSemanticTone = (tone: Tone): tone is keyof typeof SEMANTIC_TOKENS =>
  Object.hasOwn(SEMANTIC_TOKENS, tone)

export const formatPaletteHue = (tone: unknown): PaletteHue | undefined =>
  isPaletteHue(tone)
    ? tone
    : isTone(tone)
      ? FORMAT_HUE_ALIASES[tone]
      : undefined

/** Custom options also support semantic tokens for meaning and contrast. */
export const toneColor = (tone: Tone, colors: ColorShape): string =>
  isSemanticTone(tone)
    ? colors[SEMANTIC_TOKENS[tone]]
    : paletteColor(colors, formatPaletteHue(tone) ?? "blue")

export const columnToneColor = (tone: Tone, colors: ColorShape): string =>
  paletteColor(colors, formatPaletteHue(tone) ?? "blue")

/**
 * The colour of text drawn in a tone, where it differs from the tone's mark
 * colour: positive and negative marks are too light for text. Undefined for
 * other tones, so each caller keeps its own text default.
 */
export const toneTextColor = (
  tone: Tone | undefined,
  colors: ColorShape,
): string | undefined =>
  tone === "positive"
    ? colors.dataPositive
    : tone === "negative"
      ? colors.dataNegative
      : undefined

// Limits shared by the format editor, the agent tools and the importer, so
// what one accepts the others keep.
export const MAX_FORMAT_AFFIX = 16
export const MAX_FORMAT_DECIMALS = 12

/** A format read from untrusted input (imports), or undefined when unusable. */
export const sanitizeColumnFormat = (
  value: unknown,
): ColumnFormat | undefined => {
  if (!isRecord(value)) return undefined
  const format: ColumnFormat = {}
  if ((FORMAT_KINDS as readonly unknown[]).includes(value.kind))
    format.kind = value.kind as FormatKind
  if (
    typeof value.decimals === "number" &&
    Number.isInteger(value.decimals) &&
    value.decimals >= 0 &&
    value.decimals <= MAX_FORMAT_DECIMALS
  )
    format.decimals = value.decimals
  if (value.compact === true) format.compact = true
  if (typeof value.prefix === "string")
    format.prefix = value.prefix.slice(0, MAX_FORMAT_AFFIX)
  if (typeof value.suffix === "string")
    format.suffix = value.suffix.slice(0, MAX_FORMAT_AFFIX)
  if (Array.isArray(value.thresholds)) {
    const thresholds = value.thresholds
      .filter(
        (t): t is Threshold =>
          isRecord(t) &&
          typeof t.value === "number" &&
          Number.isFinite(t.value) &&
          isTone(t.tone),
      )
      .map((t) => ({ value: t.value, tone: t.tone }))
      .sort((a, b) => a.value - b.value)
    if (thresholds.length > 0) format.thresholds = thresholds
  }
  if (isTone(value.baseTone)) format.baseTone = value.baseTone
  if (value.signTone === true) format.signTone = true
  if ((CELL_VISUALS as readonly unknown[]).includes(value.visual))
    format.visual = value.visual as CellVisual
  return format
}

export const sanitizeColumnFormats = (
  value: unknown,
): ColumnFormats | undefined => {
  if (!isRecord(value)) return undefined
  const entries: [string, ColumnFormat][] = []
  for (const [column, raw] of Object.entries(value)) {
    if (column === "__proto__") continue
    const format = sanitizeColumnFormat(raw)
    if (format) entries.push([column, format])
  }
  // Define column names as own data properties, including "constructor".
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}
