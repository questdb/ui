import { missingColumnNames } from "../../../../utils/questdb/columnBindings"
import { applyChartGuides } from "../CellChart/chartGuides"
import type { ChartReference } from "../CellChart/chartTypes"
import type { EChartsOption } from "echarts"
import type { ColorShape } from "../../../../types/styled"
import type { ColumnFormats } from "../../../../utils/formats/columnFormat"
import type { VisualConfig } from "../CellChart/chartTypes"
import { structuralProblem, type RenderProblem } from "../renderReports"
import { boundColumnProblem } from "../interactions/selection"
import {
  LOADING_MAP,
  MAP_LOAD_FAILED,
  NO_ROWS,
  drawnOutcome,
  notDrawn,
  queryFailed,
  type DrawOutcome,
} from "../drawOutcome"
import type { StatementRows } from "./statementRows"
import { visualColumnsOf, incompleteResultProblem } from "./visualCatalog"
import {
  chordOption,
  footprintOption,
  gaugeOption,
  graphOption,
  liquidityHeatmapOption,
  mapOption,
  sankeyOption,
  stateTimelineOption,
  sunburstOption,
  treemapOption,
  volumeProfileOption,
  type VisualBuild,
  type VisualContext,
} from "./visualOptions"
import { orderBookDrawn, orderBookRead, type OrderBookRead } from "./OrderBook"
import { statTiles, type StatTilesRead } from "./StatTiles"
import { bulletRows, type BulletRows } from "./Bullets"
import { parsePlan, planLines, type PlanNode } from "./PlanTree"
import { readStateSegments, type StateSegments } from "./stateSegments"

// What a visual shows, decided once from its statements: the outcome the
// pane renders and the report carries, and what the pane draws (an ECharts
// option, or the rows an HTML component was read into). The components draw
// the read they are given; they do not read the rows again.

const ECHARTS_VISUALS: Partial<
  Record<VisualConfig["type"], (ctx: VisualContext) => VisualBuild>
> = {
  gauge: gaugeOption,
  stateTimeline: stateTimelineOption,
  treemap: treemapOption,
  sunburst: sunburstOption,
  graph: graphOption,
  sankey: sankeyOption,
  chord: chordOption,
  map: mapOption,
  liquidityHeatmap: liquidityHeatmapOption,
  volumeProfile: volumeProfileOption,
  footprint: footprintOption,
}

// Visuals a click on which sets nothing.
const UNCLICKABLE_VISUALS: ReadonlySet<VisualConfig["type"]> = new Set([
  "bullet",
  "planTree",
])

/** What a visual's pane draws once it is drawn. */
export type VisualRead =
  | { kind: "echarts"; option: EChartsOption; guideWarnings: string[] }
  | { kind: "stat"; read: StatTilesRead }
  | { kind: "bullet"; read: BulletRows }
  | { kind: "uptime"; read: StateSegments }
  | { kind: "planTree"; tree: PlanNode[] }
  | { kind: "orderBook"; read: OrderBookRead }

export type VisualDraw = {
  outcome: DrawOutcome
  read: VisualRead | null
}

export type VisualDrawInput = {
  references?: ChartReference[]
  visual: VisualConfig
  statements: (StatementRows | null)[]
  statementErrors?: (string | null)[]
  // The world map a map visual draws on.
  mapStatus: "ready" | "loading" | "error"
  colors: ColorShape
  formats: ColumnFormats
  // The column a click writes, when bound.
  clickColumn?: string
}

const error = (message: string): RenderProblem => ({
  message,
  severity: "error",
})

// An empty side is valid when the selected result has levels for the other side.
const orderBookDraw = (
  { visual, statements }: VisualDrawInput,
  drawn: DrawOutcome["drawn"],
): VisualDraw => {
  const read = orderBookRead(
    statements,
    visual.columns,
    visual.book,
    visual.source,
  )
  const report = orderBookDrawn(read)
  const problems = report.problems
  if (read.asks.levels.length + read.bids.levels.length > 0)
    return {
      outcome: drawnOutcome({ ...drawn, ...report.drawn }, problems),
      read: { kind: "orderBook", read },
    }
  const lead = problems.find((p) => p.severity === "error")
  if (!lead) {
    const unmatched = statements[visual.source ?? 0]?.rows.length
    const message = unmatched
      ? "No matching price levels. Check the side values and price and size columns."
      : NO_ROWS
    return { outcome: notDrawn("empty", message, { drawn }), read: null }
  }
  return {
    outcome: notDrawn("refused", lead.message, {
      drawn,
      first: lead,
      rest: problems.filter((p) => p !== lead),
    }),
    read: null,
  }
}

const readVisual = (
  input: VisualDrawInput,
  drawn: DrawOutcome["drawn"],
): VisualDraw => {
  const { visual, statements, colors, formats } = input
  const rows = statements[visual.source ?? 0] ?? null
  const builder = ECHARTS_VISUALS[visual.type]
  if (builder) {
    const build = builder({ visual, statements, colors, formats })
    if (!build.option) {
      const lead = build.problems[0] ?? error("Nothing to draw.")
      return {
        outcome: notDrawn("refused", lead.message, {
          drawn: { ...drawn, ...build.drawn },
          first: lead,
          rest: build.problems.slice(1),
        }),
        read: null,
      }
    }
    const guideWarnings: string[] = []
    const option =
      build.option.xAxis && build.option.yAxis
        ? applyChartGuides(
            build.option,
            input.references,
            statements,
            colors,
            false,
            (message) => guideWarnings.push(message),
            visual.type === "footprint",
          )
        : build.option
    return {
      outcome: drawnOutcome({ ...drawn, ...build.drawn }, [
        ...build.problems,
        ...guideWarnings.map((message) => ({
          message,
          severity: "warning" as const,
        })),
      ]),
      read: { kind: "echarts", option, guideWarnings },
    }
  }
  switch (visual.type) {
    case "stat": {
      const read = statTiles(visual, statements)
      const problems = [...read.problems]
      if (read.tiles.length === 0)
        return {
          outcome: notDrawn("refused", problems[0]?.message ?? NO_ROWS, {
            drawn,
            first: problems[0],
            rest: problems.slice(1),
          }),
          read: null,
        }
      if (read.limitNotice)
        problems.push({ message: read.limitNotice, severity: "warning" })
      return {
        outcome: drawnOutcome({ ...drawn, tiles: read.tiles.length }, problems),
        read: { kind: "stat", read },
      }
    }
    case "bullet": {
      const read = bulletRows(visual, rows)
      if ("error" in read)
        return {
          outcome: notDrawn("refused", read.error, { drawn }),
          read: null,
        }
      return {
        outcome: drawnOutcome(
          {
            ...drawn,
            bars: read.rows.rows.length,
            targets: read.targetIdx >= 0,
          },
          [],
        ),
        read: { kind: "bullet", read },
      }
    }
    case "uptime": {
      const read = readStateSegments(visual, rows)
      if (typeof read === "string")
        return { outcome: notDrawn("refused", read, { drawn }), read: null }
      return {
        outcome: drawnOutcome(
          {
            ...drawn,
            lanes: read.lanes.length,
            states: read.states.length,
            segments: read.segments.length,
          },
          [],
        ),
        read: { kind: "uptime", read },
      }
    }
    case "planTree": {
      const tree = parsePlan(planLines(visual, rows))
      if (tree.length === 0)
        return {
          outcome: notDrawn(
            "refused",
            "No plan lines: run EXPLAIN <query> in the cell.",
            { drawn: { ...drawn, operators: 0 } },
          ),
          read: null,
        }
      return {
        outcome: drawnOutcome({ ...drawn, operators: tree.length }, []),
        read: { kind: "planTree", tree },
      }
    }
    default:
      return {
        outcome: notDrawn("refused", "Nothing to draw.", { drawn }),
        read: null,
      }
  }
}

/** Read a built-in visualization from its selected statement. */
export const visualDraw = (input: VisualDrawInput): VisualDraw => {
  const { visual, statements, statementErrors, mapStatus, clickColumn } = input
  const typed = { type: visual.type }
  const primaryError = statementErrors?.[visual.source ?? 0] ?? null
  if (primaryError !== null)
    return {
      outcome: notDrawn("failed", queryFailed(primaryError), { drawn: typed }),
      read: null,
    }
  const main = statements[visual.source ?? 0]
  if (visual.source !== undefined && !main)
    return {
      outcome: notDrawn("refused", `Q${visual.source + 1} has no result.`, {
        drawn: typed,
      }),
      read: null,
    }
  let missing: string[] = []
  if (main && visual.columns) {
    const active =
      visual.type === "map"
        ? visualColumnsOf(visual, main.columns)
        : visual.columns
    missing = missingColumnNames(main.columns, Object.values(active).flat())
    if (
      missing.length &&
      visual.type !== "orderBook" &&
      visual.source !== undefined
    )
      return {
        outcome: notDrawn(
          "refused",
          `Q${(visual.source ?? 0) + 1} is missing column ${missing.join(", ")}.`,
          { drawn: typed, structural: true },
        ),
        read: null,
      }
  }
  const incomplete = incompleteResultProblem(visual, statements)
  let draw: VisualDraw
  if (incomplete) {
    draw = {
      outcome: notDrawn("refused", incomplete, { drawn: typed }),
      read: null,
    }
  } else if (mapStatus === "error") {
    return {
      outcome: notDrawn("failed", MAP_LOAD_FAILED, {
        drawn: typed,
        structural: true,
      }),
      read: null,
    }
  } else if (mapStatus === "loading") {
    return {
      outcome: notDrawn("waiting", LOADING_MAP, { drawn: typed }),
      read: null,
    }
  } else if (visual.type === "orderBook") {
    draw = orderBookDraw(input, typed)
  } else if (!statements[visual.source ?? 0]?.rows.length) {
    draw = {
      outcome: notDrawn("empty", NO_ROWS, { drawn: typed, structural: true }),
      read: null,
    }
  } else {
    draw = readVisual(input, typed)
  }
  // A click bound to a column no statement returns writes nothing.
  const clickProblem = UNCLICKABLE_VISUALS.has(visual.type)
    ? undefined
    : boundColumnProblem(clickColumn, [main ?? null])
  const mappingProblem =
    missing.length > 0 && draw.outcome.status === "drawn"
      ? `Q${(visual.source ?? 0) + 1} is missing column ${missing.join(", ")}.`
      : undefined
  if (
    (!clickProblem && !mappingProblem) ||
    incomplete ||
    draw.outcome.status === "failed"
  )
    return draw
  const problems = [
    ...draw.outcome.problems,
    ...(clickProblem ? [structuralProblem(error(clickProblem))] : []),
    ...(mappingProblem
      ? [structuralProblem({ message: mappingProblem, severity: "warning" })]
      : []),
  ]
  return {
    ...draw,
    outcome: {
      ...draw.outcome,
      problems,
      message: draw.outcome.message ?? clickProblem ?? mappingProblem,
    },
  }
}
