import type { EChartsOption } from "echarts"
import type { QueryExecResult } from "../../../../hooks/useQueryExecution"
import type { CellInteractions } from "../../../../store/notebook"
import type { ColumnFormats } from "../../../../utils/formats/columnFormat"
import type { ChartConfig } from "../CellChart/chartTypes"
import {
  buildEchartsOption,
  sharesProblem,
  type ChartContext,
} from "../CellChart/buildEchartsOption"
import { structuralProblem } from "../renderReports"
import { withBrush } from "../interactions/chartInteractions"
import {
  NO_ROWS,
  drawnOutcome,
  leading,
  notDrawn,
  queryFailed,
  withLeftOutStatements,
  type DrawOutcome,
} from "../drawOutcome"
import { drawProblems, type DrawResolution } from "./drawCanvasUtils"

export const NOTHING_TO_DRAW =
  "Nothing to draw: the chart settings select no column of the result."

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
  interactions: CellInteractions | undefined
}

/** A preset chart's option, and what drawing it shows: the pane and report. */
export const presetDraw = (
  input: PresetDrawInput,
): { option: EChartsOption; outcome: DrawOutcome } => {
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
  interactions,
}: PresetDrawInput): { option: EChartsOption; outcome: DrawOutcome } => {
  const source = config?.singleQuery
  const error =
    source !== undefined
      ? statementErrors?.[source]
      : statementErrors?.find((e): e is string => e !== null)
  const guideWarnings: string[] = []
  const option = withBrush(
    buildEchartsOption(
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
    ),
    interactions,
  )
  if (source !== undefined && !resolution.tabs.some((t) => t.index === source))
    return {
      option,
      outcome: notDrawn(
        error ? "failed" : "empty",
        `Q${source + 1}: ${error ?? "No result rows."}`,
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
    const missing = mapped.filter(
      (name) => name && !tab?.columns.some((c) => c.name === name),
    )
    if (missing.length)
      return {
        option: {},
        outcome: notDrawn(
          "refused",
          `Q${source + 1} is missing column: ${missing.join(", ")}.`,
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
    ...drawProblems(resolution, config).map(structuralProblem),
    ...guideWarnings.map((message) => ({
      message,
      severity: "warning" as const,
    })),
  ]
  // A share of a row-capped result, or a stack too large: refused in one
  // place (sharesProblem), for the pane and the report.
  const stack = sharesProblem(resolution.renderQueries)
  if (stack) {
    const lead = problems.find((p) => p.message === stack) ?? {
      message: stack,
      severity: "error" as const,
    }
    return {
      option,
      outcome: notDrawn("refused", stack, {
        first: lead,
        rest: problems.filter((p) => p !== lead),
      }),
    }
  }
  const series = (Array.isArray(option.series) ? option.series : []) as {
    id?: string
    markLine?: unknown
    markArea?: unknown
    data?: unknown[]
  }[]
  // Marker-only series decorate the plot without drawing result rows.
  const dataSeries = series.filter(
    (s) =>
      !s.id?.startsWith("guide-slots-") &&
      (s.data?.length || !(s.markLine || s.markArea)),
  )
  // Rows, but no mark drawn from them: a column the settings name is not in
  // the result, or no statement draws a series. A failed statement is the
  // likelier reason when there is one.
  if (dataSeries.every((s) => (s.data?.length ?? 0) === 0)) {
    if (error)
      return {
        option,
        outcome: notDrawn("failed", queryFailed(error), { rest: problems }),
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
    outcome: drawnOutcome(
      {
        series: dataSeries.length,
        points: dataSeries.reduce((n, s) => n + (s.data?.length ?? 0), 0),
        events: (resolution.chart.events ?? []).reduce(
          (n, e) => n + e.dataset.length,
          0,
        ),
      },
      problems,
    ),
  }
}
