import { columnIndexOf } from "../../../../utils/questdb/columnBindings"
import type { QueryExecResult } from "../../../../hooks/useQueryExecution"
import type { CellResult } from "../../../../store/notebook"
import {
  toExecResult,
  resultMatchesQueries,
} from "../DrawCanvas/drawCanvasUtils"
import type { RenderProblem } from "../renderReports"
import { categoryKey, categoryLabelOfKey } from "../CellChart/categories"
import { hasPendingResult } from "../statementIdentity"
import { pickOf, type Pick } from "../interactions/selection"
import { toFiniteNumber } from "../../../../utils/values"
import {
  sumOf,
  type Decimal,
} from "../../../../components/ResultGrid/highlight/comparable"
import {
  addReading,
  exactReading,
  hasExactReadings,
  markReadings,
  type MarkReadings,
} from "../CellChart/preciseReadings"

// Statement results for visuals and custom charts: one entry per statement,
// in statement order, including statements that returned no rows (an empty
// order book side is still a side). Plus the small shaping helpers that turn
// rows into what a chart needs: tuples, name/value items, trees, links.

export type StatementRows = {
  columns: QueryExecResult["columns"]
  rows: (QueryExecResult["dataset"][number][number] | unknown[])[][]
  partial?: true
  totalRowCount?: number
}

export type StatementResults =
  | { kind: "waiting" }
  | { kind: "settled"; statements: (StatementRows | null)[]; error?: string }

export const statementResultsOf = (
  result: CellResult | null | undefined,
  queries: string[],
): StatementResults => {
  if (!result || !resultMatchesQueries(result, queries))
    return { kind: "waiting" }
  if (hasPendingResult(result)) return { kind: "waiting" }
  let error: string | undefined
  const statements = result.results.map((r) => {
    const exec = toExecResult(r)
    if (exec.type === "error" && exec.error) error ??= exec.error
    return exec.type === "dql"
      ? {
          columns: exec.columns,
          rows: exec.dataset,
          ...(exec.count > exec.dataset.length
            ? { partial: true as const, totalRowCount: exec.count }
            : {}),
        }
      : null
  })
  return { kind: "settled", statements, error }
}

export type ShapeProblem = { path: string; message: string }

/** Resolve a selected SQL column by its name in the current result. */
export const columnIndex = (
  rows: StatementRows,
  name: string | undefined,
): number => columnIndexOf(rows.columns, name)

/** The saved mapping is shareable; the list of current columns comes from the result. */
export const missingColumnProblem = (
  rows: StatementRows,
  role: string,
  name: string,
): RenderProblem => {
  const structural = `${role}: column ${JSON.stringify(name)} not found.`
  const columns = rows.columns.map((column) => column.name).join(", ")
  return {
    message: `${structural} Columns: ${columns}.`,
    severity: "error",
    structural,
  }
}

/** A number to draw: numbers, numeric text and bigints, and booleans as 1/0. */
export const toNumber = (value: unknown): number | null =>
  typeof value === "boolean" ? (value ? 1 : 0) : toFiniteNumber(value)

export const toLabel = (value: unknown): string => {
  if (value === null || value === undefined) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean")
    return String(value)
  return JSON.stringify(value) ?? ""
}

/** Epoch milliseconds of a QuestDB timestamp (ISO text or a number). */
export const toTime = (value: unknown): number | null => {
  if (typeof value === "number") return value
  if (typeof value !== "string") return null
  const ms = Date.parse(value.replace(/(\.\d{3})\d+/, "$1"))
  return Number.isFinite(ms) ? ms : null
}

export type TreeNode = {
  key: string
  name: string
  value?: number
  // The exact fixed-point sum for display, alongside the numeric layout weight.
  exactValue?: Decimal
  children?: TreeNode[]
  // The row's value of a colour column, when given.
  colorValue?: number
  colorReading?: string
  // The rows under the node, and its level's path column: what it is drawn
  // from.
  rows: number[]
  column: number
}

/**
 * A tree from rows that name their path level by level, e.g. sector then
 * symbol. Leaves carry the value; parents carry the sum of their children.
 */
export const treeFromPath = (
  rows: StatementRows,
  pathIdx: number[],
  valueIdx: number,
  colorIdx = -1,
): TreeNode[] => {
  const root: TreeNode = {
    key: "",
    name: "",
    children: [],
    rows: [],
    column: -1,
  }
  const childrenByKey = new WeakMap<TreeNode, Map<string, TreeNode>>()
  const exact = hasExactReadings(rows.columns[valueIdx]?.type)
  rows.rows.forEach((row, rowIndex) => {
    let node = root
    pathIdx.forEach((p, level) => {
      const key = categoryKey(row[p])
      let children = childrenByKey.get(node)
      if (!children) {
        children = new Map()
        childrenByKey.set(node, children)
      }
      let child = children.get(key)
      if (!child) {
        child = { key, name: categoryLabelOfKey(key), rows: [], column: p }
        children.set(key, child)
        ;(node.children ??= []).push(child)
      }
      child.rows.push(rowIndex)
      if (level === pathIdx.length - 1) {
        const rawValue = row[valueIdx]
        const value = toNumber(rawValue)
        child.value = (child.value ?? 0) + (value ?? 0)
        if (exact && value !== null)
          child.exactValue = addReading(child.exactValue, rawValue)
        if (colorIdx >= 0) {
          const c = toNumber(row[colorIdx])
          if (c !== null) {
            child.colorValue = c
            child.colorReading = exactReading(
              row[colorIdx],
              rows.columns[colorIdx]?.type,
            )
          }
        }
      }
      node = child
    })
  })
  const sum = (node: TreeNode): number => {
    if (!node.children || node.children.length === 0) return node.value ?? 0
    node.value = node.children.reduce((total, c) => total + sum(c), 0)
    if (exact)
      node.exactValue = sumOf(node.children.map((c) => c.exactValue ?? 0))
    return node.value
  }
  sum(root)
  return root.children ?? []
}

export type Link = MarkReadings & {
  source: string
  target: string
  value: number
}

export const linksFrom = (
  rows: StatementRows,
  fromIdx: number,
  toIdx: number,
  valueIdx: number,
): Link[] =>
  rows.rows.map((row) => {
    const value = valueIdx >= 0 ? toNumber(row[valueIdx]) : 1
    const exact =
      value === null
        ? undefined
        : exactReading(row[valueIdx], rows.columns[valueIdx]?.type)
    return {
      source: categoryKey(row[fromIdx]),
      target: categoryKey(row[toIdx]),
      value: value ?? 0,
      ...markReadings(exact),
    }
  })

/**
 * The nodes of the links between rows' `from` and `to` values, in order of
 * appearance. A node is drawn from the rows it is the source of, or, when it
 * never is one, from the rows it is the target of.
 */
export const nodesFrom = (
  rows: StatementRows,
  statement: number,
  fromIdx: number,
  toIdx: number,
): { name: string; id?: string; pick: Pick }[] => {
  const sources = new Map<string, number[]>()
  const targets = new Map<string, number[]>()
  const add = (into: Map<string, number[]>, name: string, row: number) => {
    const list = into.get(name)
    if (list) list.push(row)
    else into.set(name, [row])
  }
  const names = new Set<string>()
  rows.rows.forEach((row, i) => {
    const source = categoryKey(row[fromIdx])
    const target = categoryKey(row[toIdx])
    names.add(source)
    names.add(target)
    add(sources, source, i)
    add(targets, target, i)
  })
  return [...names].map((key) => {
    const name = categoryLabelOfKey(key)
    const from = sources.get(key)
    return {
      name,
      ...(key !== name && { id: key }),
      pick: from
        ? pickOf(statement, from, fromIdx)
        : pickOf(statement, targets.get(key) ?? [], toIdx),
    }
  })
}
