// @vitest-environment jsdom
import { renderComponent } from "../../../test/component"
import type { ResultChartTransfer } from "./index"
import React from "react"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { VirtuosoMockContext } from "react-virtuoso"
import { beforeAll, describe, expect, it, vi } from "vitest"
import {
  instanceIn,
  stubChartLayout,
} from "../../Editor/Notebook/DrawCanvas/chartTestHarness"
import { Client, Type } from "../../../utils/questdb"
import { QuestContext } from "../../../providers"
import { ResultChart } from "."
import {
  ROLE_COLUMNS,
  type RoleChartType,
} from "../../Editor/Notebook/CellChart/chartTypes"
import { TYPE_LABELS } from "../../Editor/Notebook/CellChart/QueryControls"
import { preloadChartCode } from "../../Editor/Notebook/CellChart/lazyCharts"

vi.mock("../../../providers", async () => {
  const { createContext } = await import("react")
  return { QuestContext: createContext({}) }
})
vi.mock("../../../modules/ConsoleEventTracker", () => ({ trackEvent: vi.fn() }))
vi.mock(
  "../../Editor/Notebook/CellChart/lazyCharts",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../../Editor/Notebook/CellChart/lazyCharts")
    >()),
    preloadChartCode: vi.fn(),
  }),
)
vi.mock("../../../components/HighlightedSql", () => ({
  HighlightedSql: () => null,
}))

const result = {
  type: Type.DQL as const,
  query:
    "select timestamp_sequence(0, 1000000) rnd_timestamp, x from long_sequence(10)",
  columns: [
    { name: "rnd_timestamp", type: "TIMESTAMP" },
    { name: "x", type: "LONG" },
  ],
  dataset: Array.from({ length: 10 }, (_, i) => [
    new Date(i * 1000).toISOString(),
    i + 1,
  ]),
  count: 10,
  error: undefined,
  notice: undefined,
  timings: { compiler: 0, authentication: 0, count: 0, execute: 0, fetch: 0 },
}
type Result = NonNullable<React.ComponentProps<typeof ResultChart>["result"]>

beforeAll(async () => {
  // Keep the first chart assertion independent of Vitest's cold import time.
  await import("../../Editor/Notebook/CellChart/ChartRenderer")
})

const renderResult = (first: Result) => {
  stubChartLayout()
  const value = {
    quest: new Client(),
    questExecution: {} as React.ContextType<
      typeof QuestContext
    >["questExecution"],
    buildVersion: { type: "oss" as const, version: "test" },
    commitHash: "test",
  }
  let response = first
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(new Response(JSON.stringify(response)))),
  )
  const view = (seed: Result) => (
    <VirtuosoMockContext.Provider
      value={{ viewportHeight: 256, itemHeight: 32 }}
    >
      <QuestContext.Provider value={value}>
        <ResultChart result={seed} visible onResetZoomFocus={() => undefined} />
      </QuestContext.Provider>
    </VirtuosoMockContext.Provider>
  )
  const { container, rerender } = renderComponent(view(first))
  const instance = () => instanceIn(container)
  const options = () =>
    instance()?.getOption() as
      | {
          series?: { type: string; name: string; data: unknown[] }[]
          legend?: {
            selected: Record<string, boolean>
            scrollDataIndex: number
          }[]
          dataZoom?: { start: number; end: number }[]
          xAxis?: { type: string; data?: unknown[] }[]
        }
      | undefined
  return {
    instance,
    options,
    run: (next: Result) => {
      response = next
      rerender(view(next))
    },
  }
}

describe("result chart settings", () => {
  it("enables #640 zoom gestures on the SQL result chart", async () => {
    // Given enough rows for in-plot zoom in the SQL result chart
    const dataset = Array.from({ length: 700 }, (_, i) => [
      new Date(i * 1000).toISOString(),
      i + 1,
    ])
    const { instance, options } = renderResult({
      ...result,
      dataset,
      count: dataset.length,
    })
    await waitFor(() =>
      expect(options()?.dataZoom?.[0]).toMatchObject({
        disabled: false,
        zoomOnMouseWheel: "ctrl",
        moveOnMouseMove: false,
      }),
    )

    // When a zoomed plot is double-clicked, the reset button disappears
    const chart = instance()!
    act(() => chart.dispatchAction({ type: "dataZoom", start: 20, end: 80 }))
    expect(
      screen.getByRole("button", { name: "Reset zoom" }),
    ).toBeInTheDocument()
    fireEvent.doubleClick(chart.getDom().querySelector("canvas")!)
    expect(screen.queryByRole("button", { name: "Reset zoom" })).toBeNull()
    expect(options()?.dataZoom?.[0]).toMatchObject({ start: 0, end: 100 })
  })

  it("resets zoom by double-click after a chart first draws as Pie", async () => {
    const dataset = Array.from({ length: 700 }, (_, i) => [`s${i}`, i + 1])
    const categories = {
      ...result,
      query: "select sym, v from t",
      columns: [
        { name: "sym", type: "SYMBOL" },
        { name: "v", type: "DOUBLE" },
      ],
      dataset,
      count: dataset.length,
    }
    const { instance, options, run } = renderResult(categories)
    const chartType = () => options()?.series?.[0]?.type
    const applyType = async (name: string) => {
      fireEvent.keyDown(screen.getByRole("button", { name: /^Chart type/ }), {
        key: "Enter",
      })
      fireEvent.click(await screen.findByRole("menuitemradio", { name }))
      fireEvent.click(screen.getByRole("button", { name: "Apply" }))
    }

    await waitFor(() => expect(chartType()).toBe("bar"))
    await applyType("Pie")
    await waitFor(() => expect(chartType()).toBe("pie"))
    const previous = instance()
    run({ ...categories })
    await waitFor(() => {
      expect(chartType()).toBe("pie")
      expect(instance()).not.toBe(previous)
    })
    const chart = instance()!

    await applyType("Line")
    await waitFor(() => {
      expect(chartType()).toBe("line")
      expect(options()?.dataZoom?.[0]).toMatchObject({ disabled: false })
    })
    expect(instance()).toBe(chart)
    act(() => chart.dispatchAction({ type: "dataZoom", start: 20, end: 80 }))
    expect(screen.getByRole("button", { name: "Reset zoom" })).toBeVisible()
    fireEvent.doubleClick(chart.getDom().querySelector("canvas")!)
    expect(screen.queryByRole("button", { name: "Reset zoom" })).toBeNull()
    expect(options()?.dataZoom?.[0]).toMatchObject({ start: 0, end: 100 })
  })

  it("keeps Line until Apply commits Bar with the fetched values", async () => {
    // Given
    const { options } = renderResult(result)
    const series = () => options()?.series ?? []
    await waitFor(() => expect(series()[0]?.type).toBe("line"))
    // When
    fireEvent.keyDown(screen.getByRole("button", { name: /^Chart type/ }), {
      key: "Enter",
    })
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Bar" }))
    // Then
    expect(series()[0].type).toBe("line")
    fireEvent.click(screen.getByRole("button", { name: "Apply" }))
    await waitFor(() => expect(series()[0].type).toBe("bar"))
    expect(series()[0].data).toEqual(result.dataset)
  })

  it.each(["ask", "x"])(
    "plots the first numeric column against %s on open",
    async (second) => {
      // Given two SQL measures in SELECT order, without chart settings
      const quote = {
        ...result,
        query: `select bid, ${second} from quotes`,
        columns: [
          { name: "bid", type: "DOUBLE" },
          { name: second, type: "DOUBLE" },
        ],
        dataset: [
          [1, 2],
          [3, 4],
        ],
        count: 2,
      }
      // When the result chart opens
      const { options } = renderResult(quote)
      // Then the first measure supplies X and the second names the scatter series
      await waitFor(() =>
        expect(options()?.series).toMatchObject([
          {
            type: "scatter",
            name: second,
            data: [
              [1, 2],
              [3, 4],
            ],
          },
        ]),
      )
    },
  )

  it("names the missing X-axis when the result has no unambiguous mapping", async () => {
    // Given two timestamps and two measures without axis aliases
    const columns = ["opened", "closed", "bid", "ask"].map((name, index) => ({
      name,
      type: index < 2 ? "TIMESTAMP" : "DOUBLE",
    }))
    // When the result chart opens
    const { instance } = renderResult({
      ...result,
      query: "select opened, closed, bid, ask from quotes",
      columns,
      dataset: [["2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z", 1, 2]],
      count: 1,
    })
    // Then its empty state identifies the axis to set
    expect(
      await screen.findByText("Choose an X-axis column in Chart settings."),
    ).toBeVisible()
    expect(instance()).toBeUndefined()
  })

  it("keeps the only measure when choosing between two timestamps", async () => {
    // Given a query with two event times and one numeric measure.
    const first = "1970-01-01T00:00:00.000000Z"
    const second = "1970-01-01T00:00:01.000000Z"
    const { options, instance } = renderResult({
      ...result,
      query: `select timestamp_sequence(0, 1000000) as received_at,
        timestamp_sequence(1000000, 1000000) as processed_at,
        x as trades from long_sequence(2)`,
      columns: [
        { name: "received_at", type: "TIMESTAMP" },
        { name: "processed_at", type: "TIMESTAMP" },
        { name: "trades", type: "LONG" },
      ],
      dataset: [
        [first, second, 1],
        [second, "1970-01-01T00:00:02.000000Z", 2],
      ],
      count: 2,
    })
    expect(
      await screen.findByText("Choose an X-axis column in Chart settings."),
    ).toBeVisible()
    expect(instance()).toBeUndefined()

    // When the user chooses a timestamp and applies without changing Series.
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: /^X-axis/ }))
    await user.click(
      await screen.findByRole("menuitemradio", { name: "received_at" }),
    )
    await user.click(screen.getByRole("button", { name: "Apply" }))

    // Then the chart plots the original measure against the chosen timestamp.
    await waitFor(() =>
      expect(options()?.series).toMatchObject([
        {
          name: "trades",
          data: [
            [first, 1],
            [second, 2],
          ],
        },
      ]),
    )
  })

  it.each([
    {
      type: "UUID",
      ids: [
        "00000000-0000-0000-0000-000000000001",
        "00000000-0000-0000-0000-000000000002",
      ],
    },
    { type: "IPv4", ids: ["192.0.2.1", "192.0.2.2"] },
  ])(
    "keeps the only measure on Y and asks for an X-axis when IDs are $type",
    async ({ type, ids }) => {
      // Given a result with an identifier and a single measure
      const { options, instance } = renderResult({
        ...result,
        query: "select id, value from readings",
        columns: [
          { name: "id", type },
          { name: "value", type: "DOUBLE" },
        ],
        dataset: [
          [ids[0], 2.5],
          [ids[1], 6.5],
        ],
        count: 2,
      })
      expect(
        await screen.findByText("Choose an X-axis column in Chart settings."),
      ).toBeVisible()
      expect(instance()).toBeUndefined()

      // When the user applies the identifier as X without changing Series
      const user = userEvent.setup()
      await user.click(screen.getByRole("button", { name: /^X-axis/ }))
      await user.click(await screen.findByRole("menuitemradio", { name: "id" }))
      await user.click(screen.getByRole("button", { name: "Apply" }))

      // Then the original measure plots against the chosen category axis
      await waitFor(() =>
        expect(options()).toMatchObject({
          xAxis: [{ type: "category", data: ids }],
          series: [{ type: "bar", name: "value", data: [2.5, 6.5] }],
        }),
      )
    },
  )

  it("plots Boolean measures after choosing an X-axis and lets the user change the selection", async () => {
    // Given an application-named category and a Boolean measure, with no inferred X.
    const { options, instance } = renderResult({
      ...result,
      query:
        "select cast(x as varchar) as device, x % 2 = 0 as online from long_sequence(4)",
      columns: [
        { name: "device", type: "VARCHAR" },
        { name: "online", type: "BOOLEAN" },
      ],
      dataset: [
        ["1", false],
        ["2", true],
        ["3", false],
        ["4", true],
      ],
      count: 4,
    })
    expect(
      await screen.findByText("Choose an X-axis column in Chart settings."),
    ).toBeVisible()
    const user = userEvent.setup()
    const series = () => screen.getByRole("button", { name: /^Series/ })
    const apply = () =>
      user.click(screen.getByRole("button", { name: "Apply" }))

    // When the user chooses device as X and applies the chart settings.
    await user.click(screen.getByRole("button", { name: /^X-axis/ }))
    await user.click(
      await screen.findByRole("menuitemradio", { name: "device" }),
    )
    expect(instance()).toBeUndefined()
    await apply()

    // Then the Boolean plots as zeros and ones and remains available in the picker.
    const expected = [{ type: "bar", name: "online", data: [0, 1, 0, 1] }]
    await waitFor(() => expect(options()?.series).toMatchObject(expected))
    await user.click(series())
    await user.click(
      screen.getByRole("option", { name: "online", selected: true }),
    )
    await user.keyboard("{Escape}")
    await apply()
    expect(
      await screen.findByText("This result has no chartable columns."),
    ).toBeVisible()

    await user.click(series())
    await user.click(
      screen.getByRole("option", { name: "online", selected: false }),
    )
    await user.keyboard("{Escape}")
    await apply()
    await waitFor(() => expect(options()?.series).toMatchObject(expected))
  })

  it("offers a Boolean alongside an existing numeric series", async () => {
    // Given a result whose time axis and numeric series are already inferred.
    const first = "2026-01-01T00:00:00Z"
    const second = "2026-01-01T00:00:01Z"
    const { options } = renderResult({
      ...result,
      query: "select ts, latency, device, online from pings",
      columns: [
        { name: "ts", type: "TIMESTAMP" },
        { name: "latency", type: "DOUBLE" },
        { name: "device", type: "VARCHAR" },
        { name: "online", type: "BOOLEAN" },
      ],
      dataset: [
        [first, 5, "a", false],
        [second, 7, "b", true],
      ],
      count: 2,
    })
    const latency = {
      type: "line",
      name: "latency",
      data: [
        [first, 5],
        [second, 7],
      ],
    }
    await waitFor(() => expect(options()?.series).toMatchObject([latency]))

    // When the user adds the Boolean from Series and applies the setting.
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: /^Series/ }))
    await user.click(
      screen.getByRole("option", { name: "online", selected: false }),
    )
    await user.keyboard("{Escape}")
    await user.click(screen.getByRole("button", { name: "Apply" }))

    // Then the chart keeps the original series and plots Boolean values on the same axis.
    await waitFor(() =>
      expect(options()?.series).toMatchObject([
        latency,
        {
          type: "line",
          name: "online",
          data: [
            [first, 0],
            [second, 1],
          ],
        },
      ]),
    )
  })

  it.each(Object.keys(ROLE_COLUMNS) as RoleChartType[])(
    "names the missing %s columns when Apply cannot draw it",
    async (type) => {
      // Given a plot with numeric metrics that cannot be assigned to preset roles by name
      const metrics = ["a", "b", "c", "d", "e"]
      const { options, instance } = renderResult({
        ...result,
        query: "select ts, a, b, c, d, e from measures",
        columns: [
          { name: "ts", type: "TIMESTAMP" },
          ...metrics.map((name) => ({ name, type: "DOUBLE" })),
        ],
        dataset: [["2026-01-01T00:00:00Z", 1, 2, 3, 4, 5]],
        count: 1,
      })
      await waitFor(() => expect(options()?.series).toHaveLength(5))
      // When the user applies the preset without choosing its columns
      await userEvent.click(screen.getByRole("button", { name: /^Chart type/ }))
      await userEvent.click(
        await screen.findByRole("menuitemradio", { name: TYPE_LABELS[type] }),
      )
      await userEvent.click(screen.getByRole("button", { name: "Apply" }))
      // Then the chart names the missing roles in its empty state
      expect(await screen.findByRole("alert")).toHaveTextContent(
        `Choose columns for ${ROLE_COLUMNS[type].map(([role]) => role).join(", ")}.`,
      )
      expect(instance()).toBeUndefined()
    },
  )

  it("explains why Apply cannot draw an over-limit percentage stack", async () => {
    const dense = {
      ...result,
      columns: [...result.columns, { name: "cohort", type: "STRING" }],
      dataset: Array.from({ length: 31 }, (_, i) => [
        new Date(i * 1000).toISOString(),
        i + 1,
        `cohort${i}`,
      ]),
      count: 31,
    }
    const { options, instance } = renderResult(dense)
    await waitFor(() => expect(options()?.series?.[0].type).toBe("line"))
    await userEvent.click(screen.getByRole("button", { name: /^Chart type/ }))
    await userEvent.click(
      await screen.findByRole("menuitemradio", { name: "Area" }),
    )
    await userEvent.click(screen.getByRole("button", { name: /^Partition by/ }))
    await userEvent.click(
      await screen.findByRole("menuitemradio", { name: "cohort" }),
    )
    await userEvent.click(
      screen.getByRole("checkbox", {
        name: "Stack to 100% at each point",
      }),
    )
    await userEvent.click(screen.getByRole("button", { name: "Apply" }))
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "supports up to 30 partitions",
    )
    expect(instance()).toBeUndefined()
  })

  it("keeps the legend and zoom on a refresh and clears both for different SQL", async () => {
    // Given a result chart with a hidden metric, a scrolled legend and a zoom window
    const from = (table: string, offset: number) => ({
      ...result,
      query: `select ts, bid, ask from ${table}`,
      columns: [
        { name: "ts", type: "TIMESTAMP" },
        { name: "bid", type: "DOUBLE" },
        { name: "ask", type: "DOUBLE" },
      ],
      dataset: Array.from({ length: 300 }, (_, i) => [
        new Date(i * 1000).toISOString(),
        i + offset,
        i + offset + 1,
      ]),
      count: 300,
    })
    const { options, instance, run } = renderResult(from("quotes", 1))
    await waitFor(() => expect(options()?.series?.[0].name).toBe("bid"))
    act(() => {
      instance()!.dispatchAction({ type: "legendUnSelect", name: "bid" })
      instance()!.dispatchAction({ type: "legendScroll", scrollDataIndex: 1 })
      instance()!.dispatchAction({ type: "dataZoom", start: 20, end: 80 })
    })

    // When the same SQL runs again, its new values retain those choices
    run(from("quotes", 10))
    const firstPoint = () => options()?.series?.[0].data[0]
    await waitFor(() => expect(firstPoint()).toContain(10))
    expect(options()?.legend?.[0]).toMatchObject({
      selected: { bid: false },
      scrollDataIndex: 1,
    })
    expect(options()?.dataZoom?.[0]).toMatchObject({ start: 20, end: 80 })

    // Then the next statement opens on its own full view, even with identical aliases
    run(from("trades", 20))
    await waitFor(() => expect(firstPoint()).toContain(20))
    expect(options()?.legend?.[0]).toMatchObject({
      selected: {},
      scrollDataIndex: 0,
    })
    expect(options()?.legend?.[0].selected.bid).not.toBe(false)
    expect(options()?.dataZoom?.[0]).toMatchObject({ start: 0, end: 100 })
  })

  it("starts loading the chart code once the chart view shows", () => {
    // Given a result whose chart view is hidden
    const quest = {
      quest: new Client(),
      questExecution: {} as React.ContextType<
        typeof QuestContext
      >["questExecution"],
      buildVersion: { type: "oss" as const, version: "test" },
      commitHash: "test",
    }
    const view = (visible: boolean) => (
      <QuestContext.Provider value={quest}>
        <ResultChart
          result={result}
          visible={visible}
          onResetZoomFocus={() => undefined}
        />
      </QuestContext.Provider>
    )
    vi.mocked(preloadChartCode).mockClear()
    const { rerender } = renderComponent(view(false))
    expect(preloadChartCode).not.toHaveBeenCalled()

    // When the user switches to the chart
    rerender(view(true))

    // Then the chart code starts loading while the query runs
    expect(preloadChartCode).toHaveBeenCalledOnce()
  })
})

describe("result chart notebook transfer", () => {
  it("offers the frame only once its data is ready, with the applied settings", async () => {
    let respond!: (response: Response) => void
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            respond = resolve
          }),
      ),
    )
    const onTransferChange = vi.fn<[ResultChartTransfer | undefined], void>()
    renderComponent(
      <QuestContext.Provider
        value={{
          quest: new Client(),
          questExecution: {} as React.ContextType<
            typeof QuestContext
          >["questExecution"],
          buildVersion: { type: "oss", version: "test" },
          commitHash: "test",
        }}
      >
        <ResultChart
          result={result}
          visible
          onResetZoomFocus={() => undefined}
          onTransferChange={onTransferChange}
        />
      </QuestContext.Provider>,
    )
    const latest = (): ResultChartTransfer | undefined =>
      onTransferChange.mock.calls.at(-1)?.[0]
    expect(latest()).toBeUndefined()

    respond(new Response(JSON.stringify(result), { status: 200 }))
    await waitFor(() => expect(latest()).toBeDefined())
    expect(latest()?.seed).toBe(result)
    expect(latest()?.query).toMatchObject({
      sql: result.query,
      result: { type: "dql", dataset: result.dataset },
    })
    expect(latest()?.query.chartConfig?.queries[0]?.type).toBe("line")

    fireEvent.keyDown(screen.getByRole("button", { name: /^Chart type/ }), {
      key: "Enter",
    })
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Bar" }))
    fireEvent.click(screen.getByRole("button", { name: "Apply" }))
    await waitFor(() =>
      expect(latest()?.query.chartConfig?.queries[0]?.type).toBe("bar"),
    )
  })
})
