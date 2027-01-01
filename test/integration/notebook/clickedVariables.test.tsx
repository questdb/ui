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
import {
  getNotebookGlobals,
  replaceNotebookGlobals,
} from "../../../src/store/notebookGlobals"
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
const CELLS = [bySymbol, byVenue, byTime]

let cells: NotebookCell[]
let actions: NotebookActions
let showCells: () => void
let hideCells: () => void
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
  hideCells = () => cells.forEach(({ id }) => refresh.setVisible(id, false))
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

const validateQuery = (query: string) =>
  Promise.resolve({
    query,
    columns: [{ name: "symbol", type: "SYMBOL" }],
    timestamp: -1,
  })
const settle = (ms = 300) => act(() => new Promise((r) => setTimeout(r, ms)))

// Mounts the notebook with every cell showing its rows.
const setup = async (
  bufferId: number,
  settings: NotebookSettings,
  globals: NotebookVariable[] = [],
  beforeListReply?: () => Promise<void>,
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
      promise: Promise.resolve(
        sql === LIST_SQL ? beforeListReply?.() : undefined,
      ).then(() => ({
        type: Type.DQL,
        columns: [{ name: "symbol", type: "SYMBOL" }],
        dataset: symbols,
        count: symbols.length,
        timestamp: -1,
      })),
    }
  }
  const context = {
    questExecution: new QueryExecutionManager(),
    quest: { queryRaw, validateQuery, abort: () => undefined },
  } as unknown as React.ContextType<typeof QuestContext>
  registerNotebookAgentDeps({
    getQuest: () => context.quest as unknown as Client,
  })
  const { unmount } = renderWithRedux(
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
  await settle(50)
  sent = []
  const stored = async () => (await db.buffers.get(bufferId))?.notebookViewState
  return {
    unmount,
    stored,
    storedVariables: async () => (await stored())?.settings?.variables,
  }
}

const callTool = (tool: string, input: object) =>
  act(() =>
    dispatchTool(
      tool,
      input,
      {} as Parameters<typeof dispatchTool>[2],
      () => undefined,
      { grantSchemaAccess: true, read: true, write: true },
      validateQuery,
    ),
  )
const readAgain = () => sent.map(({ sql }) => sql)
const variablesSentTo = ({ value }: NotebookCell) =>
  sent.find(({ sql }) => sql === value)?.variables

beforeEach(async () => {
  sent = []
  cells = CELLS
  await db.open()
  await db.notebook_globals.clear()
  await db.notebook_options.clear()
})

it.each([
  ["mounted", 1],
  ["mounted", 2],
  ["background", 1],
  ["background", 2],
] as const)(
  "only the first save can claim a name in a %s notebook, on list fetch %i",
  async (route, claimOn) => {
    // Given a global save during preparation, either immediately or on the
    // retry after an unrelated global change.
    const buffer_id = 9710
    const variables = expressions({ tax: "3" })
    const globals = expressions({ fee: "1", RATE: "5" })
    let reads = 0
    const { unmount, storedVariables, stored } = await setup(
      buffer_id,
      { variables },
      [],
      async () => {
        if (reads < claimOn) {
          reads++
          await replaceNotebookGlobals(
            reads === claimOn ? globals : globals.slice(0, 1),
          )
        }
      },
    )
    if (route === "background") unmount()
    const call = (tool: string, input: object, validate = validateQuery) =>
      dispatchTool(
        tool,
        input,
        {} as Parameters<typeof dispatchTool>[2],
        () => undefined,
        { grantSchemaAccess: true, read: true, write: true },
        validate,
      )
    const local = (name: string) =>
      call("apply_notebook_state", {
        buffer_id,
        variables: [...expressions({ tax: "4", [name]: "2" }), list()],
        cells: [{ id: byTime.id, preserve_value: true, view: "editor" }],
      })

    // When the global wins, neither the in-flight nor a fresh write may shadow it.
    await act(async () => {
      const conflict = await local("rate")
      expect(conflict.is_error, conflict.content).toBe(true)
      expect(conflict.content).toContain(
        "Variable rate: This variable is already defined.",
      )
      expect(reads).toBe(claimOn)
      expect((await local("rate")).is_error).toBe(true)
      expect((await stored())?.cells.map(({ id }) => id)).toEqual(
        cells.map(({ id }) => id),
      )
      expect(await storedVariables()).toEqual(variables)
      expect(await db.notebook_options.count()).toBe(0)
    })

    // Then a corrected local edit can win instead, even mid-global validation.
    const input = {
      expected_revision: claimOn,
      variables: [...globals, ...expressions({ REGION: "6" })].map((v) => ({
        ...v,
        authored: true,
      })),
    }
    const validate = vi
      .fn(validateQuery)
      .mockImplementationOnce(async (sql) => {
        const result = await local("region")
        expect(result.is_error, result.content).toBeFalsy()
        return validateQuery(sql)
      })
    await act(async () => {
      const rejected = await call("apply_global_variables", input, validate)
      expect(rejected.is_error, rejected.content).toBe(true)
      expect(rejected.content).toContain(
        "Variable REGION: This variable is already defined in notebook",
      )
      expect((await call("apply_global_variables", input)).is_error).toBe(true)
    })
    if (route === "mounted") unmount()
    db.close()
    await db.open()
    expect((await getNotebookGlobals())?.variables).toEqual(globals)
    expect(await storedVariables()).toEqual([
      ...expressions({ tax: "4", region: "2" }),
      list(),
    ])
  },
)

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

it("sends a cell the variables that its own time range completes", async () => {
  // Given a notebook without a time range, and variables that read one
  await setup(
    9711,
    { variables: expressions({ last: "@recent" }) },
    expressions({ recent: "ts in @timeFilter" }),
  )

  // When the user gives a cell the last hour, and runs it with them
  act(() => {
    actions.setCellTime(byTime.id, { timeRange: { from: "now-1h", to: "now" } })
    actions.updateCell(byTime.id, { value: "select 1 where @last" })
  })
  await act(() => actions.runCell(byTime.id).then(() => undefined))

  // Then the cell is sent both, with its hour
  expect(
    sent.find(({ sql }) => sql === "select 1 where @last")?.variables,
  ).toBe(
    [
      "@timeTo := now()",
      "@timeFrom := dateadd('h', -1, @timeTo)",
      "@timeFilter := interval(@timeFrom, @timeTo)",
      "@recent := ts in @timeFilter",
      "@last := @recent",
    ].join("\n, "),
  )
})

const HOUR = { from: "now-1h", to: "now" }
const DAY = { from: "now-1d", to: "now" }
const dayBefore = "@timeFrom := dateadd('d', -1, @timeTo)"

// Whatever one call of an agent changes, the cells on screen are read with all
// of it, as after a pick.
describe("a cell with rows, in one call of an agent that changes", () => {
  const VARIABLES = [
    { which: "no variable", values: null },
    {
      which: "a Textbox",
      values: [{ name: "venue", kind: "text", value: "'XLON'" }],
      sent: "@venue := 'XLON'",
    },
    {
      which: "a list",
      values: [
        { name: "symbol", selected: [{ value: "'ETH'", label: "ETH" }] },
      ],
      sent: "@symbol := 'ETH'",
    },
  ]
  const TIMES = [
    { time: "no time range" },
    { time: "the notebook's range", ofNotebook: DAY, sent: dayBefore },
    { time: "its range", ofCell: { time_range: DAY }, sent: dayBefore },
    {
      time: "its shift",
      ofCell: { time_shift: "-1d" },
      sent: "@timeTo := dateadd('d', -1, now())",
    },
    {
      time: "its range, which is cleared",
      saved: { timeRange: DAY },
      ofCell: { time_range: null },
      sent: "@timeFrom := dateadd('h', -1, @timeTo)",
    },
  ]
  it.each(
    VARIABLES.flatMap((variable) =>
      TIMES.map((time) => [variable.which, time.time, variable, time] as const),
    ).slice(1),
  )("%s and %s", async (which, _, { values, ...variable }, time) => {
    // Given a chart and a table that read all of them, and a chart that keeps
    // its range. The agent's call runs the table again by itself.
    const sql = (id: string) =>
      `select '${id}' from trades where s in @symbol and v = @venue and @timeFilter`
    const changed = ["chart", "table"].map((id) => ({
      ...cell(id, sql(id)),
      ...time.saved,
    }))
    cells = [...changed, cell("other", sql("other"))]
    await setup(9709, { variables: [list(), venue], timeRange: HOUR })
    act(() => {
      actions.setCellMode("chart", "draw")
      actions.setCellMode("other", "draw")
    })
    await settle(50)
    sent = []

    // When
    const reply = await callTool("apply_notebook_state", {
      buffer_id: 9709,
      variables: values && [
        ...values,
        ...["symbol", "venue"]
          .filter((name) => values.every((value) => value.name !== name))
          .map((name) => ({ name })),
      ],
      ...(time.ofNotebook && { time_range: time.ofNotebook }),
      cells: cells.map(({ id }) => ({
        id,
        preserve_value: true,
        ...(id !== "other" && time.ofCell),
      })),
    })
    await settle(100)

    // Then each chart is read once if something that it reads changed
    expect(reply.is_error, reply.content).toBeUndefined()
    const readsOf = (id: string) =>
      sent.flatMap((read) => (read.sql === sql(id) ? [read.variables] : []))
    expect({
      chart: readsOf("chart").length,
      other: readsOf("other").length,
    }).toEqual({ chart: 1, other: values || time.ofNotebook ? 1 : 0 })
    for (const id of ["chart", "table"])
      for (const value of [variable.sent, time.sent])
        if (value) expect(readsOf(id).at(-1), id).toContain(value)
  })

  it("its range, with the tool for it", async () => {
    // Given a chart
    await setup(9709, { variables: [venue], timeRange: HOUR })
    act(() => actions.setCellMode(byTime.id, "draw"))
    await settle(50)
    sent = []

    // When
    await callTool("set_cell_time_range", {
      buffer_id: 9709,
      cell_id: byTime.id,
      time_range: DAY,
    })
    await settle(100)

    // Then
    expect(readAgain()).toEqual([byTime.value])
    expect(variablesSentTo(byTime)).toContain(dayBefore)
  })
})

// Its rows are in memory, but nothing is read before it is back.
describe("a chart and a table off screen", () => {
  const sql = (id: string) =>
    `select '${id}' from trades where s in @symbol and v = @venue and @timeFilter`
  const picked = { ...list(), selected: [{ value: "'ETH'", label: "ETH" }] }
  const FIRST: [string, () => Promise<unknown>, string][] = [
    [
      "the notebook's range",
      () => act(() => actions.setTimeRange(DAY)),
      dayBefore,
    ],
    [
      "their own range, by an agent,",
      async () => {
        for (const { id: cell_id } of cells)
          await callTool("set_cell_time_range", {
            buffer_id: 9712,
            cell_id,
            time_range: DAY,
          })
      },
      dayBefore,
    ],
    [
      "a clicked value",
      () =>
        act(async () => {
          actions.setVariableValues({ venue: "'XLON'" })
          await Promise.resolve()
        }),
      "@venue := 'XLON'",
    ],
  ]
  const SECOND: [string, () => Promise<unknown>][] = [
    [
      "a value applied in the Variables dialog",
      () =>
        act(() => {
          const variables = actions.getVariables() ?? []
          return actions.applyVariables(
            variables.map((v) => (v.name === "symbol" ? picked : v)),
            [],
            new AbortController().signal,
            () => undefined,
          )
        }),
    ],
    [
      "a value set by an agent",
      () =>
        callTool("apply_notebook_state", {
          buffer_id: 9712,
          variables: [
            { name: "symbol", selected: picked.selected },
            { name: "venue" },
          ],
          cells: cells.map(({ id }) => ({ id, preserve_value: true })),
        }),
    ],
  ]
  it.each(
    FIRST.flatMap(([first, change, sentFirst]) =>
      SECOND.map(
        ([second, then]) =>
          [first, second, { change, sentFirst, then }] as const,
      ),
    ),
  )(
    "are read with both %s and %s once they are back",
    async (_, __, { change, sentFirst, then }) => {
      // Given
      cells = ["chart", "table"].map((id) => cell(id, sql(id)))
      await setup(9712, { variables: [list(), venue], timeRange: HOUR })
      act(() => actions.setCellMode("chart", "draw"))
      await settle(50)

      // When
      act(() => hideCells())
      await change()
      await settle(50)
      await then()
      await settle(50)
      act(() => showCells())
      await settle(50)

      // Then
      for (const id of ["chart", "table"]) {
        const { variables } = sent.findLast((read) => read.sql === sql(id))!
        expect(variables, id).toContain(sentFirst)
        expect(variables, id).toContain("@symbol := 'ETH'")
      }
    },
  )
})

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
