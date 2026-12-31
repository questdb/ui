// @vitest-environment jsdom
// Changes that wait for the server while something else is saved.
import "fake-indexeddb/auto"
import { Dexie } from "dexie"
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
  GLOBAL_OPTIONS_OWNER,
  loadStoredOptions,
  notebookOptionsOwner,
} from "../../../src/store/notebookOptions"
import { buildSnapshot } from "../../../src/utils/ai/notebookSnapshot"
import { dispatchTool } from "../../../src/utils/tools/dispatch"
import { createNotebookFreshness } from "../../../src/utils/notebooks/notebookFreshness"
import { registerNotebookAgentDeps } from "../../../src/utils/notebooks/notebookAIBridge"
import {
  applyNotebookStateTransition,
  updateCellTransition,
  withBoundNotebook,
} from "../../../src/utils/notebooks/notebookController"
import type { NotebookBatch } from "../../../src/utils/notebooks/notebookTransfer"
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
  TYPE_OPTIONS,
  type VariableType,
} from "../../../src/scenes/Editor/Notebook/variables/editor/variableTypes"
import {
  GlobalVariablesProvider,
  useGlobalVariablesActions,
  useGlobalVariablesState,
  type GlobalVariablesActions,
  type GlobalVariablesState,
} from "../../../src/scenes/Editor/Notebook/variables/globals/GlobalVariablesProvider"
import { seedNotebookBuffer } from "./support/seedNotebookBuffer"

// What Run all in an SQL tab hands to the notebook, and how often it did.
const runAll = vi.hoisted(() => ({
  batches: [] as NotebookBatch[],
  queued: 0,
}))
vi.mock("../../../src/providers/EditorProvider", () => {
  const editor = {
    updateBuffer: (id: number, patch: Partial<Buffer>) =>
      db.buffers.update(id, patch).then(() => undefined),
    takeNotebookBatch: () => runAll.batches.pop(),
    setTabsDisabled: () => undefined,
  }
  return {
    useEditor: () => ({ ...editor, notebookBatchQueued: runAll.queued }),
  }
})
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
// What an agent with Read is told of the notebook's query lists.
const listValues = async (id: number) => {
  const snapshot = await buildSnapshot(id, true)
  return snapshot?.status === "ok" ? snapshot.variable_values : undefined
}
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
          : query.startsWith("INSERT")
            ? { query, queryType: "INSERT" }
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

  // Then the edit is stored before the list has loaded, which an agent can see
  await waitFor(async () =>
    expect((await viewOf(9901))?.cells[0].value).toBe("SELECT 2"),
  )
  expect(await listValues(9901)).toEqual([{ name: "sym", refreshing: true }])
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
  fireEvent.change(field, { target: { value: "upper('xlon')" } })
  fireEvent.blur(field)
  act(() => actions.setVariableValues({ region: "'EU'" }))
  act(() => actions.updateCell("c", { value: "SELECT 2" }))
  await waitFor(() => expect(server.held).not.toHaveLength(0))
  server.unmount()

  // Then all of it is stored
  await waitFor(async () =>
    expect(await variablesOf(9910)).toEqual([
      {
        name: "venue",
        kind: "text",
        value: "upper('xlon')",
        valueAuthored: true,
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

it.each(["waits for a list", "is about to be written", "was just written"])(
  "makes an agent's edit once when the user leaves while it %s",
  async (moment) => {
    // Given an agent's new cell and time range, behind a list that still loads
    const slow = "SELECT slow FROM t"
    const timeRange = { from: "now-1d", to: "now" }
    const server = await mount(
      9917,
      { variables: [list("sym", slow)] },
      { hold: (sql) => sql === slow },
    )
    await waitFor(() => expect(server.held).not.toHaveLength(0))
    const leave = () => Dexie.ignoreTransaction(() => server.unmount())
    let runs = 0
    const applying = withBoundNotebook(9917, (controller) =>
      controller.mutate((parts) => {
        runs++
        // The open notebook runs an edit once to see what it changes, and
        // again as it writes it.
        if (runs === 2 && moment === "is about to be written") leave()
        if (runs === 2 && moment === "was just written") queueMicrotask(leave)
        return applyNotebookStateTransition(
          parts,
          {
            timeRange,
            cells: [{ id: "c", preserveValue: true }, { value: "" }],
          },
          () => "unrequested",
        )
      }),
    )
    await settle()

    // When the user leaves the notebook
    if (moment === "waits for a list") leave()
    await server.release()

    // Then the agent hears that the edit is made, and it is stored once
    const { applied } = await applying
    await settle()
    const stored = await viewOf(9917)
    expect(stored?.settings?.timeRange).toEqual(timeRange)
    expect(stored?.cells).toHaveLength(2)
    expect(applied).toEqual({
      added: [stored?.cells[1].id],
      updated: ["c"],
      deleted: [],
    })
  },
)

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

  const failures = [
    {
      values: "without values",
      loadedBefore: false,
      failure: { error: "table does not exist" },
    },
    {
      values: "with its last values",
      loadedBefore: true,
      failure: {
        count: 1,
        fetched_at: expect.any(Number) as number,
        last_refresh_error: "table does not exist",
      },
    },
  ]
  it.each(
    [
      { tool: "run_cell", args: { cell_id: "c" }, done: { success: true } },
      {
        tool: "add_cell",
        args: { sql: "SELECT @sym", run: true },
        done: { ran: true },
      },
    ].flatMap((run) => failures.map((list) => ({ ...run, ...list }))),
  )(
    "$tool runs a cell after loading a list $values again",
    async ({ tool, args, done, loadedBefore, failure }) => {
      // Which it reads in the state of the notebook, without a request
      const { server, call } = await setup(9912, { loadedBefore })
      expect(await listValues(9912)).toEqual([{ name: "sym", ...failure }])
      expect(server.sent).toEqual([])

      // When it runs the cell
      const run = await call(tool, args)

      // Then the list is loaded before the cell's query is sent
      expect(JSON.parse(run.content)).toMatchObject(done)
      expect(server.reads).toEqual([symbols, "SELECT @sym"])
      expect(sentValues()).toBe("('A', 'B')")
      expect(await listValues(9912)).toEqual([
        { name: "sym", count: 2, fetched_at: expect.any(Number) as number },
      ])
    },
  )

  it("is alone in that: a run that the console starts for the user reads none again", async () => {
    const { server } = await setup(9914)

    // When the console runs a cell of an imported tab or a dashboard
    const gate = { kind: "autoRun", initiator: "user" } as const
    await act(() => actions.runCell("c", undefined, undefined, false, gate))

    // Then only the cell is sent
    expect(server.reads).toEqual(["SELECT @sym"])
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

it.each([
  ["in the call before", false, "'BUY'"],
  ["just before the user picked another", true, "'SELL'"],
])("runs a cell with a global an agent set %s", async (_, isPicked, side) => {
  // Given a notebook with a list that reads a global
  await putGlobals(expressions({ sym: "'OLD'", side: "'BUY'" }))
  const value = "SELECT @by_sym"
  const variablesSent: string[] = []
  const { quest } = await mount(
    9922,
    { variables: [list("by_sym", "SELECT v FROM t WHERE s = @sym")] },
    {
      cells: [{ id: "c", position: 0, value }],
      values: (sql, variables) => {
        if (sql === value) variablesSent.push(variables)
        return [variables.includes("'NEW'") ? "of NEW" : "of OLD"]
      },
    },
  )
  await listsLoaded(9922)
  const call = (name: string, args: object) =>
    dispatchTool(
      name,
      args,
      {} as Parameters<typeof dispatchTool>[2],
      () => undefined,
      { grantSchemaAccess: true, read: true, write: true },
      quest.validateQuery,
    )
  // The pick is stored before the console has read what the agent stored.
  const { updating } = db.notebook_globals.hook
  const pick = () => {
    updating.unsubscribe(pick)
    Dexie.ignoreTransaction(
      () =>
        void globals.updateVariable(
          "side",
          (variable) => ({ ...variable, value: side }) as NotebookVariable,
        ),
    )
  }
  if (isPicked) updating.subscribe(pick)

  // When one reply of the model changes it and runs the cell
  await act(async () => {
    await call("apply_global_variables", {
      expected_revision: 1,
      variables: [
        { name: "sym", value: "'NEW'", authored: true },
        { name: "side" },
      ],
    })
    await call("run_cell", { buffer_id: 9922, cell_id: "c" })
  })

  // Then the cell reads the new values, and so does the list
  expect(variablesSent).toEqual([
    `@sym := 'NEW'\n, @side := ${side}\n, @by_sym := 'of NEW'`,
  ])
})

it("runs all with a shared value whose check got no answer, and a list that reads it", async () => {
  // Given a value that is typed while the server cannot be reached
  await putGlobals([
    { name: "sym", kind: "text", value: "'OLD'", valueAuthored: true },
    list("by_sym", "SELECT v FROM t WHERE s = @sym"),
  ])
  const value = "SELECT @by_sym"
  const sent: string[] = []
  let isLost = false
  await mount(
    9929,
    {},
    {
      cells: [{ id: "c", position: 0, value }],
      fail: () => {
        if (isLost) throw new TypeError("Failed to fetch")
        return undefined
      },
      values: (sql, variables) => {
        if (sql === value) sent.push(variables)
        return [variables.includes("'NEW'") ? "of NEW" : "of OLD"]
      },
    },
  )
  await waitFor(() => expect(globals.getDeclareEntries()).toHaveLength(2))
  isLost = true
  await act(async () => {
    await globals.updateVariable(
      "sym",
      (sym) => ({ ...sym, value: "upper('NEW')" }) as NotebookVariable,
    )
  })
  expect(globals.getState().errors).toMatchObject({ sym: "Failed to fetch" })

  // When it can be reached again, and the user presses Run all
  isLost = false
  const cells = [{ id: "c", sql: value }]
  runAll.batches.push({ cells, stopAfterFailure: true })
  runAll.queued++
  act(() => actions.updateCell("c", { name: "All" }))

  // Then the statement has both
  await waitFor(() =>
    expect(sent).toEqual(["@sym := upper('NEW')\n, @by_sym := 'of NEW'"]),
  )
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

const SYMBOLS = "SELECT symbol FROM symbols"
const WRITE = "INSERT INTO t SELECT @sym"
const REWRITTEN = { value: "SELECT 1" }
const runAsAgent = (
  bufferId: number,
  { quest }: Awaited<ReturnType<typeof mount>>,
) =>
  dispatchTool(
    "run_cell",
    { buffer_id: bufferId, cell_id: "c" },
    {} as Parameters<typeof dispatchTool>[2],
    () => undefined,
    { grantSchemaAccess: true, read: true, write: true },
    quest.validateQuery,
  )
it.each([
  {
    edit: "the user rewrites the cell on screen",
    during: SYMBOLS,
    isOpened: true,
    change: () => actions.updateCell("c", REWRITTEN),
    told: { interruption: "cell_changed" },
  },
  {
    edit: "the user deletes the cell on screen",
    during: WRITE,
    isOpened: true,
    change: () => actions.deleteCell("c"),
    told: { cancelled: "cell_deleted" },
  },
  {
    edit: "an agent rewrites the stored cell",
    during: SYMBOLS,
    isOpened: false,
    change: () =>
      withBoundNotebook(9930, ({ mutate }) =>
        mutate((parts) => updateCellTransition(parts, 9930, "c", REWRITTEN)),
      ),
    told: { interruption: "cell_changed" },
  },
])(
  "does not send the write of a closed notebook when $edit during $during",
  async ({ during, isOpened, change, told }) => {
    // Given a closed notebook, and a server that is slow to answer one request
    const settings = { variables: [list("sym", SYMBOLS)] }
    const cells = [
      { id: "c", position: 0, value: WRITE },
      { id: "d", position: 1, value: "SELECT 2" },
    ]
    const hold = (sql: string) => sql === during
    const server = await mount(9930, settings, { cells, hold })
    await settle()
    server.unmount()
    server.sent.length = 0

    // When the cell changes while an agent's run of it waits for the answer
    const run = runAsAgent(9930, server)
    await waitFor(() => expect(server.sent).toContain(during))
    if (isOpened) await mount(9930, settings, { cells })
    await act(() => Promise.resolve(change()))
    await server.release()

    // Then nothing is written, and the agent is told why
    expect(JSON.parse((await run).content)).toMatchObject({
      success: false,
      queryCount: 0,
      note: expect.stringContaining("Run NOT started") as string,
      ...told,
    })
    expect(server.reads).not.toContain(WRITE)
  },
)

it.each([
  { edit: "deletes the cell", isUndone: false },
  { edit: "deletes the cell and brings it back", isUndone: true },
])(
  "sends no more of a closed notebook's script once the user opens it and $edit",
  async ({ isUndone }) => {
    // Given an agent's run of a closed notebook, which waits for its first write
    const first = "INSERT INTO log SELECT @sym"
    const settings = { variables: [list("sym", SYMBOLS)] }
    const cells = [
      { id: "c", position: 0, value: `${first}; ${WRITE}` },
      { id: "d", position: 1, value: "SELECT 2" },
    ]
    // The check of a statement carries no variables here, only its run does.
    const hold = (sql: string, variables: string) =>
      sql === first && variables !== ""
    const server = await mount(9931, settings, { cells, hold })
    await settle()
    server.unmount()
    const run = runAsAgent(9931, server)
    await waitFor(() => expect(server.reads).toContain(first))

    // When the user opens the notebook and deletes the cell
    await mount(9931, settings, { cells })
    act(() => actions.deleteCell("c"))
    if (isUndone) act(() => expect(actions.undo().kind).toBe("inserted"))
    await server.release()

    // Then the second write is not sent, and the agent is told which one ran
    expect(JSON.parse((await run).content)).toMatchObject({
      success: false,
      results: ["success", "cancelled"],
      unverified: true,
    })
    expect(server.reads).not.toContain(WRITE)
  },
)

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
  // The user types SQL that the agent explicitly asked to preserve.
  act(() => actions.updateCell("c", { value: "SELECT 2" }))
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

it("tells an agent the values that were stored when a shared variable changed meanwhile", async () => {
  // Given a list that reads a shared variable and the time range
  const dependent = "SELECT v FROM t WHERE r = @region AND ts > @timeFrom"
  await putGlobals(expressions({ region: "'US'" }))
  let slow = false
  const server = await mount(
    9928,
    {
      variables: [list("sym", dependent)],
      timeRange: { from: "now-1h", to: "now" },
    },
    {
      hold: (sql) => slow && sql === dependent,
      values: (_, variables) =>
        variables.includes("'EU'") ? ["DAX", "CAC"] : ["SPX"],
    },
  )
  await listsLoaded(9928)

  // When another tab stores another region while an agent's range is checked
  slow = true
  const applying = dispatchTool(
    "apply_notebook_state",
    {
      buffer_id: 9928,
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
  await act(() =>
    replaceNotebookGlobals(expressions({ region: "'EU'" }), 1).then(() => {}),
  )
  await server.release()

  // Then the answer counts what is in use, not the read that was dropped
  const { content } = await applying
  await settle()
  expect(JSON.parse(content)).toMatchObject({
    variable_values: [{ name: "sym", count: 2 }],
  })
  expect(actions.getDeclareEntries()).toContainEqual({
    name: "sym",
    value: "('CAC', 'DAX')",
  })
})

const removeGlobalInDialog = async (...names: string[]) => {
  fireEvent.click(button(/^Variables/))
  const dialog = await screen.findByRole("dialog")
  for (const name of names) {
    const row = within(dialog)
      .getByText(`@${name}`)
      .closest<HTMLElement>("[data-hook='variable-row']")!
    fireEvent.click(row.querySelector("[data-hook='variable-delete']")!)
  }
  fireEvent.click(button("Apply"))
}

it("refuses Copy everywhere if one destination would lose a shared input", async () => {
  // Given two notebooks using a derived global, one with a later local @venue
  const shared = expressions({ venue: "1", market: "@venue + 1" })
  const local = expressions({ VENUE: "100" })
  const cells = [{ id: "x", position: 0, value: "SELECT @market" }]
  await putGlobals(shared)
  await seedNotebookBuffer(9924, { cells, settings: { variables: [] } })
  await seedNotebookBuffer(9925, { cells, settings: { variables: local } })
  await mount(9923, {})
  await waitFor(() => expect(globals.getVariables()).toEqual(shared))

  // When removing both shared definitions together
  await removeGlobalInDialog("market", "venue")
  fireEvent.click(await screen.findByText("Copy to those notebooks"))

  // Then the user can resolve the collision before anything is removed
  expect(await screen.findByText(/@market needs global @venue/)).toBeVisible()
  expect(await storedGlobals()).toEqual(shared)
  expect(await variablesOf(9924)).toEqual([])
  expect(await variablesOf(9925)).toEqual(local)
})

it("writes the copies of a removed global only with the change itself", async () => {
  // Given a global another notebook uses, and a slow check
  const [symbol, venue] = expressions({ symbol: "'EURUSD'", venue: "'LMAX'" })
  await putGlobals([symbol, venue])
  await seedNotebookBuffer(9906, {
    cells: [{ id: "x", position: 0, value: "SELECT @symbol" }],
    settings: { variables: [] },
  })
  const own = expressions({ n: "2" })
  await seedNotebookBuffer(9926, {
    cells: [{ id: "c", position: 0, value: "SELECT @symbol, @n" }],
    settings: { variables: own },
  })
  let slow = false
  const server = await mount(9905, { variables: [] }, { hold: () => slow })
  await settle()
  const notebookFreshness = createNotebookFreshness()
  const call = (name: string, bufferId: number, edit: object = {}) =>
    dispatchTool(
      name,
      { buffer_id: bufferId, ...edit },
      {} as Parameters<typeof dispatchTool>[2],
      () => undefined,
      { grantSchemaAccess: true, read: true, write: true },
      server.quest.validateQuery,
      undefined,
      { notebookFreshness },
    )
  await act(async () => {
    for (const id of [9906, 9926]) {
      await call("get_notebook_state", id)
      expect(notebookFreshness.assertFresh(id)).toBe("fresh")
    }
  })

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
  expect(notebookFreshness.assertFresh(9906)).toBe("fresh")

  // And when the user lets it finish, both change
  await removeGlobalInDialog("symbol")
  fireEvent.click(await screen.findByText("Copy to those notebooks"))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(await storedGlobals()).toEqual([venue])
  expect(await variablesOf(9906)).toEqual([symbol])
  expect(notebookFreshness.assertFresh(9906)).toBe("stale")

  // An edit prepared before Copy cannot erase the second notebook's copy either
  const replay = await call("apply_notebook_state", 9926, {
    variables: [{ name: "n", value: "3" }],
    cells: [{ id: "c", preserve_value: true }],
  })
  expect(JSON.parse(replay.content)).toMatchObject({ error_code: "stale" })
  expect(await variablesOf(9926)).toEqual([symbol, ...own])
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

const waitingLocal: Record<VariableType, NotebookVariable> = {
  fixed: expressions({ VENUE: "@input" })[0],
  text: { kind: "text", name: "VENUE", value: "" },
  custom: list("VENUE", "", {
    source: { type: "custom", entries: "1,2" },
    includeAll: false,
    selected: [],
  }),
}

it.each(TYPE_OPTIONS)(
  "keeps a waiting local $label from exposing a shared value on reopen",
  async ({ value }) => {
    // Given an imported local without a value, and an earlier global using its namesake
    await putGlobals(expressions({ venue: "99", market: "@venue + 1" }))
    const sent: string[] = []
    await mount(
      9927,
      {
        variables: [
          { kind: "text", name: "input", value: "" },
          waitingLocal[value],
        ],
      },
      {
        cells: [
          {
            id: "c",
            position: 0,
            value: "SELECT @venue; SELECT @venue, @market",
          },
        ],
        values: (_, variables) => {
          sent.push(variables)
          return ["A"]
        },
      },
    )
    await waitFor(() => expect(globals.getVariables()).toHaveLength(2))
    await waitFor(() =>
      expect(button(/Variables \(/)).toHaveAttribute("aria-busy", "false"),
    )

    // When the notebook runs before the user supplies a value
    await act(async () => {
      await actions.runCell("c")
    })

    // Then @market has its private global input, and @venue has no value
    expect(sent).toEqual([
      "@__global_venue := 99\n, @market := @__global_venue + 1",
      "@__global_venue := 99\n, @market := @__global_venue + 1",
    ])
  },
)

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

it("aborts in-flight time-range global list fetches and clears stale options when leaving the last notebook", async () => {
  // Given a global query list referencing @timeFrom with a slow validateQuery
  const byTime = "SELECT symbol FROM t WHERE ts > @timeFrom"
  await putGlobals([list("g_time", byTime)])
  await seedNotebookBuffer(9940, {
    cells: [{ id: "c", position: 0, value: "SELECT 1" }],
    settings: { timeRange: { from: "now-1h", to: "now" } },
  })
  await seedNotebookBuffer(9941, {
    cells: [{ id: "c", position: 0, value: "SELECT 1" }],
    settings: {},
  })
  const signals: AbortSignal[] = []
  let queryRawCalls = 0
  let resolveValidate!: () => void
  const validateHeld = new Promise<void>((resolve) => {
    resolveValidate = resolve
  })
  const slowQuest = {
    validateQuery: (query: string, signal?: AbortSignal) => {
      if (signal) signals.push(signal)
      return new Promise((resolve, reject) => {
        signal?.addEventListener("abort", () =>
          reject(new DOMException("Aborted", "AbortError")),
        )
        void validateHeld.then(() =>
          resolve({ query, columns: [], timestamp: -1 }),
        )
      })
    },
    queryRaw: (_query: string) => {
      queryRawCalls += 1
      return {
        queryId: `q${queryRawCalls}`,
        promise: Promise.resolve({
          type: Type.DQL,
          columns: [{ name: "symbol", type: "SYMBOL" }],
          dataset: [["AAPL"]],
          count: 1,
          timestamp: -1,
        }),
      }
    },
    abort: () => undefined,
  } as unknown as Client
  let globalState!: GlobalVariablesState
  const StateProbe = () => {
    globalState = useGlobalVariablesState()
    return null
  }
  const context = {
    questExecution: new QueryExecutionManager(),
    quest: slowQuest,
  } as unknown as React.ContextType<typeof QuestContext>
  let setTab!: React.Dispatch<
    React.SetStateAction<"ranged" | "none" | "unranged">
  >
  const Shell = () => {
    const [tab, updateTab] = React.useState<"ranged" | "none" | "unranged">(
      "ranged",
    )
    setTab = updateTab
    return (
      <QuestContext.Provider value={context}>
        <GlobalVariablesProvider>
          <StateProbe />
          {tab === "ranged" && (
            <NotebookProvider
              bufferId={9940}
              initialState={{
                cells: [{ id: "c", position: 0, value: "SELECT 1" }],
                settings: { timeRange: { from: "now-1h", to: "now" } },
              }}
            >
              <Probe />
            </NotebookProvider>
          )}
          {tab === "unranged" && (
            <NotebookProvider
              bufferId={9941}
              initialState={{
                cells: [{ id: "c", position: 0, value: "SELECT 1" }],
                settings: {},
              }}
            >
              <Probe />
            </NotebookProvider>
          )}
        </GlobalVariablesProvider>
      </QuestContext.Provider>
    )
  }

  // When a ranged notebook opens and the user leaves it before the fetch settles
  renderWithRedux(<Shell />)
  await waitFor(() => expect(signals.length).toBeGreaterThan(0))
  act(() => setTab("none"))

  // Then the in-flight time-range fetch is aborted immediately and writes nothing
  expect(signals.every((signal) => signal.aborted)).toBe(true)
  resolveValidate()
  await settle()
  expect(queryRawCalls).toBe(0)
  expect(await loadStoredOptions(GLOBAL_OPTIONS_OWNER)).toEqual([])
  expect(globalState.waiting).toContain("g_time")

  // And after a settled ranged notebook unmounts, opening a no-time-range notebook
  // does not retain the old time-range options
  act(() => setTab("ranged"))
  await waitFor(() =>
    expect(globalState.listOptions.g_time?.options).toEqual([
      { value: "'AAPL'", label: "AAPL" },
    ]),
  )
  act(() => setTab("none"))
  expect(globalState.listOptions.g_time?.options).toEqual([])
  expect(globalState.waiting).toContain("g_time")
  act(() => setTab("unranged"))
  expect(globalState.listOptions.g_time?.options).toEqual([])
  expect(globalState.waiting).toContain("g_time")
})

it("returns true on a no-op global updateVariable so TextPicker never latches a stuck error", async () => {
  // Given a global text variable shown in VariablesBar
  await putGlobals([
    { name: "city", kind: "text", value: "'Paris'", valueAuthored: true },
  ])
  await mount(9942, {})
  const input = await screen.findByDisplayValue("'Paris'")

  // When a no-op update runs directly or while a commit is in flight
  let noopResult = false
  let missingResult = true
  await act(async () => {
    noopResult = await globals.updateVariable("city", (v) => ({ ...v }))
    missingResult = await globals.updateVariable("missing", (v) => v)
  })
  expect(noopResult).toBe(true)
  expect(missingResult).toBe(false)

  // And when commit 1 is pending in storage and the user edits away and back before blur
  let releasePut!: () => void
  const putGate = new Promise<void>((resolve) => {
    releasePut = resolve
  })
  const origPut = db.notebook_globals.put.bind(db.notebook_globals)
  const putSpy = vi
    .spyOn(db.notebook_globals, "put")
    .mockImplementationOnce((...args) =>
      Dexie.Promise.resolve(putGate).then(() => origPut(...args)),
    )
  fireEvent.change(input, { target: { value: "'Rome'" } })
  fireEvent.keyDown(input, { key: "Enter" })
  await waitFor(() => expect(putSpy).toHaveBeenCalledTimes(1))
  fireEvent.change(input, { target: { value: "'Rome2'" } })
  fireEvent.change(input, { target: { value: "'Rome'" } })
  fireEvent.blur(input)
  await act(async () => {
    releasePut()
    await new Promise((r) => setTimeout(r, 20))
  })
  putSpy.mockRestore()

  // Then no stuck error latches and a later external update shows cleanly
  expect(screen.queryByText("This value was not applied.")).toBeNull()
  await act(() =>
    replaceNotebookGlobals([
      { name: "city", kind: "text", value: "'Berlin'", valueAuthored: true },
    ]).then(() => undefined),
  )
  await waitFor(() => expect(input).toHaveValue("'Berlin'"))
})

it("does not let a stale in-flight global query-list fetch overwrite redefined C2 options", async () => {
  // Given a global query list @g running Q1, with a slow refresh F1 in flight in queryRaw
  const q1 = "SELECT a FROM q1"
  const q2 = "SELECT b FROM q2"
  await putGlobals([list("g", q1)])
  let holdQ1Reads = false
  let q1Validates = 0
  const server = await mount(
    9943,
    {},
    {
      hold: (sql) => {
        if (!holdQ1Reads || sql !== q1) return false
        q1Validates += 1
        // Hold the second call (queryRaw), letting classifyOptionQuery's validateQuery pass.
        return q1Validates > 1
      },
      values: (sql) => (sql === q2 ? ["C2_VAL"] : ["C1_VAL"]),
    },
  )
  await waitFor(async () =>
    expect(await loadStoredOptions(GLOBAL_OPTIONS_OWNER)).toHaveLength(1),
  )
  holdQ1Reads = true
  act(() => globals.refreshOptions("g"))
  await waitFor(() => expect(server.held).not.toHaveLength(0))

  // When VariablesDialog redefines @g to Q2 and F1's queryRaw resolves right as
  // keepListValues persists C2 (before adoptVariables aborts F1)
  const { creating } = db.notebook_options.hook
  const releaseOnOptionsWrite = () => {
    creating.unsubscribe(releaseOnOptionsWrite)
    Dexie.ignoreTransaction(() => {
      holdQ1Reads = false
      server.held.splice(0).forEach((resolve) => resolve())
    })
  }
  creating.subscribe(releaseOnOptionsWrite)
  await act(async () => {
    const outcome = await actions.applyVariables(
      [],
      [list("g", q2)],
      new AbortController().signal,
      () => undefined,
    )
    expect(outcome).toEqual({ kind: "stored" })
  })
  await settle()

  // Then db.notebook_options keeps C2 and get_global_variables reports its metadata
  const rows = await loadStoredOptions(GLOBAL_OPTIONS_OWNER)
  expect(rows).toHaveLength(1)
  expect(rows[0].options.map((o) => o.value)).toEqual(["'C2_VAL'"])
  expect(rows[0].context).toContain(q2)
  const snapshot = await dispatchTool(
    "get_global_variables",
    {},
    {} as Parameters<typeof dispatchTool>[2],
    () => undefined,
    { grantSchemaAccess: true, read: true, write: true },
    server.quest.validateQuery,
  )
  expect(JSON.parse(snapshot.content)).toMatchObject({
    variable_values: [
      { name: "g", count: 1, fetched_at: expect.any(Number) as number },
    ],
  })
})

it("preserves concurrently refreshed global and local options across unrelated Applies", async () => {
  // Given a cached global query list @g_list ('G_OLD'), a local query list @l_list ('L_OLD'),
  // a global expression @g_expr, and a local expression @loc
  const globalSql = "SELECT v FROM g_table"
  const localSql = "SELECT v FROM l_table"
  let globalVal = "G_OLD"
  let localVal = "L_OLD"
  await putGlobals([
    list("g_list", globalSql),
    ...expressions({ g_expr: "'G1'" }),
  ])
  let holdValidateMatch: string | null = null
  const server = await mount(
    9944,
    {
      variables: [list("l_list", localSql), ...expressions({ loc: "'A'" })],
      timeRange: { from: "now-1h", to: "now" },
    },
    {
      hold: (sql) =>
        holdValidateMatch !== null && sql.includes(holdValidateMatch),
      values: (sql) => (sql === globalSql ? [globalVal] : [localVal]),
    },
  )
  await waitFor(async () => {
    expect(
      (await loadStoredOptions(GLOBAL_OPTIONS_OWNER))[0]?.options.map(
        (o) => o.value,
      ),
    ).toEqual(["'G_OLD'"])
    expect((await optionsOf(9944))[0]?.options.map((o) => o.value)).toEqual([
      "'L_OLD'",
    ])
  })

  // When a local-only Apply starts and @g_list refreshes to 'G_REFRESHED' while it waits
  holdValidateMatch = "@loc"
  let applying!: Promise<unknown>
  act(() => {
    applying = actions.applyVariables(
      [list("l_list", localSql), ...expressions({ loc: "'B'" })],
      globals.getVariables(),
      new AbortController().signal,
      () => undefined,
    )
  })
  await waitFor(() => expect(server.held).not.toHaveLength(0))
  globalVal = "G_REFRESHED"
  await act(async () => {
    await new Promise((r) => setTimeout(r, 5))
    globals.refreshOptions("g_list")
  })
  await waitFor(async () =>
    expect(
      (await loadStoredOptions(GLOBAL_OPTIONS_OWNER))[0]?.options.map(
        (o) => o.value,
      ),
    ).toEqual(["'G_REFRESHED'"]),
  )
  holdValidateMatch = null
  await act(async () => {
    server.held.splice(0).forEach((resolve) => resolve())
    await applying
  })

  // Then local-only Apply does not revert db.notebook_options back to 'G_OLD'
  expect(
    (await loadStoredOptions(GLOBAL_OPTIONS_OWNER))[0]?.options.map(
      (o) => o.value,
    ),
  ).toEqual(["'G_REFRESHED'"])

  // And a closed-notebook headless run binds 'G_REFRESHED' with zero extra fetches
  server.reads.length = 0
  const { entries } = await resolveHeadlessDeclareEntries({
    bufferId: 9944,
    quest: server.quest as unknown as Client,
    settings: {
      variables: [list("l_list", localSql), ...expressions({ loc: "'B'" })],
    },
    globals: {
      variables: [
        list("g_list", globalSql),
        ...expressions({ g_expr: "'G1'" }),
      ],
      revision: 1,
    },
    signal: new AbortController().signal,
    sql: "SELECT @g_list",
  })
  expect(server.reads).toEqual([])
  expect(entries).toContainEqual({ name: "g_list", value: "'G_REFRESHED'" })

  // And a global-only Apply does not revert a concurrent local refresh of @l_list
  holdValidateMatch = "@g_expr"
  let applyingGlobal!: Promise<unknown>
  act(() => {
    applyingGlobal = actions.applyVariables(
      actions.getVariables() ?? [],
      [list("g_list", globalSql), ...expressions({ g_expr: "'G2'" })],
      new AbortController().signal,
      () => undefined,
    )
  })
  await waitFor(() => expect(server.held).not.toHaveLength(0))
  localVal = "L_REFRESHED"
  await act(async () => {
    await new Promise((r) => setTimeout(r, 5))
    actions.refreshVariableOptions("l_list")
  })
  await waitFor(async () =>
    expect((await optionsOf(9944))[0]?.options.map((o) => o.value)).toEqual([
      "'L_REFRESHED'",
    ]),
  )
  holdValidateMatch = null
  await server.release()
  await applyingGlobal
  expect((await optionsOf(9944))[0]?.options.map((o) => o.value)).toEqual([
    "'L_REFRESHED'",
  ])

  // And a time-range Apply also keeps concurrently refreshed non-time global options
  globalVal = "G_REFRESHED_2"
  await act(async () => {
    await new Promise((r) => setTimeout(r, 5))
    globals.refreshOptions("g_list")
  })
  await waitFor(async () =>
    expect(
      (await loadStoredOptions(GLOBAL_OPTIONS_OWNER))[0]?.options.map(
        (o) => o.value,
      ),
    ).toEqual(["'G_REFRESHED_2'"]),
  )
  await act(() => actions.setTimeRange({ from: "now-2h", to: "now" }))
  expect(
    (await loadStoredOptions(GLOBAL_OPTIONS_OWNER))[0]?.options.map(
      (o) => o.value,
    ),
  ).toEqual(["'G_REFRESHED_2'"])
})

it("setTimeRange prunes stale local options when a time-dependent list fails or waits while keeping independent local options", async () => {
  // Given a notebook with a time-dependent list @rangeValue and an independent list @steady
  const rangeSql = "SELECT cast(@timeFrom as string) AS v FROM variable_ranges"
  const steadySql = "SELECT 'OK' AS v"
  let failRange = false
  let rangeAnswer = "R1"
  await mount(
    9945,
    {
      variables: [list("rangeValue", rangeSql), list("steady", steadySql)],
      timeRange: { from: "2025-01-01", to: "2025-01-02" },
    },
    {
      fail: (sql) =>
        failRange && sql === rangeSql
          ? "table does not exist [table=variable_ranges]"
          : undefined,
      values: (sql) => (sql === rangeSql ? [rangeAnswer] : ["OK"]),
    },
  )
  await waitFor(async () =>
    expect((await optionsOf(9945)).map((row) => row.name).sort()).toEqual([
      "rangeValue",
      "steady",
    ]),
  )

  // When the backing table disappears and the user applies a new range preset
  failRange = true
  await act(() => actions.setTimeRange({ from: "now-1h", to: "now" }))

  // Then @rangeValue's stale cached row is deleted while @steady remains intact
  expect((await optionsOf(9945)).map((row) => row.name)).toEqual(["steady"])

  // And when the table returns, applying another preset repopulates @rangeValue,
  // then clearing the time range deletes @rangeValue again while keeping @steady
  failRange = false
  rangeAnswer = "R2"
  await act(() => actions.setTimeRange({ from: "now-6h", to: "now" }))
  expect((await optionsOf(9945)).map((row) => row.name).sort()).toEqual([
    "rangeValue",
    "steady",
  ])

  await act(() => actions.setTimeRange(null))
  expect((await optionsOf(9945)).map((row) => row.name)).toEqual(["steady"])
})
