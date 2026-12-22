// @vitest-environment jsdom
// What a click on a chart mark or a grid value changes in a notebook that uses
// lists, globals and a time range, and which cells it reads again.
import "fake-indexeddb/auto"
import React from "react"
import { act, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderWithRedux } from "../../../src/test/renderWithRedux"
import { db } from "../../../src/store/db"
import type {
  ListVariable,
  NotebookCell,
  NotebookSettings,
  NotebookVariable,
} from "../../../src/store/notebook"
import { getNotebookGlobals } from "../../../src/store/notebookGlobals"
import { QuestContext } from "../../../src/providers/QuestProvider"
import { QueryExecutionManager } from "../../../src/utils/questdb"
import { Type } from "../../../src/utils/questdb/types"
import {
  NotebookProvider,
  useNotebookActions,
  type NotebookActions,
} from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import { useCellRefresh } from "../../../src/scenes/Editor/Notebook/cellRefresh/CellRefreshContext"
import { useCellVirtualizationEngine } from "../../../src/scenes/Editor/Notebook/cellVirtualization/CellVirtualizationContext"
import { GlobalVariablesProvider } from "../../../src/scenes/Editor/Notebook/variables/globals/GlobalVariablesProvider"
import { seedNotebookBuffer } from "./support/seedNotebookBuffer"

vi.mock("../../../src/providers/EditorProvider", () => ({
  useEditor: () => ({
    updateBuffer: () => Promise.resolve(),
    takeNotebookBatch: () => undefined,
  }),
}))
vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const LIST_SQL = "select symbol from symbols"
const list = (patch: Partial<ListVariable> = {}): ListVariable => ({
  name: "symbol",
  kind: "list",
  source: { type: "query", query: LIST_SQL },
  sort: "none",
  multi: false,
  includeAll: true,
  all: { mode: "list" },
  selected: "all",
  ...patch,
})
const venue: NotebookVariable = {
  name: "venue",
  kind: "text",
  value: "'XNAS'",
  valueAuthored: true,
}
const cell = (id: string, value: string): NotebookCell => ({
  id,
  position: 0,
  value,
})
const bySymbol = cell("bySymbol", "select * from trades where s in @symbol")
const byVenue = cell("byVenue", "select * from trades where v = @venue")
const byTime = cell("byTime", "select * from trades where @timeFilter")
const cells = [bySymbol, byVenue, byTime]

let actions: NotebookActions
let showCells: () => void
let sent: Array<{ sql: string; variables: string }>

const Notebook = () => {
  actions = useNotebookActions()
  const refresh = useCellRefresh()!
  const virtualization = useCellVirtualizationEngine()!
  showCells = () => {
    for (const { id } of cells) {
      refresh.setVisible(id, true)
      virtualization.reportMountBand(id, true, 0)
      virtualization.reportRetainBand(id, true)
    }
  }
  return null
}

const settle = () => act(() => new Promise((r) => setTimeout(r, 300)))

// Mounts the notebook with every cell showing its rows.
const setup = async (
  bufferId: number,
  settings: NotebookSettings,
  globals: NotebookVariable[] = [],
) => {
  if (globals.length > 0)
    await db.notebook_globals.put({
      id: "globals",
      variables: globals,
      revision: 1,
    })
  await seedNotebookBuffer(bufferId, { cells, settings })
  const queryRaw = (sql: string, { variables = "" } = {}) => {
    sent.push({ sql, variables })
    const symbols = [["BTC"], ["ETH"]]
    return {
      queryId: `q${sent.length}`,
      promise: Promise.resolve({
        type: Type.DQL,
        columns: [{ name: "symbol", type: "SYMBOL" }],
        dataset: symbols,
        count: symbols.length,
        timestamp: -1,
      }),
    }
  }
  const validateQuery = (query: string) =>
    Promise.resolve({
      query,
      columns: [{ name: "symbol", type: "SYMBOL" }],
      timestamp: -1,
    })
  const context = {
    questExecution: new QueryExecutionManager(),
    quest: { queryRaw, validateQuery, abort: () => undefined },
  } as unknown as React.ContextType<typeof QuestContext>
  renderWithRedux(
    <QuestContext.Provider value={context}>
      <GlobalVariablesProvider>
        <NotebookProvider
          bufferId={bufferId}
          initialState={{ cells, settings: { ...settings } }}
        >
          <Notebook />
        </NotebookProvider>
      </GlobalVariablesProvider>
    </QuestContext.Provider>,
  )
  act(() => showCells())
  let ran = 0
  act(() => {
    for (const { id } of cells) void actions.runCell(id).then(() => ran++)
  })
  await waitFor(() => expect(ran).toBe(cells.length))
  await settle()
  sent = []
  return {
    storedVariables: async () =>
      (await db.buffers.get(bufferId))?.notebookViewState?.settings?.variables,
  }
}

const readAgain = () => sent.map(({ sql }) => sql)
const variablesSentTo = ({ value }: NotebookCell) =>
  sent.find(({ sql }) => sql === value)?.variables

beforeEach(async () => {
  sent = []
  await db.open()
  await db.notebook_globals.clear()
  await db.notebook_options.clear()
})

describe("a click that sets a variable", () => {
  it("selects the value in a list, keeps the other variables, and reads only the cells using it", async () => {
    // Given a notebook with a list on All and a text variable
    const { storedVariables } = await setup(9701, {
      variables: [list(), venue],
    })

    // When a click picks a symbol
    act(() => actions.setVariableValues({ symbol: "'BTC'" }))

    // Then the list is saved with that symbol, and the text as it was
    const selected = [{ value: "'BTC'", label: "BTC" }]
    await waitFor(async () =>
      expect(await storedVariables()).toEqual([list({ selected }), venue]),
    )
    await settle()

    // And one cell is read again, once, with the symbol
    expect(readAgain()).toEqual([bySymbol.value])
    expect(variablesSentTo(bySymbol)).toContain("@symbol := 'BTC'")
  })

  it("replaces several selected values", async () => {
    // Given a multi-value list with two symbols selected
    const multi = list({
      multi: true,
      selected: [
        { value: "'BTC'", label: "BTC" },
        { value: "'ETH'", label: "ETH" },
      ],
    })
    const { storedVariables } = await setup(9702, { variables: [multi] })

    // When a click picks one of them
    act(() => actions.setVariableValues({ symbol: "'ETH'" }))

    // Then it alone is selected
    await waitFor(async () =>
      expect(await storedVariables()).toEqual([
        { ...multi, selected: [{ value: "'ETH'", label: "ETH" }] },
      ]),
    )
    await settle()
    expect(readAgain()).toEqual([bySymbol.value])
    expect(variablesSentTo(bySymbol)).toMatch(/@symbol := \(?'ETH'\)?/)
  })

  it("changes a global for every notebook, and adds no notebook variable", async () => {
    // Given @venue as a global
    const { storedVariables } = await setup(9703, { variables: [list()] }, [
      venue,
    ])

    // When a click picks another venue
    act(() => actions.setVariableValues({ venue: "'XLON'" }))

    // Then the global holds it, no longer as a value the user wrote
    await waitFor(async () =>
      expect((await getNotebookGlobals())?.variables).toEqual([
        { name: "venue", kind: "text", value: "'XLON'" },
      ]),
    )
    await settle()
    expect(await storedVariables()).toEqual([list()])
    expect(readAgain()).toEqual([byVenue.value])
  })

  it("leaves the time range's variables alone", async () => {
    // Given a notebook with a time range
    const timeRange = { from: "now-1h", to: "now" }
    const { storedVariables } = await setup(9704, {
      variables: [venue],
      timeRange,
    })

    // When a click names one of its variables
    act(() => actions.setVariableValues({ timeFrom: "'2025-01-01'" }))
    await settle()

    // Then nothing is saved or read
    expect(await storedVariables()).toEqual([venue])
    expect(readAgain()).toEqual([])
  })
})

it("reads the cells using the time range again, once each, when it changes", async () => {
  // Given a notebook on the last hour
  await setup(9705, {
    variables: [list(), venue],
    timeRange: { from: "now-1h", to: "now" },
  })

  // When the user picks the last day
  await act(() => actions.setTimeRange({ from: "now-1d", to: "now" }))
  await settle()

  // Then only the cell using it is read, with the new range
  expect(readAgain()).toEqual([byTime.value])
  expect(variablesSentTo(byTime)).toContain(
    "@timeFrom := dateadd('d', -1, @timeTo)",
  )
})
