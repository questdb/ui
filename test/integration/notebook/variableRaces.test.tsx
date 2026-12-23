// @vitest-environment jsdom
// Changes that wait for the server while something else is saved.
import "fake-indexeddb/auto"
import React from "react"
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderWithRedux } from "../../../src/test/renderWithRedux"
import { expressions } from "../../../src/test/variables"
import { db } from "../../../src/store/db"
import type { Buffer } from "../../../src/store/buffers"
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
import {
  loadStoredOptions,
  notebookOptionsOwner,
} from "../../../src/store/notebookOptions"
import { dispatchTool } from "../../../src/utils/tools/dispatch"
import { registerNotebookAgentDeps } from "../../../src/utils/notebooks/notebookAIBridge"
import { resolveHeadlessDeclareEntries } from "../../../src/utils/notebooks/notebookVariableOptions"
import type { Client } from "../../../src/utils/questdb/client"
import { QuestContext } from "../../../src/providers/QuestProvider"
import { QueryExecutionManager } from "../../../src/utils/questdb"
import { Type } from "../../../src/utils/questdb/types"
import {
  NotebookProvider,
  useNotebookActions,
  type NotebookActions,
} from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import { VariablesBar } from "../../../src/scenes/Editor/Notebook/variables/bar/VariablesBar"
import { VariablesDialog } from "../../../src/scenes/Editor/Notebook/variables/editor/VariablesDialog"
import {
  GlobalVariablesProvider,
  useGlobalVariablesActions,
  type GlobalVariablesActions,
} from "../../../src/scenes/Editor/Notebook/variables/globals/GlobalVariablesProvider"
import { seedNotebookBuffer } from "./support/seedNotebookBuffer"

vi.mock("../../../src/providers/EditorProvider", () => ({
  useEditor: () => ({
    updateBuffer: (id: number, patch: Partial<Buffer>) =>
      db.buffers.update(id, patch).then(() => undefined),
    takeNotebookBatch: () => undefined,
  }),
}))
vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const list = (
  name: string,
  query: string,
  patch: Partial<ListVariable> = {},
): ListVariable => ({
  name,
  kind: "list",
  source: { type: "query", query },
  sort: "none",
  multi: false,
  includeAll: true,
  all: { mode: "list" },
  selected: "all",
  ...patch,
})

let actions: NotebookActions
let globals: GlobalVariablesActions
const Probe = () => {
  actions = useNotebookActions()
  globals = useGlobalVariablesActions()
  return null
}

const settle = () => act(() => new Promise((r) => setTimeout(r, 50)))
const optionsOf = (id: number) => loadStoredOptions(notebookOptionsOwner(id))
// The lists a notebook loads when it opens are in use.
const listsLoaded = async (id: number, count = 1) => {
  await waitFor(async () => expect(await optionsOf(id)).toHaveLength(count))
  await settle()
}
const viewOf = async (id: number) =>
  (await db.buffers.get(id))?.notebookViewState
const variablesOf = async (id: number) =>
  (await viewOf(id))?.settings?.variables
const storedGlobals = async () => (await getNotebookGlobals())?.variables
const button = (name: string | RegExp) => screen.getByRole("button", { name })

// Mounts a notebook on a server that answers at once, except for the requests
// `hold` names, which wait for release().
const mount = async (
  bufferId: number,
  settings: NotebookSettings,
  {
    cells = [{ id: "c", position: 0, value: "SELECT 1" }],
    preview = false,
    hold,
    fail,
    values = () => ["A", "B"],
  }: {
    cells?: NotebookCell[]
    // Of a closed notebook.
    preview?: boolean
    hold?: (sql: string, variables: string) => boolean
    fail?: (sql: string) => string | undefined
    values?: (sql: string, variables: string) => string[]
  } = {},
) => {
  let holding = hold !== undefined
  const held: Array<() => void> = []
  const answer = <T,>(
    [sql, variables]: [string, string],
    value: T,
    signal?: AbortSignal,
  ) =>
    new Promise<T>((resolve, reject) => {
      signal?.addEventListener("abort", () =>
        reject(new DOMException("Aborted", "AbortError")),
      )
      if (holding && hold?.(sql, variables)) held.push(() => resolve(value))
      else resolve(value)
    })
  const sent: string[] = []
  const reads: string[] = []
  const quest = {
    validateQuery: (query: string, signal?: AbortSignal) => {
      sent.push(query)
      const error = fail?.(query)
      return answer(
        [query, ""],
        error
          ? { query, error, position: 0 }
          : { query, columns: [], timestamp: -1 },
        signal,
      )
    },
    queryRaw: (query: string, { variables = "" } = {}) => {
      sent.push(query)
      reads.push(query)
      const dataset = values(query, variables).map((value) => [value])
      return {
        queryId: `q${sent.length}`,
        promise: answer([query, variables], {
          type: Type.DQL,
          columns: [{ name: "v", type: "SYMBOL" }],
          dataset,
          count: dataset.length,
          timestamp: -1,
        }),
      }
    },
    abort: () => undefined,
  }
  const initialState = { cells, settings }
  await seedNotebookBuffer(bufferId, initialState)
  if (preview) await db.buffers.update(bufferId, { archived: true })
  const context = {
    questExecution: new QueryExecutionManager(),
    quest,
  } as unknown as React.ContextType<typeof QuestContext>
  const mounted = renderWithRedux(
    <QuestContext.Provider value={context}>
      <GlobalVariablesProvider>
        <NotebookProvider
          bufferId={bufferId}
          initialState={initialState}
          preview={preview}
        >
          <VariablesDialog />
          <VariablesBar />
          <Probe />
        </NotebookProvider>
      </GlobalVariablesProvider>
    </QuestContext.Provider>,
  )
  registerNotebookAgentDeps({ getQuest: () => quest as unknown as Client })
  return {
    ...mounted,
    quest,
    sent,
    // The queries that read rows, without the checks before them.
    reads,
    held,
    release: () =>
      act(async () => {
        holding = false
        held.splice(0).forEach((resolve) => resolve())
        await new Promise((r) => setTimeout(r, 50))
      }),
  }
}

const putGlobals = (variables: NotebookVariable[]) =>
  db.notebook_globals.put({ id: "globals", variables, revision: 1 })

beforeEach(async () => {
  await db.open()
  await Promise.all([
    db.buffers.clear(),
    db.notebook_globals.clear(),
    db.notebook_options.clear(),
  ])
})

it("saves a cell edit while a list still loads", async () => {
  // Given a notebook opened with a slow list query
  const slow = "SELECT slow FROM t"
  const server = await mount(
    9901,
    { variables: [list("sym", slow)] },
    { hold: (sql) => sql === slow },
  )
  await waitFor(() => expect(server.held).not.toHaveLength(0))

  // When the user edits a cell
  act(() => actions.updateCell("c", { value: "SELECT 2" }))

  // Then the edit is stored before the list has loaded
  await waitFor(async () =>
    expect((await viewOf(9901))?.cells[0].value).toBe("SELECT 2"),
  )
  expect(server.held).not.toHaveLength(0)

  // And once it has, both are
  await server.release()
  await listsLoaded(9901)
  expect((await viewOf(9901))?.cells[0].value).toBe("SELECT 2")
})

it("keeps a cell edit made while a picked value waits for a dependent list", async () => {
  // Given a list that depends on another
  const dependent = "SELECT v FROM t WHERE r = @region"
  let slow = false
  const server = await mount(
    9902,
    {
      variables: [list("region", "SELECT r FROM t"), list("sym", dependent)],
    },
    { hold: (sql) => slow && sql === dependent },
  )
  await listsLoaded(9902, 2)

  // When the user picks a region, and edits a cell before its lists loaded
  slow = true
  act(() => actions.setVariableValues({ region: "'A'" }))
  await waitFor(() => expect(server.held).not.toHaveLength(0))
  act(() => actions.updateCell("c", { value: "SELECT 2" }))
  await waitFor(async () =>
    expect((await viewOf(9902))?.cells[0].value).toBe("SELECT 2"),
  )
  await server.release()

  // Then the pick is saved, and the edit with it
  await waitFor(async () =>
    expect((await variablesOf(9902))?.[0]).toMatchObject({
      selected: [{ value: "'A'", label: "A" }],
    }),
  )
  expect((await viewOf(9902))?.cells[0].value).toBe("SELECT 2")
})

it.each(["global", "notebook"])(
  "runs a cell at once while a %s list it does not use loads",
  async (scope) => {
    // Given a slow list, and a cell for each case
    const slow = "SELECT slow FROM t"
    const slowList = list("sym", slow)
    const own = expressions({ side: "'BUY'" })
    if (scope === "global") await putGlobals([slowList])
    const cells = ["SELECT 1", "SELECT @side", "SELECT @sym"].map(
      (value, position) => ({ id: value, position, value }),
    )
    const server = await mount(
      9909,
      { variables: scope === "global" ? own : [slowList, ...own] },
      { cells, hold: (sql) => sql === slow },
    )
    await waitFor(() => expect(server.held).not.toHaveLength(0))

    // When the user runs them
    act(() => {
      for (const { id } of cells) void actions.runCell(id)
    })

    // Then those that do not use the list are sent, and the one that does
    // waits for it
    await waitFor(() => {
      expect(server.reads).toContain("SELECT 1")
      expect(server.reads).toContain("SELECT @side")
    })
    await settle()
    expect(server.reads).not.toContain("SELECT @sym")
    await server.release()
    await waitFor(() => expect(server.reads).toContain("SELECT @sym"))
  },
)

it("keeps what the user picked when they leave before it was checked", async () => {
  // Given a text field, and a list that depends on a clicked variable
  const dependent = "SELECT v FROM t WHERE r = @region"
  const variables: NotebookVariable[] = [
    { name: "venue", kind: "text", value: "'XNAS'", valueAuthored: true },
    ...expressions({ region: "'US'" }),
    list("sym", dependent),
  ]
  let slow = false
  const server = await mount(9910, { variables }, { hold: () => slow })
  await listsLoaded(9910)

  // When the user types a venue, clicks a region and an edit, and closes the
  // notebook before the server has answered
  slow = true
  const field = screen.getByDisplayValue("'XNAS'")
  fireEvent.change(field, { target: { value: "'XLON'" } })
  fireEvent.blur(field)
  act(() => actions.setVariableValues({ region: "'EU'" }))
  act(() => actions.updateCell("c", { value: "SELECT 2" }))
  await waitFor(() => expect(server.held).not.toHaveLength(0))
  // A peer renames the field while validation is pending.
  const view = (await viewOf(9910))!
  await db.buffers.update(9910, {
    notebookViewState: {
      ...view,
      settings: {
        variables: [
          { ...variables[0], label: "Market" },
          ...variables.slice(1),
        ],
      },
    },
  })
  server.unmount()

  // Then all of it is stored
  await waitFor(async () =>
    expect(await variablesOf(9910)).toEqual([
      {
        name: "venue",
        kind: "text",
        value: "'XLON'",
        valueAuthored: true,
        label: "Market",
      },
      { name: "region", kind: "expression", value: "'EU'" },
      variables[2],
    ]),
  )
  await waitFor(async () =>
    expect((await viewOf(9910))?.cells[0].value).toBe("SELECT 2"),
  )
})

it("does not save a time range the user leaves before it was checked", async () => {
  // Given a list that depends on the time range
  const byTime = "SELECT v FROM t WHERE @timeFilter"
  const timeRange = { from: "now-1h", to: "now" }
  let slow = false
  const server = await mount(
    9911,
    { variables: [list("sym", byTime)], timeRange },
    { hold: () => slow },
  )
  await listsLoaded(9911)

  // When the user leaves while the picker still shows its progress
  slow = true
  act(() => {
    actions.setTimeRange({ from: "now-1d", to: "now" }).catch(() => undefined)
  })
  await waitFor(() => expect(server.held).not.toHaveLength(0))
  server.unmount()
  await settle()

  // Then the range they had stays
  expect((await viewOf(9911))?.settings?.timeRange).toEqual(timeRange)
})

it("does not restart an Apply cancelled while it waited its turn", async () => {
  // Given an Apply behind a list that still loads, cancelled
  const slow = "SELECT slow FROM t"
  const variables = [...expressions({ a: "1" }), list("sym", slow)]
  const server = await mount(
    9914,
    { variables },
    { hold: (sql) => sql === slow },
  )
  await waitFor(() => expect(server.held).not.toHaveLength(0))
  const setValue = (value: string) =>
    fireEvent.change(screen.getByLabelText("Value"), { target: { value } })
  fireEvent.click(button(/^Variables/))
  await screen.findByRole("dialog")
  setValue("2")
  fireEvent.click(button("Apply"))
  fireEvent.click(button("Cancel"))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())

  // When the user opens the dialog again and edits a value, without Apply
  fireEvent.click(button(/^Variables/))
  await screen.findByRole("dialog")
  setValue("3")
  await server.release()

  // Then nothing is saved, and the dialog waits for them
  expect(await variablesOf(9914)).toEqual(variables)
  expect(button("Apply")).toBeEnabled()
})

it.each([
  ["All", {}, "('A', 'B')"],
  ["a picked value", { selected: [{ value: "'C'", label: "C" }] }, "'C'"],
])(
  "uses %s of a list whose query fails when the notebook opens",
  async (_, patch, value) => {
    // Given a notebook that loaded its list once
    const symbols = "SELECT symbol FROM symbols"
    const settings = { variables: [list("sym", symbols, patch)] }
    const cells = [{ id: "c", position: 0, value: "SELECT @sym" }]
    const first = await mount(9915, settings, { cells })
    await listsLoaded(9915)
    first.unmount()

    // When it opens while that query fails, and the user runs a cell
    await mount(9915, settings, {
      cells,
      fail: (sql) => (sql === symbols ? "table is busy" : undefined),
    })
    await waitFor(() =>
      expect(screen.getByLabelText("Variable errors")).toBeVisible(),
    )
    let run: Awaited<ReturnType<NotebookActions["runCell"]>> | undefined
    await act(async () => {
      run = await actions.runCell("c")
    })

    // Then the cell runs with the value it had, and the picker says why it may
    // be old
    expect(run?.ok).toBe(true)
    expect(actions.getDeclareEntries()).toEqual([{ name: "sym", value }])
    fireEvent.click(button("@sym"))
    expect(await screen.findByText("table is busy")).toBeVisible()
  },
)

it("gives the preview of a closed notebook the global values of its own time range", async () => {
  // Given a global list that depends on the time range, last read for an hour
  const active = "SELECT symbol FROM t WHERE @timeFilter"
  await putGlobals([list("active", active)])
  const values = (_sql: string, variables: string) =>
    variables.includes("-24") ? ["A", "B"] : ["C"]
  const valueOf = (from: string) => ({ timeRange: { from, to: "now" } })
  const open = await mount(9916, valueOf("now-1h"), { values })
  await waitFor(() =>
    expect(globals.getDeclareEntries()).toEqual([
      { name: "active", value: "'C'" },
    ]),
  )
  open.unmount()

  // When the preview of a closed notebook over a day opens
  await mount(9917, valueOf("now-24h"), { values, preview: true })

  // Then its cells get the symbols of that day
  await waitFor(() =>
    expect(
      actions.getDeclareEntries().find(({ name }) => name === "active")?.value,
    ).toBe("('A', 'B')"),
  )
})

it("sends a variable named as something every object has", async () => {
  await mount(9919, { variables: expressions({ constructor: "1" }) })
  await settle()
  expect(actions.getDeclareEntries()).toEqual([
    { name: "constructor", value: "1" },
  ])
})

it("shows on the closed picker that All was cut", async () => {
  // Given a list with 6,000 values in the rows it reads, and more after them
  const many = Array.from({ length: 10_001 }, (_, i) => `S${i % 6000}`)
  await mount(
    9918,
    { variables: [list("sym", "SELECT symbol FROM t")] },
    { values: () => many },
  )
  await listsLoaded(9918)

  // Then the bar says so without opening it
  expect(button("@sym")).toHaveTextContent("All (first 6,000)")
})

describe("an agent, in an open notebook with a list that failed to load", () => {
  const symbols = "SELECT symbol FROM symbols"
  const setup = async (bufferId: number, { loadedBefore = false } = {}) => {
    // Given a list whose table did not exist when the notebook opened, and
    // does now
    const settings = { variables: [list("sym", symbols)] }
    if (loadedBefore) {
      const before = await mount(bufferId, settings, { values: () => ["OLD"] })
      await listsLoaded(bufferId)
      before.unmount()
    }
    let missing = true
    const server = await mount(bufferId, settings, {
      cells: [{ id: "c", position: 0, value: "SELECT @sym" }],
      fail: (sql) =>
        missing && sql === symbols ? "table does not exist" : undefined,
    })
    await waitFor(() =>
      expect(screen.getByLabelText("Variable errors")).toBeVisible(),
    )
    missing = false
    server.sent.length = 0
    const call = (name: string, args: object) =>
      dispatchTool(
        name,
        { buffer_id: bufferId, ...args },
        {} as Parameters<typeof dispatchTool>[2],
        () => undefined,
        { grantSchemaAccess: true, read: true, write: true },
        server.quest.validateQuery,
      )
    return { server, call }
  }
  const sentValues = () =>
    actions.getDeclareEntries().find(({ name }) => name === "sym")?.value

  it.each([
    ["without values", false],
    ["with its last values", true],
  ])("runs a cell %s after loading them again", async (_, loadedBefore) => {
    const { server, call } = await setup(9912, { loadedBefore })

    // When it runs the cell
    const run = await call("run_cell", { cell_id: "c" })

    // Then the list is loaded before the cell's query is sent
    expect(JSON.parse(run.content)).toMatchObject({ success: true })
    expect(server.reads).toEqual([symbols, "SELECT @sym"])
    expect(sentValues()).toBe("('A', 'B')")
  })

  it.each([
    ["without values", false],
    ["with its last values", true],
  ])("uses the values its apply reports for a list %s", async (_, before) => {
    const { server, call } = await setup(9913, { loadedBefore: before })

    // When it applies the notebook without changing a variable
    const applied = await call("apply_notebook_state", {
      variables: null,
      cells: [{ id: "c", preserve_value: true }],
    })

    // Then the list it reports is the one the cell ran with
    expect(JSON.parse(applied.content)).toMatchObject({
      variable_values: [{ name: "sym", count: 2 }],
      runs: [{ cellId: "c", success: true }],
    })
    expect(server.reads).toEqual([symbols, "SELECT @sym"])
    expect(await optionsOf(9913)).toHaveLength(1)
    expect(screen.queryByLabelText("Variable errors")).toBeNull()
  })
})

it("runs a cell with a global an agent set in the call before", async () => {
  // Given a notebook that uses a global
  await putGlobals(expressions({ sym: "'OLD'" }))
  const variablesSent: string[] = []
  const { quest } = await mount(
    9922,
    {},
    {
      cells: [{ id: "c", position: 0, value: "SELECT @sym" }],
      values: (_sql, variables) => {
        variablesSent.push(variables)
        return ["A"]
      },
    },
  )
  await settle()
  const call = (name: string, args: object) =>
    dispatchTool(
      name,
      args,
      {} as Parameters<typeof dispatchTool>[2],
      () => undefined,
      { grantSchemaAccess: true, read: true, write: true },
      quest.validateQuery,
    )

  // When one reply of the model changes it and runs the cell
  await act(async () => {
    await call("apply_global_variables", {
      expected_revision: 1,
      variables: [{ name: "sym", value: "'NEW'", authored: true }],
    })
    await call("run_cell", { buffer_id: 9922, cell_id: "c" })
  })

  // Then the cell reads the new value
  expect(variablesSent).toEqual(["@sym := 'NEW'"])
})

it("reads a list again for an agent once the notebook is closed", async () => {
  // Given a notebook closed after its list failed to load, on the last values
  const symbols = "SELECT symbol FROM symbols"
  const settings = { variables: [list("sym", symbols)] }
  const cells = [{ id: "c", position: 0, value: "SELECT @sym" }]
  const first = await mount(9920, settings, { cells, values: () => ["OLD"] })
  await listsLoaded(9920)
  first.unmount()
  const second = await mount(9920, settings, {
    cells,
    fail: (sql) => (sql === symbols ? "table is busy" : undefined),
  })
  await waitFor(() =>
    expect(screen.getByLabelText("Variable errors")).toBeVisible(),
  )
  expect(actions.getDeclareEntries()).toEqual([{ name: "sym", value: "'OLD'" }])
  second.unmount()

  // When the query works again and an agent reads the values of the notebook
  const server = await mount(9921, {})
  const { entries } = await resolveHeadlessDeclareEntries({
    bufferId: 9920,
    quest: server.quest as unknown as Client,
    settings,
    globals: { variables: [], revision: 0 },
    signal: new AbortController().signal,
    sql: "SELECT @sym",
  })

  // Then it gets the current ones
  expect(entries).toEqual([{ name: "sym", value: "('A', 'B')" }])
})

it("keeps a global saved while a time range change waits for its lists", async () => {
  // Given a list that depends on the time range
  const byTime = "SELECT v FROM t WHERE @timeFilter"
  const [venue, region] = expressions({ venue: "'X'", region: "'EU'" })
  await putGlobals([venue])
  let slow = false
  const server = await mount(
    9903,
    {
      variables: [list("sym", byTime)],
      timeRange: { from: "now-1h", to: "now" },
    },
    { hold: (sql) => slow && sql === byTime },
  )
  await listsLoaded(9903)

  // When the range changes, and an agent adds a global before the list loaded
  slow = true
  act(() => {
    void actions.setTimeRange({ from: "now-1d", to: "now" })
  })
  await waitFor(() => expect(server.held).not.toHaveLength(0))
  await act(() => replaceNotebookGlobals([venue, region], 1).then(() => {}))
  await waitFor(() => expect(globals.getVariables()).toHaveLength(2))
  await server.release()
  await waitFor(async () =>
    expect((await viewOf(9903))?.settings?.timeRange?.from).toBe("now-1d"),
  )

  // Then the console still has it, and so has storage after the next pick
  expect(globals.getVariables()).toEqual([venue, region])
  await act(() =>
    globals
      .updateVariable(
        "venue",
        (variable) => ({ ...variable, value: "'Y'" }) as NotebookVariable,
      )
      .then(() => undefined),
  )
  expect(await storedGlobals()).toEqual([{ ...venue, value: "'Y'" }, region])
})

it("loads a dependent list again for a global picked while an agent's change waits", async () => {
  // Given a list that depends on a global, whose values follow it
  const dependent = "SELECT v FROM t WHERE r = @region AND ts > @timeFrom"
  await putGlobals(expressions({ region: "'US'" }))
  let slow = false
  const server = await mount(
    9904,
    {
      variables: [list("sym", dependent)],
      timeRange: { from: "now-1h", to: "now" },
    },
    {
      hold: (sql, variables) =>
        slow && sql === dependent && variables.includes("'US'"),
      values: (_, variables) =>
        variables.includes("'EU'") ? ["DAX"] : ["SPX"],
    },
  )
  await listsLoaded(9904)
  const stored = async () =>
    (await optionsOf(9904)).map(({ options }) =>
      options.map(({ label }) => label),
    )
  expect(await stored()).toEqual([["SPX"]])

  // When an agent changes the time range, which loads the list again, and the
  // user picks another region before that answers
  slow = true
  const applying = dispatchTool(
    "apply_notebook_state",
    {
      buffer_id: 9904,
      variables: null,
      time_range: { from: "now-1d", to: "now" },
      cells: [{ id: "c", preserve_value: true }],
    },
    {} as Parameters<typeof dispatchTool>[2],
    () => undefined,
    { grantSchemaAccess: true, read: true, write: true },
    server.quest.validateQuery,
  )
  await waitFor(() => expect(server.held).not.toHaveLength(0))
  // A different tab saves SQL the agent explicitly asked to preserve.
  const peer = (await viewOf(9904))!
  await db.buffers.update(9904, {
    notebookViewState: {
      ...peer,
      cells: [{ ...peer.cells[0], value: "SELECT 2" }],
    },
  })
  act(() => actions.setVariableValues({ region: "'EU'" }))
  await waitFor(async () =>
    expect((await storedGlobals())?.[0]).toMatchObject({ value: "'EU'" }),
  )
  await waitFor(async () => expect(await stored()).toEqual([["DAX"]]))
  await server.release()
  expect((await applying).is_error).toBeFalsy()
  await settle()

  // Then the range and choices are saved without replacing the newer SQL
  expect((await viewOf(9904))?.cells[0].value).toBe("SELECT 2")
  expect((await viewOf(9904))?.settings?.timeRange?.from).toBe("now-1d")
  expect(await stored()).toEqual([["DAX"]])
  expect(
    actions.getDeclareEntries().find(({ name }) => name === "sym")?.value,
  ).toBe("'DAX'")
})

const removeGlobalInDialog = async (name: string) => {
  fireEvent.click(button(/^Variables/))
  const dialog = await screen.findByRole("dialog")
  const row = within(dialog)
    .getByText(`@${name}`)
    .closest<HTMLElement>("[data-hook='variable-row']")!
  fireEvent.click(row.querySelector("[data-hook='variable-delete']")!)
  fireEvent.click(button("Apply"))
}

it("writes the copies of a removed global only with the change itself", async () => {
  // Given a global another notebook uses, and a slow check
  const [symbol, venue] = expressions({ symbol: "'EURUSD'", venue: "'LMAX'" })
  await putGlobals([symbol, venue])
  await seedNotebookBuffer(9906, {
    cells: [{ id: "x", position: 0, value: "SELECT @symbol" }],
    settings: { variables: [] },
  })
  let slow = false
  const server = await mount(9905, { variables: [] }, { hold: () => slow })
  await settle()

  // When the user removes it, copies it there, and cancels during the check
  await removeGlobalInDialog("symbol")
  slow = true
  fireEvent.click(await screen.findByText("Copy to those notebooks"))
  await waitFor(() => expect(server.held).not.toHaveLength(0))
  fireEvent.click(button("Cancel"))
  await server.release()

  // Then nothing changed anywhere
  expect(await storedGlobals()).toEqual([symbol, venue])
  expect(await variablesOf(9906)).toEqual([])

  // And when the user lets it finish, both change
  await removeGlobalInDialog("symbol")
  fireEvent.click(await screen.findByText("Copy to those notebooks"))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(await storedGlobals()).toEqual([venue])
  expect(await variablesOf(9906)).toEqual([symbol])
})

it("keeps the dialog open with the reason when the server rejects a value", async () => {
  // Given a variable that works
  const [saved] = expressions({ a: "1" })
  const reason = "unbalanced 'case'"
  await mount(
    9907,
    { variables: [saved, ...expressions({ b: "2" })] },
    { fail: (sql) => (sql.includes("@a := case") ? reason : undefined) },
  )
  await settle()
  fireEvent.click(button(/^Variables/))
  await screen.findByRole("dialog")

  // When the user applies a value the server rejects
  fireEvent.change(screen.getByLabelText("Value"), {
    target: { value: "case when true then 1" },
  })
  fireEvent.click(screen.getByText("@b"))
  fireEvent.click(button("Apply"))

  // Then the dialog shows it on that variable, and the old value stays
  expect(await screen.findByText(`@a: ${reason}`)).toBeVisible()
  expect(screen.getByLabelText("Value")).toHaveValue("case when true then 1")
  expect((await variablesOf(9907))?.[0]).toEqual(saved)

  // And a corrected value applies
  fireEvent.change(screen.getByLabelText("Value"), { target: { value: "3" } })
  fireEvent.click(button("Apply"))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect((await variablesOf(9907))?.[0]).toMatchObject({ value: "3" })
})

it("offers the values of a list that has nothing selected yet", async () => {
  // Given a list without All and without a selection
  await mount(9908, {
    variables: [
      list("sym", "SELECT v FROM t", { includeAll: false, selected: [] }),
    ],
  })
  const picker = await screen.findByRole("button", { name: "@sym" })
  await settle()

  // When the user opens its picker
  fireEvent.pointerDown(picker)
  fireEvent.click(picker)

  // Then it asks for a value and offers those of the query
  expect(await screen.findByText("Select at least one value.")).toBeVisible()
  expect(screen.queryByText("No matching values")).toBeNull()
  expect(
    (await loadStoredOptions(notebookOptionsOwner(9908)))[0].options,
  ).toEqual([
    { value: "'A'", label: "A" },
    { value: "'B'", label: "B" },
  ])
})
