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
import { QuestContext } from "../../../src/providers/QuestProvider"
import { QueryExecutionManager } from "../../../src/utils/questdb"
import { Type } from "../../../src/utils/questdb/types"
import {
  NotebookProvider,
  useNotebookActions,
  type NotebookActions,
} from "../../../src/scenes/Editor/Notebook/NotebookProvider"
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
const Probe = () => {
  actions = useNotebookActions()
  return null
}

const mount = async (
  variables: NotebookVariable[],
  globals: NotebookVariable[] = [],
  full?: "write" | "transaction",
) => {
  await db.notebook_globals.put({
    id: "globals",
    variables: globals,
    revision: 1,
  })
  const initialState = {
    cells: [{ id: "c", position: 0, value: "SELECT 1" }],
    settings: { variables },
  }
  await seedNotebookBuffer(ID, initialState)
  if (full) fillStorage(full)
  const context = {
    questExecution: new QueryExecutionManager(),
    quest: {
      validateQuery: (query: string) =>
        Promise.resolve({ query, columns: [], timestamp: -1 }),
      queryRaw: (query: string) => ({
        queryId: "q",
        promise: Promise.resolve({
          type: Type.DQL,
          query,
          columns: [{ name: "symbol", type: "SYMBOL" }],
          dataset: [["A"], ["B"]],
          count: 2,
        }),
      }),
      abort: () => undefined,
    },
  } as unknown as React.ContextType<typeof QuestContext>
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
const list: NotebookVariable = {
  name: "sym",
  kind: "list",
  source: { type: "query", query: "SELECT symbol FROM t" },
  sort: "none",
  multi: false,
  includeAll: true,
  all: { mode: "list" },
  selected: "all",
}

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
