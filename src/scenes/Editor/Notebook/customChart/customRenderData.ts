import type { EChartsType } from "echarts"
import type { PlotSource } from "./buildCustomOption"

/** What the pane needs from the applied option to choose between the chart
 * and its empty state. It is not reported: ECharts' output is open-ended, so
 * it is not a count of what was drawn. */
export type CustomRenderData = {
  // A plotted series holds an item it can draw.
  drawsSeries: boolean
  // A plotted series holds items, drawable or not.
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
  let drawsSeries = false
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
    for (let i = first; i < count && !drawsSeries; i++)
      if (!checkCoordinates || data.hasValue(i)) drawsSeries = true
  })
  return { drawsSeries, hasItems }
}
