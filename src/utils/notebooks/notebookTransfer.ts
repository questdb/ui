import type { ChartConfig } from "../../scenes/Editor/Notebook/CellChart/chartTypes"
import {
  getQueriesFromPositionInText,
  getQueriesFromText,
} from "../../scenes/Editor/Monaco/utils"
import {
  computeAgentCellGridH,
  computeCellHeights,
  DEFAULT_CHART_BOTTOM_HEIGHT,
  resultBottomHeightFor,
  topHeightForSql,
} from "../../scenes/Editor/Notebook/cellSizing"
import {
  createCell,
  exceedsCellLineLimit,
  MAX_NOTEBOOK_CELLS,
  type DqlQueryResult,
  type NotebookCell,
  type NotebookViewState,
} from "../../store/notebook"
import type { QueryRawResult } from "../questdb"
import { Type } from "../questdb"
import { maxOf } from "../values"

export type NotebookTransferSource =
  | "result_chart"
  | "result_grid"
  | "result_monitor"
  | "editor_run"
  | "shared_sql"
  | "editor_split"
  | "editor_single"

export type TransferQuery = {
  sql: string
  result?: DqlQueryResult
  mode?: "draw"
  chartConfig?: ChartConfig
}

export type NotebookBatch = {
  cells: Array<{ id: string; sql: string }>
  stopAfterFailure: boolean
  sharedSql?: string
}

export const toTransferResult = (
  result: Extract<QueryRawResult, { type: Type.DQL }>,
  fetchedAt: number,
): DqlQueryResult => {
  const parsed = getQueriesFromText(result.query)
  const query = parsed.length === 1 ? parsed[0] : result.query
  return {
    type: "dql",
    query,
    effectiveQuery: query,
    columns: result.columns,
    dataset: result.dataset,
    count: result.count,
    timestamp: result.timestamp,
    timings: result.timings,
    fetchedAt,
    notice: "Loaded rows from editor",
    // The editor fetches only its first page. A partial frame must not be
    // drawn as if complete: draw mode refetches truncated frames.
    ...(result.count > result.dataset.length ? { truncated: true } : {}),
  }
}

// Use the editor's SQL-aware offsets, but retain the source between statements
// (comments and delimiters). A statement keeps the rest of its own line when
// that is only a comment or extra delimiters, and a cell never starts with a
// stray delimiter. Only trim whitespace around each new cell; whitespace
// inside SQL, literals and explanations must remain untouched.
const LINE_TAIL = /^[\s;]*(--[^\n]*)?$/
export const splitEditorScript = (sql: string): string[] => {
  const lines = sql.split("\n")
  const { sqlTextStack, nextSql } = getQueriesFromPositionInText(sql, {
    lineNumber: lines.length,
    column: lines[lines.length - 1].length + 1,
  })
  const statements = nextSql ? [...sqlTextStack, nextSql] : sqlTextStack
  let start = 0
  return statements
    .map((statement, index) => {
      let end =
        index === statements.length - 1
          ? sql.length
          : statement.limit + (sql[statement.limit] === ";" ? 1 : 0)
      const lineEnd = sql.indexOf("\n", end)
      const tailEnd = lineEnd === -1 ? sql.length : lineEnd
      if (LINE_TAIL.test(sql.slice(end, tailEnd))) end = tailEnd
      const value = sql.slice(start, end)
      start = end
      return value.trim().replace(/^;[\s;]*/, "")
    })
    .filter((value) => value.length > 0)
}

export const createTransferCells = (
  queries: TransferQuery[],
  { reserveResultPane = false } = {},
): NotebookCell[] => {
  if (queries.length === 0 || queries.length > MAX_NOTEBOOK_CELLS)
    throw new Error(`A notebook supports up to ${MAX_NOTEBOOK_CELLS} cells.`)
  return queries.map(({ sql, result, mode, chartConfig }, position) => {
    if (exceedsCellLineLimit(sql))
      throw new Error("A query is too large for a notebook cell.")
    const draw = mode === "draw" || chartConfig !== undefined
    const cell: NotebookCell = {
      ...createCell(position, sql),
      name: queries.length > 1 ? `Query ${position + 1}` : undefined,
      autoRefresh: false,
      topHeight: Math.min(240, topHeightForSql(sql)),
      topResized: true,
      ...(result
        ? {
            result: {
              results: [draw ? { ...result, capturedForChart: true } : result],
              activeResultIndex: 0,
              timestamp: result.fetchedAt ?? Date.now(),
            },
            lastRunStatus: "success" as const,
          }
        : {}),
      ...(draw
        ? {
            mode: "draw" as const,
            ...(chartConfig ? { chartConfig, deferInitialDraw: true } : {}),
            bottomHeight: DEFAULT_CHART_BOTTOM_HEIGHT,
          }
        : {}),
    }
    if (reserveResultPane && !draw) cell.reserveResultPane = true
    if ((result || reserveResultPane) && !draw)
      cell.bottomHeight = resultBottomHeightFor(cell, cell.result)
    return cell
  })
}

export const createTransferView = (
  cells: NotebookCell[],
  compare = false,
): NotebookViewState => {
  if (!compare) return { cells, focusedCellId: cells[0]?.id }
  const aligned = cells.map((cell, index) => {
    const pair = cells.slice(
      Math.floor(index / 2) * 2,
      Math.floor(index / 2) * 2 + 2,
    )
    return {
      ...cell,
      topHeight: maxOf(pair.map((c) => c.topHeight ?? 72)),
      // Seed both panes from the taller result, without marking this as a
      // manual resize. Subsequent runs retain normal automatic sizing.
      bottomHeight:
        maxOf(pair.map((c) => computeCellHeights(c).bottomHeight)) || undefined,
    }
  })
  let y = 0
  const layout = aligned.map((cell, index) => {
    const h = computeAgentCellGridH(cell, cell.result != null)
    const item = { i: cell.id, x: (index % 2) * 6, y, w: 6, h }
    if (index % 2 === 1) y += h
    return item
  })
  return {
    cells: aligned,
    focusedCellId: aligned[0]?.id,
    settings: { layoutMode: "grid", layout },
  }
}
