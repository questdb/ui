import { expressions } from "../../../../test/variables"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type {
  CellLayoutItem,
  NotebookCell,
  NotebookSettings,
} from "../../../../store/notebook"
import {
  addCellTransition,
  arrangeCellsTransition,
  attachCellsTransition,
  detachCellsTransition,
  duplicateCellTransition,
  moveCellDownTransition,
  pasteCellsTransition,
  updateCellTransition,
  type ViewParts,
} from "../../../../utils/notebooks/notebookController"
import { silently } from "../../../../utils/notebooks/notebookToolError"
import { cellPlacementsOf } from "../notebookUtils"
import {
  __resetNotebookUndoHistoryForTests,
  peekRedoEntry,
  peekUndoEntry,
  recordUndoEntry,
} from "./notebookUndoHistory"
import { stepUndoHistory } from "./stepUndoHistory"
import { sizesOf, type Arrangement } from "./cellArrangement"
import { recordArrangement, type ArrangeOptions } from "./recordArrangement"

vi.mock("../../../../store/notebookResults", () => ({
  deleteCellSnapshot: vi.fn(() => Promise.resolve()),
}))

const BUFFER_ID = 5

const cell = (
  id: string,
  value: string,
  overrides: Partial<NotebookCell> = {},
): NotebookCell => ({ id, position: 0, value, ...overrides })

// A user change that adds cells: the document after it, and the cells added.
type AddCells = (current: ViewParts) => { parts: ViewParts; cellIds: string[] }

const addedCell = ({
  parts,
  result,
}: {
  parts: ViewParts
  result: string
}) => ({
  parts,
  cellIds: [result],
})

// A document the steps act on through the real transitions.
const createNotebook = (cells: NotebookCell[], settings: NotebookSettings) => {
  let parts: ViewParts = {
    cells,
    settings,
    maximizedCellId: null,
    focusedCellId: null,
    notebookMode: "edit",
    fullscreen: false,
  }
  const deps = () => ({
    cells: parts.cells,
    detach: (cellIds: string[]) =>
      silently(() => {
        const out = detachCellsTransition(parts, BUFFER_ID, {
          cellIds,
        })
        parts = out.parts
        return out.result
      }),
    attach: (
      placements: Parameters<typeof attachCellsTransition>[2]["placements"],
    ) =>
      silently(() => {
        const out = attachCellsTransition(parts, BUFFER_ID, {
          placements,
        })
        parts = out.parts
        return out.result
      }),
    arrange: (arrangement: Arrangement) =>
      silently(() => {
        const out = arrangeCellsTransition(parts, BUFFER_ID, arrangement)
        parts = out.parts
        return out.result
      }) ?? false,
  })
  // Records a move or resize through the provider's recorder.
  const arrangeCells = (
    cellIds: string[],
    apply: (current: ViewParts) => ViewParts,
    options?: ArrangeOptions,
  ) =>
    recordArrangement(
      BUFFER_ID,
      () => ({ cells: parts.cells, layout: parts.settings.layout }),
      cellIds,
      () => {
        parts = apply(parts)
      },
      options,
    )
  return {
    arrangeCells,
    editWithoutHistory: (apply: (current: ViewParts) => ViewParts) => {
      parts = apply(parts)
    },
    parts: () => parts,
    undo: () => stepUndoHistory(BUFFER_ID, "undo", deps()),
    redo: () => stepUndoHistory(BUFFER_ID, "redo", deps()),
    removeWithoutHistory: (cellId: string) => deps().detach([cellId]),
    // Adds cells the way the provider does: the insert goes on the history
    // with the document as it is after the add.
    addCells: (add: AddCells) => {
      const out = add(parts)
      parts = out.parts
      recordUndoEntry(BUFFER_ID, {
        change: "insert",
        placements: cellPlacementsOf(
          parts.cells,
          parts.settings.layout,
          out.cellIds,
        ),
      })
    },
    deleteCell: (cellId: string) => {
      const placements = deps().detach([cellId])
      if (placements) {
        recordUndoEntry(BUFFER_ID, {
          change: "remove",
          placements,
        })
      }
    },
  }
}

const idsOf = (parts: ViewParts) => parts.cells.map((c) => c.id)

type Notebook = ReturnType<typeof createNotebook>

// Cells a and b side by side at half width, and c below them at full width.
const GRID: NotebookSettings = {
  layoutMode: "grid",
  layout: [
    { i: "a", x: 0, y: 0, w: 6, h: 30 },
    { i: "b", x: 6, y: 0, w: 6, h: 30 },
    { i: "c", x: 0, y: 30, w: 12, h: 30 },
  ],
}
const LIST: NotebookSettings = { layoutMode: "list" }

const withLayout =
  (layout: CellLayoutItem[]) =>
  (current: ViewParts): ViewParts => ({
    ...current,
    settings: { ...current.settings, layout },
  })

const withCellSizes =
  (cellId: string, sizes: Partial<NotebookCell>) =>
  (current: ViewParts): ViewParts => ({
    ...current,
    cells: current.cells.map((c) => (c.id === cellId ? { ...c, ...sizes } : c)),
  })

type EarlierChange = {
  name: string
  settings: NotebookSettings
  make: (notebook: Notebook) => void
}

// Every kind of change the history holds, by what it records: an arrangement
// part, or a cell the change removed or added. A new part needs a row here.
const EARLIER_CHANGES: Record<
  keyof Arrangement | "remove" | "insert",
  EarlierChange[]
> = {
  layout: [
    {
      name: "grid drag of c beside b",
      settings: GRID,
      make: (notebook) =>
        notebook.arrangeCells(
          ["c"],
          withLayout([
            { i: "a", x: 0, y: 0, w: 6, h: 30 },
            { i: "b", x: 6, y: 0, w: 6, h: 30 },
            { i: "c", x: 6, y: 30, w: 6, h: 30 },
          ]),
        ),
    },
    {
      name: "grid expand of a to the full width",
      settings: GRID,
      make: (notebook) =>
        notebook.arrangeCells(
          ["a"],
          withLayout([
            { i: "a", x: 0, y: 0, w: 12, h: 30 },
            { i: "b", x: 6, y: 0, w: 6, h: 30 },
            { i: "c", x: 0, y: 30, w: 12, h: 30 },
          ]),
        ),
    },
    {
      name: "grid resize of c",
      settings: GRID,
      make: (notebook) =>
        notebook.arrangeCells(["c"], (current) =>
          withCellSizes("c", { topHeight: 400, topResized: true })(
            withLayout([
              { i: "a", x: 0, y: 0, w: 6, h: 30 },
              { i: "b", x: 6, y: 0, w: 6, h: 30 },
              { i: "c", x: 0, y: 30, w: 8, h: 45 },
            ])(current),
          ),
        ),
    },
  ],
  order: [
    {
      name: "list move of a below b",
      settings: LIST,
      make: (notebook) =>
        notebook.arrangeCells(
          ["a"],
          (current) => moveCellDownTransition(current, BUFFER_ID, "a").parts,
        ),
    },
  ],
  sizes: [
    {
      name: "list result resize of c",
      settings: LIST,
      make: (notebook) =>
        notebook.arrangeCells(
          ["c"],
          withCellSizes("c", { bottomHeight: 400, bottomResized: true }),
        ),
    },
  ],
  remove: [
    {
      name: "grid delete of a",
      settings: GRID,
      make: (notebook) => notebook.deleteCell("a"),
    },
  ],
  insert: [
    {
      name: "grid Add Cell below a, left empty",
      settings: GRID,
      make: (notebook) =>
        notebook.addCells((current) =>
          addedCell(
            addCellTransition(current, BUFFER_ID, {
              id: "untouched",
              value: "",
              afterCellId: "a",
            }),
          ),
        ),
    },
  ],
}

// Every way a user adds a cell, each making the cell "added".
const ADDED_CELLS: [string, AddCells][] = [
  [
    "Add Cell below b",
    (current) =>
      addedCell(
        addCellTransition(current, BUFFER_ID, {
          id: "added",
          value: "",
          afterCellId: "b",
        }),
      ),
  ],
  [
    "Paste cell below b",
    (current) => {
      const out = pasteCellsTransition(current, BUFFER_ID, {
        afterCellId: "b",
        cells: [{ cell: cell("added", "SELECT 'b'"), gridWidth: 6 }],
      })
      return { parts: out.parts, cellIds: out.result }
    },
  ],
  [
    "Duplicate of b",
    (current) =>
      addedCell(duplicateCellTransition(current, BUFFER_ID, "b", "added")),
  ],
  [
    "Query Picker add",
    (current) =>
      addedCell(
        addCellTransition(current, BUFFER_ID, {
          id: "added",
          value: "SELECT 42",
        }),
      ),
  ],
]

const TYPED = "SELECT symbol, avg(price) FROM trades SAMPLE BY 1h"

// What the user sees of every cell but one: the cell order, the grid items
// and the pane sizes.
const documentWithout = (parts: ViewParts, cellId: string) => {
  const cells = parts.cells.filter((c) => c.id !== cellId)
  const cellIds = new Set(cells.map((c) => c.id))
  return {
    order: cells.map((c) => c.id),
    layout: (parts.settings.layout ?? [])
      .filter(({ i }) => cellIds.has(i))
      .sort((first, second) => first.i.localeCompare(second.i)),
    sizes: cells.map((c) => ({ id: c.id, ...sizesOf(c) })),
  }
}

// Where a cell is: its SQL, the cell it follows and its grid item.
const placeOf = (parts: ViewParts, cellId: string) => {
  const index = parts.cells.findIndex((c) => c.id === cellId)
  return {
    value: parts.cells[index]?.value,
    follows: index > 0 ? parts.cells[index - 1].id : null,
    layoutItem: parts.settings.layout?.find(({ i }) => i === cellId),
  }
}

// Each cell field, changed after the cell was added, and what Undo of the add
// must then do. Undo puts the cell on the redo stack, which the next recorded
// change drops, so a cell holding the user's work stays. A field added to the
// cell needs a row here.
const CHANGES_AFTER_ADD: {
  [Field in Exclude<keyof NotebookCell, "id">]-?: {
    to: Required<NotebookCell>[Field]
    undo: "keeps the cell" | "removes the cell"
  }
} = {
  value: { to: "SELECT symbol FROM trades", undo: "keeps the cell" },
  name: { to: "Trades", undo: "keeps the cell" },
  type: { to: "markdown", undo: "keeps the cell" },
  mode: { to: "draw", undo: "keeps the cell" },
  chartConfig: {
    to: { xColumn: "ts", queries: [{ type: "line", yColumns: ["price"] }] },
    undo: "keeps the cell",
  },
  highlightConfig: {
    to: { identityColumns: ["symbol"], rules: [] },
    undo: "keeps the cell",
  },
  timeRange: { to: { from: "now-1h", to: "now" }, undo: "keeps the cell" },
  timeShift: { to: "-1d", undo: "keeps the cell" },
  showTimeRange: { to: true, undo: "keeps the cell" },
  autoRefresh: { to: "5s", undo: "keeps the cell" },
  formats: { to: { price: { decimals: 2 } }, undo: "keeps the cell" },
  interactions: {
    to: { click: { variable: "sym", column: "symbol" } },
    undo: "keeps the cell",
  },
  position: { to: 7, undo: "removes the cell" },
  editorViewState: {
    to: {} as Required<NotebookCell>["editorViewState"],
    undo: "removes the cell",
  },
  result: {
    to: { results: [], activeResultIndex: 0, timestamp: 1 },
    undo: "removes the cell",
  },
  topHeight: { to: 300, undo: "removes the cell" },
  bottomHeight: { to: 300, undo: "removes the cell" },
  topResized: { to: true, undo: "removes the cell" },
  bottomResized: { to: true, undo: "removes the cell" },
  reserveResultPane: { to: true, undo: "removes the cell" },
  deferInitialDraw: { to: true, undo: "removes the cell" },
  spotlightEditorRatio: { to: 0.5, undo: "removes the cell" },
  paneView: { to: "result", undo: "removes the cell" },
  lastRunStatus: { to: "success", undo: "removes the cell" },
  lastRunError: { to: "table does not exist", undo: "removes the cell" },
}

beforeEach(() => {
  __resetNotebookUndoHistoryForTests()
})

describe("stepUndoHistory", () => {
  it("brings a deleted cell back, and redo deletes it again", () => {
    // Given a ran cell deleted from the middle of a notebook
    const notebook = createNotebook(
      [
        cell("a", "SELECT 1"),
        cell("b", "SELECT 2", { lastRunStatus: "success" }),
        cell("c", "SELECT 3"),
      ],
      {},
    )
    notebook.deleteCell("b")

    // When the delete is undone
    const undone = notebook.undo()

    // Then the cell is back in place with its run history
    expect(undone).toEqual({ kind: "inserted", cellIds: ["b"] })
    expect(idsOf(notebook.parts())).toEqual(["a", "b", "c"])
    expect(notebook.parts().cells[1].lastRunStatus).toBe("success")

    // When it is redone
    const redone = notebook.redo()

    // Then it is gone again
    expect(redone).toEqual({ kind: "removed", cellIds: ["b"] })
    expect(idsOf(notebook.parts())).toEqual(["a", "c"])
  })

  it("leaves variables unchanged when undoing and redoing a paste", () => {
    // Given destination variables used by existing and pasted cells
    const variables = expressions({
      days: "7",
      start: "dateadd('d', -@days, now())",
      from: "now()",
    })
    const notebook = createNotebook(
      [cell("a", "SELECT @start"), cell("pasted", "SELECT @from, @start")],
      { variables },
    )
    recordUndoEntry(BUFFER_ID, {
      change: "insert",
      placements: cellPlacementsOf(notebook.parts().cells, undefined, [
        "pasted",
      ]),
    })

    // When the paste is undone
    notebook.undo()

    // Then only the pasted cell leaves; the settings keep their identity
    expect(idsOf(notebook.parts())).toEqual(["a"])
    expect(notebook.parts().settings.variables).toBe(variables)

    // When it is redone
    notebook.redo()

    // Then the cell returns without changing the variables
    expect(notebook.parts().settings.variables).toBe(variables)
  })

  it.each(
    Object.entries(CHANGES_AFTER_ADD).map(
      ([field, { to, undo }]) => [field, undo, to] as const,
    ),
  )("after %s changes, undo of the add %s", (field, undo, to) => {
    // Given an added cell, then a change to one of its fields
    const notebook = createNotebook(
      [cell("a", "SELECT 1"), cell("added", "")],
      {},
    )
    recordUndoEntry(BUFFER_ID, {
      change: "insert",
      placements: cellPlacementsOf(notebook.parts().cells, undefined, [
        "added",
      ]),
    })
    notebook.editWithoutHistory((current) => ({
      ...current,
      cells: current.cells.map((c) =>
        c.id === "added" ? { ...c, [field]: to } : c,
      ),
    }))

    // When the add is undone
    const step = notebook.undo()

    // Then a cell holding the user's work stays as it is, and the add leaves
    // the history so the next undo reaches the change before it
    if (undo === "keeps the cell") {
      expect(step).toEqual({ kind: "stale" })
      expect(notebook.parts().cells[1]).toMatchObject({
        id: "added",
        [field]: to,
      })
      expect(peekUndoEntry(BUFFER_ID)).toBeUndefined()
      expect(peekRedoEntry(BUFFER_ID)).toBeUndefined()
    } else {
      expect(step).toEqual({ kind: "removed", cellIds: ["added"] })
      expect(idsOf(notebook.parts())).toEqual(["a"])
    }
  })

  it("undoes the add of a chart after the notebook clears its first-draw and pane flags", () => {
    // Given a chart added waiting for its first frame, with a reserved pane
    const notebook = createNotebook(
      [
        cell("a", "SELECT 1"),
        cell("added", "SELECT 2", {
          mode: "draw",
          deferInitialDraw: true,
          reserveResultPane: true,
        }),
      ],
      {},
    )
    recordUndoEntry(BUFFER_ID, {
      change: "insert",
      placements: cellPlacementsOf(notebook.parts().cells, undefined, [
        "added",
      ]),
    })

    // When the first draw and the result sizing clear both flags
    notebook.editWithoutHistory((current) => ({
      ...current,
      cells: current.cells.map((c) => {
        if (c.id !== "added") return c
        const { deferInitialDraw: _draw, reserveResultPane: _pane, ...rest } = c
        return rest
      }),
    }))

    // Then undo of the add still removes the cell
    expect(notebook.undo()).toEqual({ kind: "removed", cellIds: ["added"] })
    expect(idsOf(notebook.parts())).toEqual(["a"])
  })

  it.each(
    Object.values(EARLIER_CHANGES).flatMap((changes) =>
      changes.flatMap((change) =>
        ADDED_CELLS.map(
          ([added, add]) => [change.name, added, change, add] as const,
        ),
      ),
    ),
  )(
    "undoes a %s around a later %s typed into",
    (_change, _added, { settings, make }, add) => {
      // Given a change, then a cell added and typed into
      const notebook = createNotebook(
        [
          cell("a", "SELECT 'a'"),
          cell("b", "SELECT 'b'"),
          cell("c", "SELECT 'c'"),
        ],
        settings,
      )
      const beforeChange = documentWithout(notebook.parts(), "added")
      make(notebook)
      const afterChange = documentWithout(notebook.parts(), "added")
      notebook.addCells(add)
      notebook.editWithoutHistory(
        (current) =>
          updateCellTransition(current, BUFFER_ID, "added", { value: TYPED })
            .parts,
      )
      const added = placeOf(notebook.parts(), "added")
      expect(added.value).toBe(TYPED)

      // When the user clicks Undo
      const skipped = notebook.undo()

      // Then the typed cell stays as it is
      expect(skipped).toEqual({ kind: "stale" })
      expect(placeOf(notebook.parts(), "added")).toEqual(added)

      // When the user clicks Undo again
      notebook.undo()

      // Then the change is undone, and the typed cell keeps its SQL, its
      // place and its grid item
      expect(documentWithout(notebook.parts(), "added")).toEqual(beforeChange)
      expect(placeOf(notebook.parts(), "added")).toEqual(added)

      // When the user clicks Redo
      notebook.redo()

      // Then the change is made again around the typed cell
      expect(documentWithout(notebook.parts(), "added")).toEqual(afterChange)
      expect(placeOf(notebook.parts(), "added")).toEqual(added)
    },
  )

  it("undoes a drag of a cell the saved layout had no item for", () => {
    // Given "n" added in list mode, so the saved grid layout has no item for
    // it, then dragged to the top right
    const saved: CellLayoutItem[] = [
      { i: "a", x: 0, y: 0, w: 6, h: 30 },
      { i: "b", x: 6, y: 0, w: 6, h: 30 },
    ]
    const notebook = createNotebook(
      [cell("a", "SELECT 1"), cell("b", "SELECT 2"), cell("n", "SELECT 3")],
      { layoutMode: "grid", layout: saved },
    )
    notebook.arrangeCells(
      ["n"],
      withLayout([
        { i: "a", x: 0, y: 30, w: 6, h: 30 },
        { i: "b", x: 6, y: 30, w: 6, h: 30 },
        { i: "n", x: 6, y: 0, w: 6, h: 30 },
      ]),
    )

    // When the drag is undone
    notebook.undo()

    // Then the saved layout is as before, so "n" goes back below the others
    expect(notebook.parts().settings.layout).toEqual(saved)
  })

  it("drops a change that no longer fits the notebook", () => {
    // Given an add whose cell was later removed outside the history
    const notebook = createNotebook(
      [cell("a", "SELECT 1"), cell("added", "")],
      {},
    )
    recordUndoEntry(BUFFER_ID, {
      change: "insert",
      placements: cellPlacementsOf(notebook.parts().cells, undefined, [
        "added",
      ]),
    })
    notebook.removeWithoutHistory("added")

    // When the add is undone
    const step = notebook.undo()

    // Then nothing changes and the entry is gone
    expect(step).toEqual({ kind: "stale" })
    expect(idsOf(notebook.parts())).toEqual(["a"])
    expect(peekUndoEntry(BUFFER_ID)).toBeUndefined()
  })

  it("undoes arrow-key moves of one cell as one step", () => {
    // Given cell "a" moved down twice in quick succession
    const notebook = createNotebook(
      [cell("a", "SELECT 1"), cell("b", "SELECT 2"), cell("c", "SELECT 3")],
      {},
    )
    const moveDown = (current: ViewParts) =>
      moveCellDownTransition(current, BUFFER_ID, "a").parts
    notebook.arrangeCells(["a"], moveDown, { mergeKey: "move:a" })
    notebook.arrangeCells(["a"], moveDown, { mergeKey: "move:a" })
    expect(idsOf(notebook.parts())).toEqual(["b", "c", "a"])

    // When the moves are undone
    const step = notebook.undo()

    // Then one step puts "a" back on top, and redo moves it down again
    expect(step).toMatchObject({ kind: "arranged", cellIds: ["a"] })
    expect(idsOf(notebook.parts())).toEqual(["a", "b", "c"])
    notebook.redo()
    expect(idsOf(notebook.parts())).toEqual(["b", "c", "a"])
  })

  it("undoes a resize without touching sizes it did not change", () => {
    // Given a result pane resized, then the editor grown by typing
    const notebook = createNotebook(
      [cell("a", "SELECT 1", { topHeight: 72, bottomHeight: 200 })],
      {},
    )
    const withSizes =
      (sizes: Partial<NotebookCell>) => (current: ViewParts) => ({
        ...current,
        cells: [{ ...current.cells[0], ...sizes }],
      })
    notebook.arrangeCells(
      ["a"],
      withSizes({ bottomHeight: 400, bottomResized: true }),
    )
    notebook.editWithoutHistory(withSizes({ topHeight: 120 }))

    // When the resize is undone
    notebook.undo()

    // Then the result pane is back, and the editor keeps its new height
    expect(notebook.parts().cells[0]).toMatchObject({
      topHeight: 120,
      bottomHeight: 200,
      bottomResized: undefined,
    })
  })

  it("undoes a drag that wrote the store before it ended to its start", () => {
    // Given an editor drag that wrote a height mid-drag, then ended
    const original = cell("a", "SELECT 1", { topHeight: 72 })
    const notebook = createNotebook([original], {})
    const withSizes =
      (sizes: Partial<NotebookCell>) => (current: ViewParts) => ({
        ...current,
        cells: [{ ...current.cells[0], ...sizes }],
      })
    notebook.editWithoutHistory(withSizes({ topHeight: 300, topResized: true }))
    notebook.arrangeCells(["a"], withSizes({ topHeight: 320 }), {
      startCells: [original],
    })

    // When the drag is undone
    notebook.undo()

    // Then the editor is back to its height from before the drag
    expect(notebook.parts().cells[0]).toMatchObject({
      topHeight: 72,
      topResized: undefined,
    })
  })

  it("drops a move when the cells changed outside the history", () => {
    // Given a move, then a cell removed outside the history
    const notebook = createNotebook(
      [cell("a", "SELECT 1"), cell("b", "SELECT 2"), cell("c", "SELECT 3")],
      {},
    )
    notebook.arrangeCells(
      ["a"],
      (current) => moveCellDownTransition(current, BUFFER_ID, "a").parts,
    )
    notebook.removeWithoutHistory("c")

    // When the move is undone
    const step = notebook.undo()

    // Then the order is left alone and the entry is gone
    expect(step).toEqual({ kind: "stale" })
    expect(idsOf(notebook.parts())).toEqual(["b", "a"])
    expect(peekUndoEntry(BUFFER_ID)).toBeUndefined()
  })
})
