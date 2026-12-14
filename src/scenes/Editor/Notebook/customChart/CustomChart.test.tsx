// @vitest-environment jsdom
import React from "react"
import { act, screen, waitFor } from "@testing-library/react"
import type { EChartsType } from "echarts"
import { ThemeProvider } from "styled-components"
import { afterEach, expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import { darkTheme, lightTheme } from "../../../../theme"
import { echarts } from "../CellChart/echartsSetup"
import { instanceIn } from "../DrawCanvas/chartTestHarness"
import { primaryXControls } from "../CellChart/liveZoom"
import { joinChartSync, setChartSync } from "../interactions/chartSync"
import { interactionEvents } from "../interactions/chartInteractions"
import {
  clearRenderReport,
  getRenderReport,
  renderReportWire,
} from "../renderReports"
import { clearNotebookChartZooms } from "../cellVirtualization/chartZoomStore"
import type { StatementRows } from "../visuals/statementRows"
import { CustomChart } from "./CustomChart"

// The world map's code cannot be downloaded (offline, a redeploy).
vi.mock("./maps", async (original) => ({
  ...(await original<typeof import("./maps")>()),
  isMapLoaded: () => false,
  ensureMaps: vi.fn(() => Promise.reject(new Error("chunk failed"))),
}))

const BUFFER_ID = 913

afterEach(() => {
  setChartSync(BUFFER_ID, undefined)
  clearNotebookChartZooms(BUFFER_ID)
  clearRenderReport(BUFFER_ID, "a")
  clearRenderReport(BUFFER_ID, "b")
  vi.restoreAllMocks()
})

const sizeCharts = () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 700, 400),
  )
  for (const [property, size] of [
    ["clientWidth", 700],
    ["clientHeight", 400],
  ] as const) {
    vi.spyOn(HTMLElement.prototype, property, "get").mockReturnValue(size)
  }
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

const T0 = Date.UTC(2026, 0, 1)
const minutes = (n: number): (StatementRows | null)[] => [
  {
    columns: [
      { name: "ts", type: "TIMESTAMP" },
      { name: "v", type: "DOUBLE" },
    ],
    rows: Array.from({ length: n }, (_, i) => [
      new Date(T0 + i * 60_000).toISOString(),
      i,
    ]),
  },
]

const optionWith = (zoom: Record<string, unknown>) => ({
  xAxis: { type: "time" },
  yAxis: { type: "value" },
  series: [{ type: "line", datasetId: "q0", encode: { x: "ts", y: "v" } }],
  dataZoom: [{ type: "inside", ...zoom }],
})
// The author opens the chart on the last half of its data.
const AUTHORED = optionWith({ start: 50, end: 100 })
const PEER = optionWith({})
const PEER_ROWS = minutes(200)

const Charts = ({
  rows,
  withPeer,
  onInstance,
}: {
  rows: number
  withPeer: boolean
  onInstance: (instance: EChartsType | null) => void
}) => {
  const statements = React.useMemo(() => minutes(rows), [rows])
  const props = {
    bufferId: BUFFER_ID,
    live: false,
    isFocused: false,
    onInstance,
  }
  return (
    <>
      <div data-hook="a">
        <CustomChart
          {...props}
          cellId="a"
          rawOption={AUTHORED}
          statements={statements}
        />
      </div>
      {withPeer && (
        <div data-hook="b">
          <CustomChart
            {...props}
            cellId="b"
            rawOption={PEER}
            statements={PEER_ROWS}
          />
        </div>
      )}
    </>
  )
}

// A chart is drawn on a new instance when the theme changes. These tests turn
// the theme dark together with adding a click interaction.
const themed = (dark: boolean, node: React.ReactElement) => (
  <ThemeProvider theme={dark ? darkTheme : lightTheme}>{node}</ThemeProvider>
)

const percent = (instance: EChartsType) =>
  primaryXControls(instance)[0]?.getPercentRange()?.map(Math.round)
const values = (instance: EChartsType) =>
  primaryXControls(instance)[0]?.getValueRange("x", 0)?.map(Math.round)

const barOption = (series: Record<string, unknown>[]) => ({
  xAxis: { type: "category" },
  yAxis: { type: "value" },
  series: series.map((entry) => ({
    type: "bar",
    encode: { x: "label", y: "amount" },
    ...entry,
  })),
})

const bars = (label: string, amount: number | null): StatementRows => ({
  columns: [
    { name: "label", type: "SYMBOL" },
    { name: "amount", type: "DOUBLE" },
  ],
  rows: [[label, amount]],
})

const barCount = (container: ParentNode, index = 0) =>
  (
    instanceIn(container) as unknown as
      | {
          getModel(): {
            getSeriesByIndex(index: number): { getData(): { count(): number } }
          }
        }
      | undefined
  )
    ?.getModel()
    ?.getSeriesByIndex(index)
    ?.getData()
    .count()

const statementError = "table does not exist [table=desks]"
const customBars = (
  rawOption: Record<string, unknown>,
  statements: (StatementRows | null)[],
  statementErrors: (string | null)[],
) => (
  <CustomChart
    bufferId={BUFFER_ID}
    cellId="a"
    rawOption={rawOption}
    statements={statements}
    statementErrors={statementErrors}
    live={false}
    isFocused={false}
  />
)

it.each([
  ["dataset ID", barOption([{ datasetId: "q0" }]), 0],
  ["dataset index", barOption([{ datasetIndex: 1 }]), 1],
  [
    "dataset index with an ID also provided",
    barOption([{ datasetIndex: 1, datasetId: "q0" }]),
    1,
  ],
  ["default dataset", barOption([{}]), 0],
  [
    "transformed dataset",
    {
      ...barOption([{ datasetId: "positive" }]),
      dataset: [
        {
          id: "sorted",
          fromDatasetIndex: 0,
          transform: {
            type: "sort",
            config: { dimension: "amount", order: "asc" },
          },
        },
        {
          id: "positive",
          fromDatasetId: "sorted",
          transform: {
            type: "filter",
            config: { dimension: "amount", ">": 0 },
          },
        },
      ],
    },
    0,
  ],
  [
    "rows placeholder",
    barOption([{ data: { $rows: { shape: "column", column: "amount" } } }]),
    0,
  ],
  [
    "nested rows placeholder",
    barOption([
      {
        data: [
          {
            name: "A",
            value: { $rows: { query: 1, shape: "value", column: "amount" } },
          },
        ],
      },
    ]),
    1,
  ],
])(
  "shows a failed plotted statement bound through %s",
  async (_, option, source) => {
    // Given a chart drawing one of two successful statements
    sizeCharts()
    const statements = [bars("A", 10), bars("Other", 20)]
    const healthy = customBars(option, statements, [null, null])
    const { container, rerender } = renderComponent(healthy)
    await waitFor(() => expect(barCount(container)).toBe(1))

    // When its plotted statement fails and the unused one still returns rows
    rerender(
      customBars(
        option,
        statements.map((statement, index) =>
          index === source ? null : statement,
        ),
        statements.map((_, index) =>
          index === source ? statementError : null,
        ),
      ),
    )

    // Then the pane and report explain why there is no chart
    const message = `Query failed: ${statementError}`
    expect(screen.getByRole("alert")).toHaveTextContent(message)
    expect(instanceIn(container)).toBeUndefined()
    const report = renderReportWire(getRenderReport(BUFFER_ID, "a")!, true)
    expect(report.status).toBe("failed")
    expect(report.problems[0]).toEqual({
      message,
      severity: "error",
    })
    // And each statement's own outcome, with no option applied for it
    expect(report).toMatchObject({
      option_applied: false,
      statements: statements.map((_, statement) =>
        statement === source
          ? { statement, status: "error" }
          : { statement, status: "ok", rows: 1 },
      ),
    })

    rerender(healthy)
    await waitFor(() => expect(barCount(container)).toBe(1))
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(
      renderReportWire(getRenderReport(BUFFER_ID, "a")!, true),
    ).toMatchObject({
      status: "drawn",
      option_applied: true,
      statements: [
        { statement: 0, status: "ok", rows: 1 },
        { statement: 1, status: "ok", rows: 1 },
      ],
    })
  },
)

it("shows the successful series when a different plotted statement fails", async () => {
  // Given a chart plotting two datasets
  sizeCharts()
  const option = barOption([{ datasetId: "q0" }, { datasetId: "q1" }])

  // When the first statement fails and the second supplies a bar
  const { container } = renderComponent(
    customBars(option, [null, bars("Other", 20)], [statementError, null]),
  )

  // Then the second bar is still drawn and the report records the failure
  await waitFor(() => expect(barCount(container, 1)).toBe(1))
  expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  expect(getRenderReport(BUFFER_ID, "a")).toMatchObject({
    status: "drawn",
    problems: [
      {
        message: `Statement 1 failed and is left out: ${statementError}`,
        severity: "error",
      },
    ],
    custom: {
      optionApplied: true,
      statements: [
        { statement: 0, status: "error" },
        { statement: 1, status: "ok", rows: 1 },
      ],
    },
  })
})

it.each([
  ["series data", barOption([{ data: [["Authored", 12]] }])],
  [
    "dataset source",
    {
      ...barOption([{ datasetId: "authored" }]),
      dataset: {
        id: "authored",
        source: [["Authored", 12]],
        sourceHeader: false,
      },
    },
  ],
  [
    "dataset object rows",
    {
      ...barOption([{ datasetId: "authored" }]),
      dataset: {
        id: "authored",
        source: [{ label: "Authored", amount: 12 }],
      },
    },
  ],
])("draws authored %s when the SQL statement fails", async (_, option) => {
  // Given a chart with its own data
  sizeCharts()

  // When the statement fails without supplying a plotted series
  const { container } = renderComponent(
    customBars(option, [null], [statementError]),
  )

  // Then the chart still draws the authored bar
  await waitFor(() => expect(barCount(container)).toBe(1))
  expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  expect(getRenderReport(BUFFER_ID, "a")?.status).toBe("drawn")
})

it("shows the empty state when the plotted statement succeeds without rows", () => {
  // Given a chart plotting only the first dataset
  const option = barOption([{ datasetId: "q0" }])
  const plotted = { ...bars("A", 10), rows: [] }

  // When its statement returns no rows and an unused statement does
  renderComponent(
    customBars(option, [plotted, bars("Other", 20)], [null, null]),
  )

  // Then the pane and report describe the empty plotted source
  const message = "The query returned no rows."
  expect(screen.getByText(message)).toBeInTheDocument()
  expect(getRenderReport(BUFFER_ID, "a")).toMatchObject({
    status: "empty",
    problems: [{ message, severity: "warning", structural: true }],
  })
})

it("refuses a removed dataset without substituting an unrelated query", () => {
  const { container } = renderComponent(
    customBars(barOption([{ datasetId: "q1" }]), [bars("Other", 20)], [null]),
  )
  expect(screen.getByText(/Dataset "q1" was not found/)).toBeVisible()
  expect(instanceIn(container)).toBeUndefined()
  const report = renderReportWire(getRenderReport(BUFFER_ID, "a")!, true)
  expect(report.status).toBe("refused")
  expect(report.problems[0]?.message).toContain('Dataset "q1" was not found')
})

it("explains a missing transform source while still plotting the healthy series", async () => {
  sizeCharts()
  const option = {
    ...barOption([{ datasetId: "derived" }, { datasetId: "q0" }]),
    dataset: {
      id: "derived",
      fromDatasetId: "removed",
      transform: { type: "filter", config: { dimension: "amount", ">": 10 } },
    },
  }
  const { container } = renderComponent(
    customBars(option, [bars("A", 20)], [null]),
  )

  await waitFor(() => expect(barCount(container, 1)).toBe(1))
  expect(barCount(container, 0)).toBe(0)
  expect(screen.getByRole("status")).toHaveTextContent(
    'Dataset "removed" was not found',
  )
  expect(getRenderReport(BUFFER_ID, "a")).toMatchObject({
    status: "drawn",
    custom: { optionApplied: true },
  })
})

it.each([
  ["no series", barOption([]), "refused", "Add a series to plot data."],
  [
    "only NULL Y values",
    barOption([{ datasetId: "q0" }]),
    "refused",
    "The chart has no drawable values.",
  ],
] as const)(
  "reports %s without counting unrelated rows",
  async (_, option, status, message) => {
    sizeCharts()
    renderComponent(
      customBars(option, [bars("A", null), bars("Other", 20)], [null, null]),
    )

    expect(await screen.findByText(message)).toBeVisible()
    expect(getRenderReport(BUFFER_ID, "a")?.status).toBe(status)
  },
)

it("shows a filter's no-match state apart from legend and zoom, reporting the statement as it returned", async () => {
  sizeCharts()
  const option = {
    ...barOption([{ datasetId: "filtered", name: "Amounts" }]),
    dataset: {
      id: "filtered",
      fromDatasetId: "q0",
      transform: { type: "filter", config: { dimension: "amount", ">": 10 } },
    },
    legend: { data: ["Amounts"], selected: { Amounts: false } },
    dataZoom: [{ type: "inside", start: 50 }],
  }
  const below = bars("A", 5)
  const above = { ...below, rows: [...below.rows, ...bars("B", 15).rows] }
  const { rerender } = renderComponent(customBars(option, [below], [null]))
  const emptyMessage = "No data matched the chart’s dataset."

  expect(await screen.findByText(emptyMessage)).toBeVisible()
  // ECharts applied the option and the statement returned its row: only the
  // chart's filter left nothing to draw
  expect(getRenderReport(BUFFER_ID, "a")).toMatchObject({
    status: "empty",
    custom: {
      optionApplied: true,
      statements: [{ statement: 0, status: "ok", rows: 1 }],
    },
  })
  rerender(customBars(option, [above], [null]))
  await waitFor(() =>
    expect(getRenderReport(BUFFER_ID, "a")).toMatchObject({
      status: "drawn",
      drawn: {},
      custom: {
        optionApplied: true,
        statements: [{ statement: 0, status: "ok", rows: 2 }],
      },
    }),
  )
  rerender(customBars(option, [below], [null]))
  expect(await screen.findByText(emptyMessage)).toBeVisible()
  expect(getRenderReport(BUFFER_ID, "a")?.status).toBe("empty")
})

it.each([
  ["Filter", false],
  ["Filter", true],
  ["Sort", false],
  ["Sort", true],
  ["Encode", false],
  ["Encode", true],
] as const)(
  "handles a renamed SQL column in %s and recovers (companion: %s)",
  async (binding, withCompanion) => {
    sizeCharts()
    const from = bars("A", 15)
    const renamed = {
      ...from,
      columns: [from.columns[0], { name: "renamed", type: "DOUBLE" }],
    }
    const companion = withCompanion ? [bars("B", 20)] : []
    const option = (column: string) => ({
      ...barOption([
        { datasetId: "filtered", encode: { x: "label", y: column } },
        ...(withCompanion ? [{ datasetId: "q1" }] : []),
      ]),
      dataset: [
        {
          id: "sorted",
          fromDatasetId: "q0",
          transform: {
            type: "sort",
            config: [
              { dimension: "label", order: "asc" },
              { dimension: binding === "Sort" ? column : 1, order: "desc" },
            ],
          },
        },
        {
          id: "filtered",
          fromDatasetId: "sorted",
          transform: {
            type: "filter",
            config: {
              and: [
                { dimension: 1, ">": 0 },
                {
                  not: {
                    dimension: binding === "Filter" ? column : 1,
                    "<": 10,
                  },
                },
              ],
            },
          },
        },
      ],
    })
    const initial = option("amount")
    const chart = (raw: typeof initial, source: StatementRows) =>
      customBars(
        raw,
        [source, ...companion],
        withCompanion ? [null, null] : [null],
      )
    const { container, rerender } = renderComponent(chart(initial, from))
    await waitFor(() => expect(barCount(container, 0)).toBe(1))

    rerender(chart(initial, renamed))
    const missing =
      binding === "Encode"
        ? 'Column "amount" is not in dataset "q0".'
        : `${binding} column "amount" was not found in dataset "q0".`
    expect(await screen.findByText(missing, { exact: false })).toBeVisible()
    expect(getRenderReport(BUFFER_ID, "a")?.status).toBe(
      withCompanion ? "drawn" : "refused",
    )
    if (withCompanion) {
      await waitFor(() => expect(barCount(container, 1)).toBe(1))
      expect(barCount(container, 0)).toBe(0)
    } else {
      expect(instanceIn(container)).toBeUndefined()
    }

    rerender(chart(option("renamed"), renamed))
    await waitFor(() => expect(barCount(container, 0)).toBe(1))
    expect(
      screen.queryByText(missing, { exact: false }),
    ).not.toBeInTheDocument()
  },
)

it.each([
  ["no statements", [], [], []],
  [
    "an unrelated failed statement",
    [null],
    [statementError],
    [{ statement: 0, status: "error" }],
  ],
] as [string, (StatementRows | null)[], (string | null)[], unknown[]][])(
  "draws an authored graphic of an option with no series beside %s",
  async (_, statements, errors, outcomes) => {
    sizeCharts()
    const { container } = renderComponent(
      customBars(
        {
          graphic: { elements: [{ type: "text", style: { text: "Heading" } }] },
        },
        statements,
        errors,
      ),
    )

    await waitFor(() =>
      expect(getRenderReport(BUFFER_ID, "a")).toMatchObject({
        status: "drawn",
        drawn: {},
        custom: { optionApplied: true, statements: outcomes },
      }),
    )
    expect(instanceIn(container)).toBeDefined()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  },
)

// A KPI: the first row's amount shown as graphic text.
const kpiText = (query: unknown = 0) => ({
  type: "text",
  style: { text: { $rows: { query, shape: "value", column: "amount" } } },
})
const kpi = (query: unknown = 0) => ({
  graphic: {
    elements: [{ type: "text", style: { text: "Desk P&L" } }, kpiText(query)],
  },
})

it("draws a graphic value bound from a healthy query", async () => {
  // Given a KPI with no series, over a query that returns its row
  sizeCharts()
  const { container } = renderComponent(
    customBars(kpi(), [bars("A", 10)], [null]),
  )

  // Then it draws the value with no notice, and reports the applied option
  await waitFor(() =>
    expect(
      renderReportWire(getRenderReport(BUFFER_ID, "a")!, true),
    ).toMatchObject({
      status: "drawn",
      option_applied: true,
      statements: [{ statement: 0, status: "ok", rows: 1 }],
      problems: [],
    }),
  )
  expect(JSON.stringify(instanceIn(container)!.getOption().graphic)).toContain(
    '"text":10',
  )
  expect(screen.queryByRole("status")).not.toBeInTheDocument()
})

it("names a quoted statement index instead of blaming a healthy query", async () => {
  // Given a KPI with no series whose index is the string "0"
  sizeCharts()
  const { container } = renderComponent(
    customBars(kpi("0"), [bars("A", 10)], [null]),
  )

  // Then the pane and report name the setting, not an empty query
  const message =
    "$rows query must be a statement index: a whole number from 0, without quotes."
  expect(await screen.findByText(message, { exact: false })).toBeVisible()
  expect(
    screen.queryByText("The query returned no rows.", { exact: false }),
  ).not.toBeInTheDocument()
  expect(instanceIn(container)).toBeUndefined()
  const report = getRenderReport(BUFFER_ID, "a")!
  expect(renderReportWire(report, true)).toMatchObject({
    status: "refused",
    problems: [
      { path: "graphic.elements[1].style.text", severity: "error", message },
    ],
  })
  expect(renderReportWire(report, true).statements).toEqual([
    { statement: 0, status: "ok", rows: 1 },
  ])
})

it.each([
  [
    "fails",
    [null],
    [statementError],
    "failed",
    `Query failed: ${statementError}`,
    { statement: 0, status: "error" },
  ],
  [
    "returns no rows",
    [{ ...bars("A", 10), rows: [] }],
    [null],
    "empty",
    "The query returned no rows.",
    { statement: 0, status: "empty", rows: 0 },
  ],
] as [
  string,
  (StatementRows | null)[],
  (string | null)[],
  string,
  string,
  unknown,
][])(
  "shows why a graphic value has nothing to show when its only query %s",
  async (_, statements, errors, status, message, outcome) => {
    // Given a KPI whose only SQL data is its graphic value
    sizeCharts()

    // When its query cannot supply the value
    const { container } = renderComponent(customBars(kpi(), statements, errors))

    // Then the pane and report say why instead of a blank KPI
    expect(await screen.findByText(message, { exact: false })).toBeVisible()
    expect(instanceIn(container)).toBeUndefined()
    expect(
      renderReportWire(getRenderReport(BUFFER_ID, "a")!, true),
    ).toMatchObject({
      status,
      option_applied: false,
      statements: [outcome],
    })
  },
)

it.each([
  ["fails", null, statementError, "failed", { statement: 1, status: "error" }],
  [
    "returns no rows",
    { ...bars("B", 20), rows: [] },
    null,
    "returned no rows",
    { statement: 1, status: "empty", rows: 0 },
  ],
] as [string, StatementRows | null, string | null, string, unknown][])(
  "draws healthy bars and notes a graphic value whose own query %s",
  async (_, second, error, ending, outcome) => {
    // Given bars over the first statement and a KPI over the second
    sizeCharts()
    const option = { ...barOption([{ datasetId: "q0" }]), ...kpi(1) }

    // When the KPI's query cannot supply its value
    const { container } = renderComponent(
      customBars(option, [bars("A", 10), second], [null, error]),
    )

    // Then the bars draw, and the pane and report note the blank value
    await waitFor(() => expect(barCount(container)).toBe(1))
    const path = "graphic.elements[1].style.text"
    const notice = `${path} has no value: the query for dataset "q1" ${ending}.`
    expect(screen.getByRole("status")).toHaveTextContent(notice)
    const report = getRenderReport(BUFFER_ID, "a")!
    expect(renderReportWire(report, true)).toMatchObject({
      status: "drawn",
      option_applied: true,
      statements: [{ statement: 0, status: "ok", rows: 1 }, outcome],
    })
    expect(renderReportWire(report, true).problems).toContainEqual({
      path,
      message: notice,
      severity: "warning",
    })
    expect(renderReportWire(report, false).problems).toEqual([])
    expect(renderReportWire(report, false)).not.toHaveProperty("statements")
  },
)

it.each([
  [
    "fails",
    [null],
    [statementError],
    "failed",
    `Query failed: ${statementError}`,
  ],
  [
    "returns no rows",
    [{ ...bars("A", 10), rows: [] }],
    [null],
    "empty",
    "The query returned no rows.",
  ],
  [
    "no longer has the bound column",
    [{ ...bars("A", 10), columns: [{ name: "label", type: "SYMBOL" }] }],
    [null],
    "refused",
    'Column "amount" is not in dataset "q0".',
  ],
] as [string, (StatementRows | null)[], (string | null)[], string, string][])(
  "shows why a chart with a heading draws nothing when its query %s",
  async (_, statements, errors, status, message) => {
    // Given a bar chart over the SQL with an authored heading
    sizeCharts()
    const option = {
      ...barOption([{ datasetId: "q0" }]),
      graphic: { elements: [{ type: "text", style: { text: "Desk P&L" } }] },
    }

    // When its query cannot supply the bars
    const { container } = renderComponent(
      customBars(option, statements, errors),
    )

    // Then the pane and report say why, as without the heading
    expect(await screen.findByText(message, { exact: false })).toBeVisible()
    expect(instanceIn(container)).toBeUndefined()
    expect(getRenderReport(BUFFER_ID, "a")?.status).toBe(status)
  },
)

it.each([false, true])(
  "keeps a zoomed custom chart's window across a refresh (linked peer: %s)",
  async (withPeer) => {
    // Given a custom time chart whose option sets a zoom window
    sizeCharts()
    setChartSync(
      BUFFER_ID,
      withPeer ? { crosshair: "off", zoom: true } : undefined,
    )
    const leaves: (() => void)[] = []
    const join = (instance: EChartsType | null) => {
      if (instance) leaves.push(joinChartSync(BUFFER_ID, instance))
    }
    const { container, rerender } = renderComponent(
      <Charts rows={200} withPeer={withPeer} onInstance={join} />,
    )
    const chart = (hook: string) => {
      const host = container.querySelector<HTMLElement>(
        `[data-hook="${hook}"] [_echarts_instance_]`,
      )
      return host ? echarts.getInstanceByDom(host) : undefined
    }
    await waitFor(() => {
      expect(primaryXControls(chart("a")!)).not.toHaveLength(0)
      if (withPeer) expect(chart("b")).toBeTruthy()
    })
    const a = chart("a")!
    expect(percent(a)).toEqual([50, 100])

    // When the user zooms it, then its query refreshes with one more row
    act(() => {
      a.dispatchAction({
        type: "dataZoom",
        dataZoomIndex: primaryXControls(a)[0].componentIndex,
        start: 10,
        end: 30,
      })
    })
    const zoomed = values(a)
    rerender(<Charts rows={201} withPeer={withPeer} onInstance={join} />)
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)))

    // Then it keeps the user's window, not the authored one: the same times
    // as its linked peer, or alone the same share of its data
    expect(chart("a")).toBe(a)
    if (withPeer) {
      expect(values(a)).toEqual(zoomed)
      expect(values(chart("b")!)).toEqual(zoomed)
    } else {
      expect(percent(a)).toEqual([10, 30])
    }
    leaves.forEach((leave) => leave())
  },
)

it("keeps the drilled treemap branch on a theme change and forgets a missing branch", async () => {
  // Given two regions with identically named desks in a three-level treemap
  sizeCharts()
  const rawOption = {
    series: [
      {
        name: "Assets",
        type: "treemap",
        leafDepth: 1,
        nodeClick: "zoomToNode",
        data: {
          $rows: {
            query: 0,
            shape: "tree",
            path: ["region", "desk", "symbol"],
            value: "amount",
          },
        },
      },
    ],
  }
  const chart = (dark: boolean, regions: string[]) =>
    themed(
      dark,
      <CustomChart
        bufferId={BUFFER_ID}
        cellId="a"
        rawOption={rawOption}
        statements={[
          {
            columns: [
              ...["region", "desk", "symbol"].map((name) => ({
                name,
                type: "SYMBOL",
              })),
              { name: "amount", type: "DOUBLE" },
            ],
            rows: regions.map((region) => [region, "Equities", "ABC", 5]),
          },
        ]}
        live={false}
        isFocused
      />,
    )
  const { container, rerender } = renderComponent(
    chart(false, ["West", "East"]),
  )
  type Node = {
    name: string
    children: Node[]
    getAncestors(self: boolean): Node[]
  }
  const model = () =>
    (
      instanceIn(container) as unknown as
        | {
            getModel(): {
              getSeriesByIndex(index: number): { getViewRoot(): Node }
            }
          }
        | undefined
    )
      ?.getModel()
      ?.getSeriesByIndex(0)
  const path = () =>
    model()
      ?.getViewRoot()
      .getAncestors(true)
      .map((node) => node.name)
  await waitFor(() => expect(path()).toEqual(["Assets"]))
  const desk = model()!
    .getViewRoot()
    .children.find((node) => node.name === "East")!.children[0]
  act(() =>
    instanceIn(container)!.dispatchAction({
      type: "treemapRootToNode",
      seriesIndex: 0,
      targetNode: desk,
    }),
  )
  expect(path()).toEqual(["Assets", "East", "Equities"])

  // When the theme changes while the rows refresh in a different order
  rerender(chart(true, ["East", "West"]))
  await waitFor(() => expect(path()).toEqual(["Assets", "East", "Equities"]))

  // Then removing that branch shows the root even though the other desk has the same name
  const updated = new Promise<void>((resolve) => {
    instanceIn(container)!.on("updated", () => resolve())
  })
  rerender(chart(true, ["West"]))
  await updated
  expect(path()).toEqual(["Assets"])
  rerender(chart(false, ["West", "East"]))
  await waitFor(() => expect(path()).toEqual(["Assets"]))
})

it("reports a world map that could not be loaded", async () => {
  // Given a custom map chart whose world map fails to download
  renderComponent(
    <CustomChart
      bufferId={BUFFER_ID}
      cellId="a"
      rawOption={{ series: [{ type: "map", map: "world" }] }}
      statements={[]}
      live={false}
      isFocused={false}
    />,
  )

  // When the download fails, the pane explains what happened.
  const message =
    "Could not load the world map. Reload the console to try again."
  expect(await screen.findByRole("alert")).toHaveTextContent(message)

  // The loader outcome belongs to the current pane and is restricted.
  const report = getRenderReport(BUFFER_ID, "a")!
  expect(renderReportWire(report, true).problems).toEqual([
    { path: "", message, severity: "error" },
  ])
  expect(renderReportWire(report, false).problems).toEqual([])
})

it("waits for the world map when a drawn chart is edited to use it", async () => {
  // Given a drawn custom bar chart, on a page that has not loaded the world map
  sizeCharts()
  const statements: (StatementRows | null)[] = [
    {
      columns: [
        { name: "country", type: "SYMBOL" },
        { name: "v", type: "DOUBLE" },
      ],
      rows: [
        ["France", 1],
        ["Japan", 2],
      ],
    },
  ]
  const chart = (rawOption: Record<string, unknown>) => (
    <CustomChart
      bufferId={BUFFER_ID}
      cellId="a"
      rawOption={rawOption}
      statements={statements}
      live={false}
      isFocused={false}
    />
  )
  const { container, rerender } = renderComponent(
    chart({
      xAxis: { type: "category" },
      yAxis: { type: "value" },
      series: {
        type: "bar",
        datasetId: "q0",
        encode: { x: "country", y: "v" },
      },
    }),
  )
  await waitFor(() =>
    expect(getRenderReport(BUFFER_ID, "a")?.status).toBe("drawn"),
  )
  const applied = vi.spyOn(instanceIn(container)!, "setOption")

  // When the same chart is edited to a world map
  rerender(
    chart({
      series: {
        type: "map",
        map: "world",
        data: { $rows: { shape: "items", name: "country", value: "v" } },
      },
    }),
  )

  // Then the map option never reaches ECharts, and the load failure shows
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Could not load the world map",
  )
  expect(applied).not.toHaveBeenCalled()
})

it("keeps a zoomed category chart's window across a remount and an unchanged save", async () => {
  // Given a custom bar chart over categories whose option opens on its last
  // fifth, zoomed by the user
  sizeCharts()
  const option = {
    xAxis: { type: "category" },
    yAxis: { type: "value" },
    series: [{ type: "bar", datasetId: "q0", encode: { x: "k", y: "v" } }],
    dataZoom: [{ type: "inside", start: 80, end: 100 }],
  }
  const statements: (StatementRows | null)[] = [
    {
      columns: [
        { name: "k", type: "SYMBOL" },
        { name: "v", type: "DOUBLE" },
      ],
      rows: Array.from({ length: 50 }, (_, i) => [`k${i}`, i]),
    },
  ]
  const chart = (dark: boolean, rawOption = option) =>
    themed(
      dark,
      <div data-hook="a">
        <CustomChart
          bufferId={BUFFER_ID}
          cellId="a"
          rawOption={rawOption}
          statements={statements}
          live={false}
          isFocused={false}
          interactions={dark ? { click: { variable: "selected" } } : undefined}
        />
      </div>,
    )
  const { container, rerender } = renderComponent(chart(false))
  const instance = () => {
    const host = container.querySelector<HTMLElement>("[_echarts_instance_]")
    return host ? echarts.getInstanceByDom(host) : undefined
  }
  const range = () =>
    (
      instance()?.getOption() as
        | { dataZoom?: { start: number; end: number }[] }
        | undefined
    )?.dataZoom?.[0]
  await waitFor(() => expect(range()).toMatchObject({ start: 80, end: 100 }))
  const first = instance()!
  act(() => {
    first.dispatchAction({ type: "dataZoom", start: 10, end: 30 })
  })
  await waitFor(() => expect(range()).toMatchObject({ start: 10, end: 30 }))

  // When the chart is drawn on a new instance (the theme changes as a click
  // interaction is added)
  rerender(chart(true))
  await waitFor(() => {
    expect(instance()).toBeTruthy()
    expect(instance() !== first).toBe(true)
  })

  // Then it opens on the window the user chose, not the option's own
  await waitFor(() => expect(range()).toMatchObject({ start: 10, end: 30 }))
  const second = instance()

  // When Chart settings is saved with the same option (a new, equal object)
  rerender(chart(true, structuredClone(option)))
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)))

  // Then the chart keeps that window
  expect(instance()).toBe(second)
  expect(range()).toMatchObject({ start: 10, end: 30 })
})

it("does not retry a failed world map on every data refresh", async () => {
  // Given a custom map chart whose world map failed to download
  const { ensureMaps } = await import("./maps")
  vi.mocked(ensureMaps).mockClear()
  const map = (rows: number) => (
    <CustomChart
      bufferId={BUFFER_ID}
      cellId="a"
      rawOption={{ series: [{ type: "map", map: "world" }] }}
      statements={minutes(rows)}
      live={false}
      isFocused={false}
    />
  )
  const { rerender } = renderComponent(map(3))
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Could not load the world map",
  )

  // When its query refreshes with new rows
  rerender(map(4))

  // Then the alert stays and the map is not requested again
  expect(screen.queryByText("Loading map…")).not.toBeInTheDocument()
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Could not load the world map",
  )
  expect(ensureMaps).toHaveBeenCalledTimes(1)
})

it("keeps a time chart zoomed out to its full range across a remount", async () => {
  // Given a custom time chart that opens on the last half of its data, which
  // the user zoomed out to the full range
  sizeCharts()
  const statements = minutes(200)
  const chart = (dark: boolean) =>
    themed(
      dark,
      <CustomChart
        bufferId={BUFFER_ID}
        cellId="a"
        rawOption={AUTHORED}
        statements={statements}
        live={false}
        isFocused={false}
        interactions={dark ? { click: { variable: "selected" } } : undefined}
      />,
    )
  const { container, rerender } = renderComponent(chart(false))
  const instance = () => {
    const host = container.querySelector<HTMLElement>("[_echarts_instance_]")
    return host ? echarts.getInstanceByDom(host) : undefined
  }
  await waitFor(() => expect(primaryXControls(instance()!)).not.toHaveLength(0))
  const first = instance()!
  act(() => {
    first.dispatchAction({
      type: "dataZoom",
      dataZoomIndex: primaryXControls(first)[0].componentIndex,
      start: 0,
      end: 100,
    })
  })

  // When the chart is drawn on a new instance
  rerender(chart(true))
  await waitFor(() => {
    expect(instance()).toBeTruthy()
    expect(instance() !== first).toBe(true)
    expect(primaryXControls(instance()!)).not.toHaveLength(0)
  })

  // Then it still shows the full range, not the option's last half
  await waitFor(() => expect(percent(instance()!)).toEqual([0, 100]))
})

it("restores a time chart's share of its refreshed data after a remount", async () => {
  // Given an unlinked custom time chart zoomed to 10-30% of its data
  sizeCharts()
  const chart = (rows: number, dark: boolean) =>
    themed(
      dark,
      <CustomChart
        bufferId={BUFFER_ID}
        cellId="a"
        rawOption={PEER}
        statements={minutes(rows)}
        live={false}
        isFocused={false}
        interactions={dark ? { click: { variable: "selected" } } : undefined}
      />,
    )
  const { container, rerender } = renderComponent(chart(200, false))
  const instance = () => {
    const host = container.querySelector<HTMLElement>("[_echarts_instance_]")
    return host ? echarts.getInstanceByDom(host) : undefined
  }
  await waitFor(() => expect(primaryXControls(instance()!)).not.toHaveLength(0))
  const first = instance()!
  act(() => {
    first.dispatchAction({
      type: "dataZoom",
      dataZoomIndex: primaryXControls(first)[0].componentIndex,
      start: 10,
      end: 30,
    })
  })

  // When new rows arrive, then the chart is drawn on a new instance
  rerender(chart(300, false))
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
  const shown = values(first)
  rerender(chart(300, true))
  await waitFor(() => {
    expect(instance()).toBeTruthy()
    expect(instance() !== first).toBe(true)
  })

  // Then it shows the window it showed just before, not the times of the zoom
  await waitFor(() => expect(values(instance()!)).toEqual(shown))
})

it("records a zoom on a control that does not move the x axis", async () => {
  // Given a horizontal bar chart zoomed with a vertical slider on its y axis
  sizeCharts()
  const errors: unknown[] = []
  const chart = (dark: boolean) =>
    themed(
      dark,
      <CustomChart
        bufferId={BUFFER_ID}
        cellId="a"
        rawOption={{
          xAxis: { type: "value" },
          yAxis: { type: "category" },
          series: [
            { type: "bar", datasetId: "q0", encode: { x: "v", y: "k" } },
          ],
          dataZoom: [{ type: "slider", yAxisIndex: 0, orient: "vertical" }],
        }}
        statements={[
          {
            columns: [
              { name: "k", type: "SYMBOL" },
              { name: "v", type: "DOUBLE" },
            ],
            rows: Array.from({ length: 20 }, (_, i) => [`k${i}`, i]),
          },
        ]}
        live={false}
        isFocused={false}
        interactions={dark ? { click: { variable: "selected" } } : undefined}
      />,
    )
  const { container, rerender } = renderComponent(chart(false))
  const instance = () => {
    const host = container.querySelector<HTMLElement>("[_echarts_instance_]")
    return host ? echarts.getInstanceByDom(host) : undefined
  }
  const range = () =>
    (
      instance()?.getOption() as
        | { dataZoom?: { start: number; end: number }[] }
        | undefined
    )?.dataZoom?.[0]
  await waitFor(() => expect(range()).toBeDefined())
  const first = instance()!

  // When the user zooms it
  act(() => {
    try {
      first.dispatchAction({ type: "dataZoom", start: 20, end: 60 })
    } catch (error) {
      errors.push(error)
    }
  })

  // Then nothing throws, and a new instance opens on that window
  expect(errors).toEqual([])
  rerender(chart(true))
  await waitFor(() => {
    expect(instance()).toBeTruthy()
    expect(instance() !== first).toBe(true)
  })
  await waitFor(() => expect(range()).toMatchObject({ start: 20, end: 60 }))
})

const clickSeriesItem = (chart: EChartsType, dataIndex: number) => {
  const params = (
    chart as unknown as {
      getModel(): {
        getSeriesByIndex(i: number): {
          getDataParams(i: number): Record<string, unknown>
        }
      }
    }
  )
    .getModel()
    .getSeriesByIndex(0)
    .getDataParams(dataIndex)
  act(() => {
    ;(
      chart as unknown as { trigger(name: string, event: unknown): void }
    ).trigger("click", { ...params, componentType: "series" })
  })
}

it("writes the clicked dataset row's column after a filter transform", async () => {
  // Given desks, filtered to the open ones, drawn as bars whose click sets
  // the desk
  sizeCharts()
  const statements: StatementRows[] = [
    {
      columns: [
        { name: "desk", type: "SYMBOL" },
        { name: "open", type: "BOOLEAN" },
        { name: "id", type: "LONG" },
        { name: "pnl", type: "DOUBLE" },
      ],
      rows: [
        ["east", false, "9007199254740993", 1],
        ["west", true, "9007199254740995", 2],
        [null, true, "9007199254740997", 3],
      ],
    },
  ]
  const writes: Record<string, string>[] = []
  const chart = (column?: string) => {
    const interactions = { click: { variable: "desk", column } }
    return (
      <CustomChart
        bufferId={BUFFER_ID}
        cellId="a"
        rawOption={{
          dataset: [
            {
              id: "open",
              fromDatasetId: "q0",
              transform: {
                type: "filter",
                config: { dimension: "open", "=": true },
              },
            },
          ],
          xAxis: { type: "category" },
          yAxis: { type: "value" },
          series: [
            { type: "bar", datasetId: "open", encode: { x: "desk", y: "pnl" } },
          ],
        }}
        statements={statements}
        live={false}
        isFocused={false}
        interactions={interactions}
        events={interactionEvents(
          interactions,
          (values) => writes.push(values),
          () => statements,
        )}
      />
    )
  }
  const { container, rerender } = renderComponent(chart())
  const instance = () => {
    const host = container.querySelector<HTMLElement>("[_echarts_instance_]")
    return host ? echarts.getInstanceByDom(host) : undefined
  }
  await waitFor(() => expect(instance()?.getOption().series).toBeDefined())
  const click = (dataIndex: number) => clickSeriesItem(instance()!, dataIndex)

  // When the user clicks both bars, unbound and then bound to the id
  click(0)
  click(1)
  rerender(chart("id"))
  await waitFor(() => expect(barCount(container)).toBe(2))
  click(1)

  // Then each writes its own row's desk (NULL for the unnamed one), then its
  // exact id
  expect(writes).toEqual([
    { desk: "'west'" },
    { desk: "null" },
    { desk: "9007199254740997" },
  ])
})

it.each([
  { source: "authored projection", datasetId: "desks", expected: "'EAST-01'" },
  {
    source: "authored category alias",
    datasetId: "desks",
    unbound: true,
    expected: "'east'",
  },
  {
    source: "authored full width",
    datasetId: "desks",
    fullWidth: true,
    expected: "'EAST-01'",
  },
  {
    source: "ambiguous projection",
    datasetId: "desks",
    ambiguous: true,
    expected: "'WEST-02'",
  },
  {
    source: "transformed projection",
    datasetId: "sorted",
    expected: "'WEST-02'",
  },
  { source: "generated dataset", datasetId: "q0", expected: "'EAST-01'" },
  { source: "series data", expected: "'EAST-01'" },
])(
  "resolves clicks through $source to the original SQL row",
  async ({ datasetId, fullWidth, ambiguous, unbound, expected }) => {
    // Given the click uses a SQL column the authored dataset can leave out.
    sizeCharts()
    const desks: StatementRows = {
      columns: [
        { name: "code", type: "SYMBOL" },
        { name: "reading", type: "DOUBLE" },
        { name: "desk", type: "SYMBOL" },
      ],
      rows: [
        ["WEST-02", 4, "west"],
        ["EAST-01", 8, "east"],
        ...(ambiguous ? [["OTHER-03", 8, "east"]] : []),
      ],
    }
    const transformed = datasetId === "sorted"
    const authored = datasetId === "desks" || transformed
    const statements =
      datasetId === "q0" ? [desks, null] : [bars("Other query", 1), desks]
    const source = {
      $rows: {
        query: datasetId === "q0" ? 0 : 1,
        columns: ["desk", "reading"],
      },
    }
    const dataset = {
      id: "desks",
      source: fullWidth
        ? { $rows: { query: 1, columns: ["desk", "reading", "code"] } }
        : source,
      // The authored dataset skips the first SQL row as its header.
      sourceHeader: 1,
      dimensions: fullWidth
        ? ["label", "reading", "code"]
        : ["label", "reading"],
    }
    const sorted = {
      id: "sorted",
      fromDatasetId: "desks",
      transform: {
        type: "sort",
        config: { dimension: "reading", order: "asc" },
      },
    }
    const interactions = {
      click: { variable: "selected", column: unbound ? undefined : "code" },
    }
    let selected = "'WEST-02'"
    const { container } = renderComponent(
      <CustomChart
        bufferId={BUFFER_ID}
        cellId="a"
        rawOption={{
          dataset: transformed
            ? [dataset, sorted]
            : fullWidth
              ? [dataset]
              : dataset,
          xAxis: { type: "category" },
          yAxis: { type: "value" },
          series: {
            type: "bar",
            ...(datasetId
              ? {
                  datasetId,
                  encode: { x: authored ? "label" : "desk", y: "reading" },
                }
              : { data: source }),
          },
        }}
        statements={statements}
        live={false}
        isFocused={false}
        interactions={interactions}
        events={interactionEvents(
          interactions,
          (values) => {
            selected = values.selected
          },
          () => statements,
        )}
      />,
    )

    // When the user clicks east using a real ECharts item event.
    await waitFor(() =>
      expect(barCount(container)).toBe(authored && !ambiguous ? 1 : 2),
    )
    clickSeriesItem(instanceIn(container)!, authored ? 0 : 1)

    // Then a unique direct row selects its bound value. An ambiguous or
    // transformed projection leaves the prior value in place.
    expect(selected).toBe(expected)
    if (ambiguous) {
      const message =
        "The clicked mark matches more than one SQL row. Include columns that uniquely identify each row in the dataset source."
      expect(screen.getByRole("status").textContent).toBe(message)
      const report = getRenderReport(BUFFER_ID, "a")!
      expect(renderReportWire(report, true).problems).toEqual([
        { path: "series[0].dataset", message, severity: "warning" },
      ])
      expect(renderReportWire(report, false).problems).toEqual([])
    } else {
      expect(screen.queryByRole("status")).not.toBeInTheDocument()
    }
  },
)
