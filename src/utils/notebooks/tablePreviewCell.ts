import { keywords } from "@questdb/sql-parser"
import {
  createCell,
  type AutoRefresh,
  type NotebookCell,
} from "../../store/notebook"

const SIMPLE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

const KEYWORDS = new Set(keywords.map((keyword) => keyword.toLowerCase()))

// QuestDB rejects SQL keywords used as bare table or column names ("table and
// column names that are SQL keywords have to be enclosed in double quotes"),
// so a name is left bare only when it is a plain identifier and no keyword.
// Double quotes work for both: a single-quoted token in ORDER BY would be read
// as a string literal, not a column.
const quoteIdentifier = (name: string) =>
  SIMPLE_IDENTIFIER.test(name) && !KEYWORDS.has(name.toLowerCase())
    ? name
    : `"${name.replace(/"/g, '""')}"`

// The table notebook refreshes on Auto: the refresh engine adapts the interval
// to how long the query takes. It is the notebook's default, not a per-cell
// override, so the cell shows no override marker.
export const TABLE_PREVIEW_AUTO_REFRESH: AutoRefresh = true

// The query behind the schema tree's "Query" action and the cell title that
// describes it, chosen together so the title never claims an order the query
// lacks. Tables with a designated timestamp are read newest-first, so an Auto
// refresh shows the rows arriving; anything else is plain `SELECT * FROM t`.
const tablePreview = (
  name: string,
  designatedTimestamp?: string,
): { sql: string; title: string } =>
  designatedTimestamp
    ? {
        sql: `SELECT * FROM ${quoteIdentifier(name)} ORDER BY ${quoteIdentifier(designatedTimestamp)} DESC`,
        title: `Latest rows of ${name}`,
      }
    : {
        sql: `SELECT * FROM ${quoteIdentifier(name)}`,
        title: `Rows of ${name}`,
      }

export const tablePreviewSql = (
  name: string,
  designatedTimestamp?: string,
): string => tablePreview(name, designatedTimestamp).sql

export const buildTablePreviewCell = (
  name: string,
  designatedTimestamp?: string,
): NotebookCell => {
  const { sql, title } = tablePreview(name, designatedTimestamp)
  return {
    ...createCell(0, sql),
    name: title,
    paneView: "editor_result",
  }
}
