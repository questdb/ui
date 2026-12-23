// @vitest-environment jsdom
// What a click on a chart mark or a grid value changes in a notebook that uses
// lists, globals and a time range, and which cells it reads again.
import "fake-indexeddb/auto"
import React, { useState } from "react"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderWithRedux } from "../../../src/test/renderWithRedux"
import { db } from "../../../src/store/db"
import { bufferStore, type Buffer } from "../../../src/store/buffers"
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
import { CellTimeDialog } from "../../../src/scenes/Editor/Notebook/cells/time/CellTimeDialog"
import { useNotebookState } from "../../../src/test/notebookState"
import { expressions } from "../../../src/test/variables"
import { dispatchTool } from "../../../src/utils/tools/dispatch"
import { registerNotebookAgentDeps } from "../../../src/utils/notebooks/notebookAIBridge"
import type { Client } from "../../../src/utils/questdb/client"
import { seedNotebookBuffer } from "./support/seedNotebookBuffer"

const { updateBuffer } = vi.hoisted(() => ({
  updateBuffer: vi.fn((id: number, patch: Partial<Buffer>) =>
    bufferStore.update(id, patch),
  ),
}))
vi.mock("../../../src/providers/EditorProvider", () => ({
  useEditor: () => ({
    updateBuffer,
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
let openCellTime: () => void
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
  const { cells: shown } = useNotebookState()
  const [open, setOpen] = useState(false)
  openCellTime = () => setOpen(true)
  return (
    open && (
      <CellTimeDialog
        cell={shown.find(({ id }) => id === byTime.id)!}
        onClose={() => setOpen(false)}
      />
    )
  )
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
  registerNotebookAgentDeps({
    getQuest: () => context.quest as unknown as Client,
  })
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
  const stored = async () => (await db.buffers.get(bufferId))?.notebookViewState
  return {
    validateQuery,
    stored,
    storedVariables: async () => (await stored())?.settings?.variables,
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

it("works in a notebook with a variable named before the time range took its name", async () => {
  // Given such a notebook, without a time range
  const old = expressions({ timeFrom: "'2025-01-01'" })
  const { storedVariables } = await setup(9708, { variables: [...old, venue] })

  // When a click picks another variable's value, and then one for the old name
  act(() => actions.setVariableValues({ venue: "'XLON'" }))
  await waitFor(async () =>
    expect((await storedVariables())?.[1]).toMatchObject({ value: "'XLON'" }),
  )
  act(() => actions.setVariableValues({ timeFrom: "'2026-01-01'" }))

  // Then both are saved
  await waitFor(async () =>
    expect((await storedVariables())?.[0]).toMatchObject({
      name: "timeFrom",
      value: "'2026-01-01'",
    }),
  )

  // And a time range can be set, which declares the name from then on
  await act(() => actions.setTimeRange({ from: "now-1d", to: "now" }))
  const declared = actions
    .getDeclareEntries()
    .filter(({ name }) => name === "timeFrom")
  expect(declared.map(({ value }) => value)).toEqual([
    "dateadd('d', -1, @timeTo)",
  ])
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

it("reads a cell again when its own time range is applied, and when it is cleared", async () => {
  // Given a notebook on the last hour
  await setup(9706, {
    variables: [venue],
    timeRange: { from: "now-1h", to: "now" },
  })

  // When the user shifts the cell using it by a day
  act(() => openCellTime())
  fireEvent.change(await screen.findByPlaceholderText("-1d"), {
    target: { value: "-1d" },
  })
  const apply = screen.getByRole("button", { name: "Apply" })
  await waitFor(() => expect(apply).toBeEnabled())
  fireEvent.click(apply)
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  await settle()

  // Then only that cell is read, with the shifted range
  expect(readAgain()).toEqual([byTime.value])
  expect(variablesSentTo(byTime)).toContain(
    "@timeTo := dateadd('d', -1, now())",
  )

  // And when the user clears it, it is read with the notebook's range
  sent = []
  act(() => openCellTime())
  fireEvent.click(await screen.findByRole("button", { name: "Clear" }))
  await settle()
  expect(readAgain()).toEqual([byTime.value])
  expect(variablesSentTo(byTime)).toContain("@timeTo := now()")
})

it.each([
  ["the notebook's", "apply_notebook_state"],
  ["a cell's", "set_cell_time_range"],
])(
  "reads a chart again when an agent changes %s time range",
  async (_, tool) => {
    // Given a notebook on the last hour, with a chart
    const hour = { from: "now-1h", to: "now" }
    const day = { from: "now-1d", to: "now" }
    const { validateQuery, stored } = await setup(9709, {
      variables: [venue],
      timeRange: hour,
    })
    act(() => actions.setCellMode(byTime.id, "draw"))
    await settle()
    sent = []

    // When an agent picks the last day
    const reply = await act(() =>
      dispatchTool(
        tool,
        {
          buffer_id: 9709,
          time_range: day,
          ...(tool === "set_cell_time_range"
            ? { cell_id: byTime.id }
            : { cells: [{ id: byTime.id, preserve_value: true }] }),
        },
        {} as Parameters<typeof dispatchTool>[2],
        () => undefined,
        { grantSchemaAccess: true, read: true, write: true },
        validateQuery,
      ),
    )
    await settle()

    // Then the change is saved, and the chart shows that day
    expect(reply.is_error).toBeUndefined()
    expect(readAgain()).toEqual([byTime.value])
    expect(variablesSentTo(byTime)).toContain(
      "@timeFrom := dateadd('d', -1, @timeTo)",
    )
    if (tool === "apply_notebook_state")
      expect((await stored())?.settings?.timeRange).toEqual(day)
  },
)

it("stores no undefined settings when a chart is drawn in a notebook without variables", async () => {
  // Given a notebook with neither variables nor a time range
  await setup(9707, {})
  updateBuffer.mockClear()

  // When the user draws a cell
  act(() => actions.setCellMode(bySymbol.id, "draw"))

  // Then no save holds an undefined setting, which an export would write as 0
  await waitFor(() => expect(updateBuffer).toHaveBeenCalled())
  await settle()
  for (const [, { notebookViewState }] of updateBuffer.mock.calls)
    expect(Object.values(notebookViewState?.settings ?? {})).not.toContain(
      undefined,
    )
})
