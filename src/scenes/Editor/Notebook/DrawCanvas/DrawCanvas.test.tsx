// @vitest-environment jsdom
import { READ_DETAILS_WITHHELD } from "../../../../utils/tools/agentReadPolicy"
import React, { useLayoutEffect } from "react"
import type { EChartsType } from "echarts"
import { act, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import type { CellResult, NotebookCell } from "../../../../store/notebook"
import { clearRenderReport } from "../renderReports"
import { serializeCell } from "../../../../utils/ai/notebookSnapshot"
import { db } from "../../../../store/db"
import { trackEvent } from "../../../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../../modules/ConsoleEventTracker/events"
import { eventBus } from "../../../../modules/EventBus"
import { EventType } from "../../../../modules/EventBus/types"
import { applyCellSettings } from "../cellSettings"
import type { DrawSettings } from "../CellChart/drawSettings"
import { CHART_TYPES } from "../CellChart/chartTypes"
import {
  CellOverlayProvider,
  CellOverlaySlot,
} from "../settingsDrawer/CellOverlayContext"
import { resultOf, sqlOf, testChartInstance } from "./chartTestHarness"

const BUFFER_ID = 46

vi.mock("../../../../modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

vi.mock("../cellRefresh/CellRefreshContext", async (orig) => {
  const actual = await orig<Record<string, unknown>>()
  const engine = await import("../cellRefresh/cellRefreshEngine")
  return {
    ...actual,
    // A settled fetch for the cell's current SQL (settledKey === queriesKey).
    // Tests may override the block, Stop and settle state the engine reports.
    useCellFetchSelector: (_id: string, select: (s: unknown) => unknown) => {
      const g = globalThis as unknown as {
        __sql: string
        __fetch?: {
          classifyBlock?: unknown
          fetchCancelled?: boolean
          settled?: boolean
        }
      }
      // One state per SQL, so its queries keep their identity across renders
      // as the engine's do.
      const g2 = globalThis as unknown as { __states?: Map<string, unknown> }
      const cache = (g2.__states ??= new Map())
      const fresh = engine.pendingCellFetchState(g.__sql)
      const s = (cache.get(g.__sql) as typeof fresh | undefined) ?? fresh
      cache.set(g.__sql, s)
      const o = g.__fetch ?? {}
      return select({
        ...s,
        settledKey: o.settled === false ? null : s.queriesKey,
        ...(o.classifyBlock ? { classifyBlock: o.classifyBlock } : {}),
        ...(o.fetchCancelled ? { fetchCancelled: true } : {}),
      })
    },
  }
})
vi.mock("../cells/useChartLoading", () => ({
  useChartLoading: () => ({ loading: false, stopVisible: false }),
}))
const actions = {
  setVariableValues: (_values: Record<string, string>) => undefined,
  updateCell: vi.fn(),
  updateSettings: () => undefined,
  getVariables: () => [],
  declareVariables: () => undefined,
  getCellDeclareEntries: () => [],
}
const state = { settings: {} }
vi.mock("../NotebookProvider", () => ({
  useNotebookActions: () => actions,
  useNotebookBufferId: () => 46,
  useNotebookMode: () => "edit",
  useNotebookSettings: () => state.settings,
  useNotebookVariablesState: () => undefined,
}))
vi.mock("../CellChart/lazyCharts", () => ({
  ChartSuspense: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  LazyChartRenderer: ({
    option,
    onInstance,
  }: {
    option: unknown
    onInstance: (instance: EChartsType) => void
  }) => {
    useLayoutEffect(() => {
      onInstance(
        Object.assign({}, testChartInstance, { getModel: () => undefined }),
      )
    }, [onInstance])
    return (
      <div aria-label="Renderer option" data-hook="stub-chart">
        {JSON.stringify(option)}
      </div>
    )
  },
  LazyCustomChart: () => <div />,
  LazyVisualCanvas: (props: {
    events?: Record<string, unknown>
    clickVariableValues?: readonly string[]
  }) => {
    ;(globalThis as unknown as { __visualEvents?: unknown }).__visualEvents =
      props.events
    return (
      <output aria-label="Selected expression">
        {props.clickVariableValues}
      </output>
    )
  },
  preloadChartCode: () => undefined,
}))
vi.mock("@monaco-editor/react", () => ({
  loader: { init: () => new Promise(() => undefined), config: () => undefined },
  Editor: () => null,
}))

import { DrawCanvas } from "./index"

const SQL = "SELECT ts, price FROM trades WHERE ts > dateadd('h', -1, now())"

const dql = (rows: number): CellResult => ({
  results: [
    {
      type: "dql",
      query: SQL,
      columns: [
        { name: "ts", type: "TIMESTAMP" },
        { name: "price", type: "DOUBLE" },
      ],
      dataset: Array.from({ length: rows }, (_, i) => [
        `2026-01-01T00:0${i}:00.000000Z`,
        100 + i,
      ]),
      count: rows,
      fetchedAt: 1,
    },
  ],
  activeResultIndex: 0,
  timestamp: rows + 1,
})

const failed: CellResult = {
  results: [{ type: "error", query: SQL, error: "table does not exist" }],
  activeResultIndex: 0,
  timestamp: 99,
} as unknown as CellResult

const cellWith = (result: CellResult): NotebookCell => ({
  id: "c1",
  position: 0,
  value: SQL,
  mode: "draw",
  result,
})

const ui = (
  cell: NotebookCell,
  onSettingsChange: (patch: Partial<DrawSettings>) => void = () => undefined,
) => (
  <DrawCanvas
    cell={cell}
    isFocused={false}
    refreshIntervalMs={undefined}
    onSettingsChange={onSettingsChange}
    onRetryUnmountWhileFocused={() => undefined}
  />
)

const getCell = (cell: NotebookCell, canReadResults = true) =>
  serializeCell(
    [cell],
    cell.id,
    BUFFER_ID,
    false,
    undefined,
    "loaded",
    canReadResults,
  )

afterEach(() => {
  state.settings = {}
  actions.updateCell.mockClear()
  clearRenderReport(BUFFER_ID, "c1")
  ;(globalThis as unknown as { __fetch?: unknown }).__fetch = undefined
  vi.unstubAllGlobals()
})

it("prompts to draw a transferred chart, then clears deferral even if its query returns zero rows", async () => {
  // Given a transferred chart whose snapshot is missing
  const cell = {
    ...cellWith(dql(0)),
    result: undefined,
    deferInitialDraw: true,
  }
  vi.stubGlobal("__sql", cell.value)
  const refresh = vi.fn()
  eventBus.subscribe(EventType.NOTEBOOK_CELL_REFRESH_CHART, refresh)
  try {
    const { rerender } = renderComponent(ui(cell))
    expect(screen.getByRole("status")).toHaveTextContent("Chart saved")
    expect(actions.updateCell).not.toHaveBeenCalled()

    // When Draw runs and settles with no data rows
    await userEvent.click(screen.getByRole("button", { name: "Draw" }))
    expect(refresh).toHaveBeenCalledWith({ cellId: cell.id })
    expect(trackEvent).toHaveBeenCalledWith(ConsoleEvent.NOTEBOOK_CELL_DRAW, {
      notebookId: BUFFER_ID,
      cellId: cell.id,
      phase: "requested",
      trigger: "manual",
    })
    rerender(ui({ ...cell, result: dql(0) }))

    // Then it displays an ordinary empty chart and will fetch again as needed
    expect(actions.updateCell).toHaveBeenCalledWith(cell.id, {
      deferInitialDraw: undefined,
    })
    expect(screen.queryByRole("button", { name: "Draw" })).toBeNull()
    expect(screen.getByRole("status")).toHaveTextContent(
      "The query returned no rows.",
    )
  } finally {
    eventBus.unsubscribe(EventType.NOTEBOOK_CELL_REFRESH_CHART, refresh)
  }
})

it.each([
  {
    action: "changing a series color",
    edit: async (drawer: Pick<typeof screen, "getByRole">) => {
      await userEvent.click(
        drawer.getByRole("button", { name: /^Color for a:/ }),
      )
      await userEvent.click(
        screen.getByRole("menuitemradio", { name: "Color 4" }),
      )
    },
    expectedQuery: {
      type: "line",
      yColumns: ["a", "b"],
      partitionByColumn: "desk",
      seriesColors: [{ column: "a", color: "purple" }],
    },
  },
  {
    action: "resetting query settings",
    edit: async (drawer: Pick<typeof screen, "getByRole">) => {
      await userEvent.click(
        drawer.getByRole("button", { name: "Reset query settings" }),
      )
    },
    expectedQuery: { type: "scatter", yColumns: ["a"] },
  },
])(
  "persists only the intended bindings when $action with a missing series",
  async ({ edit, expectedQuery }) => {
    // Given a Line chart whose current SELECT temporarily omits a saved series
    vi.stubGlobal("matchMedia", () => ({ matches: true }))
    const fullSql = "SELECT x, a, b FROM readings"
    const reducedSql = "SELECT x, a FROM readings"
    const columns = ["x", "a", "b"].map((name) => ({ name, type: "DOUBLE" }))
    const cell: NotebookCell = {
      ...cellWith(
        resultOf([
          { query: reducedSql, columns: columns.slice(0, 2), rows: [[1, 2]] },
        ]),
      ),
      value: reducedSql,
      chartConfig: {
        xColumn: "x",
        queries: [
          { type: "line", yColumns: ["a", "b"], partitionByColumn: "desk" },
        ],
      },
    }
    const bufferId = await db.buffers.add({
      label: "Line chart",
      value: "",
      position: 0,
      notebookViewState: { cells: [cell] },
    })
    const save = vi.fn((patch: Partial<DrawSettings>) =>
      db.buffers.update(bufferId, {
        notebookViewState: { cells: [applyCellSettings(cell, patch)] },
      }),
    )
    const Pane = ({ cell }: { cell: NotebookCell }) => {
      const [overlay, setOverlay] = React.useState<HTMLDivElement | null>(null)
      ;(globalThis as unknown as { __sql: string }).__sql = cell.value
      return (
        <>
          <CellOverlaySlot ref={setOverlay} />
          <CellOverlayProvider value={overlay}>
            {ui(cell, save)}
          </CellOverlayProvider>
        </>
      )
    }
    const drawnSeries = () => {
      const option = JSON.parse(
        screen.getByLabelText("Renderer option").textContent ?? "{}",
      ) as {
        series: { name: string }[]
      }
      return option.series.map(({ name }) => name)
    }
    const view = renderComponent(<Pane cell={cell} />)
    expect(drawnSeries()).toEqual(["a"])

    // When the author edits and saves through the actual drawer
    act(() =>
      eventBus.publish(EventType.NOTEBOOK_CELL_OPEN_CHART_SETTINGS, {
        cellId: cell.id,
      }),
    )
    const drawer = within(
      await screen.findByRole("dialog", { name: "Chart settings" }),
    )
    await edit(drawer)
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    expect(save).toHaveBeenCalledTimes(1)
    await save.mock.results[0].value

    // Then the storage and the draw after restoring SQL both reflect the edit
    const persisted = (await db.buffers.get(bufferId))?.notebookViewState
      ?.cells[0]
    await db.buffers.delete(bufferId)
    expect(persisted?.chartConfig?.queries[0]).toEqual(expectedQuery)
    view.rerender(
      <Pane
        cell={{
          ...cell,
          chartConfig: persisted?.chartConfig,
          value: fullSql,
          result: resultOf([{ query: fullSql, columns, rows: [[1, 2, 3]] }]),
        }}
      />,
    )
    expect(drawnSeries()).toEqual(expectedQuery.yColumns)
  },
)

describe("DrawCanvas render report", () => {
  it.each(CHART_TYPES.filter((type) => type !== "pie" && type !== "events"))(
    "warns about the capped query drawn as %s in the chart and report",
    (type) => {
      // Given a complete query and a partial result, overlaid by default for scatter
      const names =
        type === "scatter"
          ? ["x", "price"]
          : ["x", "price", "open", "high", "low", "close"]
      const statements = ["a", "b"].map((table) => ({
        query: `SELECT * FROM ${table}`,
        columns: names.map((name) => ({ name, type: "DOUBLE" })),
        rows: [1, 2].map((x) => [x, 3, 2, 5, 1, 4].slice(0, names.length)),
      }))
      const frame = resultOf(statements)
      const [first, second] = frame.results
      if (first.type !== "dql" || second.type !== "dql")
        throw new Error("Expected rows")
      first.fetchedAt = 20
      second.fetchedAt = 10
      second.count = 3
      const cell = { ...cellWith(frame), value: sqlOf(statements) }
      if (type !== "scatter")
        cell.chartConfig = {
          singleQuery: 1,
          xColumn: "x",
          queries: [
            null,
            {
              type,
              yColumns: ["price"],
              band: { lower: "low", upper: "high" },
              range: { start: "low", end: "high" },
              heatmap: { y: "low", value: "high" },
              box: {
                min: "low",
                q1: "open",
                median: "price",
                q3: "close",
                max: "high",
              },
            },
          ],
        }
      vi.stubGlobal("__sql", cell.value)
      // When the chart can still draw the returned prefix
      const view = renderComponent(ui(cell))
      // Then the chart and report identify only the incomplete query
      const message =
        "Query 2: Results were truncated. The chart uses only the first 2 rows."
      expect(screen.getByText(message)).toBeVisible()
      const problems = [{ severity: "warning", message }]
      expect(getCell(cell)).toMatchObject({
        refreshed_at: 10,
        render_report: {
          status: "drawn",
          ...(type === "scatter" && { drawn: { series: 2, points: 4 } }),
          problems,
        },
      })
      if (type !== "scatter") return

      // When the same overlay's first reading falls beyond the fetched prefix
      const empty = {
        ...second,
        dataset: second.dataset.map(([x]) => [x, null]),
      }
      const next = {
        ...cell,
        result: { ...frame, timestamp: 2, results: [first, empty] },
      }
      // Then only the baseline's marks date the chart before and after mount.
      expect(getCell(next).refreshed_at).toBe(20)
      view.rerender(ui(next))
      expect(screen.getByText(message)).toBeVisible()
      expect(getCell(next)).toMatchObject({
        refreshed_at: 20,
        render_report: {
          status: "drawn",
          drawn: { series: 1, points: 2 },
          problems,
        },
      })
      const alone = {
        ...next,
        chartConfig: { xColumn: "x", singleQuery: 0, queries: [] },
      }
      view.rerender(ui(alone))
      expect(screen.queryByText(message)).toBeNull()
      expect(getCell(alone)).toMatchObject({
        refreshed_at: 20,
        render_report: { status: "drawn", problems: [] },
      })
    },
  )

  it("explains why a categorical X hides inferred candle volume", async () => {
    // Given a time chart with inferred volume
    vi.stubGlobal("matchMedia", () => ({ matches: true }))
    const query = "SELECT * FROM candles"
    const columns = [
      { name: "ts", type: "TIMESTAMP" },
      { name: "ticker", type: "STRING" },
      ...["open", "high", "low", "close", "volume"].map((name) => ({
        name,
        type: "DOUBLE",
      })),
    ]
    const rows = [[1000, "ABC", 10, 12, 9, 11, 500]]
    const cell = {
      ...cellWith(resultOf([{ query, columns, rows }])),
      value: query,
    }
    vi.stubGlobal("__sql", query)
    const save = vi.fn<[Partial<DrawSettings>], void>()
    const view = renderComponent(ui(cell, save))
    act(() =>
      eventBus.publish(EventType.NOTEBOOK_CELL_OPEN_CHART_SETTINGS, {
        cellId: cell.id,
      }),
    )
    const drawer = within(
      await screen.findByRole("dialog", { name: "Chart settings" }),
    )
    const volume = drawer.getByRole("button", { name: "Volume column: volume" })
    expect(volume).toBeEnabled()
    // When the author switches X to a ticker
    await userEvent.click(drawer.getByRole("button", { name: "X-axis: ts" }))
    await userEvent.click(screen.getByRole("menuitemradio", { name: "ticker" }))
    // Then the disabled picker, chart and report explain the missing bars
    const reason = "Volume bars require a time or numeric X-axis."
    expect(volume).toBeDisabled()
    expect(drawer.getByText(reason)).toBeVisible()
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    const saved = applyCellSettings(cell, save.mock.calls[0][0])
    view.rerender(ui(saved))
    const message = `Query 1: ${reason}`
    expect(screen.getByText(message)).toBeVisible()
    expect(getCell(saved).render_report).toMatchObject({
      status: "drawn",
      drawn: { series: 1, points: 1 },
      problems: [{ severity: "warning", message }],
    })
  })

  it.each([
    [
      "elapsed_ms",
      "size",
      "its x-axis (elapsed_ms) does not match the first query's.",
    ],
    ["price", "price", 'no series to draw against the x-axis "price".'],
  ])(
    "explains the omitted %s overlay in the chart and report",
    (axis, measure, reason) => {
      // Given an overlay that lacks the chosen X or has only that X selected as Y.
      const statements = ["price", axis].map((name, i) => ({
        query: `SELECT ${name}, size FROM book${i}`,
        columns: [name, "size"].map((name) => ({ name, type: "DOUBLE" })),
        rows: [[10, 5]],
      }))
      const cell: NotebookCell = {
        ...cellWith(resultOf(statements)),
        value: sqlOf(statements),
        chartConfig: {
          xColumn: "price",
          queries: [null, { type: "scatter", yColumns: [measure] }],
        },
      }
      vi.stubGlobal("__sql", cell.value)
      // When the first series can still be drawn.
      renderComponent(ui(cell))
      // Then the user and the agent see the same reason for omitting the second.
      const message = `Query 2 was left out: ${reason}`
      expect(screen.getByText(message)).toBeVisible()
      expect(getCell(cell).render_report).toMatchObject({
        status: "drawn",
        drawn: { series: 1, points: 1 },
        problems: [{ severity: "warning", message }],
      })
    },
  )

  it.each([undefined, 0])(
    "names the missing Gantt field as shown in settings (singleQuery %s)",
    (singleQuery) => {
      // Given a Gantt whose query stopped returning its configured End column
      const sql = "SELECT lane, start_ts FROM jobs"
      ;(globalThis as unknown as { __sql: string }).__sql = sql
      const cell: NotebookCell = {
        ...cellWith(
          resultOf([
            {
              query: sql,
              columns: [
                { name: "lane", type: "SYMBOL" },
                { name: "start_ts", type: "TIMESTAMP" },
              ],
              rows: [["build", "2026-01-01T00:00:00.000000Z"]],
            },
          ]),
        ),
        value: sql,
        chartConfig: {
          singleQuery,
          xColumn: "lane",
          queries: [
            {
              type: "rangeBar",
              yColumns: [],
              range: { start: "start_ts", end: "end_ts" },
            },
          ],
        },
      }

      // When the current result reaches the draw pane
      renderComponent(ui(cell))

      // Then the pane and report point to the same settings field
      const message = 'Query 1: Missing "end_ts" (End). Cannot draw Gantt.'
      expect(screen.getByRole("status")).toHaveTextContent(message)
      expect(getCell(cell).render_report).toMatchObject({
        status: "refused",
        problems: [{ message, severity: "error" }],
      })
    },
  )

  it.each(["pie", "area", "stepArea", "stackedBar"] as const)(
    "explains a capped %s share chart in both the pane and the public report",
    (type) => {
      // Given a share chart with two returned readings out of three
      ;(globalThis as unknown as { __sql: string }).__sql = SQL
      const result = dql(2)
      const cell: NotebookCell = {
        ...cellWith({
          ...result,
          results: result.results.map((r) => ({ ...r, count: 3 })),
        }),
        chartConfig: {
          xColumn: "ts",
          queries: [
            { type, yColumns: ["price"], percentStack: type !== "pie" },
          ],
        },
      }

      // When the notebook draws this result
      renderComponent(ui(cell))

      // Then the local refusal is visible and only Read includes it in a report.
      const chart = type === "pie" ? "a pie" : "a 100% stack"
      const message = `Query 1: ${chart} requires complete results. Narrow the query or aggregate the result in SQL.`
      expect(screen.getByRole("status")).toHaveTextContent(message)
      const report = getCell(cell, true).render_report
      expect(report?.status).toBe("refused")
      expect(report?.problems).toEqual([{ severity: "error", message }])
      expect(getCell(cell, false).render_report).toEqual({
        kind: "chart",
        read_withheld: READ_DETAILS_WITHHELD,
        problems: [],
      })
    },
  )

  it.each([
    ["no rows", dql(0), "The query returned no rows.", "warning", "empty"],
    // The statement's own error, not "no rows" or a pointer to the editor.
    [
      "a failed statement",
      failed,
      "Query failed: table does not exist",
      "error",
      "failed",
    ],
  ] as const)(
    "replaces the previous draw's report when a re-run settles with %s",
    (_label, next, message, severity, status) => {
      ;(globalThis as unknown as { __sql: string }).__sql = SQL
      const first = cellWith(dql(5))
      const { rerender } = renderComponent(ui(first))
      expect(getCell(first).render_report?.drawn).toEqual({
        series: 1,
        points: 5,
        events: 0,
      })

      const second = cellWith(next)
      act(() => {
        rerender(ui(second))
      })
      expect(screen.getAllByText(message).length).toBeGreaterThan(0)
      const report = getCell(second).render_report
      expect(report?.kind).toBe("chart")
      expect(report?.status).toBe(status)
      expect(report?.drawn).toEqual({})
      expect(report?.problems).toEqual([{ message, severity }])
    },
  )

  it.each([
    [
      "its SQL becomes a write",
      "INSERT INTO trades VALUES (now(), 1)",
      { classifyBlock: { kind: "write", queryType: "INSERT" } },
      "Cannot draw a write query ('INSERT'). Switch to Run mode to execute this SQL.",
      "error",
    ],
    [
      "its SQL cannot be classified",
      SQL,
      { classifyBlock: { kind: "failed", message: "validate failed" } },
      "Cannot classify cell SQL (validate failed). Refusing to draw until the query can be classified safely.",
      "error",
    ],
    [
      "its next draw is stopped",
      SQL,
      { fetchCancelled: true, settled: false },
      "Chart loading was cancelled.",
      "warning",
    ],
  ] as const)(
    "replaces the previous draw's report when %s",
    (_label, sql, fetch, message, severity) => {
      const g = globalThis as unknown as { __sql: string; __fetch?: unknown }
      g.__sql = SQL
      const first = cellWith(dql(5))
      const { rerender } = renderComponent(ui(first))
      expect(getCell(first).render_report?.drawn).toEqual({
        series: 1,
        points: 5,
        events: 0,
      })

      // When the cell is blocked or its draw is stopped with nothing drawn
      g.__sql = sql
      g.__fetch = fetch
      const second = { ...cellWith(dql(0)), value: sql, result: undefined }
      act(() => {
        rerender(ui(second))
      })

      // Then the agent reads the state the pane shows, not the old chart
      const report = getCell(second).render_report
      expect(report?.status).toBe(
        "fetchCancelled" in fetch ? "cancelled" : "blocked",
      )
      expect(report?.drawn).toEqual({})
      expect(report?.problems).toEqual([{ message, severity }])
    },
  )

  it("writes the drawn report again once a blocked chart draws the same rows", () => {
    // Given a chart that drew, then could not be classified on the next round
    const g = globalThis as unknown as { __sql: string; __fetch?: unknown }
    g.__sql = SQL
    const cell = cellWith(dql(5))
    const { rerender } = renderComponent(ui(cell))
    g.__fetch = {
      classifyBlock: { kind: "failed", message: "Service Unavailable" },
    }
    act(() => {
      rerender(ui(cell))
    })
    expect(getCell(cell).render_report?.problems[0]?.severity).toBe("error")

    // When a later round classifies it and returns the rows it already holds
    g.__fetch = undefined
    act(() => {
      rerender(ui(cell))
    })

    // Then the agent reads the chart the pane shows again
    const report = getCell(cell).render_report
    expect(report?.status).toBe("drawn")
    expect(report?.drawn).toEqual({ series: 1, points: 5, events: 0 })
    expect(report?.problems).toEqual([])
  })

  it("does not report an edited cell as empty before the engine takes up its SQL", () => {
    // Given a chart that drew
    const g = globalThis as unknown as { __sql: string }
    g.__sql = SQL
    const first = cellWith(dql(5))
    const { rerender } = renderComponent(ui(first))

    // When the agent edits its SQL, which drops the result while the engine
    // still holds the old SQL for its debounce
    const edited = {
      ...first,
      value: "SELECT ts, price FROM trades LIMIT 3",
      result: undefined,
    }
    act(() => {
      rerender(ui(edited))
    })

    // Then the cell is drawing, and the agent is told the draw is pending,
    // not that it has no data
    expect(screen.getAllByText("Drawing…").length).toBeGreaterThan(0)
    const report = getCell(edited).render_report
    expect(report?.status).toBe("waiting")
    expect(report?.problems[0]?.message).toContain(
      "has not rendered for the current inputs",
    )
  })
})

describe("DrawCanvas click interactions", () => {
  it("sets the typed value of a Pie slice by keyboard", async () => {
    // Given visible slices where the click binding reads a different column.
    ;(globalThis as unknown as { __sql: string }).__sql = SQL
    const setVariableValues = vi.spyOn(actions, "setVariableValues")
    const cell: NotebookCell = {
      ...cellWith({
        ...dql(2),
        results: [
          {
            type: "dql",
            query: SQL,
            columns: [
              { name: "desk", type: "SYMBOL" },
              { name: "price", type: "DOUBLE" },
              { name: "id", type: "LONG" },
            ],
            dataset: [
              ["West", 50, "9007199254740993"],
              ["East", 20, "2"],
            ],
            count: 2,
            fetchedAt: 1,
          },
        ],
      }),
      chartConfig: {
        xColumn: "desk",
        singleQuery: 0,
        queries: [{ type: "pie", yColumns: ["price"] }],
      },
      interactions: { click: { variable: "deskId", column: "id" } },
    }
    const view = renderComponent(ui(cell))
    const user = userEvent.setup()

    // When a keyboard user opens the selector and chooses the first slice.
    await user.tab()
    const trigger = screen.getByRole("button", { name: "Set deskId from pie" })
    expect(trigger).toHaveFocus()
    await user.keyboard("{Enter}")
    expect(screen.getByRole("combobox")).toHaveFocus()
    await user.keyboard("West{Enter}")

    // Then the selected row writes the exact LONG, and the trigger regains focus.
    expect(setVariableValues).toHaveBeenCalledTimes(1)
    expect(setVariableValues).toHaveBeenCalledWith({
      deskId: "9007199254740993",
    })
    expect(trigger).toHaveFocus()
    view.rerender(
      ui({
        ...cell,
        interactions: { click: { variable: "deskId", column: "missing" } },
      }),
    )
    expect(
      screen.queryByRole("button", { name: "Set deskId from pie" }),
    ).not.toBeInTheDocument()
  })

  it("supplies the selected value after a case-only rename", () => {
    // Given a stat whose variable was renamed in the notebook
    ;(globalThis as unknown as { __sql: string }).__sql = SQL
    state.settings = { variables: [{ name: "Picked", value: "100" }] }
    const cell: NotebookCell = {
      ...cellWith(dql(1)),
      interactions: { click: { variable: "picked", column: "price" } },
      chartConfig: {
        xColumn: null,
        queries: [],
        visual: { type: "stat", columns: { value: "price" } },
      },
    }
    // When the visual receives its saved selection
    renderComponent(ui(cell))
    // Then it can highlight the matching tile
    expect(screen.getByLabelText("Selected expression")).toHaveTextContent(
      "100",
    )
  })

  it("writes a visual's click on a LONG column as a number", () => {
    // Given a gauge whose click sets a LONG id, which QuestDB sends as text
    ;(globalThis as unknown as { __sql: string }).__sql = SQL
    const setVariableValues = vi.spyOn(actions, "setVariableValues")
    const cell: NotebookCell = {
      ...cellWith({
        results: [
          {
            type: "dql",
            query: SQL,
            columns: [
              { name: "id", type: "LONG" },
              { name: "v", type: "DOUBLE" },
            ],
            dataset: [["42", 75]],
            count: 1,
            fetchedAt: 1,
          },
        ],
        activeResultIndex: 0,
        timestamp: 2,
      }),
      chartConfig: {
        xColumn: null,
        queries: [],
        visual: { type: "gauge", columns: { value: "v" } },
      },
      interactions: { click: { variable: "sel", column: "id" } },
    } as NotebookCell
    renderComponent(ui(cell))

    // When the user clicks the drawn item, which was drawn from the first row
    const events = (
      globalThis as unknown as {
        __visualEvents?: Record<string, (p: unknown, i: unknown) => void>
      }
    ).__visualEvents
    events?.click(
      {
        componentType: "series",
        data: { value: 75, pick: { statement: 0, rows: [0] } },
      },
      {},
    )

    // Then the variable holds the number, typed by the result's column
    expect(setVariableValues).toHaveBeenCalledWith({ sel: "42" })
    setVariableValues.mockRestore()
  })
})
