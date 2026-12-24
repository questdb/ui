import {
  QWP_COLUMN_TYPE,
  QWP_INTERVAL_UNIT,
  type QwpColumnType,
  type QwpDecimalValue,
  type QwpGeohashValue,
  type QwpIntervalValue,
  type QwpLong128Value,
  type QwpLong256Value,
  type QwpResultArrayValue,
  type QwpResultColumnSchema,
  type QwpResultValue,
  type QwpUuidValue,
} from "@questdb/browser-client"
import type { ColumnDefinition, Value } from "../types"

// The console renders the cells `/exec` sends as JSON: LONGs as decimal
// strings, temporal values as ISO-8601 text and NaN as null. QWP delivers the
// typed values instead, so these formatters reproduce `/exec`'s output exactly,
// keeping every consumer of query results unchanged.

/** A cell of a result set, as JSON.parse() returns it from `/exec`. */
export type ExecCell = Value | null | ExecCell[]

export type CellFormatter = (value: QwpResultValue) => ExecCell

/** A result column type this console cannot render from QWP. */
export class QwpUnsupportedColumnError extends Error {
  constructor(readonly column: string) {
    super(`unsupported QWP result column: ${column}`)
    this.name = "QwpUnsupportedColumnError"
  }
}

const ZERO = BigInt(0)
const ONE = BigInt(1)
const SECONDS_PER_DAY = 86_400
const LONG_NULL = BigInt("-9223372036854775808")
const UNITS_PER_SECOND = {
  millis: 1_000,
  micros: 1_000_000,
  nanos: 1_000_000_000,
}
const FRACTION_DIGITS = { millis: 3, micros: 6, nanos: 9 }

export type EpochUnit = keyof typeof UNITS_PER_SECOND

// A QWP version 3 schema names the precision of a DECIMAL column. Version 1
// carries the scale alone, and sends DECIMAL8 to DECIMAL64 as DECIMAL64: there
// the widest precision of each width stands in.
const DECIMAL_PRECISION: Partial<Record<QwpColumnType, number>> = {
  [QWP_COLUMN_TYPE.DECIMAL64]: 18,
  [QWP_COLUMN_TYPE.DECIMAL128]: 38,
  [QWP_COLUMN_TYPE.DECIMAL256]: 76,
}

const TYPE_NAMES: Partial<Record<QwpColumnType, string>> = {
  [QWP_COLUMN_TYPE.BOOLEAN]: "BOOLEAN",
  [QWP_COLUMN_TYPE.BYTE]: "BYTE",
  [QWP_COLUMN_TYPE.SHORT]: "SHORT",
  [QWP_COLUMN_TYPE.CHAR]: "CHAR",
  [QWP_COLUMN_TYPE.INT]: "INT",
  [QWP_COLUMN_TYPE.LONG]: "LONG",
  [QWP_COLUMN_TYPE.FLOAT]: "FLOAT",
  [QWP_COLUMN_TYPE.DOUBLE]: "DOUBLE",
  [QWP_COLUMN_TYPE.SYMBOL]: "SYMBOL",
  [QWP_COLUMN_TYPE.VARCHAR]: "VARCHAR",
  // QWP version 3 only; version 1 sends STRING columns as VARCHAR
  [QWP_COLUMN_TYPE.STRING]: "STRING",
  [QWP_COLUMN_TYPE.TIMESTAMP]: "TIMESTAMP",
  [QWP_COLUMN_TYPE.TIMESTAMP_NANOS]: "TIMESTAMP_NS",
  [QWP_COLUMN_TYPE.DATE]: "DATE",
  [QWP_COLUMN_TYPE.UUID]: "UUID",
  // QWP version 3 only; `/exec` cannot send LONG128 columns
  [QWP_COLUMN_TYPE.LONG128]: "LONG128",
  [QWP_COLUMN_TYPE.LONG256]: "LONG256",
  [QWP_COLUMN_TYPE.BINARY]: "BINARY",
  [QWP_COLUMN_TYPE.IPV4]: "IPv4",
  [QWP_COLUMN_TYPE.INTERVAL]: "INTERVAL",
  // The type of the NULL and NaN literals, which `/exec` reports as STRING.
  [QWP_COLUMN_TYPE.NULL]: "STRING",
}

const BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz"

const pad2 = (value: number) => (value < 10 ? `0${value}` : `${value}`)

// QuestDB's `yyyy`: padded to four digits by the absolute value, so a
// negative year reads `000-1`, and year 0 printed as 1.
const formatYear = (year: number) => {
  const abs = Math.abs(year)
  const padding = abs < 10 ? "000" : abs < 100 ? "00" : abs < 1000 ? "0" : ""
  return `${padding}${year === 0 ? 1 : year}`
}

// Days since 1970-01-01 to a proleptic Gregorian date, as QuestDB counts them
// (Howard Hinnant's civil_from_days). Exact for any day count a 64-bit
// timestamp can produce, which JavaScript's Date range does not cover.
const civilFromDays = (days: number): [number, number, number] => {
  const z = days + 719_468
  const era = Math.floor(z / 146_097)
  const dayOfEra = z - era * 146_097
  const yearOfEra = Math.floor(
    (dayOfEra -
      Math.floor(dayOfEra / 1_460) +
      Math.floor(dayOfEra / 36_524) -
      Math.floor(dayOfEra / 146_096)) /
      365,
  )
  const dayOfYear =
    dayOfEra -
    (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100))
  const shiftedMonth = Math.floor((5 * dayOfYear + 2) / 153)
  const day = dayOfYear - Math.floor((153 * shiftedMonth + 2) / 5) + 1
  const month = shiftedMonth < 10 ? shiftedMonth + 3 : shiftedMonth - 9
  return [yearOfEra + era * 400 + (month <= 2 ? 1 : 0), month, day]
}

const formatDate = (days: number) => {
  const [year, month, day] = civilFromDays(days)
  return `${formatYear(year)}-${pad2(month)}-${pad2(day)}`
}

/**
 * Formats epoch offsets in `unit` as `/exec` prints them:
 * `yyyy-MM-ddTHH:mm:ss.<fraction>Z`. Consecutive values tend to share a day,
 * so the last date is kept.
 */
export const epochFormatter = (unit: EpochUnit) => {
  const unitsPerSecond = UNITS_PER_SECOND[unit]
  const unitsPerDay = unitsPerSecond * SECONDS_PER_DAY
  const bigUnitsPerDay = BigInt(unitsPerDay)
  const fractionDigits = FRACTION_DIGITS[unit]
  let lastDays = Number.NaN
  let lastDate = ""
  return (value: bigint): string => {
    let days: number
    let ofDay: number
    const exact = Number(value)
    if (Number.isSafeInteger(exact)) {
      days = Math.floor(exact / unitsPerDay)
      ofDay = exact - days * unitsPerDay
      // The division may round to the next day.
      if (ofDay < 0) {
        days--
        ofDay += unitsPerDay
      }
    } else {
      let bigDays = value / bigUnitsPerDay
      let bigOfDay = value % bigUnitsPerDay
      if (bigOfDay < ZERO) {
        bigOfDay += bigUnitsPerDay
        bigDays -= ONE
      }
      days = Number(bigDays)
      ofDay = Number(bigOfDay)
    }
    if (days !== lastDays) {
      lastDays = days
      lastDate = formatDate(days)
    }
    const secondOfDay = Math.floor(ofDay / unitsPerSecond)
    const fraction = ofDay - secondOfDay * unitsPerSecond
    return (
      `${lastDate}T${pad2(Math.floor(secondOfDay / 3_600))}` +
      `:${pad2(Math.floor((secondOfDay % 3_600) / 60))}` +
      `:${pad2(secondOfDay % 60)}` +
      `.${fraction.toString().padStart(fractionDigits, "0")}Z`
    )
  }
}

/** `yyyy-MM-ddTHH:mm:ss.<fraction>Z` of an epoch offset, as `/exec` prints it. */
export const formatEpoch = (value: bigint, unit: EpochUnit): string =>
  epochFormatter(unit)(value)

// Interval.toSink(): `(lo, hi)`, each bound quoted and a NULL bound a bare
// null. Timestamp bounds print to the millisecond, whatever their unit.
const intervalFormatter = () => {
  const millis = epochFormatter("millis")
  // The millisecond that holds the value, also before the epoch.
  const timestamp = (unitsPerMilli: bigint) => (value: bigint) => {
    let milli = value / unitsPerMilli
    if (value % unitsPerMilli < ZERO) milli -= ONE
    return millis(milli)
  }
  const micros = timestamp(BigInt(1_000))
  const nanos = timestamp(BigInt(1_000_000))
  const raw = (value: bigint) => value.toString()
  return ({ lo, hi, unit }: QwpIntervalValue): string => {
    const text =
      unit === QWP_INTERVAL_UNIT.RAW
        ? raw
        : unit === QWP_INTERVAL_UNIT.NANOS
          ? nanos
          : micros
    const bound = (value: bigint) =>
      value === LONG_NULL ? "null" : `'${text(value)}'`
    return `(${bound(lo)}, ${bound(hi)})`
  }
}

// The powers of ten a double holds exactly.
const POWERS_OF_TEN = Array.from({ length: 23 }, (_, power) =>
  Number(`1e${power}`),
)

// value × 10^power, rounded once, for a power from -22 to 22.
const timesPowerOfTen = (value: number, power: number) =>
  power >= 0 ? value * POWERS_OF_TEN[power] : value / POWERS_OF_TEN[-power]

// The decimal exponent of a float's magnitude from 1e-14 up to 1e23, the range
// where every power of ten that rounding to 1 to 9 digits multiplies or divides
// by is exact, or undefined outside it. The language leaves the precision of
// Math.log10() to the engine, so it may be one off next to a power of ten. The
// bisection in shortestFloat32() then rounds each probe to one digit more, or
// fewer, and ends on the same value: a float that needs all nine digits has a
// mantissa below 1.7, far from the next power of ten.
const decimalExponent = (magnitude: number): number | undefined => {
  const exponent = Math.floor(Math.log10(magnitude))
  return exponent < -14 || exponent > 22 ? undefined : exponent
}

// `Number(magnitude.toPrecision(digits))`, computed. Up to 10^12, a float's
// magnitude times a power of ten is exact, as its 24 bits times 5^12 fit a
// double, and toPrecision() rounds a tie up; beyond, and divided, it is the
// double nearest the exact product, which rounds to the same digits for every
// float, as a comparison over all of them shows. The digits times the power of
// ten back are the double nearest the decimal, as Number() reads it: one
// rounding of exact operands.
const rounding = (magnitude: number, exponent: number | undefined) =>
  exponent === undefined
    ? (digits: number) => Number(magnitude.toPrecision(digits))
    : (digits: number) => {
        const power = digits - 1 - exponent
        const scaled = timesPowerOfTen(magnitude, power)
        const floor = Math.floor(scaled)
        return timesPowerOfTen(scaled - floor < 0.5 ? floor : floor + 1, -power)
      }

// `/exec` prints a FLOAT as the shortest decimal that reads back as the same
// 32-bit value (Java's Float.toString), so 0.1f arrives as 0.1, not as the
// 0.10000000149011612 its widened double holds.
// A rounding that reads back as the value stays one with more digits, so the
// shortest is found by bisecting the nine digits a float may need. Each
// rounding is computed rather than printed and parsed back, about five times
// faster.
export const shortestFloat32 = (value: number): number => {
  if (value === 0) return value
  const magnitude = Math.abs(value)
  const rounded = rounding(magnitude, decimalExponent(magnitude))
  let low = 1
  let high = 9
  let shortest: number | undefined
  while (low < high) {
    const middle = (low + high) >> 1
    const candidate = rounded(middle)
    if (Math.fround(candidate) === magnitude) {
      high = middle
      shortest = candidate
    } else low = middle + 1
  }
  const result = shortest ?? rounded(9)
  return value < 0 ? -result : result
}

const finiteOrNull = (value: number) => (Number.isFinite(value) ? value : null)

const hexWord = (word: bigint) => BigInt.asUintN(64, word).toString(16)

// Numbers.appendLong256(): the most significant non-zero word without leading
// zeros, padded to whole bytes, then every lower word as 16 digits. Words are
// least significant first.
const formatHexWords = (words: readonly bigint[]): string => {
  let top = words.length - 1
  while (top > 0 && words[top] === ZERO) top--
  let hex = hexWord(words[top])
  if (hex.length % 2 === 1) hex = `0${hex}`
  for (let index = top - 1; index >= 0; index--) {
    hex += hexWord(words[index]).padStart(16, "0")
  }
  return `0x${hex}`
}

export const formatLong256 = ({ words }: QwpLong256Value): string =>
  formatHexWords(words)

// `/exec` cannot send a LONG128, so there is no text of it to match: the
// console shows it in hex, as it shows a LONG256.
export const formatLong128 = ({ low, high }: QwpLong128Value): string =>
  formatHexWords([low, high])

export const formatUuid = ({ low, high }: QwpUuidValue): string => {
  const hi = hexWord(high).padStart(16, "0")
  const lo = hexWord(low).padStart(16, "0")
  return `${hi.slice(0, 8)}-${hi.slice(8, 12)}-${hi.slice(12)}-${lo.slice(0, 4)}-${lo.slice(4)}`
}

export const formatIPv4 = (value: number): string =>
  `${(value >>> 24) & 255}.${(value >>> 16) & 255}.${(value >>> 8) & 255}.${value & 255}`

// A GEOHASH has up to 60 bits, which are formatted as two Numbers, without
// BigInt arithmetic: the low 30 bits, six whole characters, and those above.
const GEOHASH_LOW_BITS = 30
const GEOHASH_LOW_SPAN = 2 ** GEOHASH_LOW_BITS
const BIG_GEOHASH_LOW_BITS = BigInt(GEOHASH_LOW_BITS)

// The low `bitCount` bits of `value`, below 2^31, as base32 characters or bits.
const geohashText = (value: number, bitCount: number, characters: boolean) => {
  if (!characters)
    return (value % 2 ** bitCount).toString(2).padStart(bitCount, "0")
  let text = ""
  for (let shift = bitCount - 5; shift >= 0; shift -= 5) {
    text += BASE32[(value >>> shift) & 31]
  }
  return text
}

// GeoHashes.append(): base32 characters for a precision of whole characters,
// the bits otherwise.
export const formatGeohash = ({ bits, precisionBits }: QwpGeohashValue) => {
  const characters = precisionBits % 5 === 0
  if (precisionBits <= GEOHASH_LOW_BITS)
    return geohashText(Number(bits), precisionBits, characters)
  let high: number
  let low: number
  if (precisionBits <= 53) {
    // A Number holds the value exactly.
    const value = Number(bits)
    high = Math.floor(value / GEOHASH_LOW_SPAN)
    low = value - high * GEOHASH_LOW_SPAN
  } else {
    high = Number(bits >> BIG_GEOHASH_LOW_BITS)
    low = Number(BigInt.asUintN(GEOHASH_LOW_BITS, bits))
  }
  return (
    geohashText(high, precisionBits - GEOHASH_LOW_BITS, characters) +
    geohashText(low, GEOHASH_LOW_BITS, characters)
  )
}

export const formatDecimal = ({ unscaled, scale }: QwpDecimalValue) => {
  const negative = unscaled < ZERO
  const digits = (negative ? -unscaled : unscaled).toString()
  const sign = negative ? "-" : ""
  if (scale <= 0) return `${sign}${digits}`
  const padded = digits.padStart(scale + 1, "0")
  return `${sign}${padded.slice(0, -scale)}.${padded.slice(-scale)}`
}

// ArrayTypeDriver.arrayToJson(): nested arrays, NaN and infinities as null,
// and any empty array as a single `[]`, whatever its dimensions.
const formatArray = (
  { dimensions, values }: QwpResultArrayValue,
  element: (value: number | bigint) => ExecCell,
): ExecCell[] => {
  if (values.length === 0) return []
  let offset = 0
  const level = (dimension: number): ExecCell[] => {
    const length = dimensions[dimension]
    const out = new Array<ExecCell>(length)
    const deepest = dimension === dimensions.length - 1
    for (let index = 0; index < length; index++) {
      out[index] = deepest ? element(values[offset++]) : level(dimension + 1)
    }
    return out
  }
  return level(0)
}

const doubleElement = (value: number | bigint) => finiteOrNull(value as number)

const longElement = (value: number | bigint) =>
  value === LONG_NULL ? null : Number(value)

const nullable =
  <T extends QwpResultValue>(format: (value: T) => ExecCell): CellFormatter =>
  (value) =>
    value === null ? null : format(value as T)

/** Columns whose QWP values are the `/exec` cells, as they are. */
export const sameAsExec: CellFormatter = (value) => value as ExecCell

/** Converts one column's QWP values into the cells `/exec` would send. */
export const cellFormatter = (column: QwpResultColumnSchema): CellFormatter => {
  switch (column.type) {
    case QWP_COLUMN_TYPE.BOOLEAN:
    case QWP_COLUMN_TYPE.BYTE:
    case QWP_COLUMN_TYPE.SHORT:
    case QWP_COLUMN_TYPE.INT:
    case QWP_COLUMN_TYPE.VARCHAR:
    case QWP_COLUMN_TYPE.STRING:
    case QWP_COLUMN_TYPE.SYMBOL:
      return sameAsExec
    case QWP_COLUMN_TYPE.CHAR:
      // The zero char is CHAR's null, and `/exec` sends it as "".
      return (value) =>
        value === null || value === "\u0000" ? "" : (value as string)
    case QWP_COLUMN_TYPE.LONG:
      return nullable<bigint>((value) => value.toString())
    case QWP_COLUMN_TYPE.FLOAT:
      return nullable<number>((value) =>
        Number.isFinite(value) ? shortestFloat32(value) : null,
      )
    case QWP_COLUMN_TYPE.DOUBLE:
      return nullable<number>(finiteOrNull)
    case QWP_COLUMN_TYPE.TIMESTAMP:
      return nullable<bigint>(epochFormatter("micros"))
    case QWP_COLUMN_TYPE.TIMESTAMP_NANOS:
      return nullable<bigint>(epochFormatter("nanos"))
    case QWP_COLUMN_TYPE.DATE:
      return nullable<bigint>(epochFormatter("millis"))
    case QWP_COLUMN_TYPE.UUID:
      return nullable<QwpUuidValue>(formatUuid)
    case QWP_COLUMN_TYPE.LONG128:
      return nullable<QwpLong128Value>(formatLong128)
    case QWP_COLUMN_TYPE.LONG256:
      // A null LONG256 prints as nothing between the quotes.
      return (value) =>
        value === null ? "" : formatLong256(value as QwpLong256Value)
    case QWP_COLUMN_TYPE.GEOHASH:
      return nullable<QwpGeohashValue>(formatGeohash)
    case QWP_COLUMN_TYPE.IPV4:
      return nullable<number>(formatIPv4)
    case QWP_COLUMN_TYPE.DECIMAL64:
    case QWP_COLUMN_TYPE.DECIMAL128:
    case QWP_COLUMN_TYPE.DECIMAL256:
      return nullable<QwpDecimalValue>(formatDecimal)
    case QWP_COLUMN_TYPE.BINARY:
      // `/exec` never sends binary content, only an empty array. QWP queries
      // ask QuestDB to leave the bytes out, so non-null values arrive empty.
      return () => []
    case QWP_COLUMN_TYPE.DOUBLE_ARRAY:
      return nullable<QwpResultArrayValue>((value) =>
        formatArray(value, doubleElement),
      )
    case QWP_COLUMN_TYPE.LONG_ARRAY:
      return nullable<QwpResultArrayValue>((value) =>
        formatArray(value, longElement),
      )
    case QWP_COLUMN_TYPE.INTERVAL:
      return nullable<QwpIntervalValue>(intervalFormatter())
    case QWP_COLUMN_TYPE.NULL:
      // The type of the NULL and NaN literals: every value is NULL.
      return () => null
    default:
      throw new QwpUnsupportedColumnError(column.name)
  }
}

export type QwpColumnShape = QwpResultColumnSchema & {
  scale?: number
  precisionBits?: number
}

/**
 * The `/exec` column definition. An array column takes the dimensions its type
 * declares from a QWP version 3 schema; `arrayDimensions`, the dimension count
 * seen in the column's values, stands in where the schema names none: on a
 * version 1 connection, or for a type that leaves them open.
 */
export const columnDefinition = (
  column: QwpColumnShape,
  arrayDimensions?: number,
): ColumnDefinition => {
  const { name, type } = column
  const fixed = TYPE_NAMES[type]
  if (fixed) return { name, type: fixed }
  switch (type) {
    case QWP_COLUMN_TYPE.GEOHASH: {
      const bits = column.precisionBits ?? 0
      return {
        name,
        type:
          bits > 0 && bits % 5 === 0
            ? `GEOHASH(${bits / 5}c)`
            : `GEOHASH(${bits}b)`,
      }
    }
    case QWP_COLUMN_TYPE.DECIMAL64:
    case QWP_COLUMN_TYPE.DECIMAL128:
    case QWP_COLUMN_TYPE.DECIMAL256:
      return {
        name,
        type: `DECIMAL(${column.precision ?? DECIMAL_PRECISION[type]},${column.scale ?? 0})`,
      }
    case QWP_COLUMN_TYPE.DOUBLE_ARRAY:
    case QWP_COLUMN_TYPE.LONG_ARRAY:
      return {
        name,
        type: "ARRAY",
        // 0 says the type leaves the dimensions open; `/exec` would say -1,
        // which the grid cannot render
        dim: column.dimensionality || (arrayDimensions ?? 1),
        elemType: type === QWP_COLUMN_TYPE.DOUBLE_ARRAY ? "DOUBLE" : "LONG",
      }
    default:
      throw new QwpUnsupportedColumnError(name)
  }
}

const isArrayColumn = (type: QwpColumnType) =>
  type === QWP_COLUMN_TYPE.DOUBLE_ARRAY || type === QWP_COLUMN_TYPE.LONG_ARRAY

/**
 * Whether the column's dimensions come from its values: an array column whose
 * schema names none, as on a QWP version 1 connection, or names 0, for a type
 * that leaves them open.
 */
export const hasDimensionsInValues = (column: QwpResultColumnSchema) =>
  isArrayColumn(column.type) && !column.dimensionality
