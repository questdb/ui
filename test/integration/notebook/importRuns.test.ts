// @vitest-environment jsdom
import "../../../src/test/stubBrowserGlobals"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { runCellsAutomatically } from "../../../src/providers/EditorProvider/notebookOpeners"
import { createListVariable } from "../../../src/scenes/Editor/Notebook/variables/variableDrafts"
import { createImportValidateFor } from "../../../src/utils/notebooks/importRunValidation"
import { db } from "../../../src/store/db"
import { BufferType, type Buffer } from "../../../src/store/buffers"
import type { ListVariable, NotebookCell } from "../../../src/store/notebook"
import {
  MAX_PERSISTED_PASSIVE_NOTEBOOKS,
  pinNotebookSnapshots,
  pruneToRecentNotebooks,
} from "../../../src/store/notebookResults"
import { IMPORT_CHECK_TIMEOUT_MS } from "../../../src/utils/notebooks/importRunPlan"
import type { Client } from "../../../src/utils/questdb/client"
import {
  requestImportedNotebookRuns,
  runImportRunRequest,
  type RunImportedCells,
} from "../../../src/utils/notebooks/importRunRequests"
import {
  __resetAgentActivityForTests,
  onAgentEdit,
  type AgentEdit,
} from "../../../src/utils/notebooks/agentActivity"
import {
  __resetNotebookAIBridgeForTests,
  getAgentQuest,
} from "../../../src/utils/notebooks/notebookAIBridge"
import {
  __resetNotebookControllerForTests,
  __resetNotebookDexieControllerForTests,
} from "../../../src/utils/notebooks/notebookController"
import { __resetNotebookBufferQueuesForTests } from "../../../src/utils/notebooks/notebookBufferQueue"
import { clearStatementClassCache } from "../../../src/utils/tools/permissions"
import {
  answerQueries,
  dqlValidation,
  holdQueries,
  mountNotebook,
  sqlCell,
  USER_AUTO_RUN,
} from "./support/autoRunHarness"

const toast = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  info: vi.fn(),
}))
vi.mock("../../../src/components/Toast", () => ({ toast }))

// What the import's requests are stored under, as an earlier session left
// them for this one.
const STORED_REQUESTS_KEY = "notebook.importRuns"

// /sql/validate: a SELECT is read-only, anything else writes.
const validateSql = (sql: string) =>
  /^\s*select/i.test(sql) ? dqlValidation : { queryType: "INSERT" }

// /sql/validate with the `variables` parameter: a statement that reads a
// variable the parameter does not declare fails at that variable, as the
// server reports it; any other is checked as by validateSql.
const validateWithVariables = (sql: string, variables?: string) => {
  const declared = new Set(
    // A variable's own check declares it in the statement.
    Array.from(
      `${variables ?? ""} ${sql}`.matchAll(/@(\w+)\s*:=/g),
      ([, name]) => name,
    ),
  )
  const undeclared = Array.from(sql.matchAll(/@(\w+)/g)).find(
    ([, name]) => !declared.has(name),
  )
  return undeclared
    ? {
        query: sql,
        position: undeclared.index,
        error: `Invalid column: ${undeclared[0]}`,
      }
    : validateSql(sql)
}

const dqlRows = (query: string) => ({
  type: "dql" as const,
  query,
  columns: [],
  dataset: [],
  count: 1,
})

// The user's own notebooks, each with one cell showing its saved result.
// `savedAt` grows with the id: notebook 1 is the least recently used.
const MINE_FIRST_ID = 1
const mineId = (index: number) => MINE_FIRST_ID + index
const seedMine = async (count: number) => {
  for (let index = 0; index < count; index++) {
    const id = mineId(index)
    await db.buffers.put({
      id,
      label: `Mine ${id}`,
      value: "",
      position: index,
      notebookViewState: {
        cells: [
          {
            id: `mine${id}`,
            position: 0,
            value: `SELECT ${id}`,
            lastRunStatus: "success",
          },
        ],
      },
    })
    // A record as an earlier version wrote it: no active statement key, no
    // refresh errors.
    await db.notebook_results.put({
      bufferId: id,
      cellId: `mine${id}`,
      results: [dqlRows(`SELECT ${id}`)],
      savedAt: 1000 + id,
    })
  }
}

// An imported notebook as the import leaves it: the export's run markers are
// dropped. In the export, "read" (read-only) and "write" were showing a
// result; "never" had not run.
const IMPORTED_FIRST_ID = 101
const importedId = (index: number) => IMPORTED_FIRST_ID + index
const readSql = (id: number) => `SELECT ${id} AS imported`
const importedCells = (id: number): NotebookCell[] => [
  { id: `read${id}`, position: 0, value: readSql(id) },
  { id: `write${id}`, position: 1, value: `INSERT INTO t VALUES (${id})` },
  { id: `never${id}`, position: 2, value: "SELECT 0" },
]
const importedTab = (id: number, tab: Partial<Buffer> = {}): Buffer => ({
  id,
  label: `Imported ${id}`,
  value: "",
  position: 50 + id,
  notebookViewState: { cells: importedCells(id) },
  ...tab,
})
const showingResults = (id: number) => [`read${id}`, `write${id}`]

const addImportedTabs = async (tabs: Buffer[]) => {
  await db.buffers.bulkPut(tabs)
  return tabs
}

// The import's step after the tabs are stored, as the tab import calls it,
// with the console's runner. Every run it starts is awaited by `settled`.
const importTabs = (
  addedTabs: Buffer[],
  server: ReturnType<typeof answerQueries>,
  candidatesOf: (tab: Buffer) => string[] | undefined = (tab) =>
    showingResults(tab.id as number),
) => {
  const started: Array<Promise<void>> = []
  const run: RunImportedCells = (bufferId, cellIds) => {
    const running = runCellsAutomatically(bufferId, cellIds)
    started.push(running)
    return running
  }
  const requesting = requestImportedNotebookRuns(addedTabs, {
    candidatesOf,
    validateFor: createImportValidateFor(server.quest),
    run,
  })
  return {
    settled: async () => {
      await requesting
      await Promise.all(started)
      // Any later prune (the next notebook mount does one) applies the
      // budget to what the import left.
      await pruneToRecentNotebooks()
    },
  }
}

const savedResults = async () =>
  (await db.notebook_results.toCollection().primaryKeys())
    .map(([bufferId, cellId]) => `${bufferId}/${cellId}`)
    .sort()

const runMarkers = async (bufferId: number) =>
  Object.fromEntries(
    ((await db.buffers.get(bufferId))?.notebookViewState?.cells ?? []).map(
      (cell) => [cell.id, cell.lastRunStatus ?? "none"],
    ),
  )

// Notebooks the user opens in a case, and pins it holds, left after it.
const openNotebooks: Array<{ leave: () => void }> = []

// The user opens the notebook: it mounts, holds its saved results, and the
// open notebook runs what the import asked for, as NotebookProvider does.
const openNotebook = async (bufferId: number) => {
  const unpin = pinNotebookSnapshots(bufferId)
  const mounted = await mountNotebook(undefined, { bufferId })
  const notebook = {
    ...mounted,
    runs: runImportRunRequest(bufferId, runCellsAutomatically),
    leave: () => {
      mounted.leave()
      unpin()
    },
  }
  openNotebooks.push(notebook)
  return notebook
}

// The server answers every query the open notebook sends, until the runs
// its open started have finished.
const finishRuns = async (
  notebook: Awaited<ReturnType<typeof openNotebook>>,
) => {
  let finished = false
  void notebook.runs.finally(() => {
    finished = true
  })
  let answered = 0
  await vi.waitFor(() => {
    const sent = notebook.executeSingle.mock.calls
    for (; answered < sent.length; answered++) {
      notebook.answer(answered, sent[answered][0])
    }
    expect(finished).toBe(true)
  })
  await notebook.runs
}

const storedRequests = () =>
  JSON.parse(localStorage.getItem(STORED_REQUESTS_KEY) ?? "{}") as unknown

const recordAgentEdits = () => {
  const edits: AgentEdit[] = []
  onAgentEdit((edit) => edits.push(edit))
  return edits
}

beforeEach(async () => {
  __resetNotebookControllerForTests()
  __resetNotebookAIBridgeForTests()
  __resetNotebookBufferQueuesForTests()
  __resetNotebookDexieControllerForTests()
  __resetAgentActivityForTests()
  clearStatementClassCache()
  toast.error.mockReset()
  localStorage.clear()
  vi.spyOn(console, "error").mockImplementation(() => undefined)
  await db.buffers.clear()
  await db.notebook_results.clear()
})

afterEach(() => {
  for (const notebook of openNotebooks.splice(0)) notebook.leave()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// The user's notebooks with saved results when they import, around the
// budget of passive notebooks whose results are kept.
const EXISTING_RESULTS = [
  { existing: "no notebook with results", passive: 0, open: false },
  { existing: "5 notebooks, one of them open", passive: 4, open: true },
  {
    existing: "the budget of notebooks",
    passive: MAX_PERSISTED_PASSIVE_NOTEBOOKS,
    open: false,
  },
  {
    existing: "the budget of notebooks plus the open one",
    passive: MAX_PERSISTED_PASSIVE_NOTEBOOKS,
    open: true,
  },
]
// Imported notebooks with a read-only cell that was showing a result: none,
// one, the whole budget, more than it.
const IMPORT_SIZES = [0, 1, MAX_PERSISTED_PASSIVE_NOTEBOOKS, 12]

const budgetCases = EXISTING_RESULTS.flatMap((existing) =>
  IMPORT_SIZES.map((imported) => ({ ...existing, imported })),
)

describe("importing notebooks next to the user's saved results", () => {
  it.each(budgetCases)(
    "an import of $imported notebooks over $existing keeps every saved result and runs nothing until opened",
    async ({ passive, open, imported }) => {
      // Given the user's notebooks with saved results, one of them open
      const mine = passive + (open ? 1 : 0)
      await seedMine(mine)
      if (open) {
        openNotebooks.push({ leave: pinNotebookSnapshots(mineId(mine - 1)) })
      }
      const before = await savedResults()
      const server = answerQueries(validateSql)

      // When the import adds notebooks whose cells were showing results, and
      // everything it started has finished
      const tabs = await addImportedTabs(
        Array.from({ length: imported }, (_, index) =>
          importedTab(importedId(index)),
        ),
      )
      const importing = importTabs(tabs, server)
      await importing.settled()

      // Then no result of the user's is gone, nothing was sent to the server,
      // no imported cell is marked as having a result, and each imported
      // notebook's read-only cell waits for its first open, the write held
      expect(await savedResults()).toEqual(before)
      expect(server.sent).toEqual([])
      for (const tab of tabs) {
        expect(await runMarkers(tab.id as number)).toEqual({
          [`read${tab.id}`]: "none",
          [`write${tab.id}`]: "none",
          [`never${tab.id}`]: "none",
        })
      }
      expect(storedRequests()).toEqual(
        Object.fromEntries(tabs.map(({ id }) => [id, [`read${id}`]])),
      )
    },
  )

  it("runs each imported notebook's read-only cells the first time the user opens it, once", async () => {
    // Given the user's 5 notebooks with results, one open, and 12 imported
    // notebooks the import asked to run
    await seedMine(5)
    const unpinActive = pinNotebookSnapshots(mineId(4))
    const server = answerQueries(validateSql)
    const tabs = await addImportedTabs(
      Array.from({ length: 12 }, (_, index) => importedTab(importedId(index))),
    )
    await importTabs(tabs, server).settled()
    const agentEdits = recordAgentEdits()

    for (const tab of tabs) {
      const id = tab.id as number
      // When the user opens the notebook and its query returns
      const notebook = await openNotebook(id)
      await finishRuns(notebook)

      // Then the open notebook ran the read-only cell, as the console's
      // automatic run, and saved its result; the held and never-run cells
      // are left as imported
      expect(notebook.controllerRuns).toEqual([
        { cellId: `read${id}`, gate: USER_AUTO_RUN },
      ])
      expect(notebook.executeSingle.mock.calls.map(([sql]) => sql)).toEqual([
        readSql(id),
      ])
      expect(await savedResults()).toContain(`${id}/read${id}`)
      expect(await savedResults()).not.toContain(`${id}/write${id}`)
      notebook.leave()

      // And opening it again runs nothing more
      const again = await openNotebook(id)
      await again.runs
      expect(again.controllerRuns).toEqual([])
      again.leave()
    }
    expect(toast.error).not.toHaveBeenCalled()
    expect(agentEdits).toEqual([])
    unpinActive()
  })

  it("keeps the user's results when the import's runs fit beside them, opened one by one", async () => {
    // Given the user's 5 notebooks with results, one open, and an import of
    // 5 notebooks: together within the budget
    await seedMine(5)
    const unpinActive = pinNotebookSnapshots(mineId(4))
    const server = answerQueries(validateSql)
    const tabs = await addImportedTabs(
      Array.from({ length: 5 }, (_, index) => importedTab(importedId(index))),
    )
    await importTabs(tabs, server).settled()

    // When the user opens every imported notebook, and then a prune runs
    for (const tab of tabs) {
      const id = tab.id as number
      const notebook = await openNotebook(id)
      await finishRuns(notebook)
      notebook.leave()
    }
    await pruneToRecentNotebooks()

    // Then the user's results and the opened notebooks' results are all kept
    expect(await savedResults()).toEqual(
      [
        ...[1, 2, 3, 4, 5].map((id) => `${id}/mine${id}`),
        ...tabs.map(({ id }) => `${id}/read${id}`),
      ].sort(),
    )
    unpinActive()
  })
})

// Every kind of tab an export carries, open and closed: only an open
// notebook asks for runs. A new tab kind fails to compile until it has a row.
const TAB_KINDS = {
  [BufferType.NOTEBOOK]: { tab: {}, asksForRuns: true },
  [BufferType.SQL]: {
    tab: { notebookViewState: undefined, value: "SELECT 1" },
    asksForRuns: false,
  },
  [BufferType.METRICS]: {
    tab: {
      notebookViewState: undefined,
      metricsViewState: { dateFrom: "now-1h", dateTo: "now", metrics: [] },
    },
    asksForRuns: false,
  },
} satisfies Record<BufferType, { tab: Partial<Buffer>; asksForRuns: boolean }>

const tabKindCases = Object.entries(TAB_KINDS).flatMap(([kind, row]) => [
  { kind, closed: false, ...row },
  { kind, closed: true, ...row, asksForRuns: false },
])

describe("the tabs an import adds", () => {
  it.each(tabKindCases)(
    "a $kind tab (closed: $closed) asks for runs: $asksForRuns",
    async ({ tab, closed, asksForRuns }) => {
      // Given an imported tab of this kind, open or closed, whose export
      // showed results
      const server = answerQueries(validateSql)
      const id = importedId(0)
      const [added] = await addImportedTabs([
        importedTab(id, {
          ...tab,
          ...(closed ? { archived: true, archivedAt: 1 } : {}),
        }),
      ])

      // When the import finishes
      await importTabs([added], server).settled()

      // Then only an open notebook asks for its read-only cell to run, and
      // nothing ran
      expect(storedRequests()).toEqual(
        asksForRuns ? { [id]: [`read${id}`] } : {},
      )
      expect(server.sent).toEqual([])
    },
  )
})

// What happens to the notebook between the import and its first open.
const BEFORE_FIRST_OPEN: Array<{
  change: string
  apply: (id: number) => Promise<void>
  runs: (id: number) => string[]
}> = [
  {
    change: "nothing",
    apply: () => Promise.resolve(),
    runs: (id) => [`read${id}`],
  },
  {
    // The page's memory starts over; IndexedDB and localStorage stay.
    change: "the console was reloaded",
    apply: () => {
      __resetNotebookControllerForTests()
      __resetNotebookAIBridgeForTests()
      __resetNotebookBufferQueuesForTests()
      __resetNotebookDexieControllerForTests()
      return Promise.resolve()
    },
    runs: (id) => [`read${id}`],
  },
  {
    change: "an agent ran the read-only cell",
    apply: async (id) => {
      const cells = importedCells(id).map((cell) =>
        cell.id === `read${id}`
          ? { ...cell, lastRunStatus: "success" as const }
          : cell,
      )
      await db.buffers.put(importedTab(id, { notebookViewState: { cells } }))
    },
    runs: () => [],
  },
  {
    change: "the read-only cell was deleted",
    apply: async (id) => {
      const cells = importedCells(id).filter((c) => c.id !== `read${id}`)
      await db.buffers.put(importedTab(id, { notebookViewState: { cells } }))
    },
    runs: () => [],
  },
  {
    change: "the read-only cell became markdown",
    apply: async (id) => {
      const cells = importedCells(id).map((cell) =>
        cell.id === `read${id}` ? { ...cell, type: "markdown" as const } : cell,
      )
      await db.buffers.put(importedTab(id, { notebookViewState: { cells } }))
    },
    runs: () => [],
  },
  {
    change: "the read-only cell became a chart",
    apply: async (id) => {
      const cells = importedCells(id).map((cell) =>
        cell.id === `read${id}` ? { ...cell, mode: "draw" as const } : cell,
      )
      await db.buffers.put(importedTab(id, { notebookViewState: { cells } }))
    },
    runs: () => [],
  },
  {
    change: "the notebook was closed and restored",
    apply: async (id) => {
      await db.buffers.update(id, { archived: true, archivedAt: 1 })
      await db.buffers.update(id, { archived: false, archivedAt: undefined })
    },
    runs: (id) => [`read${id}`],
  },
]

describe("an imported notebook's first open", () => {
  it.each(BEFORE_FIRST_OPEN)(
    "after $change, runs the cells still waiting for their result",
    async ({ apply, runs }) => {
      // Given an imported notebook whose import asked for runs
      const server = answerQueries(validateSql)
      const id = importedId(0)
      await importTabs(
        await addImportedTabs([importedTab(id)]),
        server,
      ).settled()

      // When the notebook changes before the user opens it
      await apply(id)
      const notebook = await openNotebook(id)
      await finishRuns(notebook)

      // Then the open notebook runs only the cells still waiting
      expect(notebook.controllerRuns.map(({ cellId }) => cellId)).toEqual(
        runs(id),
      )
      expect(toast.error).not.toHaveBeenCalled()
    },
  )

  it("runs the cells of a notebook already open when the import's check of them ends", async () => {
    // Given an imported notebook the user opened while the import was still
    // checking its cells
    const server = answerQueries(validateSql)
    const id = importedId(0)
    const [tab] = await addImportedTabs([importedTab(id)])
    const notebook = await openNotebook(id)
    await notebook.runs

    // When the import's check ends
    const importing = importTabs([tab], server)
    await vi.waitFor(() =>
      expect(notebook.executeSingle).toHaveBeenCalledTimes(1),
    )
    notebook.answer(0, readSql(id))
    await importing.settled()

    // Then the open notebook ran the read-only cell at once and saved its
    // result, nothing is left to run, and a later open runs nothing more
    expect(notebook.controllerRuns).toEqual([
      { cellId: `read${id}`, gate: USER_AUTO_RUN },
    ])
    expect(await savedResults()).toContain(`${id}/read${id}`)
    expect(storedRequests()).toEqual({})
    notebook.leave()
    const again = await openNotebook(id)
    await again.runs
    expect(again.controllerRuns).toEqual([])
  })

  it("finishes the run in the background when the user leaves the notebook mid-run", async () => {
    // Given an imported notebook the user opened, its query on the server
    const server = answerQueries(validateSql)
    const id = importedId(0)
    await importTabs(await addImportedTabs([importedTab(id)]), server).settled()
    const notebook = await openNotebook(id)
    await vi.waitFor(() =>
      expect(notebook.executeSingle).toHaveBeenCalledTimes(1),
    )

    // When the user leaves before it returns
    notebook.leave()
    await notebook.runs

    // Then the cell is run once more in the background and keeps its result
    expect(server.sent).toEqual([readSql(id)])
    expect(await runMarkers(id)).toMatchObject({ [`read${id}`]: "success" })
    expect(await savedResults()).toContain(`${id}/read${id}`)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("shows the server's error in the cell when the run fails, and does not run it again on the next open", async () => {
    // Given an imported notebook the user opened, its query on the server
    const server = answerQueries(validateSql)
    const id = importedId(0)
    await importTabs(await addImportedTabs([importedTab(id)]), server).settled()
    const notebook = await openNotebook(id)
    await vi.waitFor(() =>
      expect(notebook.executeSingle).toHaveBeenCalledTimes(1),
    )

    // When the server fails the query, and the user opens the notebook
    // again later
    notebook.fail(0, readSql(id), "table does not exist [table=t]")
    await notebook.runs
    notebook.leave()
    const again = await openNotebook(id)
    await again.runs

    // Then the cell holds the error, saved, and the second open ran nothing
    expect(
      (await db.notebook_results.get([id, `read${id}`]))?.results,
    ).toMatchObject([
      { type: "error", error: "table does not exist [table=t]" },
    ])
    expect(again.controllerRuns).toEqual([])
    expect(server.sent).toEqual([])
  })

  it("asks for no run of a cell the import could not check", async () => {
    // Given a server whose check of the SQL fails
    const server = answerQueries(() => {
      throw new Error("offline")
    })
    const id = importedId(0)

    // When a notebook is imported
    const importing = importTabs(
      await addImportedTabs([importedTab(id)]),
      server,
    )
    await importing.settled()

    // Then nothing is requested or run
    expect(storedRequests()).toEqual({})
    expect(server.sent).toEqual([])
  })

  it("asks for the runs of the cells it could check when the server never answers the others", async () => {
    // Given a server that never answers the checks of one imported
    // notebook's SQL
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const answered = importedId(0)
    const unanswered = importedId(1)
    const unansweredChecks: string[] = []
    const server = answerQueries((sql) => {
      if (!sql.includes(String(unanswered))) return validateSql(sql)
      unansweredChecks.push(sql)
      return new Promise(() => undefined)
    })

    // When both notebooks are imported, and the checks' deadline passes
    const importing = importTabs(
      await addImportedTabs([importedTab(answered), importedTab(unanswered)]),
      server,
    )
    await vi.waitFor(() => expect(unansweredChecks).toHaveLength(2))
    await vi.advanceTimersByTimeAsync(IMPORT_CHECK_TIMEOUT_MS)
    await importing.settled()

    // Then the answered notebook's read-only cell runs on its first open,
    // the other notebook asks for nothing, and nothing ran
    expect(storedRequests()).toEqual({ [answered]: [`read${answered}`] })
    expect(server.sent).toEqual([])
  })

  it("drops the request of a notebook deleted before it was opened at the next import", async () => {
    // Given an imported notebook deleted before its first open
    const server = answerQueries(validateSql)
    const deleted = importedId(0)
    await importTabs(
      await addImportedTabs([importedTab(deleted)]),
      server,
    ).settled()
    await db.buffers.delete(deleted)

    // When another import stores its own request
    const kept = importedId(1)
    await importTabs(
      await addImportedTabs([importedTab(kept)]),
      server,
    ).settled()

    // Then only the existing notebook's request is kept
    expect(storedRequests()).toEqual({ [kept]: [`read${kept}`] })
  })
})

describe("an imported notebook with variables", () => {
  it.each(["SELECT 731 AS independent_grid", "SELECT @x AS independent_grid"])(
    "checks and runs %s on first open when another cell's list times out",
    async (grid) => {
      // Given an uncached list shared by two cells but not the grid
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      const check = vi.fn(validateSql)
      const pending = holdQueries(check)
      const id = importedId(0)
      const query = "SELECT DISTINCT symbol FROM trades"
      const symbols = createListVariable("symbols")
      symbols.source = { type: "query", query }
      const cells = [
        sqlCell("a", "SELECT @symbols AS a", 0),
        sqlCell("b", "SELECT @symbols AS b", 1),
        sqlCell("grid", grid, 2),
      ]
      const tab = importedTab(id, {
        notebookViewState: {
          cells,
          settings: {
            variables: [
              symbols,
              { name: "x", kind: "expression", value: "731" },
            ],
          },
        },
      })

      // When the list fetch outlasts the import's check
      const tabs = await addImportedTabs([tab])
      const planning = requestImportedNotebookRuns(tabs, {
        candidatesOf: () => cells.map(({ id }) => id),
        validateFor: createImportValidateFor(getAgentQuest()!),
        run: runCellsAutomatically,
      })
      await vi.waitFor(() => {
        expect(pending.map(({ sql }) => sql)).toEqual([query])
        expect(check).toHaveBeenCalledWith(grid)
      })
      await vi.advanceTimersByTimeAsync(IMPORT_CHECK_TIMEOUT_MS)
      pending[0].resolve(dqlRows(query))
      await planning
      vi.useRealTimers()

      // Then only the checked grid is queued and run
      expect(storedRequests()).toEqual({ [id]: ["grid"] })
      const notebook = await openNotebook(id)
      await finishRuns(notebook)
      expect(notebook.executeSingle.mock.calls.map(([sql]) => sql)).toEqual([
        grid,
      ])
    },
  )

  it("checks its cells with the notebook's variables, so it runs the SELECT reading them and holds the INSERT … SELECT", async () => {
    // Given a notebook with the variable @x whose SELECT and INSERT … SELECT
    // of @x were showing results in the export
    const server = answerQueries(validateWithVariables)
    const id = importedId(0)
    const tab = importedTab(id, {
      notebookViewState: {
        cells: [
          { id: `read${id}`, position: 0, value: "SELECT @x AS imported" },
          { id: `write${id}`, position: 1, value: "INSERT INTO t SELECT @x" },
        ],
        settings: {
          variables: [{ name: "x", kind: "expression", value: "1" }],
        },
      },
    })

    // When it is imported
    const importing = importTabs(await addImportedTabs([tab]), server)
    await importing.settled()

    // Then each check sent the notebook's variables, the SELECT waits for
    // the first open, the INSERT … SELECT is held, and nothing ran
    for (const sql of ["SELECT @x AS imported", "INSERT INTO t SELECT @x"]) {
      expect(server.validateQuery).toHaveBeenCalledWith(
        sql,
        expect.any(AbortSignal),
        "@x := 1",
      )
    }
    expect(storedRequests()).toEqual({ [id]: [`read${id}`] })
    expect(server.sent).toEqual([])

    // And when the user opens it, only the SELECT runs
    const notebook = await openNotebook(id)
    await finishRuns(notebook)
    expect(notebook.controllerRuns).toEqual([
      { cellId: `read${id}`, gate: USER_AUTO_RUN },
    ])
    expect(notebook.executeSingle.mock.calls.map(([sql]) => sql)).toEqual([
      "SELECT @x AS imported",
    ])
  })

  it("keeps a staggered peer alive on first timeout, aborts once all waiters time out, and lets queued cells retry", async () => {
    // Given an imported notebook filling the check queue with two query-backed lists:
    // @venues shared by initial cells (v0, v1) and queued cells (v2, v3),
    // and @symbols shared by an initial cell (a) and a staggered peer (b)
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const id = importedId(0)
    const venuesQuery = "SELECT DISTINCT venue FROM trades"
    const symbolsQuery = "SELECT DISTINCT symbol FROM trades"
    const venues = createListVariable("venues")
    venues.source = { type: "query", query: venuesQuery }
    const symbols = createListVariable("symbols")
    symbols.source = { type: "query", query: symbolsQuery }

    const pendingQueries: Array<{
      queryId: string
      sql: string
      resolve: (result: unknown) => void
      reject: (error: unknown) => void
    }> = []
    const abortedQueryIds: string[] = []
    const validatedWith = new Map<string, string | undefined>()
    let releaseQuickCell: (() => void) | undefined
    const quest = {
      queryRaw: (sql: string) => {
        const queryId = `q-${pendingQueries.length + 1}`
        let resolve!: (result: unknown) => void
        let reject!: (error: unknown) => void
        const promise = new Promise((res, rej) => {
          resolve = res
          reject = rej
        })
        pendingQueries.push({ queryId, sql, resolve, reject })
        return { promise, queryId }
      },
      validateQuery: (
        sql: string,
        signal?: AbortSignal,
        variables?: string,
      ) => {
        if (sql === "SELECT 1") {
          return new Promise((resolve, reject) => {
            releaseQuickCell = () => resolve(validateSql(sql))
            signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            )
          })
        }
        validatedWith.set(sql, variables)
        return Promise.resolve(validateWithVariables(sql, variables))
      },
      abort: (queryId: string) => {
        abortedQueryIds.push(queryId)
        pendingQueries
          .find((item) => item.queryId === queryId)
          ?.reject(new DOMException("Aborted", "AbortError"))
      },
    } as unknown as Client

    const cells = [
      sqlCell("v0", "SELECT @venues AS v0", 0),
      sqlCell("v1", "SELECT @venues AS v1", 1),
      sqlCell("u0", "SELECT 1", 2),
      sqlCell("a", "SELECT @symbols AS a", 3),
      sqlCell("b", "SELECT @symbols AS b", 4),
      sqlCell("v2", "SELECT @venues AS v2", 5),
      sqlCell("v3", "SELECT @venues AS v3", 6),
    ]
    const tab = importedTab(id, {
      notebookViewState: {
        cells,
        settings: { variables: [venues, symbols] },
      },
    })

    // When the first batch starts, u0 finishes at 5s so b joins a's @symbols fetch,
    // then the first batch times out at 10s while the backend recovers for subsequent answers
    const tabs = await addImportedTabs([tab])
    const validateFor = createImportValidateFor(quest)
    const planning = requestImportedNotebookRuns(tabs, {
      candidatesOf: () => cells.map(({ id }) => id),
      validateFor,
      run: runCellsAutomatically,
    })

    await vi.waitFor(() => {
      expect(pendingQueries).toHaveLength(2)
      expect(releaseQuickCell).toBeDefined()
    })
    const firstVenues = pendingQueries.find((item) => item.sql === venuesQuery)!
    const firstSymbols = pendingQueries.find(
      (item) => item.sql === symbolsQuery,
    )!
    expect(firstVenues).toBeDefined()
    expect(firstSymbols).toBeDefined()

    await vi.advanceTimersByTimeAsync(IMPORT_CHECK_TIMEOUT_MS / 2)
    releaseQuickCell!()
    await vi.advanceTimersByTimeAsync(0)
    expect(pendingQueries).toHaveLength(2)

    await vi.advanceTimersByTimeAsync(IMPORT_CHECK_TIMEOUT_MS / 2)

    // Then @venues#1 is aborted once both v0 and v1 time out, @symbols#1 stays alive
    // for staggered peer b, and queued v2 and v3 share one fresh @venues retry
    expect(abortedQueryIds).toEqual([firstVenues.queryId])
    const retryVenues = pendingQueries[2]
    expect(pendingQueries).toHaveLength(3)
    expect(retryVenues.sql).toBe(venuesQuery)

    // And when @symbols#1 and the @venues retry answer within b, v2, v3's deadlines,
    // all three receive their declarations and wait for first open
    firstSymbols.resolve({
      ...dqlRows(symbolsQuery),
      columns: [{ name: "symbol", type: "SYMBOL" }],
      dataset: [["BTC-USD"]],
    })
    retryVenues.resolve({
      ...dqlRows(venuesQuery),
      columns: [{ name: "venue", type: "SYMBOL" }],
      dataset: [["NYSE"]],
    })
    await planning
    expect(storedRequests()).toEqual({ [id]: ["u0", "b", "v2", "v3"] })
    expect(validatedWith.get("SELECT @symbols AS b")).toBe(
      "@symbols := 'BTC-USD'",
    )
    expect(validatedWith.get("SELECT @venues AS v2")).toBe("@venues := 'NYSE'")
    expect(validatedWith.get("SELECT @venues AS v3")).toBe("@venues := 'NYSE'")

    // And an already-aborted signal rejects immediately without issuing any query
    const aborted = new AbortController()
    aborted.abort(new Error("already cancelled"))
    const check = validateFor({
      bufferId: id,
      view: tab.notebookViewState!,
      candidateIds: [],
    })
    await expect(
      check(cells[0])(cells[0].value, aborted.signal),
    ).rejects.toThrow("already cancelled")
    expect(pendingQueries).toHaveLength(3)
  })

  it("explains validation errors naming an unselected list variable", async () => {
    // Given an imported notebook with an unselected custom list variable @symbol
    const id = importedId(7)
    const sql = "SELECT * FROM trades WHERE symbol = @symbol"
    const cell = sqlCell("c0", sql, 0)
    const unselected: ListVariable = {
      name: "symbol",
      kind: "list",
      source: { type: "custom", entries: "'BTC', 'ETH'" },
      sort: "none",
      multi: false,
      includeAll: false,
      all: { mode: "list" },
      selected: [],
    }
    const quest = {
      validateQuery: vi.fn().mockResolvedValue({
        query: sql,
        error: "Invalid column: @symbol",
        position: 36,
      }),
      queryRaw: vi.fn(),
      abort: vi.fn(),
    } as unknown as Client

    // When import validation checks the cell
    const check = createImportValidateFor(quest)({
      bufferId: id,
      view: { cells: [cell], settings: { variables: [unselected] } },
      candidateIds: ["c0"],
    })
    const result = await check(cell)(sql)

    // Then the error directs the user to pick a value in the variables bar
    expect(result).toMatchObject({
      error:
        "Invalid column: @symbol. Pick a value for @symbol in the variables bar.",
    })
  })
})

describe("import run requests stored by an earlier session", () => {
  it("runs a request an earlier session stored, on the notebook's first open", async () => {
    // Given a notebook imported in an earlier session, its request stored
    answerQueries(validateSql)
    const id = importedId(0)
    await addImportedTabs([importedTab(id)])
    localStorage.setItem(
      STORED_REQUESTS_KEY,
      JSON.stringify({ [id]: [`read${id}`] }),
    )

    // When the user opens it
    const notebook = await openNotebook(id)
    await finishRuns(notebook)

    // Then its read-only cell runs
    expect(notebook.controllerRuns).toEqual([
      { cellId: `read${id}`, gate: USER_AUTO_RUN },
    ])
  })

  it.each([
    ["no stored requests (an earlier version)", null],
    ["text that is not JSON", "{not json"],
    ["a list instead of a map", JSON.stringify([[101, ["read101"]]])],
    ["a key that is not a tab id", JSON.stringify({ tab: ["read101"] })],
    ["cell ids that are not a list", JSON.stringify({ 101: "read101" })],
    ["cell ids that are not strings", JSON.stringify({ 101: [1, null] })],
    ["null", "null"],
  ])(
    "runs nothing on open when the stored value is %s",
    async (_name, stored) => {
      // Given a notebook imported by an earlier build, which asked for no
      // runs, and this stored value
      const server = answerQueries(validateSql)
      const id = importedId(0)
      await addImportedTabs([importedTab(id)])
      if (stored !== null) localStorage.setItem(STORED_REQUESTS_KEY, stored)

      // When the user opens the notebook
      const notebook = await openNotebook(id)
      await notebook.runs

      // Then nothing runs and nothing fails
      expect(notebook.controllerRuns).toEqual([])
      expect(server.sent).toEqual([])
      expect(toast.error).not.toHaveBeenCalled()

      // And the next import stores its request over the stored value
      notebook.leave()
      const next = importedId(1)
      await importTabs(
        await addImportedTabs([importedTab(next)]),
        server,
      ).settled()
      expect(storedRequests()).toEqual({ [next]: [`read${next}`] })
    },
  )

  it("runs nothing on open when the request cannot be stored", async () => {
    // Given storage that refuses writes
    const server = answerQueries(validateSql)
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError")
    })
    const id = importedId(0)

    // When notebooks are imported and one is opened
    const importing = importTabs(
      await addImportedTabs([importedTab(id)]),
      server,
    )
    await importing.settled()
    const notebook = await openNotebook(id)
    await notebook.runs

    // Then nothing runs on open
    expect(notebook.controllerRuns).toEqual([])
    expect(server.sent).toEqual([])
  })

  it("runs nothing and does not fail when storage cannot be read", async () => {
    // Given storage that refuses reads
    const server = answerQueries(validateSql)
    const id = importedId(0)
    await addImportedTabs([importedTab(id)])
    vi.spyOn(localStorage, "getItem").mockImplementation(() => {
      throw new DOMException("Denied", "SecurityError")
    })

    // When the user opens an imported notebook
    const notebook = await openNotebook(id)
    await notebook.runs

    // Then nothing runs
    expect(notebook.controllerRuns).toEqual([])
    expect(server.sent).toEqual([])
  })
})
