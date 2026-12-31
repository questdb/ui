// @vitest-environment jsdom
import type { EChartsOption } from "echarts"
import { expect, it, vi } from "vitest"
import { darkTheme } from "../../../../theme"
import {
  buildEchartsOption,
  withZoomDensity,
} from "../CellChart/buildEchartsOption"
import { echarts } from "../CellChart/echartsSetup"
import { fitVolumePane } from "../CellChart/volumePane"
import { resolveDraw, toChartResult } from "../DrawCanvas/drawCanvasUtils"
import { joinChartSync, setChartSync } from "./chartSync"

const stubCanvasContext = () =>
  vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockImplementation(function (this: HTMLCanvasElement) {
      return new Proxy(
        { canvas: this, measureText: (s: string) => ({ width: s.length * 7 }) },
        {
          get: (target, key): unknown =>
            (Reflect.get(target, key) as unknown) ?? (() => undefined),
        },
      ) as unknown as CanvasRenderingContext2D
    } as unknown as typeof HTMLCanvasElement.prototype.getContext)

const visibleTooltips = (host: HTMLElement) =>
  Array.from(host.querySelectorAll("div")).filter(
    (el) =>
      !!el.textContent &&
      el.style.display === "block" &&
      el.style.visibility !== "hidden" &&
      el.style.opacity !== "0",
  )

it("syncs a peer’s pointer without showing its tooltip in crosshair-only mode", () => {
  vi.useFakeTimers()
  // jsdom has no Canvas2D; this stubs only drawing and text measurement.
  const context = stubCanvasContext()
  const mounted: Array<{
    instance: ReturnType<typeof echarts.init>
    host: HTMLElement
  }> = []
  const leaves: Array<() => void> = []
  const time = "2026-01-01T00:01:00.000Z"
  function chart(metric: string, value: number, middle = time) {
    const query = `select ts, ${metric} from metrics`
    const options = toChartResult(
      {
        activeResultIndex: 0,
        timestamp: 1,
        results: [
          {
            type: "dql",
            query,
            columns: [
              { name: "ts", type: "TIMESTAMP" },
              { name: metric, type: "DOUBLE" },
            ],
            dataset: [
              ["2026-01-01T00:00:00.000Z", value - 1],
              [middle, value],
              ["2026-01-01T00:02:00.000Z", value + 1],
            ],
            count: 3,
            timestamp: 0,
          },
        ],
      },
      [query],
    )
    if (options.kind !== "settled")
      throw new Error(`Unexpected result: ${options.kind}`)
    const resolution = resolveDraw([query], options.results, undefined)
    expect(resolution.renderQueries[0]?.type).toBe("line")
    const option = withZoomDensity(
      buildEchartsOption(resolution.chart, resolution.renderQueries, {
        preciseTimePointer: true,
      }),
      { wheel: true, slider: true },
    )
    expect(option.xAxis).toMatchObject({ type: "time" })
    expect(option.tooltip).toMatchObject({ trigger: "axis" })
    const host = document.createElement("div")
    document.body.append(host)
    const instance = echarts.init(host, undefined, {
      renderer: "canvas",
      width: 640,
      height: 300,
    })
    mounted.push({ instance, host })
    instance.setOption({ ...option, animation: false })
    leaves.push(joinChartSync(42, instance))
    return { instance, host }
  }
  try {
    const source = chart("source_metric", 17)
    const peer = chart("peer_metric", 2718, "2026-01-01T00:01:25.000Z")
    const observedAxes: unknown[] = []
    const peerMoves: unknown[] = []
    source.instance.on("updateAxisPointer", (event) => {
      observedAxes.push(event)
    })
    peer.instance.on("updateAxisPointer", (event) => {
      peerMoves.push(event)
    })
    const target = source.host.querySelector("canvas")!
    const x = source.instance.convertToPixel(
      { xAxisIndex: 0 },
      Date.parse(time),
    )
    const y = 150
    expect(source.instance.containPixel({ gridIndex: 0 }, [x, y])).toBe(true)
    expect(peer.instance.containPixel({ gridIndex: 0 }, [x, y])).toBe(true)
    const hover = () => {
      target.dispatchEvent(
        new MouseEvent("mousemove", { bubbles: true, clientX: x, clientY: y }),
      )
      vi.advanceTimersByTime(800)
    }
    setChartSync(42, { crosshair: "off", zoom: false })
    hover()
    expect(observedAxes.at(-1)).toMatchObject({
      axesInfo: [{ axisDim: "x", axisIndex: 0, value: Date.parse(time) }],
    })
    expect(visibleTooltips(source.host)[0]?.textContent).toContain(
      "source_metric",
    )
    expect(peerMoves).toHaveLength(0)
    expect(visibleTooltips(peer.host)).toHaveLength(0)

    setChartSync(42, { crosshair: "line", zoom: false })
    hover()
    expect(peerMoves.at(-1)).toMatchObject({
      axesInfo: [{ axisDim: "x", axisIndex: 0, value: Date.parse(time) }],
    })
    expect(visibleTooltips(peer.host)).toHaveLength(0)

    setChartSync(42, { crosshair: "tooltip", zoom: false })
    hover()
    expect(visibleTooltips(peer.host)[0]?.textContent).toContain("peer_metric")
  } finally {
    for (const leave of leaves) leave()
    setChartSync(42, undefined)
    for (const { instance, host } of mounted) {
      instance.dispose()
      host.remove()
    }
    context.mockRestore()
    vi.useRealTimers()
  }
})

const T0 = Date.parse("2026-01-01T00:00:00.000Z")
const minuteIso = (minute: number) =>
  new Date(T0 + minute * 60_000).toISOString()

const ohlcvOptionAt = (height: number): EChartsOption => {
  const query = "select ts, open, high, low, close, volume from bars"
  const dataset = Array.from({ length: 10 }, (_, i) => [
    minuteIso(i),
    10 + i,
    12 + i,
    9 + i,
    11 + i,
    500 + i * 10,
  ])
  const settled = toChartResult(
    {
      activeResultIndex: 0,
      timestamp: 1,
      results: [
        {
          type: "dql",
          query,
          columns: [
            { name: "ts", type: "TIMESTAMP" },
            ...["open", "high", "low", "close", "volume"].map((name) => ({
              name,
              type: "DOUBLE",
            })),
          ],
          dataset,
          count: dataset.length,
          timestamp: 0,
        },
      ],
    },
    [query],
  )
  if (settled.kind !== "settled") throw new Error(settled.kind)
  const { chart, renderQueries } = resolveDraw(
    [query],
    settled.results,
    undefined,
  )
  return withZoomDensity(
    fitVolumePane(
      buildEchartsOption(chart, renderQueries, {
        notebook: true,
        colors: darkTheme.color,
        preciseTimePointer: true,
      }),
      { width: 640, height },
    ),
    { wheel: true, slider: true },
  )
}

const percentageMultiGridOption = (): EChartsOption => {
  const points = (base: number) =>
    Array.from({ length: 10 }, (_, i) => [minuteIso(i), base + i])
  return {
    tooltip: { trigger: "axis" },
    axisPointer: { link: [{ xAxisIndex: "all" }] },
    grid: [
      { left: 60, right: 40, top: "5%", height: "35%" },
      { left: 60, right: 40, top: "55%", height: "35%" },
    ],
    xAxis: [
      { type: "time", gridIndex: 0 },
      { type: "time", gridIndex: 1 },
    ],
    yAxis: [
      { type: "value", gridIndex: 0 },
      { type: "value", gridIndex: 1 },
    ],
    series: [
      {
        name: "top_series",
        type: "line",
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: points(100),
      },
      {
        name: "bottom_series",
        type: "line",
        xAxisIndex: 1,
        yAxisIndex: 1,
        data: points(200),
      },
    ],
  }
}

it.each([
  {
    name: "candlestick+volume at 318px (canvas midpoint in inter-pane gap)",
    height: 318,
    peerOption: () => ohlcvOptionAt(318),
    expectedAxes: [
      { axisDim: "x", axisIndex: 0 },
      { axisDim: "y", axisIndex: 0 },
      { axisDim: "x", axisIndex: 1 },
    ],
    expectedTooltip: ["open", "volume"],
  },
  {
    name: "candlestick+volume at 300px (canvas midpoint in volume pane)",
    height: 300,
    peerOption: () => ohlcvOptionAt(300),
    expectedAxes: [
      { axisDim: "x", axisIndex: 0 },
      { axisDim: "y", axisIndex: 0 },
      { axisDim: "x", axisIndex: 1 },
    ],
    expectedTooltip: ["open", "volume"],
  },
  {
    name: "multi-grid percentage chart (canvas midpoint between grids)",
    height: 300,
    peerOption: percentageMultiGridOption,
    expectedAxes: [
      { axisDim: "x", axisIndex: 0 },
      { axisDim: "x", axisIndex: 1 },
    ],
    expectedTooltip: ["top_series", "bottom_series"],
  },
])(
  "targets the primary grid midpoint when syncing $name",
  ({ height, peerOption, expectedAxes, expectedTooltip }) => {
    vi.useFakeTimers()
    const context = stubCanvasContext()
    const mounted: Array<{
      instance: ReturnType<typeof echarts.init>
      host: HTMLElement
    }> = []
    const leaves: Array<() => void> = []
    const hoverMs = T0 + 4 * 60_000
    const mount = (option: EChartsOption, h: number) => {
      const host = document.createElement("div")
      document.body.append(host)
      const instance = echarts.init(host, undefined, {
        renderer: "canvas",
        width: 640,
        height: h,
      })
      mounted.push({ instance, host })
      instance.setOption({ ...option, animation: false })
      leaves.push(joinChartSync(43, instance))
      return { instance, host }
    }
    try {
      // Given a source time chart and a peer whose primary grid does not span height/2
      const source = mount(
        {
          tooltip: { trigger: "axis" },
          grid: { left: 60, right: 40, top: 40, bottom: 60 },
          xAxis: { type: "time" },
          yAxis: { type: "value" },
          series: [
            {
              name: "source_metric",
              type: "line",
              data: Array.from({ length: 10 }, (_, i) => [
                minuteIso(i),
                50 + i,
              ]),
            },
          ],
        },
        300,
      )
      const peer = mount(peerOption(), height)
      const peerMoves: Array<{
        axesInfo?: Array<{
          axisDim?: string
          axisIndex?: number
          value?: unknown
        }>
      }> = []
      peer.instance.on("updateAxisPointer", (event) => {
        peerMoves.push(event as (typeof peerMoves)[number])
      })
      const target = source.host.querySelector("canvas")!
      const x = source.instance.convertToPixel({ xAxisIndex: 0 }, hoverMs)
      const hover = () => {
        target.dispatchEvent(
          new MouseEvent("mousemove", {
            bubbles: true,
            clientX: x,
            clientY: 120,
          }),
        )
        vi.advanceTimersByTime(800)
      }

      // When hovering the source in crosshair-only mode
      setChartSync(43, { crosshair: "line", zoom: false })
      hover()

      // Then the peer syncs its primary grid and linked panes without showing a tooltip
      const observedAxes = (peerMoves.at(-1)?.axesInfo ?? []).map(
        ({ axisDim, axisIndex, value }) => ({
          axisDim,
          axisIndex,
          ...(axisDim === "x" ? { value } : {}),
        }),
      )
      for (const axis of expectedAxes) {
        expect(observedAxes).toContainEqual(
          axis.axisDim === "x" ? { ...axis, value: hoverMs } : axis,
        )
      }
      expect(observedAxes).toHaveLength(expectedAxes.length)
      expect(visibleTooltips(peer.host)).toHaveLength(0)

      // When hovering the source in shared-tooltip mode
      setChartSync(43, { crosshair: "tooltip", zoom: false })
      hover()

      // Then the peer displays its synced tooltip
      const tooltipText = visibleTooltips(peer.host)[0]?.textContent ?? ""
      for (const label of expectedTooltip) {
        expect(tooltipText).toContain(label)
      }
    } finally {
      for (const leave of leaves) leave()
      setChartSync(43, undefined)
      for (const { instance, host } of mounted) {
        instance.dispose()
        host.remove()
      }
      context.mockRestore()
      vi.useRealTimers()
    }
  },
)
