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

const notebook = vi.hoisted(() => ({ preview: false }))

vi.mock("../NotebookProvider", () => ({
  useNotebookActions: () => ({}),
  useNotebookBufferId: () => 1,
  useNotebookPreview: () => notebook.preview,
}))
vi.mock("../../../../modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const cell = (id: string): NotebookCell => ({
  id,
  position: 0,
  value: `SELECT '${id}'`,
})

const markdownCell = (id: string): NotebookCell => ({
  id,
  position: 0,
  value: "# Title",
  type: "markdown",
})

const ranCell = (id: string): NotebookCell => ({
  ...cell(id),
  result: {
    results: [
      {
        type: "dql",
        query: `SELECT '${id}'`,
        columns: [{ name: "x", type: "STRING" }],
        dataset: [[id]],
        count: 1,
      },
    ],
    activeResultIndex: 0,
    timestamp: 0,
  },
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

const DIVIDER = "divider"

// The open menu's entries in order: each item's name without its shortcut
// or interval label, and DIVIDER for a divider (which has no role).
const menuEntries = () =>
  Array.from(screen.getByRole("menu").children).map((entry) =>
    entry.getAttribute("role")?.startsWith("menuitem")
      ? (entry.textContent?.replace(/ \(.*\)$/, "") ?? "")
      : DIVIDER,
  )

const menuItemNames = (entries: string[]) =>
  entries.filter((entry) => entry !== DIVIDER)

type ToolbarState = {
  cell: NotebookCell
  layoutMode: "list" | "grid"
  toolbarTier: "compact" | "expanded"
  cellIndex: number
  totalCells: number
}

// The ⋮ menu as the user finds it: null when the toolbar shows no ⋮
// trigger, else the entries of the menu it opens.
const openMenuIfShown = async ({
  cell: toolbarCell,
  layoutMode,
  toolbarTier,
  cellIndex,
  totalCells,
}: ToolbarState) => {
  renderComponent(
    <CellToolbar
      cellId={toolbarCell.id}
      cell={toolbarCell}
      cellIndex={cellIndex}
      totalCells={totalCells}
      layoutMode={layoutMode}
      isMaximized={false}
      toolbarTier={toolbarTier}
    />,
  )
  const trigger = screen.queryByRole("button", { name: "More actions" })
  if (!trigger) return null
  await userEvent.click(trigger)
  return menuEntries()
}

const TOOLBAR_STATES = [false, true].flatMap((preview) =>
  (["list", "grid"] as const).flatMap((layoutMode) =>
    [
      { cellKind: "markdown", cell: markdownCell("a") },
      { cellKind: "SQL never run", cell: cell("a") },
      { cellKind: "SQL table", cell: ranCell("a") },
    ].flatMap(({ cellKind, cell: stateCell }) =>
      (["compact", "expanded"] as const).flatMap((toolbarTier) =>
        [
          { size: "only cell", cellIndex: 0, totalCells: 1 },
          { size: "first of 3", cellIndex: 0, totalCells: 3 },
          {
            size: "last at the cell limit",
            cellIndex: MAX_NOTEBOOK_CELLS - 1,
            totalCells: MAX_NOTEBOOK_CELLS,
          },
        ].map(
          ({ size, cellIndex, totalCells }) =>
            [
              `${preview ? "preview" : "editable"}, ${cellKind}, ${layoutMode} layout, ${toolbarTier} tier, ${size}`,
              preview,
              {
                cell: stateCell,
                layoutMode,
                toolbarTier,
                cellIndex,
                totalCells,
              },
            ] as const,
        ),
      ),
    ),
  ),
)

beforeEach(() => {
  // Nothing copied
  authSessionState.endSession()
  notebook.preview = false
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

  it.each(TOOLBAR_STATES)(
    "a rendered ⋮ trigger always has at least one item: %s",
    async (_, preview, toolbar) => {
      // Given a cell in that state, with a cell copied
      notebook.preview = preview
      copyCells(1)

      // When the user opens its ⋮ menu, wherever the toolbar shows one
      const entries = await openMenuIfShown(toolbar)

      // Then an editable notebook always shows it, as Duplicate applies
      // below the cell limit and Delete above one cell
      if (!preview) expect(entries).not.toBeNull()
      // And a shown ⋮ trigger opens at least one item
      if (entries) expect(menuItemNames(entries)).not.toEqual([])
    },
  )

  it.each(TOOLBAR_STATES)(
    "places a divider only between two items: %s",
    async (_, preview, toolbar) => {
      // Given a cell in that state, with a cell copied
      notebook.preview = preview
      copyCells(1)

      // When the user opens its ⋮ menu, wherever the toolbar shows one
      const entries = (await openMenuIfShown(toolbar)) ?? []

      // Then no divider comes first, last or right after another
      const misplacedDividers = entries.flatMap((entry, index) =>
        entry === DIVIDER &&
        (index === 0 ||
          index === entries.length - 1 ||
          entries[index - 1] === DIVIDER)
          ? [index]
          : [],
      )
      expect(misplacedDividers).toEqual([])
    },
  )

  it.each<[string, ToolbarState, string[] | null]>([
    [
      "a markdown cell in grid layout",
      {
        cell: markdownCell("a"),
        layoutMode: "grid",
        toolbarTier: "compact",
        cellIndex: 0,
        totalCells: 3,
      },
      null,
    ],
    [
      "a never-run SQL cell in grid layout, expanded tier",
      {
        cell: cell("a"),
        layoutMode: "grid",
        toolbarTier: "expanded",
        cellIndex: 0,
        totalCells: 3,
      },
      null,
    ],
    [
      "a notebook's only cell, a markdown one",
      {
        cell: markdownCell("a"),
        layoutMode: "list",
        toolbarTier: "compact",
        cellIndex: 0,
        totalCells: 1,
      },
      null,
    ],
    [
      "a never-run SQL cell in grid layout, compact tier",
      {
        cell: cell("a"),
        layoutMode: "grid",
        toolbarTier: "compact",
        cellIndex: 0,
        totalCells: 3,
      },
      ["Run", "Draw"],
    ],
    [
      "a markdown cell first of 3 in list layout",
      {
        cell: markdownCell("a"),
        layoutMode: "list",
        toolbarTier: "expanded",
        cellIndex: 0,
        totalCells: 3,
      },
      ["Move down"],
    ],
    [
      "a SQL table in grid layout, expanded tier",
      {
        cell: ranCell("a"),
        layoutMode: "grid",
        toolbarTier: "expanded",
        cellIndex: 0,
        totalCells: 3,
      },
      ["Highlight rules"],
    ],
  ])(
    "an archived preview of %s offers no cell edit item and shows ⋮ only with an item",
    async (_, toolbar, offered) => {
      // Given that cell in an archived preview, with a cell copied
      notebook.preview = true
      copyCells(1)

      // When the user opens its ⋮ menu, wherever the toolbar shows one
      const entries = await openMenuIfShown(toolbar)

      // Then the menu lists only the items that apply outside the cell edit
      // actions, and the toolbar shows no ⋮ trigger when none does
      expect(entries && menuItemNames(entries)).toEqual(offered)
    },
  )
})
