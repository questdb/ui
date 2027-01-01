import "../../../../../test/stubBrowserGlobals"
import { describe, expect, it, vi } from "vitest"
import type { ListVariable } from "../../../../../store/notebook"
import { Client } from "../../../../../utils/questdb/client"
import {
  fetchedValuesEntry,
  fetchVariableOptions,
} from "./fetchVariableOptions"

const pairList: ListVariable & { source: { type: "query" } } = {
  name: "pair",
  kind: "list",
  source: {
    type: "query",
    query: "SELECT DISTINCT symbol FROM fx_trades",
  },
  sort: "none",
  multi: true,
  includeAll: true,
  all: { mode: "list" },
  selected: "all",
}

const makeQuest = (response: unknown) =>
  ({
    validateQuery: () =>
      Promise.resolve({
        query: "",
        columns: [{ name: "symbol", type: "SYMBOL" }],
        timestamp: -1,
      }),
    queryRaw: () => ({
      promise: Promise.resolve(response),
      queryId: "q-1",
    }),
    abort: vi.fn(),
  }) as unknown as Client

describe("fetchVariableOptions", () => {
  it("returns quoted options, the column names, the fetch time and the NULL it skipped", async () => {
    // Given
    const quest = makeQuest({
      type: "dql",
      columns: [{ name: "symbol", type: "SYMBOL" }],
      dataset: [["EURUSD"], ["GBPUSD"], [null]],
      count: 3,
    })
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)

    // When
    const result = await fetchVariableOptions(
      quest,
      pairList,
      [],
      new AbortController().signal,
    )
    vi.useRealTimers()

    // Then
    expect(result).toMatchObject({
      kind: "ready",
      fetched: {
        options: [
          { value: "'EURUSD'", label: "EURUSD" },
          { value: "'GBPUSD'", label: "GBPUSD" },
        ],
        columns: ["symbol"],
        truncated: false,
        warnings: [],
        skippedNulls: 1,
        fetchedAt: 1_700_000_000_000,
      },
    })

    // And an agent is told of the NULL too
    if (result.kind === "error") throw new Error(result.error)
    expect(fetchedValuesEntry("pair", result.fetched)).toEqual({
      name: "pair",
      count: 2,
      fetched_at: 1_700_000_000_000,
      nulls_skipped: true,
    })
  })

  describe("when the query returns more rows than a list holds", () => {
    const query = "SELECT symbol FROM fx_trades"
    const repeated = Array.from({ length: 10_001 }, (_, i) => [
      i % 2 ? "EURUSD" : "GBPUSD",
    ])
    // The server cannot wrap a query that names a column with a dot in it.
    const refused = { type: "error", error: "Invalid table name or alias" }
    const fetchWith = async (
      distinct: unknown,
      dataset = repeated,
      count = dataset.length,
      columns = [{ name: "symbol", type: "SYMBOL" }],
    ) => {
      const statement = `SELECT ${columns.map(({ name }) => name).join(", ")} FROM fx_trades`
      const labelColumn = columns[1]?.name
      const sent: string[] = []
      const accepting = makeQuest(null)
      const quest = {
        ...accepting,
        validateQuery: (sql: string) =>
          sql !== statement && distinct === refused
            ? Promise.resolve({ query: sql, position: 7, error: refused.error })
            : accepting.validateQuery(sql),
        queryRaw: (sql: string) => {
          sent.push(sql)
          const response =
            sql === statement
              ? { type: "dql", columns, dataset, count }
              : distinct
          return { promise: Promise.resolve(response), queryId: "q" }
        },
      } as unknown as Client
      const result = await fetchVariableOptions(
        quest,
        {
          ...pairList,
          source: { type: "query", query: statement, labelColumn },
        },
        [],
        new AbortController().signal,
      )
      if (result.kind === "error")
        throw new Error(result.error, { cause: result })
      return { ...result.fetched, sent }
    }
    const values = (symbols: string[]) => ({
      type: "dql",
      columns: [{ name: "symbol", type: "SYMBOL" }],
      dataset: symbols.map((symbol) => [symbol]),
      count: symbols.length,
    })

    it("reads the values again without repeats, and adds the ones it missed", async () => {
      const { options, truncated, sent } = await fetchWith(
        values(["AUDUSD", "EURUSD", "GBPUSD"]),
      )
      expect(options.map(({ label }) => label)).toEqual([
        "GBPUSD",
        "EURUSD",
        "AUDUSD",
      ])
      expect(truncated).toBe(false)
      expect(sent[1]).toBe(
        `SELECT DISTINCT "symbol" FROM (\n${query}\n) ORDER BY "symbol"`,
      )
    })

    it("uses only current values and labels when a complete retry differs", async () => {
      // Given a capped page whose first symbol changes label and second disappears
      const columns = [
        { name: "symbol", type: "SYMBOL" },
        { name: "name", type: "STRING" },
      ]
      const first = [
        ["GBPUSD", "Pound"],
        ["EURUSD", "Euro"],
      ]
      const dataset = [
        ["AUDUSD", "Aussie"],
        ["GBPUSD", "Cable"],
      ]

      // When
      const { options, truncated } = await fetchWith(
        { type: "dql", columns, dataset, count: 2 },
        [...first, ...first],
        5,
        columns,
      )

      // Then
      expect(options).toEqual([
        { value: "'GBPUSD'", label: "Cable" },
        { value: "'AUDUSD'", label: "Aussie" },
      ])
      expect(truncated).toBe(false)
    })

    it.each([
      { source: "initial query", first: ["EURUSD", "GBPUSD"] },
      { source: "distinct retry", first: ["EURUSD", "EURUSD"] },
    ])(
      "marks All as incomplete when the server caps the $source",
      async ({ first }) => {
        // Given
        const page = { ...values(["EURUSD", "GBPUSD"]), count: 3 }

        // When
        const { options, truncated, warnings } = await fetchWith(
          page,
          first.map((symbol) => [symbol]),
          page.count,
        )

        // Then
        expect(options.map(({ label }) => label)).toEqual(["EURUSD", "GBPUSD"])
        expect(truncated).toBe(true)
        expect(warnings[0]).toBe(
          "The query result is incomplete. Add DISTINCT, a WHERE filter, or a LIMIT.",
        )
      },
    )

    it("stops at 10,000 values and marks the list as cut", async () => {
      const many = Array.from({ length: 10_001 }, (_, i) => `S${i}`)
      const { options, truncated } = await fetchWith(values(many))
      expect(options).toHaveLength(10_000)
      expect(truncated).toBe(true)
    })

    it("does not make the server look for more values when hardly any repeats", async () => {
      const unique = Array.from({ length: 10_001 }, (_, i) => [`S${i}`])
      const { options, truncated, sent } = await fetchWith(values([]), unique)
      expect(options).toHaveLength(10_000)
      expect(truncated).toBe(true)
      expect(sent).toEqual([query])
    })

    it("marks the list as cut when the server refuses to read its values again", async () => {
      const { options, truncated } = await fetchWith(refused)
      expect(options).toHaveLength(2)
      expect(truncated).toBe(true)
    })

    it("gives the error of the second read, and no part of the values", async () => {
      const timeout = { type: "error", error: "timeout, query aborted" }
      await expect(fetchWith(timeout)).rejects.toMatchObject({
        cause: { kind: "error", error: "timeout, query aborted" },
      })
    })

    it("gives no part of the values when the second read gets no answer", async () => {
      const lost = { type: "error", error: "lost", connectionError: true }
      await expect(fetchWith(lost)).rejects.toThrow("lost")
    })
  })

  it("passes a query failure through as an error", async () => {
    // Given
    const quest = makeQuest({ type: "error", error: "table does not exist" })

    // When
    const result = await fetchVariableOptions(
      quest,
      pairList,
      [],
      new AbortController().signal,
    )

    // Then
    expect(result).toEqual({ kind: "error", error: "table does not exist" })
  })

  it("says why the server gave no answer to a query with two long values", async () => {
    // Given a server that drops a request that is too long
    const lost = new TypeError("Failed to fetch")
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(lost))
    const query = "SELECT symbol FROM fx_trades WHERE symbol IN (@a, @b)"
    const value = `'${"x".repeat(20_000)}'`

    // When
    const result = fetchVariableOptions(
      new Client(),
      { ...pairList, source: { type: "query", query } },
      [
        { name: "a", value },
        { name: "b", value },
      ],
      new AbortController().signal,
    )

    // Then
    await expect(result).rejects.toThrow("The request is probably too long")
    vi.unstubAllGlobals()
  })
})
