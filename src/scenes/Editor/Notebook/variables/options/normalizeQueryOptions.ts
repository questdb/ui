import type {
  ListVariable,
  VariableOption,
} from "../../../../../store/notebook"
import type { ColumnDefinition } from "../../../../../utils/questdb/types"
import { isNumericArray, sqlLiteral } from "../../interactions/selection"
import { deriveListOptions } from "../listOptions"
import { filterOptionsWithRegex } from "./regexFilter"

export const MAX_OPTIONS = 10_000

const BARE_TYPES = new Set([
  "BYTE",
  "SHORT",
  "INT",
  "LONG",
  "FLOAT",
  "DOUBLE",
  "BOOLEAN",
])

type QueryValue = boolean | string | number | null | unknown[]

export type QueryRows = {
  columns: ColumnDefinition[]
  rows: QueryValue[][]
  truncated: boolean
}

export type NormalizeQueryOptionsResult =
  | { kind: "ready"; options: VariableOption[]; warnings: string[] }
  | { kind: "error"; error: string }

export const sqlStringLiteral = (value: string): string =>
  `'${value.replace(/'/g, "''")}'`

const labelIndex = (
  columns: ColumnDefinition[],
  name: string | undefined,
): number | null => {
  if (name === undefined) return null
  const index = columns.findIndex((column) => column.name === name)
  return index < 0 ? null : index
}

const cellText = (value: QueryValue): string | null => {
  if (value === null) return null
  return Array.isArray(value) ? JSON.stringify(value) : String(value)
}

export const normalizeQueryOptions = async (
  rows: QueryRows,
  variable: ListVariable & { source: { type: "query" } },
  signal: AbortSignal,
): Promise<NormalizeQueryOptionsResult> => {
  const { columns } = rows
  if (columns.length === 0) return { kind: "ready", options: [], warnings: [] }
  const valueIndex = 0
  const label = labelIndex(columns, variable.source.labelColumn)
  const column = columns[valueIndex]
  const type = column.type.toUpperCase()
  // Regex filtering operates on display text. Keep the original arrays for
  // binding, so dimensions, null elements and nested rows survive selection.
  const arrays = type === "ARRAY" ? new Map<string, unknown[]>() : null
  const literalOf = (value: string): string | undefined => {
    if (arrays) {
      const array = arrays.get(value)
      return array && sqlLiteral(array, type, column.dim)
    }
    if (BARE_TYPES.has(type)) return value
    // As a click writes it: a DECIMAL column takes no text.
    return type.startsWith("DECIMAL")
      ? sqlLiteral(value, type)
      : sqlStringLiteral(value)
  }
  let nulls = 0
  const mapped: VariableOption[] = []
  for (const row of rows.rows) {
    const value = cellText(row[valueIndex])
    if (value === null) {
      nulls += 1
      continue
    }
    if (arrays) {
      const raw = row[valueIndex]
      if (
        !isNumericArray(raw) ||
        (column.elemType && column.elemType !== "DOUBLE")
      )
        return {
          kind: "error",
          error: "Only DOUBLE arrays can be used as list values.",
        }
      arrays.set(value, raw)
    }
    const text = label === null ? null : cellText(row[label])
    mapped.push({ value, label: text ?? value })
  }
  const filtered = await filterOptionsWithRegex(
    mapped,
    variable.source.regex,
    signal,
  )
  if (filtered.kind === "error") return filtered
  const options: VariableOption[] = []
  for (const option of deriveListOptions(variable, filtered.options)) {
    const value = literalOf(option.value)
    if (value === undefined)
      return {
        kind: "error",
        error: "The regex must keep the full array value.",
      }
    options.push({ ...option, value })
  }
  const duplicates = mapped.length - new Set(mapped.map((o) => o.value)).size
  const warnings: string[] = []
  if (rows.truncated) {
    warnings.push(
      "The query result is incomplete. Add DISTINCT, a WHERE filter, or a LIMIT.",
    )
  }
  if (duplicates > 0) {
    warnings.push(
      `${duplicates} duplicate value${duplicates === 1 ? "" : "s"} removed. Add DISTINCT to the query.`,
    )
  }
  if (nulls > 0) {
    warnings.push(`${nulls} null value${nulls === 1 ? "" : "s"} skipped.`)
  }
  return { kind: "ready", options, warnings }
}
