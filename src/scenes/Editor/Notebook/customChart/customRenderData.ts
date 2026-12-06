import type { EChartsType } from "echarts"
import type { PlotSource, SourceRows } from "./buildCustomOption"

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
    getRawIndex(index: number): number
    getRawDataItem(index: number): unknown
  }
}

type Model = {
  eachRawSeries(
    visit: (series: MaterializedSeries, index: number) => void,
  ): void
  getComponent(
    type: "dataset",
    index: number,
  ): { get(key: "source"): unknown } | undefined
}

/** Raw series data is already transformed, but has not been filtered by zoom
 * or legend selection. ECharts' coordinate validity also excludes NULL Y.
 * Rows count each statement row a drawn item is drawn from once, however many
 * series or bindings draw it; items ECharts adds (a map's other regions, a
 * hierarchy's root) are drawn from no rows. */
export const customRenderData = (
  instance: EChartsType,
  plots: PlotSource[],
): CustomRenderData => {
  const model = (instance as unknown as { getModel(): Model }).getModel()
  const drawnRows = new Map<number, Set<number>>()
  const add = (sources: SourceRows) => {
    for (const { query, rows } of sources) {
      let seen = drawnRows.get(query)
      if (!seen) drawnRows.set(query, (seen = new Set()))
      for (const row of rows) seen.add(row)
    }
  }
  // Transforms keep a dataset's row items, so an item finds its row.
  const rootRows = new Map<number, Map<unknown, number>>()
  const rowIndexes = (root: number) => {
    let rows = rootRows.get(root)
    if (!rows) {
      const source = model.getComponent("dataset", root)?.get("source")
      rows = new Map(
        Array.isArray(source)
          ? source.flatMap((row: unknown, index) =>
              typeof row === "object" && row !== null ? [[row, index]] : [],
            )
          : [],
      )
      rootRows.set(root, rows)
    }
    return rows
  }
  let series = 0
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
    let unknown = false
    for (let i = first; i < count; i++) {
      if (checkCoordinates && !data.hasValue(i)) continue
      drawn++
      if (unknown || !plot.rowsOf) {
        unknown = true
        continue
      }
      const at =
        plot.root === undefined
          ? data.getRawIndex(i)
          : rowIndexes(plot.root).get(data.getRawDataItem(i))
      if (at === undefined) unknown = true
      else add(plot.rowsOf(at))
    }
    if (drawn > 0) series++
    // Items that cannot be traced to their rows are drawn from all of them.
    if (unknown && plot.all) add(plot.all())
  })
  let datasets = 0
  let rows = 0
  for (const seen of drawnRows.values())
    if (seen.size > 0) {
      datasets++
      rows += seen.size
    }
  return { series, datasets, rows, hasItems }
}
