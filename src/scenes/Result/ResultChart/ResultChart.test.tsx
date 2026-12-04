// @vitest-environment jsdom
import { renderComponent } from "../../../test/component"
import React from "react"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import {
  instanceIn,
  stubChartLayout,
} from "../../Editor/Notebook/DrawCanvas/chartTestHarness"
import { Client, Type } from "../../../utils/questdb"
import { QuestContext } from "../../../providers"
import { ResultChart } from "."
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
    vi.fn(async () => new Response(JSON.stringify(response))),
  )
  const view = (seed: Result) => (
    <QuestContext.Provider value={value}>
      <ResultChart result={seed} visible onResetZoomFocus={() => undefined} />
    </QuestContext.Provider>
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
        }
      | undefined
  return {
    instance,
    options,
    run(next: Result) {
      response = next
      rerender(view(next))
    },
  }
}

describe("result chart settings", () => {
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
        name: "Stack series as percentages of the total at each point",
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
