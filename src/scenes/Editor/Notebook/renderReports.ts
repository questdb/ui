import isEqual from "lodash.isequal"
import type {
  CellResult,
  NotebookCell,
  NotebookVariable,
  SingleQueryResult,
} from "../../../store/notebook"
import { getQueriesFromText, normalizeQueryText } from "../Monaco/utils"
import { createBindingKeys } from "./declareUtils"
import type { VisualConfig } from "./CellChart/chartTypes"
import type { DrawStatus } from "./drawOutcome"

// What each chart cell last drew, and what went wrong, so an agent can check
// its work: get_cell returns the cell's report as `render_report`. Memory only;
// a cell that has not drawn since the page loaded has no report.

type WireProblem = {
  path?: string
  message: string
  severity: "error" | "warning"
}

export type RenderProblem = WireProblem & {
  // True shares the complete setting or static diagnostic, including its path.
  // A string shares only that configuration message; the detail needs read access.
  structural?: true | string
  // `message` names a value from query results (the pane may show it): readers
  // with read access get this configuration-only message instead.
  wireMessage?: string
}

/** A settled statement of a custom chart's cell, numbered from 0. */
export type StatementOutcome = {
  statement: number
  status: "ok" | "empty" | "error"
  // The rows the statement returned; a query result, shared with read access.
  rows?: number
}

/** What a custom chart reports instead of drawn counts: ECharts output is
 * open-ended, so the report says only whether ECharts applied the option for
 * the current results and settings (not that marks were drawn), and how each
 * settled statement turned out, apart from what the option does with it. */
export type CustomReportFacts = {
  optionApplied: boolean
  statements: StatementOutcome[]
}

export const structuralProblem = (problem: WireProblem): RenderProblem => ({
  ...problem,
  structural: true,
})

const bindingKeys = createBindingKeys()

// A slot refresh can replace rows while keeping the grid's run token.
export const reportFrameVersion = (
  runToken: number,
  results: CellResult["results"],
) => ({
  runToken,
  slots: results.map((r) => ({
    sql: r.query,
    type: r.type,
    fetchedAt: "fetchedAt" in r ? r.fetchedAt : undefined,
    ...(r.type === "dql" && {
      effectiveQuery: r.effectiveQuery,
      count: r.count,
    }),
  })),
})

export type ReportFrameVersion = ReturnType<typeof reportFrameVersion>

// Weak identity distinguishes successive live frames without retaining their rows.
export type VisualReportSource = {
  statements: { sql: string; binding: string }[]
  frame?: { rows: WeakSet<CellResult["results"]>; version: ReportFrameVersion }
  formats: NotebookCell["formats"]
  references: NonNullable<NotebookCell["chartConfig"]>["references"]
  clickColumn?: string
  chartConfig?: NotebookCell["chartConfig"]
}

export const visualReportSource = (
  queries: string[],
  cell: Pick<
    NotebookCell,
    "result" | "formats" | "chartConfig" | "interactions"
  >,
  variables: NotebookVariable[] | undefined,
  resultBinding: (result: SingleQueryResult) => string | undefined,
): VisualReportSource => ({
  statements: queries.map((sql, i) => {
    const result = cell.result?.results[i]
    return {
      sql: normalizeQueryText(sql),
      binding: result
        ? (resultBinding(result) ?? bindingKeys.of(sql, sql))
        : bindingKeys.current(sql, variables),
    }
  }),
  ...(cell.result && {
    frame: {
      rows: new WeakSet([cell.result.results]),
      version: reportFrameVersion(cell.result.timestamp, cell.result.results),
    },
  }),
  formats: cell.formats,
  references: cell.chartConfig?.references,
  clickColumn: cell.interactions?.click?.column,
  chartConfig: cell.chartConfig,
})

const matchesStatements = (
  source: VisualReportSource,
  cell: NotebookCell,
  variables: NotebookVariable[] | undefined,
): boolean => {
  const queries = getQueriesFromText(cell.value)
  return (
    source.statements.length === queries.length &&
    queries.every(
      (query, i) =>
        source.statements[i].sql === normalizeQueryText(query) &&
        source.statements[i].binding === bindingKeys.current(query, variables),
    )
  )
}

const matchesReportFrame = (
  frame: VisualReportSource["frame"],
  result: NotebookCell["result"],
  savedFrameVersion: ReportFrameVersion | undefined,
): boolean =>
  result
    ? frame?.version.runToken === result.timestamp &&
      frame.rows.has(result.results)
    : isEqual(frame?.version, savedFrameVersion)

export const currentRenderReport = (
  bufferId: number,
  cell: NotebookCell,
  variables: NotebookVariable[] | undefined,
  savedFrameVersion?: ReportFrameVersion,
): RenderReport | undefined => {
  if (cell.mode !== "draw" || cell.type === "markdown") return undefined
  const report = getRenderReport(bufferId, cell.id)
  const source = report?.visualSource
  if (!report || !source) return report
  if (
    isEqual(source.chartConfig, cell.chartConfig) &&
    isEqual(source.formats, cell.formats) &&
    source.clickColumn === cell.interactions?.click?.column &&
    matchesReportFrame(source.frame, cell.result, savedFrameVersion) &&
    matchesStatements(source, cell, variables)
  )
    return report

  return {
    kind: cell.chartConfig?.visual
      ? "visual"
      : cell.chartConfig?.custom
        ? "custom"
        : "chart",
    status: "waiting",
    drawn: {},
    problems: [],
    at: Date.now(),
  }
}

export const matchesVisualReport = (
  report: RenderReport | undefined,
  cell: NotebookCell | undefined,
  variables: NotebookVariable[] | undefined,
  savedFrameVersion?: ReportFrameVersion,
): boolean => {
  const source = report?.visualSource
  const visual = cell?.chartConfig?.visual
  if (
    !source ||
    !cell ||
    cell.type === "markdown" ||
    cell.mode !== "draw" ||
    !visual ||
    report.kind !== "visual" ||
    report.drawn.type !== visual.type ||
    !isEqual(report.visualConfig, visual) ||
    !isEqual(source.formats, cell.formats) ||
    !isEqual(source.references, cell.chartConfig?.references) ||
    source.clickColumn !== cell.interactions?.click?.column
  )
    return false
  return (
    matchesReportFrame(source.frame, cell.result, savedFrameVersion) &&
    matchesStatements(source, cell, variables)
  )
}

export type RenderReport = {
  /** Internal provenance; not exposed on the wire. */
  visualConfig?: VisualConfig
  visualSource?: VisualReportSource
  kind: "chart" | "custom" | "visual"
  // What the pane shows: drawn, or why not (see drawOutcome.ts).
  status: DrawStatus
  // What was drawn, e.g. { series: 2, points: 240 } or { asks: 12, bids: 12 }.
  drawn: Record<string, number | string | boolean>
  problems: RenderProblem[]
  // Custom charts only.
  custom?: CustomReportFacts
  at: number
}

const reports = new Map<string, RenderReport>()

/** The key of a cell across notebooks, for per-cell registries. */
export const cellKey = (bufferId: number, cellId: string) =>
  `${bufferId}:${cellId}`

export const setRenderReport = (
  bufferId: number,
  cellId: string,
  report: Omit<RenderReport, "at">,
): void => {
  reports.set(cellKey(bufferId, cellId), { ...report, at: Date.now() })
}

export const getRenderReport = (
  bufferId: number,
  cellId: string,
): RenderReport | undefined => reports.get(cellKey(bufferId, cellId))

export const clearRenderReport = (bufferId: number, cellId: string): void => {
  reports.delete(cellKey(bufferId, cellId))
}

/**
 * Stands in for `drawn` when the agent may not see query results (no 'read'
 * permission): chart readings and diagnostics can both contain result values.
 */
export const DRAWN_NEEDS_READ =
  "Read access not granted: `drawn` describes the query results the chart " +
  "drew, so it and result-dependent problem details are withheld. To see what " +
  "the chart shows, ask the user to grant the 'read' " +
  "permission in the QuestDB console (footer → MCP popover or AI Assistant " +
  "settings)."

export type RenderReportWire = {
  kind: RenderReport["kind"]
  // What the pane shows. For a custom chart "drawn" means the pane shows the
  // chart, not that ECharts drew marks: `option_applied` is that separate fact.
  status: DrawStatus
  // Custom charts only (see CustomReportFacts).
  option_applied?: boolean
  statements?: StatementOutcome[]
  // Built-in kinds only: a custom chart reports no drawn details at all.
  drawn?: RenderReport["drawn"]
  drawn_withheld?: string
  problems: WireProblem[]
  seconds_ago: number
}

/**
 * A report in the agent wire's snake case. A reader not allowed query results
 * sees only configuration diagnostics in full. A custom chart's report,
 * including a synthetic waiting one, carries neither `drawn` nor
 * `drawn_withheld`, whatever the reader's access.
 */
export const renderReportWire = (
  report: RenderReport,
  canReadResults: boolean,
): RenderReportWire => ({
  kind: report.kind,
  status: report.status,
  ...(report.kind === "custom"
    ? {
        option_applied: report.custom?.optionApplied ?? false,
        ...(report.custom && {
          statements: report.custom.statements.map(({ rows, ...outcome }) =>
            canReadResults && rows !== undefined
              ? { ...outcome, rows }
              : outcome,
          ),
        }),
      }
    : canReadResults
      ? { drawn: report.drawn }
      : { drawn_withheld: DRAWN_NEEDS_READ }),
  problems: report.problems.map(
    ({ structural, severity, message, path, wireMessage }) =>
      canReadResults || structural === true
        ? {
            severity,
            message: wireMessage ?? message,
            ...(path !== undefined && { path }),
          }
        : {
            severity,
            message:
              structural ??
              "Read permission is required for this drawing detail.",
          },
  ),
  seconds_ago: Math.round((Date.now() - report.at) / 1000),
})
