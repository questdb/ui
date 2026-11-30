// @vitest-environment jsdom
import "../../../../test/fakeBroadcastChannel"
import React from "react"
import { act, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import { MAX_NOTEBOOK_CELLS } from "../../../../store/notebook"
import type { NotebookCell } from "../../../../store/notebook"
import { authSessionState } from "../../../../modules/OAuth2/authSessionState"
import { setCopiedCells } from "../cellEditing/copiedCellsStore"
import { CellToolbar } from "./CellToolbar"

vi.mock("../NotebookProvider", () => ({
  useNotebookActions: () => ({}),
  useNotebookBufferId: () => 1,
  useNotebookPreview: () => false,
}))
vi.mock("../../../../modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const cell = (id: string): NotebookCell => ({
  id,
  position: 0,
  value: `SELECT '${id}'`,
})

const copyCells = (count: number) => {
  if (count === 0) return
  act(() =>
    setCopiedCells({
      cells: Array.from({ length: count }, (_, index) => ({
        cell: cell(`copied-${index}`),
      })),
    }),
  )
}

// The narrow toolbar, whose menu lists every edit action.
const openCellMenu = async (totalCells: number) => {
  renderComponent(
    <CellToolbar
      cellId="a"
      cell={cell("a")}
      cellIndex={0}
      totalCells={totalCells}
      layoutMode="list"
      isMaximized={false}
      toolbarTier="compact"
    />,
  )
  await userEvent.click(screen.getByRole("button", { name: "More actions" }))
}

const EDIT_ITEMS = [
  "Duplicate",
  "Copy cell",
  "Cut cell",
  "Paste cell below",
  "Delete",
]

// The edit items on the open menu, without their shortcut labels.
const editItems = () =>
  screen
    .getAllByRole("menuitem")
    .map((item) => item.textContent?.replace(/ \(.*\)$/, "") ?? "")
    .filter((name) => EDIT_ITEMS.includes(name))

beforeEach(() => {
  // Nothing copied
  authSessionState.endSession()
})

describe("CellToolbar menu", () => {
  it.each<[string, number, number, string[]]>([
    [
      "leaves Cut and Delete out for a notebook's only cell",
      0,
      1,
      ["Duplicate", "Copy cell"],
    ],
    [
      "leaves Paste and Duplicate out at the cell limit",
      1,
      MAX_NOTEBOOK_CELLS,
      ["Copy cell", "Cut cell", "Delete"],
    ],
    [
      "leaves Paste out while the copied cells do not fit",
      2,
      MAX_NOTEBOOK_CELLS - 1,
      ["Duplicate", "Copy cell", "Cut cell", "Delete"],
    ],
    [
      "offers every edit item while the copied cells fit",
      1,
      MAX_NOTEBOOK_CELLS - 1,
      ["Duplicate", "Copy cell", "Cut cell", "Paste cell below", "Delete"],
    ],
  ])("%s", async (_, copiedCellCount, totalCells, offered) => {
    // Given copiedCellCount copied cells and a notebook of totalCells cells
    copyCells(copiedCellCount)

    // When the user opens a cell's menu
    await openCellMenu(totalCells)

    // Then it lists only the edit items whose action fits the notebook
    expect(editItems()).toEqual(offered)
  })
})
