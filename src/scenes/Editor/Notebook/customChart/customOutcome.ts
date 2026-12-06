import type { RenderProblem } from "../renderReports"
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
import { hasCustomGraphics, partialDatasetWarnings } from "./buildCustomOption"
import type { CustomRenderData } from "./customRenderData"
import { problemsOf, type PreparedCustomOption } from "./prepareCustomOption"
import type { OptionProblem } from "./sanitizeOption"

export type CustomDraw = {
  outcome: DrawOutcome
  partial: OptionProblem[]
  bindingProblems: RenderProblem[]
  render: boolean
}

type CustomDrawInput = {
  prepared: PreparedCustomOption
  statements: (StatementRows | null)[]
  statementErrors?: (string | null)[]
  mapStatus: "ready" | "loading" | "error"
  materialized?: CustomRenderData
}

export const NO_CUSTOM_SERIES = "Add a series to plot data."

/** Decide once for the pane and the agent report. Only the renderer can
 * confirm how many items remain after the option's transforms. */
export const customDraw = ({
  prepared,
  statements,
  statementErrors,
  mapStatus,
  materialized,
}: CustomDrawInput): CustomDraw => {
  const { built } = prepared
  const problems = problemsOf(prepared)
  const bindingProblems = problems.filter(
    (problem) => problem.severity === "error" && problem.path !== "",
  )
  const partial = partialDatasetWarnings(statements)
  const result = (outcome: DrawOutcome, render = false): CustomDraw => ({
    outcome: withLeftOutStatements(outcome, statementErrors),
    partial,
    bindingProblems,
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
  const sources = new Set(plots.flatMap((plot) => plot.statements))
  const queryError = [...sources].map((i) => statementErrors?.[i]).find(Boolean)
  const hasSources = plots.some(
    (plot) =>
      !plot.missing &&
      (plot.inline ||
        plot.statements.some((i) => (statements[i]?.rows.length ?? 0) > 0)),
  )
  // Graphics stand on their own only in an option that plots no SQL data: a
  // decoration does not make an empty or failed query a drawn chart.
  const graphicsOnly =
    graphics &&
    !plots.some((plot) => plot.missing || plot.statements.length > 0)
  // Inline or transformed options may have data independently of the SQL.
  const needsRenderer = graphicsOnly || hasSources

  if (needsRenderer && !materialized)
    return result(notDrawn("waiting", DRAWING), true)

  if (materialized && (materialized.series > 0 || graphicsOnly)) {
    const { series, datasets, rows } = materialized
    return result(drawnOutcome({ series, datasets, rows }, problems), true)
  }
  if (queryError)
    return result(
      notDrawn("failed", queryFailed(queryError), { rest: problems }),
    )
  if (bindingProblems.length > 0) return refuse(bindingProblems[0])
  if (plots.length === 0)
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
