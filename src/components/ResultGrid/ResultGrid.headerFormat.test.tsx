// @vitest-environment jsdom
import React from "react"
import { screen } from "@testing-library/react"
import { beforeEach, expect, it, vi } from "vitest"
import { renderComponent } from "../../test/component"
import { ResultGrid, inMemoryDataSource } from "./index"
import type { ColumnFormats } from "../../utils/formats/columnFormat"

vi.hoisted(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: () => null,
  })
})

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800)
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600)
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 800, 600),
  )
})

const ROOT_FONT_PX = 10
// The button stays hidden until its header is hovered, so it is looked up
// by its label rather than as an accessible role.
const formatButton = (label: string) => {
  const button = document.querySelector(`button[aria-label="${label}"]`)
  if (!button) throw new Error(`${label} not rendered`)
  return button
}
const toPx = (length: string) =>
  length.endsWith("rem")
    ? parseFloat(length) * ROOT_FONT_PX
    : parseFloat(length)

it("keeps the Format column buttons clear of the neighbouring resize handles", () => {
  // Given a text column next to a numeric and an array column
  renderComponent(
    <ResultGrid
      dataSource={inMemoryDataSource(
        [
          { name: "sym", type: "SYMBOL" },
          { name: "px", type: "DOUBLE" },
          { name: "arr", type: "ARRAY", dim: 1, elemType: "DOUBLE" },
        ],
        [["BTC", 1, null]],
        -1,
      )}
      maxColumnWidth="auto"
      onFormatColumn={vi.fn()}
    />,
  )
  // A resize handle reaches this far into the headers on both sides of it
  const resizer = getComputedStyle(
    screen.getByRole("separator", { name: "Resize column sym" }),
  )
  const reach = toPx(resizer.width) + toPx(resizer.right)

  // Then the right-aligned number's button starts past the previous handle
  const px = getComputedStyle(formatButton("Format column px"))
  expect(toPx(px.left)).toBeGreaterThan(reach)
  // And the left-aligned array's button ends before its own handle
  const arr = getComputedStyle(formatButton("Format column arr"))
  expect(toPx(arr.right)).toBeGreaterThan(reach)
})

it("sizes a formatted column to its formatted text, and back to the raw value when cleared", () => {
  // Given one result: a DOUBLE to format, the same DOUBLE left raw, and the
  // formatted text as a VARCHAR control
  const formattedText = "USD 1,234,567.00 per unit"
  const dataSource = inMemoryDataSource(
    [
      { name: "v", type: "DOUBLE" },
      { name: "x", type: "DOUBLE" },
      { name: "w", type: "VARCHAR" },
    ],
    [[1234567, 1234567, formattedText]],
    -1,
  )
  const grid = (columnFormats?: ColumnFormats) => (
    <ResultGrid
      dataSource={dataSource}
      maxColumnWidth="auto"
      columnFormats={columnFormats}
    />
  )
  const cell = (column: number) => {
    const el = document.querySelector<HTMLElement>(
      `[role="gridcell"][aria-colindex="${column}"]`,
    )
    if (!el) throw new Error(`no cell in column ${column}`)
    return { text: el.textContent, width: parseFloat(el.style.width) }
  }
  const { rerender } = renderComponent(grid())
  // 25 chars at the 9.6px fallback advance + 12px padding + 1px border + 4px safety
  const formattedWidth = Math.ceil(25 * 9.6) + 12 + 1 + 4
  expect(cell(3).width).toBe(formattedWidth)
  const rawWidth = cell(2).width
  expect(cell(1).width).toBe(rawWidth)
  expect(rawWidth).toBeLessThan(formattedWidth)

  // When the user formats v on the same result
  rerender(grid({ v: { decimals: 2, prefix: "USD ", suffix: " per unit" } }))

  // Then v is as wide as its formatted text needs, and x keeps its raw width
  expect(cell(1)).toEqual({ text: formattedText, width: formattedWidth })
  expect(cell(2).width).toBe(rawWidth)

  // When the format is cleared
  rerender(grid({}))

  // Then v returns to the raw value's width
  expect(cell(1)).toEqual({ text: "1234567.0", width: rawWidth })
})
