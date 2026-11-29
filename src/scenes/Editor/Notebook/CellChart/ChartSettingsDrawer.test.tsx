// @vitest-environment jsdom
import React, { useState } from "react"
import { fireEvent, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { VirtuosoMockContext } from "react-virtuoso"
import { describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import { resolveDraw, type QueryTab } from "../DrawCanvas/drawCanvasUtils"
import { ChartSettingsDrawer } from "./ChartSettingsDrawer"
import { buildEchartsOption } from "./buildEchartsOption"
import { inferChartConfig } from "./inferChartConfig"
import { CHART_TYPES, type ChartConfig, type QueryChart } from "./chartTypes"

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
  const { effectiveConfig: config, tabs } = resolve(
    selected && { xColumn: "bucket", queries: [selected] },
  )
  vi.stubGlobal("matchMedia", () => ({ matches: true }))
  const onSave = vi.fn()
  const user = userEvent.setup()
  const Fixture = () => {
    const [open, setOpen] = useState(false)
    return (
      <VirtuosoMockContext.Provider
        value={{ viewportHeight: 256, itemHeight: 32 }}
      >
        <button onClick={() => setOpen(true)}>Open chart settings</button>
        <ChartSettingsDrawer
          open={open}
          appearInPlace
          config={config}
          tabs={tabs}
          onSave={onSave}
          onClose={() => setOpen(false)}
          initialDraft={null}
          onDraftChange={vi.fn()}
        />
      </VirtuosoMockContext.Provider>
    )
  }
  renderComponent(<Fixture />)
  const opener = screen.getByRole("button", { name: "Open chart settings" })
  opener.focus()
  fireEvent.click(opener)
  const drawer = within(screen.getByRole("dialog", { name: "Chart settings" }))
  const button = (name: string) => drawer.getByRole("button", { name })
  const save = () => user.click(button("Save"))
  const choose = async (field: string, option: string) => {
    await user.click(button(field))
    await user.click(screen.getByRole("menuitemradio", { name: option }))
  }
  const plotted = () => {
    const { chart, renderQueries } = resolve(onSave.mock.calls[0]?.[0])
    return buildEchartsOption(chart, renderQueries).series
  }
  return { user, button, save, choose, onSave, plotted }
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
  it.each(CHART_TYPES)(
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

describe("chart settings Series and Pie conversion", () => {
  it("rechecks an inferred Boolean without losing the untouched VARCHAR fallback", async () => {
    // Given: the inferred Bar in R9-B1 has no numeric-typed columns.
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
    await user.keyboard("{Enter}{Enter}")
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
    await user.keyboard("{Enter}")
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
    await user.keyboard("{Enter}")
    await save()
    expect(onSave.mock.calls[0]?.[0].queries[0].yColumns).toEqual([
      "metric",
      "seen",
      "sales",
    ])
  })
})
