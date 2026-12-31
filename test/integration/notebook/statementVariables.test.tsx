// @vitest-environment jsdom
// For one scope and one statement every place sends, shows or copies the same:
// a run, a refresh, the check in the editor, the query of a list, Run query and
// Copy in the Variables dialog, completion, what an agent is told, a closed
// notebook, the check of an import, and a notebook taken elsewhere. The question
// before shared variables go away names the notebooks for which that changes.
// What is right comes from the model in support/statementScope.ts, not from the
// code.
import "fake-indexeddb/auto"
import React from "react"
import {
  act,
  cleanup,
  fireEvent,
  waitFor,
  within,
} from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { getHook, queryHook } from "../../../src/test/component"
import { renderWithRedux } from "../../../src/test/renderWithRedux"
import { db } from "../../../src/store/db"
import { notebookOptionsOwner } from "../../../src/store/notebookOptions"
import type { Buffer } from "../../../src/store/buffers"
import type {
  NotebookCell,
  NotebookVariable,
  NotebookViewState,
} from "../../../src/store/notebook"
import { QuestContext } from "../../../src/providers/QuestProvider"
import { QueryExecutionManager } from "../../../src/utils/questdb"
import type { Client } from "../../../src/utils/questdb/client"
import { Type } from "../../../src/utils/questdb/types"
import {
  NotebookProvider,
  useNotebookActions,
  useNotebookVariablesState,
  type NotebookActions,
} from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import {
  GlobalVariablesProvider,
  useGlobalVariablesActions,
  type GlobalVariablesActions,
} from "../../../src/scenes/Editor/Notebook/variables/globals/GlobalVariablesProvider"
import { VariablesDialog } from "../../../src/scenes/Editor/Notebook/variables/editor/VariablesDialog"
import { variableSuggestions } from "../../../src/scenes/Editor/Notebook/variables/variableSuggestions"
import { useCellRefresh } from "../../../src/scenes/Editor/Notebook/cellRefresh/CellRefreshContext"
import type { CellTime } from "../../../src/scenes/Editor/Notebook/variables/cellTime"
import {
  inlineReferencedGlobals,
  referencedGlobals,
} from "../../../src/scenes/Editor/Notebook/variables/inlineGlobals"
import { copyGlobalsToLocals } from "../../../src/scenes/Editor/Notebook/variables/globals/copyGlobalsToLocals"
import { globalReferences } from "../../../src/scenes/Editor/Notebook/variables/globals/globalReferences"
import { variablesParameterFor } from "../../../src/scenes/Editor/Notebook/declareUtils"
import { importNotebookVariables } from "../../../src/scenes/Editor/Monaco/importTabs"
import {
  getController,
  withBoundNotebook,
} from "../../../src/utils/notebooks/notebookController"
import { registerNotebookAgentDeps } from "../../../src/utils/notebooks/notebookAIBridge"
import { createImportValidateFor } from "../../../src/utils/notebooks/importRunValidation"
import {
  resolveHeadlessDeclareEntries,
  storedCellDeclareEntries,
} from "../../../src/utils/notebooks/notebookVariableOptions"
import { clearStatementClassCache } from "../../../src/utils/tools/permissions"
import { seedNotebookBuffer } from "./support/seedNotebookBuffer"
import {
  bindingsOf,
  createServer,
  declaredBy,
  expectedOf,
  fixed,
  HALF,
  listsOf,
  queried,
  randomScope,
  sharedNamesRead,
  textbox,
  typed,
  type Scope,
  type Statement,
} from "./support/statementScope"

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
// Monaco does not run in jsdom.
vi.mock("../../../src/components/SqlInput", () => ({
  SqlInput: ({ value }: { value: string }) => <pre>{value}</pre>,
}))

const HOUR = { from: "now-1h", to: "now" }
const QUARTER = { from: "now-15m", to: "now" }

const scopes: Record<string, Scope> = {
  "only shared": {
    shared: [
      fixed("a"),
      fixed("b", "f(@a)"),
      queried("c", { where: "s = @b" }),
    ],
    local: [],
  },
  "only local": {
    shared: [],
    local: [
      fixed("a"),
      textbox("b", "f(@a)"),
      queried("c", { where: "s = @b" }),
    ],
  },
  "shared chain into local": {
    shared: [fixed("a"), fixed("b", "f(@a)")],
    local: [fixed("c", "g(@b)"), typed("d", ["@c", "4"], ["@c"])],
  },
  both: {
    shared: [fixed("a", "'s'"), fixed("b", "f(@a)")],
    local: [fixed("a", "'l'"), fixed("c", "g(@a, @b)")],
  },
  "both, differing in case": {
    shared: [fixed("Venue", "'s'"), fixed("b", "f(@venue)")],
    local: [fixed("VENUE", "'l'"), fixed("c", "g(@venue)")],
  },
  "both, local reads the shared one it hides": {
    shared: [fixed("a", "'s'")],
    local: [fixed("a", "f(@a)")],
  },
  "both, local blank": {
    shared: [fixed("a", "'s'"), fixed("b", "f(@a)")],
    local: [textbox("a", ""), fixed("c", "g(@b)")],
  },
  "both, local above reads shared": {
    shared: [fixed("a", "'s'")],
    local: [fixed("b", "f(@a)"), fixed("a", "'l'")],
  },
  "both, local ones hide the ends of a shared chain": {
    shared: [fixed("a", "'s'"), fixed("b", "f(@a)"), fixed("c", "g(@b)")],
    local: [fixed("c", "'l'"), fixed("a", "'l'"), fixed("d")],
  },
  "both, lists on all": {
    shared: [queried("a", { rows: ["s1", "s2"] }), fixed("b", "f(@a)")],
    local: [queried("a", { rows: ["l1"], where: "2" })],
  },
  "both, local list unread": {
    shared: [fixed("a", "'s'")],
    local: [queried("a", { rows: new Error("table missing") })],
  },
  lists: {
    shared: [],
    local: [
      typed("a", ["1", "2"]),
      typed("b", ["1", "2"], ["2"]),
      queried("c", { picked: ["'x'"] }),
      queried("d"),
      typed("e", ["1", "2"], []),
    ],
  },
  "empty list, and what reads it": {
    shared: [],
    local: [queried("a", { rows: [] }), fixed("b", "f(@a)"), fixed("c")],
  },
  "failed list, and what reads it": {
    shared: [],
    local: [
      queried("a", { rows: new Error("table missing") }),
      fixed("b", "f(@a)"),
      fixed("c"),
    ],
  },
  "failed list with a pick": {
    shared: [],
    local: [
      queried("a", { rows: new Error("table missing"), picked: ["'x'"] }),
      fixed("b", "f(@a)"),
    ],
  },
  "list whose query waits, with a pick": {
    shared: [],
    local: [
      textbox("t", ""),
      queried("a", { where: "s = @t", picked: ["'x'"] }),
    ],
  },
  "an unpicked choice waits": {
    shared: [],
    local: [
      textbox("t", ""),
      typed("a", ["@t", "4"], ["4"]),
      fixed("b", "f(@a)"),
    ],
  },
  "an unpicked choice waits, shared": {
    shared: [textbox("t", ""), typed("a", ["@t", "4"], ["4"])],
    local: [fixed("b", "f(@a)")],
  },
  "blank shared text": {
    shared: [textbox("t", "")],
    local: [fixed("a", "f(@t)"), fixed("b", "g(@a)")],
  },
  "wrong order": {
    shared: [],
    local: [fixed("a", "f(@b)"), fixed("b"), fixed("c", "g(@b)")],
  },
  "a value the server refuses": {
    shared: [],
    local: [fixed("a", "nope(1)", "used"), fixed("b")],
  },
  "a value whose table is gone": {
    shared: [],
    local: [fixed("a", "(SELECT max(v) FROM missing)", "sent"), fixed("b")],
  },
  "an unfinished value": {
    shared: [],
    local: [fixed("a", "1 +", "sent"), fixed("b")],
  },
  "a very long value": {
    shared: [],
    local: [
      fixed("a", `'${"x".repeat(9000)}'`),
      fixed("b", "f(@a)"),
      fixed("c"),
    ],
  },
  "several long values": {
    shared: [],
    local: ["a", "b", "c", "d"].map((name) =>
      fixed(name, `'${"x".repeat(9000)}'`),
    ),
  },
  "values with half of a character": {
    shared: [fixed("s")],
    local: [
      fixed("a", `'${HALF}'`),
      textbox("b", `'${HALF}'`),
      typed("c", ["1", `'${HALF}'`]),
      queried("d", { rows: ["x", HALF] }),
      fixed("e", "f(@a)"),
      fixed("f"),
      fixed("g", `f(@timeFrom, '${HALF}')`),
    ],
  },
  "values with half of a character, shared": {
    shared: [
      fixed("a", `'${HALF}'`),
      textbox("b", `'${HALF}'`),
      typed("c", ["1", `'${HALF}'`]),
      queried("d", { rows: ["x", HALF] }),
      fixed("s"),
    ],
    local: [fixed("e", "f(@a)"), fixed("f")],
  },
  "a local list named as a shared list below it": {
    shared: [queried("a"), fixed("b", "f(@a)")],
    local: [textbox("t", ""), fixed("c", "f(@b)")],
  },
  time: {
    shared: [fixed("recent", "ts in @timeFilter")],
    local: [
      fixed("since", "@timeFrom"),
      fixed("both", "@recent and @since"),
      queried("l", { where: "@recent" }),
      fixed("p"),
    ],
  },
  "old time name": {
    shared: [],
    local: [
      fixed("timeFrom", "'2020'"),
      fixed("since", "f(@timeFrom)"),
      fixed("p"),
    ],
  },
  "old time name, blank": {
    shared: [],
    local: [
      textbox("timeFrom", ""),
      fixed("since", "f(@timeFrom)"),
      fixed("p"),
    ],
  },
}

const times: Record<
  string,
  { timeRange?: Scope["timeRange"]; cell: CellTime }
> = {
  "no range": { cell: {} },
  "notebook range": { timeRange: HOUR, cell: {} },
  "cell range": { cell: { timeRange: QUARTER } },
  "both ranges": { timeRange: HOUR, cell: { timeRange: QUARTER } },
  "shift alone": { cell: { timeShift: "-1d" } },
  "shifted notebook range": { timeRange: HOUR, cell: { timeShift: "-1d" } },
}

const statementsFor = (scope: Scope): Statement[] => {
  const names = [
    ...new Set(
      [...scope.shared, ...scope.local].map(({ variable }) =>
        variable.name.toLowerCase(),
      ),
    ),
  ]
  const last = names.at(-1)!
  return [
    { sql: "SELECT * FROM a_view", names: [] },
    ...names.map((name, i) => ({
      sql: `SELECT @${i % 2 ? name.toUpperCase() : name} v FROM a_view`,
      names: [name],
    })),
    {
      sql: `DECLARE @${names[0]} := 'own'\nSELECT @${names[0]} v FROM a_view`,
      names: [],
      own: [names[0]],
    },
    ...(names.length > 1
      ? [
          {
            sql: `DECLARE @${names[0]} := 'own'\nSELECT @${names[0]} v, @${last} w FROM a_view`,
            names: [last],
            own: [names[0]],
          },
        ]
      : []),
    { sql: `SELECT * FROM a_view WHERE @timeFilter`, names: ["timefilter"] },
  ]
}

// --- The console on a server that answers at once

type Request = { kind: "check" | "read"; sql: string; variables?: string }

// As the client, which sends nothing that a URL cannot hold.
const urlError = (sql: string, variables = ""): Error | undefined => {
  try {
    encodeURIComponent(sql + variables)
  } catch (error) {
    return error as Error
  }
}

const connect = (scope: Scope) => {
  const server = createServer()
  server.add(scope)
  const sent: Request[] = []
  // The rows of this query wait until they are released.
  const held: { sql?: string; release: () => void } = {
    release: () => undefined,
  }
  const columns = [{ name: "v", type: "SYMBOL" }]
  const quest = {
    validateQuery: (sql: string, _: unknown, variables?: string) => {
      const refusal = urlError(sql, variables)
      if (refusal) return Promise.reject(refusal)
      sent.push({ kind: "check", sql, variables })
      // As a request that is too long for the server.
      if (sql.length > 30_000)
        return Promise.reject(new TypeError("Failed to fetch"))
      const failure = server.failure(sql, variables)
      return Promise.resolve(
        failure
          ? { query: sql, position: 0, ...failure }
          : { query: sql, columns, timestamp: -1 },
      )
    },
    queryRaw: (sql: string, { variables }: { variables?: string } = {}) => {
      const refusal = urlError(sql, variables)
      if (refusal) return { queryId: 0, promise: Promise.reject(refusal) }
      sent.push({ kind: "read", sql, variables })
      const failure = server.failure(sql, variables)
      const dataset = server.rowsOf(sql).map((value) => [value])
      const answer = failure
        ? { type: Type.ERROR, position: 0, ...failure }
        : { type: Type.DQL, columns, dataset, count: dataset.length }
      return {
        queryId: sent.length,
        promise:
          held.sql === sql
            ? new Promise((resolve) => {
                held.release = () => resolve(answer)
              })
            : Promise.resolve(answer),
      }
    },
    abort: () => undefined,
  } as unknown as Client
  registerNotebookAgentDeps({ getQuest: () => quest })
  return {
    quest,
    server,
    sent,
    held,
    last: (kind: Request["kind"], sql: string) =>
      sent.findLast((request) => request.kind === kind && request.sql === sql),
  }
}
type Connection = ReturnType<typeof connect>

let nextId = 5000
const variablesOf = ({ shared, local }: Scope) => ({
  shared: shared.map(({ variable }) => variable),
  local: local.map(({ variable }) => variable),
})

const storeShared = (variables: NotebookVariable[]) =>
  db.notebook_globals.put({ id: "globals", variables, revision: 1 })
const addNotebook = async (
  local: NotebookVariable[],
  cells: NotebookCell[],
  timeRange?: Scope["timeRange"],
) => {
  const id = nextId++
  const view: NotebookViewState = {
    cells,
    settings: { variables: local, ...(timeRange && { timeRange }) },
  }
  await seedNotebookBuffer(id, view)
  return { id, view }
}
// Stores a notebook, and nothing else.
const store = async (
  shared: NotebookVariable[],
  ...notebook: Parameters<typeof addNotebook>
) => {
  // A new database: fake-indexeddb slows down with each transaction.
  await db.delete()
  await db.open()
  await storeShared(shared)
  return addNotebook(...notebook)
}

let actions: NotebookActions
let globals: GlobalVariablesActions
let state: ReturnType<typeof useNotebookVariablesState>
let engine: ReturnType<typeof useCellRefresh>
const Probe = () => {
  actions = useNotebookActions()
  globals = useGlobalVariablesActions()
  state = useNotebookVariablesState()
  engine = useCellRefresh()
  return null
}

const turn = () => act(() => new Promise((resolve) => setTimeout(resolve, 1)))
// The globals are read, and every list has loaded.
const settled = async () => {
  for (let quiet = 0, turns = 0; quiet < 3; turns++) {
    if (turns > 500) throw new Error("The variables do not settle.")
    await turn()
    quiet =
      globals.getAbove() !== null && !state.variablesPending ? quiet + 1 : 0
  }
}

const open = (
  { quest }: Connection,
  { id, view }: { id: number; view: NotebookViewState },
) => {
  const context = {
    questExecution: new QueryExecutionManager(),
    quest,
  } as unknown as React.ContextType<typeof QuestContext>
  renderWithRedux(
    <QuestContext.Provider value={context}>
      <GlobalVariablesProvider>
        <NotebookProvider bufferId={id} initialState={view}>
          <VariablesDialog />
          <Probe />
        </NotebookProvider>
      </GlobalVariablesProvider>
    </QuestContext.Provider>,
  )
}
const close = async (id: number) => {
  cleanup()
  await waitFor(() => expect(getController(id)?.kind).not.toBe("live"), {
    interval: 1,
  })
}

let copiedText = ""
beforeEach(() => {
  // jsdom has no canvas, no matchMedia and no clipboard.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
  vi.stubGlobal("matchMedia", () => ({ matches: false }))
  vi.stubGlobal("isSecureContext", true)
  vi.stubGlobal("navigator", {
    ...navigator,
    clipboard: {
      writeText: (text: string) => {
        copiedText = text
        return Promise.resolve()
      },
    },
  })
})
afterEach(cleanup)

// --- What is compared

const short = (value: string | null | undefined) =>
  value == null ? "nothing" : value.slice(0, 60)

const differences = (
  statement: Statement,
  parameter: string | undefined,
  scope: Scope,
  cell: CellTime = {},
  // The place sends only what the statement names.
  namedOnly = false,
): string[] => {
  const { named, others, open, refused } = expectedOf(
    statement,
    bindingsOf(scope, cell),
  )
  const { values, error } = declaredBy(parameter)
  // The server's error names the variable that is wrong.
  if (refused)
    return error?.includes(`(in variable @${refused})`)
      ? []
      : [`@${refused} is missing, which the server refuses`]
  // One that nobody has checked and the statement does not name fails it too.
  if (error && [...scope.shared, ...scope.local].some((d) => d.refused))
    return []
  const found = [...named].flatMap(([name, value]) =>
    (values.get(name) ?? null) === value
      ? []
      : [`@${name} is ${short(values.get(name))}, not ${short(value)}`],
  )
  // The server refuses a statement with a name that has no value.
  if ([...named.values()].includes(null)) return found
  if (error) found.push(error)
  if (namedOnly) return found
  const names = [...values.keys()].filter(
    (name) => !/^(__|zz_)/.test(name) && !named.has(name),
  )
  for (const name of new Set([...others.keys(), ...names])) {
    const actual = values.get(name)
    if (open.has(name)) {
      if (actual !== undefined && actual !== open.get(name))
        found.push(
          `a view gets ${short(actual)} for @${name}, not ${short(open.get(name))} or nothing`,
        )
    } else if (others.get(name) !== actual) {
      found.push(
        `a view gets ${short(actual)} for @${name}, not ${short(others.get(name))}`,
      )
    }
  }
  return found
}

type Report = (place: string, statement: string, found: string[]) => void
const reporting = () => {
  const lines: string[] = []
  const report: Report = (place, statement, found) =>
    found.forEach((line) =>
      lines.push(`${place}: ${statement.replace("\n", " ")}: ${line}`),
    )
  return { lines, report }
}
const attempt = async (
  report: Report,
  place: string,
  { sql }: Statement,
  task: () => Promise<string[]>,
) =>
  report(
    place,
    sql,
    await task().catch((error: unknown) => [`fails with ${String(error)}`]),
  )

// Every way a cell is read or shown, with its notebook closed and open.
const compareCells = async (scope: Scope, cell: CellTime) => {
  const { lines, report } = reporting()
  const connection = connect(scope)
  const { quest, sent, last } = connection
  const { shared, local } = variablesOf(scope)
  const statements = statementsFor(scope)
  const cells = statements.map(({ sql }, position) => ({
    id: `c${position}`,
    position,
    value: sql,
    ...cell,
  }))
  const { id, view } = await store(shared, local, cells, scope.timeRange)
  const compare = (statement: Statement, request?: Request, named = false) =>
    differences(statement, request?.variables, scope, cell, named)

  const check = createImportValidateFor(quest)({
    bufferId: id,
    view,
    candidateIds: [],
  })
  for (const [index, statement] of statements.entries())
    await attempt(report, "check of an import", statement, async () => {
      sent.length = 0
      await check(cells[index])(statement.sql)
      return compare(statement, last("check", statement.sql), true)
    })

  await db.notebook_options.clear()
  for (const place of ["closed, first run", "closed, next run"])
    for (const [index, statement] of statements.entries())
      await attempt(report, place, statement, async () => {
        sent.length = 0
        await withBoundNotebook(id, (c) => c.runCell(`c${index}`))
        const lists = listsOf(scope, statement)
        const unneeded = sent.filter(
          ({ kind, sql }) =>
            kind === "read" && sql !== statement.sql && !lists.has(sql),
        )
        return [
          // Lists that no cell has read yet have no values for a view.
          ...compare(
            statement,
            last("read", statement.sql),
            place === "closed, first run",
          ),
          ...unneeded.map(({ sql }) => `reads the list ${sql}`),
        ]
      })
  for (const [index, statement] of statements.entries())
    await attempt(report, "agent is told, closed", statement, async () => {
      const entries = await storedCellDeclareEntries(
        id,
        view.settings!,
        cells[index],
      )
      const text = variablesParameterFor(statement.sql, entries)?.text
      return differences(statement, text, scope, cell)
    })

  open(connection, { id, view })
  await settled()
  for (const [index, statement] of statements.entries())
    await attempt(report, "open", statement, async () => {
      sent.length = 0
      clearStatementClassCache()
      await act(async () => {
        // An automatic run checks the statement first.
        const gate = { kind: "autoRun", initiator: "user" } as const
        await actions.runCell(`c${index}`, undefined, undefined, false, gate)
      })
      const found = compare(statement, last("check", statement.sql))
      if (!last("read", statement.sql)) return found
      found.push(...compare(statement, last("read", statement.sql)))
      sent.length = 0
      await act(async () => engine?.refresh(`c${index}`))
      const refreshed = last("read", statement.sql)
      if (refreshed) found.push(...compare(statement, refreshed))
      return found
    })
  // Why one has no value. An undefined name is wrong, any other only waits.
  const definitions = bindingsOf(scope).slice(scope.timeRange ? 3 : 0)
  for (const [index, { name, problem }] of definitions.entries()) {
    const { errors } =
      index < shared.length
        ? globals.getState()
        : { errors: state.variableErrors }
    if (problem !== "undefined" && errors[name]?.includes("not declared above"))
      report("reason", `@${name}`, [errors[name]])
  }
  const told = actions.getCellDeclareEntries("c0")
  const latest = new Map(
    bindingsOf(scope, cell).map((binding) => [binding.key, binding.value]),
  )
  for (const { name, value } of variableSuggestions(
    globals.getVariables(),
    actions.getVariables() ?? [],
    told,
  ))
    if ((latest.get(name.toLowerCase()) ?? null) === null)
      report(
        "completion",
        `@${name}`,
        value === undefined ? [] : ["has a value"],
      )
    else
      report("completion", `@${name}`, value === undefined ? ["has none"] : [])
  await close(id)
  return lines
}

const requestOf = (statement: Statement) => `${statement.sql} LIMIT 9`
const probesOf = (statements: Statement[]) =>
  statements.map((statement, index) => {
    const { variable } = queried(`zz_${index}`)
    return {
      ...variable,
      source: { type: "query" as const, query: requestOf(statement) },
    } as NotebookVariable
  })

// The same statements as the queries of lists below the scope: in a closed and
// an open notebook, and by Run query in the dialog, with the lists above loaded
// or not. The dialog also copies the scope.
const compareLists = async (scope: Scope) => {
  const { lines, report } = reporting()
  const connection = connect(scope)
  const { quest, sent, last, server } = connection
  const { shared, local } = variablesOf(scope)
  const { timeRange } = scope
  const statements = statementsFor(scope)
  const probes = probesOf(statements)
  const isMet = (statement: Statement) =>
    ![...expectedOf(statement, bindingsOf(scope)).named.values()].includes(null)
  const compare = (statement: Statement, namedOnly = false): string[] => {
    const requests = (["check", "read"] as const).flatMap(
      (kind) => last(kind, requestOf(statement)) ?? [],
    )
    if (!isMet(statement))
      return requests.length > 0 ? ["sent without a value that it reads"] : []
    if (requests.length === 0) return ["not sent"]
    return requests.flatMap(({ variables }) =>
      differences(statement, variables, scope, {}, namedOnly),
    )
  }
  const cells = probes.map(({ name }, position) => ({
    id: `c${position}`,
    position,
    value: `SELECT @${name}`,
  }))
  const notebook = await store(shared, [...local, ...probes], cells, timeRange)
  const { id } = notebook
  // Loads the lists of the scope.
  await resolveHeadlessDeclareEntries({
    bufferId: id,
    quest,
    settings: { variables: local, timeRange },
    globals: { variables: shared, revision: 1 },
    signal: new AbortController().signal,
  }).catch(() => undefined)
  for (const [index, statement] of statements.entries())
    await attempt(report, "list, closed", statement, async () => {
      sent.length = 0
      await withBoundNotebook(id, (c) => c.runCell(`c${index}`))
      return compare(statement)
    })

  for (const loaded of [true, false]) {
    const place = loaded ? "Run query" : "Run query, nothing loaded"
    await db.notebook_options.clear()
    sent.length = 0
    server.setOffline(!loaded)
    open(connection, notebook)
    await settled()
    if (loaded)
      for (const statement of statements)
        report("list, open", statement.sql, compare(statement))
    server.setOffline(false)
    fireEvent.click(getHook("notebook-variables"))
    const dialog = getHook("variables-dialog")
    if (loaded) {
      copiedText = ""
      const copy = within(dialog).getByRole("button", { name: /copy/i })
      if (!copy.hasAttribute("disabled")) {
        fireEvent.click(copy)
        await turn()
        const { values, error } = declaredBy(
          copiedText.replace(/^DECLARE\s*/, "") || undefined,
        )
        const isRefused = [...scope.shared, ...scope.local].some(
          ({ refused }) => refused,
        )
        for (const { key, value } of new Map(
          bindingsOf(scope).map((binding) => [binding.key, binding]),
        ).values())
          if (!isRefused && (values.get(key) ?? null) !== value)
            report("copy", `@${key}`, [
              `is ${short(values.get(key))}, not ${short(value)}`,
              ...(error ? [error] : []),
            ])
      }
    }
    for (const [index, statement] of statements.entries()) {
      sent.length = 0
      fireEvent.click(within(dialog).getByText(`@zz_${index}`))
      await act(async () => {
        fireEvent.click(getHook("variable-run-query"))
        await new Promise((resolve) => setTimeout(resolve, 1))
      })
      const shown = queryHook("variable-query-error")?.textContent
      report(
        place,
        statement.sql,
        compare(statement, !loaded).map((line) =>
          line === "not sent" ? `not sent: ${shown}` : line,
        ),
      )
    }
    await close(id)
  }
  return lines
}

// Copy and an import refuse when a notebook hides a shared variable that it reads
// all the same, by another definition. They change nothing then.
const hidesWhatItReads = (scope: Scope, statements: Statement[]) => {
  const own = new Set(
    scope.local.map(({ variable: v }) => v.name.toLowerCase()),
  )
  return statements.some((statement) =>
    sharedNamesRead(scope, statement).some((name) =>
      own.has(name.toLowerCase()),
    ),
  )
}
const isRefusal = (error: unknown) =>
  String(error).includes("Rename the notebook variable first.")

// The notebook in a browser that shares nothing, after an export and an import,
// and after its shared variables were copied into it.
const compareElsewhere = async (scope: Scope, cell: CellTime) => {
  const { lines, report } = reporting()
  const { sent, last } = connect(scope)
  const { shared, local } = variablesOf(scope)
  const statements = statementsFor(scope)
  const cells = statements.map(({ sql }, position) => ({
    id: `c${position}`,
    position,
    value: sql,
    ...cell,
  }))
  const run = async (place: string, id: number) => {
    for (const [index, statement] of statements.entries())
      await attempt(report, place, statement, async () => {
        sent.length = 0
        await withBoundNotebook(id, (c) => c.runCell(`c${index}`))
        const parameter = last("read", statement.sql)?.variables
        return differences(statement, parameter, scope, cell, true)
      })
  }
  const mayRefuse = hidesWhatItReads(scope, statements)

  const { view } = await store(shared, local, cells, scope.timeRange)
  const { settings } = JSON.parse(
    JSON.stringify(inlineReferencedGlobals(view, shared)),
  ) as { settings: Record<string, unknown> }
  try {
    const { variables } = importNotebookVariables(settings, [])
    const { id } = await store([], variables, cells, scope.timeRange)
    await run("imported", id)
  } catch (error) {
    if (!mayRefuse || !isRefusal(error)) throw error
  }
  const { id } = await store(shared, local, cells, scope.timeRange)
  try {
    await copyGlobalsToLocals(shared)
    await db.notebook_globals.clear()
    await run("shared variables copied", id)
  } catch (error) {
    if (!mayRefuse || !isRefusal(error)) throw error
  }
  return lines
}

// The shared variables go away: which notebooks the user is asked about, whether
// the others stay as they are, and which ones Copy writes to. There is one
// notebook for each statement.
const compareRemoval = async (scope: Scope) => {
  const { lines, report } = reporting()
  const { sent, last } = connect(scope)
  const { shared, local } = variablesOf(scope)
  const statements = statementsFor(scope)
  await store(shared, [], [])
  const ids: number[] = []
  for (const { sql } of statements) {
    const cells = [{ id: "c", position: 0, value: sql }]
    const { id } = await addNotebook(local, cells, scope.timeRange)
    await db.buffers.update(id, { label: sql })
    ids.push(id)
  }

  const asked = await globalReferences(shared)
  await db.notebook_globals.clear()
  for (const [index, statement] of statements.entries())
    await attempt(report, "removed", statement, async () => {
      const read = sharedNamesRead(scope, statement)
      const named = asked.flatMap(({ name, notebooks }) =>
        notebooks.includes(statement.sql) ? [name] : [],
      )
      if (named.join() !== read.join())
        return [`asks about ${named.join() || "none"}, not ${read.join()}`]
      if (read.length > 0) return []
      sent.length = 0
      await withBoundNotebook(ids[index], (c) => c.runCell("c"))
      const parameter = last("read", statement.sql)?.variables
      return differences(statement, parameter, scope, {}, true)
    })

  await storeShared(shared)
  const mayRefuse = hidesWhatItReads(scope, statements)
  const isCopied = await copyGlobalsToLocals(shared).then(
    () => true,
    (error: unknown) => {
      if (!mayRefuse || !isRefusal(error)) throw error
      return false
    },
  )
  for (const [index, statement] of statements.entries()) {
    const { settings } = (await db.buffers.get(ids[index]))!.notebookViewState!
    const added = settings!.variables!.length - local.length
    const read = isCopied ? sharedNamesRead(scope, statement).length : 0
    if (added !== read)
      report("copy", statement.sql, [`adds ${added} variables, not ${read}`])
  }
  return lines
}

type Case = { name: string; scope: Scope; cell: CellTime }
const casesOf = (names: string[], time: keyof typeof times): Case[] =>
  names.map((name) => {
    const { timeRange, cell } = times[time]
    return {
      name: `${name}, ${time}`,
      scope: { ...scopes[name], timeRange },
      cell,
    }
  })
const allScopes = Object.keys(scopes)

describe("a scope gives a statement the same variables everywhere", () => {
  it.each([
    ...casesOf(allScopes, "no range"),
    ...casesOf(
      [
        "both, local blank",
        "an unpicked choice waits",
        "an unpicked choice waits, shared",
        "a value the server refuses",
        "an unfinished value",
        "values with half of a character",
        "time",
        "old time name",
        "old time name, blank",
      ],
      "cell range",
    ),
  ])("cells: $name", async ({ scope, cell }) => {
    expect(await compareCells(scope, cell)).toEqual([])
  })

  it.each([
    ...casesOf(
      [
        "only shared",
        "both, local reads the shared one it hides",
        "both, lists on all",
        "an unpicked choice waits, shared",
        "failed list with a pick",
        "values with half of a character",
      ],
      "no range",
    ),
    ...casesOf(["time"], "notebook range"),
  ])("lists and the dialog: $name", async ({ scope }) => {
    expect(await compareLists(scope)).toEqual([])
  })

  it.each(
    casesOf(
      allScopes.filter((name) => name.startsWith("both")),
      "no range",
    ),
  )("elsewhere: $name", async ({ scope, cell }) => {
    expect(await compareElsewhere(scope, cell)).toEqual([])
  })

  it.each([
    ...casesOf(
      allScopes.filter((name) => scopes[name].shared.length > 0),
      "no range",
    ),
    ...casesOf(["time"], "notebook range"),
  ])("without the shared ones: $name", async ({ scope }) => {
    expect(await compareRemoval(scope)).toEqual([])
  })

  it("random scopes read the shared ones that they cannot do without", () => {
    for (let seed = 1; seed <= 500; seed++) {
      const scope = randomScope(seed)
      const { shared, local } = variablesOf(scope)
      for (const statement of statementsFor(scope)) {
        const cells = [{ id: "c", position: 0, value: statement.sql }]
        const view = { cells, settings: { variables: local } }
        expect(
          referencedGlobals(view, shared).map(({ name }) => name),
          `seed ${seed}: ${statement.sql}`,
        ).toEqual(sharedNamesRead(scope, statement))
      }
    }
  })

  // Each seed always gives the same scope.
  it.each([200, 201, 212, 226, 231])("random scope %i", async (seed) => {
    const [time, { timeRange, cell }] = Object.entries(times)[seed % 6]
    const scope = { ...randomScope(seed), timeRange }
    expect([time, ...(await compareCells(scope, cell))]).toEqual([time])
    expect(await compareElsewhere(scope, cell)).toEqual([])
  })

  it("leaves out a list that has values for another input, until it is read", async () => {
    // Given a list with stored values for another range, and a server that still
    // reads it for this one
    const list = queried("sym", { where: "@timeFilter", rows: ["new"] })
    const scope = {
      shared: [],
      local: [list, fixed("p")],
      timeRange: times["notebook range"].timeRange,
    }
    const connection = connect(scope)
    const [view, named] = ["SELECT * FROM a_view", "SELECT @sym v FROM a_view"]
    const cells = [view, named].map((value, position) => ({
      id: `c${position}`,
      position,
      value,
    }))
    const { local } = variablesOf(scope)
    const notebook = await store([], local, cells, scope.timeRange)
    await db.notebook_options.put({
      owner: notebookOptionsOwner(notebook.id),
      name: "sym",
      options: [{ value: "'old'", label: "old" }],
      fetchedAt: 1,
      context: "of another range",
    })
    connection.held.sql = list.query
    open(connection, notebook)
    await waitFor(() =>
      expect(connection.last("read", list.query!)).toBeDefined(),
    )

    // When a cell runs that names it, and one with a view that can use it
    act(() => {
      void actions.runCell("c0")
      void actions.runCell("c1")
    })

    // Then the view does not get the old values, and the other cell waits
    await waitFor(() =>
      expect(connection.last("read", view)?.variables).toBe("@p := 'p'"),
    )
    expect(connection.last("read", named)).toBeUndefined()
    connection.held.sql = undefined
    connection.held.release()
    await waitFor(() =>
      expect(connection.last("read", named)?.variables).toBe(
        "@sym := 'new'\n, @p := 'p'",
      ),
    )
    await settled()
    await close(notebook.id)
  })
})
