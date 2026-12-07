import type { RenderProblem, StatementOutcome } from "../renderReports"
import type { StatementRows } from "../visuals/statementRows"
import {
  DRAWING,
  LOADING_MAP,
  MAP_LOAD_FAILED,
  NO_ROWS,
  drawnOutcome,
  notDrawn,
  queryFailed,
  withLeftOutStatements,
  type DrawOutcome,
} from "../drawOutcome"
import {
  datasetId,
  hasCustomGraphics,
  partialDatasetWarnings,
} from "./buildCustomOption"
import type { CustomRenderData } from "./customRenderData"
import { problemsOf, type PreparedCustomOption } from "./prepareCustomOption"
import type { OptionProblem } from "./sanitizeOption"

export type CustomDraw = {
  outcome: DrawOutcome
  partial: OptionProblem[]
  bindingProblems: RenderProblem[]
  // Graphic values left without data by their statement, above a drawn chart.
  graphicGaps: RenderProblem[]
  render: boolean
}

type CustomDrawInput = {
  prepared: PreparedCustomOption
  statements: (StatementRows | null)[]
  statementErrors?: (string | null)[]
  mapStatus: "ready" | "loading" | "error"
  // Present once the renderer has applied the current option.
  materialized?: CustomRenderData
  clickProblem?: RenderProblem
}

export const NO_CUSTOM_SERIES = "Add a series to plot data."

/** How each settled statement turned out, from its result alone. A statement
 * that has not settled, or settled without rows or an error (not a query),
 * has no outcome. */
export const statementOutcomes = (
  statements: (StatementRows | null)[],
  statementErrors: readonly (string | null)[] | undefined,
): StatementOutcome[] =>
  Array.from(
    { length: Math.max(statements.length, statementErrors?.length ?? 0) },
    (_, statement): StatementOutcome[] => {
      if (statementErrors?.[statement] != null)
        return [{ statement, status: "error" }]
      const result = statements[statement]
      if (!result) return []
      const rows = result.rows.length
      return [{ statement, status: rows > 0 ? "ok" : "empty", rows }]
    },
  ).flat()

/** Decide once for the pane and the agent report. Only the renderer can
 * confirm whether the option's transforms leave any item to draw. */
export const customDraw = ({
  prepared,
  statements,
  statementErrors,
  mapStatus,
  materialized,
  clickProblem,
}: CustomDrawInput): CustomDraw => {
  const { built } = prepared
  const problems = problemsOf(prepared)
  const bindingProblems = problems.filter(
    (problem) => problem.severity === "error" && problem.path !== "",
  )
  const partial = partialDatasetWarnings(statements)
  const rowsOf = (query: number) => statements[query]?.rows.length ?? 0
  // Values a graphic binds from a statement that failed or returned no rows.
  const graphicBindings = built.graphicBindings ?? []
  const graphicGaps = graphicBindings.flatMap(
    ({ path, query, failed }): RenderProblem[] => {
      if (failed) return []
      const error = statementErrors?.[query] != null
      if (!error && (!statements[query] || rowsOf(query) > 0)) return []
      return [
        {
          path,
          message: `${path} has no value: the query for dataset ${JSON.stringify(datasetId(query))} ${error ? "failed" : "returned no rows"}.`,
          severity: "warning",
          structural: true,
        },
      ]
    },
  )
  const facts = {
    optionApplied: mapStatus === "ready" && materialized !== undefined,
    statements: statementOutcomes(statements, statementErrors),
  }
  const result = (outcome: DrawOutcome, render = false): CustomDraw => ({
    outcome: {
      ...withLeftOutStatements(outcome, statementErrors),
      custom: facts,
    },
    partial,
    bindingProblems:
      render && clickProblem
        ? [...bindingProblems, clickProblem]
        : bindingProblems,
    graphicGaps: render ? graphicGaps : [],
    render,
  })
  const refuse = (first: RenderProblem) =>
    result(
      notDrawn("refused", first.message, {
        first,
        rest: problems.filter((problem) => problem !== first),
      }),
    )

  const fatal = problems.find(
    (problem) => problem.severity === "error" && problem.path === "",
  )
  if (fatal) return refuse(fatal)
  if (mapStatus === "error") {
    const problem: RenderProblem = {
      path: "",
      structural: true,
      message: MAP_LOAD_FAILED,
      severity: "error",
    }
    return result(notDrawn("failed", MAP_LOAD_FAILED, { first: problem }))
  }
  if (mapStatus === "loading") return result(notDrawn("waiting", LOADING_MAP))

  const plots = built.plots ?? []
  const graphics = hasCustomGraphics(built.option.graphic)
  const sources = new Set([
    ...plots.flatMap((plot) => plot.statements),
    ...graphicBindings.map(({ query }) => query),
  ])
  const queryError = [...sources].map((i) => statementErrors?.[i]).find(Boolean)
  const hasSources = plots.some(
    (plot) =>
      !plot.missing &&
      (plot.inline || plot.statements.some((i) => rowsOf(i) > 0)),
  )
  // Graphics draw on their own when they show SQL data, or in an option that
  // binds no SQL data at all: a decoration does not make an empty or failed
  // query a drawn chart.
  const graphicsDraw =
    graphics &&
    (graphicBindings.some(
      ({ query, failed }) => !failed && rowsOf(query) > 0,
    ) ||
      (graphicBindings.length === 0 &&
        !plots.some((plot) => plot.missing || plot.statements.length > 0)))
  // Inline or transformed options may have data independently of the SQL.
  const needsRenderer = graphicsDraw || hasSources

  if (needsRenderer && !materialized)
    return result(notDrawn("waiting", DRAWING), true)

  if (materialized && (materialized.drawsSeries || graphicsDraw))
    return result(
      drawnOutcome({}, [
        ...problems,
        ...graphicGaps,
        ...(clickProblem ? [clickProblem] : []),
      ]),
      true,
    )
  if (queryError)
    return result(
      notDrawn("failed", queryFailed(queryError), { rest: problems }),
    )
  if (bindingProblems.length > 0) return refuse(bindingProblems[0])
  if (plots.length === 0 && graphicBindings.length === 0)
    return refuse({
      message: NO_CUSTOM_SERIES,
      severity: "warning",
      structural: true,
    })
  if (materialized?.hasItems)
    return refuse({
      message: "The chart has no drawable values.",
      severity: "warning",
    })
  if (materialized)
    return result(
      notDrawn("empty", "No data matched the chart’s dataset.", {
        rest: problems,
      }),
    )
  return result(
    notDrawn("empty", NO_ROWS, { structural: true, rest: problems }),
  )
}
