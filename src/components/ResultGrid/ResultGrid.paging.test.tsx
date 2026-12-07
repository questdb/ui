// @vitest-environment jsdom
import React from "react"
import { fireEvent, screen } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { renderComponent } from "../../test/component"
import { ResultGrid, type ResultGridDataSource } from "./index"
import * as gridFormatting from "./inlineGridUtils"

it("formats only newly loaded cells on page arrival and activates using current rows and columns", () => {
  // Given a paged result with one loaded and one pending row in view
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800)
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600)
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 800, 600),
  )
  const formatCell = vi.spyOn(gridFormatting, "gridCellDisplay")
  const firstRow = ["First name", "First code"]
  const nextRow = ["Next name", "Next code"]
  const initial: ResultGridDataSource = {
    columns: [
      { name: "name", type: "SYMBOL" },
      { name: "code", type: "SYMBOL" },
    ],
    rowCount: 2,
    designatedTimestamp: -1,
    sampleRows: [firstRow],
    getRow: (index) => (index === 0 ? firstRow : undefined),
  }
  const { rerender } = renderComponent(
    <ResultGrid dataSource={initial} maxColumnWidth="auto" />,
  )
  expect(screen.getByRole("gridcell", { name: "First name" })).toBeVisible()
  expect(screen.queryByRole("gridcell", { name: "Next name" })).toBeNull()
  formatCell.mockClear()

  // When a new page arrives with a new getRow identity
  const paged: ResultGridDataSource = {
    ...initial,
    getRow: (index) => [firstRow, nextRow][index],
  }
  rerender(<ResultGrid dataSource={paged} maxColumnWidth="auto" />)

  // Then the new row is displayed without formatting the old cells again
  expect(screen.getByRole("gridcell", { name: "Next name" })).toBeVisible()
  expect(formatCell.mock.calls.map(([value]) => value)).toEqual(nextRow)

  // When activation is enabled and the second data column moves to the front
  const activate = vi.fn()
  rerender(
    <ResultGrid
      dataSource={paged}
      maxColumnWidth="auto"
      initialPinnedColumns={[gridFormatting.columnId(1)]}
      onCellActivate={activate}
    />,
  )
  const codeCell = screen.getByRole("gridcell", { name: "Next code" })
  expect(codeCell).toHaveAttribute("aria-colindex", "1")
  fireEvent.click(codeCell)

  // Then the click resolves the latest row and the underlying data column
  expect(activate.mock.calls).toEqual([[nextRow, 1]])
})
