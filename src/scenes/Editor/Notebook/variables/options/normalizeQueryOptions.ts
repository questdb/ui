import type {
  ListVariable,
  VariableOption,
} from "../../../../../store/notebook"
import type { ColumnDefinition } from "../../../../../utils/questdb/types"
import {
  isNullValue,
  isNumericArray,
  isWholeValue,
  sqlLiteral,
} from "../../interactions/selection"
import { categoryLabel } from "../../CellChart/categories"
import { deriveListOptions } from "../listOptions"
import { filterOptionsWithRegex } from "./regexFilter"

export const MAX_OPTIONS = 10_000

type QueryValue = boolean | string | number | null | unknown[]

export type QueryRows = {
  columns: ColumnDefinition[]
  rows: QueryValue[][]
  truncated: boolean
}

export type NormalizeQueryOptionsResult =
  | {
      kind: "ready"
      options: VariableOption[]
      warnings: string[]
      // The rows left out because their value is NULL.
      skippedNulls: number
    }
  | { kind: "error"; error: string }

const labelIndex = (
  columns: ColumnDefinition[],
  name: string | undefined,
): number | null => {
  if (name === undefined) return null
  const index = columns.findIndex((column) => column.name === name)
  return index < 0 ? null : index
}

export const cellText = (value: QueryValue): string | null => {
  if (value === null) return null
  return Array.isArray(value) ? JSON.stringify(value) : String(value)
}

export const normalizeQueryOptions = async (
  rows: QueryRows,
  variable: ListVariable & { source: { type: "query" } },
  signal: AbortSignal,
): Promise<NormalizeQueryOptionsResult> => {
  const { columns } = rows
  if (columns.length === 0)
    return { kind: "ready", options: [], warnings: [], skippedNulls: 0 }
  const valueIndex = 0
  const label = labelIndex(columns, variable.source.labelColumn)
  const column = columns[valueIndex]
  const { type } = column
  // Regex filtering operates on display text. Keep the original arrays for
  // binding, so dimensions, null elements and nested rows survive selection.
  const arrays = type === "ARRAY" ? new Map<string, unknown[]>() : null
  const literalOf = (value: string): string | undefined => {
    if (arrays) {
      const array = arrays.get(value)
      return array && sqlLiteral(array, type, column.dim)
    }
    // Only a value the regex changed can be incomplete.
    return returned.has(value) || isWholeValue(value, type)
      ? sqlLiteral(value, type)
      : undefined
  }
  let skippedNulls = 0
  const mapped: VariableOption[] = []
  for (const row of rows.rows) {
    const value = cellText(row[valueIndex])
    if (value === null || isNullValue(value, type)) {
      skippedNulls += 1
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
  const returned = new Set(mapped.map((option) => option.value))
  const filtered = await filterOptionsWithRegex(
    mapped,
    variable.source.regex,
    signal,
  )
  if (filtered.kind === "error") return filtered
  const literals: VariableOption[] = []
  for (const option of filtered.options) {
    const value = literalOf(option.value)
    if (value === undefined)
      return {
        kind: "error",
        error: `The (?<value>) group in the regex must capture a complete ${type} value. Change the group or remove it.`,
      }
    // The regex can leave a label empty too, and the sort reads the label.
    literals.push({
      value,
      label: option.label || option.value || categoryLabel(option.value),
    })
  }
  const options = deriveListOptions(variable, literals)
  const duplicates = mapped.length - returned.size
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
  return { kind: "ready", options, warnings, skippedNulls }
}
