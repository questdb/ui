// @vitest-environment jsdom
// The state of a variable, and who waits for it.
//
// The tables cross what can happen to a notebook with the lists it has, and
// with who can wait for them. The real providers, pickers, storage and refresh
// engine run; only the server is a stand-in. It holds the queries of the table
// `slow` until it is released. The values of a list follow from the variables
// sent with its query, so a statement that is sent a list's values for another
// input shows it by itself.
//
// Expected results come from one rule: a statement waits for a variable it
// names while an answer can still change the value of that variable, and for
// nothing else. A pick, a click or a typed value waits for nothing.
import "fake-indexeddb/auto"
import React, { useState } from "react"
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { VirtuosoMockContext } from "react-virtuoso"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderWithRedux } from "../../../src/test/renderWithRedux"
import { expressions } from "../../../src/test/variables"
import { db } from "../../../src/store/db"
import type { Buffer } from "../../../src/store/buffers"
import type {
  CellResult,
  ListVariable,
  NotebookSettings,
  NotebookVariable,
  NotebookViewState,
  TimeRange,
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
  useNotebookVariablesState,
  type NotebookActions,
} from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import {
  CellRefreshEngine,
  type CellRefreshDeps,
} from "../../../src/scenes/Editor/Notebook/cellRefresh/cellRefreshEngine"
import { useCellRefresh } from "../../../src/scenes/Editor/Notebook/cellRefresh/CellRefreshContext"
import { useCellVirtualizationEngine } from "../../../src/scenes/Editor/Notebook/cellVirtualization/CellVirtualizationContext"
import { statementKeysFor } from "../../../src/scenes/Editor/Notebook/statementIdentity"
import { VariablesBar } from "../../../src/scenes/Editor/Notebook/variables/bar/VariablesBar"
import { VariablesDialog } from "../../../src/scenes/Editor/Notebook/variables/editor/VariablesDialog"
import { withSelection } from "../../../src/scenes/Editor/Notebook/variables/variableSelection"
import {
  GlobalVariablesProvider,
  useGlobalVariablesActions,
  useGlobalVariablesState,
  type GlobalVariablesActions,
} from "../../../src/scenes/Editor/Notebook/variables/globals/GlobalVariablesProvider"
import { buildSnapshot } from "../../../src/utils/ai/notebookSnapshot"
import { registerNotebookAgentDeps } from "../../../src/utils/notebooks/notebookAIBridge"
import { dispatchTool } from "../../../src/utils/tools/dispatch"
import {
  applyNotebookStateTransition,
  withBoundNotebook,
} from "../../../src/utils/notebooks/notebookController"
import type { Client } from "../../../src/utils/questdb/client"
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

// ── The console ───────────────────────────────────────────────────────────

type Scope = "notebook" | "shared"
const SCOPES: Scope[] = ["notebook", "shared"]
const HOUR: TimeRange = { from: "now-1h", to: "now" }
const DAY: TimeRange = { from: "now-24h", to: "now" }
const NOTEBOOK = 9960

const option = (value: string) => ({ value: `'${value}'`, label: value })
const custom = (
  name: string,
  labels: string[],
  selected: string[],
  patch: Partial<ListVariable> = {},
): ListVariable => ({
  name,
  kind: "list",
  source: {
    type: "custom",
    entries: labels.map((label) => `'${label}' as ${label}`).join(", "),
  },
  sort: "none",
  multi: false,
  includeAll: true,
  all: { mode: "list" },
  selected: selected.map(option),
  ...patch,
})
const query = (
  name: string,
  sql: string,
  patch: Partial<ListVariable> = {},
): ListVariable => ({
  ...custom(name, [], []),
  source: { type: "query", query: sql },
  selected: "all",
  ...patch,
})

type Read = { sql: string; variables: string }
const valueIn = (variables: string, name: string) =>
  new RegExp(`@${name} := ([^\\n]*?)(?:,?\\n|,? ?$)`).exec(variables)?.[1]

// What a query returns: the table, with the inputs that the query names.
const rowsOf = ({ sql, variables }: Read): string[] => {
  const table = /FROM (\w+)/.exec(sql)?.[1]
  if (!table) return ["1"]
  if (table === "empty") return []
  if (table === "moving") return server.moving
  if (table === "halved") return ["A", HALF]
  if (table === "huge") return Array.from({ length: 10_001 }, (_, i) => `H${i}`)
  const inputs = [...sql.matchAll(/@(\w+)/g)].map(([, name]) =>
    name === "timeFilter"
      ? (/-(\d+), @timeTo/.exec(variables)?.[1] ?? "?")
      : (valueIn(variables, name) ?? "?").replace(/\W/g, ""),
  )
  return ["1", "2"].map((n) => [table, ...inputs, n].join("_"))
}

const LOST = new TypeError("Failed to fetch")
// What is left of an emoji that was cut in two, by the regex of a list or in a
// file. The client cannot send it: a URL has no way to write it.
const HALF = "\ud83d"
const server = {
  onRead: undefined as ((read: Read) => void) | undefined,
  holding: false,
  // Holds the checks of values too.
  holdingChecks: false,
  held: [] as Array<() => void>,
  failing: new Set<string>(),
  reads: [] as Read[],
  // The rows of the table `moving`, in the order in which it returns them.
  moving: [] as string[],
  // How the check of a value ends, if not with an answer.
  lost: undefined as unknown,
  // The server refuses a value with this text.
  refused: undefined as string | undefined,
  checks: [] as string[],
}
const tableOf = (sql: string) => /FROM (\w+)/.exec(sql)?.[1] ?? ""
const quest = {
  validateQuery: (sql: string) =>
    new Promise((resolve, reject) => {
      encodeURIComponent(sql)
      const error = server.failing.has(tableOf(sql))
        ? `${tableOf(sql)} is busy`
        : server.refused && sql.includes(server.refused)
          ? "It is refused"
          : undefined
      if (sql.startsWith("DECLARE")) {
        server.checks.push(sql)
        // It drops a request that is too long.
        if (sql.length > 32_000) return reject(LOST)
        if (server.lost !== undefined) return reject(server.lost as Error)
      }
      const answer = () =>
        resolve(
          error
            ? { query: sql, error, position: 0 }
            : { query: sql, columns: [], timestamp: -1 },
        )
      if (server.holdingChecks) server.held.push(answer)
      else answer()
    }),
  queryRaw: (sql: string, { variables = "" } = {}) => {
    const read = { sql, variables }
    server.reads.push(read)
    server.onRead?.(read)
    const dataset = rowsOf(read).map((value) => [value])
    return {
      queryId: `q${server.reads.length}`,
      promise: new Promise((resolve) => {
        encodeURIComponent(sql + variables)
        const answer = () =>
          resolve({
            type: Type.DQL,
            query: sql,
            columns: [{ name: "v", type: "SYMBOL" }],
            dataset,
            count: dataset.length,
            timestamp: -1,
          })
        if (server.holding && tableOf(sql) === "slow") server.held.push(answer)
        else answer()
      }),
    }
  },
  abort: () => undefined,
}

// All that a test waits for is in this process, so it needs turns of the event
// loop and not time: a busy machine gets as far in them as an idle one.
const pause = (turns = 50) =>
  act(async () => {
    for (let turn = 0; turn < turns; turn++)
      await new Promise((r) => setImmediate(r))
  })
// Timers and the time of day move only by `pass`, however long a test takes.
const withClock = async (
  steps: (pass: (ms: number) => Promise<unknown>) => Promise<void>,
) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
  try {
    await steps((ms) => act(() => vi.advanceTimersByTimeAsync(ms)))
  } finally {
    vi.useRealTimers()
  }
}
// Until nothing loads any more.
const quiet = async () => {
  await pause()
  await waitFor(() => {
    expect(state?.variablesPending).toBe(false)
    for (const lists of [state.listOptions, sharedState.listOptions])
      for (const { status } of Object.values(lists))
        expect(status).not.toBe("loading")
  })
  await pause()
}
const release = async () => {
  server.holding = server.holdingChecks = false
  // One list can wait for the values of another.
  for (let round = 0; round < 3; round++) {
    server.held.splice(0).forEach((answer) => answer())
    await pause()
  }
}

let actions: NotebookActions
let shared: GlobalVariablesActions
let state: ReturnType<typeof useNotebookVariablesState>
let sharedState: ReturnType<typeof useGlobalVariablesState>
let cellRefresh: NonNullable<ReturnType<typeof useCellRefresh>>
let bands: NonNullable<ReturnType<typeof useCellVirtualizationEngine>>
let showNotebook: (view: { id: number; view: NotebookViewState } | null) => void

const Probe = () => {
  actions = useNotebookActions()
  state = useNotebookVariablesState()
  cellRefresh = useCellRefresh()!
  bands = useCellVirtualizationEngine()!
  return null
}
// The console: shared variables live as long as it, a notebook only while its
// tab is in front.
const Console = () => {
  const [open, setOpen] = useState<Parameters<typeof showNotebook>[0]>(null)
  showNotebook = setOpen
  shared = useGlobalVariablesActions()
  sharedState = useGlobalVariablesState()
  return (
    open && (
      <NotebookProvider
        key={open.id}
        bufferId={open.id}
        initialState={open.view}
      >
        <VariablesDialog />
        <VariablesBar />
        <Probe />
      </NotebookProvider>
    )
  )
}

const store = async (
  id: number,
  settings: NotebookSettings,
  statements: string[] = [],
) => {
  await seedNotebookBuffer(id, {
    cells: statements.map((value, position) => ({
      id: value,
      position,
      value,
    })),
    settings,
  })
}
const storeShared = (variables: NotebookVariable[]) =>
  db.notebook_globals.put({ id: "globals", variables, revision: 1 })
const startConsole = () => {
  const context = {
    questExecution: new QueryExecutionManager(),
    quest,
  } as unknown as React.ContextType<typeof QuestContext>
  registerNotebookAgentDeps({ getQuest: () => quest as unknown as Client })
  return renderWithRedux(
    <QuestContext.Provider value={context}>
      <VirtuosoMockContext.Provider
        value={{ viewportHeight: 352, itemHeight: 32 }}
      >
        <GlobalVariablesProvider>
          <Console />
        </GlobalVariablesProvider>
      </VirtuosoMockContext.Provider>
    </QuestContext.Provider>,
  )
}
const openNotebook = async (id: number | null) => {
  const view =
    id === null ? undefined : (await db.buffers.get(id))!.notebookViewState!
  act(() => showNotebook(id === null ? null : { id, view: view! }))
  await pause()
}

const storedVariables = async (scope: Scope) =>
  (scope === "shared"
    ? (await getNotebookGlobals())?.variables
    : (await db.buffers.get(NOTEBOOK))?.notebookViewState?.settings
        ?.variables) ?? []
const picksOf = (variables: NotebookVariable[], name: string) => {
  const found = variables.find((variable) => variable.name === name)
  if (found?.kind !== "list") return found?.value
  return found.selected === "all"
    ? "all"
    : found.selected.map(({ label }) => label).join(", ")
}
const storedPick = async (scope: Scope, name: string) =>
  picksOf(await storedVariables(scope), name)
const shownPick = (name: string) =>
  screen.getByRole("button", { name: `@${name}` }).textContent
const pickIn = async (name: string, ...values: string[]) => {
  fireEvent.click(screen.getByRole("button", { name: `@${name}` }))
  for (const value of values)
    fireEvent.click(await screen.findByRole("option", { name: value }))
}
const closePicker = (name: string) =>
  fireEvent.click(
    screen.getByRole("button", { name: `@${name}`, hidden: true }),
  )
const readsOf = (sql: string) => server.reads.filter((read) => read.sql === sql)
const lastValue = (sql: string, name: string) => {
  const last = readsOf(sql).at(-1)
  return last && valueIn(last.variables, name)
}
const run = (sql: string) => act(() => void actions.runCell(sql))
// Rows of a cell that reports no bands are dropped after a while, so a cell is
// scrolled to before it runs, and is never only made visible.
const scrollTo = (cells: string[]) =>
  act(() => {
    for (const id of cells) {
      cellRefresh.setVisible(id, true)
      bands.reportMountBand(id, true, 0)
      bands.reportRetainBand(id, true)
    }
  })
// Opens the console again, with the results of these cells.
const reopen = async (cells: string[], ended = "success") => {
  cleanup()
  await waitFor(async () => {
    const saved = (await db.buffers.get(NOTEBOOK))?.notebookViewState
    for (const { lastRunStatus } of saved!.cells)
      expect(lastRunStatus).toBe(ended)
  })
  startConsole()
  await openNotebook(NOTEBOOK)
  scrollTo(cells)
}

beforeEach(async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }))
  Object.assign(server, {
    onRead: undefined,
    holding: false,
    holdingChecks: false,
    held: [],
    reads: [],
    lost: undefined,
    refused: undefined,
    checks: [],
  })
  server.failing.clear()
  await db.open()
  await Promise.all([
    db.buffers.clear(),
    db.notebook_globals.clear(),
    db.notebook_options.clear(),
  ])
})
afterEach(() => {
  server.holding = server.holdingChecks = false
  server.held.splice(0).forEach((answer) => answer())
  cleanup()
})

// ── Who waits ─────────────────────────────────────────────────────────────

// `up` is picked; `slow` reads it; `quick` answers at once; `chosen` reads the
// slow table too but has a value picked; `side` has nothing to do with them.
const SLOW = "SELECT v FROM slow WHERE u = @up AND @timeFilter"
const listsOf = (scope: Scope): NotebookVariable[] => [
  custom("up", ["A", "B"], ["A"]),
  query("slow", SLOW),
  query("chosen", "SELECT c FROM slow WHERE u = @up", {
    selected: [option("C")],
  }),
  query("quick", "SELECT v FROM quick"),
  custom(`side_${scope}`, ["x", "y"], ["x"]),
]
const STATEMENTS = [
  "SELECT 1",
  "SELECT @up",
  "SELECT @quick",
  "SELECT @chosen",
  "SELECT @side_notebook",
  "SELECT @side_shared",
  "SELECT @slow",
  "SELECT @slow, @side_notebook, @side_shared",
]
const needsSlow = (sql: string) => sql.startsWith("SELECT @slow")
const WAITS_FOR_ONE = STATEMENTS.at(-1)!

const openLists = async (scope: Scope, { holding = false } = {}) => {
  const other = scope === "shared" ? "notebook" : "shared"
  const side = custom(`side_${other}`, ["x", "y"], ["x"])
  await storeShared(scope === "shared" ? listsOf(scope) : [side])
  await store(
    NOTEBOOK,
    {
      timeRange: HOUR,
      variables: scope === "notebook" ? listsOf(scope) : [side],
    },
    STATEMENTS,
  )
  startConsole()
  await openNotebook(NOTEBOOK)
  await quiet()
  if (!holding) return
  // It was open before, so its lists have values from then.
  cleanup()
  server.holding = true
  startConsole()
  await openNotebook(NOTEBOOK)
}
const changedUp = (variables: NotebookVariable[]) =>
  variables.map((variable) =>
    variable.name === "up" && variable.kind === "list"
      ? withSelection(variable, [option("B")])
      : variable,
  )

type Happening = {
  name: string
  // Of the lists that load.
  scopes: Scope[]
  start: (scope: Scope) => unknown
  // Not stored yet: the statements that name what it changes wait as well. This
  // one is modal: nothing can be picked meanwhile.
  undecided?: string[]
  // The value `slow` has at the end.
  slow: string
}
const values = (up: string, hours: string) =>
  `('slow_${up}_${hours}_1', 'slow_${up}_${hours}_2')`
const HAPPENINGS: Happening[] = [
  {
    name: "the notebook opens",
    scopes: ["notebook", "shared"],
    start: () => undefined,
    slow: values("A", "1"),
  },
  {
    name: "a value is picked",
    scopes: ["notebook"],
    start: () => pickIn("up", "B"),
    slow: values("B", "1"),
  },
  {
    name: "a value is clicked in a cell",
    scopes: ["notebook"],
    start: () => act(() => actions.setVariableValues({ up: "'B'" })),
    slow: values("B", "1"),
  },
  {
    name: "Refresh values is pressed",
    scopes: ["notebook"],
    start: () => act(() => actions.refreshVariableOptions("slow")),
    slow: values("A", "1"),
  },
  {
    name: "a time range is applied",
    scopes: ["notebook"],
    start: () =>
      act(() => {
        actions.setTimeRange(DAY).catch(() => undefined)
      }),
    slow: values("A", "24"),
  },
  {
    name: "the dialog applies a value",
    scopes: ["notebook"],
    start: () =>
      act(() => {
        const local = state.settings.variables ?? []
        actions
          .applyVariables(
            changedUp(local),
            shared.getVariables(),
            new AbortController().signal,
            () => undefined,
          )
          .catch(() => undefined)
      }),
    undecided: ["SELECT @up"],
    slow: values("B", "1"),
  },
  {
    name: "another tab stores a value",
    scopes: ["shared"],
    start: () => replaceNotebookGlobals(changedUp(shared.getVariables()), 1),
    slow: values("B", "1"),
  },
]

describe("while the values of a list load", () => {
  it.each(
    HAPPENINGS.flatMap((happening) =>
      happening.scopes.map(
        (scope) => [happening.name, scope, happening] as const,
      ),
    ),
  )(
    "%s (%s): only the cells that need them wait",
    async (name, scope, { start, undecided = [], slow }) => {
      // Given
      await openLists(scope, { holding: name === "the notebook opens" })
      server.holding = true
      await start(scope)
      await pause()
      server.reads = []

      // When the user runs every cell
      for (const sql of STATEMENTS) run(sql)
      await pause()

      // Then
      const waiting = STATEMENTS.filter((sql) => readsOf(sql).length === 0)
      expect(waiting).toEqual(
        STATEMENTS.filter((sql) => needsSlow(sql) || undecided.includes(sql)),
      )

      // When the user picks other values for the next run, and the list loads
      if (undecided.length === 0) {
        await pickIn("side_notebook", "y")
        await pickIn("side_shared", "y")
      }
      await release()

      // Then each cell has what it reads, as it was when it was run
      await waitFor(() => expect(lastValue("SELECT @slow", "slow")).toBe(slow))
      expect(lastValue("SELECT @up", "up")).toBe(
        slow.includes("_B_") ? "'B'" : "'A'",
      )
      await waitFor(() => expect(readsOf(WAITS_FOR_ONE)).toHaveLength(1))
      expect(
        ["slow", "side_notebook", "side_shared"].map((name) =>
          lastValue(WAITS_FOR_ONE, name),
        ),
      ).toEqual([slow, "'x'", "'x'"])
    },
  )

  it.each(
    SCOPES.flatMap((scope) => SCOPES.map((picked) => [scope, picked] as const)),
  )(
    "when a notebook opens (%s): a pick of a %s variable that has nothing to do with them takes effect",
    async (scope, picked) => {
      // Given a cell that shows rows for the first value
      const side = `side_${picked}`
      const statement = `SELECT @${side}`
      await openLists(scope, { holding: true })
      scrollTo(STATEMENTS)
      run(statement)
      await pause()
      server.reads = []

      // When
      await pickIn(side, "y")
      await pause()

      // Then it is on screen, in storage and in the cell that uses it
      expect({
        shown: shownPick(side),
        stored: await storedPick(picked, side),
        read: lastValue(statement, side),
      }).toEqual({ shown: "y", stored: "y", read: "'y'" })

      // And the lists are read all the same
      await release()
      run("SELECT @slow")
      await waitFor(() =>
        expect(lastValue("SELECT @slow", "slow")).toBe(values("A", "1")),
      )
      expect(await storedPick(picked, side)).toBe("y")
    },
  )

  it.each(SCOPES)(
    "a pick (%s) is on screen and in storage, and a second one keeps it",
    async (scope) => {
      // Given a list that several values can be picked in, which a slow one reads
      const region = custom("region", ["A", "B", "C"], ["A"], { multi: true })
      const variables = [
        region,
        query("slow", "SELECT v FROM slow WHERE u IN @region"),
      ]
      await storeShared(scope === "shared" ? variables : [])
      await store(NOTEBOOK, {
        variables: scope === "notebook" ? variables : [],
      })
      startConsole()
      await openNotebook(NOTEBOOK)
      await quiet()
      server.holding = true

      // When the user ticks B, closes the list, and does the same with C
      await pickIn("region", "B")
      closePicker("region")
      await pause()
      const first = [shownPick("region"), await storedPick(scope, "region")]
      await pickIn("region", "C")
      closePicker("region")
      await pause()

      // Then
      await release()
      expect({
        first,
        second: await storedPick(scope, "region"),
        slow: valuesOf("slow"),
      }).toEqual({
        first: ["A, B", "A, B"],
        second: "A, B, C",
        slow: ["slow_ABC_1", "slow_ABC_2"],
      })
    },
  )

  it("two lists are read side by side", async () => {
    // Given a slow list above a quick one
    await store(NOTEBOOK, {
      variables: [
        query("slow", "SELECT v FROM slow"),
        query("quick", "SELECT v FROM quick"),
      ],
    })
    startConsole()
    await openNotebook(NOTEBOOK)
    await quiet()
    cleanup()

    // When it is opened again
    server.holding = true
    startConsole()
    await openNotebook(NOTEBOOK)

    // Then the quick one has its values, and only the slow one loads
    expect([statusOf("slow"), statusOf("quick")]).toEqual([
      "Loading values...",
      "2 values",
    ])
  })
})

// ── What a run is sent that waited ────────────────────────────────────────

describe("a run that waits for a list", () => {
  const statement = "SELECT @slow, @up, @side, @typed, @blank, @timeFrom"
  const names = ["slow", "up", "side", "typed", "blank", "timeFrom"]
  const listOf = (up: string) => `('slow_${up}_1', 'slow_${up}_2')`
  const hoursAgo = (hours: number) => `dateadd('h', -${hours}, @timeTo)`
  // The values on screen as it is started. The check of `typed` is on its way.
  const START = {
    slow: listOf("A"),
    up: "'A'",
    side: "'x'",
    typed: "upper('2')",
    blank: undefined,
    timeFrom: hoursAgo(1),
  }
  const type = (name: string, value: string) => {
    const field = screen.getByLabelText(`@${name}`)
    fireEvent.change(field, { target: { value } })
    fireEvent.blur(field)
  }

  let scopeOfRun: Scope
  // As the Variables dialog.
  const apply = async (
    change: (variables: NotebookVariable[]) => NotebookVariable[],
    scope = scopeOfRun,
  ) => {
    server.holdingChecks = false
    const own = state.settings.variables ?? []
    const variables = { notebook: own, shared: shared.getVariables() }
    variables[scope] = change(variables[scope])
    await act(() =>
      actions.applyVariables(
        variables.notebook,
        variables.shared,
        new AbortController().signal,
        () => undefined,
      ),
    )
  }
  const without = (variables: NotebookVariable[], name: string) =>
    variables.filter((variable) => variable.name !== name)

  type Values = Partial<Record<keyof typeof START, string>>
  type Meanwhile = {
    name: string
    scopes?: Scope[]
    initialLocal?: NotebookVariable[]
    change: () => unknown
    // What it is sent, and what is on screen by then, where that is not START.
    sent?: Values
    screen: Values
  }
  const MEANWHILE: Meanwhile[] = [
    {
      name: "other values and another time range",
      change: async () => {
        await pickIn("side", "y")
        type("typed", "'3'")
        await act(() => actions.setTimeRange(DAY))
      },
      screen: { side: "'y'", typed: "'3'", timeFrom: hoursAgo(24) },
    },
    {
      name: "a time range of the cell",
      scopes: ["notebook"],
      change: () =>
        act(() => actions.setCellTime(statement, { timeRange: DAY })),
      screen: { timeFrom: hoursAgo(24) },
    },
    {
      name: "a variable that is deleted",
      change: () => apply((variables) => without(variables, "side")),
      screen: { side: undefined },
    },
    {
      name: "a variable that hides a shared one",
      scopes: ["shared"],
      initialLocal: [custom("side", ["x", "y"], ["x"])],
      change: () =>
        apply(() => [custom("side", ["x", "y"], ["y"])], "notebook"),
      screen: { side: "'y'" },
    },
    {
      name: "another value of the list itself",
      change: () => pickIn("slow", "slow_A_2"),
      screen: { slow: "'slow_A_2'" },
    },
    // It had none when it was started.
    {
      name: "a value that it lacked",
      change: () => type("blank", "'4'"),
      sent: { blank: "'4'" },
      screen: { blank: "'4'" },
    },
    // Then nothing returns the values of the list for the value from the start.
    {
      name: "a value that the list reads, and another one",
      change: async () => {
        await pickIn("up", "B")
        await pickIn("side", "y")
      },
      sent: { slow: listOf("B"), up: "'B'", side: "'y'" },
      screen: { slow: listOf("B"), up: "'B'", side: "'y'" },
    },
  ]
  it.each(
    MEANWHILE.flatMap((meanwhile) =>
      (meanwhile.scopes ?? SCOPES).map(
        (scope) => [meanwhile.name, scope, meanwhile] as const,
      ),
    ),
  )(
    "leaves %s for the next one (%s)",
    async (_, scope, { initialLocal, change, sent, screen: shown }) => {
      // Given a cell that is run before the check and the list are answered
      scopeOfRun = scope
      const variables: NotebookVariable[] = [
        custom("up", ["A", "B"], ["A"]),
        query("slow", "SELECT v FROM slow WHERE u = @up"),
        custom("side", ["x", "y"], ["x"]),
        { name: "typed", kind: "text", value: "'1'", valueAuthored: true },
        { name: "blank", kind: "text", value: "" },
      ]
      await storeShared(scope === "shared" ? variables : [])
      await store(
        NOTEBOOK,
        {
          timeRange: HOUR,
          variables: scope === "notebook" ? variables : (initialLocal ?? []),
          autoRefreshDefault: false,
        },
        [statement],
      )
      startConsole()
      await openNotebook(NOTEBOOK)
      await quiet()
      scrollTo([statement])
      server.holding = server.holdingChecks = true
      act(() => {
        const lists = scope === "shared" ? shared.refreshOptions : undefined
        ;(lists ?? actions.refreshVariableOptions)("slow")
      })
      type("typed", "upper('2')")
      await pause()
      server.reads = []
      run(statement)
      await pause()
      expect(readsOf(statement)).toEqual([])

      // When something else is set before that
      await change()
      await pause()
      await release()
      await quiet()

      // Then it is sent the values from its start, and is read again for those
      // on screen, as after a pick while it runs
      const reads = readsOf(statement).map(({ variables: values }) =>
        Object.fromEntries(names.map((name) => [name, valueIn(values, name)])),
      )
      const first = { ...START, ...sent }
      const last = { ...START, ...shown }
      expect(reads).toEqual(
        JSON.stringify(first) === JSON.stringify(last)
          ? [first]
          : [first, last],
      )
    },
  )
})

// ── One state per variable ────────────────────────────────────────────────

const optionsState = (name: string) =>
  state.listOptions[name] ?? sharedState.listOptions[name]
const valuesOf = (name: string) =>
  optionsState(name)?.options.map(({ label }) => label) ?? []
// The line under the values in the picker, without the age of the values.
const statusOf = (name: string) => {
  const picker = screen.getByRole("button", { name: `@${name}`, hidden: true })
  fireEvent.click(picker)
  const text = document
    .querySelector(`[data-hook="variable-list-status-${name}"]`)
    ?.textContent?.replace(/, (less|about|\d).*$/, "")
  fireEvent.click(picker)
  return text
}

// What an agent with Read is told of a list of the notebook.
const toldOf = async (name: string) => {
  const snapshot = await buildSnapshot(NOTEBOOK, true)
  const told =
    snapshot?.status === "ok"
      ? snapshot.variable_values?.find((list) => list.name === name)
      : undefined
  return (
    told?.error ??
    (told?.last_refresh_error &&
      `not read again: ${told.last_refresh_error}`) ??
    `${told?.count} values`
  )
}

type ListState = {
  name: string
  list: ListVariable
  scopes: Scope[]
  // A Textbox without a value, @blank, is above it.
  isBelowBlank?: true
  // The server refuses the query, from the first time or after one good read.
  fails?: "always" | "later"
  status: string
  offered: number
  // What a cell that names the list is sent; undefined when it has no value.
  sent: string | undefined
  told: string
  marked?: boolean
}
const NO_ROWS =
  "The query returned no values. Cells that use @it fail until it has values."
const BLANK = "@blank has no value yet. Give it a value first."
const STATES: ListState[] = [
  {
    name: "without rows, on All",
    list: query("it", "SELECT v FROM empty"),
    scopes: ["notebook"],
    status: NO_ROWS,
    offered: 0,
    sent: undefined,
    told: NO_ROWS,
  },
  {
    name: "with values, nothing picked",
    list: query("it", "SELECT v FROM t", { includeAll: false, selected: [] }),
    scopes: ["notebook"],
    status: "Select at least one value.",
    offered: 2,
    sent: undefined,
    told: "Select at least one value.",
    marked: false,
  },
  {
    name: "with a picked value, whose All lacks an input",
    list: query("it", "SELECT v FROM t", {
      all: { mode: "custom", value: "@blank" },
      selected: [option("t_1")],
    }),
    isBelowBlank: true,
    scopes: ["notebook"],
    status: "2 values",
    offered: 2,
    sent: "'t_1'",
    told: BLANK,
  },
  {
    name: "failed, on All",
    list: query("it", "SELECT v FROM t"),
    scopes: ["notebook"],
    fails: "always",
    status: "t is busy",
    offered: 0,
    sent: undefined,
    told: "t is busy",
  },
  {
    name: "failed after a good read",
    list: query("it", "SELECT v FROM t"),
    scopes: ["notebook"],
    fails: "later",
    status: "t is busy",
    offered: 2,
    sent: "('t_1', 't_2')",
    told: "not read again: t is busy",
  },
  {
    name: "failed after a good read, with nothing picked",
    list: query("it", "SELECT v FROM t", { includeAll: false, selected: [] }),
    scopes: ["notebook"],
    fails: "later",
    status: "t is busy",
    offered: 2,
    sent: undefined,
    told: "t is busy",
  },
  {
    name: "failed, with a picked value",
    list: query("it", "SELECT v FROM t", { selected: [option("Z")] }),
    scopes: ["notebook"],
    fails: "always",
    status: "t is busy",
    offered: 0,
    sent: "'Z'",
    told: "t is busy",
  },
  {
    name: "waiting for a time range",
    list: query("it", "SELECT v FROM t WHERE @timeFilter"),
    scopes: ["notebook", "shared"],
    status: "Set a time range first.",
    offered: 0,
    sent: undefined,
    told: "Set a time range first.",
  },
]

const AFTERWARDS: [string, (scope: Scope) => Promise<unknown>][] = [
  ["it loads", () => Promise.resolve()],
  ["another notebook variable is picked", () => pickIn("side_notebook", "y")],
  ["another shared variable is picked", () => pickIn("side_shared", "y")],
  [
    "a shared variable is stored elsewhere",
    () =>
      replaceNotebookGlobals([
        ...shared.getVariables(),
        ...expressions({ added: "1" }),
      ]),
  ],
]

describe.each(STATES)(
  "a list $name",
  ({
    list,
    scopes,
    isBelowBlank,
    fails,
    status,
    offered,
    sent,
    told,
    marked,
  }) => {
    it.each(scopes)("(%s) stays what it is", async (scope) => {
      // Given the list, below variables that have nothing to do with it
      const own: NotebookVariable[] = [
        ...(isBelowBlank
          ? [{ name: "blank", kind: "text", value: "" } as const]
          : []),
        list,
      ]
      const side = (name: Scope) => custom(`side_${name}`, ["x", "y"], ["x"])
      await storeShared([side("shared"), ...(scope === "shared" ? own : [])])
      await store(
        NOTEBOOK,
        {
          variables: [side("notebook"), ...(scope === "notebook" ? own : [])],
        },
        ["SELECT @it"],
      )
      if (fails === "always") server.failing.add("t")
      startConsole()
      await openNotebook(NOTEBOOK)
      await quiet()
      if (fails === "later") {
        server.failing.add("t")
        act(() => actions.refreshVariableOptions("it"))
        await quiet()
      }
      const expected = {
        status,
        offered,
        sent,
        // The Variables button has an error mark, except for a shared list that
        // only waits or a list waiting for the user to select a value.
        marked: marked ?? scope === "notebook",
        read: false,
        // An agent reads the lists of the notebook, not the shared ones.
        told: scope === "notebook" ? told : undefined,
      }

      const seen: Record<string, typeof expected> = {}
      for (const [what, change] of AFTERWARDS) {
        // When
        server.reads = []
        await change(scope)
        await quiet()

        // Then the picker, the button, a cell and an agent agree on its state,
        // and it is not read again
        const [line, reads] = [
          statusOf("it") ?? "",
          readsOf(sqlOf(list)).length,
        ]
        await act(async () => void (await actions.runCell("SELECT @it")))
        seen[what] = {
          status: line,
          offered: valuesOf("it").length,
          sent: lastValue("SELECT @it", "it"),
          marked: screen.queryByLabelText("Variable errors") !== null,
          read: what !== "it loads" && reads > 0,
          told: scope === "shared" ? undefined : await toldOf("it"),
        }
      }
      expect(seen).toEqual(
        Object.fromEntries(AFTERWARDS.map(([what]) => [what, expected])),
      )
    })
  },
)

it("shows no red warning icon in the variables bar for an unselected notebook list, but flags a missing time range", async () => {
  // Given a notebook with unselected custom and query lists plus a query list waiting for a time range
  await store(
    NOTEBOOK,
    {
      variables: [
        custom("venue", ["LSE", "XETR"], [], { includeAll: false }),
        query("qvenue", "SELECT v FROM t", { includeAll: false, selected: [] }),
        query("needs_time", "SELECT v FROM t WHERE @timeFilter"),
      ],
    },
    ["SELECT @venue"],
  )
  startConsole()
  await openNotebook(NOTEBOOK)
  await quiet()

  // When inspecting all three list pickers in the variables bar
  const venueTrigger = document.querySelector(
    '[data-hook="variable-list-venue"]',
  )
  const qvenueTrigger = document.querySelector(
    '[data-hook="variable-list-qvenue"]',
  )
  const timeTrigger = document.querySelector(
    '[data-hook="variable-list-needs_time"]',
  )

  // Then only the broken missing-time-range list carries a warning icon (2 SVGs vs chevron-only 1 SVG)
  expect(venueTrigger?.querySelectorAll("svg")).toHaveLength(1)
  expect(qvenueTrigger?.querySelectorAll("svg")).toHaveLength(1)
  expect(timeTrigger?.querySelectorAll("svg")).toHaveLength(2)
})
const sqlOf = (variable: ListVariable) =>
  variable.source.type === "query" ? variable.source.query : ""

// ── Read again ────────────────────────────────────────────────────────────

// All stands for a set of values. A query without ORDER BY can return the same
// ones in another order, which changes nothing but the order in the picker.
describe("a list on All that is read again", () => {
  const below = "SELECT v FROM t WHERE u IN @it"
  const cells = ["SELECT @it", "SELECT @below"]
  const AGAIN: [string, (scope: Scope) => Promise<void>][] = [
    [
      "by Refresh values",
      async (scope) => {
        const { refreshOptions } = shared
        act(() =>
          scope === "shared"
            ? refreshOptions("it")
            : actions.refreshVariableOptions("it"),
        )
        await quiet()
      },
    ],
    [
      "as the console opens",
      async () => {
        await reopen(cells)
        await quiet()
      },
    ],
  ]
  const ANSWERS: [string, string[], number, Scope[]][] = [
    ["the same", ["b", "c", "a"], 0, ["notebook"]],
    ["the same in another order", ["c", "a", "b"], 0, SCOPES],
    ["another value", ["b", "c", "d"], 1, ["notebook"]],
  ]
  it.each(
    AGAIN.flatMap(([by, again]) =>
      ANSWERS.flatMap(([what, rows, reads, scopes]) =>
        scopes.map(
          (scope) => [by, what, scope, { again, rows, reads }] as const,
        ),
      ),
    ),
  )("%s, with %s (%s)", async (by, _, scope, { again, rows, reads }) => {
    // Given cells with rows for the list, and for one that reads it
    const lists = [query("it", "SELECT v FROM moving"), query("below", below)]
    server.moving = ["b", "c", "a"]
    await storeShared(scope === "shared" ? lists : [])
    await store(
      NOTEBOOK,
      {
        variables: scope === "notebook" ? lists : [],
        autoRefreshDefault: false,
      },
      cells,
    )
    startConsole()
    await openNotebook(NOTEBOOK)
    await quiet()
    scrollTo(cells)
    for (const sql of cells) run(sql)
    await quiet()

    // When
    server.reads = []
    server.moving = rows
    await again(scope)
    await quiet()

    // Then only other values make something else read again. As the console
    // opens, each list is read once in any case.
    expect(valuesOf("it")).toEqual(rows)
    expect({
      below: readsOf(below).length,
      cells: cells.map((sql) => readsOf(sql).length),
    }).toEqual({
      below: by === "by Refresh values" ? reads : 1,
      cells: [reads, reads],
    })
  })
})

// ── A check without an answer ─────────────────────────────────────────────

// It says nothing about the value: what uses the value next asks once more. An
// answer that refuses it stays.
describe("a typed value whose check got no answer", () => {
  // The server is not asked about a literal.
  const called = (text: string) => `upper('${text}')`
  const statement = "SELECT @typed, @derived, @by_typed"
  const open = async (scope: Scope, statements = [statement]) => {
    const variables: NotebookVariable[] = [
      { name: "typed", kind: "text", value: "'1'", valueAuthored: true },
      ...expressions({ derived: "upper(@typed)" }),
      query("by_typed", "SELECT v FROM t WHERE u = @typed"),
    ]
    const side = custom("side", ["x", "y"], ["x"])
    await storeShared(scope === "shared" ? variables : [])
    await store(
      NOTEBOOK,
      {
        variables: [...(scope === "notebook" ? variables : []), side],
        autoRefreshDefault: false,
      },
      statements,
    )
    startConsole()
    await openNotebook(NOTEBOOK)
    await quiet()
    scrollTo(statements)
    for (const sql of statements) run(sql)
    await quiet()
  }
  const field = () => screen.getByLabelText<HTMLInputElement>("@typed")
  const enter = (value?: string) => {
    if (value) fireEvent.change(field(), { target: { value } })
    fireEvent.keyDown(field(), { key: "Enter" })
  }
  const errors = () => ({ ...sharedState.errors, ...state.variableErrors })
  const callTool = (tool: string, input: object) =>
    act(() =>
      dispatchTool(
        tool,
        { buffer_id: NOTEBOOK, ...input },
        {} as Parameters<typeof dispatchTool>[2],
        () => undefined,
        { grantSchemaAccess: true, read: true, write: true },
        (sql) =>
          quest.validateQuery(sql) as ReturnType<Client["validateQuery"]>,
      ),
    )
  // What a statement is sent, and what the field and the button say.
  const seen = () => ({
    typed: lastValue(statement, "typed"),
    derived: lastValue(statement, "derived"),
    by_typed: lastValue(statement, "by_typed"),
    errors: errors(),
    isValid: field().getAttribute("aria-invalid") === "false",
  })
  const repaired = (text: string) => ({
    typed: called(text),
    derived: "upper(@typed)",
    by_typed: `('t_upper${text}_1', 't_upper${text}_2')`,
    errors: {},
    isValid: true,
  })

  const USES: [string, () => unknown][] = [
    ["a run", () => run(statement)],
    ["a run of an agent", () => callTool("run_cell", { cell_id: statement })],
    ["a refresh", () => cellRefresh.refresh(statement)],
    ["an auto refresh", () => actions.setCellRefresh(statement, "50ms")],
    ["Enter on it", () => enter()],
    [
      "the same value typed again",
      () => {
        const { value } = field()
        fireEvent.change(field(), { target: { value: "'3'" } })
        enter(value)
      },
    ],
    [
      "an Apply of something else",
      () => {
        const local = state.settings.variables ?? []
        return actions.applyVariables(
          [...local, ...expressions({ added: "1" })],
          shared.getVariables(),
          new AbortController().signal,
          () => undefined,
        )
      },
    ],
    ["a time range", () => actions.setTimeRange(HOUR)],
    [
      "a change of an agent",
      () =>
        callTool("apply_notebook_state", {
          cells: [{ id: statement, preserve_value: true }],
        }),
    ],
  ]
  // With time for a cell on auto refresh: it starts within 300 ms, and checks a
  // value again after 500 ms.
  const perform = (use: () => unknown) =>
    withClock(async (pass) => {
      await act(async () => void (await use()))
      await pass(600)
    })
  it.each(SCOPES)("is checked again by its next use (%s)", async (scope) => {
    await open(scope)
    const results: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    for (const [index, [name, use]] of USES.entries()) {
      // Given a value that is typed while the server cannot be reached
      const value = `${index + 2}`
      server.lost = LOST
      enter(called(value))
      await quiet()
      expect(errors(), name).toMatchObject({ typed: "Failed to fetch" })
      expect(field(), name).toHaveAccessibleDescription("Failed to fetch")

      // When it can be reached again
      server.lost = undefined
      await perform(use)
      await quiet()

      // Then the value works, and nothing says any more that it does not
      if (!name.includes("run")) {
        expect(errors(), name).toEqual({})
        run(statement)
        await quiet()
      }
      act(() => actions.setCellRefresh(statement, false))
      results[name] = seen()
      expected[name] = repaired(value)
    }
    expect(results).toEqual(expected)
  })

  const long = "2".repeat(9000)
  it.each([
    ["status 401", { status: 401 }, "2"],
    ["status 429", { status: 429 }, "2"],
    ["status 503", { status: 503 }, "2"],
    // Which also could be too long for the server.
    ["a lost connection, if it is long", LOST, long],
  ])("is checked again after %s", async (_, cause, value) => {
    // Given
    await open("notebook")
    server.lost = cause
    enter(called(value))
    await quiet()
    expect(errors()).toHaveProperty("typed")

    // When the user runs a cell, it is sent all the same: the server says what
    // is wrong with it, if anything is
    run(statement)
    await quiet()
    expect(lastValue(statement, "typed")).toBe(called(value))
    expect(errors()).toHaveProperty("typed")

    // When the user runs it again
    server.lost = undefined
    run(statement)
    await quiet()

    // Then
    expect(seen()).toEqual(repaired(value))
  })

  it("is sent by an agent's run once the notebook is closed", async () => {
    // Given
    await open("notebook")
    server.lost = LOST
    enter(called("2"))
    await quiet()
    await openNotebook(null)

    // When
    server.lost = undefined
    await callTool("run_cell", { cell_id: statement })

    // Then
    const { typed, by_typed } = repaired("2")
    expect(lastValue(statement, "typed")).toBe(typed)
    expect(lastValue(statement, "by_typed")).toBe(by_typed)
  })

  it.each([
    ["the server refused it", called("no")],
    ["it is too long to send", `'${"n".repeat(33_000)}'`],
  ])("is not checked again if %s", async (_, value) => {
    // Given
    await open("notebook")
    server.refused = "'no'"
    enter(value)
    await quiet()
    expect(errors()).toHaveProperty("typed")

    // When it is used in every way that does not check all variables
    server.checks = []
    for (const [name, use] of USES) {
      if (/Apply|change of an agent/.test(name)) continue
      await perform(use)
      await pause()
    }

    // Then
    expect(errors()).toHaveProperty("typed")
    expect(server.checks).toEqual([])
  })

  it("is checked once for all cells that refresh while the server is away", async () => {
    // Given cells that each use it every 50 ms
    const statements = [1, 2, 3, 4].map((n) => `SELECT @typed, ${n}`)
    await open("notebook", statements)
    await withClock(async (pass) => {
      act(() =>
        statements.forEach((sql) => actions.setCellRefresh(sql, "50ms")),
      )
      // Each starts within 300 ms.
      await pass(350)
      server.lost = LOST
      enter(called("2"))
      await pause()
      server.checks = []
      server.reads = []

      // When half a second goes by four times, and one more refresh
      await pass(4 * 500 + 50)
    })

    // Then each cell was read all the time, and together they asked four times
    for (const sql of statements)
      expect(readsOf(sql).length).toBeGreaterThanOrEqual(40)
    expect(server.checks).toHaveLength(4)

    // And one user's refresh of all of them asks once
    act(() => statements.forEach((sql) => actions.setCellRefresh(sql, false)))
    await pause()
    server.checks = []
    act(() => void actions.refreshAllCells())
    await quiet()
    expect(server.checks).toHaveLength(1)
  })
})

// ── A value that cannot be sent ───────────────────────────────────────────

describe("a value with half of a character", () => {
  const value = `'${HALF}'`
  const VARIABLES: [string, NotebookVariable][] = [
    ["a Fixed variable", expressions({ broken: value })[0]],
    ["a Textbox", { name: "broken", kind: "text", value }],
    ["a typed list", custom("broken", ["A", HALF], [], { selected: "all" })],
    ["a query list", query("broken", "SELECT v FROM halved")],
  ]
  it.each(
    VARIABLES.flatMap(([kind, broken]) =>
      SCOPES.map((scope) => [kind, scope, broken] as const),
    ),
  )("is an error of %s (%s), and of nothing else", async (_, scope, broken) => {
    // Given a notebook that a file brought it into
    const statement = "SELECT @side, @added, @timeFrom"
    const variables = [broken, custom("side", ["x", "y"], ["x"])]
    await storeShared(scope === "shared" ? variables : [])
    await store(
      NOTEBOOK,
      { variables: scope === "notebook" ? variables : [] },
      [statement],
    )

    // When it is opened, a value is picked, and a range and a variable applied
    startConsole()
    await openNotebook(NOTEBOOK)
    await quiet()
    await pickIn("side", "y")
    await act(() => actions.setTimeRange(DAY))
    const own = state.settings.variables ?? []
    const added = [...own, ...expressions({ added: "1" })]
    await act(async () => {
      const outcome = await actions.applyVariables(
        added,
        shared.getVariables(),
        new AbortController().signal,
        () => undefined,
      )
      expect(outcome).toEqual({ kind: "stored" })
    })
    await quiet()
    run(statement)
    await quiet()

    // Then all of that is stored and sent, and the variable says what is wrong
    const { broken: error, ...others } = {
      ...sharedState.errors,
      ...state.variableErrors,
    }
    expect(others).toEqual({})
    expect(error).toMatch(/has half of a character in it.* cannot be sent/)
    expect(await storedPick(scope, "side")).toBe("y")
    expect(await storedVariables("notebook")).toEqual(added)
    expect(readsOf(statement).at(-1)?.variables).toBe(
      [
        "@timeTo := now()",
        "@timeFrom := dateadd('h', -24, @timeTo)",
        "@side := 'y'",
        "@added := 1",
      ].join("\n, "),
    )
  })
})

// ── Ticks in a picker that is open ────────────────────────────────────────

describe("ticks in an open picker", () => {
  const MEANWHILE: [string, (scope: Scope) => unknown, string][] = [
    [
      "another shared variable is stored",
      () =>
        shared.updateVariable(
          "other",
          (v) => ({ ...v, value: "'2'" }) as never,
        ),
      "A, t_1",
    ],
    [
      "another tab stores the shared variables",
      async () => {
        const variables = shared.getVariables()
        await replaceNotebookGlobals([...variables, ...expressions({ z: "1" })])
      },
      "A, t_1",
    ],
    [
      "its own value changes",
      (scope) => {
        const change = (variable: NotebookVariable) =>
          withSelection(variable as ListVariable, [option("C")])
        return scope === "shared"
          ? shared.updateVariable("open", change)
          : actions.updateVariable("open", change)
      },
      "C",
    ],
  ]
  it.each(
    MEANWHILE.flatMap(([name, change, kept]) =>
      SCOPES.map((scope) => [name, scope, change, kept] as const),
    ),
  )("%s (%s)", async (_, scope, change, kept) => {
    // Given an open picker with one more value ticked
    const list = query("open", "SELECT v FROM t", {
      multi: true,
      selected: [option("A")],
    })
    const [other] = expressions({ other: "'1'" })
    await storeShared([other, ...(scope === "shared" ? [list] : [])])
    await store(NOTEBOOK, {
      variables: scope === "notebook" ? [list] : [],
    })
    startConsole()
    await openNotebook(NOTEBOOK)
    await quiet()
    await pickIn("open", "t_1")

    // When
    await act(async () => void (await change(scope)))
    await quiet()

    // Then the ticks are kept, unless the change was made to this variable
    const picker = screen.getByRole("button", { name: "@open", hidden: true })
    expect(picker).toHaveTextContent(kept)
  })
})

// ── Shared lists that read the time range ─────────────────────────────────

describe("a shared list that reads the time range", () => {
  const byTime = "SELECT v FROM t WHERE @timeFilter"
  const RANGED = [
    ...expressions({ before: "dateadd('d', -1, @timeFrom)", other: "1" }),
    query("ranged", byTime),
  ]
  const WITHOUT_RANGE = NOTEBOOK + 1
  const statements = ["SELECT @ranged", "SELECT @before", "SELECT @timeFrom"]
  const open = async () => {
    await storeShared(RANGED)
    await store(NOTEBOOK, { timeRange: HOUR }, statements)
    await store(WITHOUT_RANGE, {})
    startConsole()
    await openNotebook(NOTEBOOK)
    await quiet()
  }
  const isReady = async () => {
    expect(statusOf("ranged")).toBe("2 values")
    await act(async () => void (await actions.runCell("SELECT @ranged")))
    expect(lastValue("SELECT @ranged", "ranged")).toBe("('t_1_1', 't_1_2')")
  }

  it.each([null, WITHOUT_RANGE])(
    "has its values when the notebook comes back from %s, whatever was stored meanwhile",
    async (elsewhere) => {
      // Given
      await open()
      await isReady()

      // When another tab stores a shared variable while it is not on screen
      await openNotebook(elsewhere)
      await act(() =>
        replaceNotebookGlobals(
          shared
            .getVariables()
            .map((v) =>
              v.name === "other" ? { ...v, value: "2" } : v,
            ) as NotebookVariable[],
        ).then(() => undefined),
      )
      await pause()
      await openNotebook(NOTEBOOK)
      await quiet()

      // Then
      await isReady()
    },
  )

  it("keeps its last values when it cannot be read after another notebook", async () => {
    // Given
    await open()

    // When its query fails once the notebook is back
    await openNotebook(WITHOUT_RANGE)
    server.failing.add("t")
    await openNotebook(NOTEBOOK)
    await quiet()
    await act(async () => void (await actions.runCell("SELECT @ranged")))

    // Then a cell gets the values of the last good read, as with a notebook list
    expect(lastValue("SELECT @ranged", "ranged")).toBe("('t_1_1', 't_1_2')")
  })

  it("has the values of a new range although a shared value is picked as that is stored", async () => {
    // Given
    await open()

    // When
    let picking: Promise<boolean> | undefined
    await act(() =>
      actions.setTimeRange(DAY, undefined, ({ kind }) => {
        if (kind !== "committing") return
        picking ??= shared.updateVariable("other", (v) => ({
          ...(v as typeof v & { kind: "expression" }),
          value: "2",
        }))
      }),
    )
    await act(async () => expect(await picking).toBe(true))
    await quiet()

    // Then
    await act(async () => void (await actions.runCell("SELECT @ranged")))
    expect(lastValue("SELECT @ranged", "ranged")).toBe("('t_24_1', 't_24_2')")
    expect(await storedPick("shared", "other")).toBe("2")
  })

  it("lets no cell run without a variable that is being completed", async () => {
    // Given
    await open()
    await openNotebook(WITHOUT_RANGE)
    server.reads = []

    // When the notebook with the range comes back and a cell runs at once
    const view = (await db.buffers.get(NOTEBOOK))!.notebookViewState!
    await act(async () => {
      showNotebook({ id: NOTEBOOK, view })
      await Promise.resolve()
    })
    run("SELECT @before")
    await pause()

    // Then
    expect(
      readsOf("SELECT @before").map(({ variables }) =>
        variables.includes("@before := dateadd('d', -1"),
      ),
    ).toEqual([true])
  })

  it("is read once when the console opens, and holds no cell that only uses the range", async () => {
    // Given
    const slow = "SELECT v FROM slow WHERE @timeFilter"
    await storeShared([query("ranged", slow)])
    await store(NOTEBOOK, { timeRange: HOUR }, statements)
    server.holding = true
    startConsole()
    await openNotebook(NOTEBOOK)

    // When
    run("SELECT @timeFrom")
    await pause()

    // Then
    expect(readsOf("SELECT @timeFrom")).toHaveLength(1)
    await release()
    expect(readsOf(slow)).toHaveLength(1)
  })
})

it("does not read the lists below a variable that is added and does not concern them", async () => {
  // Given two lists
  const before = [
    query("one", "SELECT v FROM t"),
    query("two", "SELECT v FROM quick"),
  ]
  await store(NOTEBOOK, { variables: before })
  startConsole()
  await openNotebook(NOTEBOOK)
  await quiet()
  server.reads = []

  // When the dialog applies a variable above them
  const after = [...expressions({ depth: "1" }), ...before]
  await act(() =>
    actions.applyVariables(
      after,
      [],
      new AbortController().signal,
      () => undefined,
    ),
  )
  await quiet()

  // Then
  expect(await storedVariables("notebook")).toEqual(after)
  expect(server.reads).toEqual([])
})

// ── Leaving, and stopping ─────────────────────────────────────────────────

describe("a value picked right before", () => {
  const VIEW = "SELECT * FROM a_view"
  const variables = (typed: string, picked: string): NotebookVariable[] => [
    { name: "typed", kind: "text", value: typed, valueAuthored: true },
    custom("region", ["A", "B", "C"], [picked], {
      all: { mode: "custom", value: "'%'" },
    }),
    custom("side", ["x", "y"], ["x"]),
    query("slow", "SELECT v FROM slow WHERE u = @region"),
  ]
  // Nothing has answered: neither the check of the typed value nor the list.
  const open = async (scope: Scope) => {
    const before = variables("'1'", "A")
    await storeShared(scope === "shared" ? before : [])
    await store(NOTEBOOK, { variables: scope === "notebook" ? before : [] }, [
      "SELECT @region, @slow",
      VIEW,
    ])
    startConsole()
    await openNotebook(NOTEBOOK)
    await quiet()
    server.holding = server.holdingChecks = true
  }
  const type = (value: string) => {
    const field = screen.getByLabelText("@typed")
    fireEvent.change(field, { target: { value } })
    fireEvent.blur(field)
  }

  // The save that a page starts as it is reloaded can come too late, so a value
  // is safe only once it is stored.
  it.each(
    ["is stored when nothing has answered", "survives closing the tab"].flatMap(
      (what) => SCOPES.map((scope) => [what, scope] as const),
    ),
  )("%s (%s)", async (what, scope) => {
    // Given
    await open(scope)

    // When the user picks and types, and leaves at once
    await pickIn("region", "B")
    type("upper('2')")
    await pause()
    if (what === "survives closing the tab") {
      await db.buffers.update(NOTEBOOK, { archived: true })
      await openNotebook(null)
      await release()
    }

    // Then
    expect(await storedVariables(scope)).toEqual(variables("upper('2')", "B"))
  })

  // Without it, the view uses its own default.
  it.each(SCOPES)("(%s) is sent to a view that can use it", async (scope) => {
    // Given
    await open(scope)

    // When the user types a value, picks an All that stands for one and an All
    // that stands for several, and runs the cell at once
    type("'2'")
    await pickIn("region", "All")
    await pickIn("side", "All")
    run(VIEW)
    await pause()
    await release()

    // Then
    expect(lastValue(VIEW, "typed")).toBe("'2'")
    expect(lastValue(VIEW, "region")).toBe("'%'")
    expect(lastValue(VIEW, "side")).toBe("('x', 'y')")
  })

  it.each(SCOPES)(
    "(%s) does not stand in the way of the Variables dialog",
    async (scope) => {
      // Given a value typed in the bar
      await open(scope)
      type("upper('2')")

      // When the user opens the dialog and changes something else there
      fireEvent.click(screen.getByRole("button", { name: /^Variables/ }))
      const dialog = await screen.findByRole("dialog")
      fireEvent.click(within(dialog).getByText("@region"))
      fireEvent.click(
        dialog.querySelector<HTMLElement>("[data-hook='variable-multi']")!,
      )
      await release()
      await pause()

      // Then it can be applied
      expect(within(dialog).getByText("Apply").closest("button")).toBeEnabled()
    },
  )

  it("does not start a cell again that was stopped while its list loads, until the next pick", async () => {
    // Given a cell with rows, and a pick that a list it uses waits for
    const statement = "SELECT @region, @slow"
    await open("notebook")
    server.holdingChecks = false
    scrollTo([statement])
    server.holding = false
    run(statement)
    await quiet()
    server.holding = true
    act(() => actions.setVariableValues({ region: "'B'" }))
    await pause()

    // When the user runs it and stops it
    run(statement)
    await pause()
    act(() => actions.cancelCell(statement))
    server.reads = []
    await release()
    await quiet()

    // Then it keeps its rows
    expect(readsOf(statement)).toEqual([])

    // When the user stops it once more, and picks another value before the list
    // has loaded
    server.holding = true
    act(() => actions.setVariableValues({ region: "'A'" }))
    await pause()
    run(statement)
    await pause()
    act(() => actions.cancelCell(statement))
    act(() => actions.setVariableValues({ region: "'C'" }))
    await release()
    await quiet()

    // Then it is read for that one
    expect(readsOf(statement)).toHaveLength(1)
    expect(lastValue(statement, "slow")).toBe("('slow_C_1', 'slow_C_2')")
  })
})

const applyOwn = (change: (own: NotebookVariable[]) => NotebookVariable[]) => {
  const own = state.settings.variables ?? []
  return actions.applyVariables(
    change(own),
    shared.getVariables(),
    new AbortController().signal,
    () => undefined,
  )
}

// It looks like one that is being read, with the same mark and the same Stop,
// once something else is set for it or the user refreshes it.
describe("a table that waits for the values of its list", () => {
  const LIST = "SELECT @list FROM slow"
  const SIDE = "SELECT @side FROM slow"
  const table = `${LIST}; ${SIDE}`
  const statements = [LIST, SIDE]
  const keys = statementKeysFor(statements)
  const pick = (name: string, value: string) => () =>
    act(() => actions.setVariableValues({ [name]: `'${value}'` }))
  const stop = (index = 0) =>
    act(() => cellRefresh.cancelSlot(table, keys[index]))
  const refresh = () => act(() => void cellRefresh.refresh(table))
  const refreshAll = () => act(() => void actions.refreshAllCells())
  const refreshValues = () => act(() => actions.refreshVariableOptions("list"))
  const openAgain = () => reopen([table])
  const shareText = () =>
    storeShared([{ name: "list", kind: "text", value: "'text'" }])
  const answer = () => server.held.splice(0).forEach((send) => send())
  // A shared list then has the values for the time range of that notebook.
  const leave = async () => {
    await store(NOTEBOOK + 1, { timeRange: DAY })
    await openNotebook(NOTEBOOK + 1)
  }
  const comeBack = async () => {
    await openNotebook(NOTEBOOK)
    scrollTo([table])
  }
  const hideTab = () => {
    vi.spyOn(document, "hidden", "get").mockReturnValue(true)
    act(() => void document.dispatchEvent(new Event("visibilitychange")))
  }
  const marked = () => {
    const { fetching, manualGridRefresh, slotFetching } =
      cellRefresh.getState(table)!
    expect(fetching).toBe(slotFetching.size > 0)
    return manualGridRefresh
      ? statements.filter((_, index) => slotFetching.has(keys[index]))
      : []
  }

  const byUp = "SELECT v FROM slow WHERE u = @up"
  const EXPRESSION = [
    query("first", byUp),
    ...expressions({ list: "lower(@first)" }),
  ]
  const CHAIN = [
    query("first", byUp),
    ...expressions({ low: "lower(@first)" }),
    query("list", "SELECT v FROM slow WHERE u = @low"),
  ]
  const BY_TIME = [query("list", "SELECT v FROM slow WHERE @timeFilter")]

  // What happens while the list loads, or the table itself is read. The
  // statements that are marked then, and the values of the list that each read
  // of one is sent, also a read that is given up. How `list` is defined, if it
  // is not a list that reads `up`.
  type Row = [
    string,
    (() => unknown)[],
    string[],
    string[],
    NotebookVariable[]?,
  ]
  const ROWS: Row[] = [
    ["a pick", [pick("up", "B")], [LIST], ["B"]],
    ["another pick", [pick("up", "B"), pick("up", "C")], [LIST], ["C"]],
    ["a pick that is taken back", [pick("up", "B"), pick("up", "A")], [], []],
    // The list has the same values for it.
    ["a pick that changes nothing", [pick("up", "A-")], [LIST], []],
    [
      "a pick for its other statement",
      [pick("up", "B"), pick("side", "y")],
      statements,
      ["B", "B"],
    ],
    ["a Stop", [pick("up", "B"), stop], [], []],
    [
      "a pick after a Stop",
      [pick("up", "B"), stop, pick("up", "C")],
      [LIST],
      ["C"],
    ],
    ["the notebook opens", [openAgain], [], []],
    [
      "the notebook opens with an expression over a list",
      [openAgain],
      [],
      [],
      EXPRESSION,
    ],
    [
      "the notebook opens with a list below such an expression",
      [openAgain],
      [],
      [],
      CHAIN,
    ],
    // It has no values for this range until then.
    [
      "a way back from a notebook with another range, to another browser tab",
      [leave, answer, comeBack, hideTab],
      [LIST],
      [],
      BY_TIME,
    ],
    [
      "the notebook opens right after a pick",
      [pick("up", "B"), openAgain],
      [LIST],
      ["B"],
    ],
    [
      "the notebook opens right after a pick with a list that hides a shared text",
      [pick("up", "B"), shareText, openAgain],
      [LIST],
      ["B"],
    ],
    [
      "the notebook opens once the list has the values of a pick",
      [pick("up", "B"), answer, openAgain],
      [LIST],
      ["B", "B"],
    ],
    [
      "a pick as the notebook opens",
      [openAgain, pick("up", "B")],
      [LIST],
      ["B"],
    ],
    ["Refresh values", [refreshValues], [], []],
    ["Refresh", [refreshValues, refresh], statements, ["A", "A"]],
    ["a Stop of one", [refreshValues, refresh, stop], [SIDE], ["A"]],
    [
      "Refresh cells after a pick",
      [pick("up", "A-"), refreshAll],
      statements,
      ["A", "A"],
    ],
    [
      "a pick that changes nothing while a Refresh waits",
      [refreshValues, refresh, pick("up", "A-")],
      statements,
      ["A", "A"],
    ],
    [
      "a pick that changes nothing during a Refresh",
      [refresh, pick("up", "A-")],
      statements,
      ["A", "A", "A", "A"],
    ],
    [
      "a pick for its other statement during a Refresh",
      [refresh, pick("side", "y")],
      statements,
      ["A", "A", "A", "A"],
    ],
    [
      "a pick during a Refresh after a Stop of its other statement",
      [pick("side", "y"), () => stop(1), refresh, pick("up", "B")],
      statements,
      ["A", "A", "A", "B", "B"],
    ],
  ]
  it.each(
    SCOPES.flatMap((scope) =>
      ROWS.filter(
        ([, steps]) =>
          !(scope === "shared" ? [refreshValues, shareText] : [leave]).some(
            (step) => steps.includes(step),
          ),
      ).map(
        ([what, steps, waiting, reads, defined = [query("list", byUp)]]) =>
          [what, scope, steps, waiting, reads, defined] as const,
      ),
    ),
  )("%s (%s)", async (_, scope, steps, waiting, reads, defined) => {
    // Given a table with rows
    const lists = [custom("up", ["A", "B", "C", "A-"], ["A"]), ...defined]
    const side = custom("side", ["x", "y"], ["x"])
    await storeShared(scope === "shared" ? lists : [])
    await store(
      NOTEBOOK,
      {
        timeRange: HOUR,
        variables: scope === "notebook" ? [...lists, side] : [side],
        autoRefreshDefault: false,
      },
      [table],
    )
    startConsole()
    await openNotebook(NOTEBOOK)
    await quiet()
    scrollTo([table])
    run(table)
    await quiet()
    server.reads = []

    // When
    server.holding = true
    for (const step of steps) {
      await step()
      await pause()
    }

    // Then
    expect(marked()).toEqual(waiting)
    await release()
    await quiet()
    expect(marked()).toEqual([])
    expect(
      server.reads
        .filter(({ sql }) => statements.includes(sql))
        .map(({ variables }) => valueIn(variables, "list")),
    ).toEqual(reads.map((up) => `('slow_${up}_1', 'slow_${up}_2')`))
  })
})

// A Stop, and a read that failed, hold for the values that the statement reads.
describe("a table whose statement was stopped or failed", () => {
  const statement =
    "SELECT v FROM slow WHERE a = @side AND b = @region AND c IN @list AND d IN @typed AND @timeFilter"
  const open = async () => {
    await storeShared([custom("region", ["m", "n"], ["m"])])
    await store(
      NOTEBOOK,
      {
        timeRange: HOUR,
        variables: [
          custom("up", ["A", "B"], ["A"]),
          custom("down", ["C", "D"], ["C"]),
          query("list", "SELECT v FROM slow WHERE u = @up AND w = @down"),
          custom("typed", ["t1", "t2"], [], { selected: "all" }),
          custom("side", ["x", "y", "z"], ["x"]),
        ],
        autoRefreshDefault: false,
      },
      [statement],
    )
    startConsole()
    await openNotebook(NOTEBOOK)
    await quiet()
    scrollTo([statement])
    run(statement)
    await quiet()
  }
  const stopWhileItsListLoads = async () => {
    server.holding = true
    act(() => actions.refreshVariableOptions("list"))
    act(() => actions.setVariableValues({ side: "'y'" }))
    run(statement)
    await pause()
    act(() => actions.cancelCell(statement))
  }

  const ENDS: [string, () => Promise<void>][] = [
    [
      "stopped",
      async () => {
        server.holding = true
        act(() => actions.setVariableValues({ side: "'y'" }))
        await pause()
        const [key] = statementKeysFor([statement])
        act(() => cellRefresh.cancelSlot(statement, key))
      },
    ],
    [
      "failed",
      async () => {
        const { queryRaw } = quest
        quest.queryRaw = () => ({
          queryId: "failed",
          promise: Promise.reject(new Error("The table is busy")),
        })
        act(() => actions.setVariableValues({ side: "'y'" }))
        await pause()
        quest.queryRaw = queryRaw
      },
    ],
    ["stopped while its list loads", stopWhileItsListLoads],
  ]

  const READ: [string, () => unknown, Record<string, string>][] = [
    [
      "its own time range is set",
      () => actions.setCellTime(statement, { timeRange: DAY }),
      { timeFrom: "dateadd('h', -24, @timeTo)" },
    ],
    [
      "the time range is set",
      () => actions.setTimeRange(DAY),
      { timeFrom: "dateadd('h', -24, @timeTo)" },
    ],
    [
      "another value is applied",
      () =>
        applyOwn((own) =>
          own.map((v) =>
            v.name === "side" && v.kind === "list"
              ? withSelection(v, [option("z")])
              : v,
          ),
        ),
      { side: "'z'" },
    ],
    [
      "a value of its list is picked",
      () => actions.setVariableValues({ list: "'slow_A_C_1'" }),
      { list: "'slow_A_C_1'" },
    ],
    [
      "another input of its list is picked and taken back",
      async () => {
        actions.setVariableValues({ up: "'B'" })
        await pause()
        actions.setVariableValues({ up: "'A'" })
      },
      { list: "('slow_A_C_1', 'slow_A_C_2')" },
    ],
    [
      "an agent sets a shared value",
      () =>
        dispatchTool(
          "apply_global_variables",
          {
            expected_revision: 1,
            variables: [{ name: "region", selected: [option("n")] }],
          },
          {} as Parameters<typeof dispatchTool>[2],
          () => undefined,
          { grantSchemaAccess: true, read: true, write: false },
          quest.validateQuery as never,
        ),
      { region: "'n'" },
    ],
  ]
  it.each(
    ENDS.flatMap(([end, stop]) =>
      READ.map(
        ([what, change, sent]) => [end, what, stop, change, sent] as const,
      ),
    ),
  )("(%s) is read once %s", async (_, __, stop, change, sent) => {
    // Given
    await open()
    await stop()

    // When no list answers before the change is done
    server.reads = []
    server.holding = true
    await act(async () => void (await change()))
    await release()
    await quiet()

    // Then
    expect(readsOf(statement)).toHaveLength(1)
    for (const [name, value] of Object.entries(sent))
      expect(lastValue(statement, name)).toBe(value)
  })

  const pickSide = (value: string) =>
    actions.setVariableValues({ side: `'${value}'` })
  const WHILE_OPENING: [string, () => unknown, number][] = [
    ["is read for a new range", () => actions.setTimeRange(DAY), 1],
    ["is read for a pick", () => pickSide("y"), 1],
    ["is not read again for nothing", () => undefined, 0],
    [
      "is not read again for a pick that is taken back",
      () => {
        pickSide("y")
        pickSide("x")
      },
      0,
    ],
  ]
  it.each(
    WHILE_OPENING.flatMap(([what, change, reads]) =>
      ["stored", "no"].map((values) => [what, values, change, reads] as const),
    ),
  )(
    "(failed) %s while its list with %s values loads as the notebook opens",
    async (_, values, change, reads) => {
      // Given a run that failed
      await open()
      const { queryRaw } = quest
      quest.queryRaw = () => ({
        queryId: "failed",
        promise: Promise.reject(new Error("The table is busy")),
      })
      run(statement)
      await quiet()
      quest.queryRaw = queryRaw
      if (values === "no") await db.notebook_options.clear()
      server.holding = true
      await reopen([statement], "error")
      await pause()

      // When
      server.reads = []
      act(() => void change())
      await pause()
      await release()
      await quiet()

      // Then
      expect(readsOf(statement)).toHaveLength(reads)
    },
  )

  const CHANGES: [string, () => unknown][] = [
    ["the notebook's range, next to its own", () => actions.setTimeRange(HOUR)],
    [
      "an Apply that leaves its values as they are",
      () =>
        applyOwn((own) =>
          own.map((v) => (v.kind === "list" ? { ...v, sort: "alphaDesc" } : v)),
        ),
    ],
    [
      "another order of its variables",
      () => applyOwn(([up, down, ...others]) => [down, up, ...others]),
    ],
    [
      "a new label column of its list",
      () =>
        applyOwn((own) =>
          own.map((v) =>
            v.kind === "list" && v.source.type === "query"
              ? { ...v, source: { ...v.source, labelColumn: "v" } }
              : v,
          ),
        ),
    ],
  ]
  it.each(
    ENDS.flatMap(([end, stop]) =>
      CHANGES.map(([what, change]) => [end, what, stop, change] as const),
    ),
  )("(%s) is not read again after %s", async (_, __, stop, change) => {
    // Given a cell with a time range of its own
    await open()
    await act(() => actions.setTimeRange(DAY))
    act(() => actions.setCellTime(statement, { timeRange: DAY }))
    await quiet()
    await stop()

    // When
    server.reads = []
    let changed: unknown
    act(() => void (changed = change()))
    await release()
    await act(async () => void (await changed))
    await quiet()

    // Then
    expect(readsOf(statement)).toEqual([])
  })
})

it("Stop ends a refresh, also after an Apply that changed its value", async () => {
  // Given a slow statement that is refreshed
  const statement = "SELECT v FROM slow WHERE u = @n"
  const before = expressions({ n: "1" })
  await store(NOTEBOOK, { variables: before, autoRefreshDefault: false }, [
    statement,
  ])
  startConsole()
  await openNotebook(NOTEBOOK)
  await quiet()
  scrollTo([statement])
  run(statement)
  await pause()
  server.holding = true
  act(() => void cellRefresh.refresh(statement))
  await pause()

  // When the user applies another value and then presses Stop
  await act(() =>
    actions.applyVariables(
      expressions({ n: "2" }),
      [],
      new AbortController().signal,
      () => undefined,
    ),
  )
  server.reads = []
  act(() => cellRefresh.cancelSlot(statement, statementKeysFor([statement])[0]))
  await release()

  // Then nothing is sent
  expect(server.reads).toEqual([])
})

it("a change that is stopped once it is on screen leaves no old values under it", async () => {
  // Given a list with its values
  const statement = "SELECT @it"
  await store(NOTEBOOK, { variables: [query("it", "SELECT v FROM t")] }, [
    statement,
  ])
  startConsole()
  await openNotebook(NOTEBOOK)
  await quiet()

  // When an agent gives it another query, and is stopped right after the
  // notebook shows that
  const stop = new AbortController()
  let runs = 0
  await act(() =>
    withBoundNotebook(NOTEBOOK, (controller) =>
      controller.mutate(
        (parts) => {
          // The first run only tells what changes.
          if (++runs === 2) queueMicrotask(() => stop.abort())
          return applyNotebookStateTransition(
            parts,
            {
              variables: [query("it", "SELECT v FROM quick")],
              cells: [{ id: statement, preserveValue: true }],
            },
            () => "unrequested",
          )
        },
        { signal: stop.signal },
      ),
    ).catch(() => undefined),
  )
  await quiet()
  run(statement)
  await quiet()

  // Then a cell is sent the values of the query that the notebook shows
  const shown = state.settings.variables?.[0] as ListVariable
  expect(lastValue(statement, "it")).toBe(
    sqlOf(shown).includes("quick")
      ? "('quick_1', 'quick_2')"
      : "('t_1', 't_2')",
  )
})

it("a cell on Auto keeps its pace after it waited for a list", async () => {
  // Given a chart whose values take three seconds to load, once
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
  })
  let result: CellResult | undefined
  const reads: number[] = []
  const start = Date.now()
  const deps: CellRefreshDeps = {
    captureExecution: async () => {
      if (reads.length === 0) await new Promise((r) => setTimeout(r, 3000))
      return {
        validateWithGlobals: (sql) =>
          Promise.resolve({ query: sql, columns: [], timestamp: -1 }),
        executeSingle: (sql) => {
          reads.push(Date.now() - start)
          return Promise.resolve({
            type: "dql",
            query: sql,
            columns: [{ name: "x", type: "INT" }],
            dataset: [[1]],
            count: 1,
          })
        },
      }
    },
    setCellResult: (_, next) => (result = next),
    getCellResult: () => result,
    isDrawCell: () => true,
    isCellRunning: () => false,
    resultLoadStatus: () => "missing",
    subscribeResultLoad: () => () => undefined,
    requestResultLoad: () => undefined,
    noteResultMissing: () => undefined,
    reviveResultLoad: () => undefined,
    onSnapshotPersisted: () => undefined,
  }
  const engine = new CellRefreshEngine(NOTEBOOK, () => deps, {
    initialFetchJitterMs: 0,
  })
  try {
    // When
    engine.setVisible("c", true)
    engine.sync([
      {
        id: "c",
        position: 0,
        value: "SELECT 1",
        mode: "draw",
        autoRefresh: true,
      },
    ])
    await vi.advanceTimersByTimeAsync(9500)
  } finally {
    engine.destroy()
    vi.useRealTimers()
  }

  // Then it is read every two seconds, as without the wait
  expect(reads).toEqual([3000, 5000, 7000, 9000])
})

// ── In any order ──────────────────────────────────────────────────────────

// Random use of a notebook with lists that read each other, in both scopes.
// Whatever the order, a statement never gets a list's values for other inputs,
// and once the server has answered, storage, screen and cells agree.
describe("any order of picks, reads and answers", () => {
  const random = (seed: number) => {
    let a = seed
    return (n: number) => {
      a = (Math.imul(a, 1664525) + 1013904223) >>> 0
      return Math.floor((a / 4294967296) * n)
    }
  }
  const letters = ["A", "B", "C"]
  const SHARED = [
    custom("s", letters, ["A"]),
    query("s_list", "SELECT v FROM slow WHERE u = @s"),
  ]
  const OWN_LISTS = [
    // No list reads this one.
    custom("p", letters, ["A"]),
    custom("n", letters, ["A"]),
    query("n_list", "SELECT v FROM slow WHERE u = @n AND w = @s"),
    query("both", "SELECT v FROM t WHERE u IN @n_list AND @timeFilter"),
  ]
  const ALL = "SELECT @s, @s_list, @n, @n_list, @both"
  // Off screen, so only the user's runs read it.
  const RUN = "SELECT @p, @s, @s_list, @n, @n_list"
  // Each list as the query returns it for the inputs sent along.
  const isConsistent = ({ variables }: Read) => {
    const [s, n] = ["s", "n"].map((name) =>
      valueIn(variables, name)?.replaceAll("'", ""),
    )
    const list = (...rows: string[]) =>
      `(${rows.map((row) => `'${row}'`).join(", ")})`
    const own = [`slow_${n}_${s}_1`, `slow_${n}_${s}_2`]
    return (
      valueIn(variables, "s_list") === list(`slow_${s}_1`, `slow_${s}_2`) &&
      valueIn(variables, "n_list") === list(...own) &&
      ["1", "24"].some(
        (hours) =>
          valueIn(variables, "both") ===
          list(...["1", "2"].map((r) => `t_${own.join("")}_${hours}_${r}`)),
      )
    )
  }

  // More seeds play more orders.
  it.each([2, 9, 19])("seed %i", async (seed) => {
    // Given
    const next = random(seed)
    await storeShared(SHARED)
    await store(NOTEBOOK, { timeRange: HOUR, variables: OWN_LISTS }, [ALL, RUN])
    server.holding = next(2) === 0
    startConsole()
    await openNotebook(NOTEBOOK)
    scrollTo([ALL])
    const picked = { p: "A", s: "A", n: "A", range: HOUR }
    const onScreen = () => `${picked.p}${picked.s}${picked.n}`
    // A run is sent the values from its start. If a list that it waits for then
    // reads another value, it has none of these: it is sent those on screen.
    let started = ""
    let isRunning = false
    const mixed: string[] = []
    server.onRead = ({ sql, variables }) => {
      if (sql !== RUN) return
      const sent = ["p", "s", "n"]
        .map((name) => valueIn(variables, name)?.replaceAll("'", ""))
        .join("")
      const isSame = started.slice(1) === onScreen().slice(1)
      if (sent !== started && (isSame || sent !== onScreen()))
        mixed.push(`${started} is sent ${sent} on ${onScreen()}`)
    }
    let applying = new AbortController()
    let isStoringRange = false

    // When
    const log: string[] = []
    const notShown: string[] = []
    const pick = (name: "p" | "s" | "n") => {
      picked[name] = letters[next(3)]
      actions.setVariableValues({ [name]: `'${picked[name]}'` })
      return `pick ${name} ${picked[name]}`
    }
    const steps: (() => string)[] = [
      () => pick("s"),
      () => pick("n"),
      () => pick("p"),
      () => {
        // The console asks before it replaces a run of the user.
        if (isRunning) return "start, while it runs"
        isRunning = true
        started = onScreen()
        void actions.runCell(RUN).finally(() => (isRunning = false))
        return `start on ${started}`
      },
      () => ((server.holding = true), "hold"),
      () => (server.held.splice(0).forEach((answer) => answer()), "answer"),
      () => (void shared.refreshOptions("s_list"), "refresh s_list"),
      () => (actions.refreshVariableOptions("n_list"), "refresh n_list"),
      () => (void actions.runCell(ALL), "run"),
      () => {
        // As the range picker does: a new range ends one that is still being
        // checked, but not one that is being stored.
        if (isStoringRange) return "range, too late"
        applying.abort()
        applying = new AbortController()
        picked.range = picked.range === DAY ? HOUR : DAY
        actions
          .setTimeRange(picked.range, applying.signal, ({ kind }) => {
            isStoringRange = kind === "committing"
          })
          .catch(() => undefined)
          .finally(() => {
            isStoringRange = false
          })
        return `range ${picked.range.from}`
      },
    ]
    for (let step = 0; step < 10; step++) {
      act(() => void log.push(steps[next(steps.length)]()))
      await pause(next(2) * 8)
      if (shownPick("s") !== picked.s || shownPick("n") !== picked.n)
        notShown.push(`${step + 1}. ${log.at(-1)}`)
    }
    for (let round = 0; round < 3; round++) await release()
    await quiet()
    run(ALL)
    await quiet()

    // Then
    const last = readsOf(ALL).at(-1)
    expect({
      log,
      notShown,
      mixed,
      inconsistent: readsOf(ALL).filter((read) => !isConsistent(read)),
      sent: [valueIn(last!.variables, "s"), valueIn(last!.variables, "n")],
      stored: [
        await storedPick("shared", "s"),
        await storedPick("notebook", "n"),
      ],
      range: state.settings.timeRange,
      both: /_(1|24)_1'/.exec(valueIn(last!.variables, "both") ?? "")?.[1],
    }).toEqual({
      log,
      notShown: [],
      mixed: [],
      inconsistent: [],
      sent: [`'${picked.s}'`, `'${picked.n}'`],
      stored: [picked.s, picked.n],
      range: picked.range,
      both: picked.range === DAY ? "24" : "1",
    })
  })
})
