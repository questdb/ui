// @vitest-environment jsdom
import React, { useState } from "react"
import { act, fireEvent, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { EChartsOption, EChartsType } from "echarts"
import { ThemeProvider } from "styled-components"
import { darkTheme, lightTheme } from "../../../../theme"
import { queryHook, renderComponent } from "../../../../test/component"
import type { CellResult, NotebookCell } from "../../../../store/notebook"
import type { QueryExecResult } from "../../../../hooks/useQueryExecution"
import {
  CellRefreshEngine,
  type CellRefreshDeps,
} from "../cellRefresh/cellRefreshEngine"
import { CellRefreshProvider } from "../cellRefresh/CellRefreshContext"
import { createRequestLimiter } from "../../../../utils/questdb/requestLimiter"
import { clearChartLegends } from "../cellVirtualization/chartLegendStore"
import { DrawCanvas } from "."

const actions = vi.hoisted(() => ({ updateCell: vi.fn() }))
vi.mock("../NotebookProvider", async (importActual) => ({
  ...(await importActual<typeof import("../NotebookProvider")>()),
  useNotebookActions: () => actions,
}))
vi.mock("../../../../modules/ConsoleEventTracker", () => ({
  trackEvent: () => Promise.resolve(),
}))
vi.mock("../persistCellSnapshot", () => ({
  persistCellSnapshot: () => Promise.resolve(true),
}))
vi.mock("../../../../store/notebookResults", () => ({
  deleteCellSnapshot: () => Promise.resolve(),
}))
const chartProbe = vi.hoisted(() => ({ current: null as EChartsType | null }))

// jsdom has no canvas. Swap the browser adapter for real ECharts SSR so
// legend actions, option merges, and remounts still exercise ECharts.
vi.mock("echarts-for-react/lib/core", async () => {
  const { Component } = await import("react")
  const echarts = await import("echarts")
  echarts.setPlatformAPI({
    measureText: (text) => ({ width: String(text).length * 8 }) as TextMetrics,
  })

  type Props = {
    option: EChartsOption
    theme: object
    onEvents?: Record<string, (event: unknown) => void>
    onChartReady: (instance: EChartsType) => void
  }

  class SsrChart extends Component<Props> {
    private chart?: EChartsType

    getEchartsInstance() {
      return this.chart
    }

    componentDidMount() {
      const { option, theme, onEvents, onChartReady } = this.props
      const chart = echarts.init(null, theme, {
        renderer: "svg",
        ssr: true,
        width: 800,
        height: 320,
      })
      this.chart = chartProbe.current = chart
      chart.setOption({ ...option, animation: false })
      for (const name of Object.keys(onEvents ?? {})) {
        chart.on(name, (event: unknown) => this.props.onEvents?.[name]?.(event))
      }
      onChartReady(chart)
    }

    componentDidUpdate(previous: Props) {
      if (previous.option !== this.props.option) {
        this.chart?.setOption({ ...this.props.option, animation: false })
      }
    }

    componentWillUnmount() {
      this.chart?.dispose()
      chartProbe.current = null
    }

    render() {
      return null
    }
  }

  return { default: SsrChart }
})

const SQL = "select ts, v from t where ts > dateadd('h', -1, now())"

const zeroRows = (query: string): QueryExecResult => ({
  type: "dql",
  query,
  columns: [
    { name: "ts", type: "TIMESTAMP" },
    { name: "v", type: "DOUBLE" },
  ],
  dataset: [],
  count: 0,
})

// A "Save chart to notebook" cell whose captured frame is no longer available.
const transferred: NotebookCell = {
  id: "c1",
  position: 0,
  value: SQL,
  mode: "draw",
  autoRefresh: false,
  chartConfig: { xColumn: null, queries: [null] },
  deferInitialDraw: true,
}

const setup = () => {
  const results = new Map<string, CellResult | undefined>()
  let publishResult: (result: CellResult | undefined) => void = () => {}
  const executeSingle = vi.fn((sql: string) => Promise.resolve(zeroRows(sql)))
  const deps: CellRefreshDeps = {
    executorForRun: () => executeSingle,
    validateWithGlobals: () =>
      Promise.resolve({ query: "q", columns: [], timestamp: 0 }),
    setCellResult: (id, result) => {
      results.set(id, result)
      publishResult(result)
    },
    getCellResult: (id) => results.get(id),
    isDrawCell: () => true,
    isCellRunning: () => false,
    resultLoadStatus: () => "missing",
    subscribeResultLoad: () => () => {},
    requestResultLoad: () => {},
    noteResultMissing: () => {},
    reviveResultLoad: () => {},
    onSnapshotPersisted: () => {},
  }
  const engine = new CellRefreshEngine(1, () => deps, {
    initialFetchJitterMs: 0,
    requestLimiter: createRequestLimiter(8),
  })
  engine.attach()

  // Owns the cell the way NotebookProvider does.
  const Harness = () => {
    const [cell, setCell] = useState<NotebookCell>(transferred)
    publishResult = (result) => setCell((prev) => ({ ...prev, result }))
    actions.updateCell.mockImplementation(
      (_id: string, patch: Partial<NotebookCell>) =>
        setCell((prev) => ({ ...prev, ...patch })),
    )
    return (
      <CellRefreshProvider value={engine}>
        <DrawCanvas
          cell={cell}
          refreshIntervalMs={undefined}
          onConfigChange={() => {}}
          onRetryUnmountWhileFocused={() => {}}
        />
      </CellRefreshProvider>
    )
  }
  renderComponent(<Harness />)
  return { engine, executeSingle }
}

const visibleNoData = () =>
  screen
    .queryAllByText("No data to plot.")
    .some((el) => el.getAttribute("role") !== "status")

describe("DrawCanvas transferred chart", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("waits for Draw, then behaves as an ordinary chart", async () => {
    const { engine, executeSingle } = setup()
    await act(async () => {
      engine.setVisible("c1", true)
      engine.sync([transferred])
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(executeSingle).not.toHaveBeenCalled()
    expect(queryHook("draw-canvas-transferred")).not.toBeNull()

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Draw" }))
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(executeSingle).toHaveBeenCalledTimes(1)
    expect(actions.updateCell).toHaveBeenCalledWith("c1", {
      deferInitialDraw: undefined,
    })
    expect(queryHook("draw-canvas-transferred")).toBeNull()
    expect(visibleNoData()).toBe(true)
    engine.destroy()
  })
})

const SERIES_SQL = "select ts, price, volume from trades"
const chartCell = (price: number): NotebookCell => ({
  id: "legend-cell",
  position: 0,
  value: SERIES_SQL,
  mode: "draw",
  chartConfig: {
    xColumn: "ts",
    queries: [{ type: "line", yColumns: ["price", "volume"] }],
  },
  result: {
    activeResultIndex: 0,
    timestamp: price,
    results: [
      {
        type: "dql",
        query: SERIES_SQL,
        columns: [
          { name: "ts", type: "TIMESTAMP" },
          { name: "price", type: "DOUBLE" },
          { name: "volume", type: "DOUBLE" },
        ],
        dataset: [["2025-01-01T00:00:00.000Z", price, 20]],
        count: 1,
      },
    ],
  },
})

const activeChart = () => {
  if (!chartProbe.current) throw new Error("Expected a mounted chart")
  return chartProbe.current
}

const shownSeries = () => {
  const { legend, series } = activeChart().getOption() as {
    legend: Array<{ selected: Record<string, boolean> }>
    series: Array<{ name: string }>
  }
  return series
    .map(({ name }) => name)
    .filter((name) => legend[0].selected[name] !== false)
}

const toggleSeries = (name: string) => {
  act(() => activeChart().dispatchAction({ type: "legendToggleSelect", name }))
}

describe("DrawCanvas legend", () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 800, 320),
    )
  })

  afterEach(() => clearChartLegends(["legend-cell"]))

  it.each([
    { name: "all series shown", hideNext: false, shown: ["price", "volume"] },
    { name: "a different series hidden", hideNext: true, shown: ["price"] },
  ])(
    "keeps the latest legend on theme change: $name",
    ({ hideNext, shown }) => {
      const view = (
        mode: string,
        theme: typeof darkTheme,
        cell: NotebookCell,
      ) => (
        <ThemeProvider theme={theme}>
          <DrawCanvas
            key={mode}
            cell={cell}
            refreshIntervalMs={undefined}
            onConfigChange={() => {}}
            onRetryUnmountWhileFocused={() => {}}
          />
        </ThemeProvider>
      )
      const cell = chartCell(10)

      // Given an Edit chart with a hidden series, remounted in Preview
      const { rerender } = renderComponent(view("edit", darkTheme, cell))
      expect(shownSeries()).toEqual(["price", "volume"])
      toggleSeries("price")
      rerender(view("preview", darkTheme, cell))
      expect(shownSeries()).toEqual(["volume"])
      const previewChart = activeChart()
      const setOption = vi.spyOn(previewChart, "setOption")

      // When the user changes the selection, then switches theme
      toggleSeries("price")
      if (hideNext) toggleSeries("volume")
      expect(shownSeries()).toEqual(shown)
      expect(setOption).not.toHaveBeenCalled()
      rerender(view("preview", lightTheme, cell))

      // Then the newly themed chart and subsequent data refresh retain it
      const themedChart = activeChart()
      expect(themedChart).not.toBe(previewChart)
      expect(shownSeries()).toEqual(shown)
      rerender(view("preview", lightTheme, chartCell(30)))
      expect(activeChart()).toBe(themedChart)
      expect(shownSeries()).toEqual(shown)
    },
  )
})
