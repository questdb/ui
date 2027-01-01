import { columnIndexOf } from "../../../../utils/questdb/columnBindings"
// What a click on a chart mark, a component item or a grid cell selects.
//
// The rule: a click writes the value of column X in the row(s) the clicked
// mark was drawn from. X is the bound column (`click.column`) when set,
// otherwise the column the mark is drawn from (a bar's category, a lane's
// lane column, a level's price…). A mark drawn from several rows writes X
// only when every one of them holds the same value. The value is written as
// a SQL literal typed by that statement's column. With no X, or an X the
// statement does not have, the click writes nothing: never a label, a
// formatted value, a coordinate or a size.
//
// Builders describe each clickable mark with a `Pick`: the statement and rows
// it was drawn from, and the column it is drawn from. `pickLiteral` turns a
// pick into the value a click writes.

const FLOATING = /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i

// The server takes some whole numbers of 20 digits and more for a LONG, which
// overflows into another number. One with an exponent is always a DOUBLE.
const doubleText = (text: string): string =>
  text.replace(/(?<![\d.])\d{20,}/g, (digits) => Number(digits).toExponential())

// The types written without quotes: the text each of them takes, and the
// literal that equals the column. A bare 0.1 is a DOUBLE, which equals no FLOAT
// and which a DECIMAL column refuses. `0.1::float` is a DOUBLE as well. The bits
// of a GEOHASH in quotes would be read as its characters.
const BARE_TYPES: {
  type: RegExp
  text: RegExp
  literal: (text: string) => string
}[] = [
  { type: /^(BYTE|SHORT|INT|LONG)$/, text: /^-?\d+$/, literal: (n) => n },
  { type: /^DOUBLE$/, text: FLOATING, literal: doubleText },
  { type: /^FLOAT$/, text: FLOATING, literal: (n) => `${n}f` },
  { type: /^DECIMAL/, text: /^-?\d+(\.\d+)?$/, literal: (n) => `${n}m` },
  { type: /^GEOHASH\(\d+b\)$/, text: /^[01]+$/, literal: (b) => `##${b}` },
  { type: /^BOOLEAN$/, text: /^(true|false)$/, literal: (b) => b },
]

const bareTypeOf = (type: string | undefined) =>
  type === undefined
    ? undefined
    : BARE_TYPES.find((bare) => bare.type.test(type))

/** Whether the server sent NULL, which for two types is an empty text. */
export const isNullValue = (value: unknown, type?: string): boolean =>
  value === null ||
  value === undefined ||
  (value === "" && (type === "CHAR" || type === "LONG256"))

/** Whether a text is a value of the type, and not just a part of one. */
export const isWholeValue = (text: string, type: string): boolean =>
  !isNullValue(text, type) && (bareTypeOf(type)?.text.test(text) ?? true)

export const isNumericArray = (value: unknown): value is unknown[] =>
  Array.isArray(value) &&
  value.every((element) =>
    Array.isArray(element)
      ? isNumericArray(element)
      : element === null || typeof element === "number",
  )

/**
 * A value as a SQL literal that equals the column it was read from: the one
 * rule for a click and for the values of a list, which a click finds by this
 * text. LONG and DECIMAL values arrive as text, so the column's SQL type, when
 * known, keeps them numbers.
 */
export const sqlLiteral = (
  value: unknown,
  type?: string,
  dim?: number,
): string => {
  // QuestDB sends DOUBLE arrays as nested JSON numbers or null. The cast
  // supplies the dimensions even when the server sends [] for an empty array,
  // and to a NULL, which no array can be compared with otherwise.
  if (type === "ARRAY" && (value === null || isNumericArray(value))) {
    const literal =
      value === null ? "null" : `ARRAY${doubleText(JSON.stringify(value))}`
    const dimensions = dim ?? (value?.length === 0 ? 1 : undefined)
    return dimensions !== undefined &&
      Number.isInteger(dimensions) &&
      dimensions >= 1 &&
      dimensions <= 32
      ? `${literal}::double${"[]".repeat(dimensions)}`
      : literal
  }
  if (isNullValue(value, type)) return "null"
  if (typeof value === "number" && !Number.isFinite(value)) return "null"
  const text = typeof value === "string" ? value : JSON.stringify(value)
  const bare = bareTypeOf(type)
  if (bare?.text.test(text)) return bare.literal(text)
  return typeof value === "number" || typeof value === "boolean"
    ? text
    : `'${text.replace(/'/g, "''")}'`
}

/**
 * A clickable mark's source: the index of its statement among the cell's
 * statements, the indexes of the rows it was drawn from, and the index of the
 * column it is drawn from (what an unbound click selects), when it has one.
 */
export type Pick = { statement: number; rows: number[]; column?: number }

/** A statement's result, as far as a pick reads it. */
export type PickSource = {
  columns: readonly { name: string; type: string; dim?: number }[]
  rows: readonly (readonly unknown[])[]
}

export type PickSources = readonly (PickSource | null | undefined)[]

/** The key a data item carries its pick under. */
export const PICK_KEY = "pick"

/** A pick of `rows` of a statement, drawn from `column` when it is one. */
export const pickOf = (
  statement: number,
  rows: number[],
  column?: number,
): Pick =>
  column === undefined || column < 0
    ? { statement, rows }
    : { statement, rows, column }

/** The pick of a mark drawn from the rows of both. */
export const mergePicks = (
  a: Pick | undefined,
  b: Pick | undefined,
): Pick | undefined => {
  if (!a) return b
  if (!b) return a
  // Marks never merge across statements; such a mark has no single source.
  if (a.statement !== b.statement) return undefined
  return pickOf(
    a.statement,
    [...a.rows, ...b.rows],
    a.column === b.column ? a.column : undefined,
  )
}

const isIndex = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0

/** The pick `value` describes, if it is one. */
export const asPick = (value: unknown): Pick | undefined => {
  if (typeof value !== "object" || value === null) return undefined
  const { statement, rows, column } = value as Record<string, unknown>
  if (!isIndex(statement) || !Array.isArray(rows) || !rows.every(isIndex))
    return undefined
  if (column !== undefined && !isIndex(column)) return undefined
  return pickOf(statement, rows, column)
}

/** A data item with its pick; the item unchanged without one. */
export const withPick = <T extends object>(
  item: T,
  pick: Pick | undefined,
): T => (pick ? { ...item, [PICK_KEY]: pick } : item)

/** The pick a data item carries. */
export const pickOfItem = (item: unknown): Pick | undefined =>
  typeof item === "object" &&
  item !== null &&
  !Array.isArray(item) &&
  Object.hasOwn(item, PICK_KEY)
    ? asPick((item as Record<string, unknown>)[PICK_KEY])
    : undefined

/** Click params, as far as a pick is read from them. */
export type PickParams = {
  data?: unknown
  // A pick the chart worked out for the click (a dataset-bound series'
  // mark, see buildCustomOption's `datasetPick`).
  pick?: unknown
}

/** The pick of a clicked item: the one worked out for it, else its own. */
export const pickOfParams = (params: PickParams): Pick | undefined =>
  asPick(params.pick) ?? pickOfItem(params.data)

/**
 * The SQL literal a click on `pick` writes: column `bound` (else the pick's
 * drawn column) of its rows, typed by its statement's column. Undefined when
 * there is no such column or its rows disagree: the click writes nothing.
 */
export const pickLiteral = (
  pick: Pick | undefined,
  bound: string | undefined,
  statements: PickSources,
): string | undefined => {
  if (!pick || pick.rows.length === 0) return undefined
  const statement = statements[pick.statement]
  if (!statement) return undefined
  const column =
    bound === undefined ? pick.column : columnIndexOf(statement.columns, bound)
  if (column === undefined || column < 0 || column >= statement.columns.length)
    return undefined
  const { type, dim } = statement.columns[column]
  let literal: string | undefined
  for (const index of pick.rows) {
    const row = statement.rows[index]
    if (!row) return undefined
    // Values compare as literals: LONG and DECIMAL text stays exact.
    const next = sqlLiteral(row[column], type, dim)
    if (literal === undefined) literal = next
    else if (literal !== next) return undefined
  }
  return literal
}

/**
 * A problem with a bound click column that none of the statements returns:
 * no click on the cell can write it.
 */
export const boundColumnProblem = (
  bound: string | undefined,
  statements: PickSources,
): string | undefined =>
  bound === undefined ||
  statements.every((s) => !s) ||
  statements.some((s) => s && columnIndexOf(s.columns, bound) >= 0)
    ? undefined
    : `Click column ${JSON.stringify(bound)} not found.`
