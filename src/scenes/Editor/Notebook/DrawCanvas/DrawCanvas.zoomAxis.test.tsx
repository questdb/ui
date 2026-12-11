// @vitest-environment jsdom
import React from "react"
import { act, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { EChartsType } from "echarts/core"
import { ThemeProvider } from "styled-components"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { eventBus } from "../../../../modules/EventBus"
import { EventType } from "../../../../modules/EventBus/types"
import type { NotebookCell } from "../../../../store/notebook"
import { getHook, renderComponent } from "../../../../test/component"
import { darkTheme, lightTheme } from "../../../../theme"
import { echarts } from "../CellChart/echartsSetup"
import {
  clearChartZoom,
  chartZoomState,
} from "../cellVirtualization/chartZoomStore"
import { useCellsStore } from "../useCellsStore"
import { DrawCanvas } from "."

// Keep the ECharts model and React adapter; jsdom needs a painter without canvas.
vi.mock("../CellChart/echartsSetup", async (importOriginal) => {
  const { echarts } =
    await importOriginal<typeof import("../CellChart/echartsSetup")>()
  const { SVGRenderer } = await import("echarts/renderers")
  echarts.use([SVGRenderer])
  echarts.setPlatformAPI({
    measureText: (text) => ({ width: String(text).length * 7 }) as TextMetrics,
  })
  const init: typeof echarts.init = (dom, theme, options) =>
    echarts.init(dom, theme, { ...options, renderer: "svg" })
  return { echarts: { ...echarts, init } }
})
vi.mock("../../../../modules/ConsoleEventTracker", () => ({
  trackEvent: () => Promise.resolve(),
}))

const EPOCH = Date.UTC(2025, 0, 1)
const ID = "zoom-axis-cell"
const SQL =
  "select reading, captured_at, offset_reading, measurement from sample"
const resultFor = (count: number): NonNullable<NotebookCell["result"]> => ({
  activeResultIndex: 0,
  timestamp: count,
  results: [
    {
      type: "dql",
      query: SQL,
      columns: [
        { name: "reading", type: "DOUBLE" },
        { name: "captured_at", type: "TIMESTAMP" },
        { name: "offset_reading", type: "DOUBLE" },
        { name: "measurement", type: "DOUBLE" },
      ],
      dataset: Array.from({ length: count }, (_, i) => [
        EPOCH + i * 1000,
        new Date(EPOCH + 100000 + i * 2000).toISOString(),
        EPOCH + 100000 + i * 2000,
        Math.sin(i / 70),
      ]),
      count,
    },
  ],
})
const initial: NotebookCell = {
  id: ID,
  position: 0,
  value: SQL,
  mode: "draw",
  chartConfig: {
    xColumn: "reading",
    queries: [{ type: "line", yColumns: ["measurement"] }],
  },
  result: resultFor(1001),
}
const expanded = resultFor(2001)
const saveCells = vi.fn<[NotebookCell[]], void>()

const Harness = ({ refreshed = false, view = "edit" }) => {
  const {
    cells: [cell],
    setCellSettings,
  } = useCellsStore({
    initialCells: [initial],
    onCellsChange: () => {},
    persistCells: saveCells,
  })
  return (
    <DrawCanvas
      isFocused
      key={view}
      cell={refreshed ? { ...cell, result: expanded } : cell}
      refreshIntervalMs={0}
      onSettingsChange={(patch) => setCellSettings(ID, patch)}
      onRetryUnmountWhileFocused={() => {}}
    />
  )
}

type Model = {
  getSeriesByIndex: (index: number) => {
    getData: () => { count: () => number }
  }
  eachComponent: (
    filter: { mainType: string; subType: string },
    visit: (component: { id: string }) => void,
  ) => void
}
const modelOf = (chart: EChartsType) =>
  (chart as unknown as { getModel: () => Model }).getModel()

const ready = (name: string) =>
  waitFor(() => {
    const node = getHook("draw-canvas").querySelector<HTMLElement>(
      "[_echarts_instance_]",
    )
    const chart = node && echarts.getInstanceByDom(node)
    if (!chart) throw new Error("Expected a mounted chart")
    const option = chart.getOption() as
      | { xAxis?: Array<{ name: string }> }
      | undefined
    expect(option?.xAxis?.[0]?.name).toBe(name)
    return chart
  })

const windowOf = (chart: EChartsType) => {
  type Control = {
    type: string
    start: number
    end: number
    startValue: number
    endValue: number
  }
  const { dataZoom } = chart.getOption() as { dataZoom: Control[] }
  const zoom = dataZoom.find((control) => control.type === "inside")
  if (!zoom) throw new Error("Expected a zoom control")
  const { start, end, startValue, endValue } = zoom
  return {
    start,
    end,
    startValue,
    endValue,
    rows: modelOf(chart).getSeriesByIndex(0).getData().count(),
  }
}

const selectWindow = (chart: EChartsType, control: "select" | "slider") => {
  let id: string | undefined
  modelOf(chart).eachComponent(
    { mainType: "dataZoom", subType: control },
    ({ id: found }) => {
      id = found
    },
  )
  expect(id).toBeDefined()
  act(() =>
    chart.dispatchAction(
      control === "select"
        ? {
            type: "dataZoom",
            from: "toolbox",
            batch: [
              {
                dataZoomId: id,
                startValue: EPOCH + 200000,
                endValue: EPOCH + 400000,
              },
            ],
          }
        : { type: "dataZoom", from: id, dataZoomId: id, start: 20, end: 40 },
    ),
  )
}

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }))
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 800, 320),
  )
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800)
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(320)
})
afterEach(() => {
  clearChartZoom({ bufferId: 0, cellId: ID })
  saveCells.mockClear()
})

it.each([
  { zoom: "select", xColumn: "captured_at" },
  { zoom: "select", xColumn: "offset_reading" },
  { zoom: "slider", xColumn: "captured_at" },
] as const)(
  "keeps the zoom percentage on Settings Save: $zoom to $xColumn",
  async ({ zoom, xColumn }) => {
    // Given the middle-left 20–40% of the original axis is selected
    const user = userEvent.setup()
    renderComponent(<Harness />)
    const original = await ready("reading")
    selectWindow(original, zoom)
    await waitFor(() =>
      expect(windowOf(original)).toEqual({
        start: 20,
        end: 40,
        startValue: EPOCH + 200000,
        endValue: EPOCH + 400000,
        rows: 201,
      }),
    )

    // When the user saves a different X column from the same result
    act(() =>
      eventBus.publish(EventType.NOTEBOOK_CELL_OPEN_CHART_SETTINGS, {
        cellId: ID,
      }),
    )
    const drawer = within(
      screen.getByRole("dialog", { name: "Chart settings" }),
    )
    await user.click(drawer.getByRole("button", { name: "X-axis: reading" }))
    await user.click(screen.getByRole("menuitemradio", { name: xColumn }))
    await user.click(drawer.getByRole("button", { name: "Save" }))

    // Then the new chart uses 20–40% of its own axis, not the old raw bounds
    const changed = await ready(xColumn)
    expect(saveCells.mock.lastCall?.[0][0]).toMatchObject({
      value: SQL,
      chartConfig: { xColumn },
    })
    expect(saveCells.mock.lastCall?.[0][0].result).toBe(initial.result)
    await waitFor(() =>
      expect(windowOf(changed)).toEqual({
        start: 20,
        end: 40,
        startValue: EPOCH + 500000,
        endValue: EPOCH + 900000,
        rows: 201,
      }),
    )
    expect(changed).not.toBe(original)
    expect(chartZoomState({ bufferId: 0, cellId: ID }, "x0")).toMatchObject({
      mode: "pinned",
    })
  },
)

it("retains the same-axis value window across theme and view remounts", async () => {
  // Given a dragged window on an axis initially spanning 1,000,000 ms
  const { rerender } = renderComponent(
    <ThemeProvider theme={darkTheme}>
      <Harness />
    </ThemeProvider>,
  )
  const original = await ready("reading")
  selectWindow(original, "select")
  await waitFor(() => expect(windowOf(original).rows).toBe(201))

  // When the theme remounts the chart after the X span doubles
  rerender(
    <ThemeProvider theme={lightTheme}>
      <Harness refreshed />
    </ThemeProvider>,
  )

  // Then both that instance and a view remount keep the selected values
  const themed = await ready("reading")
  expect(themed).not.toBe(original)
  const expected = {
    start: 10,
    end: 20,
    startValue: EPOCH + 200000,
    endValue: EPOCH + 400000,
    rows: 201,
  }
  await waitFor(() => expect(windowOf(themed)).toEqual(expected))
  rerender(
    <ThemeProvider theme={lightTheme}>
      <Harness refreshed view="preview" />
    </ThemeProvider>,
  )
  const preview = await ready("reading")
  expect(preview).not.toBe(themed)
  await waitFor(() => expect(windowOf(preview)).toEqual(expected))
})
