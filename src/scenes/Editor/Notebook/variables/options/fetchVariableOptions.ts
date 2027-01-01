import type {
  DeclareEntry,
  ListVariable,
  NotebookVariable,
  VariableOption,
} from "../../../../../store/notebook"
import type { Client } from "../../../../../utils/questdb/client"
import { referencedDeclareEntries, referencesAny } from "../references"
import { TIME_VARIABLE_NAMES } from "../timeRange"
import { fetchQueryRows } from "./fetchQueryRows"
import { normalizeQueryOptions } from "./normalizeQueryOptions"

export type QueryListVariable = ListVariable & { source: { type: "query" } }

export const isQueryList = (
  variable: NotebookVariable,
): variable is QueryListVariable =>
  variable.kind === "list" && variable.source.type === "query"

export { TIME_RANGE_REQUIRED } from "../timeRange"

export const requiresTimeRange = (variable: QueryListVariable): boolean =>
  referencesAny(variable.source.query, TIME_VARIABLE_NAMES)

export type FetchedVariableOptions = {
  options: VariableOption[]
  columns: string[]
  truncated: boolean
  warnings: string[]
  // Not known for values that an earlier version stored.
  skippedNulls?: number
  fetchedAt: number
  context?: string
  // The last fetch failed: these are the values from before it.
  stale?: boolean
}

export type PrefetchedVariableOptions = Record<string, FetchedVariableOptions>

// What a query list has. Without a `fetchedAt` it has no values.
export type ListValues = Partial<FetchedVariableOptions> & {
  error?: string
  // It is being loaded, or a change of its value checked.
  refreshing?: boolean
}

// What an agent is told of a query list. A name alone says that it has no values
// for what it reads now. Of another variable it is only told the error.
export type VariableValuesEntry = {
  name: string
  count?: number
  fetched_at?: number
  truncated?: true
  nulls_skipped?: true
  error?: string
  // The values are from before a refresh that failed, as for cells.
  last_refresh_error?: string
  refreshing?: true
}

const ERROR_MAX = 200
const REFRESH_ERROR_NOT_STORED =
  "The last refresh failed. Its error is not stored."

/** The one form of a query list, for each tool that tells of it. */
export const fetchedValuesEntry = (
  name: string,
  values: ListValues = {},
): VariableValuesEntry => {
  const { options, fetchedAt, stale } = values
  const entry: VariableValuesEntry = { name }
  const hasValues = options !== undefined && fetchedAt !== undefined
  if (hasValues) {
    entry.count = options.length
    entry.fetched_at = fetchedAt
    if (values.truncated) entry.truncated = true
    if (values.skippedNulls) entry.nulls_skipped = true
  }
  const isOlder = hasValues && stale
  const error = values.error ?? (isOlder ? REFRESH_ERROR_NOT_STORED : undefined)
  if (error !== undefined)
    entry[isOlder ? "last_refresh_error" : "error"] =
      error.length <= ERROR_MAX ? error : `${error.slice(0, ERROR_MAX - 3)}...`
  if (values.refreshing) entry.refreshing = true
  return entry
}

export type FetchVariableOptionsResult =
  | { kind: "ready"; fetched: FetchedVariableOptions }
  | { kind: "error"; error: string }

// Include the resolved dependency values, not just the shared variable name.
// The request also carries variables that the query does not name. They are left
// out here, so that a pick does not read every later list again: a list takes
// their new value when it is read next. The dialog adds a field of the source when
// it is filled in, so they are put in one order here: that of the normalizer,
// which most stored values have.
export const variableOptionsContext = (
  { source: { type, query, labelColumn, regex }, sort }: QueryListVariable,
  entriesAbove: DeclareEntry[],
): string => {
  const source: Record<keyof QueryListVariable["source"], unknown> = {
    type,
    query,
    labelColumn,
    regex,
  }
  return JSON.stringify({
    source,
    sort,
    entries: referencedDeclareEntries(query, entriesAbove),
  })
}

export const fetchVariableOptions = async (
  quest: Client,
  variable: QueryListVariable,
  entriesAbove: DeclareEntry[],
  signal: AbortSignal,
): Promise<FetchVariableOptionsResult> => {
  const result = await fetchQueryRows(
    quest,
    variable.source.query,
    entriesAbove,
    signal,
  )
  if (result.kind === "error") return result
  const normalized = await normalizeQueryOptions(result.rows, variable, signal)
  if (normalized.kind === "error") return normalized
  return {
    kind: "ready",
    fetched: {
      options: normalized.options,
      columns: result.rows.columns.map((column) => column.name),
      truncated: result.rows.truncated,
      warnings: normalized.warnings,
      skippedNulls: normalized.skippedNulls,
      fetchedAt: Date.now(),
      context: variableOptionsContext(variable, entriesAbove),
    },
  }
}
