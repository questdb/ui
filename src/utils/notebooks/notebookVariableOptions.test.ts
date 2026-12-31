import "../../test/stubBrowserGlobals"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { db } from "../../store/db"
import type {
  ListVariable,
  NotebookCell,
  NotebookVariable,
} from "../../store/notebook"
import {
  GLOBAL_OPTIONS_OWNER,
  loadStoredOptions,
  notebookOptionsOwner,
  saveStoredOptions,
} from "../../store/notebookOptions"
import { variableOptionsContext } from "../../scenes/Editor/Notebook/variables/options/fetchVariableOptions"
import { withCellTime } from "../../scenes/Editor/Notebook/variables/cellTime"
import { expressions } from "../../test/variables"
import type { Client } from "../questdb/client"
import { TIME_VARIABLE_NAMES } from "../../scenes/Editor/Notebook/variables/timeRange"
import { changedVariableNames } from "../../scenes/Editor/Notebook/variables/variableChanges"
import type { VariableFailures } from "../../scenes/Editor/Notebook/variables/prepareVariables"
import {
  prepareNotebookVariables,
  resolveHeadlessDeclareEntries,
  storedCellDeclareEntries,
  storedListValues,
} from "./notebookVariableOptions"

const BUFFER_ID = 7

const queryList = (name: string, query: string): ListVariable => ({
  name,
  kind: "list",
  source: { type: "query", query },
  sort: "none",
  multi: true,
  includeAll: true,
  all: { mode: "list" },
  selected: "all",
})

const symbolRows = (values: string[]) => ({
  type: "dql",
  columns: [{ name: "symbol", type: "SYMBOL" }],
  dataset: values.map((value) => [value]),
  count: values.length,
})

const makeQuest = (responses: unknown[]) => {
  const sent: string[] = []
  const quest = {
    validateQuery: () =>
      Promise.resolve({
        query: "",
        columns: [{ name: "symbol", type: "SYMBOL" }],
        timestamp: -1,
      }),
    queryRaw: (sql: string, { variables }: { variables?: string } = {}) => {
      sent.push(variables ? `DECLARE ${variables}\n${sql}` : sql)
      return { promise: Promise.resolve(responses.shift()), queryId: "q" }
    },
    abort: () => undefined,
  } as unknown as Client
  return { quest, sent }
}

const resolve = (
  quest: Client,
  settings: Parameters<typeof resolveHeadlessDeclareEntries>[0]["settings"],
  globals: ListVariable[] = [],
) =>
  resolveHeadlessDeclareEntries({
    bufferId: BUFFER_ID,
    quest,
    settings,
    globals: { variables: globals, revision: 0 },
    signal: new AbortController().signal,
  })

describe("resolveHeadlessDeclareEntries", () => {
  beforeEach(async () => {
    await db.buffers.clear()
    await db.notebook_options.clear()
    await db.buffers.bulkPut([
      { id: BUFFER_ID, label: "nb 7", value: "", position: 0 },
      { id: 8, label: "nb 8", value: "", position: 1 },
    ])
  })

  it("prepares a retained pick's global input without waiting for unselected options", async () => {
    // Given
    const { quest, sent } = makeQuest([symbolRows(["LSE"])])
    const available = queryList("available", "SELECT venue FROM other")
    const current = queryList("current", "SELECT venue FROM trades")
    const pick: ListVariable = {
      ...queryList("pick", ""),
      source: { type: "custom", entries: "@available" },
      selected: [{ value: "@current", label: "Current" }],
    }

    // When
    const { entries } = await resolveHeadlessDeclareEntries({
      bufferId: BUFFER_ID,
      quest,
      settings: { variables: [pick] },
      globals: { variables: [available, current], revision: 0 },
      signal: new AbortController().signal,
      sql: "SELECT @pick",
    })

    // Then
    expect(sent).toEqual(["SELECT venue FROM trades"])
    expect(entries).toEqual([
      { name: "current", value: "'LSE'" },
      { name: "pick", value: "@current" },
    ])
  })

  it("declares stored values without running the option query", async () => {
    // Given
    await saveStoredOptions({
      owner: notebookOptionsOwner(BUFFER_ID),
      name: "pair",
      options: [{ value: "'EURUSD'", label: "EURUSD" }],
      fetchedAt: 1,
      context: variableOptionsContext(
        queryList(
          "pair",
          "SELECT DISTINCT symbol FROM fx_trades",
        ) as Parameters<typeof variableOptionsContext>[0],
        [],
      ),
    })
    const { quest, sent } = makeQuest([])

    // When
    const { entries } = await resolve(quest, {
      variables: [queryList("pair", "SELECT DISTINCT symbol FROM fx_trades")],
    })

    // Then
    expect(entries).toEqual([{ name: "pair", value: "'EURUSD'" }])
    expect(sent).toEqual([])
  })

  it("fetches a missing global before a notebook list that depends on it and stores both", async () => {
    // Given
    const { quest, sent } = makeQuest([
      symbolRows(["LSE"]),
      symbolRows(["EURUSD", "GBPUSD"]),
    ])

    // When
    const { entries } = await resolve(
      quest,
      {
        timeRange: { from: "now-1h", to: "now" },
        variables: [
          queryList(
            "pair",
            "SELECT DISTINCT symbol FROM fx_trades WHERE venue = @venue",
          ),
        ],
      },
      [queryList("venue", "SELECT DISTINCT venue FROM fx_trades")],
    )

    // Then
    expect(sent[0]).toContain("SELECT DISTINCT venue FROM fx_trades")
    expect(sent[0]).not.toContain("DECLARE")
    expect(sent[1]).toContain("@venue := 'LSE'")
    expect(sent[1]).not.toContain("@timeFrom")
    expect(entries.map((e) => e.name)).toEqual([
      "timeTo",
      "timeFrom",
      "timeFilter",
      "venue",
      "pair",
    ])
    expect(entries.find((e) => e.name === "pair")?.value).toBe(
      "('EURUSD', 'GBPUSD')",
    )
    expect(await loadStoredOptions(GLOBAL_OPTIONS_OWNER)).toHaveLength(1)
    expect(
      await loadStoredOptions(notebookOptionsOwner(BUFFER_ID)),
    ).toHaveLength(1)
  })

  it("stores nothing for a failed list and continues with the next", async () => {
    // Given
    const { quest } = makeQuest([
      { type: "error", error: "table does not exist" },
      symbolRows(["EURUSD"]),
    ])

    // When
    const { entries } = await resolve(quest, {
      variables: [
        queryList("broken", "SELECT symbol FROM nope"),
        queryList("pair", "SELECT DISTINCT symbol FROM fx_trades"),
      ],
    })

    // Then
    expect(entries).toEqual([{ name: "pair", value: "'EURUSD'" }])
    expect(
      (await loadStoredOptions(notebookOptionsOwner(BUFFER_ID))).map(
        (r) => r.name,
      ),
    ).toEqual(["pair"])
  })

  it("resolves each notebook's range and dependent lists while reusing matching inputs", async () => {
    const globals = [
      queryList("venue", "SELECT cast(@timeFrom as string) venue"),
    ]
    const variables = [queryList("pair", "SELECT @venue symbol")]
    const jan = { from: "2025-01-01", to: "2025-01-02" }
    const feb = { from: "2025-02-01", to: "2025-02-02" }
    const { quest, sent } = makeQuest([
      symbolRows(["January"]),
      symbolRows(["January"]),
      symbolRows(["February"]),
      symbolRows(["February"]),
      symbolRows(["January"]),
    ])
    const run = (bufferId: number, timeRange: typeof jan) =>
      resolveHeadlessDeclareEntries({
        bufferId,
        quest,
        settings: { timeRange, variables },
        globals: { variables: globals, revision: 0 },
        signal: new AbortController().signal,
      })
    await run(7, jan)
    await run(8, feb)
    const again = await run(7, jan)
    expect(again.entries.find((entry) => entry.name === "venue")?.value).toBe(
      "'January'",
    )
    expect(again.entries.find((entry) => entry.name === "pair")?.value).toBe(
      "'January'",
    )
    expect(sent).toHaveLength(5)
    expect(sent[2]).toContain("2025-02-01")
    expect(sent[4]).toContain("2025-01-01")
    // The local January cache is still valid; a repeat also reuses the global.
    await run(7, jan)
    expect(sent).toHaveLength(5)
  })

  it("refreshes legacy cache rows and excludes stale declarations after a failed fetch", async () => {
    await saveStoredOptions({
      owner: GLOBAL_OPTIONS_OWNER,
      name: "venue",
      options: [{ value: "'OLD'", label: "OLD" }],
      fetchedAt: 1,
    })
    const { quest, sent } = makeQuest([{ type: "error", error: "offline" }])
    const result = await resolve(quest, {}, [
      queryList("venue", "SELECT venue FROM t"),
    ])
    expect(sent).toHaveLength(1)
    expect(result.entries).toEqual([])
  })
})

describe("a run in a closed notebook, after an earlier one", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    await db.notebook_options.clear()
    await db.notebook_globals.clear()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const RECENT = "SELECT symbol FROM trades WHERE ts IN @timeFilter"
  const relative = { from: "now-1h", to: "now" }
  const fixed = { from: "2025-01-01", to: "2025-01-02" }
  const picked = [{ value: "'PICK'", label: "PICK" }]
  const failed = { type: "error", error: "table is busy" }
  it.each<{
    list: string
    sql?: string
    query?: string
    timeRange?: typeof fixed
    fields?: Partial<ListVariable>
    first?: string[]
    seconds?: number
    answer?: unknown
    reads: number
    value: string
  }>([
    { list: "of a relative range", reads: 1, value: "'NEW'" },
    {
      list: "whose query calls now()",
      query: "SELECT symbol FROM trades WHERE ts >\nnow()",
      timeRange: fixed,
      reads: 1,
      value: "'NEW'",
    },
    {
      list: "that reads a variable with today()",
      query: "SELECT symbol FROM trades WHERE ts > @since",
      timeRange: fixed,
      reads: 1,
      value: "'NEW'",
    },
    {
      list: "that had no rows a second ago",
      timeRange: fixed,
      first: [],
      seconds: 1,
      reads: 1,
      value: "'NEW'",
    },
    {
      list: "whose new read fails",
      answer: failed,
      reads: 1,
      value: "'OLD'",
    },
    {
      list: "of a relative range, read a second ago",
      seconds: 1,
      reads: 0,
      value: "'OLD'",
    },
    { list: "of fixed dates", timeRange: fixed, reads: 0, value: "'OLD'" },
    {
      list: "with a picked value",
      fields: { selected: picked },
      reads: 0,
      value: "'PICK'",
    },
    {
      list: "that only the query of a list with a picked value reads",
      sql: "SELECT @below",
      reads: 0,
      value: "'OLD'",
    },
    {
      list: "without rows that the query of a list with a picked value reads",
      sql: "SELECT @below",
      first: [],
      seconds: 1,
      reads: 1,
      value: "'NEW'",
    },
    {
      list: "with a text for All",
      fields: { all: { mode: "custom", value: "'%'" } },
      reads: 0,
      value: "'%'",
    },
  ])(
    "reads a list $list $reads times",
    async ({
      sql = "SELECT @pair",
      query = RECENT,
      timeRange = relative,
      fields,
      first = ["OLD"],
      seconds = 3600,
      answer = symbolRows(["NEW"]),
      reads,
      value,
    }) => {
      // Given a list that a run has read
      const settings = {
        timeRange,
        variables: [
          ...expressions({ since: "today()" }),
          { ...queryList("pair", query), ...fields },
          { ...queryList("below", "SELECT @pair"), selected: picked },
        ],
      }
      const { quest, sent } = makeQuest([
        symbolRows(first),
        answer,
        symbolRows(["BELOW"]),
      ])
      const readsSoFar = () => sent.filter((s) => s.endsWith(query)).length
      const run = () =>
        resolveHeadlessDeclareEntries({
          bufferId: BUFFER_ID,
          quest,
          settings,
          globals: { variables: [], revision: 0 },
          signal: new AbortController().signal,
          sql,
        })
      await run()
      expect(readsSoFar()).toBe(1)

      // When time passes, an agent reads the notebook and runs the cell again
      vi.setSystemTime(Date.now() + seconds * 1000)
      const told = await storedListValues(BUFFER_ID, settings)
      const { entries } = await run()

      // Then only the run reads the list, if other values can be there by now
      expect(told.pair.options).toHaveLength(first.length)
      expect(told.pair.stale).toBeUndefined()
      expect(readsSoFar()).toBe(1 + reads)
      expect(entries.find(({ name }) => name === "pair")?.value).toBe(value)
    },
  )
})

describe("a cell of a closed notebook without a time range", () => {
  beforeEach(async () => {
    await db.notebook_options.clear()
    await db.notebook_globals.clear()
  })

  const hour = { timeRange: { from: "now-1h", to: "now" } }
  const time = ["timeTo", "timeFrom", "timeFilter"]
  const recent = expressions({ recent: "ts in @timeFilter" })
  it.each<
    [
      string,
      Partial<NotebookCell>,
      NotebookVariable[],
      NotebookVariable[],
      string[],
    ]
  >([
    [
      "the variables its own range completes, shared and local",
      hour,
      recent,
      expressions({ venue: "'LSE'", last: "@recent and v = @venue" }),
      [...time, "recent", "venue", "last"],
    ],
    [
      "a picked expression, though another choice is not loaded",
      hour,
      [queryList("available", "SELECT venue FROM other")],
      [
        {
          ...queryList("last", ""),
          source: { type: "custom", entries: "@available" },
          selected: [{ value: "@timeFrom", label: "Start" }],
        },
      ],
      [...time, "last"],
    ],
    [
      "no list whose query reads the range",
      hour,
      [],
      [
        {
          ...queryList("last", "SELECT v FROM t WHERE ts > @timeFrom"),
          selected: [{ value: "'LSE'", label: "LSE" }],
        },
      ],
      time,
    ],
    [
      "no pick from a list whose query reads one without values",
      {},
      [],
      [
        queryList("venue", "SELECT venue FROM trades"),
        {
          ...queryList("last", "SELECT v FROM t WHERE venue = @venue"),
          selected: [{ value: "'LSE'", label: "LSE" }],
        },
      ],
      [],
    ],
    [
      "no variable that waits for a range, without a range of its own",
      {},
      recent,
      expressions({ last: "@recent" }),
      [],
    ],
    [
      "an older variable with a name of the range, when it only has a shift",
      { timeShift: "-1d" },
      [],
      expressions({ timeFrom: "'2020-01-01'", last: "@timeFrom" }),
      ["timeFrom", "last"],
    ],
  ])(
    "is sent %s, and an agent is told so",
    async (_, cellTime, globals, variables, expected) => {
      // Given
      await db.notebook_globals.put({
        id: "globals",
        variables: globals,
        revision: 0,
      })
      const cell = { id: "c", position: 0, value: "SELECT @last", ...cellTime }

      // When
      const declarations = await resolveHeadlessDeclareEntries({
        bufferId: BUFFER_ID,
        quest: makeQuest([]).quest,
        settings: { variables },
        globals: { variables: globals, revision: 0 },
        signal: new AbortController().signal,
        sql: cell.value,
      })
      const sent = withCellTime(declarations, cell)
      const told = await storedCellDeclareEntries(
        BUFFER_ID,
        { variables },
        cell,
      )

      // Then
      expect(sent.map(({ name }) => name)).toEqual(expected)
      expect(told).toEqual(sent)
    },
  )
})

describe("prepareNotebookVariables", () => {
  beforeEach(async () => {
    await db.buffers.clear()
    await db.notebook_options.clear()
    await db.buffers.bulkPut([
      { id: BUFFER_ID, label: "nb 7", value: "", position: 0 },
      { id: 8, label: "nb 8", value: "", position: 1 },
    ])
  })

  it("checks only the time-bound variables on a time range change and keeps the other errors", async () => {
    // Given two stored lists unrelated to the time range, one of which could not be refreshed, an expression that failed earlier, and a time-bound list
    const unrelated = queryList("symbol", "SELECT symbol FROM trades")
    unrelated.selected = [{ value: "'EURUSD'", label: "EURUSD" }]
    const outdated = queryList("venue", "SELECT venue FROM trades")
    const broken = {
      name: "limit",
      kind: "expression" as const,
      value: "(SELECT max(n) FROM missing)",
    }
    const bound = queryList(
      "pair",
      "SELECT symbol FROM trades WHERE ts > @timeFrom",
    )
    await saveStoredOptions({
      owner: notebookOptionsOwner(BUFFER_ID),
      name: "symbol",
      options: [{ value: "'EURUSD'", label: "EURUSD" }],
      fetchedAt: 1,
      context: variableOptionsContext(
        unrelated as Parameters<typeof variableOptionsContext>[0],
        [],
      ),
    })
    await saveStoredOptions({
      owner: notebookOptionsOwner(BUFFER_ID),
      name: "venue",
      options: [{ value: "'LSE'", label: "LSE" }],
      fetchedAt: 1,
      context: variableOptionsContext(
        outdated as Parameters<typeof variableOptionsContext>[0],
        [],
      ),
      stale: true,
    })
    const validated: string[] = []
    const sent: string[] = []
    const quest = {
      validateQuery: (sql: string) => {
        validated.push(sql)
        return Promise.resolve({
          query: sql,
          columns: [{ name: "symbol", type: "SYMBOL" }],
          timestamp: -1,
        })
      },
      queryRaw: (sql: string) => {
        sent.push(sql)
        return {
          promise: Promise.resolve(symbolRows(["GBPUSD"])),
          queryId: "q",
        }
      },
      abort: () => undefined,
    } as unknown as Client

    const errors = { limit: "table missing", venue: "table is locked" }

    // When the time range moves
    const prepared = await prepareNotebookVariables(
      {
        quest,
        signal: new AbortController().signal,
        force: new Set(TIME_VARIABLE_NAMES.map((name) => name.toLowerCase())),
        validateAll: false,
        previousErrors: (owner): VariableFailures => ({
          errors: owner === GLOBAL_OPTIONS_OWNER ? {} : errors,
          stale: owner === GLOBAL_OPTIONS_OWNER ? [] : ["venue"],
        }),
      },
      BUFFER_ID,
      {
        timeRange: { from: "2025-01-01", to: "2025-01-02" },
        variables: [unrelated, outdated, broken, bound],
      },
      [],
    )

    // Then only the time-bound list ran, the unrelated lists kept their stored values, and the old errors survived
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain("@timeFrom")
    expect(validated.some((sql) => sql.includes("@symbol"))).toBe(false)
    expect(validated.some((sql) => sql.includes("missing"))).toBe(false)
    expect(prepared.notebook.options.symbol.options[0].label).toBe("EURUSD")
    expect(prepared.notebook.options.venue.options[0].label).toBe("LSE")
    expect(prepared.notebook.errors).toEqual(errors)
    expect(prepared.notebook.options.pair.options[0].label).toBe("GBPUSD")
  })

  it("reads no list again when a variable that they do not name is added above them", async () => {
    // Given two stored lists, one of which reads the other
    const before = [
      queryList("venue", "SELECT venue FROM trades"),
      queryList("pair", "SELECT symbol FROM trades WHERE venue = @venue"),
    ]
    await resolve(makeQuest([symbolRows(["LSE"]), symbolRows(["EUR"])]).quest, {
      variables: before,
    })
    const after = [...expressions({ limit: "10" }), ...before]
    const { quest, sent } = makeQuest([])

    // When the dialog applies the new order
    const { notebook } = await prepareNotebookVariables(
      {
        quest,
        signal: new AbortController().signal,
        force: new Set(changedVariableNames(before, after)),
        validateAll: false,
      },
      BUFFER_ID,
      { variables: after },
      [],
    )

    // Then
    expect(sent).toEqual([])
    expect(notebook.errors).toEqual({})
    expect(notebook.entries).toEqual([
      { name: "limit", value: "10" },
      { name: "venue", value: "'LSE'" },
      { name: "pair", value: "'EUR'" },
    ])
  })

  it("reports a time-dependent list without a time range and runs no query", async () => {
    // Given
    const { quest, sent } = makeQuest([])

    // When
    const { notebook } = await prepareNotebookVariables(
      {
        quest,
        signal: new AbortController().signal,
        force: new Set(),
        validateAll: true,
      },
      BUFFER_ID,
      {
        variables: [
          queryList(
            "pair",
            "SELECT DISTINCT symbol FROM fx_trades WHERE ts > @timeFrom",
          ),
        ],
      },
      [],
    )

    // Then
    expect(notebook.report).toEqual([
      { name: "pair", error: "Set a time range first." },
    ])
    expect(sent).toEqual([])
  })

  it("waits for a blank global textbox and resolves the local when filled", async () => {
    // Given
    const { quest, sent } = makeQuest([])
    const prepare = (value: string) =>
      prepareNotebookVariables(
        {
          quest,
          signal: new AbortController().signal,
          force: new Set(["tag"]),
          validateAll: true,
        },
        BUFFER_ID,
        {
          variables: [
            { name: "label", kind: "expression", value: "@tag || '!'" },
          ],
        },
        [{ name: "Tag", kind: "text", value }],
      )

    // When
    const blank = await prepare("")
    const filled = await prepare("'QDB'")

    // Then
    expect(blank.global.errors).toEqual({})
    expect(blank.notebook.waiting).toEqual(["label"])
    expect(blank.notebook.errors.label).toBe(
      "@tag has no value yet. Give it a value first.",
    )
    expect(blank.notebook.entries).toEqual([])
    expect(filled.notebook.errors).toEqual({})
    expect(filled.notebook.entries.map(({ name }) => name)).toEqual([
      "Tag",
      "label",
    ])
    expect(sent).toEqual([])
  })

  it("rechecks a notebook variable that depends on a global the time range change repaired", async () => {
    // Given a global time-bound list that failed earlier and a notebook expression blocked by it
    const venue = queryList(
      "venue",
      "SELECT venue FROM trades WHERE ts > @timeFrom",
    )
    const settings = {
      timeRange: { from: "2025-01-01", to: "2025-01-02" },
      variables: [
        { name: "first", kind: "expression" as const, value: "@venue" },
      ],
    }
    const { quest, sent } = makeQuest([symbolRows(["LSE"])])
    const previousErrors = (owner: string): VariableFailures => ({
      errors:
        owner === GLOBAL_OPTIONS_OWNER
          ? { venue: "table missing" }
          : { first: "Cannot validate because @venue failed." },
      stale: [],
    })

    // When the time range moves and the global query succeeds
    const prepared = await prepareNotebookVariables(
      {
        quest,
        signal: new AbortController().signal,
        force: new Set(TIME_VARIABLE_NAMES.map((name) => name.toLowerCase())),
        validateAll: false,
        previousErrors,
      },
      BUFFER_ID,
      settings,
      [venue],
    )

    // Then both scopes are clean and the expression is declared again
    expect(sent).toHaveLength(1)
    expect(prepared.global.errors).toEqual({})
    expect(prepared.notebook.errors).toEqual({})
    expect(prepared.notebook.entries.map((entry) => entry.name)).toContain(
      "first",
    )
  })
})
