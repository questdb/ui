// @vitest-environment jsdom
import "../../../../test/fakeBroadcastChannel"
import React from "react"
import { act, fireEvent, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import { MAX_NOTEBOOK_CELLS } from "../../../../store/notebook"
import type { NotebookCell } from "../../../../store/notebook"
import { authSessionState } from "../../../../modules/OAuth2/authSessionState"
import { setCopiedCells } from "../cellEditing/copiedCellsStore"
import type { CellToolbarTier } from "../notebookUtils"
import { CellToolbar } from "./CellToolbar"
import { eventBus } from "../../../../modules/EventBus"
import { EventType } from "../../../../modules/EventBus/types"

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
  chartZoomed?: boolean
}

const renderToolbar = ({ cell: toolbarCell, ...state }: ToolbarState) =>
  renderComponent(
    <CellToolbar
      cellId={toolbarCell.id}
      cell={toolbarCell}
      isMaximized={false}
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
      [
        "Run",
        "Draw",
        DIVIDER,
        "Run with timeout",
        DIVIDER,
        "Duplicate",
        "Copy cell",
      ],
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
        "Run with timeout",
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
      [
        "Run with timeout",
        "Grid settings",
        DIVIDER,
        "Duplicate",
        "Paste cell below",
      ],
    ],
    [
      "leaves the cell edit items out of an archived preview",
      true,
      1,
      SQL_TABLE_ONLY_CELL_IN_GRID,
      ["Run with timeout", "Grid settings"],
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

describe("CellToolbar Run with timeout", () => {
  it("runs the cell with the chosen timeout and closes the menu", async () => {
    // Given a SQL cell whose run requests the toolbar publishes
    const runRequests: unknown[] = []
    const onRun = (payload: unknown) => runRequests.push(payload)
    eventBus.subscribe(EventType.NOTEBOOK_CELL_RUN, onRun)
    renderToolbar(SQL_TABLE_ONLY_CELL_IN_GRID)

    // When the user runs it with a one hour timeout from the ⋮ menu
    await userEvent.click(screen.getByRole("button", { name: "More actions" }))
    await userEvent.click(screen.getByText("Run with timeout"))
    fireEvent.click(await screen.findByText("1h"))

    // Then the cell runs once with that timeout, and the menu closes
    expect(runRequests).toEqual([
      { cellId: "a", statementTimeoutMs: 3_600_000 },
    ])
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    eventBus.unsubscribe(EventType.NOTEBOOK_CELL_RUN, onRun)
  })
})
