import "../../test/stubBrowserGlobals"
import { beforeEach, describe, expect, it } from "vitest"
import type { NotebookCell, NotebookSettings } from "../../store/notebook"
import { db } from "../../store/db"
import {
  __resetNotebookUndoHistoryForTests,
  peekUndoEntry,
  recordUndoEntry,
} from "../../scenes/Editor/Notebook/undo/notebookUndoHistory"
import {
  __resetNotebookControllerForTests,
  __resetNotebookDexieControllerForTests,
} from "./notebookController"
import { __resetNotebookBufferQueuesForTests } from "./notebookBufferQueue"
import { appendCellToNotebook } from "./appendCellToNotebook"

// A notebook that is not open takes the append on the passive route, which
// records it for undo in its commit. NotebookProvider.undo.test.tsx covers
// the open notebook.
const BUFFER_ID = 7

const cell = (id: string): NotebookCell => ({
  id,
  position: 0,
  value: `SELECT '${id}'`,
})

const storeNotebook = (cells: NotebookCell[], settings?: NotebookSettings) =>
  db.buffers.put({
    id: BUFFER_ID,
    label: "Notebook",
    value: "",
    position: 0,
    notebookViewState: { cells, settings },
  })

const storedCellIds = async () =>
  (await db.buffers.get(BUFFER_ID))?.notebookViewState?.cells.map((c) => c.id)

beforeEach(async () => {
  __resetNotebookUndoHistoryForTests()
  __resetNotebookControllerForTests()
  __resetNotebookDexieControllerForTests()
  __resetNotebookBufferQueuesForTests()
  await db.buffers.clear()
})

describe("appendCellToNotebook", () => {
  it("puts the appended cell on top of the undo history", async () => {
    // Given a notebook whose last user change was a move
    await storeNotebook([cell("a"), cell("b")])
    recordUndoEntry(BUFFER_ID, {
      change: "arrange",
      cellIds: ["a"],
      before: { order: ["a", "b"] },
      after: { order: ["b", "a"] },
    })

    // When a query is added from the Query Picker or the Schema panel
    const cellId = await appendCellToNotebook(BUFFER_ID, "SELECT 42")

    // Then the cell lands at the end, and undo takes it away before the move
    expect(await storedCellIds()).toEqual(["a", "b", cellId])
    const entry = peekUndoEntry(BUFFER_ID)
    expect(entry?.change).toBe("insert")
    const placements = entry?.change === "insert" ? entry.placements : []
    expect(placements).toHaveLength(1)
    expect(placements[0]).toMatchObject({ index: 2, afterCellId: "b" })
    expect(placements[0].cell).toMatchObject({ id: cellId, value: "SELECT 42" })
  })

  it("records the grid position, so redo puts the cell back in place", async () => {
    // Given a grid notebook
    await storeNotebook([cell("a")], {
      layoutMode: "grid",
      layout: [{ i: "a", x: 0, y: 0, w: 12, h: 10 }],
    })

    // When a query is appended
    const cellId = await appendCellToNotebook(BUFFER_ID, "SELECT 1")

    // Then the undo entry carries the new cell's grid item
    const entry = peekUndoEntry(BUFFER_ID)
    expect(entry?.change).toBe("insert")
    expect(
      entry?.change === "insert" ? entry.placements[0].layoutItem?.i : null,
    ).toBe(cellId)
  })
})
