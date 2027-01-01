// @vitest-environment jsdom
import "fake-indexeddb/auto"
import React from "react"
import { act, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { renderWithRedux } from "../../../src/test/renderWithRedux"
import { expressions } from "../../../src/test/variables"
import { db } from "../../../src/store/db"
import { bufferStore, type Buffer } from "../../../src/store/buffers"
import type { NotebookVariable } from "../../../src/store/notebook"
import { ToastContainer } from "../../../src/components/Toast"
import { dispatchTool } from "../../../src/utils/tools/dispatch"
import { registerNotebookAgentDeps } from "../../../src/utils/notebooks/notebookAIBridge"
import type { Client } from "../../../src/utils/questdb/client"
import { QuestContext } from "../../../src/providers/QuestProvider"
import { QueryExecutionManager } from "../../../src/utils/questdb"
import { Type } from "../../../src/utils/questdb/types"
import {
  NotebookProvider,
  useNotebookActions,
  useNotebookVariablesState,
  type NotebookActions,
} from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import { useCellRefresh } from "../../../src/scenes/Editor/Notebook/cellRefresh/CellRefreshContext"
import { GlobalVariablesProvider } from "../../../src/scenes/Editor/Notebook/variables/globals/GlobalVariablesProvider"
import { seedNotebookBuffer } from "./support/seedNotebookBuffer"

vi.mock("../../../src/providers/EditorProvider", () => ({
  useEditor: () => ({
    updateBuffer: (id: number, patch: Partial<Buffer>) =>
      bufferStore.update(id, patch),
    takeNotebookBatch: () => undefined,
  }),
}))
vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const ID = 9941
let actions: NotebookActions
let shownErrors: Record<string, string>
let showCell: () => void
const Probe = () => {
  actions = useNotebookActions()
  shownErrors = useNotebookVariablesState().variableErrors
  const refresh = useCellRefresh()
  showCell = () => refresh?.setVisible("c", true)
  return null
}
// The queries that read rows, each with the variables sent along.
const reads: [query: string, variables: string][] = []
// Why the database cannot run the query of a list, while it cannot.
let listError: string | undefined

const store = async (
  variables: NotebookVariable[],
  globals: NotebookVariable[] = [],
) => {
  await db.notebook_globals.put({
    id: "globals",
    variables: globals,
    revision: 1,
  })
  const initialState = {
    cells: [{ id: "c", position: 0, value: "SELECT @sym" }],
    settings: { variables },
  }
  await seedNotebookBuffer(ID, initialState)
  const context = {
    questExecution: new QueryExecutionManager(),
    quest: {
      validateQuery: (query: string) =>
        Promise.resolve(
          listError && query.startsWith("SELECT symbol")
            ? { query, error: listError, position: 0 }
            : { query, columns: [], timestamp: -1 },
        ),
      queryRaw: (query: string, { variables = "" } = {}) => {
        reads.push([query, variables])
        // Only B is active, or traded in the last 24 hours.
        const dataset = /active|-24/.test(query + variables)
          ? [["B"]]
          : [["A"], ["B"]]
        return {
          queryId: "q",
          promise: Promise.resolve({
            type: Type.DQL,
            query,
            columns: [{ name: "symbol", type: "SYMBOL" }],
            dataset,
            count: dataset.length,
          }),
        }
      },
      abort: () => undefined,
    },
  } as unknown as React.ContextType<typeof QuestContext>
  registerNotebookAgentDeps({
    getQuest: () => context.quest as unknown as Client,
  })
  return { context, initialState }
}

const mount = async (
  variables: NotebookVariable[],
  globals: NotebookVariable[] = [],
  full?: "write" | "transaction",
) => {
  const { context, initialState } = await store(variables, globals)
  if (full) fillStorage(full)
  renderWithRedux(
    <QuestContext.Provider value={context}>
      <ToastContainer />
      <GlobalVariablesProvider>
        <NotebookProvider bufferId={ID} initialState={initialState}>
          <Probe />
        </NotebookProvider>
      </GlobalVariablesProvider>
    </QuestContext.Provider>,
  )
  await act(() => new Promise((r) => setTimeout(r, 50)))
}
const listOf = (query: string): NotebookVariable => ({
  name: "sym",
  kind: "list",
  source: { type: "query", query },
  sort: "none",
  multi: false,
  includeAll: true,
  all: { mode: "list" },
  selected: "all",
})
const list = listOf("SELECT symbol FROM t")

// A browser with full storage refuses the write, or accepts it and then
// aborts the transaction.
const fillStorage = (refuses: "write" | "transaction") => {
  const put = Reflect.get(IDBObjectStore.prototype, "put") as (
    ...args: unknown[]
  ) => IDBRequest<IDBValidKey>
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    ...args
  ) {
    if (refuses === "write")
      throw new DOMException("The quota is exceeded.", "QuotaExceededError")
    const request = put.apply(this, args)
    const { transaction } = this
    queueMicrotask(() => transaction.abort())
    return request
  })
}

const storedStation = async () =>
  (await db.buffers.get(ID))?.notebookViewState?.settings?.variables
const station = expressions({ station: "'east'" })

beforeEach(async () => {
  await db.open()
  await Promise.all([db.buffers.clear(), db.notebook_options.clear()])
  reads.length = 0
  listError = undefined
})
afterEach(() => {
  vi.restoreAllMocks()
})

it.each(["write", "transaction"] as const)(
  "applies a clicked value when the browser refuses the %s, and saves it with the next edit",
  async (refuses) => {
    // Given a notebook in a browser without free storage
    await mount(station)
    fillStorage(refuses)

    // When the user clicks a value
    act(() => actions.setVariableValues({ station: "'west'" }))

    // Then the cells get it, and the user is told it was not saved
    await waitFor(() =>
      expect(actions.getDeclareEntries()).toEqual([
        { name: "station", value: "'west'" },
      ]),
    )
    expect(
      await screen.findByText(/is in use but could not be saved/),
    ).toBeVisible()
    vi.restoreAllMocks()
    expect(await storedStation()).toEqual(station)

    // And once there is room, the next save has it
    act(() => actions.updateCell("c", { value: "SELECT 2" }))
    await waitFor(async () =>
      expect(await storedStation()).toMatchObject([{ value: "'west'" }]),
    )
  },
)

it("says that a global could not be saved", async () => {
  // Given a click on a global, which other notebooks share
  await mount([], station)
  fillStorage("transaction")

  // When it cannot be stored
  act(() => actions.setVariableValues({ station: "'west'" }))

  // Then it keeps its value, and the user is told why
  expect(await screen.findByText(/The change could not be saved/)).toBeVisible()
  expect(actions.getDeclareEntries()).toEqual([
    { name: "station", value: "'east'" },
  ])
})

it("uses the values of a list that could not be kept for the next time", async () => {
  await mount([list], [], "transaction")
  await waitFor(() =>
    expect(actions.getDeclareEntries()).toEqual([
      { name: "sym", value: "('A', 'B')" },
    ]),
  )
})

it.each(["write", "transaction"] as const)(
  "runs a cell of a closed notebook when the browser refuses the %s of its list values",
  async (refuses) => {
    // Given a notebook that is not open, in a browser without free storage
    await store([list])
    fillStorage(refuses)

    // When an agent runs a cell that uses the list
    const { content } = await dispatchTool(
      "run_cell",
      { buffer_id: ID, cell_id: "c" },
      {} as Parameters<typeof dispatchTool>[2],
      () => undefined,
      { grantSchemaAccess: true, read: true, write: true },
      (query) => Promise.resolve({ query, columns: [], timestamp: -1 }),
    )

    // Then the cell is sent the values that were read, and the agent is told
    // that the result was not saved
    expect(reads).toEqual([
      ["SELECT symbol FROM t", ""],
      ["SELECT @sym", "@sym := ('A', 'B')"],
    ])
    expect(JSON.parse(content)).toMatchObject({
      success: true,
      storageFull: true,
    })
  },
)

const activeOnly = {
  name: "sym",
  kind: "list",
  source: { type: "query", query: "SELECT symbol FROM t WHERE active" },
  include_all: true,
  all: { mode: "list" },
  selected: "all",
}

it.each<[string, NotebookVariable[], NotebookVariable[], object[] | null]>([
  ["a changed list", [list], [], [activeOnly]],
  ["an added list", [], [], [activeOnly]],
  [
    "a global list in a new time range",
    [],
    [listOf("SELECT symbol FROM t WHERE @timeFilter")],
    null,
  ],
])(
  "uses the values read for %s when an agent's change cannot be saved",
  async (_, variables, globals, change) => {
    // Given a cell showing its rows, in a browser without free storage
    await mount(variables, globals)
    act(() => showCell())
    await act(() => actions.runCell("c").then(() => undefined))
    fillStorage("transaction")
    reads.length = 0

    // When an agent changes the variables or the time range
    const timeRange = { from: "now-24h", to: "now" }
    let answer = ""
    await act(async () => {
      const result = await dispatchTool(
        "apply_notebook_state",
        {
          buffer_id: ID,
          variables: change,
          time_range: timeRange,
          cells: [{ id: "c", preserve_value: true }],
        },
        {} as Parameters<typeof dispatchTool>[2],
        () => undefined,
        { grantSchemaAccess: true, read: true, write: true },
        (query) => Promise.resolve({ query, columns: [], timestamp: -1 }),
      )
      answer = result.content
    })

    // Then it is told that nothing was saved, and the cell reads its rows
    // again with the new values
    expect(JSON.parse(answer)).toMatchObject({ error_code: "persist_failed" })
    await waitFor(() =>
      expect(reads.filter(([query]) => query === "SELECT @sym")).toEqual([
        ["SELECT @sym", "@sym := 'B'"],
      ]),
    )

    // And once there is room, the next save has the change
    vi.restoreAllMocks()
    act(() => actions.updateCell("c", { value: "SELECT 2" }))
    await waitFor(async () =>
      expect(
        (await db.buffers.get(ID))?.notebookViewState?.settings,
      ).toMatchObject({
        timeRange,
        variables: change ? [{ source: activeOnly.source }] : [],
      }),
    )
  },
)

it("uses a list that an agent's change loaded again when the change cannot be saved", async () => {
  // Given a list whose table did not exist when the notebook opened, and does
  // now, in a browser without free storage
  listError = "table does not exist"
  await mount([list])
  await waitFor(() => expect(shownErrors).toEqual({ sym: listError }))
  listError = undefined
  fillStorage("transaction")

  // When an agent applies the notebook without changing a variable
  let answer = ""
  await act(async () => {
    const result = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: ID,
        variables: null,
        cells: [{ id: "c", preserve_value: true }],
      },
      {} as Parameters<typeof dispatchTool>[2],
      () => undefined,
      { grantSchemaAccess: true, read: true, write: true },
      (query) => Promise.resolve({ query, columns: [], timestamp: -1 }),
    )
    answer = result.content
  })

  // Then it is told that nothing was saved, and the notebook uses the values
  expect(JSON.parse(answer)).toMatchObject({ error_code: "persist_failed" })
  expect(shownErrors).toEqual({})
  expect(actions.getDeclareEntries()).toEqual([
    { name: "sym", value: "('A', 'B')" },
  ])
})

it("saves the next edit of a cell when storage filled up right after an agent's change", async () => {
  // Given a browser with room for one more save of the notebook
  await mount(station)
  const put = Reflect.get(IDBObjectStore.prototype, "put") as (
    ...args: unknown[]
  ) => IDBRequest<IDBValidKey>
  let saves = 0
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    ...args
  ) {
    if (this.name === "buffers" && ++saves > 1)
      throw new DOMException("The quota is exceeded.", "QuotaExceededError")
    return put.apply(this, args)
  })
  const storedSql = async () =>
    (await db.buffers.get(ID))?.notebookViewState?.cells[0].value

  // When an agent changes the time range and a cell, which saves twice
  await act(async () => {
    await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: ID,
        time_range: { from: "now-24h", to: "now" },
        cells: [{ id: "c", value: "SELECT 2" }],
      },
      {} as Parameters<typeof dispatchTool>[2],
      () => undefined,
      { grantSchemaAccess: true, read: true, write: true },
      (query) => Promise.resolve({ query, columns: [], timestamp: -1 }),
    )
  })
  await waitFor(() => expect(saves).toBeGreaterThan(1))
  expect(await storedSql()).toBe("SELECT 2")

  // Then the next edit of that cell is no conflict with the agent's
  vi.restoreAllMocks()
  act(() => actions.updateCell("c", { value: "SELECT 3" }))
  await waitFor(async () => expect(await storedSql()).toBe("SELECT 3"))
})
