import type { DeclareEntry } from "../../../../../store/notebook"
import {
  executeSingleRaw,
  type QueryExecResult,
} from "../../../../../utils/executeSingleRaw"
import type { Client } from "../../../../../utils/questdb/client"
import { getQueriesFromText } from "../../../Monaco/utils"
import { referencedDeclareEntries } from "../references"
import { classifyOptionQuery } from "./classifyOptionQuery"
import { MAX_OPTIONS, type QueryRows } from "./normalizeQueryOptions"

export type QueryRowsResult =
  | { kind: "rows"; rows: QueryRows }
  | { kind: "error"; error: string }

// The server can cap a response below our requested limit, even on a
// DISTINCT retry. Only the full count tells us that such a page is partial.
const isPartial = ({ count, dataset }: QueryExecResult): boolean =>
  count > dataset.length || dataset.length > MAX_OPTIONS

const quoted = (name: string): string => `"${name}"`

// One row per value of the first column, with the first label found for it.
// Sorted, so the same data always gives the same values in the same order.
const oneRowPerValue = (sql: string, [value, ...rest]: string[]): string => {
  const [statement] = getQueriesFromText(sql)
  const columns =
    rest.length === 0
      ? `DISTINCT ${quoted(value)}`
      : [
          quoted(value),
          ...rest.map((name) => `first(${quoted(name)}) ${quoted(name)}`),
        ].join(", ")
  return `SELECT ${columns} FROM (\n${statement}\n) ORDER BY ${quoted(value)}`
}

// The limit is on values, so a result it cuts is read again without repeated
// values. The rows that were read stay first, in the order of the query.
// When they hardly repeat a value there are most likely too many of them, and
// the server would sort through the whole table only to be cut again.
const withAllValues = async (
  first: QueryRows,
  readRows: (sql: string) => Promise<QueryExecResult>,
  sql: string,
  signal: AbortSignal,
): Promise<QueryRows> => {
  const known = new Set(first.rows.map(([value]) => value))
  if (known.size > first.rows.length / 2) return first
  const result = await readRows(
    oneRowPerValue(
      sql,
      first.columns.map(({ name }) => name),
    ),
  )
  // Not every query can be wrapped: the cut rows are marked as such.
  if (signal.aborted || result.type !== "dql") return first
  const others = result.dataset.filter(([value]) => !known.has(value))
  return {
    columns: first.columns,
    rows: [...first.rows, ...others.slice(0, MAX_OPTIONS - known.size)],
    truncated: isPartial(result) || known.size + others.length > MAX_OPTIONS,
  }
}

export const fetchQueryRows = async (
  quest: Client,
  sql: string,
  entriesAbove: DeclareEntry[],
  signal: AbortSignal,
): Promise<QueryRowsResult> => {
  const entries = referencedDeclareEntries(sql, entriesAbove)
  try {
    const verdict = await classifyOptionQuery(sql, entries, (text, variables) =>
      quest.validateQuery(text, signal, variables),
    )
    if (!verdict.ok) return { kind: "error", error: verdict.error }
  } catch {
    return { kind: "error", error: "Could not validate the query." }
  }
  const readRows = (text: string) =>
    executeSingleRaw(quest, text, entries, signal, MAX_OPTIONS + 1)
  const result = await readRows(sql)
  if (result.type === "error") {
    return { kind: "error", error: result.error ?? "Query failed" }
  }
  if (result.type !== "dql") {
    return { kind: "error", error: "The option query must be a SELECT." }
  }
  const rows = {
    columns: result.columns,
    rows: result.dataset.slice(0, MAX_OPTIONS),
    truncated: isPartial(result),
  }
  return {
    kind: "rows",
    rows: rows.truncated
      ? await withAllValues(rows, readRows, sql, signal)
      : rows,
  }
}
