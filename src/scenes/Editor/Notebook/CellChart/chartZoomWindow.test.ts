import { afterEach, describe, expect, it } from "vitest"
import { SVGRenderer } from "echarts/renderers"
import { echarts } from "./echartsSetup"
import type { EChartsOption } from "echarts"
import { withZoomDensity } from "./buildEchartsOption"
import { zoomAction, zoomWindowOf, type ZoomWindow } from "./chartZoomWindow"

echarts.use(SVGRenderer)

type Chart = ReturnType<typeof echarts.init>

const charts: Chart[] = []
afterEach(() => charts.splice(0).forEach((chart) => chart.dispose()))

// A line over `rows` points at x = 0..rows-1, with the notebook's zoom controls.
const optionFor = (rows: number) =>
  withZoomDensity(
    {
      animation: false,
      dataset: {
        source: Array.from({ length: rows }, (_, i) => [i, Math.sin(i / 10)]),
      },
      xAxis: { type: "value", min: "dataMin", max: "dataMax" },
      yAxis: { type: "value" },
      series: [{ type: "line", encode: { x: 0, y: 1 }, showSymbol: false }],
    } as EChartsOption,
    { slider: true, wheel: true },
  )

const mount = (rows: number): Chart => {
  const chart = echarts.init(null, undefined, {
    renderer: "svg",
    ssr: true,
    width: 800,
    height: 300,
  })
  chart.setOption(optionFor(rows))
  charts.push(chart)
  return chart
}

type AxisModel = { axis: { scale: { getExtent: () => [number, number] } } }
type ChartModel = {
  getComponent: (type: string, index: number) => AxisModel
  eachComponent: (
    query: { mainType: string; subType: string },
    visit: (model: { id: string }) => void,
  ) => void
}
const modelOf = (chart: Chart) =>
  (chart as unknown as { getModel: () => ChartModel }).getModel()

const shownRange = (chart: Chart) =>
  modelOf(chart).getComponent("xAxis", 0).axis.scale.getExtent().map(Math.round)

// Zooms like the console's chart does, and returns the window it stores.
const zoom = (chart: Chart, payload: Record<string, unknown>): ZoomWindow => {
  let event: unknown
  chart.on("datazoom", (params: unknown) => {
    event = params
  })
  chart.dispatchAction({ type: "dataZoom", ...payload })
  const window = zoomWindowOf(
    chart.getOption() as { dataZoom?: unknown },
    event,
  )
  if (!window) throw new Error("no zoom window")
  return window
}

// A range dragged on the plot, as the toolbox's select zoom dispatches it.
const dragSelect = (chart: Chart, startValue: number, endValue: number) => {
  let selectId: string | undefined
  modelOf(chart).eachComponent(
    { mainType: "dataZoom", subType: "select" },
    (model) => {
      selectId = model.id
    },
  )
  return zoom(chart, {
    from: "toolbox",
    batch: [{ dataZoomId: selectId, startValue, endValue }],
  })
}

describe("chart zoom window", () => {
  it("keeps a dragged range through refreshes and a remount", () => {
    // Given a chart zoomed to a dragged range
    const chart = mount(1000)
    const stored = dragSelect(chart, 400, 600)
    expect(shownRange(chart)).toEqual([400, 600])

    // When a refresh brings more rows, and the chart mounts again
    chart.setOption(optionFor(2000))
    const remounted = mount(2000)
    remounted.dispatchAction(zoomAction(stored))

    // Then both show the range the user dragged
    expect(shownRange(chart)).toEqual([400, 600])
    expect(shownRange(remounted)).toEqual([400, 600])
  })

  it("keeps a wheel or slider zoom as a share of the axis", () => {
    // Given a chart zoomed by percent, as the wheel and the slider do
    const chart = mount(1000)
    const stored = zoom(chart, { start: 40, end: 60 })
    expect(stored.values).toBeUndefined()

    // When a refresh brings more rows, and the chart mounts again
    chart.setOption(optionFor(2000))
    const remounted = mount(2000)
    remounted.dispatchAction(zoomAction(stored))

    // Then the remounted chart shows what the refreshed one shows
    expect(shownRange(remounted)).toEqual(shownRange(chart))
  })
})
