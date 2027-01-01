import type { DeclareEntry } from "../../../../../store/notebook"
import {
  executeSingleRaw,
  type QueryExecResult,
} from "../../../../../utils/executeSingleRaw"
import {
  REQUEST_TOO_LONG,
  type Client,
} from "../../../../../utils/questdb/client"
import { getQueriesFromText } from "../../../Monaco/utils"
import { requestEntries } from "../../declareUtils"
import { classifyOptionQuery } from "./classifyOptionQuery"
import { cellText, MAX_OPTIONS, type QueryRows } from "./normalizeQueryOptions"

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

// Surviving values stay first, in the order of the query.
const withAllValues = (first: QueryRows, all: QueryRows): QueryRows => {
  const keys = first.rows.map(([value]) => cellText(value))
  const known = new Set(keys)
  const others = all.rows.filter(([value]) => !known.has(cellText(value)))
  if (all.truncated) {
    return {
      ...first,
      rows: [...first.rows, ...others.slice(0, MAX_OPTIONS - known.size)],
    }
  }
  // The data may have changed. Keep the original order and repeats for the
  // duplicate warning, but take both values and labels from the complete read.
  const current = new Map(all.rows.map((row) => [cellText(row[0]), row]))
  const rows: QueryRows["rows"] = []
  for (const key of keys) {
    const row = current.get(key)
    if (row) rows.push(row)
  }
  return { ...all, rows: [...rows, ...others] }
}

/** Rejects when the server gave no answer about the query. */
export const fetchQueryRows = async (
  quest: Client,
  sql: string,
  entriesAbove: DeclareEntry[],
  signal: AbortSignal,
): Promise<QueryRowsResult> => {
  // Chosen once, for the query as written: the check, the read and the retry
  // that wraps the query carry the same.
  const entries = requestEntries(sql, entriesAbove)
  const check = async (text: string) => {
    try {
      return await classifyOptionQuery(text, entries, (statement, variables) =>
        quest.validateQuery(statement, signal, variables),
      )
    } catch (cause) {
      throw cause instanceof Error && cause.message === REQUEST_TOO_LONG
        ? cause
        : new Error("Could not validate the query.")
    }
  }
  const read = async (text: string): Promise<QueryRowsResult> => {
    const limit = MAX_OPTIONS + 1
    const result = await executeSingleRaw(quest, text, entries, signal, limit)
    if (result.connectionError) throw new Error(result.error)
    if (result.type === "error")
      return { kind: "error", error: result.error ?? "Query failed" }
    if (result.type !== "dql")
      return { kind: "error", error: "The option query must be a SELECT." }
    const rows = result.dataset.slice(0, MAX_OPTIONS)
    const { columns } = result
    return {
      kind: "rows",
      rows: { columns, rows, truncated: isPartial(result) },
    }
  }
  const verdict = await check(sql)
  if (!verdict.ok) return { kind: "error", error: verdict.error }
  const first = await read(sql)
  if (first.kind === "error" || !first.rows.truncated) return first

  // The limit is on values, so a result it cuts is read again without repeated
  // values. When they hardly repeat a value there are most likely too many of
  // them, and the server would sort through the whole table only to be cut again.
  const { columns, rows } = first.rows
  const values = new Set(rows.map(([value]) => cellText(value)))
  if (values.size > rows.length / 2) return first
  const wrapped = oneRowPerValue(
    sql,
    columns.map(({ name }) => name),
  )
  // The longer statement can leave a variable no room in the URL. A view would
  // then give the values for its default.
  if (requestEntries(wrapped, entries).length < entries.length) return first
  const all = await read(wrapped)
  // The server refuses to wrap some queries, such as `SELECT t.price + 1` without
  // an alias: the cut rows are marked as such. Any other error is the list's.
  if (all.kind === "error") return (await check(wrapped)).ok ? all : first
  return { kind: "rows", rows: withAllValues(first.rows, all.rows) }
}
