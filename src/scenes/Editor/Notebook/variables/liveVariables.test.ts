import { describe, expect, it, vi } from "vitest"
import type {
  ListVariable,
  NotebookSettings,
  NotebookVariable,
} from "../../../../store/notebook"
import { expressions } from "../../../../test/variables"
import type { Client } from "../../../../utils/questdb/client"
import { LiveVariables } from "./liveVariables"
import type {
  FetchedVariableOptions,
  PrefetchedVariableOptions,
} from "./options/fetchVariableOptions"
import { prepareVariables } from "./prepareVariables"
import { nothingAbove } from "./resolveVariables"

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

// A server that answers a query with the rows it has then, once it is told to.
const connect = () => {
  const rows: Record<string, string[] | Error> = {}
  const reads: string[] = []
  const checks: string[] = []
  const held: { sql: string; answer: () => void }[] = []
  const quest = {
    validateQuery: (sql: string) => {
      if (sql.startsWith("DECLARE")) checks.push(sql)
      return Promise.resolve({ query: sql, columns: [], timestamp: -1 })
    },
    queryRaw: (sql: string) => {
      reads.push(sql)
      return {
        queryId: sql,
        promise: new Promise((resolve, reject) => {
          const answer = () => {
            const found = rows[sql] ?? ["1"]
            if (found instanceof Error) return reject(found)
            const dataset = found.map((value) => [value])
            resolve({
              type: "dql",
              query: sql,
              columns: [{ name: "v", type: "SYMBOL" }],
              dataset,
              count: dataset.length,
            })
          }
          held.push({ sql, answer })
        }),
      }
    },
    abort: () => undefined,
  } as unknown as Client
  const turns = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve()
  }
  return {
    quest,
    rows,
    reads,
    checks,
    turns,
    answer: async (sql?: string) => {
      for (const request of held.splice(0))
        if (sql === undefined || request.sql === sql) request.answer()
        else held.push(request)
      await turns()
    },
  }
}

const open = async (
  variables: NotebookVariable[],
  stored: PrefetchedVariableOptions | Promise<PrefetchedVariableOptions> = {},
) => {
  const server = connect()
  let settings: NotebookSettings = { variables }
  const live = new LiveVariables({
    quest: server.quest,
    getScope: () => ({ settings, above: nothingAbove(settings) }),
    loadStored: () => Promise.resolve(stored),
    store: vi.fn(),
    onChange: vi.fn(),
  })
  live.start()
  await server.turns()
  return {
    ...server,
    live,
    // Replaces the in-memory settings without calling live.changed, as onCommit does before adopt.
    replaceSettings: (next: NotebookVariable[]) => {
      settings = { variables: next }
    },
    // As a change of the user.
    set: async (next: NotebookVariable[], ...names: string[]) => {
      settings = { variables: next }
      live.changed(names)
      await server.turns()
    },
    // What an Apply that changes nothing reads, from what is stored.
    prepare: (options: PrefetchedVariableOptions) =>
      prepareVariables({
        quest: server.quest,
        settings,
        prefixEntries: [],
        options,
        errors: {},
        changed: [],
        refresh: [],
        signal: new AbortController().signal,
        validateAll: true,
      }),
    entry: (name: string) =>
      live.getEntries().find((entry) => entry.name === name)?.value,
  }
}

// The values a list had when the notebook was open the last time.
const storedFor = async (variable: ListVariable, ...values: string[]) => {
  const { answer, live, rows, turns } = await open([variable])
  const { source } = variable
  if (source.type === "query") rows[source.query] = values
  await answer()
  await turns()
  const options = live.state.listOptions[variable.name]
  return { ...options, fetchedAt: 1 } as FetchedVariableOptions
}

describe("LiveVariables", () => {
  it("still reads a list for the opening when an Apply ends before that", async () => {
    // Given a notebook that opens with values from the last time
    const sym = list("sym", "SELECT v FROM t")
    const stored = { sym: await storedFor(sym, "OLD") }
    const { answer, entry, live, prepare, rows } = await open([sym], stored)
    rows["SELECT v FROM t"] = ["NEW"]

    // When an Apply goes on with those, and the server answers
    live.adopt(await prepare(stored))
    expect(live.isDecided(new Set(["sym"]))).toBe(false)
    await answer()

    // Then the values are the current ones
    expect(entry("sym")).toBe("'NEW'")
  })

  it("keeps what it read after an Apply had started", async () => {
    // Given an Apply that starts from stored values, and a list read since
    const sym = list("sym", "SELECT v FROM t")
    const stored = { sym: await storedFor(sym, "OLD") }
    const { answer, entry, live, prepare, reads, rows } = await open(
      [sym],
      stored,
    )
    const prepared = await prepare(stored)
    rows["SELECT v FROM t"] = ["NEW"]
    await answer()

    // When the Apply ends
    live.adopt(prepared)

    // Then the newer values stay, without another read
    expect(entry("sym")).toBe("'NEW'")
    expect(reads).toHaveLength(1)
  })

  it.each([
    ["the same values", "OLD"],
    ["other values", "NEW"],
  ])(
    "does not trust a value that an Apply was refused, once its list has %s",
    async (_, value) => {
      // Given a notebook that opens with a broken value, which reads a list
      const sym = list("sym", "SELECT v FROM t")
      const stored = { sym: await storedFor(sym, "OLD") }
      const text = { name: "x", kind: "text", value: "f(@sym)" } as const
      const { answer, live, prepare, quest, rows } = await open(
        [sym, text],
        stored,
      )
      const refusal = { query: "", error: "no f", position: 0 }
      vi.spyOn(quest, "validateQuery").mockResolvedValue(refusal)

      // When an Apply is refused it while the list loads, and the list answers
      live.adopt(await prepare(stored))
      rows["SELECT v FROM t"] = [value]
      await answer()

      // Then its error is known here too
      expect(live.state.errors).toEqual({ x: "no f" })
    },
  )

  it("keeps the check of a corrected value when the refusal of the one before comes", async () => {
    // Given an Apply that is refused a value, which the user then corrects
    const [wrong] = expressions({ x: "f(1)" })
    const { checks, entry, live, prepare, quest, set } = await open([wrong])
    const refusal = { query: "", error: "no f", position: 0 }
    vi.spyOn(quest, "validateQuery").mockResolvedValueOnce(refusal)
    const prepared = await prepare({})
    await set(expressions({ x: "abs(1)" }), "x")

    // When the Apply ends
    live.adopt(prepared)

    // Then cells are still sent the new value, without another check
    expect(entry("x")).toBe("abs(1)")
    expect(checks).toEqual(["DECLARE\n  @x := abs(1)\nSELECT 1"])
  })

  it.each([
    [
      "the next pick in it",
      { selected: [{ value: "'1'", label: "1" }] },
      new Error("busy"),
      "pick",
    ],
    ["a run of an agent", {}, new Error("busy"), "run"],
    ["a run of an agent, as it had no rows", {}, [], "run"],
  ] as const)(
    "reads a list without values again for %s",
    async (_, patch, first, by) => {
      // Given a list that could not be read, or was empty
      const sql = "SELECT v FROM t"
      const sym = list("sym", sql, patch as Partial<ListVariable>)
      const { answer, live, reads, rows, set, turns } = await open([sym])
      rows[sql] = first as string[] | Error
      await answer()
      expect(live.state.listOptions.sym).toMatchObject({
        status: "error",
        options: [],
      })

      // When it is used again, and can be read by now
      rows[sql] = ["1", "2"]
      if (by === "run") live.retry(new Set(["sym"]))
      else
        await set([{ ...sym, selected: [{ value: "'2'", label: "2" }] }], "sym")
      await turns()
      await answer()

      // Then it has values
      expect(reads).toEqual([sql, sql])
      expect(live.state.listOptions.sym).toMatchObject({
        status: "ready",
        options: [{ label: "1" }, { label: "2" }],
      })
    },
  )

  const LOST = Object.assign(new Error("lost"), { connectionError: true })
  it.each<[string, string[], Error | null, (string | undefined)[]]>([
    ["again after its read got no answer", [], LOST, ["'2'", undefined]],
    [
      "again after the check of its query got none",
      [],
      null,
      ["'2'", undefined],
    ],
    [
      "not again after an error of the server",
      [],
      new Error("busy"),
      [undefined, "busy"],
    ],
    ["not again while it has values", ["1"], LOST, ["'1'", "lost"]],
  ])("reads a list that a cell names %s", async (_, before, error, after) => {
    // Given a list whose last refresh failed
    const sql = "SELECT v FROM t"
    const { answer, entry, live, quest, rows, turns } = await open([
      list("sym", sql),
    ])
    rows[sql] = before
    await answer()
    if (error) rows[sql] = error
    else vi.spyOn(quest, "validateQuery").mockRejectedValueOnce(LOST)
    live.refresh("sym")
    await turns()
    await answer()
    expect(live.state.listOptions.sym.status).toBe("error")

    // When the server is back, and the cell runs or refreshes
    rows[sql] = ["2"]
    live.recheck(new Set(["sym"]))
    await turns()
    await answer()

    // Then
    expect([entry("sym"), live.state.errors.sym]).toEqual(after)
  })

  it("lets no statement go before the stored values are read, even if it names no variable", async () => {
    // Given a notebook that opens while the browser's storage is slow
    let answer: (stored: PrefetchedVariableOptions) => void = () => undefined
    const { live } = await open(
      expressions({ region: "'DE'" }),
      new Promise((resolve) => (answer = resolve)),
    )

    // When a statement that only names a view waits for its variables
    const sent = live.whenDecided(new Set()).then(() => live.getEntries())
    answer({})

    // Then it is sent the ones that the view can use
    expect(await sent).toEqual([{ name: "region", value: "'DE'" }])
  })

  it("reads at most four lists at once", async () => {
    // Given a notebook that was open before, with six lists
    const lists = Array.from({ length: 6 }, (_, i) =>
      list(`l${i}`, `SELECT ${i}`),
    )
    const stored: PrefetchedVariableOptions = {}
    for (const each of lists) stored[each.name] = await storedFor(each, "x")

    // When it opens
    const { answer, reads } = await open(lists, stored)

    // Then the others follow as these are answered
    expect(reads).toHaveLength(4)
    await answer("SELECT 0")
    expect(reads).toHaveLength(5)
    await answer()
    await answer()
    expect(reads).toHaveLength(6)
  })

  it("checks an expression, and not a literal, clicked or typed", async () => {
    // Given two variables
    const [a, b] = expressions({ a: "'x'", b: "'x'" })
    const { checks, live, set } = await open([a, b])

    // When a click sets one, and the user types the other
    const clicked = { ...a, value: "'y'" } as NotebookVariable
    await set([clicked, b], "a")
    const typed = { ...b, value: "'y'", valueAuthored: true } as const
    await set([clicked, typed as NotebookVariable], "b")
    expect(checks).toEqual([])
    for (const value of ["upper('y')", "+5"])
      await set([clicked, { ...typed, value } as NotebookVariable], "b")

    // Then only the expressions are sent to the server
    expect(checks).toEqual([
      "DECLARE\n  @b := upper('y')\nSELECT 1",
      "DECLARE\n  @b := +5\nSELECT 1",
    ])
    expect(live.state.errors).toEqual({})
  })

  it("lets go of who waits when the notebook is left", async () => {
    // Given a run that waits for a list
    const { answer, live, reads } = await open([
      list("sym", "SELECT v FROM t"),
      list("next", "SELECT v FROM u WHERE s IN @sym"),
    ])
    const waiting = live.whenDecided(new Set(["sym"]))

    // When the user leaves
    live.stop()
    await waiting
    await answer()

    // Then nothing more is sent
    expect(reads).toEqual(["SELECT v FROM t"])
  })

  it.each([
    [
      "custom list with a literal pick",
      {
        name: "l",
        kind: "list",
        source: { type: "custom", entries: "'EURUSD', abs(@x)" },
        sort: "none",
        multi: false,
        includeAll: false,
        all: { mode: "list" },
        selected: [{ value: "'EURUSD'", label: "'EURUSD'" }],
      } satisfies ListVariable,
    ],
    [
      "custom list with nothing selected",
      {
        name: "l",
        kind: "list",
        source: { type: "custom", entries: "'EURUSD', abs(@x)" },
        sort: "none",
        multi: false,
        includeAll: false,
        all: { mode: "list" },
        selected: [],
      } satisfies ListVariable,
    ],
    [
      "query list with a custom All expression and a literal pick",
      list("l", "SELECT v FROM t", {
        includeAll: true,
        all: { mode: "custom", value: "abs(@x)" },
        selected: [{ value: "'EURUSD'", label: "EURUSD" }],
      }),
    ],
  ])(
    "validates non-literal extras on a %s when an input changes and preserves adopt refusals",
    async (_, target) => {
      // Given @x := 1 above a list with a non-literal extra choice
      const x = { name: "x", kind: "expression", value: "1" } as const
      const { answer, checks, live, prepare, quest, set } = await open([
        x,
        target,
      ])
      await answer()
      vi.spyOn(quest, "validateQuery").mockImplementation((sql) => {
        if (sql.startsWith("DECLARE")) checks.push(sql)
        return Promise.resolve(
          sql.includes("abs(@x)") && sql.includes("'abc'")
            ? { query: sql, error: "unexpected argument", position: 0 }
            : { query: sql, columns: [], timestamp: -1 },
        )
      })

      // When @x changes to an invalid input
      checks.length = 0
      await set([{ ...x, value: "'abc'" }, target], "x")

      // Then LiveVariables checks the extras and surfaces the server error
      expect(checks.some((sql) => sql.includes("abs(@x)"))).toBe(true)
      expect(live.state.errors.l).toBe("unexpected argument")

      // And live.adopt preserves a server refusal returned in prepared reads
      const prefetched: PrefetchedVariableOptions =
        target.source.type === "query"
          ? { l: await storedFor(target, "EURUSD") }
          : {}
      const prepared = await prepare(prefetched)
      live.adopt(prepared)
      expect(live.state.errors.l).toBe("unexpected argument")
    },
  )

  it("preserves a server refusal from live.adopt on a newly adopted custom list with unquoted extras", async () => {
    // Given an open notebook adopting a new custom list whose unselected entry is refused
    const bad: ListVariable = {
      name: "l",
      kind: "list",
      source: { type: "custom", entries: "'EURUSD', GBPUSD" },
      sort: "none",
      multi: false,
      includeAll: false,
      all: { mode: "list" },
      selected: [],
    }
    const { live, prepare, quest, replaceSettings } = await open([])
    vi.spyOn(quest, "validateQuery").mockResolvedValue({
      query: "",
      error: "Invalid column: GBPUSD",
      position: 0,
    })
    replaceSettings([bad])
    const prepared = await prepare({})

    // When live.adopt runs with the refused prepared reads
    live.adopt(prepared)

    // Then the server refusal is kept rather than masked as Select at least one value
    expect(live.state.errors.l).toBe("Invalid column: GBPUSD")
  })

  it("aborts in-flight fetches for removed or redefined query lists while keeping matching ones", async () => {
    // Given two query lists with stored options whose refresh fetches are both in flight
    const kept = list("kept", "SELECT v FROM kept")
    const removed = list("removed", "SELECT v FROM removed")
    const keptStored = await storedFor(kept, "K1")
    const removedStored = await storedFor(removed, "R1")
    const store = vi.fn()
    const server = connect()
    let settings: NotebookSettings = { variables: [kept, removed] }
    const live = new LiveVariables({
      quest: server.quest,
      getScope: () => ({ settings, above: nothingAbove(settings) }),
      loadStored: () =>
        Promise.resolve({ kept: keptStored, removed: removedStored }),
      store,
      onChange: vi.fn(),
    })
    live.start()
    await server.turns()
    expect(server.reads).toEqual([
      "SELECT v FROM kept",
      "SELECT v FROM removed",
    ])

    // When @removed is deleted before its fetch resolves
    settings = { variables: [kept] }
    live.abortObsoleteFetches({
      settings,
      options: { kept: keptStored },
      errors: {},
      stale: [],
      waiting: [],
      entries: [],
      report: [],
    })
    await server.answer()

    // Then @removed's aborted fetch never stores a stale row while @kept still stores
    expect(store).toHaveBeenCalledTimes(1)
    expect(store).toHaveBeenCalledWith("kept", expect.any(Object))
  })
})
