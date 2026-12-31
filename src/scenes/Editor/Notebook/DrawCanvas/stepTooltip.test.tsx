// @vitest-environment jsdom
import React from "react"
import type { EChartsType } from "echarts"
import { act, fireEvent, waitFor } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import type { NotebookCell } from "../../../../store/notebook"
import { CHART_TYPES } from "../CellChart/chartTypes"
import { drawsAlone } from "../CellChart/buildEchartsOption"
import {
  instanceIn,
  resultOf,
  sqlOf,
  stubChartLayout,
  type Statement,
} from "./chartTestHarness"
import { DrawCanvas } from "./index"

vi.mock("../NotebookProvider", () => ({
  useNotebookBufferId: () => 7301,
  useNotebookMode: () => "edit",
  useNotebookSettings: () => ({}),
  useNotebookVariablesState: () => undefined,
  useNotebookActions: () => ({
    setVariableValues: () => undefined,
    updateSettings: () => undefined,
    getVariables: () => [],
    declareVariables: () => undefined,
    getCellDeclareEntries: () => [],
  }),
}))
vi.mock("../../../../modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const depth: Statement = {
  query: "select price, bid, ask from depth",
  columns: ["price", "bid", "ask"].map((name) => ({ name, type: "DOUBLE" })),
  rows: [
    [100, 1234567.12345, null],
    [101, 30, null],
    [102, 10, null],
    [103, null, 40],
    [104, null, 70],
  ],
}

const draw = (
  statements: Statement[],
  chartConfig?: NotebookCell["chartConfig"],
) => {
  stubChartLayout()
  const cell: NotebookCell = {
    id: "a",
    position: 0,
    value: sqlOf(statements),
    mode: "draw",
    result: resultOf(statements),
    chartConfig,
  }
  const { container } = renderComponent(
    <DrawCanvas
      cell={cell}
      isFocused={false}
      refreshIntervalMs={undefined}
      onSettingsChange={() => undefined}
      onRetryUnmountWhileFocused={() => undefined}
    />,
  )
  return waitFor(() => {
    const instance = instanceIn(container)
    if (
      !instance?.getOption()?.series ||
      !instance.getDom().querySelector("canvas")
    )
      throw new Error("not drawn yet")
    return instance
  })
}

const showTip = (
  chart: EChartsType,
  seriesIndex: number,
  dataIndex: number,
) => {
  act(() => chart.dispatchAction({ type: "showTip", seriesIndex, dataIndex }))
  const tip = document.querySelector(".qdb-chart-tooltip")!
  return Array.from(tip.childNodes, (node) =>
    node.nodeName === "BR" ? "\n" : node.textContent,
  ).join("")
}

const candles: Statement = {
  query: "select * from candles",
  columns: ["ts", "open", "high", "low", "close", "volume"].map((name, i) => ({
    name,
    type: i ? "DOUBLE" : "TIMESTAMP",
  })),
  rows: [
    ["2026-01-01T10:00:00.000000Z", 10, 13, 9, 11, 100],
    ["2026-01-01T10:05:00.000000Z", 20, 23, 19, 21, 900],
  ],
}

const bar = "open 10\nclose 11\nlow 9\nhigh 13\nvolume 100"
it.each([
  [
    "labels the nearest volume with its own time between candles",
    "TIMESTAMP",
    "2026-01-01T10:01:00.000000Z",
    `2026-01-01T10:01:00.000000Z\nmid 42\n${candles.rows[0][0]}\nvolume 100`,
  ],
  [
    "separates times that differ in a nanosecond",
    "TIMESTAMP_NS",
    "2026-01-01T10:00:00.000000001Z",
    `${candles.rows[0][0]}\nOHLCV\n${bar}\n2026-01-01T10:00:00.000000001Z\nmid 42`,
  ],
  [
    "shows a TIMESTAMP_NS under the heading of the same TIMESTAMP",
    "TIMESTAMP_NS",
    "2026-01-01T10:00:00.000000000Z",
    `2026-01-01 10:00:00\nOHLCV\n${bar}\nmid 42`,
  ],
  [
    "shows a DATE under the heading of the same TIMESTAMP",
    "DATE",
    "2026-01-01T10:00:00.000Z",
    `2026-01-01 10:00:00\nOHLCV\n${bar}\nmid 42`,
  ],
])("%s", async (_, type, quote, expected) => {
  // Given a quote at the first bar, or soon after it
  const chart = await draw([
    candles,
    {
      query: "select ts, mid from quotes",
      columns: [
        { name: "ts", type },
        { name: "mid", type: "DOUBLE" },
      ],
      rows: [[quote, 42]],
    },
  ])
  // When the tooltip shows the quote and what the linked axes find near it
  const tip = showTip(chart, 1, 0)
  // Then each reading follows the time it came from
  expect(tip).toBe(expected)
})

it("pairs each candle with its own volume at a repeated time", async () => {
  // Given three equal timestamps, with no volume on the middle row
  const [first, last] = candles.rows
  const chart = await draw([
    {
      ...candles,
      rows: [
        first,
        [first[0], 15, 17, 14, 16, null],
        [first[0], ...last.slice(1)],
      ],
    },
  ])
  // When ECharts sends all three rows from both panes
  const tip = showTip(chart, 0, 2)
  // Then the row without a volume cannot borrow another row's reading
  expect(
    tip.split("\n").filter((line) => /^(open|volume) /.test(line)),
  ).toEqual([
    "open 10",
    "volume 100",
    "open 15",
    "volume —",
    "open 20",
    "volume 900",
  ])
})

it.each(
  CHART_TYPES.filter(
    (type) => type !== "events" && !drawsAlone({ type, columns: [] }),
  ),
)("separates rounded LONG samples on a line overlaid with %s", async (type) => {
  // Given distinct identifiers occupying the same plotted coordinate
  const a = "9007199254740992"
  const b = "9007199254740993"
  const x = { name: "x", type: "LONG" }
  const rows = (id: string) => ["9006000000000000", id, "9008000000000000"]
  const chart = await draw(
    [
      {
        query: "select x, alpha from a",
        columns: [x, { name: "alpha", type: "DOUBLE" }],
        rows: rows(a).map((id) => [id, 11]),
      },
      {
        query: "select * from b",
        columns: [x, ...candles.columns.slice(1)],
        rows: rows(b).map((id) => [id, 22, 24, 20, 23, 900]),
      },
    ],
    {
      xColumn: null,
      queries: [
        { type: "line", yColumns: ["alpha"] },
        {
          type,
          name: "beta",
          yColumns: ["open"],
          volume: "volume",
          ...(type === "band" && { band: { lower: "low", upper: "high" } }),
          ...(type === "rangeBar" && { range: { start: "low", end: "high" } }),
        },
      ],
    },
  )
  // When the axis tooltip shows both samples
  const tip = showTip(chart, 0, 1)
  // Then each has its exact ID, including both panes of the candle
  const beta =
    type === "candlestick"
      ? "beta\nopen 22\nclose 23\nlow 20\nhigh 24\nvolume 900"
      : type === "band" || type === "rangeBar"
        ? "beta\nlow 20\nhigh 24"
        : "open 22"
  expect(tip).toContain(`${a}\nalpha 11\n${b}\n${beta}`)
})

it("shows only the values of the result over a step line", async () => {
  // Given bids that end at 102 and asks that end at 104, which both hold
  // their last level for one more step
  const chart = await draw([depth], {
    xColumn: "price",
    queries: [{ type: "stepLine", yColumns: ["bid", "ask"] }],
  })
  const tooltipAt = (price: number) => {
    const canvas = chart.getDom().querySelector("canvas")!
    const x = chart.convertToPixel({ xAxisIndex: 0 }, price) as unknown
    act(() => {
      fireEvent(
        canvas,
        new MouseEvent("mousemove", {
          bubbles: true,
          clientX: Math.round(x as number),
          clientY: 200,
        }),
      )
      chart.getZr().flush()
    })
    return document.querySelector(".qdb-chart-tooltip")?.textContent ?? ""
  }

  // Then a row's price lists that row, in full
  expect(tooltipAt(100)).toMatch(/^100.*bid.*1,234,567\.12345.*ask/)
  expect(tooltipAt(102)).toMatch(/^102.*bid.*10.*ask/)
  // And where the bids are held, the row has none
  expect(tooltipAt(103)).toMatch(/^103.*bid.*—.*ask.*40$/)
  expect(tooltipAt(103)).not.toContain("10.")
  // And past the last row there is nothing to list
  expect(tooltipAt(105)).toBe("")
})
