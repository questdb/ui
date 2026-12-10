// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { EChartsOption, EChartsType } from "echarts"
import { ThemeProvider } from "styled-components"
import { expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import { Button } from "../../../../components"
import { darkTheme, lightTheme } from "../../../../theme"
import { ChartRenderer } from "./ChartRenderer"
import {
  clickChartMark,
  instanceIn,
  stubChartLayout,
} from "../DrawCanvas/chartTestHarness"
import { useCellWrapperInteractions } from "../cells/useCellWrapperInteractions"
import { interactionEvents } from "../interactions/chartInteractions"
import { pickOf, withPick } from "../interactions/selection"
import { StatTiles, statTiles } from "../visuals/StatTiles"
import type { VisualConfig } from "./chartTypes"
import { echarts } from "./echartsSetup"
import {
  chartZoomed,
  clearChartZoom,
  setChartZoom,
} from "../cellVirtualization/chartZoomStore"

const setFocusedCell = vi.hoisted(() => vi.fn())
vi.mock("../NotebookProvider", () => ({
  useNotebookBufferId: () => undefined,
  useNotebookActions: () => ({ setFocusedCell }),
}))

const CellFocusHost = ({
  children,
  layoutMode,
}: React.PropsWithChildren<{ layoutMode: "list" | "grid" }>) => {
  const { wrapperRef, wrapperHandlers } = useCellWrapperInteractions({
    cellId: "chart",
    layoutMode,
    isMaximized: false,
    isFocused: false,
  })
  return (
    <div ref={wrapperRef} tabIndex={-1} {...wrapperHandlers}>
      {children}
    </div>
  )
}

it.each(["list", "grid"] as const)(
  "focuses a chart cell in %s mode only if the click does not set a variable",
  async (layoutMode) => {
    // Given a bar chart with one bound mark and one mark without a pick
    setFocusedCell.mockClear()
    stubChartLayout()
    const setVariables = vi.fn()
    const statements = [
      { columns: [{ name: "desk", type: "SYMBOL" }], rows: [["East"]] },
    ]
    const { container } = renderComponent(
      <CellFocusHost layoutMode={layoutMode}>
        <ChartRenderer
          animate={false}
          option={{
            xAxis: { type: "category", data: ["East", "West"] },
            yAxis: { type: "value", max: 10 },
            series: [
              {
                type: "bar",
                data: [withPick({ value: 8 }, pickOf(0, [0], 0)), 5],
              },
            ],
          }}
          events={interactionEvents(
            { click: { variable: "desk", column: "desk" } },
            setVariables,
            () => statements,
          )}
        />
      </CellFocusHost>,
    )

    // When a mark sets the variable, the cell stays unfocused
    await clickChartMark(container, "East", 4)
    expect(setVariables.mock.calls).toEqual([[{ desk: "'East'" }]])
    expect(setFocusedCell).not.toHaveBeenCalled()

    // Then a mark without a pick and the empty chart background still focus it
    await clickChartMark(container, "West", 3)
    expect(setFocusedCell).toHaveBeenCalledWith("chart")
    setFocusedCell.mockClear()
    const canvas = container.querySelector("canvas")!
    fireEvent.mouseDown(canvas, { clientX: 10, clientY: 10 })
    fireEvent.mouseUp(canvas, { clientX: 10, clientY: 10 })
    fireEvent.click(canvas, { clientX: 10, clientY: 10 })
    expect(setFocusedCell).toHaveBeenCalledWith("chart")
    expect(setVariables).toHaveBeenCalledTimes(1)
  },
)

it("keeps pointer focus on the previous control while a stat tile sets a variable", async () => {
  // Given a clickable HTML stat tile and a different focused control
  setFocusedCell.mockClear()
  const user = userEvent.setup()
  const onSelect = vi.fn()
  const visual: VisualConfig = { type: "stat", columns: { value: "total" } }
  const read = statTiles(visual, [
    { columns: [{ name: "total", type: "INT" }], rows: [[42]] },
  ])
  renderComponent(
    <>
      <Button>Previous control</Button>
      <CellFocusHost layoutMode="list">
        <StatTiles
          read={read}
          visual={visual}
          formats={{}}
          pickLiteral={() => "42"}
          onSelect={onSelect}
        />
      </CellFocusHost>
    </>,
  )
  const previous = screen.getByRole("button", { name: "Previous control" })
  await user.tab()
  expect(previous).toHaveFocus()
  const tile = screen.getByRole("button", { name: /total.*42/ })

  // When the tile is clicked
  await user.click(tile)

  // Then variable selection leaves focus alone, and the tile remains keyboard accessible
  expect(onSelect).toHaveBeenCalledTimes(1)
  expect(setFocusedCell).not.toHaveBeenCalled()
  expect(previous).toHaveFocus()
  await user.tab()
  expect(tile).toHaveFocus()
  await user.keyboard("{Enter}")
  expect(onSelect).toHaveBeenCalledTimes(2)
})

const setChartSize = () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 620, 700, 400),
  )
  for (const [property, size] of [
    ["clientWidth", 700],
    ["clientHeight", 400],
  ] as const) {
    vi.spyOn(HTMLElement.prototype, property, "get").mockReturnValue(size)
  }
  // jsdom supplies no canvas surface; ECharts still owns layout and merging.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    function (this: HTMLCanvasElement) {
      return new Proxy(
        {
          canvas: this,
          measureText: (text: string) => ({ width: text.length * 7 }),
          createLinearGradient: () => ({ addColorStop: () => undefined }),
        },
        {
          get: (target, key): unknown =>
            (Reflect.get(target, key) as unknown) ?? (() => undefined),
        },
      ) as unknown as CanvasRenderingContext2D
    } as unknown as typeof HTMLCanvasElement.prototype.getContext,
  )
}

it("does not retain a removed overlay when a plain series takes its slot", async () => {
  setChartSize()
  const view = (withMarker: boolean) => (
    <ChartRenderer
      animate={false}
      height={400}
      option={{
        xAxis: { type: "value" },
        yAxis: { type: "value" },
        series: [
          {
            type: "line",
            name: "Price",
            data: [
              [0, 4],
              [1, 6],
            ],
          },
          withMarker
            ? {
                type: "line",
                name: "Thresholds",
                data: [],
                markLine: { data: [{ yAxis: 5 }] },
              }
            : {
                type: "line",
                name: "Volume",
                data: [
                  [0, 2],
                  [1, 9],
                ],
              },
        ],
      }}
    />
  )
  const { container, rerender } = renderComponent(view(true))
  const current = () => {
    const host = container.querySelector<HTMLElement>("[_echarts_instance_]")
    return host ? echarts.getInstanceByDom(host) : undefined
  }
  const original = current()
  expect(original).toBeDefined()
  rerender(view(false))
  await waitFor(() => {
    // The same instance draws the new option in full: no remount
    expect(current()).toBe(original)
    const options = current()?.getOption() as {
      series: { name: string; markLine?: unknown }[]
    }
    expect(options.series.map((s) => s.name)).toEqual(["Price", "Volume"])
    expect(options.series.some((s) => s.markLine != null)).toBe(false)
  })
})

it("routes wheel gestures in a notebook chart and resets zoom on double-click", async () => {
  // Given a focused notebook time chart with enough points for in-plot zoom
  setChartSize()
  const scope = { bufferId: 61, cellId: "gestures" }
  const option: EChartsOption = {
    xAxis: { type: "time" },
    yAxis: { type: "value" },
    series: [
      {
        type: "line",
        data: Array.from({ length: 500 }, (_, i) => [i * 1000, i]),
      },
    ],
  }
  const { container } = renderComponent(
    <ChartRenderer
      animate={false}
      height={400}
      isFocused
      zoomGestures
      option={option}
      zoomScope={scope}
    />,
  )
  const host = container.querySelector<HTMLElement>("[_echarts_instance_]")!
  await waitFor(() =>
    expect(echarts.getInstanceByDom(host)?.getOption()?.dataZoom).toBeDefined(),
  )
  const instance = echarts.getInstanceByDom(host)!
  const controls = () =>
    instance.getOption()?.dataZoom as Record<string, unknown>[] | undefined

  // When plain and modified wheel events reach the notebook chart
  const wheel = vi.fn()
  host.addEventListener("wheel", wheel)
  const plain = new WheelEvent("wheel", { bubbles: true, cancelable: true })
  host.dispatchEvent(plain)
  expect(plain.defaultPrevented).toBe(false)
  expect(wheel).not.toHaveBeenCalled()
  host.dispatchEvent(new WheelEvent("wheel", { bubbles: true, ctrlKey: true }))
  expect(wheel).toHaveBeenCalledTimes(1)
  expect(controls()).toContainEqual(
    expect.objectContaining({
      type: "inside",
      zoomOnMouseWheel: "ctrl",
      moveOnMouseWheel: false,
      moveOnMouseMove: false,
    }),
  )

  // Then double-click uses the same zoom state that drives the reset button
  act(() => instance.dispatchAction({ type: "dataZoom", start: 25, end: 75 }))
  expect(chartZoomed(scope)).toBe(true)
  fireEvent.doubleClick(host.querySelector("canvas")!)
  expect(chartZoomed(scope)).toBe(false)
  expect(controls()).toContainEqual(
    expect.objectContaining({ type: "inside", start: 0, end: 100 }),
  )
  clearChartZoom(scope)
})

it("removes a horizontal bar chart's unused top scale", async () => {
  setChartSize()
  const view = (secondary: boolean) => (
    <ChartRenderer
      animate={false}
      height={400}
      option={{
        xAxis: secondary
          ? [
              { type: "value" },
              { type: "value", position: "top", name: "Secondary" },
            ]
          : { type: "value" },
        yAxis: { type: "category", data: ["East", "West"] },
        series: [
          { type: "bar", name: "Primary", data: [1, 2], xAxisIndex: 0 },
          {
            type: "bar",
            name: "Secondary",
            data: [3, 4],
            xAxisIndex: secondary ? 1 : 0,
          },
        ],
      }}
    />
  )
  const { container, rerender } = renderComponent(view(true))
  const options = () => {
    const host = container.querySelector<HTMLElement>("[_echarts_instance_]")
    return host && echarts.getInstanceByDom(host)?.getOption()
  }
  await waitFor(() => expect(options()?.xAxis).toHaveLength(2))
  rerender(view(false))
  await waitFor(() => expect(options()?.xAxis).toHaveLength(1))
})

it("uses the current data and restores zoom when the chart theme changes", async () => {
  setChartSize()
  // Given a mounted chart that has already merged a newer result
  const option = (reading: number): EChartsOption => ({
    xAxis: { type: "time" },
    yAxis: { type: "value" },
    dataZoom: [{ type: "inside" }],
    series: [
      {
        type: "line",
        data: Array.from({ length: 500 }, (_, i) => [i * 1000, reading]),
      },
    ],
  })
  const scope = { bufferId: 61, cellId: "theme" }
  const view = (theme: typeof lightTheme, reading: number) => (
    <ThemeProvider theme={theme}>
      <ChartRenderer
        option={option(reading)}
        zoomScope={scope}
        animate={false}
        height={400}
      />
    </ThemeProvider>
  )
  const { container, rerender } = renderComponent(view(lightTheme, 11))
  const read = (): EChartsType | undefined => {
    const host = container.querySelector<HTMLElement>("[_echarts_instance_]")
    return host ? echarts.getInstanceByDom(host) : undefined
  }
  const currentReading = () =>
    (
      read()?.getOption() as
        | { series?: { data: [number, number][] }[] }
        | undefined
    )?.series?.[0]?.data?.[0]?.[1]
  await waitFor(() => expect(currentReading()).toBe(11))
  rerender(view(lightTheme, 88))
  await waitFor(() => expect(currentReading()).toBe(88))
  const zoom = { start: 20, end: 80 }
  act(() => {
    read()?.dispatchAction({ type: "dataZoom", ...zoom })
  })
  const currentZoom = () =>
    (
      read()?.getOption() as
        | { dataZoom?: { start: number; end: number }[] }
        | undefined
    )?.dataZoom?.map(({ start, end }) => ({ start, end }))
  expect(currentZoom()).toContainEqual(zoom)

  // When the user changes theme, then the current frame and range survive
  const before = read()
  rerender(view(darkTheme, 88))
  await waitFor(() => {
    expect(read()).not.toBe(before)
    expect(currentReading()).toBe(88)
    expect(currentZoom()).toContainEqual(zoom)
  })
  clearChartZoom(scope)
})

it("discards a time zoom window when the x axis turns numeric", async () => {
  setChartSize()
  const scope = { bufferId: 61, cellId: "axis" }
  const view = (axis: "time" | "value") => (
    <ChartRenderer
      option={{
        xAxis: { type: axis },
        yAxis: { type: "value" },
        dataZoom: [{ type: "inside" }],
        series: [
          {
            type: "line",
            data: Array.from({ length: 500 }, (_, i) => [i * 1000, i]),
          },
        ],
      }}
      zoomScope={scope}
      animate={false}
      height={400}
    />
  )
  // Given a time chart zoomed to a time window
  setChartZoom(scope, "x0", {
    mode: "pinned",
    from: 1767225799800,
    to: 1767226399200,
    axis: "time",
  })
  const { rerender, container } = renderComponent(view("time"))
  await waitFor(() => expect(chartZoomed(scope)).toBe(true))

  // When its x axis turns numeric
  rerender(view("value"))

  // Then the chart shows all its data and is no longer zoomed
  await waitFor(() => {
    expect(chartZoomed(scope)).toBe(false)
    const host = container.querySelector<HTMLElement>("[_echarts_instance_]")
    expect(
      host && echarts.getInstanceByDom(host)?.getOption().dataZoom,
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ start: 0, end: 100 })]),
    )
  })
  clearChartZoom(scope)
})

it("matches each scatter color scale to the new series order after a refresh", async () => {
  setChartSize()
  const view = (names: string[], first: number[]) => (
    <ChartRenderer
      option={{
        xAxis: { type: "value" },
        yAxis: { type: "value" },
        series: names.map((name) => ({
          type: "scatter",
          name,
          data: [[1, 2]],
        })),
        visualMap: [
          { min: 0, max: 10, seriesIndex: first },
          {
            min: 10,
            max: 20,
            seriesIndex: names
              .map((_, index) => index)
              .filter((index) => !first.includes(index)),
          },
        ],
      }}
      animate={false}
      height={400}
    />
  )
  const { container, rerender } = renderComponent(view(["a1", "b1", "b2"], [0]))
  const targets = () => {
    const host = container.querySelector<HTMLElement>("[_echarts_instance_]")
    if (!host) return undefined
    const option = echarts.getInstanceByDom(host)?.getOption() as
      | {
          series: { name: string }[]
          visualMap: { seriesIndex: number[] }[]
        }
      | undefined
    return option?.visualMap.map(({ seriesIndex }) =>
      seriesIndex.map((i) => option.series[i].name),
    )
  }
  await waitFor(() => expect(targets()).toEqual([["a1"], ["b1", "b2"]]))
  rerender(view(["a1", "a2", "b1"], [0, 1]))
  await waitFor(() => expect(targets()).toEqual([["a1", "a2"], ["b1"]]))
})

it("keeps series hidden in the legend across refreshes and a theme change", async () => {
  setChartSize()
  const scope = { bufferId: 61, cellId: "legend" }
  const view = (theme: typeof lightTheme, reading: number) => (
    <ThemeProvider theme={theme}>
      <ChartRenderer
        option={{
          legend: {},
          xAxis: { type: "value" },
          yAxis: { type: "value" },
          series: ["Bid", "Ask"].map((name) => ({
            type: "line",
            name,
            data: [
              [0, reading],
              [1, reading + 1],
            ],
          })),
        }}
        zoomScope={scope}
        animate={false}
        height={400}
      />
    </ThemeProvider>
  )
  const { container, rerender } = renderComponent(view(lightTheme, 1))
  const read = (): EChartsType | undefined => {
    const host = container.querySelector<HTMLElement>("[_echarts_instance_]")
    return host ? echarts.getInstanceByDom(host) : undefined
  }
  const hidden = () =>
    (
      read()?.getOption() as
        | { legend?: { selected?: Record<string, boolean> }[] }
        | undefined
    )?.legend?.[0]?.selected?.Ask === false
  // The instance drawing the option (not the one echarts-for-react measures)
  await waitFor(() => expect(read()?.getOption()?.series).toBeDefined())

  // Given the user hides a series in the legend
  act(() => {
    read()?.dispatchAction({ type: "legendUnSelect", name: "Ask" })
  })
  expect(hidden()).toBe(true)

  // When the chart refreshes, and then the theme changes
  rerender(view(lightTheme, 5))
  await waitFor(() => expect(hidden()).toBe(true))
  rerender(view(darkTheme, 6))

  // Then the series stays hidden
  await waitFor(() => {
    expect(
      (read()?.getOption() as { series: { data: number[][] }[] }).series[0]
        .data[0][1],
    ).toBe(6)
    expect(hidden()).toBe(true)
  })
  clearChartZoom(scope)
})

it("keeps each scrolling legend on its page and clamps it to the refreshed data", async () => {
  // Given a chart with one legend for all series and a second for a subset
  setChartSize()
  const scope = { bufferId: 61, cellId: "legend-pages" }
  const names = Array.from({ length: 20 }, (_, i) => `Metric ${i + 1}`)
  const view = (count: number, reading: number) => (
    <ChartRenderer
      option={{
        legend: [
          { type: "scroll", width: 90 },
          { id: "subset", type: "scroll", width: 90, data: names.slice(0, 5) },
        ],
        xAxis: { type: "value" },
        yAxis: { type: "value" },
        series: names.slice(0, count).map((name) => ({
          name,
          type: "line",
          data: [[0, reading]],
        })),
      }}
      zoomScope={scope}
      animate={false}
      height={400}
    />
  )
  const { container, rerender } = renderComponent(view(20, 1))
  const options = () =>
    instanceIn(container)?.getOption() as
      | {
          legend: { scrollDataIndex: number }[]
          series: { data: number[][] }[]
        }
      | undefined
  await waitFor(() => expect(options()?.series).toHaveLength(20))
  act(() => {
    instanceIn(container)!.dispatchAction({
      type: "legendScroll",
      batch: [
        { legendIndex: 0, scrollDataIndex: 9 },
        { legendId: "subset", scrollDataIndex: 3 },
      ],
    })
  })
  const pages = () => options()?.legend.map((legend) => legend.scrollDataIndex)
  expect(pages()).toEqual([9, 3])

  // When the values refresh, then both legends retain their own first visible item
  rerender(view(20, 5))
  await waitFor(() => expect(options()?.series[0].data).toEqual([[0, 5]]))
  expect(pages()).toEqual([9, 3])

  // When a page no longer exists, then it shows the last remaining item
  rerender(view(6, 7))
  await waitFor(() => expect(options()?.series).toHaveLength(6))
  expect(pages()).toEqual([5, 3])
  clearChartZoom(scope)
})
