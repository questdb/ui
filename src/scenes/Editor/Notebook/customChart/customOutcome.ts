import type { RenderProblem } from "../renderReports"
import type { StatementRows } from "../visuals/statementRows"
import {
  LOADING_MAP,
  MAP_LOAD_FAILED,
  NO_ROWS,
  drawnOutcome,
  notDrawn,
  queryFailed,
  withLeftOutStatements,
  type DrawOutcome,
} from "../drawOutcome"
import { customSeriesCount, partialDatasetWarnings } from "./buildCustomOption"
import { problemsOf, type PreparedCustomOption } from "./prepareCustomOption"
import type { OptionProblem } from "./sanitizeOption"

export type CustomDraw = {
  outcome: DrawOutcome
  // Statements drawn from a row-capped result: a notice above a drawn chart.
  partial: OptionProblem[]
}

/**
 * What an agent-written option shows over the cell's statements: the outcome
 * the pane renders and the report carries. The option drawn is
 * `prepared.built.option`.
 */
export const customDraw = (input: CustomDrawInput): CustomDraw => {
  const drawn = draw(input)
  return {
    ...drawn,
    outcome: withLeftOutStatements(drawn.outcome, input.statementErrors),
  }
}

type CustomDrawInput = {
  prepared: PreparedCustomOption
  statements: (StatementRows | null)[]
  statementErrors?: (string | null)[]
  // The maps the option draws on.
  mapStatus: "ready" | "loading" | "error"
}

const draw = ({
  prepared,
  statements,
  statementErrors,
  mapStatus,
}: CustomDrawInput): CustomDraw => {
  const { built } = prepared
  const problems = problemsOf(prepared)
  const partial = partialDatasetWarnings(statements)
  const { plotSources } = built
  // Unused statements cannot provide data to a chart with its own sources.
  const hasPlotSources =
    plotSources &&
    (plotSources.hasInlineData || plotSources.statementIndexes.length > 0)
  const plotted = hasPlotSources
    ? plotSources.statementIndexes.map((index) => statements[index] ?? null)
    : statements
  const rows = plotted.reduce(
    (count, statement) => count + (statement?.rows.length ?? 0),
    0,
  )
  const hasData = plotSources?.hasInlineData || rows > 0
  const errors = hasPlotSources
    ? plotSources.statementIndexes.map((index) => statementErrors?.[index])
    : statementErrors
  const error =
    !hasData &&
    (hasPlotSources || plotted.every((statement) => statement === null))
      ? errors?.find((message): message is string => message != null)
      : undefined
  if (error)
    return {
      outcome: notDrawn("failed", queryFailed(error), { rest: problems }),
      partial,
    }
  const fatal = problems.find(
    (problem) => problem.severity === "error" && problem.path === "",
  )
  if (fatal)
    return {
      outcome: notDrawn("refused", fatal.message, {
        first: fatal,
        rest: problems.filter((p) => p !== fatal),
      }),
      partial,
    }
  if (mapStatus === "error") {
    const mapProblem: RenderProblem = {
      path: "",
      structural: true,
      message: MAP_LOAD_FAILED,
      severity: "error",
    }
    return {
      outcome: notDrawn("failed", MAP_LOAD_FAILED, {
        first: mapProblem,
        rest: problems,
      }),
      partial,
    }
  }
  if (mapStatus === "loading")
    return { outcome: notDrawn("waiting", LOADING_MAP), partial }
  if (!hasData)
    return {
      outcome: notDrawn("empty", NO_ROWS, { structural: true, rest: problems }),
      partial,
    }
  return {
    outcome: drawnOutcome(
      {
        series: customSeriesCount(built.option),
        datasets: plotted.length,
        rows,
      },
      problems,
    ),
    partial,
  }
}
