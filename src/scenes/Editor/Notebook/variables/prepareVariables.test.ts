import "../../../../test/stubBrowserGlobals"
import { describe, expect, it, vi } from "vitest"
import type {
  ListVariable,
  NotebookSettings,
  NotebookVariable,
} from "../../../../store/notebook"
import type { Client } from "../../../../utils/questdb/client"
import { buildDeclareEntries, expressions } from "../../../../test/variables"
import { variablesParameterFor } from "../declareUtils"
import {
  blockingErrors,
  prepareVariables,
  type PreparedVariables,
} from "./prepareVariables"
import { queryPrecheck } from "./queryChecks"

const list = (name: string, query: string): ListVariable => ({
  name,
  kind: "list",
  source: { type: "query", query },
  sort: "none",
  multi: true,
  includeAll: true,
  all: { mode: "list" },
  selected: "all",
})
const client = (responses: unknown[]) => ({
  validateQuery: vi.fn((query: string) =>
    Promise.resolve({
      query,
      columns: [],
      timestamp: -1,
    }),
  ),
  queryRaw: vi.fn((_sql: string, _options?: { variables?: string }) => ({
    queryId: "q",
    promise: Promise.resolve(responses.shift()),
  })),
  abort: vi.fn(),
})
const rows = (n: number) => ({
  type: "dql",
  columns: [{ name: "n", type: "INT" }],
  dataset: [[n]],
  count: 1,
})

describe("prepareVariables", () => {
  it.each([
    {
      sql: "DECLARE @a := 5 SELECT @a",
      prefixEntries: [],
      parameter: undefined,
    },
    {
      sql: "DECLARE @a := @base + 1 SELECT @A",
      prefixEntries: [
        { name: "base", value: "4" },
        { name: "a", value: "99" },
      ],
      parameter: "@base := 4",
    },
  ])(
    "previews and applies only the external inputs of $sql",
    async ({ sql, prefixEntries, parameter }) => {
      // Given
      const quest = client([rows(5)])
      const signal = new AbortController().signal
      const declaredAbove = prefixEntries.map(({ name }) => name)

      // When
      const preview = queryPrecheck(sql, { declaredAbove, hasTimeRange: false })
      const prepared = await prepareVariables({
        quest: quest as unknown as Client,
        settings: { variables: [list("choices", sql)] },
        prefixEntries,
        options: {},
        errors: {},
        changed: ["choices"],
        refresh: ["choices"],
        signal,
      })

      // Then
      expect(preview).toBeNull()
      expect(prepared.errors).toEqual({})
      expect(quest.validateQuery).toHaveBeenCalledWith(sql, signal, parameter)
      expect(
        quest.queryRaw.mock.calls.map(([query, options]) => [
          query,
          options?.variables,
        ]),
      ).toEqual([[sql, parameter]])
      expect(prepared.entries).toEqual([
        ...prefixEntries,
        { name: "choices", value: "5" },
      ])
    },
  )

  it.each(["notebook", "global"])(
    "refetches through a retained %s selection without refreshing unrelated lists",
    async (scope) => {
      // Given a selection kept when its option was removed, and cached results for rate=2
      const inputs: NotebookVariable[] = [
        { kind: "text", name: "rate", value: "3" },
        {
          ...list("choice", ""),
          source: { type: "custom", entries: "4,5,6" },
          selected: [{ value: "@rate", label: "rate" }],
        },
      ]
      const query = "SELECT @choice AS n"
      const lists = [
        list("downstream", query),
        list("other", "DECLARE @rate := 2 SELECT @rate"),
      ]
      const cached = {
        options: [{ value: "2", label: "2" }],
        columns: ["n"],
        truncated: false,
        warnings: [],
        fetchedAt: 1,
      }
      const quest = client([rows(3)])

      // When
      const prepared = await prepareVariables({
        quest: quest as unknown as Client,
        settings: {
          variables: scope === "notebook" ? [...inputs, ...lists] : lists,
        },
        prefixEntries:
          scope === "global" ? buildDeclareEntries({ variables: inputs }) : [],
        options: { downstream: cached, other: cached },
        errors: {},
        changed: ["RATE"],
        refresh: [],
        signal: new AbortController().signal,
      })

      // Then
      expect(prepared.errors).toEqual({})
      expect(
        quest.queryRaw.mock.calls.map(([sql, options]) => [
          sql,
          options?.variables,
        ]),
      ).toEqual([[query, "@rate := 3\n, @choice := @rate"]])
      expect(prepared.entries).toEqual([
        { name: "rate", value: "3" },
        { name: "choice", value: "@rate" },
        { name: "downstream", value: "3" },
        { name: "other", value: "2" },
      ])
    },
  )

  it("rechecks a waiting definition when an unselected choice gets its value", async () => {
    // Given
    const choice: ListVariable = {
      ...list("choice", ""),
      source: { type: "custom", entries: "@rate, 4" },
      selected: [{ value: "4", label: "Four" }],
    }
    const prepare = (value: string, errors = {}) =>
      prepareVariables({
        quest: client([rows(4)]) as unknown as Client,
        settings: {
          variables: [
            { name: "rate", kind: "text", value },
            choice,
            list("prices", "SELECT @choice"),
          ],
        },
        prefixEntries: [],
        options: {},
        errors,
        changed: ["rate"],
        refresh: [],
        validateAll: value === "",
        signal: new AbortController().signal,
      })
    const waiting = await prepare("")
    expect(waiting.waiting).toEqual(["choice"])
    // The pick has its inputs, so it is sent, also to the list below.
    expect(waiting.entries).toEqual([
      { name: "choice", value: "4" },
      { name: "prices", value: "4" },
    ])

    // When
    const ready = await prepare("3", waiting.errors)

    // Then
    expect(ready.errors).toEqual({})
    expect(ready.entries.at(-1)).toEqual({ name: "prices", value: "4" })
  })

  it("fetches a changed chain in order using fresh values and leaves unrelated lists alone", async () => {
    // Given
    const quest = client([rows(2), rows(3)])
    const variables = [
      list("a", "SELECT 2"),
      list("b", "SELECT @a + 1"),
      list("other", "SELECT 99"),
    ]
    const options = {
      other: {
        options: [{ value: "99", label: "99" }],
        columns: ["n"],
        truncated: false,
        warnings: [],
        fetchedAt: 1,
      },
    }
    // When
    const prepared = await prepareVariables({
      quest: quest as unknown as Client,
      settings: { variables },
      prefixEntries: [],
      options,
      errors: {},
      changed: ["a"],
      refresh: ["a"],
      signal: new AbortController().signal,
    })
    // Then
    expect(quest.queryRaw).toHaveBeenCalledTimes(2)
    expect(quest.queryRaw.mock.calls[1][1]?.variables).toContain("@a := 2")
    expect(prepared.options.b.options[0].value).toBe("3")
    expect(prepared.errors).toEqual({})
    expect(options).not.toHaveProperty("a")
  })

  it("collects errors, blocks dependents, and still validates independent variables", async () => {
    // Given
    const quest = client([{ type: "error", error: "table missing" }, rows(9)])
    const variables = [
      list("a", "SELECT n FROM missing"),
      list("b", "SELECT @a"),
      list("other", "SELECT 9"),
    ]
    // When
    const prepared = await prepareVariables({
      quest: quest as unknown as Client,
      settings: { variables },
      prefixEntries: [],
      options: {},
      errors: {},
      changed: ["a", "other"],
      refresh: ["a", "other"],
      signal: new AbortController().signal,
    })
    // Then
    expect(prepared.errors.a).toBe("table missing")
    expect(prepared.errors.b).toContain("@a")
    expect(prepared.options.other.options[0].value).toBe("9")
    expect(prepared.entries.map((entry) => entry.name)).toEqual(["other"])
    expect(quest.queryRaw).toHaveBeenCalledTimes(2)
  })

  describe("when a list cannot be fetched again", () => {
    const failed = { type: "error", error: "table missing" }
    const prepare = async (
      variable: ListVariable,
      region: string,
      patch: object = {},
    ) => {
      const variables = [...expressions({ region }), variable]
      const args = {
        prefixEntries: [],
        changed: [],
        refresh: ["a"],
        signal: new AbortController().signal,
        validateEntries: false,
      }
      const loaded = await prepareVariables({
        ...args,
        quest: client([rows(1)]) as unknown as Client,
        settings: { variables: [...expressions({ region: "'EU'" }), variable] },
        options: {},
        errors: {},
      })
      return prepareVariables({
        ...args,
        quest: client([failed]) as unknown as Client,
        settings: { variables },
        options: loaded.options,
        errors: loaded.errors,
        ...patch,
      })
    }
    const all = list("a", "SELECT n FROM t WHERE region = @region")
    const picked = { ...all, selected: [{ value: "2", label: "2" }] }
    const entryOf = (entries: { name: string; value: string }[]) =>
      entries.find(({ name }) => name === "a")?.value

    it("keeps its last values and reports the failure", async () => {
      const prepared = await prepare(all, "'EU'")
      expect(entryOf(prepared.entries)).toBe("1")
      expect(prepared.errors).toEqual({ a: "table missing" })
      expect(prepared.report).toEqual([
        {
          name: "a",
          count: 1,
          fetched_at: prepared.options.a.fetchedAt,
          last_refresh_error: "table missing",
        },
      ])
      expect(blockingErrors(prepared)).toEqual({})
      // And marks them, for whoever reads the stored values next.
      expect(prepared.options.a).toMatchObject({ stale: true })
    })

    it("drops values that were read for another input", async () => {
      const prepared = await prepare(all, "'US'")
      expect(entryOf(prepared.entries)).toBeUndefined()
      expect(prepared.options).toEqual({})
      expect(blockingErrors(prepared)).toEqual({ a: "table missing" })
    })

    it("keeps a picked value, which does not depend on the query", async () => {
      const prepared = await prepare(picked, "'US'")
      expect(entryOf(prepared.entries)).toBe("2")
      expect(prepared.options).toEqual({})
      expect(prepared.errors).toEqual({ a: "table missing" })
    })

    it("keeps the failure through unrelated changes, and fetches it again when picked", async () => {
      // Given a list left on its last values
      const stale = await prepare(all, "'EU'")
      const next = (changed: string[]) => {
        const quest = client([rows(3)])
        return prepareVariables({
          quest: quest as unknown as Client,
          settings: stale.settings,
          prefixEntries: [],
          options: stale.options,
          errors: stale.errors,
          stale: stale.stale,
          changed,
          refresh: [],
          signal: new AbortController().signal,
        })
      }

      // When something else changes, it stays as it is
      const unrelated = await next(["other"])
      expect(entryOf(unrelated.entries)).toBe("1")
      expect(unrelated.errors).toEqual({ a: "table missing" })
      expect(unrelated.stale).toEqual(["a"])

      // And when the list itself does, it is read again
      const again = await next(["a"])
      expect(entryOf(again.entries)).toBe("3")
      expect(again.errors).toEqual({})
    })
  })

  describe("a list that a change does not concern", () => {
    const a = list("a", "SELECT n FROM t")
    const picked = { ...a, selected: [{ value: "1", label: "1" }] }
    const other = (value: string): NotebookVariable => ({
      name: "other",
      kind: "text",
      value,
    })
    const error = { type: "error", error: "table missing" }
    const long = { ...rows(1), dataset: [["x".repeat(9000)]] }
    const prepare = (
      variables: NotebookVariable[],
      responses: unknown[],
      changed: string[],
      before?: PreparedVariables,
      refresh: string[] = [],
    ) => {
      const quest = client(responses)
      return prepareVariables({
        quest: quest as unknown as Client,
        settings: { variables },
        prefixEntries: [],
        options: before?.options ?? {},
        errors: before?.errors ?? {},
        stale: before?.stale,
        changed,
        refresh,
        signal: new AbortController().signal,
      }).then((prepared) => ({ prepared, quest }))
    }

    it.each<[string, NotebookVariable[], unknown]>([
      ["whose query failed", [a], error],
      ["with nothing picked", [{ ...a, selected: [] }], rows(1)],
      [
        "with an unpicked All that lacks an input",
        [
          { name: "blank", kind: "text", value: "" },
          { ...picked, all: { mode: "custom", value: "@blank" } },
        ],
        rows(1),
      ],
      ["whose length the server had to check", [a], long],
    ])("stays as it is, %s", async (_, variables, response) => {
      // Given
      const names = variables.map(({ name }) => name)
      const { prepared: before } = await prepare(
        [...variables, other("1")],
        [response],
        names,
        undefined,
        names,
      )

      // When
      const { prepared, quest } = await prepare(
        [...variables, other("2")],
        [],
        ["other"],
        before,
      )

      // Then the server is asked about the changed variable alone
      expect(quest.queryRaw).not.toHaveBeenCalled()
      expect(quest.validateQuery.mock.calls.map(([sql]) => sql)).toEqual([
        "DECLARE\n  @other := 2\nSELECT 1",
      ])
      const { options, errors, stale, waiting, entries } = before
      expect(prepared).toMatchObject({ options, errors, stale })
      expect(prepared.waiting).toEqual(waiting)
      expect(prepared.entries.slice(0, -1)).toEqual(entries.slice(0, -1))
    })

    it("is read again when a value is picked after its query failed", async () => {
      // Given a list with nothing picked, on the values from before
      const none = { ...a, selected: [] }
      const loaded = await prepare([none], [rows(1)], ["a"], undefined, ["a"])
      const failed = await prepare([none], [error], ["a"], loaded.prepared, [
        "a",
      ])
      expect(failed.prepared.errors).toEqual({ a: "table missing" })

      // When
      const { prepared } = await prepare(
        [picked],
        [rows(3)],
        ["a"],
        failed.prepared,
      )

      // Then
      expect(prepared.errors).toEqual({})
      expect(prepared.options.a.options[0].value).toBe("3")
    })
  })

  it.each(["one", "all"])(
    "reuses loaded options without server calls when selecting %s",
    async (selection) => {
      // Given
      const quest = client([])
      const variable = list("a", "SELECT n FROM numbers")
      variable.selected =
        selection === "all" ? "all" : [{ value: "2", label: "2" }]
      const options = {
        a: {
          options: [
            { value: "1", label: "1" },
            { value: "2", label: "2" },
          ],
          columns: ["n"],
          truncated: false,
          warnings: [],
          fetchedAt: 1,
        },
      }
      // When
      const prepared = await prepareVariables({
        quest: quest as unknown as Client,
        settings: { variables: [variable] },
        prefixEntries: [],
        options,
        errors: {},
        changed: ["a"],
        refresh: [],
        signal: new AbortController().signal,
      })
      // Then
      expect(quest.queryRaw).not.toHaveBeenCalled()
      expect(quest.validateQuery).not.toHaveBeenCalled()
      expect(prepared.options.a).toBe(options.a)
      expect(prepared.entries).toEqual([
        { name: "a", value: selection === "all" ? "(1, 2)" : "2" },
      ])
    },
  )

  it("fetches dependent lists using the new selection without refetching the selected list", async () => {
    // Given
    const quest = client([rows(3)])
    const a = list("a", "SELECT n FROM numbers")
    a.selected = [{ value: "2", label: "2" }]
    const options = {
      a: {
        options: [
          { value: "1", label: "1" },
          { value: "2", label: "2" },
        ],
        columns: ["n"],
        truncated: false,
        warnings: [],
        fetchedAt: 1,
      },
    }
    // When
    const prepared = await prepareVariables({
      quest: quest as unknown as Client,
      settings: {
        variables: [
          a,
          { name: "middle", kind: "expression", value: "@a + 1" },
          list("b", "SELECT @middle"),
        ],
      },
      prefixEntries: [],
      options,
      errors: {},
      changed: ["a"],
      refresh: [],
      signal: new AbortController().signal,
    })
    // Then
    expect(quest.queryRaw).toHaveBeenCalledTimes(1)
    expect(quest.queryRaw.mock.calls[0][1]?.variables).toContain("@a := 2")
    expect(quest.queryRaw.mock.calls[0][1]?.variables).toContain(
      "@middle := @a + 1",
    )
    expect(prepared.options.a).toBe(options.a)
    expect(prepared.options.b.options[0].value).toBe("3")
  })

  it("re-validates an untouched variable with an old error when validateAll is set", async () => {
    // Given an expression that failed earlier and nothing that references it
    const quest = client([])
    const variables = [
      { name: "limit", kind: "expression" as const, value: "42" },
    ]
    // When
    const prepared = await prepareVariables({
      quest: quest as unknown as Client,
      settings: { variables },
      prefixEntries: [],
      options: {},
      errors: { limit: "table missing" },
      changed: [],
      refresh: [],
      validateAll: true,
      signal: new AbortController().signal,
    })
    // Then the server was asked again and the old error is gone
    expect(quest.validateQuery).toHaveBeenCalledTimes(1)
    expect(prepared.errors).toEqual({})
    expect(prepared.entries.map((entry) => entry.name)).toEqual(["limit"])
  })

  it("fetches on load without validating the DECLARE entries", async () => {
    // Given a list whose stored selection is validated after a normal fetch
    const prepare = (validateEntries: boolean) => {
      const quest = client([rows(2)])
      const a = list("a", "SELECT n FROM numbers")
      a.selected = [{ value: "2", label: "2" }]
      return prepareVariables({
        quest: quest as unknown as Client,
        settings: { variables: [a] },
        prefixEntries: [],
        options: {},
        errors: {},
        changed: [],
        refresh: ["a"],
        validateEntries,
        signal: new AbortController().signal,
      }).then((prepared) => ({ prepared, quest }))
    }
    // When
    const normal = await prepare(true)
    const load = await prepare(false)
    // Then the load skips the DECLARE round trip and keeps only the source query check
    expect(normal.quest.validateQuery).toHaveBeenCalledTimes(2)
    expect(normal.quest.validateQuery.mock.calls[1][0]).toContain("@a := 2")
    expect(load.quest.validateQuery).toHaveBeenCalledTimes(1)
    expect(load.quest.validateQuery.mock.calls[0][0]).not.toContain("@a :=")
    expect(load.prepared.options.a.options[0].value).toBe("2")
    expect(load.prepared.errors).toEqual({})
  })

  it("checks that the server takes all 10,000 fetched options at once", async () => {
    // Given
    const query = "SELECT x FROM long_sequence(10000)"
    const dataset = Array.from({ length: 10000 }, (_, index) => [index + 1])
    const quest = client([{ ...rows(1), dataset, count: dataset.length }])

    // When
    const prepared = await prepareVariables({
      quest: quest as unknown as Client,
      settings: { variables: [list("a", query)] },
      prefixEntries: [],
      options: {},
      errors: {},
      changed: ["a"],
      refresh: ["a"],
      signal: new AbortController().signal,
    })

    // Then they go in a fixed order, which is not the one of the query
    const all = `(${dataset
      .map(([value]) => String(value))
      .sort()
      .join(", ")})`
    expect(quest.validateQuery.mock.calls.map(([sql]) => sql)).toEqual([
      query,
      expect.stringContaining(all),
    ])
    expect(quest.queryRaw).toHaveBeenCalledTimes(1)
    expect(prepared.errors).toEqual({})
    expect(prepared.options.a.options).toHaveLength(10000)
    expect(prepared.entries).toEqual([{ name: "a", value: all }])
  })

  it("reports an All too long for one request, and keeps its values to pick from", async () => {
    // Given a server that drops a request with 3,000 values
    const dataset = Array.from({ length: 3000 }, (_, index) => [index + 1])
    const quest = client([{ ...rows(1), dataset, count: dataset.length }])
    quest.validateQuery
      .mockImplementationOnce((query) =>
        Promise.resolve({ query, columns: [], timestamp: -1 }),
      )
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    const variables: NotebookVariable[] = [
      list("ids", "SELECT x FROM long_sequence(3000)"),
      { name: "after", kind: "expression", value: "1" },
    ]

    // When the notebook opens, which checks no other value
    const prepared = await prepareVariables({
      quest: quest as unknown as Client,
      settings: { variables },
      prefixEntries: [],
      options: {},
      errors: {},
      changed: [],
      refresh: ["ids", "after"],
      signal: new AbortController().signal,
      validateEntries: false,
    })

    // Then the list says so and is not declared, and the rest is
    expect(prepared.errors).toEqual({
      ids: 'All 3,000 values are too many to send in one request. Select fewer, or give "All" a custom value.',
    })
    expect(prepared.waiting).toEqual(["ids"])
    expect(prepared.options.ids.options).toHaveLength(3000)
    expect(prepared.entries).toEqual([{ name: "after", value: "1" }])
  })

  describe("a variable named before the time range took its name", () => {
    const variables: NotebookVariable[] = [
      { name: "timeFrom", kind: "expression", value: "'2025-01-01'" },
      { name: "since", kind: "expression", value: "@timeFrom" },
    ]
    const prepare = (settings: NotebookSettings) =>
      prepareVariables({
        quest: client([]) as unknown as Client,
        settings,
        prefixEntries: [],
        options: {},
        errors: {},
        changed: ["timeFrom", "since"],
        refresh: [],
        signal: new AbortController().signal,
      })

    it("keeps working while the notebook has no time range", async () => {
      const prepared = await prepare({ variables })
      expect(prepared.errors).toEqual({})
      expect(prepared.entries).toEqual([
        { name: "timeFrom", value: "'2025-01-01'" },
        { name: "since", value: "@timeFrom" },
      ])
    })

    it("is the only one to fail once it has one, which declares the name", async () => {
      const prepared = await prepare({
        variables,
        timeRange: { from: "now-1h", to: "now" },
      })
      expect(prepared.errors).toEqual({
        timeFrom: "The time range uses this name. Rename the variable.",
      })
      expect(prepared.entries.map(({ name }) => name)).toEqual([
        "timeTo",
        "timeFrom",
        "timeFilter",
        "since",
      ])
      expect(prepared.entries[1].value).toBe("dateadd('h', -1, @timeTo)")
    })
  })

  it("rejects an invalid source query even when All uses the query results", async () => {
    // Given
    const quest = client([])
    quest.validateQuery.mockRejectedValueOnce(new Error("invalid query"))

    // When
    const prepared = await prepareVariables({
      quest: quest as unknown as Client,
      settings: { variables: [list("a", "SELECT invalid")] },
      prefixEntries: [],
      options: {},
      errors: {},
      changed: ["a"],
      refresh: ["a"],
      signal: new AbortController().signal,
    })

    // Then
    expect(quest.queryRaw).not.toHaveBeenCalled()
    expect(prepared.errors.a).toBe("Could not validate the query.")
    expect(prepared.options).toEqual({})
    expect(prepared.entries).toEqual([])
  })

  it.each(["-1", "abs(-1)"])(
    "validates a custom All value even when it is a literal: %s",
    async (value) => {
      // Given
      const quest = client([])
      const variable: ListVariable = {
        ...list("a", "SELECT 2"),
        all: { mode: "custom", value },
      }

      // When
      await prepareVariables({
        quest: quest as unknown as Client,
        settings: { variables: [variable] },
        prefixEntries: [],
        options: {
          a: {
            options: [{ value: "2", label: "2" }],
            columns: ["n"],
            truncated: false,
            warnings: [],
            fetchedAt: 1,
          },
        },
        errors: {},
        changed: ["a"],
        refresh: [],
        signal: new AbortController().signal,
      })

      // Then
      expect(quest.queryRaw).not.toHaveBeenCalled()
      expect(quest.validateQuery).toHaveBeenCalledTimes(1)
      expect(quest.validateQuery.mock.calls[0][0]).toContain(`@a := ${value}`)
    },
  )

  it.each(["'O''Hara'", "-2.5e3", "abs(-1)"])(
    "validates All from user-defined lists, including literals: %s",
    async (value) => {
      // Given
      const quest = client([])
      const variable: ListVariable = {
        ...list("a", "SELECT 1"),
        source: { type: "custom", entries: value },
        selected: "all",
      }

      // When
      await prepareVariables({
        quest: quest as unknown as Client,
        settings: { variables: [variable] },
        prefixEntries: [],
        options: {},
        errors: {},
        changed: ["a"],
        refresh: [],
        signal: new AbortController().signal,
      })

      // Then
      expect(quest.queryRaw).not.toHaveBeenCalled()
      expect(quest.validateQuery).toHaveBeenCalledTimes(1)
      expect(quest.validateQuery.mock.calls[0][0]).toContain(`@a := ${value}`)
    },
  )

  it("keeps a list named __proto__ as its own fetched entry", async () => {
    // Given
    const quest = client([rows(7)])
    const variables = [list("__proto__", "SELECT 7")]
    // When
    const prepared = await prepareVariables({
      quest: quest as unknown as Client,
      settings: { variables },
      prefixEntries: [],
      options: {},
      errors: {},
      changed: ["__proto__"],
      refresh: ["__proto__"],
      signal: new AbortController().signal,
    })
    // Then
    expect(quest.queryRaw).toHaveBeenCalledTimes(1)
    expect(Object.keys(prepared.options)).toEqual(["__proto__"])
    expect(prepared.entries).toEqual([{ name: "__proto__", value: "7" }])
    expect(prepared.errors).toEqual({})
  })

  it("does not read an inherited Object member as a previous error or option", async () => {
    // Given
    const quest = client([rows(1)])
    const variables = [list("a", "SELECT 1"), list("toString", "SELECT 2")]
    const options = {
      toString: {
        options: [{ value: "2", label: "2" }],
        columns: ["n"],
        truncated: false,
        warnings: [],
        fetchedAt: 1,
      },
    }
    // When
    const prepared = await prepareVariables({
      quest: quest as unknown as Client,
      settings: { variables },
      prefixEntries: [],
      options,
      errors: {},
      changed: ["a"],
      refresh: ["a"],
      signal: new AbortController().signal,
    })
    // Then
    expect(quest.queryRaw).toHaveBeenCalledTimes(1)
    expect(prepared.errors).toEqual({})
    expect(prepared.entries.map((entry) => entry.name)).toEqual([
      "a",
      "toString",
    ])
  })

  it("reports a list whose query returns no rows on the list, not on its dependents", async () => {
    // Given
    const empty = {
      type: "dql",
      columns: [{ name: "symbol", type: "SYMBOL" }],
      dataset: [],
      count: 0,
    }
    const quest = client([empty])
    const variables = [
      list("sym", "SELECT DISTINCT symbol FROM trades"),
      list("ecn", "SELECT DISTINCT ecn FROM trades WHERE symbol IN @sym"),
    ]
    // When
    const prepared = await prepareVariables({
      quest: quest as unknown as Client,
      settings: { variables },
      prefixEntries: [],
      options: {},
      errors: {},
      changed: ["sym"],
      refresh: ["sym"],
      signal: new AbortController().signal,
    })
    // Then
    expect(prepared.errors.sym).toContain("The query returned no values")
    expect(prepared.errors.ecn).toBe("Cannot validate because @sym failed.")
    expect(prepared.errors.ecn).not.toContain("not declared")
    expect(prepared.entries).toEqual([])
    expect(prepared.report).toEqual([
      {
        name: "sym",
        count: 0,
        fetched_at: prepared.options.sym.fetchedAt,
        error: prepared.errors.sym,
      },
      { name: "ecn", error: prepared.errors.ecn },
    ])
    expect(quest.queryRaw).toHaveBeenCalledTimes(1)
  })

  it("reports a list with nothing selected", async () => {
    // Given
    const quest = client([])
    const variable = list("a", "SELECT n FROM numbers")
    variable.selected = []
    const options = {
      a: {
        options: [{ value: "1", label: "1" }],
        columns: ["n"],
        truncated: true,
        warnings: [],
        skippedNulls: 2,
        fetchedAt: 1,
      },
    }
    // When
    const prepared = await prepareVariables({
      quest: quest as unknown as Client,
      settings: { variables: [variable] },
      prefixEntries: [],
      options,
      errors: {},
      changed: ["a"],
      refresh: [],
      signal: new AbortController().signal,
    })
    // Then
    expect(prepared.errors.a).toBe("Select at least one value.")
    expect(prepared.report).toEqual([
      {
        ...{ name: "a", count: 1, fetched_at: 1 },
        ...{ truncated: true, nulls_skipped: true },
        error: "Select at least one value.",
      },
    ])
    expect(prepared.entries).toEqual([])
  })

  it("keeps a blank local from exposing a global still needed by an earlier binding", async () => {
    // Given a shared name after import and a second global that reads it
    const prefixEntries = [
      { name: "venue", value: "'LSE'" },
      { name: "market", value: "concat(@Venue, '@venue')" },
    ]
    const blank: NotebookVariable = { name: "VENUE", kind: "text", value: " " }
    const quest = client([])

    // When preparing a dependent list and building the current cell declarations
    const prepared = await prepareVariables({
      quest: quest as unknown as Client,
      settings: { variables: [blank, list("prices", "SELECT @venue")] },
      prefixEntries,
      options: {},
      errors: {},
      changed: ["VENUE"],
      refresh: [],
      signal: new AbortController().signal,
    })
    const settings = { variables: [blank] }
    const current = buildDeclareEntries(settings, {}, prefixEntries)

    // Then both paths preserve the global's input without binding the blank picker
    expect(buildDeclareEntries(settings, {}, [prefixEntries[0]])).toEqual([])
    for (const entries of [current, prepared.entries]) {
      for (const sql of ["SELECT @venue", "SELECT @venue, @market"])
        expect(variablesParameterFor(sql, entries)?.text).toBe(
          "@__global_venue := 'LSE'\n, @market := concat(@__global_venue, '@venue')",
        )
      expect(
        variablesParameterFor("SELECT @__global_venue", entries)?.text,
      ).toBe(
        "@__global___global_venue := 'LSE'\n, @market := concat(@__global___global_venue, '@venue')",
      )
    }
    expect(prepared.waiting).toEqual(["prices"])
    expect(quest.validateQuery).not.toHaveBeenCalled()
    expect(quest.queryRaw).not.toHaveBeenCalled()
  })

  it("says a text variable above has no value instead of calling it undeclared", async () => {
    // Given
    const quest = client([])
    // When
    const prepared = await prepareVariables({
      quest: quest as unknown as Client,
      settings: {
        variables: [
          { name: "tag", kind: "text", value: "" },
          { name: "label", kind: "expression", value: "@tag || '!'" },
        ],
      },
      prefixEntries: [],
      options: {},
      errors: {},
      changed: ["tag", "label"],
      refresh: [],
      signal: new AbortController().signal,
    })
    // Then
    expect(prepared.errors.label).toBe(
      "@tag has no value yet. Give it a value first.",
    )
  })

  it("discards a late response after cancellation", async () => {
    // Given
    const controller = new AbortController()
    const quest = client([])
    quest.queryRaw.mockImplementation(() => ({
      queryId: "q",
      promise: Promise.resolve().then(() => {
        controller.abort()
        return rows(2)
      }),
    }))
    // When
    const prepare = prepareVariables({
      quest: quest as unknown as Client,
      settings: { variables: [list("a", "SELECT 2")] },
      prefixEntries: [],
      options: {},
      errors: {},
      changed: ["a"],
      refresh: ["a"],
      signal: controller.signal,
    })
    // Then
    await expect(prepare).rejects.toMatchObject({ name: "AbortError" })
  })

  it.each<{
    name: string
    variable: ListVariable
    upstream?: NotebookVariable[]
    expectedError: string
    rejectLong?: boolean
  }>([
    {
      name: "empty selection with SQL-invalid entry",
      variable: {
        ...list("city", ""),
        source: { type: "custom", entries: "'EURUSD', unknown_func(1)" },
        includeAll: false,
        selected: [],
      },
      expectedError: "unknown function name: unknown_func()",
    },
    {
      name: "custom All with SQL-invalid entry",
      variable: {
        ...list("city", ""),
        source: { type: "custom", entries: "'EURUSD', unknown_func(1)" },
        includeAll: true,
        all: { mode: "custom", value: "'*'" },
        selected: "all",
      },
      expectedError: "unknown function name: unknown_func()",
    },
    {
      name: "valid subset pick with SQL-invalid unselected entry",
      variable: {
        ...list("city", ""),
        source: { type: "custom", entries: "'EURUSD', unknown_func(1)" },
        includeAll: false,
        selected: [{ value: "'EURUSD'", label: "'EURUSD'" }],
      },
      expectedError: "unknown function name: unknown_func()",
    },
    {
      name: "valid subset pick with SQL-invalid custom All value",
      variable: {
        ...list("city", ""),
        source: { type: "custom", entries: "'EURUSD', 'GBPUSD'" },
        includeAll: true,
        all: { mode: "custom", value: "unknown_func(1)" },
        selected: [{ value: "'EURUSD'", label: "'EURUSD'" }],
      },
      expectedError: "unknown function name: unknown_func()",
    },
    {
      name: "empty selection with an unselected cut emoji",
      variable: {
        ...list("city", ""),
        source: { type: "custom", entries: "'EURUSD', '\ud83d'" },
        includeAll: false,
        selected: [],
      },
      expectedError:
        "The value has half of a character in it, as of a cut emoji, and cannot be sent.",
    },
    {
      name: "empty selection with a waiting upstream reference and SQL-invalid entry",
      upstream: [{ name: "rate", kind: "text", value: "" }],
      variable: {
        ...list("city", ""),
        source: { type: "custom", entries: "@rate, unknown_func(1)" },
        includeAll: false,
        selected: [],
      },
      expectedError: "unknown function name: unknown_func()",
    },
    {
      name: "subset pick with an oversized unselected entry",
      variable: {
        ...list("city", ""),
        source: {
          type: "custom",
          entries: `'EURUSD', '${"x".repeat(33_000)}'`,
        },
        includeAll: false,
        selected: [{ value: "'EURUSD'", label: "'EURUSD'" }],
      },
      rejectLong: true,
      expectedError: "A value in this list is too long to send.",
    },
    {
      name: "subset pick with chunked custom entries containing a late SQL-invalid entry",
      variable: {
        ...list("city", ""),
        source: {
          type: "custom",
          entries: [
            ...Array.from({ length: 400 }, (_, i) => `'sym_${i}'`),
            "unknown_func(1)",
          ].join(", "),
        },
        includeAll: false,
        selected: [{ value: "'sym_0'", label: "'sym_0'" }],
      },
      rejectLong: true,
      expectedError: "unknown function name: unknown_func()",
    },
  ])(
    "validates unselected custom list entries for $name without masking as waiting",
    async ({ variable, upstream = [], expectedError, rejectLong }) => {
      // Given
      const quest = client([])
      const validateSql = (query: string) => {
        encodeURIComponent(query)
        if (rejectLong && query.length > 32_000)
          return Promise.reject(new TypeError("Failed to fetch"))
        return Promise.resolve(
          query.includes("unknown_func(1)")
            ? {
                query,
                error: "unknown function name: unknown_func()",
                position: 0,
              }
            : { query, columns: [], timestamp: -1 },
        )
      }

      // When
      const prepared = await prepareVariables({
        quest: quest as unknown as Client,
        settings: { variables: [...upstream, variable] },
        prefixEntries: [],
        options: {},
        errors: {},
        changed: ["city"],
        refresh: [],
        validateAll: true,
        validateSql,
        signal: new AbortController().signal,
      })

      // Then
      expect(prepared.errors.city).toBe(expectedError)
      expect(prepared.waiting).not.toContain("city")
    },
  )

  it("validates custom All value on a query list even when a literal option is selected", async () => {
    // Given
    const queryList: ListVariable = {
      ...list("venue", "SELECT venue FROM trades"),
      includeAll: true,
      all: { mode: "custom", value: "unknown_func(1)" },
      selected: [{ value: "1", label: "1" }],
    }
    const quest = client([rows(1)])
    const validateSql = (query: string) =>
      Promise.resolve(
        query.includes("unknown_func(1)")
          ? {
              query,
              error: "unknown function name: unknown_func()",
              position: 0,
            }
          : { query, columns: [], timestamp: -1 },
      )

    // When
    const prepared = await prepareVariables({
      quest: quest as unknown as Client,
      settings: { variables: [queryList] },
      prefixEntries: [],
      options: {
        venue: {
          options: [{ value: "1", label: "1" }],
          columns: ["n"],
          truncated: false,
          warnings: [],
          fetchedAt: 1,
        },
      },
      errors: {},
      changed: ["venue"],
      refresh: [],
      validateAll: true,
      validateSql,
      signal: new AbortController().signal,
    })

    // Then
    expect(prepared.errors.venue).toBe("unknown function name: unknown_func()")
    expect(prepared.waiting).not.toContain("venue")
  })

  it.each<{
    case: string
    variable: NotebookVariable
    expectedError: string
    waits: boolean
  }>([
    {
      case: "downstream expression referencing two ~20KB upstream variables",
      variable: { name: "c", kind: "expression", value: "concat(@a, @b)" },
      expectedError: "This value is too long to send.",
      waits: false,
    },
    {
      case: "custom list on All referencing two ~20KB upstream variables",
      variable: {
        ...list("c", ""),
        source: { type: "custom", entries: "@a, @b" },
        selected: "all",
      },
      expectedError:
        'All values are too many to send in one request. Select fewer, or give "All" a custom value.',
      waits: true,
    },
    {
      case: "custom list subset pick with extra referencing two ~20KB upstream variables",
      variable: {
        ...list("c", ""),
        source: { type: "custom", entries: "@a, @b, 'short'" },
        selected: [
          { value: "@a", label: "@a" },
          { value: "@b", label: "@b" },
        ],
      },
      expectedError: "The selected values are too long to send. Select fewer.",
      waits: true,
    },
  ])(
    "classifies oversized combined validation SQL as too-long without unansweredAt for $case",
    async ({ variable, expectedError, waits }) => {
      // Given two <32KB upstream declarations whose combined validation query exceeds 32KB
      const half = `'${"x".repeat(20_000)}'`
      const prefixEntries = [
        { name: "a", value: half },
        { name: "b", value: half },
      ]
      const quest = client([])
      const validateSql = (sql: string) =>
        sql.length > 32_000
          ? Promise.reject(new TypeError("Failed to fetch"))
          : Promise.resolve({ query: sql, columns: [], timestamp: -1 })

      // When preparing the downstream variable
      const prepared = await prepareVariables({
        quest: quest as unknown as Client,
        settings: { variables: [variable] },
        prefixEntries,
        options: {},
        errors: {},
        changed: ["c"],
        refresh: [],
        validateAll: true,
        validateSql,
        signal: new AbortController().signal,
      })

      // Then the error is classified as too-long (not unanswered/unavailable) with expected waiting flag
      expect(prepared.errors.c).toBe(expectedError)
      expect(prepared.waiting.includes("c")).toBe(waits)
      expect(prepared.reads?.c?.check?.unansweredAt).toBeUndefined()
    },
  )
})
