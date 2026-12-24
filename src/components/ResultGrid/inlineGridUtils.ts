import type { ColumnDefinition } from "../../utils/questdb/types"
import {
  formatsNumbers,
  formatTargetOf,
  formatValue,
  type ColumnFormat,
  type ColumnFormats,
} from "../../utils/formats/columnFormat"
import type { MaxColumnWidth, ResultGridRow } from "./types"
import { theme } from "../../theme"
import {
  CELL_FONT_SIZE_PX,
  HEADER_NAME_FONT_SIZE_PX,
  HEADER_NAME_FONT_WEIGHT,
  HEADER_TYPE_FONT_SIZE_PX,
  CELL_PADDING_PX,
  CELL_BORDER_PX,
  HEADER_PADDING_PX,
  HEADER_GAP_PX,
  HEADER_COPY_BUTTON_PX,
  HEADER_BORDER_PX,
  MIN_COLUMN_WIDTH,
  MAX_SAMPLED_WIDTH_PX,
} from "./dimensions"

const WIDE_COLUMN_THRESHOLD_PX = 400

// Rows scroll inside a viewport that is narrower than the measured container
// when the vertical scrollbar renders, so fitting to the full container width
// would leave a permanent horizontal scrollbar.
const SCROLLBAR_ALLOWANCE_PX = 14

const HEADER_CHROME_PX =
  HEADER_PADDING_PX + HEADER_GAP_PX + HEADER_COPY_BUTTON_PX + HEADER_BORDER_PX

const CELL_CHROME_PX = CELL_PADDING_PX + CELL_BORDER_PX

const CELL_FONT = `${CELL_FONT_SIZE_PX}px ${theme.fontMonospace}`
const HEADER_NAME_FONT = `${HEADER_NAME_FONT_WEIGHT} ${HEADER_NAME_FONT_SIZE_PX}px ${theme.font}`
const HEADER_TYPE_FONT = `${HEADER_TYPE_FONT_SIZE_PX}px ${theme.font}`
const TEXT_MEASUREMENT_SAFETY_PX = 4

// No glyph in the cell font is narrower than punctuation, so available width
// over this advance bounds how many chars can fit.
const MIN_CHAR_ADVANCE_PX = 3

// The canvas 2D context is null outside the DOM (the node test runner); there a
// fixed per-char advance keeps sampling deterministic.
const FALLBACK_CHAR_WIDTH_PX = 9.6
let measureContext: CanvasRenderingContext2D | null | undefined
const getMeasureContext = () => {
  if (measureContext === undefined)
    measureContext =
      typeof document === "undefined"
        ? null
        : document.createElement("canvas").getContext("2d")
  return measureContext
}

let lastMeasuredFont = ""
let cellCharAdvances: Float64Array | null | undefined
let asciiCellAdvances: Float64Array | undefined
let truncatedArrayCache = new WeakMap<
  object,
  { columnWidth: number; formatted: string }
>()
let sampledWidthCache = new WeakMap<ResultGridRow[], number[]>()
// A dataset's widths under the formats last measured for it, keyed by those
// formats, so editing or clearing a format re-measures.
let formattedWidthCache = new WeakMap<
  ResultGridRow[],
  { key: string; widths: number[] }
>()

// Safari resolves the canvas font at assignment time, so a face that finishes
// loading afterwards is only picked up once the font is reassigned.
export const invalidateMeasuredFont = (): void => {
  lastMeasuredFont = ""
  cellCharAdvances = undefined
  asciiCellAdvances = undefined
  truncatedArrayCache = new WeakMap()
  sampledWidthCache = new WeakMap()
  formattedWidthCache = new WeakMap()
}

const measureTextWidth = (text: string, font: string): number => {
  const context = getMeasureContext()
  if (!context) return text.length * FALLBACK_CHAR_WIDTH_PX
  if (font !== lastMeasuredFont) {
    context.font = font
    lastMeasuredFont = font
  }
  return context.measureText(text).width
}

// Numeric and timestamp values are made of these glyphs, which fonts don't
// kern, so their width is the sum of per-char advances — no canvas call per
// value. Verified per font against a real measurement; a font that fails the
// check keeps measuring every value.
const FAST_MEASURE_CHARS = "0123456789 .,:;+-eETZ"
const FAST_MEASURE_VALIDATION = "2026-01-02T03:44:55.667788Z, -1234.5e+16"

const buildCellCharAdvances = (): Float64Array | null => {
  if (!getMeasureContext()) return null
  const advances = new Float64Array(128)
  for (const char of FAST_MEASURE_CHARS) {
    advances[char.charCodeAt(0)] = measureTextWidth(char, CELL_FONT)
  }
  let sum = 0
  for (let i = 0; i < FAST_MEASURE_VALIDATION.length; i++) {
    sum += advances[FAST_MEASURE_VALIDATION.charCodeAt(i)]
  }
  const real = measureTextWidth(FAST_MEASURE_VALIDATION, CELL_FONT)
  return Math.abs(sum - real) <= 0.5 ? advances : null
}

// Kerning and ligatures only ever narrow Latin text in this font stack, so the
// per-glyph sum plus a small margin is an upper bound on the rendered width —
// tight enough that same-length values skip the canvas call entirely.
const UPPER_BOUND_MARGIN = 1.02
const FIRST_PRINTABLE_ASCII = 32
const LAST_PRINTABLE_ASCII = 126

const buildAsciiCellAdvances = (): Float64Array => {
  const advances = new Float64Array(128)
  for (let code = FIRST_PRINTABLE_ASCII; code <= LAST_PRINTABLE_ASCII; code++) {
    advances[code] = measureTextWidth(String.fromCharCode(code), CELL_FONT)
  }
  return advances
}

const cellWidthUpperBound = (text: string): number | null => {
  if (asciiCellAdvances === undefined) {
    asciiCellAdvances = buildAsciiCellAdvances()
  }
  let sum = 0
  for (let i = 0; i < text.length; i++) {
    const advance = asciiCellAdvances[text.charCodeAt(i)]
    if (!advance) return null
    sum += advance
  }
  return sum * UPPER_BOUND_MARGIN + CELL_CHROME_PX
}

const fastCellTextWidth = (text: string): number | null => {
  if (cellCharAdvances === undefined) {
    cellCharAdvances = buildCellCharAdvances()
  }
  if (cellCharAdvances === null) return null
  let sum = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    const advance = code < 128 ? cellCharAdvances[code] : 0
    if (advance === 0) return null
    sum += advance
  }
  return sum
}

const LEFT_ALIGNED_TYPES = new Set(["STRING", "SYMBOL", "VARCHAR", "ARRAY"])

const FLOAT_TYPES = new Set(["FLOAT", "DOUBLE"])

const isArrayColumn = (col: ColumnDefinition): boolean => col.type === "ARRAY"

const cellWidth = (text: string): number => {
  const width = fastCellTextWidth(text) ?? measureTextWidth(text, CELL_FONT)
  return Math.max(
    MIN_COLUMN_WIDTH,
    Math.ceil(width) + CELL_CHROME_PX + TEXT_MEASUREMENT_SAFETY_PX,
  )
}

const getArrayString = (value: unknown): string => {
  const json = JSON.stringify(value, (_, val: unknown) => {
    if (typeof val === "number" && Number.isInteger(val)) {
      return val.toString() + ".0"
    }
    return val
  })
  return json.replace(/"/g, "")
}

const wrapArray = (content: string, dim: number): string =>
  `ARRAY${"[".repeat(dim)}${content}${"]".repeat(dim)}`

const arrayContent = (value: unknown, dim: number): string =>
  getArrayString(value).slice(dim, -dim)

const formatArrayFull = (value: unknown, col: ColumnDefinition): string => {
  if (value === null) return "null"
  const dim = col.dim ?? 1
  return wrapArray(arrayContent(value, dim), dim)
}

const fitArrayToWidth = (
  content: string,
  full: string,
  dim: number,
  available: number,
): string => {
  const maxFittingChars = Math.ceil(available / MIN_CHAR_ADVANCE_PX)
  if (
    full.length <= maxFittingChars &&
    measureTextWidth(full, CELL_FONT) <= available
  ) {
    return full
  }

  let lo = 0
  let hi = Math.min(content.length, maxFittingChars)
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    const candidate = wrapArray(`${content.slice(0, mid)}...`, dim)
    if (measureTextWidth(candidate, CELL_FONT) <= available) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  if (lo <= 3) return full
  return wrapArray(`${content.slice(0, lo)}...`, dim)
}

const formatArrayValue = (
  value: unknown,
  col: ColumnDefinition,
  columnWidth?: number,
): string => {
  if (value === null) return "null"
  const dim = col.dim ?? 1

  if (!columnWidth) return wrapArray(arrayContent(value, dim), dim)

  const cacheable = typeof value === "object"
  if (cacheable) {
    const cached = truncatedArrayCache.get(value)
    if (cached && cached.columnWidth === columnWidth) return cached.formatted
  }

  const content = arrayContent(value, dim)
  const full = wrapArray(content, dim)
  const formatted = fitArrayToWidth(
    content,
    full,
    dim,
    columnWidth - CELL_CHROME_PX,
  )
  if (cacheable) {
    truncatedArrayCache.set(value, { columnWidth, formatted })
  }
  return formatted
}

const MAX_MEASURE_CHARS = 2000

// tanstack column ids — also the key contract of persisted column layouts.
export const COLUMN_ID_PREFIX = "col_"
export const columnId = (dataIndex: number) => `${COLUMN_ID_PREFIX}${dataIndex}`

// Rows to measure per column: never more than WIDTH_SAMPLE_ROWS, and fewer as
// results widen so the sampled-cell count stays flat up to ~1000 columns, then
// holds at MIN_WIDTH_SAMPLE_ROWS rows per column.
const WIDTH_SAMPLE_ROWS = 1000
const WIDTH_SAMPLE_CELL_BUDGET = 50000
const MIN_WIDTH_SAMPLE_ROWS = 50

const sampleRowCount = (columnCount: number): number =>
  Math.min(
    WIDTH_SAMPLE_ROWS,
    Math.max(
      MIN_WIDTH_SAMPLE_ROWS,
      Math.floor(WIDTH_SAMPLE_CELL_BUDGET / Math.max(columnCount, 1)),
    ),
  )

// Each column's width from its header and sampled cells. A column with a
// text format is measured as the grid shows it; any other column reuses
// `rawWidths` when given.
const measureColumnWidths = (
  columns: ColumnDefinition[],
  dataset: ResultGridRow[],
  textFormats: (ColumnFormat | undefined)[],
  rawWidths?: number[],
): number[] => {
  const rowBudget = sampleRowCount(columns.length)
  const rows =
    dataset.length > rowBudget ? dataset.slice(0, rowBudget) : dataset

  return columns.map((col, colIdx) => {
    const format = textFormats[colIdx]
    if (!format && rawWidths) return rawWidths[colIdx]
    const isArray = isArrayColumn(col)
    const headerTextPx = Math.max(
      measureTextWidth(col.name, HEADER_NAME_FONT),
      measureTextWidth(formatColumnType(col), HEADER_TYPE_FONT),
    )
    let width = Math.max(
      MIN_COLUMN_WIDTH,
      Math.ceil(headerTextPx) + HEADER_CHROME_PX + TEXT_MEASUREMENT_SAFETY_PX,
    )

    for (const row of rows) {
      const val = row[colIdx]
      const formatted = format
        ? gridCellDisplay(val, col, format).text
        : isArray
          ? formatArrayValue(val, col)
          : formatCellValue(val, col)
      const measured =
        formatted.length > MAX_MEASURE_CHARS
          ? formatted.slice(0, MAX_MEASURE_CHARS)
          : formatted
      const upperBound = cellWidthUpperBound(measured)
      if (upperBound !== null && upperBound <= width) continue
      width = Math.max(width, cellWidth(measured))
      if (width >= MAX_SAMPLED_WIDTH_PX) {
        width = MAX_SAMPLED_WIDTH_PX
        break
      }
    }
    return Math.min(width, MAX_SAMPLED_WIDTH_PX)
  })
}

// Sampling is container-independent so it runs once per result; the
// container-driven cap is applied separately by clampColumnWidths. Results are
// cached per dataset reference, so a placeholder and the grid it swaps into
// measure once between them and a remount never re-measures. Datasets are
// immutable result payloads — a caller mutating one in place would read a
// stale width.
//
// A column whose format rewrites its numbers is sized by the text the grid
// shows. Like GridCell, a format saved under the name of a column it cannot
// format is ignored. Formatted widths are cached per dataset under the formats
// measured, so editing or clearing a format re-measures; a result without a
// text format keeps the raw widths and their cache.
export const sampleColumnWidths = (
  columns: ColumnDefinition[],
  dataset: ResultGridRow[],
  formats?: ColumnFormats,
): number[] => {
  const textFormats = formats
    ? columns.map((col) => {
        const format = formats?.[col.name]
        return formatsNumbers(format) && formatTargetOf(col.type) !== null
          ? format
          : undefined
      })
    : []
  if (!textFormats.some(Boolean)) {
    const cached = sampledWidthCache.get(dataset)
    if (cached) return cached
    const widths = measureColumnWidths(columns, dataset, textFormats)
    sampledWidthCache.set(dataset, widths)
    return widths
  }
  const key = JSON.stringify(textFormats)
  const cached = formattedWidthCache.get(dataset)
  if (cached?.key === key) return cached.widths
  const widths = measureColumnWidths(
    columns,
    dataset,
    textFormats,
    sampledWidthCache.get(dataset),
  )
  formattedWidthCache.set(dataset, { key, widths })
  return widths
}

export const applyMaxColumnWidth = (
  widths: number[],
  maxColumnWidth: MaxColumnWidth,
): number[] => {
  if (maxColumnWidth === "auto") return widths
  if (widths.every((width) => width <= maxColumnWidth)) return widths
  return widths.map((width) => Math.min(width, maxColumnWidth))
}

export const clampColumnWidths = (
  widths: number[],
  containerWidth: number,
): number[] => {
  const available = containerWidth - SCROLLBAR_ALLOWANCE_PX
  const total = widths.reduce((sum, width) => sum + width, 0)
  if (total <= available) return widths

  const wideCount = widths.filter(
    (width) => width > WIDE_COLUMN_THRESHOLD_PX,
  ).length
  if (wideCount === 0) return widths

  const narrowTotal = widths.reduce(
    (sum, width) => (width <= WIDE_COLUMN_THRESHOLD_PX ? sum + width : sum),
    0,
  )
  const wideCap = Math.max(
    WIDE_COLUMN_THRESHOLD_PX,
    (available - narrowTotal) / wideCount,
  )
  return widths.map((width) => Math.min(width, wideCap))
}

export const isLeftAligned = (type: string): boolean =>
  LEFT_ALIGNED_TYPES.has(type.toUpperCase())

export const formatColumnType = (col: ColumnDefinition): string => {
  if (col.type !== "ARRAY") {
    return col.type.toLowerCase()
  }
  const dim = col.dim ?? 1
  const elemType = col.elemType ?? "unknown"
  if (dim > 2) {
    return `ARRAY(${elemType.toUpperCase()},${dim})`
  }
  return elemType.toLowerCase() + "[]".repeat(dim)
}

const isObjectLike = (value: unknown): boolean =>
  value !== null && typeof value === "object"

export const formatCellValue = (
  value: unknown,
  col?: ColumnDefinition,
  columnWidth?: number,
): string => {
  if (value === null) return "null"
  if (value === undefined) return "undefined"
  if (typeof value === "boolean") return value ? "true" : "false"

  if (col && isArrayColumn(col)) {
    return formatArrayValue(value, col, columnWidth)
  }

  if (
    col &&
    typeof value === "number" &&
    FLOAT_TYPES.has(col.type.toUpperCase()) &&
    Number.isInteger(value)
  ) {
    return value.toFixed(1)
  }

  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "bigint") {
    return String(value)
  }
  // Flat primitive arrays outside an array column read comma-joined; arrays
  // containing objects or nested arrays, and plain objects, serialize as JSON
  // rather than "[object Object]".
  if (Array.isArray(value) && !value.some(isObjectLike)) {
    return value.map((item: unknown) => formatCellValue(item)).join(",")
  }
  return JSON.stringify(value) ?? ""
}

export const formatCellValueForCopy = (
  value: unknown,
  col?: ColumnDefinition,
): string => {
  if (value === null) return "null"
  if (value === undefined) return "undefined"

  if (col && isArrayColumn(col)) {
    return formatArrayFull(value, col)
  }

  return formatCellValue(value, col)
}

export const toSingleLineDisplay = (text: string): string =>
  text.replace(/[\r\n]+/g, " ")

export const gridCellDisplay = (
  value: unknown,
  col: ColumnDefinition | undefined,
  format: ColumnFormat | undefined,
  columnWidth?: number,
) => {
  const formatted = formatsNumbers(format) && !Array.isArray(value)
  const text = formatted
    ? formatValue(value, format)
    : formatCellValue(value, col, columnWidth)
  return { text: toSingleLineDisplay(text), formatted }
}
