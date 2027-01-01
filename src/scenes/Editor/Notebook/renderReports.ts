import { readNotice } from "../../../utils/tools/agentReadPolicy"
import isEqual from "lodash.isequal"
import type {
  CellResult,
  DeclareEntry,
  NotebookCell,
  SingleQueryResult,
} from "../../../store/notebook"
import { getQueriesFromText, normalizeQueryText } from "../Monaco/utils"
import { createBindingKeys } from "./declareUtils"
import { statementKeysFor, type StatementKey } from "./statementIdentity"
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
    ...(r.type === "error" && {
      effectiveQuery: r.effectiveQuery,
      error: r.error,
    }),
  })),
})

export type ReportFrameVersion = ReturnType<typeof reportFrameVersion>

// Weak identity distinguishes successive live frames without retaining their rows.
export type VisualReportSource = {
  statements: { sql: string; binding: string }[]
  frame?: { rows: WeakSet<CellResult["results"]>; version: ReportFrameVersion }
  formats: NotebookCell["formats"]
  clickColumn?: string
  chartConfig?: NotebookCell["chartConfig"]
}

export const visualReportSource = (
  queries: string[],
  cell: Pick<
    NotebookCell,
    "result" | "formats" | "chartConfig" | "interactions"
  >,
  entries: DeclareEntry[] | undefined,
  resultBinding: (result: SingleQueryResult) => string | undefined,
): VisualReportSource => ({
  statements: queries.map((sql, i) => {
    const result = cell.result?.results[i]
    return {
      sql: normalizeQueryText(sql),
      binding: result
        ? (resultBinding(result) ?? bindingKeys.of(sql, sql))
        : bindingKeys.current(sql, entries),
    }
  }),
  ...(cell.result && {
    frame: {
      rows: new WeakSet([cell.result.results]),
      version: reportFrameVersion(cell.result.timestamp, cell.result.results),
    },
  }),
  formats: cell.formats,
  clickColumn: cell.interactions?.click?.column,
  chartConfig: cell.chartConfig,
})

const matchesReportFrame = (
  frame: VisualReportSource["frame"],
  result: NotebookCell["result"],
  savedFrameVersion: ReportFrameVersion | undefined,
): boolean =>
  result
    ? frame?.version.runToken === result.timestamp &&
      frame.rows.has(result.results)
    : isEqual(frame?.version, savedFrameVersion)

// An unchanged frame can still be on screen after its variable bindings
// change. SQL, settings and frame identity must all match before we report it.
export const matchingRenderReport = (
  report: RenderReport | undefined,
  cell: NotebookCell,
  entries: DeclareEntry[] | undefined,
  savedFrameVersion?: ReportFrameVersion,
  heldStatements?: ReadonlySet<StatementKey>,
): RenderReport | undefined => {
  const source = report?.visualSource
  if (
    !report ||
    !source ||
    !isEqual(source.chartConfig, cell.chartConfig) ||
    !isEqual(source.formats, cell.formats) ||
    source.clickColumn !== cell.interactions?.click?.column ||
    !matchesReportFrame(source.frame, cell.result, savedFrameVersion)
  )
    return undefined

  const queries = getQueriesFromText(cell.value)
  if (
    queries.length !== source.statements.length ||
    !queries.every(
      (query, i) => source.statements[i].sql === normalizeQueryText(query),
    )
  )
    return undefined
  const changed = queries.map(
    (query, i) =>
      source.statements[i].binding !== bindingKeys.current(query, entries),
  )
  if (!changed.includes(true)) return report
  if (
    source.frame &&
    report.status === "drawn" &&
    heldStatements &&
    statementKeysFor(queries).every(
      (key, i) => !changed[i] || heldStatements.has(key),
    )
  )
    return { ...report, stale: true }
  return undefined
}

// Remember when readers first saw a mismatch until the report matches again
// or the renderer publishes a replacement.
const waitingSince = new WeakMap<RenderReport, number>()

export const renderReportForCell = (
  report: RenderReport | undefined,
  cell: NotebookCell,
  entries: DeclareEntry[] | undefined,
  savedFrameVersion?: ReportFrameVersion,
  heldStatements?: ReadonlySet<StatementKey>,
): RenderReport | undefined => {
  if (cell.mode !== "draw" || cell.type === "markdown") return undefined
  if (!report?.visualSource) return report
  const matching = matchingRenderReport(
    report,
    cell,
    entries,
    savedFrameVersion,
    heldStatements,
  )
  if (matching) {
    waitingSince.delete(report)
    return matching
  }
  const at = waitingSince.get(report) ?? Date.now()
  waitingSince.set(report, at)
  return {
    kind: cell.chartConfig?.visual
      ? "visual"
      : cell.chartConfig?.custom
        ? "custom"
        : "chart",
    status: "waiting",
    drawn: {},
    problems: [
      {
        severity: "warning",
        message:
          "The chart has not rendered for the current inputs. Bring the cell into view or use set_cell_maximized, then check again.",
      },
    ],
    at,
  }
}

export const currentRenderReport = (
  bufferId: number,
  cell: NotebookCell,
  entries: DeclareEntry[] | undefined,
  savedFrameVersion?: ReportFrameVersion,
  heldStatements?: ReadonlySet<StatementKey>,
): RenderReport | undefined =>
  renderReportForCell(
    getRenderReport(bufferId, cell.id),
    cell,
    entries,
    savedFrameVersion,
    heldStatements,
  )

export type RenderReport = {
  /** Internal provenance; not exposed on the wire. */
  visualConfig?: VisualConfig
  visualSource?: VisualReportSource
  kind: "chart" | "custom" | "visual"
  // What the pane shows: drawn, or why not (see drawOutcome.ts).
  status: DrawStatus
  // The shown frame was queried with earlier variable bindings.
  stale?: true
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

export type RenderReportWire = {
  kind: RenderReport["kind"]
  // What the pane shows. For a custom chart "drawn" means the pane shows the
  // chart, not that ECharts drew marks: `option_applied` is that separate fact.
  status?: DrawStatus
  stale?: true
  read_withheld?: string
  // Custom charts only (see CustomReportFacts).
  option_applied?: boolean
  statements?: StatementOutcome[]
  // Built-in kinds only: a custom chart reports no drawn details at all.
  drawn?: RenderReport["drawn"]
  problems: WireProblem[]
  seconds_ago?: number
}

/** The restricted report can be produced before loading any renderer or frame. */
export const restrictedRenderReport = (
  kind: RenderReport["kind"],
  problems: WireProblem[] = [],
): RenderReportWire => ({ kind, ...readNotice(false), problems })

export const renderReportWire = (
  report: RenderReport,
  canReadResults: boolean,
): RenderReportWire => {
  if (!canReadResults) return restrictedRenderReport(report.kind)
  return {
    kind: report.kind,
    status: report.status,
    ...(report.stale && { stale: true as const }),
    ...(report.kind === "custom"
      ? {
          option_applied: report.custom?.optionApplied ?? false,
          ...(report.custom && { statements: report.custom.statements }),
        }
      : { drawn: report.drawn }),
    problems: report.problems.map(
      ({ severity, message, path, wireMessage }) => ({
        severity,
        message: wireMessage ?? message,
        ...(path !== undefined && { path }),
      }),
    ),
    seconds_ago: Math.round((Date.now() - report.at) / 1000),
  }
}
