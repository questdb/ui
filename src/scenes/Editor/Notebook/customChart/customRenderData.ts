import type { EChartsType } from "echarts"
import type { PlotSource } from "./buildCustomOption"

export type CustomRenderData = {
  series: number
  datasets: number
  rows: number
  hasItems: boolean
}

const COORDINATE_SERIES = new Set([
  "line",
  "bar",
  "pictorialBar",
  "scatter",
  "effectScatter",
  "heatmap",
  "candlestick",
  "boxplot",
  "parallel",
  "custom",
])
const VIRTUAL_ROOT_SERIES = new Set(["tree", "treemap", "sunburst"])

type MaterializedSeries = {
  subType: string
  getRawData(): {
    count(): number
    hasValue(index: number): boolean
  }
}

/** Raw series data is already transformed, but has not been filtered by zoom
 * or legend selection. ECharts' coordinate validity also excludes NULL Y. */
export const customRenderData = (
  instance: EChartsType,
  plots: PlotSource[],
): CustomRenderData => {
  const model = (
    instance as unknown as {
      getModel(): {
        eachRawSeries(
          visit: (series: MaterializedSeries, index: number) => void,
        ): void
      }
    }
  ).getModel()
  const datasets = new Map<number, Set<number>>()
  const inlineStatements = new Set<number>()
  let series = 0
  let rows = 0
  let hasItems = false
  model.eachRawSeries((item, index) => {
    const plot = plots[index]
    if (!plot || plot.missing) return
    const data = item.getRawData()
    const count = data.count()
    // Tree series insert a synthetic root even when they have no source data.
    const first = VIRTUAL_ROOT_SERIES.has(item.subType) ? 1 : 0
    if (count > first) hasItems = true
    const checkCoordinates = COORDINATE_SERIES.has(item.subType)
    let drawn = 0
    for (let i = first; i < count; i++) {
      if (checkCoordinates && !data.hasValue(i)) continue
      drawn++
      if (plot.dataset === undefined) continue
      let seen = datasets.get(plot.dataset)
      if (!seen) datasets.set(plot.dataset, (seen = new Set()))
      seen.add(i)
    }
    if (drawn > 0) {
      series++
      if (plot.dataset === undefined)
        for (const statement of plot.statements) inlineStatements.add(statement)
    }
    if (plot.dataset === undefined) rows += drawn
  })
  for (const seen of datasets.values()) rows += seen.size
  return {
    series,
    datasets: datasets.size + inlineStatements.size,
    rows,
    hasItems,
  }
}
