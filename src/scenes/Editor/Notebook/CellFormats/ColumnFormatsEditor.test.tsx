// @vitest-environment jsdom
import { renderComponent } from "../../../../test/component"
import React, { useState } from "react"
import { fireEvent, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it } from "vitest"
import type { ColumnFormats } from "../../../../utils/formats/columnFormat"
import type { ColumnDefinition } from "../../../../utils/questdb/types"
import { ColumnFormatsEditor } from "./ColumnFormatsEditor"
import { formatsToSave } from "./formatSummary"
import { darkTheme } from "../../../../theme"

const defaultColumns = [
  { name: "symbol", type: "SYMBOL" },
  { name: "price", type: "DOUBLE" },
  { name: "change", type: "DOUBLE" },
  { name: "trend", type: "ARRAY" },
  { name: "ts", type: "TIMESTAMP" },
]

let latest: ColumnFormats | undefined

const Editor = ({
  initial,
  focusColumn,
  columns = defaultColumns,
  samples = { price: 63012.456, change: -0.0123 },
}: {
  initial?: ColumnFormats
  focusColumn?: string
  columns?: ColumnDefinition[]
  samples?: Record<string, unknown>
}) => {
  const [formats, setFormats] = useState(initial)
  latest = formats
  return (
    <ColumnFormatsEditor
      formats={formats}
      onChange={setFormats}
      columns={columns}
      samples={samples}
      cellVisuals
      focusColumn={focusColumn}
    />
  )
}

describe("column formats editor", () => {
  it("formats a column the user adds, with a live preview", async () => {
    // Given no formats
    renderComponent(<Editor />)
    expect(screen.getByText("No column has a format yet.")).toBeVisible()

    // When the user formats price as a price with a prefix
    await userEvent.click(
      screen.getByRole("button", { name: /^Format a column/ }),
    )
    await userEvent.click(screen.getByRole("menuitemradio", { name: "price" }))
    await userEvent.click(
      screen.getByRole("button", { name: /^price: show as/ }),
    )
    await userEvent.click(
      screen.getByRole("menuitemradio", { name: /^Price \(fixed/ }),
    )
    fireEvent.change(screen.getByPlaceholderText("e.g. $"), {
      target: { value: "$" },
    })

    // Then the preview reads like the grid will, and the format is set
    expect(screen.getByText("$63,012.46")).toBeVisible()
    expect(latest).toEqual({ price: { kind: "price", prefix: "$" } })
  })

  it("previews the raw DOUBLE when returning from Price to default Number", async () => {
    // Given a whole-valued DOUBLE with an explicit Price format
    const saved: ColumnFormats = { price: { kind: "price" } }
    renderComponent(<Editor initial={saved} samples={{ price: 123456 }} />)
    const preview = within(screen.getByText("Preview").parentElement!)
    expect(preview.getByText("123,456.00")).toBeVisible()

    // When the user returns to Number with Auto decimals
    await userEvent.click(
      screen.getByRole("button", { name: /^price: show as/ }),
    )
    await userEvent.click(screen.getByRole("menuitemradio", { name: "Number" }))

    // Then Save drops the format and the preview shows the grid's original text
    expect(formatsToSave(saved, latest)).toBeUndefined()
    expect(preview.getByText("123456.0")).toBeVisible()
  })

  it.each([
    ["INT", 123456, {}, "123456"],
    ["DOUBLE", 123456, { signTone: true }, "123456.0"],
    ["DECIMAL(18,2)", "123456.00", { visual: "bar" }, "123456.00"],
    ["LONG", "9007199254740993", {}, "9007199254740993"],
    ["DOUBLE", 123456, { kind: "number" }, "123,456"],
  ] as const)(
    "previews %s value %s with the saved grid format %o",
    (type, value, format, expected) => {
      // Given a result and its saved column format
      renderComponent(
        <Editor
          columns={[{ name: "price", type }]}
          initial={{ price: format }}
          samples={{ price: value }}
        />,
      )

      // When / Then the preview uses the saved column's representation
      const preview = within(screen.getByText("Preview").parentElement!)
      expect(preview.getByText(expected)).toBeVisible()
    },
  )

  it("sets and clears a fixed colour without changing number formatting", async () => {
    renderComponent(
      <Editor initial={{ price: { decimals: 2, signTone: true } }} />,
    )
    const selectColour = async (name: string) => {
      await userEvent.click(
        screen.getByRole("button", { name: /^price: colour:/ }),
      )
      await userEvent.click(screen.getByRole("menuitemradio", { name }))
    }
    await selectColour("Fixed")
    await userEvent.click(
      screen.getByRole("button", { name: /^price: fixed colour:/ }),
    )
    const colors = screen.getAllByRole("menuitemradio")
    expect(colors).toHaveLength(10)
    colors.forEach((choice, index) => {
      expect(choice).toHaveAccessibleName(`Color ${index + 1}`)
      expect(choice.textContent).toBe("")
    })
    await userEvent.click(
      screen.getByRole("menuitemradio", { name: "Color 3" }),
    )
    expect(formatsToSave(undefined, latest)).toEqual({
      price: { decimals: 2, baseTone: "amber" },
    })
    await selectColour("None")
    expect(formatsToSave(undefined, latest)).toEqual({ price: { decimals: 2 } })
  })

  it("colours by thresholds the user adds", async () => {
    // Given a formatted change column
    renderComponent(<Editor initial={{ change: { kind: "percent" } }} />)

    // When the user colours it by thresholds and adds one
    await userEvent.click(
      screen.getByRole("button", { name: /^change: colour/ }),
    )
    await userEvent.click(
      screen.getByRole("menuitemradio", { name: "By thresholds" }),
    )
    fireEvent.click(screen.getByRole("button", { name: "+ Add threshold" }))
    fireEvent.change(screen.getByLabelText("change: threshold 2"), {
      target: { value: "0.05" },
    })

    // Then
    expect(latest?.change.thresholds).toEqual([
      { value: 0, tone: "green" },
      { value: 0.05, tone: "red" },
    ])
  })

  it("lets the user edit the zero colour without changing Sign mode", async () => {
    // Given a sign format saved with a zero colour
    renderComponent(
      <Editor initial={{ price: { signTone: true, baseTone: "blue" } }} />,
    )
    // When the user changes that colour
    await userEvent.click(
      screen.getByRole("button", { name: /^price: zero colour:/ }),
    )
    await userEvent.click(
      screen.getByRole("menuitemradio", { name: "Color 3" }),
    )
    // Then the format keeps sign colouring and updates its zero colour
    expect(latest?.price).toEqual({ signTone: true, baseTone: "amber" })
  })

  it("previews a signed value in the text colour the grid uses", () => {
    // Given a change format coloured by sign, and a negative sample
    renderComponent(
      <Editor initial={{ change: { kind: "percent", signTone: true } }} />,
    )

    // When the preview shows the sample
    const preview = screen.getByText("Preview").parentElement!
    const value = within(preview).getByText("-1.23%")

    // Then it uses the negative text colour, not the chart mark colour
    expect(value).toHaveStyle({ color: darkTheme.color.dataNegative })
  })

  it("opens the column the grid header asked for, adding it", () => {
    // Given / When
    renderComponent(<Editor focusColumn="change" />)

    // Then
    const list = screen.getByRole("list", { name: "Column formats" })
    expect(within(list).getByText("change")).toBeVisible()
    expect(
      screen.getByRole("button", { name: /^change: show as/ }),
    ).toBeVisible()
    expect(latest).toEqual({ change: {} })
  })

  it("removes a column's format", () => {
    // Given
    renderComponent(<Editor initial={{ price: { decimals: 2 } }} />)

    // When
    fireEvent.click(
      screen.getByRole("button", { name: "Remove the format of price" }),
    )

    // Then
    expect(latest).toBeUndefined()
  })

  it("offers numeric and array columns, and only a sparkline for arrays", async () => {
    // Given
    renderComponent(<Editor />)

    // When the user opens the column list
    await userEvent.click(
      screen.getByRole("button", { name: /^Format a column/ }),
    )

    // Then timestamps and text are not offered
    const offered = screen
      .getAllByRole("menuitemradio")
      .map((item) => item.textContent)
    expect(offered).toEqual(["price", "change", "trend"])

    // When the user picks the array column
    await userEvent.click(screen.getByRole("menuitemradio", { name: "trend" }))
    await userEvent.click(
      screen.getByRole("button", { name: /^trend: in the grid cell/ }),
    )
    await userEvent.click(
      screen.getByRole("menuitemradio", { name: /^Sparkline/ }),
    )

    // Then the array draws as a sparkline, with no number settings
    expect(screen.queryByRole("button", { name: /^trend: show as/ })).toBeNull()
    expect(latest).toEqual({ trend: { visual: "sparkline" } })
  })
})
