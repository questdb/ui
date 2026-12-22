import "../../test/stubBrowserGlobals"
import { beforeEach, describe, expect, it } from "vitest"
import type { NotebookCell, NotebookSettings } from "../../store/notebook"
import { db } from "../../store/db"
import {
  __resetNotebookUndoHistoryForTests,
  peekUndoEntry,
  recordUndoEntry,
  subscribeUndoHistory,
} from "../../scenes/Editor/Notebook/undo/notebookUndoHistory"
import type { ViewParts } from "./notebookDexieView"
import {
  __resetNotebookControllerForTests,
  __resetNotebookDexieControllerForTests,
  registerController,
  type NotebookTransitionResult,
} from "./notebookController"
import { __resetNotebookBufferQueuesForTests } from "./notebookBufferQueue"
import { onAgentEdit } from "./agentActivity"
import { appendCellToNotebook } from "./appendCellToNotebook"

// A notebook that is not open takes the append on the passive route, which
// records it for undo in its commit. NotebookProvider.undo.test.tsx covers
// the open notebook.
const PASSIVE_BUFFER_ID = 7

const cell = (id: string): NotebookCell => ({
  id,
  position: 0,
  value: `SELECT '${id}'`,
})

const storeNotebook = (cells: NotebookCell[], settings?: NotebookSettings) =>
  db.buffers.put({
    id: PASSIVE_BUFFER_ID,
    label: "Notebook",
    value: "",
    position: 0,
    notebookViewState: { cells, settings },
  })

const storedCellIds = async () =>
  (await db.buffers.get(PASSIVE_BUFFER_ID))?.notebookViewState?.cells.map(
    (c) => c.id,
  )

describe("appendCellToNotebook in a notebook that is not open", () => {
  beforeEach(async () => {
    __resetNotebookUndoHistoryForTests()
    __resetNotebookControllerForTests()
    __resetNotebookDexieControllerForTests()
    __resetNotebookBufferQueuesForTests()
    await db.buffers.clear()
  })

  it("puts the appended cell on top of the undo history", async () => {
    // Given a notebook whose last user change was a move
    await storeNotebook([cell("a"), cell("b")])
    recordUndoEntry(PASSIVE_BUFFER_ID, {
      change: "arrange",
      cellIds: ["a"],
      before: { order: ["a", "b"] },
      after: { order: ["b", "a"] },
    })

    // When a query is added from the Query Picker or the Schema panel
    const cellId = await appendCellToNotebook(PASSIVE_BUFFER_ID, "SELECT 42")

    // Then the cell lands at the end, and undo takes it away before the move
    expect(await storedCellIds()).toEqual(["a", "b", cellId])
    const entry = peekUndoEntry(PASSIVE_BUFFER_ID)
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
    const cellId = await appendCellToNotebook(PASSIVE_BUFFER_ID, "SELECT 1")

    // Then the undo entry carries the new cell's grid item
    const entry = peekUndoEntry(PASSIVE_BUFFER_ID)
    expect(entry?.change).toBe("insert")
    expect(
      entry?.change === "insert" ? entry.placements[0].layoutItem?.i : null,
    ).toBe(cellId)
  })

  it("records exactly one undo entry and reports no agent edit", async () => {
    // Given a notebook that is not open, and a listener for agent edits
    await storeNotebook([cell("a")])
    const agentEdits: unknown[] = []
    const stopAgentEdits = onAgentEdit((edit) => agentEdits.push(edit))
    let historyChanges = 0
    const stopHistory = subscribeUndoHistory(PASSIVE_BUFFER_ID, () => {
      historyChanges += 1
    })

    // When the user adds a query to it
    const cellId = await appendCellToNotebook(PASSIVE_BUFFER_ID, "SELECT 2")
    stopAgentEdits()
    stopHistory()

    // Then the append is the user's: one insert entry, no agent change
    const entry = peekUndoEntry(PASSIVE_BUFFER_ID)
    expect(entry?.change).toBe("insert")
    expect(
      entry?.change === "insert" ? entry.placements.map((p) => p.cell.id) : [],
    ).toEqual([cellId])
    expect(historyChanges).toBe(1)
    expect(agentEdits).toEqual([])
  })
})

const LIVE_BUFFER_ID = 4

const unused = () => Promise.reject(new Error("not used by an append"))

const handedOptions: unknown[] = []

// Registers a mounted notebook showing `parts`. Its controller records each
// transition result exactly as the provider's commit would receive it.
const mountNotebook = (
  parts: ViewParts,
): NotebookTransitionResult<unknown>[] => {
  const handed: NotebookTransitionResult<unknown>[] = []
  registerController({
    bufferId: LIVE_BUFFER_ID,
    kind: "live",
    mutate: (transition, options) => {
      const out = transition(parts)
      handed.push(out)
      handedOptions.push(options)
      return Promise.resolve(out.result)
    },
    mutateWithResultStatus: unused,
    readView: unused,
    runCell: unused,
    syncVariableOptions: unused,
    waitForVariableOptions: unused,
  })
  return handed
}

describe("appendCellToNotebook in an open notebook", () => {
  beforeEach(() => {
    __resetNotebookControllerForTests()
    handedOptions.length = 0
  })

  it("hands the controller only the appended cell, its grid seat, its id and its undo insertion", async () => {
    // Given a mounted grid notebook with one half-width cell four rows tall
    const existing: NotebookCell = {
      id: "a",
      position: 0,
      value: "SELECT 1",
    }
    const handed = mountNotebook({
      cells: [existing],
      settings: {
        layoutMode: "grid",
        layout: [{ i: "a", x: 0, y: 0, w: 6, h: 4 }],
      },
      maximizedCellId: null,
      focusedCellId: null,
      notebookMode: "preview",
      fullscreen: true,
    })

    // When a named result-only cell is appended to it
    const cellId = await appendCellToNotebook(LIVE_BUFFER_ID, "trades", {
      id: "new",
      name: "trades",
      autoRefresh: false,
      paneView: "result",
    })

    // Then the transition reports the new cell last, full width below the
    // existing one, with its id and the user's undo insertion, and no effect
    // beyond those the commit applies
    expect(cellId).toBe("new")
    expect(handed).toEqual([
      {
        parts: {
          cells: [
            existing,
            expect.objectContaining({
              id: "new",
              position: 1,
              value: "trades",
              name: "trades",
              autoRefresh: false,
              paneView: "result",
            }),
          ],
          settings: {
            layoutMode: "grid",
            layout: [
              { i: "a", x: 0, y: 0, w: 6, h: 4 },
              { i: "new", x: 0, y: 4, w: 12, h: 1 },
            ],
          },
          maximizedCellId: null,
          focusedCellId: null,
          notebookMode: "preview",
          fullscreen: true,
        },
        result: "new",
        touchedCellId: "new",
        undoInsertCellId: "new",
      },
    ])
    expect(handedOptions).toEqual([{ initiator: "user" }])
  })
})
