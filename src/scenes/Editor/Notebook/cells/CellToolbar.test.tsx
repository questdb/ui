// @vitest-environment jsdom
import "../../../../test/fakeBroadcastChannel"
import React from "react"
import { act, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import { MAX_NOTEBOOK_CELLS } from "../../../../store/notebook"
import type { NotebookCell } from "../../../../store/notebook"
import { authSessionState } from "../../../../modules/OAuth2/authSessionState"
import { setCopiedCells } from "../cellEditing/copiedCellsStore"
import type { CellToolbarTier } from "../notebookUtils"
import { CellToolbar } from "./CellToolbar"

// The wiring from the toolbar's inputs to the menu it renders. Which items
// and dividers each state offers is cellToolbarMenuFlags's rule, proved on
// every state in notebookUtils.test.ts.

const notebook = vi.hoisted(() => ({ preview: false }))

vi.mock("../NotebookProvider", () => ({
  useNotebookActions: () => ({}),
  useNotebookBufferId: () => 1,
  useNotebookPreview: () => notebook.preview,
  useCanEditStructure: () => !notebook.preview,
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

const chartCell = (id: string): NotebookCell => ({ ...cell(id), mode: "draw" })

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

const DIVIDER = "divider"

// The open menu's entries in order: each item's name without its shortcut
// or interval label, and DIVIDER for a divider (which has no role).
const menuEntries = () =>
  Array.from(screen.getByRole("menu").children).map((entry) =>
    entry.getAttribute("role")?.startsWith("menuitem")
      ? (entry.textContent?.replace(/ \(.*\)$/, "") ?? "")
      : DIVIDER,
  )

type ToolbarState = {
  cell: NotebookCell
  layoutMode: "list" | "grid"
  toolbarTier: CellToolbarTier
  cellIndex: number
  totalCells: number
  isMaximized?: boolean
  chartZoomed?: boolean
  onOpenTimeRange?: () => void
}

const renderToolbar = ({
  cell: toolbarCell,
  isMaximized = false,
  ...state
}: ToolbarState) =>
  renderComponent(
    <CellToolbar
      cellId={toolbarCell.id}
      cell={toolbarCell}
      isMaximized={isMaximized}
      {...state}
    />,
  )

// The ⋮ menu as the user finds it: null when the toolbar shows no ⋮
// trigger, else the entries of the menu it opens.
const openMenuIfShown = async (state: ToolbarState) => {
  renderToolbar(state)
  const trigger = screen.queryByRole("button", { name: "More actions" })
  if (!trigger) return null
  await userEvent.click(trigger)
  return menuEntries()
}

const SQL_TABLE_ONLY_CELL_IN_GRID: ToolbarState = {
  cell: ranCell("a"),
  layoutMode: "grid",
  toolbarTier: "expanded",
  cellIndex: 0,
  totalCells: 1,
}

beforeEach(() => {
  // Nothing copied
  authSessionState.endSession()
  notebook.preview = false
})

describe("CellToolbar menu", () => {
  it.each<[string, boolean, number, ToolbarState, string[] | null]>([
    [
      "leaves Cut and Delete out for a notebook's only cell",
      false,
      0,
      {
        cell: cell("a"),
        layoutMode: "list",
        toolbarTier: "compact",
        cellIndex: 0,
        totalCells: 1,
      },
      ["Run", "Draw", DIVIDER, "Duplicate", "Copy cell"],
    ],
    [
      "leaves Paste out while the copied cells do not fit",
      false,
      2,
      {
        cell: cell("a"),
        layoutMode: "list",
        toolbarTier: "compact",
        cellIndex: 0,
        totalCells: MAX_NOTEBOOK_CELLS - 1,
      },
      [
        "Run",
        "Draw",
        DIVIDER,
        "Move down",
        "Duplicate",
        "Copy cell",
        "Cut cell",
        "Delete",
      ],
    ],
    [
      "divides the groups of a zoomed chart in the middle of a list",
      false,
      1,
      {
        cell: chartCell("a"),
        layoutMode: "list",
        toolbarTier: "compact",
        cellIndex: 1,
        totalCells: 3,
        chartZoomed: true,
      },
      [
        "View table",
        "View chart",
        "Show editor",
        DIVIDER,
        "Reset zoom",
        "Chart settings",
        "Auto-refresh",
        "Refresh now",
        DIVIDER,
        "Move up",
        "Move down",
        "Duplicate",
        "Copy cell",
        "Cut cell",
        "Paste cell below",
        "Delete",
      ],
    ],
    [
      "places Grid settings before the divider of the edit items",
      false,
      1,
      SQL_TABLE_ONLY_CELL_IN_GRID,
      ["Grid settings", DIVIDER, "Duplicate", "Paste cell below"],
    ],
    [
      "leaves the cell edit items out of an archived preview",
      true,
      1,
      SQL_TABLE_ONLY_CELL_IN_GRID,
      ["Grid settings"],
    ],
    [
      "shows no ⋮ in an archived preview where no item applies",
      true,
      1,
      {
        cell: markdownCell("a"),
        layoutMode: "grid",
        toolbarTier: "compact",
        cellIndex: 0,
        totalCells: 3,
      },
      null,
    ],
  ])("%s", async (_, preview, copiedCellCount, toolbar, entries) => {
    // Given a cell in that state, editable or in an archived preview, with
    // copiedCellCount cells copied
    notebook.preview = preview
    copyCells(copiedCellCount)

    // When the user opens its ⋮ menu, wherever the toolbar shows one
    const shown = await openMenuIfShown(toolbar)

    // Then the menu lists the items the state offers, in their groups and
    // with a divider only between two groups, or the toolbar shows no ⋮
    expect(shown).toEqual(entries)
  })

  it("tells the time of a cell too narrow to show it in the header", async () => {
    // Given a narrow cell with a range and a shift of its own
    renderToolbar({
      cell: {
        ...cell("a"),
        timeRange: { from: "now-6h", to: "now" },
        timeShift: "-1d",
      },
      layoutMode: "grid",
      toolbarTier: "compact",
      cellIndex: 0,
      totalCells: 1,
      onOpenTimeRange: vi.fn(),
    })

    // When the user opens its ⋮ menu
    await userEvent.click(screen.getByRole("button", { name: "More actions" }))

    // Then the item that edits the time says what it is
    const item = screen.getByRole("menuitem", { name: /^Cell time range/ })
    expect(within(item).getByText("Last 6 hours, -1d")).toBeVisible()
  })
})

describe("CellToolbar Copy button", () => {
  it.each<[CellToolbarTier, boolean]>([
    ["compact", false],
    ["standard", true],
    ["expanded", true],
  ])("in the %s tier shows the Copy cell button: %s", (toolbarTier, shown) => {
    // Given a cell whose header width puts its toolbar in that tier
    // When the toolbar renders
    renderToolbar({
      cell: cell("a"),
      layoutMode: "list",
      toolbarTier,
      cellIndex: 0,
      totalCells: 3,
    })

    // Then the button shows outside the compact tier, whose menu offers
    // Copy cell instead
    expect(screen.queryByRole("button", { name: "Copy cell" }) !== null).toBe(
      shown,
    )
  })
})

describe("CellToolbar time range button", () => {
  it("opens the cell time range dialog from a maximized SQL cell without its own time", async () => {
    // Given a maximized SQL cell with no cell time range or shift
    const onOpenTimeRange = vi.fn()
    renderToolbar({
      cell: cell("a"),
      layoutMode: "list",
      toolbarTier: "expanded",
      cellIndex: 0,
      totalCells: 1,
      isMaximized: true,
      onOpenTimeRange,
    })

    // When the user clicks the inline Cell time range button
    const button = screen.getByRole("button", { name: "Cell time range" })
    expect(button).toHaveAttribute("data-hook", "cell-time-range-button")
    await userEvent.click(button)

    // Then the dialog callback is invoked
    expect(onOpenTimeRange).toHaveBeenCalledTimes(1)
  })

  it.each<[string, NotebookCell, boolean]>([
    [
      "a cell time range",
      { ...cell("a"), timeRange: { from: "now-6h", to: "now" } },
      false,
    ],
    ["a cell time shift", { ...cell("a"), timeShift: "-1d" }, false],
    ["an archived preview", cell("a"), true],
  ])(
    "omits the inline button for a maximized SQL cell with %s",
    (_, toolbarCell, preview) => {
      // Given a maximized SQL cell in that state
      notebook.preview = preview

      // When the toolbar renders
      renderToolbar({
        cell: toolbarCell,
        layoutMode: "list",
        toolbarTier: "expanded",
        cellIndex: 0,
        totalCells: 1,
        isMaximized: true,
        onOpenTimeRange: vi.fn(),
      })

      // Then no duplicate inline Cell time range button is rendered
      expect(
        screen.queryByRole("button", { name: "Cell time range" }),
      ).toBeNull()
    },
  )

  it("keeps Cell time range inside More actions when the cell is not maximized", async () => {
    // Given a non-maximized SQL cell with no cell time range or shift
    renderToolbar({
      cell: cell("a"),
      layoutMode: "list",
      toolbarTier: "expanded",
      cellIndex: 0,
      totalCells: 1,
      isMaximized: false,
      onOpenTimeRange: vi.fn(),
    })

    // When the user checks the toolbar and opens More actions
    expect(screen.queryByRole("button", { name: "Cell time range" })).toBeNull()
    await userEvent.click(screen.getByRole("button", { name: "More actions" }))

    // Then Cell time range stays in the overflow menu
    expect(
      screen.getByRole("menuitem", { name: "Cell time range" }),
    ).toBeVisible()
  })
})
