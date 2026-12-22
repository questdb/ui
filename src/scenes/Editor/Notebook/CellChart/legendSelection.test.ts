import { afterEach, describe, expect, it } from "vitest"
import { SVGRenderer } from "echarts/renderers"
import { echarts } from "./echartsSetup"
import type { EChartsOption } from "echarts"
import { withLegendSelection } from "./buildEchartsOption"
import {
  clearChartLegends,
  getChartLegend,
  setChartLegend,
} from "../cellVirtualization/chartLegendStore"

echarts.use(SVGRenderer)

type Chart = ReturnType<typeof echarts.init>

const charts: Chart[] = []
afterEach(() => {
  charts.splice(0).forEach((chart) => chart.dispose())
  clearChartLegends(["cell"])
})

const option: EChartsOption = {
  animation: false,
  legend: { show: true },
  xAxis: { type: "category", data: ["a", "b"] },
  yAxis: { type: "value" },
  series: [
    { name: "price", type: "line", data: [1, 2] },
    { name: "volume", type: "line", data: [3, 4] },
  ],
}

const mount = (chartOption: EChartsOption): Chart => {
  const chart = echarts.init(null, undefined, {
    renderer: "svg",
    ssr: true,
    width: 600,
    height: 300,
  })
  chart.setOption(chartOption)
  charts.push(chart)
  return chart
}

const shownSeries = (chart: Chart) => {
  const [legend] = (
    chart.getOption() as {
      legend: Array<{ selected?: Record<string, boolean> }>
    }
  ).legend
  return ["price", "volume"].filter((name) => legend.selected?.[name] !== false)
}

describe("chart legend selection", () => {
  it("comes back after the chart mounts again", () => {
    // Given a chart whose legend hides one series, as a user click does
    const chart = mount(withLegendSelection(option, getChartLegend("cell")))
    chart.on("legendselectchanged", (event: unknown) => {
      setChartLegend(
        "cell",
        (event as { selected: Record<string, boolean> }).selected,
      )
    })
    chart.dispatchAction({ type: "legendToggleSelect", name: "volume" })

    // When the chart mounts again
    const remounted = mount(withLegendSelection(option, getChartLegend("cell")))

    // Then it hides the same series
    expect(shownSeries(remounted)).toEqual(["price"])
  })

  it("forgets a selection that shows every series", () => {
    setChartLegend("cell", { price: false, volume: true })
    setChartLegend("cell", { price: true, volume: true })

    expect(getChartLegend("cell")).toBeUndefined()
  })
})
