import "../../../src/test/stubBrowserGlobals"
import { beforeEach, describe, expect, it } from "vitest"

import { db } from "../../../src/store/db"
import type {
  NotebookCell,
  SingleQueryResult,
} from "../../../src/store/notebook"
import {
  loadSnapshotCellIds,
  pruneToRecentNotebooks,
  saveCellSnapshot,
} from "../../../src/store/notebookResults"
import {
  GLOBAL_OPTIONS_OWNER,
  loadStoredOptions,
  notebookOptionsOwner,
  saveStoredOptions,
} from "../../../src/store/notebookOptions"
import {
  listNotebookCellLayoutIds,
  saveNotebookColumnLayout,
} from "../../../src/scenes/Editor/Notebook/notebookColumnLayoutStore"
import { deleteOrphanCellResults } from "../../../src/scenes/Editor/Notebook/orphanCellResults"
import {
  __resetNotebookUndoHistoryForTests,
  recordUndoEntry,
} from "../../../src/scenes/Editor/Notebook/undo/notebookUndoHistory"

// A deleted cell keeps its stored rows and column layout for undo while the
// page lives. The page load that drops the undo history drops them too.

const cell = (id: string): NotebookCell => ({
  id,
  position: 0,
  value: `SELECT '${id}'`,
})

const rows: SingleQueryResult[] = [
  {
    type: "dql",
    query: "SELECT 1",
    columns: [{ name: "x", type: "INT" }],
    dataset: [[42]],
    count: 1,
    fetchedAt: 500,
  } as SingleQueryResult,
]

// A notebook saved with these cells, whose cells in `stored` have stored
// rows and a column layout.
const seedNotebook = async (cells: string[], stored: string[]) => {
  const bufferId = await db.buffers.add({
    label: "nb",
    value: "",
    position: 0,
    notebookViewState: { cells: cells.map(cell) },
  })
  for (const cellId of stored) {
    await saveCellSnapshot({ bufferId, cellId, results: rows, savedAt: 9000 })
    saveNotebookColumnLayout(bufferId, cellId, "q:select", {
      columnSizing: { col_0: 100 },
    })
  }
  return bufferId
}

beforeEach(async () => {
  __resetNotebookUndoHistoryForTests()
  localStorage.clear()
  await db.buffers.clear()
  await db.notebook_globals.clear()
  await db.notebook_results.clear()
  await db.notebook_options.clear()
})

describe("deleteOrphanCellResults", () => {
  it("deletes the stored rows and column layout of a cell deleted before the page loaded", async () => {
    // Given notebook x saved without cell b, whose rows and layout remain,
    // and notebook y with its cell c
    const x = await seedNotebook(["a"], ["a", "b"])
    const y = await seedNotebook(["c"], ["c"])

    // When the page loads
    await deleteOrphanCellResults()

    // Then only cell b's rows and layout are gone
    expect(await loadSnapshotCellIds(x)).toEqual(["a"])
    expect(listNotebookCellLayoutIds(x)).toEqual(["a"])
    expect(await loadSnapshotCellIds(y)).toEqual(["c"])
    expect(listNotebookCellLayoutIds(y)).toEqual(["c"])
  })

  it("leaves no notebook to prune ahead of ten others with stored rows", async () => {
    // Given notebook x whose only stored rows are those of deleted cell b,
    // and ten older notebooks with stored rows
    const x = await seedNotebook(["a"], ["b"])
    const others: number[] = []
    for (let i = 0; i < 10; i++) {
      // Pruning drops the rows of a notebook tab that no longer exists, so
      // each of the ten is a saved notebook.
      const bufferId = await db.buffers.add({
        label: `nb ${i}`,
        value: "",
        position: i + 1,
        notebookViewState: { cells: [cell("c")] },
      })
      others.push(bufferId)
      await saveCellSnapshot({
        bufferId,
        cellId: "c",
        results: rows,
        savedAt: 1000 + i,
      })
    }

    // When the page loads, and the stored rows are pruned to ten notebooks
    await deleteOrphanCellResults()
    await pruneToRecentNotebooks()

    // Then x has no rows, and each of the ten keeps its own
    expect(await loadSnapshotCellIds(x)).toEqual([])
    for (const bufferId of others) {
      expect(await loadSnapshotCellIds(bufferId)).toEqual(["c"])
    }
  })

  it("keeps the rows and layout of a deleted cell the undo history can bring back", async () => {
    // Given cell b deleted in this page, so its delete is on the undo history
    const x = await seedNotebook(["a"], ["a", "b"])
    recordUndoEntry(x, {
      change: "remove",
      placements: [{ cell: cell("b"), index: 1, afterCellId: "a" }],
    })

    // When the sweep runs again, e.g. the console remounts
    await deleteOrphanCellResults()

    // Then an undo of the delete still finds b's rows and layout
    expect(await loadSnapshotCellIds(x)).toEqual(["a", "b"])
    expect(listNotebookCellLayoutIds(x)).toEqual(["a", "b"])
  })

  it("sweeps stored variable options of deleted notebooks and undeclared variables while keeping declared query lists", async () => {
    // Given a live notebook with one query list and one expression, globals with
    // one query list, plus orphan rows for deleted notebooks and undeclared variables
    const liveId = await db.buffers.add({
      label: "nb",
      value: "",
      position: 0,
      notebookViewState: {
        cells: [cell("a")],
        settings: {
          variables: [
            {
              name: "sym",
              kind: "list",
              source: { type: "query", query: "SELECT s FROM t" },
              sort: "none",
              multi: false,
              includeAll: true,
              all: { mode: "list" },
              selected: "all",
            },
            { name: "fixed", kind: "expression", value: "1" },
          ],
        },
      },
    })
    await db.notebook_globals.put({
      id: "globals",
      revision: 1,
      variables: [
        {
          name: "venue",
          kind: "list",
          source: { type: "query", query: "SELECT v FROM t" },
          sort: "none",
          multi: false,
          includeAll: true,
          all: { mode: "list" },
          selected: "all",
        },
      ],
    })
    const deletedOwner = notebookOptionsOwner(liveId + 100)
    const optionRow = (owner: string, name: string) => ({
      owner,
      name,
      options: [{ value: "'LSE'", label: "LSE" }],
      fetchedAt: 1,
    })
    await saveStoredOptions(optionRow(notebookOptionsOwner(liveId), "sym"))
    await saveStoredOptions(optionRow(notebookOptionsOwner(liveId), "removed"))
    await saveStoredOptions(optionRow(notebookOptionsOwner(liveId), "fixed"))
    await saveStoredOptions(optionRow(deletedOwner, "sym"))
    await saveStoredOptions(optionRow(GLOBAL_OPTIONS_OWNER, "venue"))
    await saveStoredOptions(optionRow(GLOBAL_OPTIONS_OWNER, "removed_global"))

    // When the orphan sweep runs
    await deleteOrphanCellResults()

    // Then only declared query-list option rows remain
    expect(
      (await loadStoredOptions(notebookOptionsOwner(liveId))).map(
        (r) => r.name,
      ),
    ).toEqual(["sym"])
    expect(await loadStoredOptions(deletedOwner)).toEqual([])
    expect(
      (await loadStoredOptions(GLOBAL_OPTIONS_OWNER)).map((r) => r.name),
    ).toEqual(["venue"])
  })
})
