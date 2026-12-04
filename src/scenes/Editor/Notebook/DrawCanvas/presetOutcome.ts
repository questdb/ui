import type { EChartsOption } from "echarts"
import type { CellInteractions } from "../../../../store/notebook"
import type { ColumnFormats } from "../../../../utils/formats/columnFormat"
import type { ChartConfig } from "../CellChart/chartTypes"
import {
  buildPresetChart,
  type ChartContext,
  type ResolvedQuery,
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
import {
  drawProblems,
  type ChartResult,
  type DrawResolution,
} from "./drawCanvasUtils"

export const NOTHING_TO_DRAW =
  "Nothing to draw: the chart settings select no column of the result."

type ChartResults = Extract<ChartResult, { kind: "settled" }>["results"]

export type PresetDrawInput = {
  // The statements that returned rows, and each statement's error (null for
  // one that succeeded).
  statements?: (import("../visuals/statementRows").StatementRows | null)[]
  results: ChartResults
  statementErrors: (string | null)[] | undefined
  resolution: DrawResolution
  config: ChartConfig | undefined
  formats: ColumnFormats
  context: Omit<ChartContext, "formats">
  interactions: CellInteractions | undefined
}

type PresetDraw = {
  option: EChartsOption
  outcome: DrawOutcome
  warnings?: string[]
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
  interactions,
}: PresetDrawInput): PresetDraw => {
  const source = config?.singleQuery
  const error =
    source !== undefined
      ? statementErrors?.[source]
      : statementErrors?.find((e): e is string => e !== null)
  const warnings: string[] = []
  const built = buildPresetChart(
    statements
      ? { ...resolution.chart, guideSources: statements }
      : resolution.chart,
    resolution.renderQueries,
    {
      ...context,
      notebook: true,
      onGuideProblem: (message) => warnings.push(message),
      formats,
    },
  )
  const option = withBrush(built.option, interactions)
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
    ...drawProblems(resolution, config),
    ...warnings.map((message) => ({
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
  if (built.partialHeatmap) {
    const message = partialHeatmapWarning(built.partialHeatmap, results)
    warnings.push(message)
    problems.push({ message, severity: "warning" })
  }
  return {
    option,
    warnings,
    outcome: drawnOutcome(
      {
        series: dataSeries.length,
        points: dataSeries.reduce((n, s) => n + (s.data?.length ?? 0), 0),
        events: (resolution.chart.events ?? []).reduce(
          (n, e) => n + (e.partial ? 0 : e.dataset.length),
          0,
        ),
      },
      problems,
    ),
  }
}

// The resolved query uses the result's dataset directly. Match it as well as
// the slot so a skipped statement or a repeated SQL string cannot supply the count.
const partialHeatmapWarning = (
  heatmap: ResolvedQuery,
  results: ChartResults,
): string => {
  const matching = results.filter(
    (result) =>
      result.dataset === heatmap.dataset &&
      (result.statementIndex === undefined ||
        result.statementIndex === heatmap.index),
  )
  const total = matching.length === 1 ? matching[0].count : undefined
  const shown = heatmap.dataset.length
  const detail =
    typeof total === "number" && total > shown
      ? `only ${shown.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} rows`
      : "an incomplete result"
  return `The Q${heatmap.index + 1} heatmap and its color scale use ${detail}. Narrow the query or aggregate in SQL to draw the complete result.`
}
