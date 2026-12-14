import type { EChartsOption } from "echarts"
import type { QueryExecResult } from "../../../../hooks/useQueryExecution"
import type { ColumnFormats } from "../../../../utils/formats/columnFormat"
import type { ChartConfig } from "../CellChart/chartTypes"
import {
  buildPresetChart,
  type ChartContext,
} from "../CellChart/buildEchartsOption"
import { structuralProblem } from "../renderReports"
import {
  NO_ROWS,
  drawnOutcome,
  leading,
  notDrawn,
  queryFailed,
  withLeftOutStatements,
  type DrawOutcome,
} from "../drawOutcome"
import {
  drawProblems,
  mappingProblem,
  type DrawResolution,
} from "./drawCanvasUtils"
import { queryLabel } from "../queryPreview"
import { missingColumnNames } from "../../../../utils/questdb/columnBindings"

export const NOTHING_TO_DRAW =
  "Nothing to draw: the chart settings select no column of the result."
export const NO_HEATMAP_CELLS = "No numeric cell values to draw."

export type PresetDrawInput = {
  // The statements that returned rows, and each statement's error (null for
  // one that succeeded).
  statements?: (import("../visuals/statementRows").StatementRows | null)[]
  results: QueryExecResult[]
  statementErrors: (string | null)[] | undefined
  resolution: DrawResolution
  config: ChartConfig | undefined
  formats: ColumnFormats
  context: Omit<ChartContext, "formats">
}

type PresetDraw = {
  option: EChartsOption
  outcome: DrawOutcome
  guideWarnings?: string[]
}

/** A preset chart's option, and what drawing it shows: the pane and report. */
export const presetDraw = (input: PresetDrawInput): PresetDraw => {
  const drawn = draw(input)
  if (input.config?.singleQuery !== undefined) return drawn
  return {
    ...drawn,
    outcome: withLeftOutStatements(drawn.outcome, input.statementErrors),
  }
}

const draw = ({
  results,
  statements,
  statementErrors,
  resolution,
  config,
  formats,
  context,
}: PresetDrawInput): PresetDraw => {
  const source = config?.singleQuery
  const error =
    source !== undefined
      ? statementErrors?.[source]
      : statementErrors?.find((e): e is string => e !== null)
  const guideWarnings: string[] = []
  const built = buildPresetChart(
    statements
      ? { ...resolution.chart, guideSources: statements }
      : resolution.chart,
    resolution.renderQueries,
    {
      ...context,
      notebook: true,
      onGuideProblem: (message) => guideWarnings.push(message),
      formats,
    },
  )
  const { option, marks } = built
  if (source !== undefined && !resolution.tabs.some((t) => t.index === source))
    return {
      option,
      outcome: notDrawn(
        error ? "failed" : "empty",
        `${queryLabel(source)}: ${error ?? "No result rows."}`,
      ),
    }
  if (source !== undefined) {
    const tab = resolution.tabs.find((t) => t.index === source)
    const query = config?.queries[source]
    const roles =
      query?.heatmap && query.type === "heatmap"
        ? query.heatmap
        : query?.type === "boxplot"
          ? query.box
          : query?.type === "rangeBar"
            ? query.range
            : undefined
    const mapped = [
      config?.xColumn,
      ...(query?.type === "pie"
        ? [query.yColumns[0]]
        : Object.values(roles ?? {})),
    ]
    const missing = missingColumnNames(
      tab?.columns ?? [],
      mapped.filter((name): name is string => !!name),
    )
    if (missing.length)
      return {
        option: {},
        outcome: notDrawn(
          "refused",
          tab && query
            ? mappingProblem(tab, query, missing)
            : `${queryLabel(source)} is missing column: ${missing.join(", ")}.`,
          { structural: true },
        ),
      }
  }
  if (
    results.length === 0 ||
    (config?.references?.some((r) => r.source !== undefined) &&
      !resolution.renderQueries.length)
  )
    return {
      option,
      outcome: error
        ? notDrawn("failed", queryFailed(error))
        : notDrawn("empty", NO_ROWS, { structural: true }),
    }
  const problems = [
    ...drawProblems(resolution, config),
    ...guideWarnings.map((message) => ({
      message,
      severity: "warning" as const,
    })),
  ]
  if (built.refusal) {
    return {
      option,
      outcome: notDrawn("refused", built.refusal, {
        structural: true,
        rest: problems,
      }),
    }
  }
  // Rows, but no mark drawn from them: a column the settings name is not in
  // the result, or no statement draws a series. A failed statement is the
  // likelier reason when there is one.
  if (marks.points === 0) {
    if (error)
      return {
        option,
        outcome: notDrawn("failed", queryFailed(error), { rest: problems }),
      }
    if (marks.hasSeries)
      return {
        option,
        outcome: notDrawn(
          "empty",
          resolution.renderQueries[0]?.type === "heatmap"
            ? NO_HEATMAP_CELLS
            : "No plottable values in the selected columns.",
          { rest: problems },
        ),
      }
    const lead =
      problems.find((p) => p.severity === "error") ??
      problems[0] ??
      structuralProblem({ message: NOTHING_TO_DRAW, severity: "error" })
    return {
      option,
      outcome: notDrawn("refused", lead.message, {
        first: lead,
        rest: leading(lead, problems).slice(1),
      }),
    }
  }
  return {
    option,
    guideWarnings,
    outcome: drawnOutcome(
      {
        series: marks.series,
        points: marks.points,
        events: (resolution.chart.events ?? []).reduce(
          (n, e) => n + (e.partial ? 0 : e.dataset.length),
          0,
        ),
      },
      problems,
    ),
  }
}
