import { describe, expect, it, vi } from "vitest"
import type { ListVariable } from "../../../../../store/notebook"
import type { Client } from "../../../../../utils/questdb/client"
import { fetchVariableOptions } from "./fetchVariableOptions"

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
  it("returns quoted options, the column names and the fetch time", async () => {
    // Given
    const quest = makeQuest({
      type: "dql",
      columns: [{ name: "symbol", type: "SYMBOL" }],
      dataset: [["EURUSD"], ["GBPUSD"]],
      count: 2,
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
        fetchedAt: 1_700_000_000_000,
      },
    })
  })

  describe("when the query returns more rows than a list holds", () => {
    const query = "SELECT symbol FROM fx_trades"
    const repeated = Array.from({ length: 10_001 }, (_, i) => [
      i % 2 ? "EURUSD" : "GBPUSD",
    ])
    const fetchWith = async (
      distinct: unknown,
      dataset = repeated,
      count = dataset.length,
    ) => {
      const sent: string[] = []
      const quest = {
        ...makeQuest(null),
        queryRaw: (sql: string) => {
          sent.push(sql)
          const response =
            sql === query
              ? {
                  type: "dql",
                  columns: [{ name: "symbol", type: "SYMBOL" }],
                  dataset,
                  count,
                }
              : distinct
          return { promise: Promise.resolve(response), queryId: "q" }
        },
      } as unknown as Client
      const result = await fetchVariableOptions(
        quest,
        { ...pairList, source: { type: "query", query } },
        [],
        new AbortController().signal,
      )
      if (result.kind === "error") throw new Error(result.error)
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

    it("marks the list as cut when the values cannot be read again", async () => {
      const { options, truncated } = await fetchWith({
        type: "error",
        error: "unsupported",
      })
      expect(options).toHaveLength(2)
      expect(truncated).toBe(true)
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
})
