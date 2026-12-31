// @vitest-environment jsdom
import React from "react"
import { screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { expect, it, vi } from "vitest"
import type { NotebookCell } from "../../../../../store/notebook"
import { getHook, renderComponent } from "../../../../../test/component"
import { TIME_PRESETS } from "../../../TimeRangePicker/presets"
import { CellTimeDialog } from "./CellTimeDialog"

vi.mock("../../NotebookProvider", () => ({
  useNotebookActions: () => ({ setCellTime: vi.fn() }),
  useNotebookVariablesState: () => ({
    settings: {},
    listOptions: {},
    variableErrors: {},
    variablesPending: false,
  }),
}))

const cell: NotebookCell = {
  id: "cell-1",
  position: 0,
  value: "SELECT 1",
}

it("gives the Time shift input an accessible name", () => {
  // Given an open cell time dialog
  renderComponent(<CellTimeDialog cell={cell} onClose={vi.fn()} />)

  // When querying the Time shift input by role and accessible name
  const shift = screen.getByRole("textbox", { name: "Time shift" })

  // Then it resolves to the cell-time-shift input
  expect(shift).toBe(getHook("cell-time-shift"))
})

it("clears the preset search on Escape before closing without discarding unsaved inputs", async () => {
  // Given an open cell time dialog with unsaved shift and range inputs and a non-empty preset search
  const user = userEvent.setup()
  const onClose = vi.fn()
  renderComponent(<CellTimeDialog cell={cell} onClose={onClose} />)

  const shift = getHook("cell-time-shift") as HTMLInputElement
  await user.type(shift, "-1d")
  const search = screen.getByRole("textbox", { name: "Search time presets" })
  await user.type(search, "week{Enter}")
  expect(getHook("time-range-dateFrom")).toHaveValue("now-7d/d")
  expect(getHook("time-range-dateTo")).toHaveValue("now-7d/d")
  expect(screen.getAllByRole("option")).toHaveLength(4)

  // When Escape is pressed while the preset search has text
  await user.keyboard("{Escape}")

  // Then the search clears with focus preserved and the dialog stays open with unsaved edits
  expect(onClose).not.toHaveBeenCalled()
  expect(screen.getByRole("dialog")).toBeInTheDocument()
  expect(search).toHaveValue("")
  expect(search).toHaveFocus()
  expect(shift).toHaveValue("-1d")
  expect(getHook("time-range-dateFrom")).toHaveValue("now-7d/d")
  expect(getHook("time-range-dateTo")).toHaveValue("now-7d/d")
  expect(screen.getAllByRole("option")).toHaveLength(TIME_PRESETS.length)

  // When Escape is pressed again with an empty search
  await user.keyboard("{Escape}")

  // Then the dialog closes normally
  expect(onClose).toHaveBeenCalledTimes(1)
})

it("closes on Escape from inputs outside preset search even when preset search has text", async () => {
  // Given a dialog with text in preset search and focus moved to Time shift
  const user = userEvent.setup()
  const onClose = vi.fn()
  renderComponent(<CellTimeDialog cell={cell} onClose={onClose} />)

  const search = screen.getByRole("textbox", { name: "Search time presets" })
  await user.type(search, "week")
  const shift = getHook("cell-time-shift") as HTMLInputElement
  await user.click(shift)
  expect(shift).toHaveFocus()

  // When Escape is pressed while focus is outside the preset list
  await user.keyboard("{Escape}")

  // Then the dialog closes immediately instead of stealing focus back to search
  expect(onClose).toHaveBeenCalledTimes(1)
})
