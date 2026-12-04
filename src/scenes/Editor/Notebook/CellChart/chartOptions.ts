import {
  isGuideOnly,
  resolveOhlc,
  resolveRoles,
  type QueryTab,
} from "../DrawCanvas/drawCanvasUtils"
import { drawsAlone, hasValueSeries } from "./buildEchartsOption"
import { groupColumns } from "./inferChartConfig"
import type { ChartConfig, ChartType, QueryChart } from "./chartTypes"

const LYING_TYPES: ChartType[] = ["bar", "stackedBar", "rangeBar"]

const asDrawn = (q: QueryChart, tab: QueryTab, xColumn: string | null) => ({
  index: tab.index,
  type: q.type,
  roles: resolveRoles(q, tab.columns, xColumn),
  yColumns: q.yColumns,
  ohlc: resolveOhlc(q, tab.columns),
  xColumn,
  columns: tab.columns,
  axis: q.axis ?? ("left" as const),
})

/** Chart-wide options available for the series that share the plot. */
export const chartOptionsOffered = (chart: ChartConfig, tabs: QueryTab[]) => {
  const isSeries = (tab: QueryTab) =>
    chart.queries[tab.index]?.type !== "events" &&
    !isGuideOnly(chart, tab.index, chart.queries.length)
  const anchorTab = tabs.find(
    (tab) =>
      (chart.singleQuery === undefined || tab.index === chart.singleQuery) &&
      isSeries(tab),
  )
  // The queries the chart draws: enabled, on the first query's x-axis.
  const drawn = tabs.flatMap((t) => {
    const q = chart.queries[t.index]
    return (chart.singleQuery === undefined
      ? t.compatible
      : t.index === chart.singleQuery) &&
      q &&
      (t === anchorTab || q.enabled !== false) &&
      isSeries(t)
      ? [
          asDrawn(
            q,
            t,
            t === anchorTab ? (chart.xColumn ?? t.xColumn) : t.xColumn,
          ),
        ]
      : []
  })
  const anchor = drawn[0]
  const numericX =
    anchorTab != null &&
    groupColumns(anchorTab.columns).numeric.some(
      ({ name }) => name === (chart.xColumn ?? anchorTab.xColumn),
    )
  // A pie draws alone only as the only query; next to others it is left out.
  const ownAxes =
    anchor !== undefined &&
    drawsAlone(anchor) &&
    (anchor.type !== "pie" || drawn.length === 1)
  const valueAxes = ownAxes
    ? []
    : (["left", "right"] as const).filter((side) =>
        drawn.some((q) => q.axis === side && hasValueSeries(q)),
      )
  return {
    valueAxes,
    hasCartesianAxes: !ownAxes && drawn.some((q) => !drawsAlone(q)),
    // The standalone result chart keeps its existing query-scoped controls.
    rightAxisQueryIndex:
      chart.singleQuery === undefined && !ownAxes
        ? drawn.find((q) => q.axis === "right" && !drawsAlone(q))?.index
        : undefined,
    lieDown:
      drawn.length > 0 &&
      !numericX &&
      !ownAxes &&
      drawn.every((q) => LYING_TYPES.includes(q.type)),
  }
}

/** The chart without options that do not apply to it, as it is saved. */
export const withoutUnofferedOptions = (
  chart: ChartConfig,
  tabs: QueryTab[],
): ChartConfig => {
  // No tab means we cannot assess availability from the current results.
  if (tabs.length === 0) return chart
  const offered = chartOptionsOffered(chart, tabs)
  const next = { ...chart }
  if (!offered.lieDown) delete next.horizontal
  return next
}
