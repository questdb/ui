// @vitest-environment jsdom
import { renderComponent } from "../../../../test/component"
import { darkTheme } from "../../../../theme"
import React, { useState } from "react"
import { fireEvent, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { Button } from "../../../../components/Button"
import { Dialog } from "../../../../components/Dialog"
import { DrawSettingsDrawer } from "./DrawSettingsDrawer"
import { questClient } from "../../../../utils/questdb/queryClient"
import type { DrawSettings } from "./drawSettings"
import type { ChartConfig, QueryChart } from "./chartTypes"
import { resolveDraw, type QueryTab } from "../DrawCanvas/drawCanvasUtils"
import { buildEchartsOption } from "./buildEchartsOption"
import { withoutUnofferedOptions } from "./chartOptions"
import { interactionEvents } from "../interactions/chartInteractions"
import type { StatementRows } from "../visuals/statementRows"
import {
  CellOverlayProvider,
  CellOverlaySlot,
} from "../settingsDrawer/CellOverlayContext"

vi.mock("@monaco-editor/react", () => ({
  loader: { init: () => new Promise(() => undefined), config: () => undefined },
  Editor: ({
    value,
    onChange,
    options,
  }: {
    value: string
    onChange: (v: string) => void
    options: { ariaLabel: string }
  }) => (
    <div className="monaco-editor">
      <textarea
        aria-label={options.ariaLabel}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  ),
}))

// The custom option editor loads with the chart code; load it up front so
// the tests that open it do not wait on ECharts inside a findBy timeout.
beforeAll(async () => {
  await Promise.all([
    import("./CustomOptionSettings"),
    import("./GuideSettings"),
  ])
})

const columns = [
  { name: "ts", type: "TIMESTAMP" },
  { name: "symbol", type: "SYMBOL" },
  { name: "price", type: "DOUBLE" },
]

const effective: ChartConfig = {
  xColumn: "ts",
  queries: [{ type: "line", yColumns: ["price"] }],
}

const tabs: QueryTab[] = [
  {
    index: 0,
    label: "Q1",
    query: "SELECT ts, symbol, price FROM trades",
    columns,
    xColumn: "ts",
    inferredX: "ts",
    compatible: true,
    inferredChart: { type: "line", yColumns: ["price"] },
  },
]

const statements: StatementRows[] = [
  { columns, rows: [["2026-01-01T00:00:00.000000Z", "BTC", 1]] },
]

const resolveSettings = (config: ChartConfig, results: StatementRows[]) =>
  resolveDraw(
    results.map((_, i) => `SELECT * FROM query${i + 1}`),
    results.map(({ columns, rows }, i) => ({
      type: "dql",
      query: `SELECT * FROM query${i + 1}`,
      statementIndex: i,
      columns,
      dataset: rows as Parameters<typeof resolveDraw>[1][number]["dataset"],
      count: rows.length,
    })),
    config,
  )

const Fixture = ({
  saved,
  onSave,
  statementsOverride,
  tabsOverride,
  effectiveOverride,
  children,
}: {
  saved: DrawSettings
  onSave: (next: DrawSettings) => void
  statementsOverride?: StatementRows[]
  tabsOverride?: QueryTab[]
  effectiveOverride?: ChartConfig
  children?: React.ReactNode
}) => {
  const [overlay, setOverlay] = useState<HTMLDivElement | null>(null)
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button onClick={() => setOpen(true)}>Open settings</Button>
      {children}
      <CellOverlaySlot ref={setOverlay} />
      <CellOverlayProvider value={overlay}>
        <DrawSettingsDrawer
          open={open}
          onClose={() => setOpen(false)}
          initialDraft={null}
          onDraftChange={() => undefined}
          appearInPlace
          tabs={tabsOverride ?? tabs}
          saved={saved}
          effective={
            effectiveOverride ??
            (tabsOverride
              ? {
                  ...effective,
                  queries: [
                    ...effective.queries,
                    { type: "line", yColumns: ["price"] },
                  ],
                }
              : effective)
          }
          statements={statementsOverride ?? statements}
          onSave={onSave}
        />
      </CellOverlayProvider>
    </>
  )
}

const openDrawer = async () => {
  fireEvent.click(screen.getByRole("button", { name: "Open settings" }))
  return screen.findByRole("dialog", { name: "Chart settings" })
}

const customLabel = "Custom chart (ECharts JSON)"

const chooseVisualization = async (drawer: HTMLElement, name: string) => {
  await userEvent.click(
    within(drawer).getByRole("button", { name: /^Chart type:/ }),
  )
  await userEvent.click(screen.getByRole("menuitemradio", { name }))
}

const chooseSetting = async (
  drawer: Pick<typeof screen, "getByRole">,
  label: RegExp,
  option: string | RegExp,
) => {
  await userEvent.click(drawer.getByRole("button", { name: label }))
  await userEvent.click(screen.getByRole("menuitemradio", { name: option }))
}

const chooseHue = async (
  drawer: Pick<typeof screen, "getByRole">,
  label: string | RegExp,
  hue: string,
) => {
  await userEvent.click(drawer.getByRole("button", { name: label }))
  await userEvent.click(screen.getByRole("menuitemradio", { name: hue }))
}

describe("draw settings drawer", () => {
  it("keeps typed Pie categories in their source slots through Save, removal and Cancel", async () => {
    // Given two statements with the same category binding and a high-cardinality result
    const pie: ChartConfig = {
      xColumn: "symbol",
      singleQuery: 0,
      queries: [{ type: "pie", yColumns: ["price"] }, null],
    }
    const onSave = vi.fn()
    const highCardinality = {
      columns,
      rows: Array.from({ length: 20000 }, (_, i) => [
        "2026-01-01T00:00:00Z",
        "asset-" + i,
        i,
      ]),
    }
    const Stateful = () => {
      const [chartConfig, setChartConfig] = useState(pie)
      return (
        <Fixture
          saved={{ chartConfig }}
          effectiveOverride={chartConfig}
          tabsOverride={[tabs[0], { ...tabs[0], index: 1 }]}
          statementsOverride={[highCardinality, statements[0]]}
          onSave={(next) => {
            onSave(next)
            setChartConfig(next.chartConfig)
          }}
        />
      )
    }
    renderComponent(<Stateful />)
    let drawer = within(await openDrawer())
    const pin = async (hue: string) => {
      await userEvent.click(drawer.getByRole("button", { name: "Add color" }))
      const field = drawer.getByRole("textbox", { name: "Category value" })
      expect(field).toHaveFocus()
      await userEvent.type(field, "future BTC")
      await chooseHue(drawer, /^New category color/, hue)
    }

    // When adding the same future value in separate statements
    expect(drawer.getAllByRole("button").length).toBeLessThan(30)
    await pin("Color 8")
    await chooseSetting(drawer, /^Source:/, /^Query 2/)
    expect(
      drawer.queryByRole("button", { name: "Color for future BTC: Color 8" }),
    ).toBeNull()
    await pin("Color 4")
    await chooseSetting(drawer, /^Source:/, /^Query 1/)
    expect(
      drawer.getByRole("button", { name: "Color for future BTC: Color 8" }),
    ).toBeVisible()
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    await waitFor(() =>
      expect(savedOf(onSave).chartConfig.queries).toMatchObject([
        {
          categoryColors: [
            { column: "symbol", value: "future BTC", color: "orange" },
          ],
        },
        {
          categoryColors: [
            { column: "symbol", value: "future BTC", color: "purple" },
          ],
        },
      ]),
    )

    // Then removing one pin only changes the draft and cancelling restores it
    drawer = within(await openDrawer())
    await chooseSetting(drawer, /^Source:/, /^Query 2/)
    await userEvent.click(
      drawer.getByRole("button", { name: "Remove color for future BTC" }),
    )
    expect(
      drawer.queryByRole("button", { name: "Color for future BTC: Color 4" }),
    ).toBeNull()
    await userEvent.click(
      drawer.getByRole("button", { name: "Close chart settings" }),
    )
    drawer = within(await openDrawer())
    await chooseSetting(drawer, /^Source:/, /^Query 2/)
    expect(
      drawer.getByRole("button", { name: "Color for future BTC: Color 4" }),
    ).toBeVisible()
  })

  it("shows a drawn category's color and offers a palette color for a future category", async () => {
    // Given a graph with two categories already drawn
    const chart: ChartConfig = {
      xColumn: null,
      queries: [],
      visual: {
        type: "graph",
        columns: { from: "origin", to: "destination", value: "frames" },
      },
    }
    const results = [
      {
        columns: [
          { name: "origin", type: "SYMBOL" },
          { name: "destination", type: "SYMBOL" },
          { name: "frames", type: "LONG" },
        ],
        rows: [["North", "South", 7]],
      },
    ]
    const onSave = vi.fn()
    renderComponent(
      <Fixture
        saved={{ chartConfig: chart }}
        effectiveOverride={chart}
        statementsOverride={results}
        onSave={onSave}
      />,
    )
    const drawer = within(await openDrawer())

    // When opening the color menu before or after entering a category value
    await userEvent.click(drawer.getByRole("button", { name: "Add color" }))
    const field = drawer.getByRole("textbox", { name: "Category value" })
    const openColor = (choice: number) =>
      userEvent.click(
        drawer.getByRole("button", {
          name: `New category color: Color ${choice}`,
        }),
      )
    const selectedColor = (choice: number) =>
      screen.getByRole("menuitemradio", {
        name: `Color ${choice}`,
        checked: true,
      })

    // Then a blank or future category has a palette color, and a drawn one shows its current color
    await openColor(1)
    expect(selectedColor(1)).toBeVisible()
    await userEvent.keyboard("{Escape}")
    await userEvent.type(field, "South")
    await openColor(2)
    expect(selectedColor(2)).toBeVisible()
    await userEvent.keyboard("{Escape}")
    await userEvent.clear(field)
    await userEvent.type(field, "Future")
    await openColor(1)
    await userEvent.click(selectedColor(1))
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    expect(savedOf(onSave).chartConfig.visual?.categoryColors).toEqual([
      {
        source: 0,
        column: "origin",
        to: "destination",
        value: "Future",
        color: "blue",
      },
    ])
  })

  it("offers a metric only for a multi-metric partition and keeps dormant pins out of the active editor", async () => {
    // Given a Scatter with two selected Y columns, two grouping fields and an optional numeric scale
    const available = [
      ...columns,
      { name: "station", type: "SYMBOL" },
      { name: "volume", type: "DOUBLE" },
    ]
    const config: ChartConfig = {
      xColumn: "ts",
      queries: [
        {
          type: "scatter",
          yColumns: ["price", "volume"],
          partitionByColumn: "symbol",
        },
      ],
    }
    const onSave = vi.fn()
    renderComponent(
      <Fixture
        saved={{ chartConfig: config }}
        effectiveOverride={config}
        tabsOverride={[{ ...tabs[0], columns: available }]}
        statementsOverride={[
          {
            columns: available,
            rows: [["2026-01-01T00:00:00Z", "BTC", 1, "BTC", 2]],
          },
        ]}
        onSave={onSave}
      />,
    )
    const drawer = within(await openDrawer())

    // When coloring a future partition on only the volume metric
    await userEvent.click(drawer.getByRole("button", { name: "Add color" }))
    await userEvent.type(
      drawer.getByRole("textbox", { name: "Category value" }),
      "future · North",
    )
    await chooseSetting(drawer, /^Metric:/, "volume")
    await chooseHue(drawer, /^New category color/, "Color 4")
    const pin = { name: "Color for future · North · volume: Color 4" }
    expect(drawer.getByRole("button", pin)).toBeVisible()

    // Then a different grouping or numeric scale hides the dormant pin and clearing either restores it
    await chooseSetting(drawer, /^Partition by:/, "station")
    expect(drawer.queryByRole("button", pin)).toBeNull()
    await chooseSetting(drawer, /^Partition by:/, "symbol")
    expect(drawer.getByRole("button", pin)).toBeVisible()
    await chooseSetting(drawer, /^Point colour column:/, "volume")
    expect(drawer.queryByRole("button", { name: "Add color" })).toBeNull()
    await chooseSetting(drawer, /^Point colour column:/, "None")
    expect(drawer.getByRole("button", pin)).toBeVisible()
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    await waitFor(() =>
      expect(savedOf(onSave).chartConfig.queries[0]?.categoryColors).toEqual([
        {
          column: "symbol",
          metric: "volume",
          value: "future · North",
          color: "purple",
        },
      ]),
    )
  })

  it("keeps split Volume profile categories and the plain bar hue scoped to the selected source", async () => {
    // Given a two-source Volume profile with a plain hue in each source
    const config: ChartConfig = {
      ...effective,
      visual: {
        type: "volumeProfile",
        source: 0,
        columns: { price: "price", value: "price" },
        barColors: [
          { source: 0, color: "purple" },
          { source: 1, color: "orange" },
        ],
      },
    }
    const onSave = vi.fn()
    renderComponent(
      <Fixture
        saved={{ chartConfig: config }}
        effectiveOverride={config}
        tabsOverride={[tabs[0], { ...tabs[0], index: 1 }]}
        statementsOverride={[statements[0], statements[0]]}
        onSave={onSave}
      />,
    )
    const drawer = within(await openDrawer())
    expect(
      drawer.getByRole("button", { name: "Bar color: Color 4" }),
    ).toBeVisible()

    // When choosing a color for blank values without a separate NULL setting
    await chooseSetting(drawer, /^Split by:/, "symbol")
    expect(drawer.queryByRole("button", { name: /^Bar color:/ })).toBeNull()
    await userEvent.click(drawer.getByRole("button", { name: "Add color" }))
    expect(drawer.queryByRole("button", { name: /^Metric:/ })).toBeNull()
    expect(drawer.queryByRole("checkbox", { name: "SQL NULL" })).toBeNull()
    expect(drawer.getByRole("textbox", { name: "Category value" })).toHaveValue(
      "",
    )
    await chooseHue(drawer, /^New category color/, "Color 9")
    expect(
      drawer.getByRole("button", { name: "Color for Blank: Color 9" }),
    ).toBeVisible()

    // Then moving to a different slot with the same columns does not reuse the pin
    await chooseSetting(drawer, /^Source:/, /^Query 2/)
    expect(
      drawer.queryByRole("button", { name: "Color for Blank: Color 9" }),
    ).toBeNull()
    await chooseSetting(drawer, /^Split by:/, "None")
    expect(
      drawer.getByRole("button", { name: "Bar color: Color 8" }),
    ).toBeVisible()
    await chooseSetting(drawer, /^Source:/, /^Query 1/)
    expect(
      drawer.getByRole("button", { name: "Bar color: Color 4" }),
    ).toBeVisible()
    await chooseSetting(drawer, /^Split by:/, "symbol")
    expect(
      drawer.getByRole("button", { name: "Color for Blank: Color 9" }),
    ).toBeVisible()
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    await waitFor(() =>
      expect(savedOf(onSave).chartConfig.visual).toMatchObject({
        categoryColors: [
          { source: 0, column: "symbol", value: "", color: "teal" },
        ],
        barColors: config.visual?.barColors,
      }),
    )
  })

  it("keeps a metric hue while partitioned or numerically colored, and supports keyboard reset", async () => {
    // Given a size-only Scatter with a numeric color column available
    const scatter = {
      ...effective,
      queries: [
        {
          type: "scatter" as const,
          yColumns: ["price"],
          scatter: { size: "price" },
        },
      ],
    }
    const onSave = vi.fn()
    const Stateful = () => {
      const [chartConfig, setChartConfig] = useState<ChartConfig>(scatter)
      return (
        <Fixture
          saved={{ chartConfig }}
          effectiveOverride={chartConfig}
          onSave={(next) => {
            onSave(next)
            setChartConfig(next.chartConfig ?? scatter)
          }}
        />
      )
    }
    renderComponent(<Stateful />)
    let drawer = within(await openDrawer())

    // When the author chooses Purple by keyboard, then maps a numeric hue or partitions the metric
    const trigger = drawer.getByRole("button", {
      name: "Color for price: Color 1",
    })
    expect(trigger).toHaveStyle({ background: darkTheme.color.dataSeries9 })
    trigger.focus()
    await userEvent.keyboard("{Enter}")
    expect(
      screen.getByRole("menuitemradio", { name: "Color 1", checked: true }),
    ).toBeVisible()
    expect(screen.queryByRole("menuitemradio", { name: "Default" })).toBeNull()
    await userEvent.keyboard("{Home}{ArrowDown}{ArrowDown}{ArrowDown}{Enter}")
    const purple = "Color for price: Color 4"
    expect(drawer.getByRole("button", { name: purple })).toHaveFocus()
    await chooseSetting(drawer, /^Point colour column:/, "price")
    expect(
      drawer.queryByRole("button", { name: /^Color for price:/ }),
    ).toBeNull()
    await chooseSetting(drawer, /^Point colour column:/, "None")
    expect(drawer.getByRole("button", { name: purple })).toBeVisible()
    await chooseSetting(drawer, /^Partition by:/, "symbol")
    expect(
      drawer.queryByRole("button", { name: /^Color for price:/ }),
    ).toBeNull()
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))

    // Then the saved hue returns when the partition is removed and Cancel discards the edit
    drawer = within(await openDrawer())
    await chooseSetting(drawer, /^Partition by:/, "None")
    await chooseHue(drawer, purple, "Color 1")
    expect(
      drawer.getByRole("button", { name: "Color for price: Color 1" }),
    ).toBeVisible()
    await userEvent.click(drawer.getByRole("button", { name: "Cancel" }))
    drawer = within(await openDrawer())
    await chooseSetting(drawer, /^Partition by:/, "None")
    expect(drawer.getByRole("button", { name: purple })).toBeVisible()
    await userEvent.click(
      drawer.getByRole("button", { name: "Reset query settings" }),
    )
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    await waitFor(() =>
      expect(onSave).toHaveBeenLastCalledWith({ chartConfig: effective }),
    )
  })

  it.each([
    {
      label: "Line",
      query: { type: "line" as const, yColumns: ["price"], name: "Second" },
    },
    {
      label: "Range bars (start to end)",
      query: {
        type: "rangeBar" as const,
        yColumns: [],
        range: { start: "price", end: "limit" },
      },
    },
  ])(
    "can combine queries again after a $label is set to Query 2",
    async ({ label, query }) => {
      // Given a user opens an agent-authored chart with an explicit source
      const sqlColumns = [...columns, { name: "limit", type: "DOUBLE" }]
      const results = [0, 1].map(() => ({
        columns: sqlColumns,
        rows: [["2026-01-01T00:00:00Z", "BTC", 1, 2]],
      }))
      const config: ChartConfig = {
        xColumn: "ts",
        singleQuery: 1,
        queries: [{ type: "line", yColumns: ["price"], name: "First" }, query],
      }
      const { effectiveConfig, tabs } = resolveSettings(config, results)
      const onSave = vi.fn()
      renderComponent(
        <Fixture
          saved={{ chartConfig: config }}
          effectiveOverride={effectiveConfig}
          tabsOverride={tabs}
          statementsOverride={results}
          onSave={onSave}
        />,
      )
      const drawer = within(await openDrawer())
      expect(
        drawer.getByRole("button", { name: `Chart type: ${label}` }),
      ).toBeVisible()

      // When the author switches back to plotting both queries
      await chooseSetting(drawer, /^Source: Query 2/, "Combine queries")
      await chooseSetting(drawer, /^Source: Combine queries/, /^Query 2/)
      expect(
        drawer.getByRole("button", { name: `Chart type: ${label}` }),
      ).toBeVisible()
      await chooseSetting(drawer, /^Source: Query 2/, "Combine queries")
      await userEvent.click(drawer.getByRole("button", { name: "Save" }))

      // Then both saved series configurations remain available
      expect(savedOf(onSave).chartConfig.singleQuery).toBeUndefined()
      expect(savedOf(onSave).chartConfig.queries).toEqual(config.queries)
    },
  )

  it("keeps Gantt role colors per statement slot when renaming and switching Source", async () => {
    // Given two sources for a Gantt
    const laneColumns = [
      { name: "job", type: "SYMBOL" },
      { name: "start", type: "TIMESTAMP" },
      { name: "end", type: "TIMESTAMP" },
    ]
    const timeline: ChartConfig = {
      xColumn: "job",
      singleQuery: 0,
      queries: [
        {
          type: "rangeBar",
          yColumns: [],
          range: { start: "start", end: "end" },
        },
        null,
      ],
    }
    const onSave = vi.fn()
    renderComponent(
      <Fixture
        saved={{ chartConfig: timeline }}
        effectiveOverride={timeline}
        tabsOverride={[0, 1].map((index) => ({
          ...tabs[0],
          index,
          columns: laneColumns,
          xColumn: "job",
          query: `SELECT job, start, end FROM jobs${index}`,
        }))}
        statementsOverride={[0, 1].map(() => ({
          columns: laneColumns,
          rows: [["Example", "2026-01-01T00:00:00Z", "2026-01-01T01:00:00Z"]],
        }))}
        onSave={onSave}
      />,
    )
    const drawer = within(await openDrawer())
    const rename = (name: string) =>
      userEvent.type(
        drawer.getByRole("textbox", { name: "Timeline series name" }),
        name,
      )

    // When the author chooses a hue for each SQL slot and renames the first timeline
    await chooseHue(drawer, "Color for Timeline series: Color 1", "Color 4")
    await rename("Mine")
    await chooseSetting(drawer, /^Source:/, /^Query 1/)
    expect(
      drawer.getByRole("button", { name: "Color for Mine: Color 4" }),
    ).toBeVisible()
    await chooseSetting(drawer, /^Source:/, /^Query 2/)
    await chooseHue(drawer, "Color for Timeline series: Color 1", "Color 3")
    await chooseSetting(drawer, /^Source:/, /^Query 1/)
    await rename("Jobs")
    expect(
      drawer.getByRole("button", { name: "Color for Jobs: Color 4" }),
    ).toBeVisible()
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))

    // Then the role colors stay in their original slots
    expect(savedOf(onSave).chartConfig.queries).toMatchObject([
      { name: "Jobs", roleColors: { range: "purple" } },
      { roleColors: { range: "amber" } },
    ])
  })

  it("keeps a World map point hue when changing the source and map mode", async () => {
    // Given a map with both coordinate and country columns
    const mapColumns = [
      { name: "lat", type: "DOUBLE" },
      { name: "lon", type: "DOUBLE" },
      { name: "country", type: "SYMBOL" },
      { name: "value", type: "DOUBLE" },
    ]
    const config: ChartConfig = {
      xColumn: null,
      queries: [null, null],
      visual: {
        type: "map",
        source: 0,
        mapMode: "points",
        columns: { lat: "lat", lon: "lon", value: "value" },
      },
    }
    const onSave = vi.fn()
    renderComponent(
      <Fixture
        saved={{ chartConfig: config }}
        effectiveOverride={config}
        tabsOverride={[0, 1].map((index) => ({
          ...tabs[0],
          index,
          columns: mapColumns,
          query: `SELECT lat, lon, country, value FROM places${index}`,
        }))}
        statementsOverride={[0, 1].map(() => ({
          columns: mapColumns,
          rows: [[12, 34, "Portugal", 0]],
        }))}
        onSave={onSave}
      />,
    )
    const drawer = within(await openDrawer())

    // When choosing Blue and switching both the map mode and the query
    await chooseHue(drawer, "Point color: Color 6", "Color 1")
    await chooseSetting(drawer, /^Show:/, "Countries")
    expect(drawer.queryByRole("button", { name: /^Point color:/ })).toBeNull()
    await chooseSetting(drawer, /^Source:/, /^Query 2/)
    await chooseSetting(drawer, /^Show:/, "Points")
    expect(
      drawer.getByRole("button", { name: "Point color: Color 1" }),
    ).toBeVisible()
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))

    // Then the single visual color is stored alongside the new source and mode
    expect(savedOf(onSave).chartConfig.visual).toMatchObject({
      source: 1,
      mapMode: "points",
      pointColor: "blue",
    })
  })

  it("keeps each Heatmap source's color scale when switching SQL statements", async () => {
    // Given two statements for a Heatmap using the first statement
    const heatmap: ChartConfig = {
      xColumn: "ts",
      singleQuery: 0,
      queries: [
        {
          type: "heatmap",
          yColumns: [],
          heatmap: { y: "symbol", value: "price" },
        },
        null,
      ],
    }
    const onSave = vi.fn()
    const second = {
      ...tabs[0],
      index: 1,
      query: "SELECT ts, symbol, price FROM quotes",
    }
    const Stateful = () => {
      const [chartConfig, setChartConfig] = useState(heatmap)
      return (
        <Fixture
          saved={{ chartConfig }}
          effectiveOverride={chartConfig}
          tabsOverride={[tabs[0], second]}
          statementsOverride={[statements[0], statements[0]]}
          onSave={(next) => {
            onSave(next)
            setChartConfig(next.chartConfig)
          }}
        />
      )
    }
    renderComponent(<Stateful />)
    let drawer = within(await openDrawer())

    // When the author chooses a different color for each statement
    await chooseSetting(drawer, /^Color scale: Color 1$/, "Color 4")
    await chooseSetting(drawer, /^Source:/, /^Query 2/)
    await chooseSetting(drawer, /^Color scale: Color 1$/, "Color 3")
    await chooseSetting(drawer, /^Source:/, /^Query 1/)

    // Then returning to the first statement restores its own color, and Save keeps both
    expect(
      drawer.getByRole("button", { name: "Color scale: Color 4" }),
    ).toBeVisible()
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    await waitFor(() =>
      expect(savedOf(onSave).chartConfig.queries).toMatchObject([
        { colorScale: "purple" },
        { colorScale: "amber" },
      ]),
    )
    drawer = within(await openDrawer())
    expect(
      drawer.getByRole("button", { name: "Color scale: Color 4" }),
    ).toBeVisible()
    await chooseSetting(drawer, /^Source:/, /^Query 2/)
    expect(
      drawer.getByRole("button", { name: "Color scale: Color 3" }),
    ).toBeVisible()
    await chooseSetting(drawer, /^Color scale: Color 3$/, "Color 1")
    expect(
      drawer.getByRole("button", { name: "Color scale: Color 1" }),
    ).toBeVisible()
    await userEvent.click(
      drawer.getByRole("button", { name: "Close chart settings" }),
    )
    drawer = within(await openDrawer())
    await chooseSetting(drawer, /^Source:/, /^Query 2/)
    expect(
      drawer.getByRole("button", { name: "Color scale: Color 3" }),
    ).toBeVisible()
  })

  it("shares Scatter ramps across queries and keeps them after resetting the mapped column", async () => {
    // Given two scatter queries with the same mapped color column and a saved dormant ramp
    const scatter: ChartConfig = {
      ...effective,
      queries: [0, 1].map(() => ({
        type: "scatter",
        yColumns: ["price"],
        scatter: { color: "humidity" },
      })),
      scatterColorScales: [{ column: "temperature", color: "teal" }],
    }
    const available = [
      ...columns,
      { name: "humidity", type: "DOUBLE" },
      { name: "temperature", type: "DOUBLE" },
    ]
    const onSave = vi.fn()
    const Stateful = () => {
      const [chartConfig, setChartConfig] = useState(scatter)
      return (
        <Fixture
          saved={{ chartConfig }}
          effectiveOverride={chartConfig}
          tabsOverride={[0, 1].map((index) => ({
            ...tabs[0],
            index,
            columns: available,
          }))}
          onSave={(next) => {
            onSave(next)
            setChartConfig(next.chartConfig)
          }}
        />
      )
    }
    renderComponent(<Stateful />)
    let drawer = within(await openDrawer())
    const trigger = drawer.getByRole("button", { name: "Color scale: Color 1" })

    // When opening the picker by keyboard and choosing a hue without editing any query
    trigger.focus()
    await userEvent.keyboard("{Enter}")
    const colorChoices = screen.getAllByRole("menuitemradio")
    expect(colorChoices).toHaveLength(10)
    expect(trigger.textContent).toBe("")
    colorChoices.forEach((choice, index) => {
      expect(choice).toHaveAccessibleName(`Color ${index + 1}`)
      expect(choice.textContent).toBe("")
    })
    expect(
      screen.getByRole("menuitemradio", { name: "Color 1", checked: true }),
    ).toBeVisible()
    await userEvent.keyboard("{Home}{ArrowDown}{ArrowDown}{ArrowDown}{Enter}")
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(savedOf(onSave).chartConfig.queries).toBe(scatter.queries)

    // Then reopening shows the saved ramp on both queries
    drawer = within(await openDrawer())
    expect(
      drawer.getByRole("button", { name: "Color scale: Color 4" }),
    ).toBeVisible()
    await userEvent.click(
      drawer.getByRole("button", { name: "Reset query settings" }),
    )
    expect(drawer.queryByRole("button", { name: /^Color scale:/ })).toBeNull()
    await userEvent.click(drawer.getByRole("tab", { name: "Query 2" }))
    expect(
      drawer.getByRole("button", { name: "Color scale: Color 4" }),
    ).toBeVisible()
    await chooseSetting(drawer, /^Point colour column:/, "None")
    expect(drawer.queryByRole("button", { name: /^Color scale:/ })).toBeNull()
    await chooseSetting(drawer, /^Point colour column:/, "humidity")
    expect(
      drawer.getByRole("button", { name: "Color scale: Color 4" }),
    ).toBeVisible()
    await chooseSetting(drawer, /^Color scale:/, "Color 1")
    await chooseSetting(drawer, /^Point colour column:/, "temperature")
    expect(
      drawer.getByRole("button", { name: "Color scale: Color 9" }),
    ).toBeVisible()
    onSave.mockClear()
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(savedOf(onSave).chartConfig.scatterColorScales).toEqual([
      { column: "temperature", color: "teal" },
    ])

    // Selecting the initial Blue scale for the final override removes the saved list.
    drawer = within(await openDrawer())
    await userEvent.click(drawer.getByRole("tab", { name: "Query 2" }))
    await chooseSetting(drawer, /^Color scale: Color 9$/, "Color 1")
    onSave.mockClear()
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(savedOf(onSave).chartConfig).not.toHaveProperty("scatterColorScales")
  })

  it.each([
    ["liquidityHeatmap", "Value"],
    ["map", "Color by"],
  ] as const)(
    "places the %s ramp after %s and uses the initial palette color without an override",
    async (type, label) => {
      // Given a visual with a value mapping and a saved scale
      const chartConfig: ChartConfig = {
        ...effective,
        visual: {
          type,
          ...(type === "map" && { mapMode: "countries" }),
          columns: {
            value: "price",
            ...(type === "map" && { region: "symbol" }),
          },
          colorScale: "purple",
        },
      }
      const onSave = vi.fn()
      renderComponent(<Fixture saved={{ chartConfig }} onSave={onSave} />)
      const drawer = within(await openDrawer())
      const value = drawer.getByRole("button", { name: `${label}: price` })
      const scale = drawer.getByRole("button", { name: "Color scale: Color 4" })
      expect(
        value.compareDocumentPosition(scale) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()

      // When a World map temporarily switches to points or the author returns to its initial scale
      if (type === "map") {
        await chooseSetting(drawer, /^Show:/, "Points")
        expect(
          drawer.queryByRole("button", { name: /^Color scale:/ }),
        ).toBeNull()
        await chooseSetting(drawer, /^Show:/, "Countries")
        await chooseSetting(drawer, /^Color by:/, "price")
        expect(
          drawer.getByRole("button", { name: "Color scale: Color 4" }),
        ).toBeVisible()
      }
      await chooseSetting(
        drawer,
        /^Color scale:/,
        type === "map" ? "Color 6" : "Color 1",
      )
      await userEvent.click(drawer.getByRole("button", { name: "Save" }))

      // Then the override is absent and the visual still reads its mapped values
      await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
      expect(savedOf(onSave).chartConfig.visual).not.toHaveProperty(
        "colorScale",
      )
      expect(savedOf(onSave).chartConfig.visual?.columns?.value).toBe("price")
    },
  )

  const openNumericOverlay = async (second: string[]) => {
    const chartConfig: ChartConfig = { xColumn: null, queries: [] }
    const results = [["price", "size"], second].map((names) => ({
      columns: names.map((name) => ({ name, type: "DOUBLE" })),
      rows: [[10, 2]],
    }))
    const { effectiveConfig, tabs } = resolveSettings(chartConfig, results)
    const onSave = vi.fn()
    renderComponent(
      <Fixture
        saved={{ chartConfig }}
        effectiveOverride={effectiveConfig}
        tabsOverride={tabs}
        statementsOverride={results}
        onSave={onSave}
      />,
    )
    return { drawer: within(await openDrawer()), onSave }
  }

  it.each([null, "price"])(
    "keeps a color edit separate from the X selection (%s)",
    async (xColumn) => {
      // Given a compatible automatic overlay on two differently named numeric axes.
      const { drawer, onSave } = await openNumericOverlay([
        "elapsed_ms",
        "size",
      ])
      expect(drawer.getByRole("tab", { name: "Query 2" })).toBeVisible()
      // When the user changes a color and optionally chooses the displayed X.
      await chooseHue(drawer, /^Color for size:/, "Color 4")
      if (xColumn) await chooseSetting(drawer, /^X-axis: price$/, xColumn)
      // Then only an explicit choice excludes Query 2 and pins that column.
      const warning = drawer.queryByText("Query 2 cannot share this X-axis.")
      if (xColumn) expect(warning).toBeVisible()
      else expect(warning).toBeNull()
      await userEvent.click(drawer.getByRole("button", { name: "Save" }))
      expect(savedOf(onSave).chartConfig).toEqual({
        xColumn,
        queries: [
          {
            type: "scatter",
            yColumns: ["size"],
            seriesColors: [{ column: "size", color: "purple" }],
          },
          null,
        ],
      })
    },
  )

  it("excludes a time series with several rows per category as X and the rows change", async () => {
    // Given two time series, the second with two rows for BTC.
    const chartConfig: ChartConfig = { xColumn: null, queries: [] }
    const at = (symbols: string[]): StatementRows => ({
      columns,
      rows: symbols.map((symbol, i) => [`2026-01-01T00:00:0${i}Z`, symbol, i]),
    })
    const drawerOver = (results: StatementRows[]) => {
      const { effectiveConfig, tabs } = resolveSettings(chartConfig, results)
      return (
        <Fixture
          saved={{ chartConfig }}
          effectiveOverride={effectiveConfig}
          tabsOverride={tabs}
          statementsOverride={results}
          onSave={vi.fn()}
        />
      )
    }
    const first = at(["BTC", "ETH"])
    const { rerender } = renderComponent(
      drawerOver([first, at(["BTC", "ETH", "BTC"])]),
    )
    const drawer = within(await openDrawer())
    const excluded = () =>
      drawer.queryByText("Query 2 cannot share this X-axis.")
    expect(excluded()).toBeNull()
    // When the user picks the category, before saving.
    await chooseSetting(drawer, /^X-axis:/, "symbol")
    // Then the drawer leaves the second one out, as the chart will.
    expect(excluded()).toBeVisible()
    expect(drawer.queryByRole("tab", { name: "Query 2" })).toBeNull()
    // And a refresh that returns one row per symbol brings it back.
    rerender(drawerOver([first, at(["BTC", "ETH"])]))
    expect(excluded()).toBeNull()
    expect(drawer.getByRole("tab", { name: "Query 2" })).toBeVisible()
  })

  it("offers a query for a chosen category only while its split shows every row", async () => {
    // Given bars per symbol, the second query with one row per venue and side.
    const [, symbol, price] = columns
    const results: StatementRows[] = [
      [["BTC", "NYSE", "buy", 1]],
      [
        ["BTC", "NYSE", "buy", 1],
        ["BTC", "NYSE", "sell", 2],
      ],
    ].map((rows) => ({
      columns: [
        symbol,
        { name: "venue", type: "SYMBOL" },
        { name: "side", type: "SYMBOL" },
        price,
      ],
      rows,
    }))
    const bars: QueryChart = { type: "bar", yColumns: ["price"] }
    const chartConfig: ChartConfig = {
      xColumn: null,
      queries: [bars, { ...bars, partitionByColumn: "side" }],
    }
    const { effectiveConfig, tabs } = resolveSettings(chartConfig, results)
    renderComponent(
      <Fixture
        saved={{ chartConfig }}
        effectiveOverride={effectiveConfig}
        tabsOverride={tabs}
        statementsOverride={results}
        onSave={vi.fn()}
      />,
    )
    const drawer = within(await openDrawer())
    const excluded = () =>
      drawer.queryByText("Query 2 cannot share this X-axis.")
    // When the user picks the venue.
    await chooseSetting(drawer, /^X-axis:/, "venue")
    // Then the split keeps both rows of NYSE.
    expect(excluded()).toBeNull()
    // And without the split one of them would be hidden.
    await userEvent.click(drawer.getByRole("tab", { name: "Query 2" }))
    await chooseSetting(drawer, /^Partition by:/, "None")
    expect(excluded()).toBeVisible()
  })

  it("updates automatic series before authoring an overlay on a new axis", async () => {
    // Given automatic scatter plots with opposite column order.
    const { drawer, onSave } = await openNumericOverlay(["size", "price"])
    // When the shared X moves to size and the user edits the second series.
    await chooseSetting(drawer, /^X-axis:/, "size")
    await userEvent.click(drawer.getByRole("tab", { name: "Query 2" }))
    await chooseSetting(drawer, /^Y-axis:/, "Right")
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    // Then that query saves price, not the previous automatic measure.
    expect(savedOf(onSave).chartConfig).toMatchObject({
      xColumn: "size",
      queries: [null, { axis: "right", yColumns: ["price"] }],
    })
  })

  it("keeps the shared axis above the query tabs and guides on their own tab", async () => {
    // Given two compatible query results in a line chart
    const second = {
      ...tabs[0],
      index: 1,
      label: "Q2",
      query: "SELECT ts, price FROM quotes",
    }
    renderComponent(
      <Fixture
        saved={{
          chartConfig: {
            ...effective,
            queries: [...effective.queries, ...effective.queries],
          },
        }}
        tabsOverride={[tabs[0], second]}
        onSave={vi.fn()}
      />,
    )
    const drawer = await openDrawer()
    const controls = within(drawer)
    const q2 = controls.getByRole("tab", { name: "Query 2" })
    expect(controls.getByText(tabs[0].query)).toBeVisible()
    await userEvent.click(q2)
    expect(
      controls.getByRole("button", { name: "Reset query settings" }),
    ).toBeVisible()
    const sql = controls.getByText(second.query)
    expect(sql).toBeVisible()
    expect(controls.queryByText(tabs[0].query)).toBeNull()
    // Then the shared field stays before the tabs, and the series before chart-wide settings.
    const axis = controls.getByRole("button", { name: /^X-axis:/ })
    const series = controls.getByRole("heading", { name: "Series settings" })
    const references = controls.getByRole("tab", { name: "Guides" })
    for (const [first, next] of [
      [axis, q2],
      [q2, sql],
      [sql, series],
    ])
      expect(
        first.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
    expect(
      controls.getByRole("button", { name: "Copy to clipboard" }),
    ).toBeInTheDocument()
    await userEvent.click(references)
    expect(
      await controls.findByRole("button", { name: "Add guide" }),
    ).toBeVisible()
  })

  it("saves an entered timestamp as UTC on the plotted time axis", async () => {
    const onSave = vi.fn()
    renderComponent(
      <Fixture saved={{ chartConfig: effective }} onSave={onSave} />,
    )
    const drawer = within(await openDrawer())
    await userEvent.click(drawer.getByRole("tab", { name: "Guides" }))
    await userEvent.click(
      await drawer.findByRole("button", { name: "Add guide" }),
    )
    const value = drawer.getByLabelText("Value (UTC)")
    expect(value).toHaveAttribute("type", "datetime-local")
    fireEvent.change(value, { target: { value: "2026-06-25T17:42" } })
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    const [guide] = savedOf(onSave).chartConfig.references ?? []
    expect(guide).toMatchObject({ axis: "x", kind: "time", type: "line" })
    expect(Date.parse(String(guide.value))).toBe(Date.UTC(2026, 5, 25, 17, 42))
  })
  it("adds a band independently of formatted columns", async () => {
    const chart: ChartConfig = {
      ...effective,
      queries: [{ type: "line", yColumns: ["price", "volume"] }],
    }
    const tab = {
      ...tabs[0],
      columns: [...columns, { name: "volume", type: "LONG" }],
    }
    const thresholds = [{ value: 10, tone: "warning" as const }]
    const onSave = vi.fn()
    renderComponent(
      <Fixture
        saved={{
          chartConfig: chart,
          formats: { price: { thresholds }, volume: { thresholds } },
        }}
        effectiveOverride={chart}
        tabsOverride={[tab]}
        onSave={onSave}
      />,
    )
    const drawer = within(await openDrawer())
    const choose = async (control: RegExp, option: string) => {
      await userEvent.click(drawer.getByRole("button", { name: control }))
      await userEvent.click(screen.getByRole("menuitemradio", { name: option }))
    }
    await userEvent.click(drawer.getByRole("tab", { name: "Guides" }))
    await userEvent.click(
      await drawer.findByRole("button", { name: "Add guide" }),
    )
    await choose(/^Axis:/, "Y (number)")
    await choose(/^Shape:/, "Band")
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    const error = drawer.getByText(/Set both band bounds/)
    expect(error).toBeVisible()
    expect(error).toHaveStyle({ color: darkTheme.color.statusDanger })
    await userEvent.type(drawer.getByRole("spinbutton", { name: "From" }), "85")
    await choose(/^To bound:/, "Axis edge")
    await userEvent.click(
      drawer.getByRole("button", { name: "Guide colour: Color 1" }),
    )
    expect(
      screen.getByRole("menuitemradio", { name: "Color 1", checked: true }),
    ).toBeVisible()
    await userEvent.click(
      screen.getByRole("menuitemradio", { name: "Color 9" }),
    )
    await userEvent.click(
      drawer.getByRole("button", { name: "Guide colour: Color 9" }),
    )
    expect(
      screen.getByRole("menuitemradio", { name: "Color 9", checked: true }),
    ).toBeVisible()
    await userEvent.click(
      screen.getByRole("menuitemradio", { name: "Color 1" }),
    )
    await userEvent.click(drawer.getByRole("button", { name: "Add guide" }))
    await userEvent.click(
      drawer.getByRole("button", { name: "Remove guide 2" }),
    )
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(savedOf(onSave).chartConfig.references).toEqual([
      {
        type: "band",
        axis: "left",
        kind: "number",
        from: 85,
        to: null,
        color: "blue",
      },
    ])
  })

  it("keeps a paused right-axis reference editable and reassigns it only on request", async () => {
    const chart: ChartConfig = {
      ...effective,
      references: [{ type: "line", value: 4, axis: "right" }],
    }
    const onSave = vi.fn()
    renderComponent(
      <Fixture
        saved={{ chartConfig: chart }}
        effectiveOverride={chart}
        onSave={onSave}
      />,
    )
    const drawer = within(await openDrawer())
    await userEvent.click(drawer.getByRole("tab", { name: "Guides" }))
    expect(await drawer.findByText(/Right axis unavailable/)).toBeVisible()
    await userEvent.click(drawer.getByRole("button", { name: /^Axis:/ }))
    await userEvent.click(
      screen.getByRole("menuitemradio", { name: "Y (number)" }),
    )
    expect(drawer.queryByText(/Right axis unavailable/)).toBeNull()
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(savedOf(onSave).chartConfig.references).toEqual([
      { type: "line", value: 4, axis: "left", kind: "number" },
    ])
  })

  it.each(["stat", "gauge", "bullet", "treemap", "sunburst", "line"] as const)(
    "offers value colouring only for a mapped %s value and preserves existing rules",
    async (type) => {
      const chart: ChartConfig =
        type === "line"
          ? effective
          : {
              ...effective,
              visual: {
                type,
                source: 0,
                columns:
                  type === "treemap" || type === "sunburst"
                    ? { path: ["symbol"], value: "other", change: "price" }
                    : { value: "price" },
              },
            }
      const formats = { price: { signTone: true }, other: { signTone: true } }
      const onSave = vi.fn()
      renderComponent(
        <Fixture
          saved={{ chartConfig: chart, formats }}
          effectiveOverride={chart}
          onSave={onSave}
          statementsOverride={[
            {
              columns: [...columns, { name: "other", type: "DOUBLE" }],
              rows: [],
            },
          ]}
        />,
      )
      const drawer = within(await openDrawer())
      await userEvent.click(drawer.getByRole("tab", { name: "Formats" }))
      for (const column of ["price", "other"]) {
        await userEvent.click(
          drawer.getByRole("button", { name: new RegExp("^" + column) }),
        )
        expect(
          drawer.getByRole("button", {
            name: new RegExp("^" + column + ": show as"),
          }),
        ).toBeVisible()
        expect(
          !!drawer.queryByRole("button", {
            name: new RegExp("^" + column + ": colour"),
          }),
        ).toBe(column === "price" && type !== "line")
      }
      await userEvent.click(drawer.getByRole("button", { name: "Save" }))
      await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
      expect(savedOf(onSave).formats).toEqual(formats)
    },
  )

  it.each([
    ["gauge", undefined, "None", "81.25"],
    ["bullet", { decimals: 1 }, "None", "81.3"],
    ["treemap", undefined, "None", "81.25"],
    ["sunburst", undefined, "None", "81.25"],
  ] as const)(
    "opens %s color rules on the numeric source and preserves an untouched format",
    async (type, format, mode, preview) => {
      // Given two results with the same alias but different types
      const formats = format && { value: format }
      const chart: ChartConfig = {
        ...effective,
        visual: {
          type,
          source: 1,
          columns:
            type === "treemap" || type === "sunburst"
              ? { path: ["symbol"], value: "price", change: "value" }
              : { value: "value" },
        },
      }
      const onSave = vi.fn()
      renderComponent(
        <Fixture
          saved={{ chartConfig: chart, formats }}
          effectiveOverride={chart}
          onSave={onSave}
          tabsOverride={[tabs[0], { ...tabs[0], index: 1 }]}
          statementsOverride={[
            { columns: [{ name: "value", type: "STRING" }], rows: [["text"]] },
            {
              columns: [...columns, { name: "value", type: "DOUBLE" }],
              rows: [["2026-01-01T00:00:00Z", "BTC", 1, 81.25]],
            },
          ]}
        />,
      )
      const drawer = within(await openDrawer())

      // When the author uses the shortcut in the separate color section
      const colorSettings = within(
        drawer.getByRole("region", { name: "Value color" }),
      )
      expect(colorSettings.queryByRole("button", { name: "Value" })).toBeNull()
      expect(
        Boolean(
          colorSettings.queryByRole("button", { name: "Base color: Color 1" }),
        ),
      ).toBe(type === "gauge" || type === "bullet")
      colorSettings
        .getByRole("button", { name: "Edit color rules for value" })
        .focus()
      await userEvent.keyboard("{Enter}")
      expect(
        drawer.getByRole("tab", { name: "Formats", selected: true }),
      ).toBeVisible()
      expect(
        drawer.getByRole("button", { name: /^value /, expanded: true }),
      ).toHaveFocus()
      expect(
        drawer.getByRole("button", { name: `value: colour: ${mode}` }),
      ).toBeVisible()
      expect(drawer.getByText(preview)).toBeVisible()
      await userEvent.click(drawer.getByRole("tab", { name: "Chart" }))
      await userEvent.click(drawer.getByRole("button", { name: "Save" }))

      // Then the original column formats and chart are preserved
      const saved = savedOf(onSave)
      expect(saved.formats).toBe(formats)
      expect(saved.chartConfig).toBe(chart)
    },
  )

  it("edits a temporary rule, cancels it, and then saves a rule and a base color", async () => {
    // Given a Gauge over an unformatted value
    const chart: ChartConfig = {
      ...effective,
      visual: { type: "gauge", source: 0, columns: { value: "price" } },
    }
    const onSave = vi.fn<[DrawSettings], void>()
    const fixture = (saved: DrawSettings) => (
      <Fixture
        saved={saved}
        effectiveOverride={saved.chartConfig}
        onSave={onSave}
      />
    )
    const { rerender } = renderComponent(fixture({ chartConfig: chart }))
    let drawer = within(await openDrawer())
    const editThreshold = async () => {
      await userEvent.click(
        drawer.getByRole("button", { name: "Edit color rules for price" }),
      )
      await chooseSetting(drawer, /^price: colour: None$/, "By thresholds")
      fireEvent.change(
        drawer.getByRole("spinbutton", { name: "price: threshold 1" }),
        {
          target: { value: "80" },
        },
      )
    }

    // When the author cancels a threshold edit, then repeats it with a base hue
    await editThreshold()
    await userEvent.click(drawer.getByRole("button", { name: "Cancel" }))
    expect(onSave).not.toHaveBeenCalled()
    drawer = within(await openDrawer())
    await chooseHue(drawer, "Base color: Color 1", "Color 4")
    await editThreshold()
    await userEvent.click(drawer.getByRole("tab", { name: "Chart" }))
    expect(
      drawer.getByRole("button", { name: "Base color: Color 4" }),
    ).toBeVisible()
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))

    // Then the fallback hue and threshold persist independently
    const saved = savedOf(onSave)
    expect(saved.chartConfig.visual?.baseColor).toBe("purple")
    expect(saved.formats).toEqual({
      price: { thresholds: [{ value: 80, tone: "green" }] },
    })

    // When the author selects Blue, the color rule and mapping survive
    rerender(fixture(saved))
    drawer = within(await openDrawer())
    await chooseHue(drawer, "Base color: Color 4", "Color 1")
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    const [reset] = onSave.mock.calls[1]
    expect(reset.chartConfig.visual).toEqual({
      ...chart.visual,
      baseColor: "blue",
    })
    expect(reset.formats).toBe(saved.formats)
  })

  it("uses the current hierarchy mapping after returning from Formats", async () => {
    // Given a numeric color mapping and a separate numeric size
    const chart: ChartConfig = {
      ...effective,
      visual: {
        type: "treemap",
        source: 0,
        columns: { path: ["symbol"], value: "size", change: "price" },
      },
    }
    const onSave = vi.fn()
    const fixture = (resultColumns: StatementRows["columns"]) => (
      <Fixture
        saved={{ chartConfig: chart }}
        effectiveOverride={chart}
        onSave={onSave}
        statementsOverride={[
          {
            columns: [...resultColumns, { name: "size", type: "DOUBLE" }],
            rows: [["2026-01-01T00:00:00Z", "BTC", 1, 40]],
          },
        ]}
      />
    )
    const { rerender } = renderComponent(fixture(columns))
    const drawer = within(await openDrawer())

    // When the source temporarily drops the focused column
    await userEvent.click(
      drawer.getByRole("button", { name: "Edit color rules for price" }),
    )
    rerender(fixture(columns.filter((column) => column.name !== "price")))
    expect(drawer.getByText("No column has a format yet.")).toBeVisible()
    rerender(fixture(columns))
    expect(
      drawer.queryByRole("button", { name: /^price: colour/ }),
    ).not.toBeInTheDocument()

    // When the author returns and clears the color mapping
    await userEvent.click(drawer.getByRole("tab", { name: "Chart" }))
    await chooseSetting(drawer, /^Color by \(optional\)/, "None")

    // Then the shortcut is gone and a direct Formats visit has no draft row
    expect(
      drawer.queryByRole("button", { name: /Edit color rules/ }),
    ).not.toBeInTheDocument()
    await userEvent.click(drawer.getByRole("tab", { name: "Formats" }))
    expect(drawer.getByText("No column has a format yet.")).toBeVisible()
    expect(
      drawer.queryByRole("button", { name: /^price: colour/ }),
    ).not.toBeInTheDocument()
  })

  it.each([
    ["treemap", "Sunburst", "sunburst"],
    ["sunburst", "Treemap", "treemap"],
  ] as const)(
    "keeps the source, levels, size and color when switching from %s to %s",
    async (from, label, to) => {
      const columns = [
        { name: "country", type: "SYMBOL" },
        { name: "city", type: "SYMBOL" },
        { name: "population", type: "LONG" },
        { name: "temperature", type: "DOUBLE" },
      ]
      const visual = {
        type: from,
        source: 1,
        columns: {
          path: ["country", "city"],
          value: "population",
          change: "temperature",
        },
      }
      const chart = { ...effective, visual }
      const formats = { temperature: { signTone: true } }
      const onSave = vi.fn()
      renderComponent(
        <Fixture
          saved={{ chartConfig: chart, formats }}
          effectiveOverride={chart}
          onSave={onSave}
          tabsOverride={[tabs[0], { ...tabs[0], index: 1, columns }]}
          statementsOverride={[statements[0], { columns, rows: [] }]}
        />,
      )
      const drawer = await openDrawer()
      await chooseVisualization(drawer, label)
      expect(
        within(drawer).getByRole("button", { name: "Subgroup: city" }),
      ).toBeVisible()
      await userEvent.click(
        within(drawer).getByRole("button", { name: "Save" }),
      )
      await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
      expect(savedOf(onSave).chartConfig.visual).toEqual({
        ...visual,
        type: to,
      })
      expect(savedOf(onSave).formats).toEqual(formats)
    },
  )

  it("edits treemap groups one column at a time and saves their order", async () => {
    // Given a dashboard with an existing group
    const onSave = vi.fn()
    const chart: ChartConfig = {
      ...effective,
      visual: {
        type: "treemap",
        source: 0,
        columns: { path: ["region"], value: "price" },
      },
    }
    renderComponent(
      <Fixture
        saved={{ chartConfig: chart }}
        onSave={onSave}
        statementsOverride={[
          {
            columns: [
              ...columns,
              { name: "region", type: "SYMBOL" },
              { name: "city", type: "SYMBOL" },
            ],
            rows: [],
          },
        ]}
      />,
    )
    const drawer = within(await openDrawer())
    expect(drawer.getByRole("button", { name: "Group: region" })).toBeVisible()
    // An empty row can be dismissed without changing the group.
    await userEvent.click(
      drawer.getByRole("button", { name: "+ Add subgroup" }),
    )
    await userEvent.click(
      drawer.getByRole("button", { name: "Remove subgroup 1" }),
    )
    expect(
      drawer.queryByRole("button", { name: "Subgroup: Choose column" }),
    ).toBeNull()
    // When adding two subgroups and removing the middle level
    for (const column of ["city", "symbol"]) {
      await userEvent.click(
        drawer.getByRole("button", { name: "+ Add subgroup" }),
      )
      expect(screen.queryByRole("menu")).toBeNull()
      const picker = drawer.getByRole("button", {
        name: "Subgroup: Choose column",
      })
      expect(picker).toHaveFocus()
      await userEvent.click(picker)
      expect(screen.queryByRole("menuitemradio", { name: "region" })).toBeNull()
      await userEvent.click(screen.getByRole("menuitemradio", { name: column }))
    }
    await userEvent.click(
      drawer.getByRole("button", { name: "Remove subgroup 1" }),
    )
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    // Then the remaining order and size column survive
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(savedOf(onSave).chartConfig.visual?.columns).toEqual({
      path: ["region", "symbol"],
      value: "price",
    })
  })

  it.each([
    {
      horizontal: false,
      axis: "Y-axis",
      left: "Left",
      right: "Right",
      bottomTitle: "Left Y-axis",
      topTitle: "Right Y-axis",
    },
    {
      horizontal: true,
      axis: "Value axis",
      left: "Bottom",
      right: "Top",
      bottomTitle: "Bottom axis",
      topTitle: "Top axis",
    },
  ])(
    "keeps independent bounds and pauses an empty axis with horizontal=$horizontal",
    async ({ horizontal, axis, left, right, bottomTitle, topTitle }) => {
      // Given two enabled queries and independent axis ranges
      const query = {
        ...effective.queries[0]!,
        type: horizontal ? ("bar" as const) : ("line" as const),
      }
      const chart: ChartConfig = {
        ...effective,
        horizontal,
        queries: [query, { ...query, axis: "right" }],
        leftAxis: { min: -15, max: 15 },
        rightAxis: { min: 0, max: 75 },
      }
      const onSave = vi.fn()
      renderComponent(
        <Fixture
          saved={{ chartConfig: chart }}
          effectiveOverride={chart}
          tabsOverride={[0, 1].map((index) => ({ ...tabs[0], index }))}
          onSave={onSave}
        />,
      )
      const drawer = within(await openDrawer())
      const bound = (title: string, name: string) =>
        drawer.getByRole("spinbutton", { name: `${title} ${name}` })

      // When the author moves the first query onto the second query's side
      await chooseSetting(drawer, new RegExp(`^${axis}: ${left}`), right)
      expect(drawer.queryByRole("heading", { name: bottomTitle })).toBeNull()
      expect(bound(topTitle, "maximum")).toHaveValue(75)
      await userEvent.click(drawer.getByRole("tab", { name: "Query 2" }))
      expect(
        drawer.getByRole("button", { name: `${axis}: ${right}` }),
      ).toBeVisible()
      await chooseSetting(drawer, new RegExp(`^${axis}: ${right}`), left)
      expect(bound(bottomTitle, "minimum")).toHaveValue(-15)

      // An explicit minimum must be below the maximum on that axis.
      fireEvent.change(bound(bottomTitle, "minimum"), {
        target: { value: "20" },
      })
      await userEvent.click(drawer.getByRole("button", { name: "Save" }))
      expect(drawer.getByRole("alert")).toHaveTextContent(
        "Minimum must be below maximum.",
      )
      expect(onSave).not.toHaveBeenCalled()
      fireEvent.change(bound(bottomTitle, "minimum"), {
        target: { value: "-20" },
      })
      await userEvent.click(drawer.getByRole("button", { name: "Save" }))

      // Then both assignments and both axes' ranges are saved together
      expect(savedOf(onSave).chartConfig).toMatchObject({
        queries: [{ axis: "right" }, { axis: "left" }],
        leftAxis: { min: -20, max: 15 },
        rightAxis: { min: 0, max: 75 },
      })
    },
  )

  it("keeps an invalid dormant axis editable and resets only the query settings", async () => {
    // Given two queries on opposite sides and saved shared scales
    const query = { ...effective.queries[0]!, name: "Custom series" }
    const chart: ChartConfig = {
      ...effective,
      queries: [query, { ...query, axis: "right" }],
      leftAxis: { min: 0, max: 20 },
      rightAxis: { min: 0, max: 75 },
    }
    const onSave = vi.fn()
    renderComponent(
      <Fixture
        saved={{ chartConfig: chart }}
        effectiveOverride={chart}
        tabsOverride={[0, 1].map((index) => ({ ...tabs[0], index }))}
        onSave={onSave}
      />,
    )
    const drawer = within(await openDrawer())

    // When the last right series is disabled with invalid bounds pending
    await userEvent.click(drawer.getByRole("tab", { name: "Query 2" }))
    const rightMinimum = () =>
      drawer.getByRole("spinbutton", { name: "Right Y-axis minimum" })
    fireEvent.change(rightMinimum(), { target: { value: "100" } })
    await userEvent.click(
      drawer.getByRole("checkbox", { name: "Include in chart" }),
    )
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))

    // Then the author can repair the blocked input without re-enabling the query
    expect(onSave).not.toHaveBeenCalled()
    expect(rightMinimum()).toBeVisible()
    fireEvent.change(rightMinimum(), { target: { value: "10" } })
    expect(drawer.queryByRole("heading", { name: "Right Y-axis" })).toBeNull()
    await userEvent.click(drawer.getByRole("tab", { name: "Query 1" }))
    await userEvent.click(
      drawer.getByRole("button", { name: "Reset query settings" }),
    )
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    expect(savedOf(onSave).chartConfig).toMatchObject({
      queries: [{ type: "line", yColumns: ["price"] }, { enabled: false }],
      leftAxis: { min: 0, max: 20 },
      rightAxis: { min: 10, max: 75 },
    })
    expect(savedOf(onSave).chartConfig.queries[0]?.name).toBeUndefined()
  })

  it.each(["uptime", "stateTimeline"] as const)(
    "shows the optional state end time immediately after the state start time in %s",
    async (type) => {
      renderComponent(
        <Fixture
          saved={{
            chartConfig: { ...effective, visual: { type } },
          }}
          onSave={vi.fn()}
        />,
      )
      const drawer = within(await openDrawer())
      const buttons = drawer.getAllByRole("button")
      const timestamp = drawer.getByRole("button", {
        name: /^State start time:/,
      })
      const end = drawer.getByRole("button", {
        name: /^State end time \(optional\):/,
      })
      expect(end).toBeVisible()
      expect(buttons[buttons.indexOf(timestamp) + 1]).toBe(end)
    },
  )

  it("saves a typed timeline state that has never appeared", async () => {
    const onSave = vi.fn()
    const { rerender } = renderComponent(
      <Fixture
        saved={{
          chartConfig: { ...effective, visual: { type: "stateTimeline" } },
        }}
        onSave={onSave}
      />,
    )
    const drawer = within(await openDrawer())
    await userEvent.click(drawer.getByRole("button", { name: /Add mapping/ }))
    const value = drawer.getByRole("textbox", { name: "State value" })
    expect(value).not.toHaveAttribute("list")
    const label = drawer.getByRole("textbox", { name: "Label" })
    const color = drawer.getByRole("button", {
      name: "State color: Color 1",
    })
    expect(
      label.compareDocumentPosition(value) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(
      value.compareDocumentPosition(color) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    fireEvent.change(value, { target: { value: "future" } })
    await userEvent.click(
      drawer.getByRole("button", { name: "State color: Color 1" }),
    )
    const automatic = screen.getByRole("menuitemradio", {
      name: "Color 1",
      checked: true,
    })
    expect(automatic).toBeVisible()
    expect(screen.getAllByRole("menuitemradio")).toHaveLength(10)
    await userEvent.click(
      screen.getByRole("menuitemradio", { name: "Color 4" }),
    )
    fireEvent.change(drawer.getByRole("textbox", { name: "Label" }), {
      target: { value: "Coming soon" },
    })
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(savedOf(onSave).chartConfig.visual?.stateMappings).toEqual([
      { value: "future", color: "purple", label: "Coming soon" },
    ])
    rerender(<Fixture key="reopened" saved={savedOf(onSave)} onSave={onSave} />)
    const reopened = within(await openDrawer())
    expect(reopened.getByRole("textbox", { name: "State value" })).toHaveValue(
      "future",
    )
    expect(reopened.getByRole("textbox", { name: "Label" })).toHaveValue(
      "Coming soon",
    )
    expect(
      reopened.getByRole("button", { name: "State color: Color 4" }),
    ).toBeVisible()
  })

  it("defines the book sides before mapping price, size and total", async () => {
    renderComponent(
      <Fixture
        saved={{ chartConfig: { ...effective, visual: { type: "orderBook" } } }}
        onSave={vi.fn()}
      />,
    )
    const drawer = await openDrawer()
    const sections = within(drawer).getAllByRole("heading", { level: 4 })
    expect(sections.map((heading) => heading.textContent)).toEqual([
      "Book sides",
      "Price levels",
      "Display",
    ])
    const bookSides = within(sections[0].closest("section")!)
    expect(
      bookSides.getByRole("button", { name: /^Side column:/ }),
    ).toBeVisible()
    expect(bookSides.getByLabelText("Ask side value")).toBeVisible()
    expect(bookSides.getByLabelText("Bid side value")).toBeVisible()
    expect(
      within(sections[1].closest("section")!).getByRole("button", {
        name: /^Total:/,
      }),
    ).toBeVisible()
  })

  it("keeps order book side input when a value comes from the result suggestions", async () => {
    // Given an order book over a result whose side column holds two values
    const book = [
      {
        columns: [
          { name: "side", type: "SYMBOL" },
          { name: "price", type: "DOUBLE" },
          { name: "size", type: "DOUBLE" },
        ],
        rows: [
          ["offer", 2, 1],
          ["bid", 1, 1],
        ],
      },
    ]
    const onSave = vi.fn()
    renderComponent(
      <Fixture
        saved={{ chartConfig: { ...effective, visual: { type: "orderBook" } } }}
        statementsOverride={book}
        onSave={onSave}
      />,
    )
    const drawer = within(await openDrawer())

    // When the author takes the ask value from the result and types the bid value
    fireEvent.change(drawer.getByLabelText("Ask side value"), {
      target: { value: "offer" },
    })
    fireEvent.change(drawer.getByLabelText("Bid side value"), {
      target: { value: "buyers" },
    })
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))

    // Then both configured side values are available to the renderer.
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(savedOf(onSave).chartConfig.visual?.book).toEqual({
      side: "side",
      askValue: "offer",
      bidValue: "buyers",
    })
  })

  it.each([
    ["stat", "Tile", ["Label", "Value"]],
    ["gauge", "Metric", ["Label", "Value"]],
    ["bullet", "Measure and target", ["Label", "Value", "Target"]],
    ["uptime", "State transitions", ["Split into rows by", "State"]],
    ["stateTimeline", "State transitions", ["Split into rows by", "State"]],
  ] as const)(
    "places identity before measurement for %s",
    async (type, heading, labels) => {
      renderComponent(
        <Fixture
          saved={{ chartConfig: { ...effective, visual: { type } } }}
          onSave={vi.fn()}
        />,
      )
      const drawer = within(await openDrawer())
      const section = drawer
        .getByRole("heading", { name: heading })
        .closest("section")!
      const fields = within(section)
        .getAllByRole("button")
        .filter((field) => field.getAttribute("aria-haspopup") === "menu")
      expect(
        fields.map((field) => field.getAttribute("aria-label")?.split(":")[0]),
      ).toEqual(labels)
    },
  )

  it("looks up countries outside the result and saves an explicit points view", async () => {
    // Given an old map with country values, only one of which exists in the atlas
    const chart = {
      ...effective,
      visual: {
        type: "map" as const,
        source: 0,
        columns: { region: "country", value: "price" },
      },
    }
    const onSave = vi.fn()
    renderComponent(
      <Fixture
        saved={{ chartConfig: chart }}
        onSave={onSave}
        statementsOverride={[
          {
            columns: [{ name: "country", type: "SYMBOL" }, ...columns],
            rows: [["DE"], ["EMEA"]],
          },
        ]}
      />,
    )
    const drawer = within(await openDrawer())
    expect(
      drawer.getByRole("button", { name: "Show: Countries" }),
    ).toBeVisible()
    expect(drawer.getByRole("status").textContent).toContain(
      "1 of 2 distinct values",
    )
    // When searching the directory for a country absent from the result
    await userEvent.click(
      drawer.getByRole("button", { name: "View supported countries" }),
    )
    await userEvent.type(
      screen.getByRole("textbox", { name: "Search by country name or code" }),
      "TUR",
    )
    expect(
      within(screen.getByRole("table")).getByRole("cell", { name: "TUR" }),
    ).toBeVisible()
    await userEvent.keyboard("{Escape}")
    // Then switching to points offers exactly its four mappings and persists the mode
    await userEvent.click(
      drawer.getByRole("button", { name: "Show: Countries" }),
    )
    await userEvent.click(screen.getByRole("menuitemradio", { name: "Points" }))
    for (const role of [
      "Latitude",
      "Longitude",
      "Label (optional)",
      "Size by (optional)",
    ]) {
      expect(
        drawer.getByRole("button", {
          name: (name) => name.startsWith(role + ":"),
        }),
      ).toBeVisible()
    }
    expect(drawer.queryByRole("button", { name: /^Country:/ })).toBeNull()
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    await waitFor(() =>
      expect(savedOf(onSave).chartConfig.visual?.mapMode).toBe("points"),
    )
  })

  it("puts scatter grouping before point styling with the single query below the axis and reset last", async () => {
    const scatter: ChartConfig = {
      ...effective,
      queries: [{ type: "scatter", yColumns: ["price"] }],
    }
    renderComponent(
      <Fixture
        saved={{ chartConfig: scatter }}
        effectiveOverride={scatter}
        onSave={vi.fn()}
      />,
    )
    const controls = within(await openDrawer())
    const axis = controls.getByRole("button", { name: /^X-axis:/ })
    const sql = controls.getByText(tabs[0].query)
    expect(sql).toBeVisible()
    const grouping = controls.getByRole("button", { name: /^Partition by:/ })
    const series = controls.getByRole("button", { name: /^Series:/ })
    expect(
      grouping.compareDocumentPosition(series) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    const points = controls.getByRole("button", { name: /^Point size column:/ })
    const reset = controls.getByRole("button", {
      name: "Reset query settings",
    })
    expect(
      axis.compareDocumentPosition(sql) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(
      sql.compareDocumentPosition(grouping) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(
      grouping.compareDocumentPosition(points) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(
      points.compareDocumentPosition(reset) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it.each(["bullet", "planTree"] as const)(
    "does not offer interactions for %s, and keeps saved ones it was not asked to change",
    async (type) => {
      // Given a component without clicks that an agent saved with one
      const onSave = vi.fn<[DrawSettings], void>()
      const interactions = { click: { variable: "target" } }
      renderComponent(
        <Fixture
          onSave={onSave}
          saved={{
            chartConfig: { ...effective, visual: { type } },
            interactions,
          }}
        />,
      )
      const drawer = await openDrawer()

      // When the user looks at Interactions and saves
      await userEvent.click(
        within(drawer).getByRole("tab", { name: "Interactions" }),
      )
      expect(
        within(drawer).getByText(
          "Click interactions are unavailable for this chart.",
        ),
      ).toBeVisible()
      await userEvent.click(
        within(drawer).getByRole("button", { name: "Save" }),
      )

      // Then the save leaves them as they were
      expect(onSave.mock.calls[0]?.[0].interactions).toBe(interactions)
    },
  )

  it("drops the clicks of a chart switched to bullet bars", async () => {
    // Given a chart whose clicks set a variable
    const onSave = vi.fn<[DrawSettings], void>()
    renderComponent(
      <Fixture
        onSave={onSave}
        saved={{
          chartConfig: effective,
          interactions: { click: { variable: "target" } },
        }}
      />,
    )
    const drawer = await openDrawer()

    // When the user draws it as bullet bars
    await userEvent.click(
      within(drawer).getByRole("button", { name: /^Chart type:/ }),
    )
    await userEvent.click(
      screen.getByRole("menuitemradio", { name: /^Bullet bars/ }),
    )
    fireEvent.click(within(drawer).getByRole("button", { name: "Save" }))

    // Then the clicks go with the chart
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(onSave.mock.calls[0]?.[0]).toEqual({
      chartConfig: {
        ...effective,
        visual: {
          type: "bullet",
          source: 0,
          columns: { label: "symbol", value: "price" },
        },
      },
    })
  })

  it("keeps the grid click binding when editing the existing Bullet scale", async () => {
    const onSave = vi.fn()
    const interactions = { click: { variable: "target", column: "symbol" } }
    const saved: DrawSettings = {
      chartConfig: {
        ...effective,
        visual: { type: "bullet", columns: { value: "price" }, min: 0 },
      },
      interactions,
    }
    renderComponent(<Fixture saved={saved} onSave={onSave} />)
    const ui = within(await openDrawer())
    fireEvent.change(ui.getByRole("spinbutton", { name: "Min" }), {
      target: { value: "1" },
    })
    await userEvent.click(ui.getByRole("button", { name: "Save" }))

    expect(savedOf(onSave).chartConfig.visual?.min).toBe(1)
    expect(savedOf(onSave).interactions).toEqual(interactions)
  })

  beforeEach(() => {
    // The kind switch is a segmented control, which reads the motion
    // preference and draws its lens on a canvas.
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener() {},
      removeEventListener() {},
    }))
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
  })

  it("offers click as the only interaction when Events is the first result", async () => {
    const config: ChartConfig = {
      ...effective,
      queries: [{ type: "events", yColumns: [] }, ...effective.queries],
    }
    renderComponent(
      <Fixture
        saved={{ chartConfig: config }}
        effectiveOverride={config}
        tabsOverride={[
          {
            ...tabs[0],
            columns: [{ name: "event_time", type: "TIMESTAMP" }],
            inferredChart: { type: "events", yColumns: [] },
          },
          { ...tabs[0], index: 1, label: "Q2" },
        ]}
        onSave={vi.fn()}
      />,
    )
    const drawer = await openDrawer()
    await userEvent.click(
      within(drawer).getByRole("tab", { name: "Interactions" }),
    )
    expect(
      within(drawer).getByRole("checkbox", { name: "Set a variable on click" }),
    ).toBeEnabled()
    expect(within(drawer).getAllByRole("checkbox")).toHaveLength(1)
    expect(within(drawer).queryByText(/Clicks and drags/)).toBeNull()
  })

  it.each([false, true])(
    "restores a guide source after editing another series only when inferred (explicitly disabled: %s)",
    async (disabled) => {
      // Given two compatible statements, with Q2 either inferred or disabled
      const secondary = disabled
        ? { type: "line" as const, yColumns: ["size"], enabled: false }
        : null
      const results = [
        statements[0],
        {
          columns: [columns[0], { name: "size", type: "DOUBLE" }],
          rows: [["2026-01-01T00:00:00.000000Z", 20]],
        },
      ]
      const onSave = vi.fn<[DrawSettings], void>()
      const ReopeningFixture = () => {
        const [saved, setSaved] = useState<DrawSettings>({
          chartConfig: {
            ...effective,
            queries: [...effective.queries, secondary],
          },
        })
        const resolved = resolveSettings(saved.chartConfig, results)
        return (
          <Fixture
            saved={saved}
            onSave={(next) => {
              onSave(next)
              setSaved(next)
            }}
            statementsOverride={results}
            tabsOverride={resolved.tabs}
            effectiveOverride={resolved.effectiveConfig}
          />
        )
      }
      renderComponent(<ReopeningFixture />)
      const openGuides = async () => {
        const drawer = within(await openDrawer())
        await userEvent.click(drawer.getByRole("tab", { name: "Guides" }))
        return drawer
      }
      const save = async (
        drawer: Pick<typeof screen, "getByRole">,
        index: number,
      ) => {
        await userEvent.click(drawer.getByRole("button", { name: "Save" }))
        await waitFor(() => expect(onSave).toHaveBeenCalledTimes(index + 1))
        return onSave.mock.calls[index][0].chartConfig
      }
      const plotted = (config: ChartConfig) =>
        resolveSettings(config, results).renderQueries.map(
          ({ index, type }) => [index, type],
        )

      // When Q2 supplies a guide and Q1 changes from Line to Bar
      const guides = await openGuides()
      await userEvent.click(
        await guides.findByRole("button", { name: "Add guide" }),
      )
      await chooseSetting(guides, /^Source:/, "Query result")
      await chooseSetting(guides, /^Query:/, /^Query 2 /)
      await chooseSetting(guides, /^Value:/, "ts")
      const withGuide = await save(guides, 0)
      expect(withGuide.queries[1]).toEqual(secondary)
      expect(plotted(withGuide)).toEqual([[0, "line"]])
      const charts = within(await openDrawer())
      await chooseSetting(charts, /^Chart type:/, "Bar")
      const withBar = await save(charts, 1)
      expect(withBar.queries[1]).toEqual(secondary)
      expect(plotted(withBar)).toEqual([[0, "bar"]])

      // Then removing the guide restores inference, while a saved disabling stays
      const remove = await openGuides()
      await userEvent.click(
        await remove.findByRole("button", { name: "Remove guide 1" }),
      )
      const withoutGuide = await save(remove, 2)
      expect(withoutGuide.references).toBeUndefined()
      expect(withoutGuide.queries[1]).toEqual(secondary)
      expect(plotted(withoutGuide)).toEqual(
        disabled
          ? [[0, "bar"]]
          : [
              [0, "bar"],
              [1, "line"],
            ],
      )
    },
  )

  it("clears the final saved numeric guide and its chart scale", async () => {
    // Given a priced series and its only guide well above the data
    const chart: ChartConfig = {
      ...effective,
      references: [
        { type: "line", axis: "left", kind: "number", value: 1_000_000 },
      ],
    }
    const onSave = vi.fn()
    renderComponent(
      <Fixture
        saved={{ chartConfig: chart, formats: { price: { decimals: 2 } } }}
        effectiveOverride={chart}
        onSave={onSave}
      />,
    )
    const optionOf = (config: ChartConfig) => {
      const resolved = resolveSettings(config, statements)
      const option = buildEchartsOption(resolved.chart, resolved.renderQueries)
      return {
        left: Array.isArray(option.yAxis) ? option.yAxis[0] : option.yAxis,
        series: option.series as { type?: string; markLine?: unknown }[],
      }
    }
    expect(optionOf(chart).left).toMatchObject({ dataMax: 1_000_000 })
    expect(
      optionOf(chart).series.some((series) => series.markLine !== undefined),
    ).toBe(true)

    // When the drawer saves after the author removes that only guide
    const drawer = within(await openDrawer())
    await userEvent.click(drawer.getByRole("tab", { name: "Guides" }))
    await userEvent.click(
      await drawer.findByRole("button", { name: "Remove guide 1" }),
    )
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))

    // Then the line and expanded scale disappear and independent settings remain
    const saved = savedOf(onSave)
    expect(saved).toEqual({
      chartConfig: effective,
      formats: { price: { decimals: 2 } },
    })
    expect(optionOf(saved.chartConfig).left).not.toHaveProperty("dataMax")
    expect(optionOf(saved.chartConfig).series).toEqual([
      expect.objectContaining({ type: "line" }),
    ])
    expect(
      optionOf(saved.chartConfig).series.some(
        (series) => series.markLine !== undefined,
      ),
    ).toBe(false)
  })

  it("offers the Pie source's click columns and preserves a saved column when the source changes", async () => {
    // Given a Pie clicking Q1's desk and a second statement with different columns
    const results = [
      {
        columns: [
          { name: "desk", type: "SYMBOL" },
          { name: "amount", type: "INT" },
        ],
        rows: [["desk-a", 10]],
      },
      {
        columns: [
          { name: "region", type: "SYMBOL" },
          { name: "visits", type: "INT" },
        ],
        rows: [["west", 7]],
      },
    ]
    const chart: ChartConfig = {
      xColumn: "desk",
      singleQuery: 0,
      queries: [{ type: "pie", yColumns: ["amount"] }, null],
    }
    const interactions = { click: { variable: "selected", column: "desk" } }
    const onSave = vi.fn()
    const fixture = (saved: DrawSettings) => {
      const resolution = resolveSettings(saved.chartConfig, results)
      return (
        <Fixture
          saved={saved}
          effectiveOverride={resolution.effectiveConfig}
          tabsOverride={resolution.tabs}
          statementsOverride={results}
          onSave={onSave}
        />
      )
    }
    const { rerender } = renderComponent(
      fixture({ chartConfig: chart, interactions }),
    )
    const drawer = within(await openDrawer())
    await userEvent.click(drawer.getByRole("tab", { name: "Interactions" }))
    await userEvent.click(drawer.getByRole("button", { name: /^Set it to:/ }))
    expect(
      screen.getByRole("menuitemradio", {
        name: "desk",
      }),
    ).toBeVisible()
    expect(
      screen.queryByRole("menuitemradio", {
        name: "region",
      }),
    ).toBeNull()
    await userEvent.keyboard("{Escape}")

    // When the author changes only the Pie source
    await userEvent.click(drawer.getByRole("tab", { name: "Chart" }))
    await chooseSetting(drawer, /^Source:/, /^Query 2 /)
    await chooseSetting(drawer, /^Category:/, "region")
    await chooseSetting(drawer, /^Value column:/, "visits")
    await userEvent.click(drawer.getByRole("tab", { name: "Interactions" }))
    expect(drawer.getByRole("status")).toHaveTextContent(
      'Column "desk" is unavailable in the Pie source.',
    )
    expect(
      drawer.getByRole("button", {
        name: "Set it to: desk",
      }),
    ).toBeVisible()
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))

    // Then the saved binding stays until the author replaces it with a column from Q2
    const saved = savedOf(onSave)
    expect(saved.chartConfig.singleQuery).toBe(1)
    expect(saved.interactions).toBe(interactions)
    onSave.mockClear()
    rerender(fixture(saved))
    const reopened = within(await openDrawer())
    await userEvent.click(reopened.getByRole("tab", { name: "Interactions" }))
    const validate = vi
      .spyOn(questClient, "validateQuery")
      .mockResolvedValue(
        {} as Awaited<ReturnType<typeof questClient.validateQuery>>,
      )
    await chooseSetting(reopened, /^Variable:/, "New variable…")
    fireEvent.change(reopened.getByPlaceholderText("e.g. symbol"), {
      target: { value: "selected" },
    })
    fireEvent.change(reopened.getByPlaceholderText("e.g. 'BTC'"), {
      target: { value: "'east'" },
    })
    await userEvent.click(reopened.getByRole("button", { name: "Save" }))
    expect(reopened.getByRole("alert")).toHaveTextContent(
      'Column "desk" is unavailable in the Pie source.',
    )
    expect(validate).not.toHaveBeenCalled()
    expect(onSave).not.toHaveBeenCalled()
    await chooseSetting(reopened, /^Set it to:/, "region")
    await userEvent.click(reopened.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    const repaired = savedOf(onSave)
    expect(repaired.interactions).toEqual({
      click: { variable: "selected", column: "region" },
    })
    expect(onSave).toHaveBeenCalledWith(repaired, [
      { name: "selected", value: "'east'" },
    ])
    const drawn = resolveSettings(repaired.chartConfig, results)
    const { series } = buildEchartsOption(drawn.chart, drawn.renderQueries, {
      notebook: true,
      clickEnabled: true,
    })
    const point = (series as { data: unknown[] }[])[0].data[0]
    const setVariables = vi.fn()
    interactionEvents(repaired.interactions, setVariables, () => results).click(
      { componentType: "series", data: point },
      {} as never,
    )
    expect(setVariables).toHaveBeenCalledWith({ selected: "'west'" })
  })

  it("offers and accepts combined click columns only from statements the chart draws", async () => {
    // Given a combined Line bound to the volume of its excluded second statement
    const at = "2026-01-01T00:00:00.000000Z"
    const results = ["price", "volume"].map((name, i) => ({
      columns: [
        { name: "ts", type: "TIMESTAMP" },
        { name, type: "DOUBLE" },
      ],
      rows: [[at, 11 + i * 22]],
    }))
    const chartConfig: ChartConfig = {
      xColumn: "ts",
      queries: [
        { type: "line", yColumns: ["price"] },
        { type: "line", yColumns: ["volume"], enabled: false },
      ],
    }
    const interactions = { click: { variable: "selected", column: "volume" } }
    const onSave = vi.fn()
    const resolution = resolveSettings(chartConfig, results)
    renderComponent(
      <Fixture
        saved={{ chartConfig, interactions }}
        effectiveOverride={resolution.effectiveConfig}
        tabsOverride={resolution.tabs}
        statementsOverride={results}
        onSave={onSave}
      />,
    )

    // When the author opens its click binding
    const drawer = within(await openDrawer())
    await userEvent.click(drawer.getByRole("tab", { name: "Interactions" }))

    // Then the saved binding is flagged and only drawn columns are offered
    expect(drawer.getByRole("status")).toHaveTextContent(
      'Column "volume" is unavailable in the chart results.',
    )
    await userEvent.click(drawer.getByRole("button", { name: /^Set it to:/ }))
    expect(
      screen.getAllByRole("menuitemradio").map((item) => item.textContent),
    ).toEqual(["ts", "price"])
    await userEvent.keyboard("{Escape}")

    // And a new binding to that column is not saved
    await chooseSetting(drawer, /^Variable:/, "New variable…")
    fireEvent.change(drawer.getByPlaceholderText("e.g. symbol"), {
      target: { value: "picked" },
    })
    fireEvent.change(drawer.getByPlaceholderText("e.g. 'BTC'"), {
      target: { value: "0" },
    })
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    expect(drawer.getByRole("alert")).toHaveTextContent(
      'Column "volume" is unavailable in the chart results.',
    )
    expect(onSave).not.toHaveBeenCalled()
  })

  it.each([
    { xAxis: { type: "time" } },
    { xAxis: [{ type: "time" }, { type: "category" }] },
    { xAxis: [{ type: "category" }, { type: "time" }] },
    { xAxis: { type: "category" } },
  ])(
    "offers only click binding for Custom charts ($xAxis)",
    async ({ xAxis }) => {
      // Given a Custom line with axes defined by its option
      const config: ChartConfig = {
        ...effective,
        custom: {
          option: {
            xAxis,
            yAxis: { type: "value" },
            series: [
              {
                type: "line",
                datasetId: "q0",
                encode: { x: "ts", y: "price" },
              },
            ],
          },
        },
      }
      const onSave = vi.fn()
      renderComponent(
        <Fixture saved={{ chartConfig: config }} onSave={onSave} />,
      )

      // When the author opens Interactions
      const drawer = within(await openDrawer())
      await userEvent.click(drawer.getByRole("tab", { name: "Interactions" }))
      const checkbox = await drawer.findByRole("checkbox", {
        name: "Set a variable on click",
      })

      // Then only click binding is offered, regardless of the axes
      expect(checkbox).toBeEnabled()
      expect(drawer.getAllByRole("checkbox")).toEqual([checkbox])
      await userEvent.click(checkbox)
      expect(drawer.getByRole("button", { name: /^Variable:/ })).toBeVisible()
      const column = drawer.getByRole("button", {
        name: "Set it to: Choose a column",
      })
      await userEvent.click(column)
      expect(
        screen.getAllByRole("menuitemradio").map((item) => item.textContent),
      ).toEqual(["ts", "symbol", "price"])
    },
  )

  it("dismisses Chart settings from the SQL editor when no Monaco widget is open", async () => {
    renderComponent(
      <Fixture saved={{ chartConfig: effective }} onSave={vi.fn()}>
        <div className="monaco-editor">
          <textarea aria-label="Cell SQL" />
        </div>
      </Fixture>,
    )
    await openDrawer()
    const sql = screen.getByRole("textbox", { name: "Cell SQL" })
    sql.focus()
    await userEvent.keyboard("{Escape}")
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Chart settings" }),
      ).not.toBeInTheDocument(),
    )
  })

  it("keeps a dirty drawer open when Escape closes the foreground dialog", async () => {
    renderComponent(
      <Fixture saved={{ chartConfig: effective }} onSave={vi.fn()}>
        <Dialog.Root>
          <Dialog.Trigger>Open chart types</Dialog.Trigger>
          <Dialog.Portal>
            <Dialog.Content>
              <Dialog.Title>Chart types</Dialog.Title>
              <Dialog.Description>
                Manage reusable chart types
              </Dialog.Description>
              <Button>Manage</Button>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      </Fixture>,
    )
    await userEvent.click(screen.getByRole("button", { name: "Open settings" }))
    const drawer = await screen.findByRole("dialog", { name: "Chart settings" })
    await chooseVisualization(drawer, customLabel)
    await userEvent.click(
      screen.getByRole("button", { name: "Open chart types" }),
    )
    const foreground = await screen.findByRole("dialog", {
      name: "Chart types",
    })
    await waitFor(() =>
      expect(
        within(foreground).getByRole("button", { name: "Manage" }),
      ).toHaveFocus(),
    )
    await userEvent.keyboard("{Escape}")
    await waitFor(() => expect(foreground).not.toBeInTheDocument())
    expect(drawer).toBeVisible()
    expect(
      within(drawer).getByRole("button", {
        name: `Chart type: ${customLabel}`,
      }),
    ).toBeVisible()
  })

  it("keeps a component when the drawer saves without changes", async () => {
    // Given a cell drawn as a gauge
    const onSave = vi.fn()
    renderComponent(
      <Fixture
        saved={{ chartConfig: { ...effective, visual: { type: "gauge" } } }}
        onSave={onSave}
      />,
    )
    const drawer = await openDrawer()

    // When
    expect(
      within(drawer).getByRole("button", { name: "Chart type: Gauge" }),
    ).toBeVisible()
    fireEvent.click(within(drawer).getByRole("button", { name: "Save" }))

    // Then
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(onSave).toHaveBeenCalledWith(
      {
        chartConfig: { ...effective, visual: { type: "gauge" } },
      },
      [],
    )
  })

  it("keeps the stored preset when visiting a different type and saving Gauge", async () => {
    const onSave = vi.fn()
    const bar: ChartConfig = {
      xColumn: "symbol",
      queries: [{ type: "bar", yColumns: ["price"] }],
      horizontal: true,
    }
    renderComponent(
      <Fixture
        saved={{ chartConfig: { ...bar, visual: { type: "gauge", min: 5 } } }}
        effectiveOverride={bar}
        onSave={onSave}
      />,
    )
    const drawer = await openDrawer()
    await chooseVisualization(drawer, "Line")
    await chooseVisualization(drawer, "Gauge")
    await userEvent.click(within(drawer).getByRole("button", { name: "Save" }))

    expect(savedOf(onSave).chartConfig).toMatchObject(bar)
    expect(savedOf(onSave).chartConfig.visual?.min).toBeUndefined()
  })

  it.each(["Individual trades", "Aggregated price levels"])(
    "preserves the footprint settings when reselecting %s",
    async (mode) => {
      const onSave = vi.fn()
      const trades = mode === "Individual trades"
      const visual = {
        type: "footprint" as const,
        source: 0,
        columns: {
          time: "ts",
          price: "price",
          ...(trades
            ? { value: "qty", group: "side" }
            : { buy: "bought", sell: "sold" }),
        },
        ...(trades && {
          priceInterval: 0.25,
          footprintTrades: {
            barSeconds: 60,
            buyValue: "B",
            sellValue: "S",
            showCandle: false,
          },
        }),
      }
      renderComponent(
        <Fixture
          saved={{ chartConfig: { ...effective, visual } }}
          onSave={onSave}
          statementsOverride={[
            {
              columns: [
                ...columns,
                ...["qty", "bought", "sold"].map((name) => ({
                  name,
                  type: "LONG",
                })),
                { name: "side", type: "SYMBOL" },
              ],
              rows: [],
            },
          ]}
        />,
      )
      const ui = within(await openDrawer())
      if (trades)
        fireEvent.change(
          ui.getByRole("spinbutton", { name: "Bar interval (seconds)" }),
          { target: { value: "90" } },
        )
      await userEvent.click(
        ui.getByRole("button", { name: `Query returns: ${mode}` }),
      )
      await userEvent.click(screen.getByRole("menuitemradio", { name: mode }))
      fireEvent.click(ui.getByRole("button", { name: "Save" }))
      expect(savedOf(onSave).chartConfig.visual).toEqual(
        trades
          ? {
              ...visual,
              footprintTrades: { ...visual.footprintTrades, barSeconds: 90 },
            }
          : visual,
      )
    },
  )

  it("offers trades first and switches to aggregated price levels without candle inputs", async () => {
    const onSave = vi.fn()
    renderComponent(
      <Fixture saved={{ chartConfig: effective }} onSave={onSave} />,
    )
    const drawer = await openDrawer()
    await chooseVisualization(drawer, "Footprint")
    const ui = within(drawer)
    expect(ui.getByRole("checkbox", { name: "Show candle" })).toBeChecked()
    expect(
      ui.getByRole("button", { name: "Trade time: Choose column" }),
    ).toBeVisible()
    const interval = ui.getByRole("spinbutton", {
      name: "Bar interval (seconds)",
    })
    fireEvent.change(interval, { target: { value: "0" } })
    fireEvent.click(ui.getByRole("button", { name: "Save" }))
    expect(ui.getByRole("alert")).toHaveTextContent("positive whole number")
    await userEvent.click(
      ui.getByRole("button", { name: "Query returns: Individual trades" }),
    )
    await userEvent.click(
      screen.getByRole("menuitemradio", { name: "Aggregated price levels" }),
    )
    expect(
      ui.getByRole("button", { name: "Bar time: Choose column" }),
    ).toBeVisible()
    expect(ui.queryByRole("checkbox", { name: "Show candle" })).toBeNull()
    expect(ui.queryByRole("button", { name: /^Open:/ })).toBeNull()
    fireEvent.click(ui.getByRole("button", { name: "Save" }))
    expect(savedOf(onSave).chartConfig.visual?.footprintTrades).toBeUndefined()
  })

  it("configures a trade volume profile and validates its price interval on Save", async () => {
    // Given raw trades without pre-aggregated volume columns
    const onSave = vi.fn()
    const trades = {
      columns: [
        { name: "alice", type: "DECIMAL(12,2)" },
        { name: "bob", type: "LONG" },
        { name: "symbol", type: "SYMBOL" },
      ],
      rows: [],
    }
    renderComponent(
      <Fixture
        saved={{ chartConfig: effective }}
        onSave={onSave}
        statementsOverride={[trades]}
      />,
    )
    const drawer = await openDrawer()
    await chooseVisualization(drawer, "Volume profile")
    const ui = within(drawer)
    for (const [role, name] of [
      ["Price", "alice"],
      ["Volume", "bob"],
    ]) {
      await userEvent.click(
        ui.getByRole("button", { name: role + ": Choose column" }),
      )
      expect(
        screen.getAllByRole("menuitemradio").map((item) => item.textContent),
      ).toEqual(["alice", "bob"])
      await userEvent.click(screen.getByRole("menuitemradio", { name }))
    }
    await userEvent.click(ui.getByRole("button", { name: "Split by: None" }))
    await userEvent.click(screen.getByRole("menuitemradio", { name: "symbol" }))
    const interval = ui.getByRole("spinbutton", { name: "Price interval" })
    // When the width is invalid
    fireEvent.change(interval, { target: { value: "0" } })
    fireEvent.click(ui.getByRole("button", { name: "Save" }))
    expect(ui.getByRole("alert")).toHaveTextContent(
      "Price interval must be greater than zero.",
    )
    expect(onSave).not.toHaveBeenCalled()
    // Then a positive interval can be saved without a point-of-control setting
    fireEvent.change(interval, { target: { value: "0.1" } })
    expect(
      ui.queryByRole("checkbox", { name: "Highlight highest-volume bar" }),
    ).not.toBeInTheDocument()
    fireEvent.click(ui.getByRole("button", { name: "Save" }))
    expect(onSave.mock.calls[0]).toMatchObject([
      {
        chartConfig: {
          visual: {
            type: "volumeProfile",
            source: 0,
            priceInterval: 0.1,
            columns: { price: "alice", value: "bob", group: "symbol" },
          },
        },
      },
      [],
    ])
  })

  it("draws a preset as a component", async () => {
    // Given a preset line chart
    const onSave = vi.fn()
    renderComponent(
      <Fixture saved={{ chartConfig: effective }} onSave={onSave} />,
    )
    const drawer = await openDrawer()

    // When the user switches to a component and picks the value column
    await userEvent.click(
      within(drawer).getByRole("button", { name: /^Chart type:/ }),
    )
    await userEvent.click(
      screen.getByRole("menuitemradio", { name: "Stat tiles" }),
    )
    const settings = within(drawer)
    const tile = settings
      .getByRole("heading", { name: "Tile" })
      .closest("section")!
    expect(
      within(tile)
        .getAllByRole("button")
        .filter((field) => field.getAttribute("aria-haspopup") === "menu")
        .map((field) => field.getAttribute("aria-label")?.split(":")[0]),
    ).toEqual(["Split into tiles by", "Value", "Time", "Calculation"])
    expect(
      settings.getByRole("button", { name: "Tiles: One per series" }),
    ).toBeVisible()
    await userEvent.click(
      settings.getByRole("button", { name: /^Split into tiles by:/ }),
    )
    await userEvent.click(screen.getByRole("menuitemradio", { name: "symbol" }))
    await userEvent.click(
      settings.getByRole("button", { name: "Calculation: Latest" }),
    )
    await userEvent.click(screen.getByRole("menuitemradio", { name: "Mean" }))
    await userEvent.click(
      settings.getByRole("checkbox", { name: "Show percentage change" }),
    )
    expect(settings.queryByText("Caption")).toBeNull()
    expect(
      settings.queryByRole("button", { name: /Edit color rules/ }),
    ).toBeNull()
    fireEvent.click(within(drawer).getByRole("button", { name: "Save" }))

    // Then stat tiles are saved, the preset kept underneath
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(onSave).toHaveBeenCalledWith(
      {
        chartConfig: {
          ...effective,
          visual: {
            type: "stat",
            source: 0,
            columns: { label: "symbol", value: "price", time: "ts" },
            statSeries: { calculation: "mean", showChange: true },
          },
        },
      },
      [],
    )
  })

  it("switches a saved row summary to a single series with no split or time column", async () => {
    const onSave = vi.fn()
    const onlyValue = { name: "price", type: "DOUBLE" }
    renderComponent(
      <Fixture
        saved={{
          chartConfig: {
            ...effective,
            visual: {
              type: "stat",
              source: 0,
              columns: { value: "price", change: "delta" },
            },
          },
        }}
        statementsOverride={[{ columns: [onlyValue], rows: [[1], [2]] }]}
        tabsOverride={[{ ...tabs[0], columns: [onlyValue] }]}
        onSave={onSave}
      />,
    )
    const drawer = within(await openDrawer())
    await userEvent.click(
      drawer.getByRole("button", { name: "Tiles: One per row" }),
    )
    await userEvent.click(
      screen.getByRole("menuitemradio", { name: "One per series" }),
    )
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(savedOf(onSave).chartConfig.visual).toStrictEqual({
      type: "stat",
      source: 0,
      columns: { value: "price" },
      statSeries: { calculation: "latest" },
    })
  })

  it("explains that Custom tooltips and axes use the authored option", async () => {
    renderComponent(
      <Fixture saved={{ chartConfig: effective }} onSave={vi.fn()} />,
    )
    await userEvent.click(screen.getByRole("button", { name: "Open settings" }))
    const drawer = await screen.findByRole("dialog", { name: "Chart settings" })
    await chooseVisualization(drawer, customLabel)
    await userEvent.click(within(drawer).getByRole("tab", { name: "Formats" }))
    expect(
      within(drawer).getByText(
        /Custom charts use the tooltip and axis formats/,
      ),
    ).toBeVisible()
    expect(
      within(drawer).queryByRole("button", { name: /Format a column/ }),
    ).toBeNull()
  })

  it("opens a custom example and refuses to save broken JSON", async () => {
    // Given
    const onSave = vi.fn()
    renderComponent(
      <Fixture saved={{ chartConfig: effective }} onSave={onSave} />,
    )
    const drawer = await openDrawer()

    // When the user switches to a custom option
    await chooseVisualization(drawer, customLabel)
    const editor = await within(drawer).findByLabelText("ECharts option")

    // Then the example references the first SQL dataset
    expect((editor as HTMLTextAreaElement).value).toContain('"datasetId": "q0"')

    // When the JSON is broken
    fireEvent.change(editor, { target: { value: "{ broken" } })
    fireEvent.click(within(drawer).getByRole("button", { name: "Save" }))

    // Then nothing is saved and the error shows
    expect(onSave).not.toHaveBeenCalled()
    expect(within(drawer).getByRole("alert")).toBeVisible()

    // When it is fixed
    fireEvent.change(editor, { target: { value: '{"series": []}' } })
    fireEvent.click(within(drawer).getByRole("button", { name: "Save" }))

    // Then the option is saved
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(onSave).toHaveBeenCalledWith(
      {
        chartConfig: { ...effective, custom: { option: { series: [] } } },
      },
      [],
    )
  })

  it("restores the order book source and mappings after visiting Custom", async () => {
    const onSave = vi.fn()
    const saved: DrawSettings = {
      chartConfig: {
        ...effective,
        visual: {
          type: "orderBook",
          source: 1,
          columns: { price: "quote", size: "qty" },
          book: {
            side: "direction",
            askValue: "S",
            bidValue: "B",
          },
        },
      },
    }
    renderComponent(<Fixture saved={saved} onSave={onSave} />)
    const drawer = await openDrawer()
    await chooseVisualization(drawer, customLabel)
    await chooseVisualization(drawer, "Order book")
    await userEvent.click(within(drawer).getByRole("button", { name: "Save" }))
    expect(onSave).toHaveBeenCalledWith(saved, [])
  })

  it("keeps a custom draft across selections and replaces the saved option only on Save", async () => {
    const onSave = vi.fn()
    const option = { series: [{ type: "pie" }] }
    renderComponent(
      <Fixture
        saved={{ chartConfig: { ...effective, custom: { option } } }}
        onSave={onSave}
      />,
    )
    const drawer = await openDrawer()
    const ui = within(drawer)
    const editor = await ui.findByLabelText("ECharts option")
    expect(editor).toHaveValue(JSON.stringify(option, null, 2))
    fireEvent.change(editor, { target: { value: "" } })
    await chooseVisualization(drawer, "Line")
    expect(
      ui.getByText("Saving Line will replace your custom configuration."),
    ).toBeVisible()
    expect(onSave).not.toHaveBeenCalled()
    await chooseVisualization(drawer, customLabel)
    expect(await ui.findByLabelText("ECharts option")).toHaveValue("")
    expect(ui.queryByText(/will replace your custom/)).toBeNull()
    await chooseVisualization(drawer, "Line")
    await userEvent.click(ui.getByRole("button", { name: "Save" }))
    expect(onSave).toHaveBeenCalledWith({ chartConfig: effective }, [])
  })

  it("checks the multi-measure Custom starter and lets the author save an empty series with a warning", async () => {
    const onSave = vi.fn()
    renderComponent(
      <Fixture
        saved={{ chartConfig: effective }}
        statementsOverride={[
          {
            columns: [
              { name: "station", type: "SYMBOL" },
              { name: "temperature", type: "DOUBLE" },
              { name: "humidity", type: "DOUBLE" },
            ],
            rows: [["A", 12, 8]],
          },
        ]}
        onSave={onSave}
      />,
    )
    const drawer = await openDrawer()
    await chooseVisualization(drawer, customLabel)
    const ui = within(drawer)
    const editor = await ui.findByLabelText("ECharts option")
    expect(
      ui.getByText(
        "No binding problems found. Data is evaluated when the chart draws.",
      ),
    ).toBeVisible()
    expect((editor as HTMLTextAreaElement).value).toContain('"humidity"')

    fireEvent.change(editor, {
      target: { value: '{"series":[{"type":"bar","datasetId":"missing"}]}' },
    })
    expect(
      ui.getByRole("list", { name: "Problems with the option" }),
    ).toHaveTextContent('Dataset "missing" was not found.')
    expect(ui.getByRole("button", { name: "Save" })).toBeEnabled()

    fireEvent.change(editor, { target: { value: '{"series":[]}' } })
    expect(
      ui.getByRole("list", { name: "Problems with the option" }),
    ).toHaveTextContent("Add a series to plot data.")
    await userEvent.click(ui.getByRole("button", { name: "Save" }))
    expect(savedOf(onSave).chartConfig.custom?.option).toEqual({ series: [] })
  })

  it("lists what the sanitizer will change in a custom option", async () => {
    // Given a custom option with a literal colour
    renderComponent(
      <Fixture
        saved={{
          chartConfig: {
            ...effective,
            custom: {
              option: {
                series: [{ type: "line", itemStyle: { color: "#ff0000" } }],
              },
            },
          },
        }}
        onSave={vi.fn()}
      />,
    )

    // When
    const drawer = await openDrawer()

    // Then
    expect(
      within(drawer).getByRole("list", { name: "Problems with the option" }),
    ).toHaveTextContent(/Colours come from the theme/)
  })

  it("checks Custom sort against the current SQL columns and keeps Save available", async () => {
    renderComponent(
      <Fixture
        saved={{
          chartConfig: {
            ...effective,
            custom: {
              option: {
                dataset: {
                  id: "sorted",
                  fromDatasetId: "q0",
                  transform: {
                    type: "sort",
                    config: { dimension: "old_price", order: "asc" },
                  },
                },
                series: {
                  type: "bar",
                  datasetId: "sorted",
                  encode: { y: "price" },
                },
              },
            },
          },
        }}
        onSave={vi.fn()}
      />,
    )
    const ui = within(await openDrawer())
    expect(
      ui.getByRole("list", { name: "Problems with the option" }),
    ).toHaveTextContent('Sort column "old_price" was not found in dataset "q0"')
    expect(ui.getByRole("button", { name: "Save" })).toBeEnabled()
  })

  const savedOf = (onSave: { mock: { calls: unknown[][] } }) =>
    (onSave.mock.calls[0] as [DrawSettings])[0]

  it("saves the columns and state meanings the user picks for a component", async () => {
    // Given an uptime component over rows of time, lane and state
    const onSave = vi.fn()
    const uptimeColumns = [
      { name: "ts", type: "TIMESTAMP" },
      { name: "robot", type: "SYMBOL" },
      { name: "mode", type: "SYMBOL" },
    ]
    renderComponent(
      <Fixture
        saved={{ chartConfig: { ...effective, visual: { type: "uptime" } } }}
        statementsOverride={[
          {
            columns: uptimeColumns,
            rows: [
              ["2026-01-01T00:00:00.000000Z", "R-1", "moving"],
              ["2026-01-01T01:00:00.000000Z", "R-1", "stuck"],
            ],
          },
        ]}
        onSave={onSave}
      />,
    )
    const drawer = await openDrawer()

    // When the user picks the state column and marks "stuck" as bad
    await userEvent.click(
      within(drawer).getByRole("button", { name: /^Split into rows by:/ }),
    )
    await userEvent.click(screen.getByRole("menuitemradio", { name: "robot" }))
    await userEvent.click(
      within(drawer).getByRole("button", { name: /^State:/ }),
    )
    await userEvent.click(screen.getByRole("menuitemradio", { name: "mode" }))
    await userEvent.click(
      within(drawer).getByRole("button", { name: /Add mapping/ }),
    )
    fireEvent.change(
      within(drawer).getByRole("textbox", { name: "State value" }),
      { target: { value: "stuck" } },
    )
    await userEvent.click(
      within(drawer).getByRole("button", { name: "Counts as: Exclude" }),
    )
    await userEvent.click(screen.getByRole("menuitemradio", { name: "Down" }))
    fireEvent.click(within(drawer).getByRole("button", { name: "Save" }))

    // Then
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(savedOf(onSave).chartConfig.visual).toEqual({
      type: "uptime",
      source: 0,
      columns: { time: "ts", lane: "robot", state: "mode" },
      stateMappings: [{ value: "stuck", countsAs: "down" }],
    })
  })

  it("maps a guide to Q2 by column name and leaves its series inferred", async () => {
    const onSave = vi.fn()
    renderComponent(
      <Fixture
        saved={{ chartConfig: effective }}
        onSave={onSave}
        tabsOverride={[
          tabs[0],
          {
            ...tabs[0],
            index: 1,
            label: "Q2",
            query: "SELECT ts, note\nFROM deploys WHERE success",
          },
        ]}
        statementsOverride={[
          statements[0],
          {
            columns: [columns[0], { name: "note", type: "STRING" }],
            rows: [["2026-01-01", "deploy"]],
          },
        ]}
      />,
    )
    const drawer = within(await openDrawer())
    await userEvent.click(drawer.getByRole("tab", { name: "Guides" }))
    await userEvent.click(
      await drawer.findByRole("button", { name: "Add guide" }),
    )
    const choose = async (name: RegExp, value: RegExp) => {
      await userEvent.click(drawer.getByRole("button", { name }))
      await userEvent.click(screen.getByRole("menuitemradio", { name: value }))
    }
    await choose(/^Source:/, /Query result/)
    await choose(
      /^Query:/,
      /^Query 2 \(SELECT ts, note FROM deploys W\.\.\.\)$/,
    )
    await choose(/^Value:/, /^ts$/)
    await choose(/^Label:/, /From column/)
    await choose(/^Label column/, /^note$/)
    await userEvent.click(drawer.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(savedOf(onSave).chartConfig).toEqual({
      ...effective,
      queries: [...effective.queries, null],
      references: [
        {
          type: "line",
          axis: "x",
          kind: "time",
          source: 1,
          value: "ts",
          labelColumn: "note",
        },
      ],
    })
  })
  it("lets keyboard users leave the JSON editor and move on", async () => {
    // Given the custom option editor has focus
    renderComponent(
      <Fixture
        saved={{ chartConfig: { ...effective, custom: { option: {} } } }}
        onSave={vi.fn()}
      />,
    )
    const drawer = await openDrawer()
    const editor = await within(drawer).findByLabelText("ECharts option")
    editor.focus()

    // When the user presses Escape
    fireEvent.keyDown(editor, { key: "Escape" })

    // Then the drawer stays open and focus leaves the editor for its frame
    expect(drawer).toBeInTheDocument()
    expect(document.activeElement).toBe(
      drawer.querySelector("[data-hook='code-editor-field']"),
    )

    // When the user presses Tab
    fireEvent.keyDown(document.activeElement as Element, { key: "Tab" })

    // Then focus moves past the editor instead of back into it
    expect(document.activeElement).toBe(
      within(drawer).getByRole("button", { name: "Cancel" }),
    )
  })

  it("offers X-axis columns from the series rather than leading Events", async () => {
    const eventTab: QueryTab = {
      ...tabs[0],
      query: "select event_time from events",
      xColumn: "event_time",
      columns: [{ name: "event_time", type: "TIMESTAMP" }],
    }
    const chartConfig: ChartConfig = {
      ...effective,
      queries: [{ type: "events", yColumns: [] }, effective.queries[0]],
    }
    renderComponent(
      <Fixture
        saved={{ chartConfig }}
        effectiveOverride={chartConfig}
        tabsOverride={[eventTab, { ...tabs[0], index: 1, label: "Q2" }]}
        onSave={vi.fn()}
      />,
    )
    const drawer = await openDrawer()
    await userEvent.click(
      within(drawer).getByRole("button", { name: /^X-axis/ }),
    )
    expect(screen.getByRole("menuitemradio", { name: "ts" })).toBeVisible()
    expect(
      screen.queryByRole("menuitemradio", { name: "event_time" }),
    ).toBeNull()
  })

  it("focuses the added format when the last column removes its picker", async () => {
    renderComponent(
      <Fixture saved={{ chartConfig: effective }} onSave={vi.fn()} />,
    )
    await userEvent.click(screen.getByRole("button", { name: "Open settings" }))
    const drawer = await screen.findByRole("dialog", { name: "Chart settings" })
    await userEvent.click(within(drawer).getByRole("tab", { name: "Formats" }))
    const picker = within(drawer).getByRole("button", {
      name: /Format a column/,
    })
    picker.focus()
    await userEvent.keyboard("{Enter}")
    const price = await screen.findByRole("menuitemradio", { name: "price" })
    await waitFor(() => expect(price).toHaveFocus())
    await userEvent.keyboard("{Enter}")
    await waitFor(() =>
      expect(
        within(drawer).getByRole("button", { name: /^price/, expanded: true }),
      ).toHaveFocus(),
    )
  })

  it("saves column formats with the chart", async () => {
    // Given a preset chart
    const onSave = vi.fn()
    renderComponent(
      <Fixture saved={{ chartConfig: effective }} onSave={onSave} />,
    )
    const drawer = await openDrawer()

    // When the user gives price two decimals in the Formats section
    await userEvent.click(within(drawer).getByRole("tab", { name: "Formats" }))
    await userEvent.click(
      within(drawer).getByRole("button", { name: /^Format a column/ }),
    )
    await userEvent.click(screen.getByRole("menuitemradio", { name: "price" }))
    fireEvent.change(within(drawer).getByPlaceholderText("Auto"), {
      target: { value: "2" },
    })
    fireEvent.click(within(drawer).getByRole("button", { name: "Save" }))

    // Then the chart and its formats are saved together
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(onSave).toHaveBeenCalledWith(
      {
        chartConfig: effective,
        formats: { price: { decimals: 2 } },
      },
      [],
    )
  })

  it("saves a click into a new variable, and sends the user back to fix an unfinished one", async () => {
    // Given a preset chart
    const onSave = vi.fn()
    renderComponent(
      <Fixture saved={{ chartConfig: effective }} onSave={onSave} />,
    )
    const drawer = await openDrawer()

    // When the user turns clicks on without a variable and saves from Chart
    await userEvent.click(
      within(drawer).getByRole("tab", { name: "Interactions" }),
    )
    fireEvent.click(
      within(drawer).getByRole("checkbox", { name: "Set a variable on click" }),
    )
    await userEvent.click(within(drawer).getByRole("tab", { name: "Chart" }))
    fireEvent.click(within(drawer).getByRole("button", { name: "Save" }))

    // Then nothing is saved and Interactions shows what is missing
    expect(onSave).not.toHaveBeenCalled()
    expect(within(drawer).getByRole("alert")).toHaveTextContent(
      "Choose a variable.",
    )

    // When the user creates the variable, which the database accepts
    const validate = vi
      .spyOn(questClient, "validateQuery")
      .mockResolvedValue(
        {} as Awaited<ReturnType<typeof questClient.validateQuery>>,
      )
    await userEvent.click(
      within(drawer).getByRole("button", { name: /^Variable/ }),
    )
    await userEvent.click(
      screen.getByRole("menuitemradio", { name: "New variable…" }),
    )
    fireEvent.change(within(drawer).getByPlaceholderText("e.g. symbol"), {
      target: { value: "symbol" },
    })
    fireEvent.change(within(drawer).getByPlaceholderText("e.g. 'BTC'"), {
      target: { value: "'BTC'" },
    })
    // A valid variable still needs an explicit source column.
    fireEvent.click(within(drawer).getByRole("button", { name: "Save" }))
    expect(within(drawer).getByRole("alert")).toHaveTextContent(
      "Choose a column.",
    )
    expect(validate).not.toHaveBeenCalled()
    expect(onSave).not.toHaveBeenCalled()
    await chooseSetting(within(drawer), /^Set it to:/, "symbol")
    expect(within(drawer).queryByRole("alert")).toBeNull()
    fireEvent.click(within(drawer).getByRole("button", { name: "Save" }))

    // Then the variable is checked, and the click and the variable are saved
    // together
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(validate).toHaveBeenCalledWith(
      expect.stringContaining("@symbol := 'BTC'"),
    )
    expect(onSave).toHaveBeenCalledWith(
      {
        chartConfig: effective,
        interactions: { click: { variable: "symbol", column: "symbol" } },
      },
      [{ name: "symbol", value: "'BTC'" }],
    )
  })

  it("does not save when the user cancels while the database checks a new variable", async () => {
    // Given a click into a new variable, and a database that answers late
    const onSave = vi.fn()
    type Answer = Awaited<ReturnType<typeof questClient.validateQuery>>
    let answer: (value: Answer) => void = () => undefined
    vi.spyOn(questClient, "validateQuery").mockReturnValue(
      new Promise((resolve) => {
        answer = resolve
      }),
    )
    renderComponent(
      <Fixture saved={{ chartConfig: effective }} onSave={onSave} />,
    )
    const drawer = await openDrawer()
    await userEvent.click(
      within(drawer).getByRole("tab", { name: "Interactions" }),
    )
    fireEvent.click(
      within(drawer).getByRole("checkbox", { name: "Set a variable on click" }),
    )
    await userEvent.click(
      within(drawer).getByRole("button", { name: /^Variable/ }),
    )
    await userEvent.click(
      screen.getByRole("menuitemradio", { name: "New variable…" }),
    )
    fireEvent.change(within(drawer).getByPlaceholderText("e.g. symbol"), {
      target: { value: "symbol" },
    })
    fireEvent.change(within(drawer).getByPlaceholderText("e.g. 'BTC'"), {
      target: { value: "'BTC'" },
    })

    await chooseSetting(within(drawer), /^Set it to:/, "symbol")

    // When the user saves, then cancels before the database answers
    fireEvent.click(within(drawer).getByRole("button", { name: "Save" }))
    fireEvent.click(within(drawer).getByRole("button", { name: "Cancel" }))
    answer({} as Answer)
    await new Promise((resolve) => setTimeout(resolve, 0))

    // Then nothing is saved
    expect(onSave).not.toHaveBeenCalled()
  })

  it("draws a statement as a band with the edges it guesses or the user picks", async () => {
    // Given a time series with percentile columns, drawn as lines split by
    // symbol
    const onSave = vi.fn()
    const bandColumns = [
      { name: "ts", type: "TIMESTAMP" },
      { name: "symbol", type: "SYMBOL" },
      { name: "price", type: "DOUBLE" },
      { name: "p05", type: "DOUBLE" },
      { name: "p95", type: "DOUBLE" },
      { name: "p99", type: "DOUBLE" },
    ]
    renderComponent(
      <Fixture
        saved={{ chartConfig: effective }}
        tabsOverride={[{ ...tabs[0], columns: bandColumns }]}
        effectiveOverride={{
          xColumn: "ts",
          queries: [
            {
              type: "line",
              yColumns: ["price", "p05", "p95", "p99"],
              partitionByColumn: "symbol",
            },
          ],
        }}
        onSave={onSave}
      />,
    )
    const drawer = await openDrawer()

    // When the user picks the band type
    await userEvent.click(
      within(drawer).getByRole("button", { name: /^Chart type:/ }),
    )
    await userEvent.click(screen.getByRole("menuitemradio", { name: /^Band/ }))

    // Then the edges are guessed from their names
    expect(
      within(drawer).getByRole("button", { name: /^Lower edge column: p05/ }),
    ).toBeVisible()
    expect(
      within(drawer).getByRole("button", { name: /^Upper edge column: p95/ }),
    ).toBeVisible()

    // When the user picks another upper edge
    await userEvent.click(
      within(drawer).getByRole("button", { name: /^Upper edge column:/ }),
    )
    await userEvent.click(screen.getByRole("menuitemradio", { name: "p99" }))
    fireEvent.click(within(drawer).getByRole("button", { name: "Save" }))

    // Then the band saves the picked edges, and they are not also lines
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    const saved = savedOf(onSave).chartConfig.queries[0]
    expect(saved).toMatchObject({
      type: "band",
      band: { lower: "p05", upper: "p99" },
    })
    expect(saved?.yColumns).toEqual(["price"])
    // A band reads its own columns, so the partition is gone
    expect(saved?.partitionByColumn).toBeUndefined()
  })

  it("offers references on a 100% stacked area", async () => {
    // Given a line chart without format thresholds
    const onSave = vi.fn()
    renderComponent(
      <Fixture saved={{ chartConfig: effective }} onSave={onSave} />,
    )
    const drawer = await openDrawer()

    // When the user makes it a 100% stacked area
    await userEvent.click(
      within(drawer).getByRole("button", { name: /^Chart type:/ }),
    )
    await userEvent.click(screen.getByRole("menuitemradio", { name: "Area" }))
    await userEvent.click(
      within(drawer).getByRole("checkbox", {
        name: "Stack to 100% at each point",
      }),
    )

    // Percentages can be marked on the measure axis.
    expect(within(drawer).getByRole("tab", { name: "Guides" })).toBeVisible()
    expect(
      within(drawer).queryByRole("checkbox", { name: /Horizontal bars/ }),
    ).toBeNull()
    fireEvent.click(within(drawer).getByRole("button", { name: "Save" }))
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(savedOf(onSave).chartConfig.queries[0]).toMatchObject({
      type: "area",
      percentStack: true,
    })
  })

  it.each(["line", "events"] as const)(
    "keeps horizontal when a Formats save sees only the %s sibling",
    async (type) => {
      const onSave = vi.fn()
      const chart: ChartConfig = {
        ...effective,
        horizontal: true,
        queries: [
          { type: "bar", yColumns: ["price"] },
          { type, yColumns: ["price"] },
        ],
      }
      renderComponent(
        <Fixture
          saved={{ chartConfig: chart }}
          onSave={onSave}
          effectiveOverride={chart}
          tabsOverride={[
            {
              ...tabs[0],
              index: 1,
              label: "Q2",
              inferredChart: { type, yColumns: ["price"] },
            },
          ]}
        />,
      )
      const drawer = await openDrawer()
      await userEvent.click(
        within(drawer).getByRole("tab", { name: "Formats" }),
      )
      fireEvent.click(within(drawer).getByRole("button", { name: "Save" }))
      await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
      expect(savedOf(onSave).chartConfig.horizontal).toBe(true)
    },
  )

  it("does not save horizontal once the chart is no longer bars", async () => {
    // Given a bar chart laid down
    const onSave = vi.fn()
    const bars: ChartConfig = {
      ...effective,
      horizontal: true,
      queries: [{ type: "bar", yColumns: ["price"] }],
    }
    renderComponent(
      <Fixture
        saved={{ chartConfig: bars }}
        effectiveOverride={bars}
        onSave={onSave}
      />,
    )
    const drawer = await openDrawer()
    expect(
      within(drawer).getByRole("checkbox", { name: /Horizontal bars/ }),
    ).toBeChecked()

    // When the user switches to a line
    await userEvent.click(
      within(drawer).getByRole("button", { name: /^Chart type:/ }),
    )
    await userEvent.click(screen.getByRole("menuitemradio", { name: "Line" }))
    fireEvent.click(within(drawer).getByRole("button", { name: "Save" }))

    // Then
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(savedOf(onSave).chartConfig.horizontal).toBeUndefined()
  })

  it("offers horizontal bars when every series is a bar", async () => {
    // Given a bar chart
    const onSave = vi.fn()
    renderComponent(
      <Fixture
        saved={{
          chartConfig: {
            ...effective,
            queries: [{ type: "bar", yColumns: ["price"] }],
          },
        }}
        effectiveOverride={{
          ...effective,
          queries: [{ type: "bar", yColumns: ["price"] }],
        }}
        onSave={onSave}
      />,
    )
    const drawer = await openDrawer()

    // When
    await userEvent.click(
      within(drawer).getByRole("checkbox", { name: /Horizontal bars/ }),
    )
    fireEvent.click(within(drawer).getByRole("button", { name: "Save" }))

    // Then
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(savedOf(onSave).chartConfig.horizontal).toBe(true)
  })

  it("saves horizontal bars when edits project a compatible bar layout or clear a numeric x-axis", async () => {
    // Given a two-query cell where Query 2 is a line sharing ts, and a numeric-X bar cell whose inferred X is ts
    const multiResults: StatementRows[] = [
      {
        columns,
        rows: [["2026-01-01T00:00:00.000000Z", "BTC", 1]],
      },
      {
        columns: [
          { name: "ts", type: "TIMESTAMP" },
          { name: "other", type: "DOUBLE" },
        ],
        rows: [["2026-01-01T00:00:00.000000Z", 2]],
      },
    ]
    const multiSaved: ChartConfig = { xColumn: null, queries: [] }
    const multiResolved = resolveSettings(multiSaved, multiResults)
    const onMultiSave = vi.fn()
    const multiView = renderComponent(
      <Fixture
        saved={{ chartConfig: multiSaved }}
        effectiveOverride={multiResolved.effectiveConfig}
        tabsOverride={multiResolved.tabs}
        statementsOverride={multiResults}
        onSave={onMultiSave}
      />,
    )

    // When switching Query 1 to Bar, moving X to symbol so Query 2 is excluded, checking horizontal, and saving
    const multiDrawer = await openDrawer()
    await chooseVisualization(multiDrawer, "Bar")
    await chooseSetting(within(multiDrawer), /^X-axis:/, "symbol")
    await userEvent.click(
      within(multiDrawer).getByRole("checkbox", {
        name: "Horizontal bars (symbol down the side)",
      }),
    )
    fireEvent.click(within(multiDrawer).getByRole("button", { name: "Save" }))

    // Then Save keeps horizontal using the projected overlay tabs
    await waitFor(() => expect(onMultiSave).toHaveBeenCalledOnce())
    expect(savedOf(onMultiSave).chartConfig).toMatchObject({
      xColumn: "symbol",
      horizontal: true,
    })
    multiView.unmount()

    // Given a saved numeric-X bar chart with temporal inferred X and no categorical columns
    const numericResults: StatementRows[] = [
      {
        columns: [
          { name: "ts", type: "TIMESTAMP" },
          { name: "price", type: "DOUBLE" },
          { name: "volume", type: "DOUBLE" },
        ],
        rows: [["2026-01-01T00:00:00.000000Z", 10, 50]],
      },
    ]
    const numericSaved: ChartConfig = {
      xColumn: "price",
      queries: [{ type: "bar", yColumns: ["volume"] }],
    }
    const numericResolved = resolveSettings(numericSaved, numericResults)
    const onNumericSave = vi.fn()
    renderComponent(
      <Fixture
        saved={{ chartConfig: numericSaved }}
        effectiveOverride={numericResolved.effectiveConfig}
        tabsOverride={numericResolved.tabs}
        statementsOverride={numericResults}
        onSave={onNumericSave}
      />,
    )

    // When clearing explicit numeric X back to inferred ts via Gantt -> Bar, checking horizontal, and saving
    const numericDrawer = await openDrawer()
    await chooseVisualization(numericDrawer, "Gantt")
    await chooseVisualization(numericDrawer, "Bar")
    await userEvent.click(
      within(numericDrawer).getByRole("checkbox", {
        name: "Horizontal bars (ts down the side)",
      }),
    )
    fireEvent.click(within(numericDrawer).getByRole("button", { name: "Save" }))

    // Then Save and direct chartOptionsOffered checks both keep horizontal on the inferred temporal X
    await waitFor(() => expect(onNumericSave).toHaveBeenCalledOnce())
    expect(savedOf(onNumericSave).chartConfig).toMatchObject({
      xColumn: null,
      horizontal: true,
    })
    expect(
      withoutUnofferedOptions(
        {
          xColumn: null,
          horizontal: true,
          queries: [{ type: "bar", yColumns: ["volume"] }],
        },
        numericResolved.tabs,
      ).horizontal,
    ).toBe(true)
  })
})
