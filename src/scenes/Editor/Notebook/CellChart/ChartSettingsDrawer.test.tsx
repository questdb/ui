// @vitest-environment jsdom
import React, { useState } from "react"
import { act, fireEvent, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { VirtuosoMockContext } from "react-virtuoso"
import { describe, expect, it, vi } from "vitest"
import { questClient } from "../../../../utils/questdb/queryClient"
import { Button } from "../../../../components"
import { renderComponent } from "../../../../test/component"
import { resolveDraw, type QueryTab } from "../DrawCanvas/drawCanvasUtils"
import { DrawSettingsDrawer } from "./DrawSettingsDrawer"
import { draftOf } from "./drawSettings"
import { buildEchartsOption } from "./buildEchartsOption"
import { inferChartConfig } from "./inferChartConfig"
import {
  CHART_TYPES,
  TYPE_LABELS,
  type ChartConfig,
  type QueryChart,
} from "./chartTypes"

const textFallback = [
  { name: "bucket", type: "BOOLEAN" },
  { name: "metric", type: "VARCHAR" },
  { name: "seen", type: "BOOLEAN" },
]
const booleanFallback = [
  { name: "bucket", type: "SYMBOL" },
  { name: "in_stock", type: "BOOLEAN" },
]
const sales = { name: "sales", type: "DOUBLE" }
const sql = "select * from sample"

const setup = (
  columns: QueryTab["columns"],
  rows: Parameters<typeof inferChartConfig>[1],
  selected?: QueryChart,
) => {
  const resolve = (saved?: ChartConfig) =>
    resolveDraw(
      [sql],
      [{ type: "dql", query: sql, columns, dataset: rows, count: rows.length }],
      saved,
    )
  const saved = selected && { xColumn: "bucket", queries: [selected] }
  const { effectiveConfig: config, tabs } = resolve(saved)
  vi.stubGlobal("matchMedia", () => ({ matches: true }))
  const onSave = vi.fn<[ChartConfig], void>()
  const onSaveBlocked = vi.fn()
  const telemetry = { onSaveBlocked }
  const user = userEvent.setup()
  const DrawerFixture = () => {
    const [open, setOpen] = useState(false)
    return (
      <VirtuosoMockContext.Provider
        value={{ viewportHeight: 256, itemHeight: 32 }}
      >
        <Button onClick={() => setOpen(true)}>Open chart settings</Button>
        <DrawSettingsDrawer
          open={open}
          appearInPlace
          effective={config}
          saved={{ chartConfig: saved ?? config }}
          statements={[]}
          tabs={tabs}
          onSave={({ chartConfig }) => onSave(chartConfig)}
          telemetry={telemetry}
          onClose={() => setOpen(false)}
          initialDraft={null}
          onDraftChange={vi.fn()}
        />
      </VirtuosoMockContext.Provider>
    )
  }
  renderComponent(<DrawerFixture />)
  const openSettings = () => {
    const opener = screen.getByRole("button", { name: "Open chart settings" })
    opener.focus()
    fireEvent.click(opener)
  }
  openSettings()
  const settings = () =>
    within(screen.getByRole("dialog", { name: "Chart settings" }))
  const button = (name: string | RegExp) =>
    settings().getByRole("button", { name })
  const save = () => user.click(button("Save"))
  const choose = async (field: string | RegExp, option: string) => {
    await user.click(button(field))
    await user.click(screen.getByRole("menuitemradio", { name: option }))
  }
  const plotOption = () => {
    const { chart, renderQueries } = resolve(onSave.mock.calls[0]?.[0])
    return buildEchartsOption(chart, renderQueries)
  }
  return {
    user,
    button,
    save,
    choose,
    onSave,
    onSaveBlocked,
    plotOption,
    plotted: () => plotOption().series,
    openSettings,
  }
}

// Name and label font size of every SelectMenuControl or SearchableSelect
// trigger: both show their value as the label and title.
const pickerLabelSizes = () =>
  within(screen.getByRole("dialog", { name: "Chart settings" }))
    .getAllByRole("button")
    .filter((button) => button.hasAttribute("aria-haspopup") && button.title)
    .map((button) => [
      button.getAttribute("aria-label"),
      getComputedStyle(within(button).getByText(button.title)).fontSize,
    ])

const option = (name: string, selected: boolean) =>
  screen.getByRole("option", { name, selected })
const search = () => screen.getByRole("combobox", { name: "Series" })

describe("chart settings field pickers", () => {
  it.each(CHART_TYPES.filter((type) => type !== "events"))(
    "sizes every %s picker label like SelectMenuControl",
    (type) => {
      // Given / When
      setup([{ name: "bucket", type: "SYMBOL" }, sales], [["a", 10]], {
        type,
        yColumns: ["sales"],
      })
      // Then: X-axis, Chart type and the type's own fields read at the
      // SelectMenuControl default, 1.3rem.
      const sizes = pickerLabelSizes()
      expect(sizes.length).toBeGreaterThan(2)
      expect(sizes).toEqual(sizes.map(([name]) => [name, "1.3rem"]))
    },
  )
})

it("fits a numeric step area's X-axis to the data only when opted in", async () => {
  // Given a numeric step area with the default padded axis.
  const { user, save, plotOption } = setup(
    [{ name: "bucket", type: "DOUBLE" }, sales],
    [
      [-6.5, 10],
      [8.3, 20],
    ],
    { type: "stepArea", yColumns: ["sales"] },
  )
  const fit = screen.getByRole("checkbox", { name: "Fit X-axis to data" })
  expect(fit).not.toBeChecked()
  const initialAxis = plotOption().xAxis
  expect(initialAxis).not.toHaveProperty("min", "dataMin")
  expect(initialAxis).not.toHaveProperty("max", "dataMax")

  // When the user opts in and saves.
  await user.click(fit)
  await save()

  // Then the chart uses the endpoints of its data, not rounded bounds.
  expect(plotOption().xAxis).toMatchObject({ min: "dataMin", max: "dataMax" })
})

const TYPE = /^Chart type:/
const SERIES = /^Series:/
const toLine: [RegExp, string] = [TYPE, "Line"]
const toBand: [RegExp, string] = [TYPE, TYPE_LABELS.band]
const band = { lower: "low", upper: "high" }

// Each query is saved with the name BTC: what the series are called after the
// change, and the name left in the settings.
it.each<
  [
    string,
    Omit<QueryChart, "yColumns" | "name"> & { yColumns?: string[] },
    [RegExp, string][],
    string[],
    string?,
  ]
>([
  // The four types with a name field
  ["a band to a line", { type: "band", band }, [toLine], ["close"]],
  [
    "a range to a line",
    { type: "rangeBar", range: { start: "low", end: "high" } },
    [toLine],
    ["close"],
  ],
  [
    "candles to a line",
    {
      type: "candlestick",
      ohlc: { open: "first", high: "high", low: "low", close: "close" },
    },
    [toLine],
    ["close"],
  ],
  [
    "a box plot to a line",
    {
      type: "boxplot",
      box: { min: "low", q1: "first", median: "mid", q3: "close", max: "high" },
    },
    [toLine],
    ["close"],
  ],
  [
    "a band to a line and back",
    { type: "band", band },
    [toLine, toBand],
    ["low – high", "close"],
  ],
  [
    "a guessed band to a pie to a line",
    { type: "band", yColumns: [] },
    [[TYPE, "Pie"], [/^Value column:/, "close"], toLine],
    ["close"],
  ],
  ["an area to a line", { type: "area" }, [toLine], ["close"]],
  // Other columns of the same type
  [
    "a guessed band to another edge",
    { type: "band" },
    [[/^Upper edge column:/, "first"]],
    ["low – first", "close"],
  ],
  // No other column for what has the name
  [
    "a band to the same edge and another line inside",
    { type: "band", band },
    [
      [/^Upper edge column:/, "high"],
      [SERIES, "mid"],
    ],
    ["BTC", "close", "mid"],
    "BTC",
  ],
  [
    "candles without columns to their first ones",
    { type: "candlestick" },
    [
      [/^Open column/, "first"],
      [/^High column/, "high"],
      [/^Low column/, "low"],
      [/^Close column/, "close"],
    ],
    ["BTC"],
    "BTC",
  ],
])(
  "names the series after a change from %s",
  async (_, query, picks, labels, name) => {
    // Given a query called BTC, saved as that type
    const { user, button, choose, save, plotted, onSave } = setup(
      [
        { name: "bucket", type: "TIMESTAMP" },
        ...["first", "high", "low", "close", "mid"].map((column) => ({
          name: column,
          type: "DOUBLE",
        })),
      ],
      [["2026-01-01T00:00:00.000000Z", 2, 5, 1, 4, 3]],
      { yColumns: ["close"], ...query, name: "BTC" },
    )

    // When the user makes the change and saves
    for (const [field, option] of picks) {
      if (field === SERIES) {
        await user.click(button(SERIES))
        await user.click(screen.getByRole("option", { name: option }))
        await user.keyboard("{Escape}")
      } else await choose(field, option)
    }
    await save()

    // Then the name labels only the type and the columns it was given to
    const series = plotted() as { name: string }[]
    expect(series.map((drawn) => drawn.name)).toEqual(labels)
    // And no other name is left in the settings
    expect(onSave.mock.calls[0][0].queries[0]?.name).toBe(name)
  },
)

describe("chart settings Series and Pie conversion", () => {
  it("rechecks an inferred Boolean without losing the untouched VARCHAR fallback", async () => {
    // Given: the inferred Bar has no numeric-typed columns.
    const { user, button, save, onSave } = setup(textFallback, [
      [true, "10", true],
      [false, "90", false],
    ])
    const trigger = button("Series: All (2)")
    expect(trigger).toHaveAttribute("title", "All (2)")
    trigger.focus()

    // When: Enter opens on metric, then navigate to and toggle seen.
    await user.keyboard("{Enter}{ArrowDown}{Enter}")
    expect(search()).toHaveFocus()
    expect(option("seen", false)).toBeVisible()
    expect(option("metric", true)).toBeVisible()
    expect(button("Series: metric")).toHaveTextContent("metric")
    await user.type(search(), "SEE", { skipClick: true })
    expect(search()).not.toHaveAttribute("aria-activedescendant")
    await user.keyboard("{Enter}{Escape}")
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAccessibleName("Series: All (2)")

    await save()
    // Then: the real drawer commits both columns, in query order.
    expect(onSave).toHaveBeenCalledOnce()
    expect(onSave).toHaveBeenCalledWith({
      xColumn: "bucket",
      queries: [{ type: "bar", yColumns: ["metric", "seen"] }],
    })
  })

  const old = inferChartConfig(
    booleanFallback,
    [
      ["a", true],
      ["b", false],
    ],
    sql,
  ).chart
  const refreshed = [
    ...booleanFallback,
    { name: "cost", type: "DOUBLE" },
    sales,
  ]
  const rows = [
    ["a", true, 2, 10],
    ["b", false, 7, 90],
  ]

  it("keeps the old Boolean on addition but uses the selected numeric Value for a new Pie", async () => {
    // Given: a saved fallback Bar and a later result with a numeric measure.
    const { user, button, save, choose, plotted, onSave } = setup(
      refreshed,
      rows,
      old,
    )
    // When
    await user.click(button("Series: in_stock"))
    await user.click(option("sales", false))
    expect(option("in_stock", true)).toBeVisible()
    await user.keyboard("{Escape}")
    expect(button("Series: in_stock, sales")).toBeVisible()
    await choose("Chart type: Bar", "Pie")
    // Then
    expect(button("Value column: sales")).toBeVisible()
    await save()
    expect(onSave.mock.calls[0]?.[0].queries[0]).toMatchObject({
      type: "pie",
      yColumns: ["sales", "in_stock"],
    })
    expect(plotted()).toMatchObject([
      {
        name: "sales",
        data: [
          { name: "a", value: 10 },
          { name: "b", value: 90 },
        ],
      },
    ])
  })

  it("requires an explicit Value when no selected series is eligible for a new Pie", async () => {
    // Given
    const { button, save, choose, onSave } = setup(refreshed, rows, old)
    // When
    await choose("Chart type: Bar", "Pie")
    // Then: the draft is still Bar until an eligible Value is picked.
    expect(button("Chart type: Bar")).toBeVisible()
    expect(screen.getByText("Value for Pie")).toBeVisible()
    expect(button("Value column: Select column")).toBeVisible()
    expect(onSave).not.toHaveBeenCalled()
    await choose("Value column: Select column", "sales")
    expect(button("Chart type: Pie")).toBeVisible()
    await save()
    expect(onSave.mock.calls[0]?.[0].queries[0]).toEqual({
      type: "pie",
      yColumns: ["sales"],
    })
  })

  it("leaves the Value fallback of a saved Pie unchanged on open and Save", async () => {
    // Given / When
    const savedPie = { ...old, type: "pie" } as const
    const { button, save, plotted, onSave } = setup(refreshed, rows, savedPie)
    expect(button("Value column: Select an option")).toBeVisible()
    await save()
    // Then
    expect(onSave).toHaveBeenCalledOnce()
    expect(onSave).toHaveBeenCalledWith({
      xColumn: "bucket",
      queries: [savedPie],
    })
    expect(plotted()).toMatchObject([
      {
        name: "in_stock",
        data: [
          { name: "a", value: 1 },
          { name: "b", value: 0 },
        ],
      },
    ])
  })

  it("preserves survivor order on removal and uses query order on addition", async () => {
    // Given: a draft whose selected columns are not in query order.
    const { user, button, save, onSave } = setup(
      [...textFallback, sales],
      [[true, "10", true, 10]],
      { type: "bar", yColumns: ["seen", "metric", "sales"] },
    )
    await user.click(button("Series: All (3)"))
    // When / Then
    await user.click(option("sales", true))
    expect(button("Series: seen, metric")).toBeVisible()
    await user.click(option("sales", false))
    await user.keyboard("{Escape}")
    await save()
    expect(onSave.mock.calls[0]?.[0].queries[0]?.yColumns).toEqual([
      "metric",
      "seen",
      "sales",
    ])
  })
})

describe("chart settings Pie waiting for its Value", () => {
  const old = inferChartConfig(
    booleanFallback,
    [
      ["a", true],
      ["b", false],
    ],
    sql,
  ).chart
  const refreshed = [
    ...booleanFallback,
    { name: "cost", type: "DOUBLE" },
    sales,
  ]
  const rows = [
    ["a", true, 2, 10],
    ["b", false, 7, 90],
  ]
  const pieNote = () =>
    screen.queryByText("Pick a Value to switch to Pie, or choose another type")

  it("blocks Save until the Value is picked", async () => {
    // Given
    const { button, save, choose, onSave, onSaveBlocked } = setup(
      refreshed,
      rows,
      old,
    )
    await choose("Chart type: Bar", "Pie")
    expect(pieNote()).toBeNull()
    // When
    await save()
    // Then: the drawer stays open and says what is missing.
    expect(onSave).not.toHaveBeenCalled()
    expect(onSaveBlocked).toHaveBeenCalledWith("pie_value_missing")
    expect(screen.getByRole("dialog", { name: "Chart settings" })).toBeVisible()
    expect(pieNote()).toBeVisible()
    // When: the Value is picked
    await choose("Value column: Select column", "sales")
    // Then
    expect(pieNote()).toBeNull()
    expect(button("Chart type: Pie")).toBeVisible()
    await save()
    expect(onSave).toHaveBeenCalledOnce()
    expect(onSave.mock.calls[0]?.[0].queries[0]).toEqual({
      type: "pie",
      yColumns: ["sales"],
    })
  })

  it("checks the pending Pie when a variable validation finishes in another section", async () => {
    const { effectiveConfig: config, tabs } = resolveDraw(
      [sql],
      [
        {
          type: "dql",
          query: sql,
          columns: refreshed,
          dataset: rows,
          count: rows.length,
        },
      ],
      { xColumn: "bucket", queries: [old] },
    )
    const saved = { chartConfig: config }
    const variable = { name: "region", value: "'west'" }
    const initialDraft = {
      ...draftOf(saved, config),
      interactions: { click: { variable: variable.name, column: "bucket" } },
      created: { click: variable },
    }
    const onSave = vi.fn()
    type Answer = Awaited<ReturnType<typeof questClient.validateQuery>>
    let finish!: (value: Answer) => void
    const validate = vi.spyOn(questClient, "validateQuery").mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      }),
    )
    try {
      renderComponent(
        <DrawSettingsDrawer
          open
          appearInPlace
          saved={saved}
          effective={config}
          tabs={tabs}
          statements={[]}
          initialDraft={initialDraft}
          onSave={onSave}
          onClose={vi.fn()}
          onDraftChange={vi.fn()}
        />,
      )
      const drawer = within(
        screen.getByRole("dialog", { name: "Chart settings" }),
      )
      await userEvent.click(drawer.getByRole("button", { name: "Save" }))
      expect(validate).toHaveBeenCalledOnce()
      await userEvent.click(
        drawer.getByRole("button", { name: "Chart type: Bar" }),
      )
      await userEvent.click(screen.getByRole("menuitemradio", { name: "Pie" }))
      await userEvent.click(drawer.getByRole("tab", { name: "Formats" }))
      await act(() => {
        finish({} as Answer)
        return Promise.resolve()
      })
      expect(onSave).not.toHaveBeenCalled()
      expect(drawer.getByRole("tab", { name: "Chart" })).toHaveAttribute(
        "aria-selected",
        "true",
      )
      expect(pieNote()).toBeVisible()
    } finally {
      validate.mockRestore()
    }
  })

  it("saves another type chosen instead of the waiting Pie", async () => {
    // Given: a Save already blocked on the waiting Pie.
    const { button, save, choose, onSave } = setup(refreshed, rows, old)
    await choose("Chart type: Bar", "Pie")
    await save()
    expect(pieNote()).toBeVisible()
    // When
    await choose("Chart type: Bar", "Line")
    // Then
    expect(screen.queryByText("Value for Pie")).toBeNull()
    expect(pieNote()).toBeNull()
    expect(button("Chart type: Line")).toBeVisible()
    await save()
    expect(onSave.mock.calls[0]?.[0].queries[0]).toEqual({
      type: "line",
      yColumns: ["in_stock"],
    })
  })

  it("drops the waiting Pie when series settings are reset", async () => {
    // Given
    const { user, button, choose } = setup(refreshed, rows, old)
    await choose("Chart type: Bar", "Pie")
    expect(screen.getByText("Value for Pie")).toBeVisible()
    // When
    await user.click(button("Reset query settings"))
    // Then
    expect(screen.queryByText("Value for Pie")).toBeNull()
  })

  it("forgets the waiting Pie when the drawer is cancelled and reopened", async () => {
    // Given
    const { user, button, choose, openSettings } = setup(refreshed, rows, old)
    await choose("Chart type: Bar", "Pie")
    expect(screen.getByText("Value for Pie")).toBeVisible()
    // When
    await user.click(button("Cancel"))
    expect(screen.queryByRole("dialog", { name: "Chart settings" })).toBeNull()
    openSettings()
    // Then
    expect(button("Chart type: Bar")).toBeVisible()
    expect(screen.queryByText("Value for Pie")).toBeNull()
  })

  it("keeps the selected source while a standalone Pie waits for its Value", async () => {
    // Given: two queries; Pie waits on Q2 while Q1 is shown.
    const sql2 = "select * from other"
    const { effectiveConfig: config, tabs } = resolveDraw(
      [sql, sql2],
      [
        {
          type: "dql",
          query: sql,
          columns: refreshed,
          dataset: rows,
          count: 2,
        },
        {
          type: "dql",
          query: sql2,
          columns: refreshed,
          dataset: rows,
          count: 2,
        },
      ],
      { xColumn: "bucket", queries: [old, old] },
    )
    vi.stubGlobal("matchMedia", () => ({ matches: true }))
    const onSave = vi.fn<[ChartConfig], void>()
    const user = userEvent.setup()
    renderComponent(
      <VirtuosoMockContext.Provider
        value={{ viewportHeight: 256, itemHeight: 32 }}
      >
        <DrawSettingsDrawer
          open
          appearInPlace
          effective={config}
          saved={{ chartConfig: config }}
          statements={[]}
          tabs={tabs}
          onSave={({ chartConfig }) => onSave(chartConfig)}
          onClose={vi.fn()}
          initialDraft={null}
          onDraftChange={vi.fn()}
        />
      </VirtuosoMockContext.Provider>,
    )
    const drawer = within(
      screen.getByRole("dialog", { name: "Chart settings" }),
    )
    await user.click(drawer.getByRole("tab", { name: "Query 2" }))
    await user.click(drawer.getByRole("button", { name: "Chart type: Bar" }))
    await user.click(screen.getByRole("menuitemradio", { name: "Pie" }))
    expect(drawer.queryByRole("tab", { name: "Query 1" })).toBeNull()
    expect(
      drawer.getByRole("button", { name: /^Source: Query 2/ }),
    ).toBeVisible()
    // When
    await user.click(drawer.getByRole("button", { name: "Save" }))
    // Then
    expect(onSave).not.toHaveBeenCalled()
    expect(screen.getByText("Value for Pie")).toBeVisible()
    expect(pieNote()).toBeVisible()
  })
})

it("preserves missing hierarchy levels when a subgroup is added", async () => {
  // The saved Sunburst still uses a level missing from today's result.
  const columns = [{ name: "country", type: "SYMBOL" }, sales]
  const config: ChartConfig = {
    xColumn: "country",
    queries: [],
    visual: { type: "sunburst", columns: { path: ["region"] } },
  }
  const onSave = vi.fn()
  renderComponent(
    <VirtuosoMockContext.Provider
      value={{ viewportHeight: 256, itemHeight: 32 }}
    >
      <DrawSettingsDrawer
        open
        appearInPlace
        saved={{ chartConfig: config }}
        effective={config}
        tabs={[]}
        statements={[{ columns, rows: [["US", 5]] }]}
        initialDraft={null}
        onDraftChange={vi.fn()}
        onClose={vi.fn()}
        onSave={onSave}
      />
    </VirtuosoMockContext.Provider>,
  )
  const drawer = within(screen.getByRole("dialog", { name: "Chart settings" }))
  await userEvent.click(drawer.getByRole("button", { name: "+ Add subgroup" }))
  await userEvent.click(
    drawer.getByRole("button", { name: "Subgroup: Choose column" }),
  )
  await userEvent.click(screen.getByRole("menuitemradio", { name: "country" }))
  expect(
    drawer.getByRole("button", { name: "Group: region (missing)" }),
  ).toBeVisible()
  await userEvent.click(drawer.getByRole("button", { name: "Save" }))
  expect(onSave).toHaveBeenCalledWith(
    {
      chartConfig: {
        ...config,
        visual: {
          type: "sunburst",
          source: 0,
          columns: { path: ["region", "country"], value: "sales" },
        },
      },
    },
    [],
  )
})

describe("chart settings Series picker in a drawer mounted open", () => {
  // A drawer mounted open, as on a restored session, with a carried draft.
  const mountOpen = (initialDraft: ChartConfig | null) => {
    const columns = [{ name: "bucket", type: "SYMBOL" }, sales]
    const { effectiveConfig: config, tabs } = resolveDraw(
      [sql],
      [{ type: "dql", query: sql, columns, dataset: [["a", 10]], count: 1 }],
      { xColumn: "bucket", queries: [{ type: "bar", yColumns: ["sales"] }] },
    )
    vi.stubGlobal("matchMedia", () => ({ matches: true }))
    const onSave = vi.fn<[ChartConfig], void>()
    const user = userEvent.setup()
    renderComponent(
      <VirtuosoMockContext.Provider
        value={{ viewportHeight: 256, itemHeight: 32 }}
      >
        <DrawSettingsDrawer
          open
          appearInPlace
          effective={config}
          saved={{ chartConfig: config }}
          statements={[]}
          tabs={tabs}
          onSave={({ chartConfig }) => onSave(chartConfig)}
          onClose={vi.fn()}
          initialDraft={
            initialDraft
              ? {
                  ...draftOf({ chartConfig: config }, initialDraft),
                  chartEdited: true,
                }
              : null
          }
          onDraftChange={vi.fn()}
        />
      </VirtuosoMockContext.Provider>,
    )
    const drawer = within(
      screen.getByRole("dialog", { name: "Chart settings" }),
    )
    return { user, drawer, onSave }
  }

  it("stays open when opened at once, while the drawer adopts its opener", async () => {
    // Given: the drawer has just mounted open, with nothing focused outside.
    const { user, drawer } = mountOpen(null)
    drawer.getByRole("button", { name: "Series: All (1)" }).focus()
    // When
    await user.keyboard("{Enter}")
    // Then: focus in the picker's portaled popover is not the opener.
    expect(search()).toHaveFocus()
    expect(screen.getByRole("listbox", { name: "Series" })).toBeVisible()
  })

  it("selects again a carried series the result no longer has", async () => {
    // Given: the carried draft still names "gone".
    const { user, drawer, onSave } = mountOpen({
      xColumn: "bucket",
      queries: [{ type: "bar", yColumns: ["gone", "sales"] }],
    })
    await user.click(drawer.getByRole("button", { name: "Series: All (2)" }))
    // When: deselect it, then select it again at the same place.
    await user.click(option("gone", true))
    await user.click(option("gone", false))
    // Then
    expect(option("gone", true)).toBeVisible()
    await user.keyboard("{Escape}")
    await user.click(drawer.getByRole("button", { name: "Save" }))
    expect(onSave.mock.calls[0]?.[0].queries[0]?.yColumns).toEqual([
      "sales",
      "gone",
    ])
  })

  it("keeps the other missing series checked when a series is added", async () => {
    // Given: the carried draft names two series the result no longer has.
    const { user, drawer, onSave } = mountOpen({
      xColumn: "bucket",
      queries: [{ type: "bar", yColumns: ["gone1", "gone2"] }],
    })
    await user.click(drawer.getByRole("button", { name: /^Series/ }))
    // When
    await user.click(option("sales", false))
    // Then: only the clicked row changed.
    expect(option("gone1", true)).toBeVisible()
    expect(option("gone2", true)).toBeVisible()
    await user.keyboard("{Escape}")
    await user.click(drawer.getByRole("button", { name: "Save" }))
    expect(onSave.mock.calls[0]?.[0].queries[0]?.yColumns).toEqual([
      "sales",
      "gone1",
      "gone2",
    ])
  })
})
