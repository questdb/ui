import { describe, it, expect } from "vitest"
import {
  drawProblems,
  oldestPlottedFetchTime,
  resolveDraw,
  resultMatchesQueries,
  resultsEquivalent,
  successResults,
  toChartResult,
  toExecResult,
} from "./drawCanvasUtils"
import type { QueryExecResult } from "../../../../hooks/useQueryExecution"
import type { CellResult, SingleQueryResult } from "../../../../store/notebook"
import type { ColumnDefinition } from "../../../../utils/questdb/types"
import { PARTITION_TYPES } from "../CellChart/categoryColors"
import type {
  ChartConfig,
  ChartType,
  QueryChart,
} from "../CellChart/chartTypes"
import {
  buildEchartsOption,
  buildPresetChart,
} from "../CellChart/buildEchartsOption"
import { statementKeysFor } from "../statementIdentity"

const dql = (
  columns: ColumnDefinition[],
  dataset: (number | string | boolean | null)[][],
  query = "q",
): QueryExecResult => ({
  type: "dql",
  query,
  columns,
  dataset,
  count: dataset.length,
})

const errorResult = (error: string, query = "q"): QueryExecResult => ({
  type: "error",
  query,
  columns: [],
  dataset: [],
  count: 0,
  error,
})

const cellResult = (queries: string[]): CellResult => ({
  results: queries.map((query) => ({
    type: "dql",
    query,
    columns: [],
    dataset: [],
    count: 0,
  })),
  activeResultIndex: 0,
  timestamp: 0,
})

it("dates the chart from the oldest plotted result, counting only successful verifications", () => {
  // Given three results, the oldest of which isn't plotted.
  const queries = ["SELECT 1", "SELECT 2", "SELECT 3"]
  const frame = cellResult(queries)
  frame.results = frame.results.map((result, i) => ({
    ...result,
    fetchedAt: [1000, 2000, 3000][i],
  }))
  const [first, second] = statementKeysFor(queries)
  // When an unchanged poll verifies the first plotted result only.
  const verifiedAt = new Map([
    [first, 6000],
    [second, 4000],
  ])
  // Then its newer stamp doesn't make the other plotted result look fresh.
  expect(oldestPlottedFetchTime(frame, queries, [1, 2], verifiedAt)).toBe(3000)
  expect(oldestPlottedFetchTime(frame, queries, [0, 1], verifiedAt)).toBe(4000)
  expect(oldestPlottedFetchTime(frame, queries, [], verifiedAt)).toBeUndefined()
  expect(
    oldestPlottedFetchTime(frame, queries, [3], verifiedAt),
  ).toBeUndefined()
})

describe("successResults", () => {
  it("keeps only DQL with non-empty datasets", () => {
    const rows: (QueryExecResult | null)[] = [
      dql([{ name: "x", type: "INT" }], [[1]]),
      null,
      { type: "error", query: "bad", columns: [], dataset: [], count: 0 },
      dql([{ name: "y", type: "INT" }], []),
      {
        type: "ddl",
        query: "CREATE TABLE x (y INT)",
        columns: [],
        dataset: [],
        count: 0,
      },
    ]
    expect(successResults(rows)).toHaveLength(1)
    expect(successResults(rows)[0].columns[0].name).toBe("x")
  })

  it("returns empty when nothing qualifies", () => {
    expect(successResults([null, null])).toEqual([])
    expect(successResults([])).toEqual([])
  })
})

describe("resultsEquivalent", () => {
  it("returns false on length mismatch", () => {
    const a = [dql([{ name: "x", type: "INT" }], [[1]])]
    const b: QueryExecResult[] = []
    expect(resultsEquivalent(a, b)).toBe(false)
  })

  it("returns true for identical shape + values", () => {
    const a = [dql([{ name: "x", type: "INT" }], [[1], [2], [3]])]
    const b = [dql([{ name: "x", type: "INT" }], [[1], [2], [3]])]
    expect(resultsEquivalent(a, b)).toBe(true)
  })

  it("returns false when normalized query identity differs", () => {
    const a = [dql([{ name: "x", type: "INT" }], [[1]], "SELECT 1 AS x")]
    const b = [dql([{ name: "x", type: "INT" }], [[1]], "SELECT 2 AS x")]
    expect(resultsEquivalent(a, b)).toBe(false)
  })

  it("ignores parser-only query formatting differences", () => {
    const a = [dql([{ name: "x", type: "INT" }], [[1]], " SELECT 1;\n")]
    const b = [dql([{ name: "x", type: "INT" }], [[1]], "SELECT 1")]
    expect(resultsEquivalent(a, b)).toBe(true)
  })

  it("ignores surrounding whitespace but not inner whitespace or keyword casing", () => {
    // Given results whose queries differ only around the statement, and
    // results whose queries differ inside it
    const base = [dql([{ name: "x", type: "INT" }], [[1]], "select 1 as x")]
    const padded = [dql([{ name: "x", type: "INT" }], [[1]], " select 1 as x;")]
    const recased = [dql([{ name: "x", type: "INT" }], [[1]], "SELECT 1 AS x")]

    // When they are compared
    // Then only the padded query is the same statement
    expect(resultsEquivalent(base, padded)).toBe(true)
    expect(resultsEquivalent(base, recased)).toBe(false)
  })

  it("returns false when result counts differ", () => {
    const a = dql([{ name: "x", type: "INT" }], [[1]])
    const b = { ...a, count: 2 }
    expect(resultsEquivalent([a], [b])).toBe(false)
  })

  it("returns false when column names differ", () => {
    const a = [dql([{ name: "x", type: "INT" }], [[1]])]
    const b = [dql([{ name: "y", type: "INT" }], [[1]])]
    expect(resultsEquivalent(a, b)).toBe(false)
  })

  it("returns false when column metadata differs", () => {
    const rows = [[1]]
    const base = dql([{ name: "x", type: "INT", dim: 1 }], rows)
    expect(
      resultsEquivalent(
        [base],
        [dql([{ name: "x", type: "LONG", dim: 1 }], rows)],
      ),
    ).toBe(false)
    expect(
      resultsEquivalent(
        [base],
        [dql([{ name: "x", type: "INT", dim: 2 }], rows)],
      ),
    ).toBe(false)
  })

  it("returns false when column count differs", () => {
    const a = [
      dql(
        [
          { name: "x", type: "INT" },
          { name: "y", type: "INT" },
        ],
        [[1, 2]],
      ),
    ]
    const b = [dql([{ name: "x", type: "INT" }], [[1]])]
    expect(resultsEquivalent(a, b)).toBe(false)
  })

  it("returns false when dataset length differs", () => {
    const a = [dql([{ name: "x", type: "INT" }], [[1], [2]])]
    const b = [dql([{ name: "x", type: "INT" }], [[1]])]
    expect(resultsEquivalent(a, b)).toBe(false)
  })

  it("returns true when both datasets are empty (no rows to compare)", () => {
    const a = [dql([{ name: "x", type: "INT" }], [])]
    const b = [dql([{ name: "x", type: "INT" }], [])]
    expect(resultsEquivalent(a, b)).toBe(true)
  })

  it("returns false when first row differs but length matches", () => {
    const a = [dql([{ name: "x", type: "INT" }], [[1], [9]])]
    const b = [dql([{ name: "x", type: "INT" }], [[2], [9]])]
    expect(resultsEquivalent(a, b)).toBe(false)
  })

  it("returns false when last row differs", () => {
    const a = [dql([{ name: "x", type: "INT" }], [[1], [2], [9]])]
    const b = [dql([{ name: "x", type: "INT" }], [[1], [2], [10]])]
    expect(resultsEquivalent(a, b)).toBe(false)
  })

  it("returns false when a middle row differs (full deep compare)", () => {
    const a = [dql([{ name: "x", type: "INT" }], [[1], [2], [3]])]
    const b = [dql([{ name: "x", type: "INT" }], [[1], [99], [3]])]
    expect(resultsEquivalent(a, b)).toBe(false)
  })

  it("compares multiple results side-by-side", () => {
    const a = [
      dql([{ name: "x", type: "INT" }], [[1]]),
      dql([{ name: "y", type: "INT" }], [[2]]),
    ]
    const b = [
      dql([{ name: "x", type: "INT" }], [[1]]),
      dql([{ name: "y", type: "INT" }], [[2]]),
    ]
    expect(resultsEquivalent(a, b)).toBe(true)
  })

  it("handles null cell values", () => {
    const a = [dql([{ name: "x", type: "INT" }], [[null], [null]])]
    const b = [dql([{ name: "x", type: "INT" }], [[null], [null]])]
    expect(resultsEquivalent(a, b)).toBe(true)

    const c = [dql([{ name: "x", type: "INT" }], [[null], [null]])]
    const d = [dql([{ name: "x", type: "INT" }], [[null], [1]])]
    expect(resultsEquivalent(c, d)).toBe(false)
  })

  it("returns false when one frame is DQL and the other is an error", () => {
    // Given a DQL frame and an error frame (both with no rows)
    const a = [dql([{ name: "x", type: "INT" }], [])]
    const b = [errorResult("boom")]
    // When compared
    // Then they are not equivalent — the type differs, so the mirror must update
    expect(resultsEquivalent(a, b)).toBe(false)
  })

  it("returns false when two error frames carry different messages", () => {
    // Given two error frames with the same (empty) shape but different messages
    // When compared
    // Then a changed error message is not treated as equivalent
    expect(
      resultsEquivalent([errorResult("boom")], [errorResult("bang")]),
    ).toBe(false)
  })

  it("returns true for two identical error frames", () => {
    // Given two error frames with the same message
    // Then they are equivalent (no redundant mirror write)
    expect(
      resultsEquivalent([errorResult("boom")], [errorResult("boom")]),
    ).toBe(true)
  })
})

describe("resultMatchesQueries", () => {
  it("matches when count and per-statement query text are identical", () => {
    // Given a result produced by exactly these two queries
    const result = cellResult(["select a", "select b"])
    // When checked against the same query list
    // Then it matches — safe to transfer into the chart without re-querying
    expect(resultMatchesQueries(result, ["select a", "select b"])).toBe(true)
  })

  it("rejects a result left over from edited-but-not-rerun SQL", () => {
    // Given a result for the previous query text
    const result = cellResult(["select a"])
    // When the current SQL differs
    // Then it does not match — the chart must re-fetch
    expect(resultMatchesQueries(result, ["select a WHERE x > 0"])).toBe(false)
  })

  it("matches when the stored query carries a trailing semicolon/whitespace the parse drops", () => {
    // Given a grid result that stored the raw cell value verbatim
    // When compared against the parsed (trimmed, semicolon-stripped) query
    // Then it still matches — the chart transfers instead of re-querying
    expect(resultMatchesQueries(cellResult(["SELECT 1;"]), ["SELECT 1"])).toBe(
      true,
    )
    expect(
      resultMatchesQueries(cellResult(["  SELECT 1\n"]), ["SELECT 1"]),
    ).toBe(true)
  })

  it("rejects a change of internal whitespace or keyword casing", () => {
    // Given a result produced by the statement in one presentation
    // When the cell now carries the same statement reformatted
    // Then it does not match — the chart re-fetches
    expect(
      resultMatchesQueries(cellResult(["select  1\nas x"]), ["SELECT 1 AS x"]),
    ).toBe(false)
  })

  it("rejects on statement-count mismatch", () => {
    // Given a single-statement result
    const result = cellResult(["select a"])
    // When the current SQL has two statements
    // Then it does not match
    expect(resultMatchesQueries(result, ["select a", "select b"])).toBe(false)
  })

  it("rejects a byte-truncated result even when its query matches", () => {
    const result = cellResult(["select a"])
    const first = result.results[0]
    if (first.type !== "dql") throw new Error("expected dql")
    first.truncated = true
    expect(resultMatchesQueries(result, ["select a"])).toBe(false)
  })

  it("rejects a null/undefined result", () => {
    // Given no existing result
    // Then there is nothing to transfer
    expect(resultMatchesQueries(null, ["select a"])).toBe(false)
    expect(resultMatchesQueries(undefined, ["select a"])).toBe(false)
  })
})

describe("resolveDraw — candlestick volume column", () => {
  const ohlc = { open: "open", high: "high", low: "low", close: "close" }
  const columns = ["ts", "open", "high", "low", "close", "volume"].map(
    (name) => ({ name, type: name === "ts" ? "TIMESTAMP" : "DOUBLE" }),
  )
  const saved: ChartConfig = {
    xColumn: "ts",
    queries: [{ type: "candlestick", yColumns: [], ohlc, volume: "volume" }],
  }
  const statements = ["SELECT * FROM candles"]

  it("passes the volume column through for a candlestick", () => {
    // Given / When
    const { renderQueries } = resolveDraw(
      statements,
      [dql(columns, [[1000, 10, 12, 9, 11, 5]], statements[0])],
      saved,
    )
    // Then
    expect(renderQueries[0].volume).toBe("volume")
  })

  it("drops a volume column the query no longer returns", () => {
    // Given / When
    const { renderQueries, effectiveConfig } = resolveDraw(
      statements,
      [dql(columns.slice(0, 5), [[1000, 10, 12, 9, 11]], statements[0])],
      saved,
    )
    // Then
    expect(renderQueries[0].volume).toBeUndefined()
    // The settings keep the saved mapping, as for every other column.
    expect(effectiveConfig.queries[0]?.volume).toBe("volume")
  })
})

describe("resolveDraw — the name of a saved query", () => {
  it.each<[ChartType, string, Partial<QueryChart>?]>([
    ...PARTITION_TYPES.map((type): [ChartType, string] => [type, "close"]),
    ["candlestick", "BTC"],
    ["band", "BTC", { band: { lower: "low", upper: "high" } }],
    ["rangeBar", "BTC", { range: { start: "low", end: "high" } }],
  ])("labels a %s and its right axis with %s", (type, label, mapping) => {
    // Given a saved query called BTC
    const columns = ["ts", "open", "high", "low", "close"].map((name) => ({
      name,
      type: name === "ts" ? "TIMESTAMP" : "DOUBLE",
    }))
    const query: QueryChart = {
      type,
      yColumns: ["close"],
      name: "BTC",
      axis: "right",
      ...mapping,
    }
    // When the notebook is opened
    const { chart, renderQueries, effectiveConfig } = resolveDraw(
      ["SELECT * FROM candles"],
      [dql(columns, [[1000, 10, 12, 9, 11]], "SELECT * FROM candles")],
      { xColumn: "ts", queries: [query] },
    )
    // Then only a type whose settings show the name is labelled with it
    const { series, yAxis } = buildEchartsOption(chart, renderQueries)
    expect((series as { name: string }[])[0].name).toBe(label)
    expect((yAxis as { name?: string }[])[1].name).toBe(label)
    // And the settings keep it
    expect(effectiveConfig.queries[0]?.name).toBe("BTC")
  })
})

describe("resolveDraw — a numeric anchor combines numeric statements", () => {
  const depth = (query: string) =>
    dql(
      [
        { name: "price", type: "DOUBLE" },
        { name: "size", type: "DOUBLE" },
      ],
      [[100, 5]],
      query,
    )

  it.each([
    { projection: "price, size", row: [110, 7], size: 7 },
    { projection: "size, price", row: [7, 110], size: 7 },
    { projection: "size, price", row: [17, 110], size: 17 },
  ])(
    "plots ask size $size against price for $projection",
    ({ projection, row, size }) => {
      // Given an automatic depth chart with two numeric projections.
      const statements = [
        "SELECT price, size FROM bids",
        `SELECT ${projection} FROM asks`,
      ]
      const columns = projection
        .split(", ")
        .map((name) => ({ name, type: "DOUBLE" }))
      const results = [depth(statements[0]), dql(columns, [row], statements[1])]
      // When the queries share the first statement's price axis.
      const resolution = resolveDraw(statements, results, undefined)
      const { tabs, renderQueries, effectiveConfig, chart } = resolution
      const option = buildEchartsOption(chart, renderQueries, {
        notebook: true,
      })
      // Then both series use size, including the defaults shown in the drawer.
      expect(tabs.map((t) => t.compatible)).toEqual([true, true])
      expect(renderQueries).toHaveLength(2)
      expect(option.series).toMatchObject([
        { data: [[100, 5]] },
        { data: [[110, size]] },
      ])
      expect(effectiveConfig.queries[1]?.yColumns).toEqual(["size"])
      expect(drawProblems(resolution, undefined)).toEqual([])
    },
  )

  it.each([[["size"]], [["price", "size"]]])(
    "keeps a temporal statement with %j incompatible with a numeric anchor",
    (measures) => {
      // Given
      const statements = [
        "SELECT price, size FROM bids",
        `SELECT ts, ${measures.join(", ")} FROM trades`,
      ]
      const results = [
        depth(statements[0]),
        dql(
          [
            { name: "ts", type: "TIMESTAMP" },
            ...measures.map((name) => ({ name, type: "DOUBLE" })),
          ],
          [[1000, ...measures.map(() => 5)]],
          statements[1],
        ),
      ]
      // When
      const { tabs, renderQueries } = resolveDraw(
        statements,
        results,
        undefined,
      )
      // Then
      expect(tabs.map((t) => t.compatible)).toEqual([true, false])
      expect(renderQueries).toHaveLength(1)
    },
  )
})

describe("resolveDraw — the x column chosen for the first statement", () => {
  const statements = ["SELECT bids", "SELECT asks"]
  const resolve = (
    first: [string, string][],
    second: [string, string][],
    xColumn: string | null,
    queries: ChartConfig["queries"] = xColumn
      ? [{ type: "line", yColumns: ["size"] }, null]
      : [],
  ) => {
    const results = [first, second].map((columns, i) =>
      dql(
        columns.map(([name, type]) => ({ name, type })),
        [columns.map((_, c) => c + 1)],
        statements[i],
      ),
    )
    const config = xColumn || queries.length ? { xColumn, queries } : undefined
    const resolution = resolveDraw(statements, results, config)
    return {
      drawnAt: resolution.renderQueries.map((q) => q.xColumn),
      series: resolution.renderQueries.map((q) => q.yColumns),
      problems: drawProblems(resolution, config).map((p) => p.message),
    }
  }
  const book: [string, string][] = [
    ["level", "INT"],
    ["price", "DOUBLE"],
    ["size", "DOUBLE"],
  ]

  it("applies to a second numeric statement that returns it", () => {
    expect(resolve(book, book, "price")).toEqual({
      drawnAt: ["price", "price"],
      // Not against itself, which would be a diagonal nobody chose.
      series: [["size"], ["size"]],
      problems: [],
    })
  })

  describe("with a second statement that has saved settings", () => {
    const columns: [string, string][] = [
      ["ts", "TIMESTAMP"],
      ["price", "DOUBLE"],
      ["low", "DOUBLE"],
      ["high", "DOUBLE"],
    ]
    const resolveSaved = (second: object) =>
      resolveDraw(
        statements,
        statements.map((query) =>
          dql(
            columns.map(([name, type]) => ({ name, type })),
            [[1000, 1, 2, 3]],
            query,
          ),
        ),
        {
          xColumn: "price",
          queries: [
            { type: "line", yColumns: ["low"] },
            second as ChartConfig["queries"][number],
          ],
        },
      )

    it("does not draw it against itself, and keeps it in the settings", () => {
      const yColumns = ["price", "low"]
      const { renderQueries, effectiveConfig } = resolveSaved({
        type: "line",
        yColumns,
      })
      expect(renderQueries[1]).toMatchObject({
        xColumn: "price",
        yColumns: ["low"],
      })
      expect(effectiveConfig.queries[1]?.yColumns).toEqual(yColumns)
    })

    it("warns instead of replacing a saved series that became X with a guess", () => {
      // Given a saved overlay whose only measure is now the shared X.
      const saved = { type: "line", yColumns: ["price"] }
      // When the result contains other numeric columns that were not selected.
      const resolution = resolveSaved(saved)
      // Then only the first statement draws, but the original series remains editable.
      expect(resolution.renderQueries.map((q) => q.index)).toEqual([0])
      expect(resolution.effectiveConfig.queries[1]).toEqual(saved)
      expect(
        drawProblems(resolution, resolution.effectiveConfig),
      ).toMatchObject([
        {
          severity: "warning",
          message:
            'Query 2 was left out: no series to draw against the x-axis "price".',
        },
      ])
    })

    it("still draws a band without a diagonal when its only line becomes X", () => {
      // Given a band with price as its only inner line.
      const band = { lower: "low", upper: "high" }
      // When both queries use price as X.
      const { renderQueries } = resolveSaved({
        type: "band",
        yColumns: ["price"],
        band,
      })
      // Then the bounds still draw even though the inner line cannot.
      expect(renderQueries[1]).toMatchObject({
        xColumn: "price",
        roles: band,
        yColumns: [],
      })
    })

    it("draws settings from a file that names no series", () => {
      const band = { lower: "low", upper: "high" }
      const { renderQueries } = resolveSaved({ type: "band", band })
      expect(renderQueries[1]).toMatchObject({ roles: band, yColumns: [] })
    })
  })

  it("leaves out a second statement with nothing else to draw against it", () => {
    const { drawnAt, problems } = resolve(
      book,
      [["ts", "TIMESTAMP"], book[1]],
      "price",
    )
    expect(drawnAt).toEqual(["price"])
    expect(problems).toHaveLength(1)
  })

  it("leaves out a second numeric statement that does not return it", () => {
    expect(resolve(book, [book[0], book[2]], "price")).toEqual({
      drawnAt: ["price"],
      series: [["size"]],
      problems: [
        "Query 2 was left out: its x-axis (level) does not match the first query's.",
      ],
    })
  })

  it("pairs numeric statements under the first one's name when nothing was chosen", () => {
    expect(resolve(book.slice(1), book, null).drawnAt).toEqual([
      "price",
      "price",
    ])
  })

  it.each([false, true])(
    "requires a named numeric X even when it matches inference (saved series: %s)",
    (saved) => {
      // Given two numeric queries with different dimensions.
      const jobs: [string, string][] = [["elapsed_ms", "DOUBLE"], book[2]]
      const prices = book.slice(1)
      // When price is explicitly selected, with or without series settings.
      const chosen = resolve(prices, jobs, "price", saved ? undefined : [])
      // Then only the automatic chart accepts a different numeric X.
      expect(resolve(prices, jobs, null).drawnAt).toEqual([
        "price",
        "elapsed_ms",
      ])
      expect(chosen).toEqual({
        drawnAt: ["price"],
        series: [["size"]],
        problems: [
          "Query 2 was left out: its x-axis (elapsed_ms) does not match the first query's.",
        ],
      })
    },
  )

  it("keeps differently named numeric columns together after an unrelated setting is saved", () => {
    // Given an overlay with a differently named price column.
    const asks: [string, string][] = [
      ["px", "DOUBLE"],
      ["size", "DOUBLE"],
    ]
    // When only the color was saved, X is still automatic.
    const colored = resolve(book.slice(1), asks, null, [
      {
        type: "line",
        yColumns: ["size"],
        seriesColors: [{ column: "size", color: "purple" }],
      },
      null,
    ])
    // Then the compatible query still draws at its own numeric column.
    expect(colored.drawnAt).toEqual(["price", "px"])
  })

  it("keeps a timestamp of another name, unless the statement returns the chosen one", () => {
    const trades: [string, string][] = [
      ["ts", "TIMESTAMP"],
      ["received", "TIMESTAMP"],
      ["size", "DOUBLE"],
    ]
    const other: [string, string][] = [
      ["time", "TIMESTAMP"],
      ["size", "DOUBLE"],
    ]
    expect(resolve(trades, other, "received").drawnAt).toEqual([
      "received",
      "time",
    ])
    expect(resolve(trades, trades, "received").drawnAt).toEqual([
      "received",
      "received",
    ])
    expect(resolve(trades, trades, null).drawnAt).toEqual(["ts", "ts"])
  })

  describe("at a chosen category", () => {
    // Rows of the second statement, by the venue the chart is drawn at. Each
    // has a value of its own X unless `keys` repeats one; the side alternates.
    type Case = {
      when: string
      own?: string
      type?: string
      rows: (string | null)[]
      keys?: string[]
      chart?: Partial<QueryChart>
      at: string | null
      marks?: number
    }
    const repeated = ["NYSE", "NYSE", "LSE"]
    const time = { own: "ts", type: "TIMESTAMP" }
    const number = { own: "x", type: "DOUBLE" }
    const edges = { lower: "low", upper: "high" }
    const everyType: Partial<QueryChart>[] = [
      { type: "line" },
      { type: "area" },
      { type: "stepLine" },
      { type: "stepArea" },
      { type: "bar" },
      { type: "stackedBar" },
      { type: "scatter" },
      { type: "band", yColumns: [], band: edges },
      { type: "rangeBar", range: { start: "low", end: "high" } },
      {
        type: "candlestick",
        ohlc: { open: "low", high: "high", low: "low", close: "high" },
      },
    ]

    it.each<Case>([
      // A statement without a category of its own joins, or is left out.
      { when: "time", ...time, rows: ["NYSE", "LSE", null], at: "venue" },
      {
        when: "time, NULL and texts like it",
        ...time,
        rows: [null, "", "(null)"],
        at: "venue",
      },
      {
        when: "time, repeated",
        ...time,
        rows: ["NYSE", "LSE", "NYSE"],
        at: null,
      },
      {
        when: "time, repeated NULL",
        ...time,
        rows: ["NYSE", null, null],
        at: null,
      },
      {
        when: "time, split",
        ...time,
        rows: repeated,
        chart: { type: "bar", partitionByColumn: "side" },
        at: "venue",
      },
      { when: "number", ...number, rows: ["NYSE", "LSE", null], at: "venue" },
      {
        when: "number, repeated",
        ...number,
        rows: ["NYSE", "LSE", "NYSE"],
        at: null,
      },
      // One with a category of its own can also stay there.
      { when: "category", rows: ["NYSE", "LSE"], at: "venue" },
      ...everyType.map((chart) => ({
        when: `category, repeated, ${chart.type}`,
        rows: repeated,
        chart,
        at: "bucket",
      })),
      ...everyType.map((chart) => ({
        when: `category, repeated at both, ${chart.type}`,
        rows: repeated,
        keys: ["a", "a", "b"],
        chart,
        at: null,
      })),
      // What tells repeated rows apart keeps them.
      {
        when: "category, split",
        rows: repeated,
        chart: { type: "bar", partitionByColumn: "bucket" },
        at: "venue",
      },
      {
        when: "category, split into more series than a chart draws",
        rows: Array.from({ length: 31 }, () => "NYSE"),
        chart: { type: "bar", partitionByColumn: "bucket" },
        at: "bucket",
      },
      {
        when: "category, split, but only its own keeps every row",
        rows: ["NYSE", "LSE", "NYSE"],
        keys: ["a", "a", "b"],
        chart: { type: "line", partitionByColumn: "side" },
        at: "bucket",
      },
      {
        when: "category, sized points",
        rows: repeated,
        chart: { type: "scatter", scatter: { size: "high" } },
        at: "venue",
      },
      {
        when: "category, a 100% stack, which adds the rows up",
        rows: repeated,
        chart: { type: "stackedBar", percentStack: true },
        at: "venue",
        marks: 2,
      },
    ])(
      "draws every row of a second statement, or says that it left it out ($when)",
      ({ own = "bucket", type = "SYMBOL", rows, keys, chart, at, marks }) => {
        // Given totals per venue, and prices with an X of their own
        const results = [
          dql(
            [
              { name: "venue", type: "SYMBOL" },
              { name: "total", type: "DOUBLE" },
            ],
            [
              ["NYSE", 50],
              ["LSE", 400],
            ],
            statements[0],
          ),
          dql(
            [
              { name: own, type },
              { name: "venue", type: "VARCHAR" },
              { name: "side", type: "SYMBOL" },
              { name: "price", type: "DOUBLE" },
              { name: "low", type: "DOUBLE" },
              { name: "high", type: "DOUBLE" },
            ],
            rows.map((venue, i) => [
              keys?.[i] ?? i + 1,
              venue,
              i % 2 ? "sell" : "buy",
              100 + i,
              90 + i,
              110 + i,
            ]),
            statements[1],
          ),
        ]
        const config: ChartConfig = {
          xColumn: "venue",
          queries: [
            { type: "bar", yColumns: ["total"] },
            { type: "line", yColumns: ["price"], ...chart },
          ],
        }
        // When
        const resolution = resolveDraw(statements, results, config)
        const drawn = buildPresetChart(
          resolution.chart,
          resolution.renderQueries,
          { notebook: true },
        )
        // Then
        expect(resolution.renderQueries.map((q) => q.xColumn)).toEqual(
          at ? ["venue", at] : ["venue"],
        )
        expect(resolution.tabs[1]).toMatchObject({
          inferredX: own,
          xColumn: at ?? own,
          compatible: at !== null,
        })
        expect(drawn.marks.points).toBe(2 + (at ? (marks ?? rows.length) : 0))
        expect(drawProblems(resolution, config).map((p) => p.message)).toEqual(
          at
            ? []
            : [
                `Query 2 was left out: its x-axis (${own}) does not match the first query's.`,
              ],
        )
      },
    )
  })
})

describe("resolveDraw — unresolved statements use a null slot, not an inert config", () => {
  const tsPrice = (query: string) =>
    dql(
      [
        { name: "ts", type: "TIMESTAMP" },
        { name: "price", type: "DOUBLE" },
      ],
      [[1000, 5]],
      query,
    )

  it("writes null (not {type:'line',yColumns:[]}) for a statement that hasn't resolved", () => {
    const statements = ["SELECT ts, price FROM a", "SELECT ts, price FROM b"]
    // Only the 2nd statement resolved; the 1st is still awaiting a result.
    const results = [tsPrice("SELECT ts, price FROM b")]
    const { effectiveConfig } = resolveDraw(statements, results, undefined)
    // Slot 0 has no result and nothing saved → null, so a Save can't bake in a
    // blank placeholder that would later suppress inference.
    expect(effectiveConfig.queries[0]).toBeNull()
    expect(effectiveConfig.queries[1]).not.toBeNull()
  })

  it("still plots the first legacy result when its saved line is disabled", () => {
    const statements = ["SELECT ts, price FROM a", "SELECT ts, price FROM b"]
    const saved: ChartConfig = {
      xColumn: "ts",
      queries: [
        { type: "line", yColumns: ["price"], enabled: false },
        { type: "line", yColumns: ["price"] },
      ],
    }
    const first = tsPrice(statements[0])
    const second = tsPrice(statements[1])
    for (const results of [[first], [first, second]]) {
      const { renderQueries, effectiveConfig } = resolveDraw(
        statements,
        results,
        saved,
      )
      expect(renderQueries.map((q) => q.index)).toEqual(
        results.map((_, i) => i),
      )
      expect(effectiveConfig.queries[0]?.enabled).toBe(false)
    }
  })

  it("a saved null does not suppress inference once the statement resolves", () => {
    const statements = ["SELECT ts, price FROM a", "SELECT ts, price FROM b"]
    // Config saved earlier while statement 0 was unresolved → its slot is null.
    const saved: ChartConfig = {
      xColumn: "ts",
      queries: [null, { type: "line", yColumns: ["price"] }],
    }
    // Both statements now return rows.
    const results = [
      tsPrice("SELECT ts, price FROM a"),
      tsPrice("SELECT ts, price FROM b"),
    ]
    const { renderQueries } = resolveDraw(statements, results, saved)
    const q0 = renderQueries.find((q) => q.index === 0)
    // Inference ran for slot 0 (yColumns populated) — not a blank render.
    expect(q0?.yColumns).toEqual(["price"])
  })
})

it("shares a categorical axis between inferred identifier and text queries", () => {
  // Given a UUID dimension and a string dimension in two enabled queries.
  const result = (query: string, type: string, dimension: string) =>
    dql(
      [
        { name: "dimension", type },
        { name: "price", type: "DOUBLE" },
      ],
      [
        [dimension, 1],
        [dimension, 2],
      ],
      query,
    )
  const results = [
    result("q1", "UUID", "00000000-0000-0000-0000-000000000001"),
    result("q2", "STRING", "station"),
  ]
  const saved: ChartConfig = {
    xColumn: null,
    queries: [null, { type: "bar", yColumns: ["price"] }],
  }

  // When drawing both queries, the first uses its auto-inferred axis.
  const { renderQueries } = resolveDraw(["q1", "q2"], results, saved)

  // Then both contribute their measures on the shared categorical axis.
  expect(renderQueries.map(({ index }) => index)).toEqual([0, 1])
})

describe("toExecResult", () => {
  it("maps a DQL snapshot entry to a chartable QueryExecResult", () => {
    const snap: SingleQueryResult = {
      type: "dql",
      query: "select x",
      columns: [{ name: "x", type: "INT" }],
      dataset: [[1], [2]],
      count: 2,
    }
    const exec = toExecResult(snap)
    expect(exec.type).toBe("dql")
    expect(exec.dataset).toEqual([[1], [2]])
    expect(exec.columns).toEqual([{ name: "x", type: "INT" }])
    // round-trips through successResults (DQL with rows survives)
    expect(successResults([exec])).toHaveLength(1)
  })

  it("maps non-DQL/transient entries to empty results that successResults drops", () => {
    const entries: SingleQueryResult[] = [
      { type: "ddl", query: "create table t (x int)" },
      { type: "error", query: "bad", error: "boom" },
      { type: "cancelled", query: "c" },
    ]
    const execs = entries.map(toExecResult)
    expect(execs.every((e) => e.dataset.length === 0)).toBe(true)
    expect(successResults(execs)).toHaveLength(0)
  })
})

describe("toChartResult", () => {
  const settledResult = (query: string): CellResult => ({
    results: [
      {
        type: "dql",
        query,
        columns: [{ name: "x", type: "INT" }],
        dataset: [[1]],
        count: 1,
      },
    ],
    activeResultIndex: 0,
    timestamp: 42,
  })

  it("reports missing when the cell has no result", () => {
    expect(toChartResult(undefined, ["select 1"])).toEqual({ kind: "missing" })
  })

  it("reports stale for a result produced by different queries", () => {
    expect(toChartResult(settledResult("select 2"), ["select 1"])).toEqual({
      kind: "stale",
    })
  })

  it("reports stale for a truncated result", () => {
    const truncated: CellResult = {
      results: [
        {
          type: "dql",
          query: "select 1",
          columns: [{ name: "x", type: "INT" }],
          dataset: [[1]],
          count: 5000,
          truncated: true,
        },
      ],
      activeResultIndex: 0,
      timestamp: 42,
    }
    expect(toChartResult(truncated, ["select 1"])).toEqual({ kind: "stale" })
  })

  it("reports pending while a run's transient entries remain", () => {
    const running: CellResult = {
      results: [{ type: "running", query: "select 1" }],
      activeResultIndex: 0,
      timestamp: 42,
    }
    expect(toChartResult(running, ["select 1"])).toEqual({ kind: "pending" })
  })

  it("settles a matching result with its chartable rows", () => {
    // Given a settled result whose statement matches the cell
    const result = settledResult("select 1")

    // When it is converted for the chart
    const settled = toChartResult(result, ["select 1"])

    // Then it settles with one chartable row set and no error
    expect(settled.kind).toBe("settled")
    if (settled.kind === "settled") {
      expect(settled.results).toHaveLength(1)
      expect(settled.hadError).toBe(false)
    }
  })

  it("settles a mixed frame with hadError and only the chartable statements", () => {
    const mixed: CellResult = {
      results: [
        {
          type: "dql",
          query: "select 1",
          columns: [{ name: "x", type: "INT" }],
          dataset: [[1]],
          count: 1,
        },
        { type: "error", query: "select 2", error: "boom" },
      ],
      activeResultIndex: 0,
      timestamp: 42,
    }
    const settled = toChartResult(mixed, ["select 1", "select 2"])
    expect(settled.kind).toBe("settled")
    if (settled.kind === "settled") {
      expect(settled.results).toHaveLength(1)
      expect(settled.hadError).toBe(true)
    }
  })
})

describe("resolveDraw — partition on the x column", () => {
  it("preserves saved series, partition and colors across a temporary schema change", () => {
    const saved: ChartConfig = {
      xColumn: "x",
      queries: [
        {
          type: "line",
          yColumns: ["reading", "missing_value"],
          partitionByColumn: "desk",
          seriesColors: [{ column: "missing_value", color: "purple" }],
          categoryColors: [
            { column: "desk", metric: "reading", value: "A", color: "teal" },
          ],
        },
      ],
    }
    const renamed = dql(
      [
        { name: "renamed_desk", type: "SYMBOL" },
        { name: "reading", type: "DOUBLE" },
        { name: "x", type: "SYMBOL" },
      ],
      [["A", 10, "start"]],
    )
    const draft = resolveDraw(["q"], [renamed], saved)
    expect(draft.renderQueries[0].yColumns).toEqual(["reading"])
    expect(draft.renderQueries[0].partitionByColumn).toBeUndefined()
    expect(draft.effectiveConfig.queries).toEqual(saved.queries)
    expect(
      drawProblems(draft, saved).map((problem) => problem.message),
    ).toEqual([
      expect.stringContaining('partition column "desk"'),
      expect.stringContaining('column "missing_value"'),
    ])
    const restored = dql(
      [
        { name: "reading", type: "DOUBLE" },
        { name: "missing_value", type: "DOUBLE" },
        { name: "x", type: "SYMBOL" },
        { name: "desk", type: "SYMBOL" },
      ],
      [[10, 20, "start", "A"]],
    )
    const next = resolveDraw(["q"], [restored], draft.effectiveConfig)
    expect(next.renderQueries[0]).toMatchObject(saved.queries[0]!)
    expect(drawProblems(next, saved)).toEqual([])
  })

  it("drops a partition that repeats the x column", () => {
    // Given one row per symbol, charted with x = symbol and partitioned by symbol
    const statement =
      "SELECT symbol, price FROM fx_trades LATEST ON ts PARTITION BY symbol"
    const result = dql(
      [
        { name: "symbol", type: "SYMBOL" },
        { name: "price", type: "DOUBLE" },
      ],
      [
        ["EURUSD", 1.1],
        ["GBPUSD", 1.3],
      ],
      statement,
    )
    const saved: ChartConfig = {
      xColumn: "symbol",
      queries: [
        { type: "line", yColumns: ["price"], partitionByColumn: "symbol" },
      ],
    }
    // When the draw resolves
    const { renderQueries, effectiveConfig } = resolveDraw(
      [statement],
      [result],
      saved,
    )
    // Then neither the chart nor the settings drawer sees the partition
    expect(renderQueries[0].partitionByColumn).toBeUndefined()
    expect(effectiveConfig.queries[0]?.partitionByColumn).toBeUndefined()
  })
})

describe("resolveDraw events", () => {
  it("leaves out an events statement the user excluded from the chart", () => {
    // Given a series and an events statement switched off
    const series = dql(
      [
        { name: "ts", type: "TIMESTAMP" },
        { name: "v", type: "DOUBLE" },
      ],
      [["2026-01-01T00:00:00.000000Z", 1]],
      "a",
    )
    const deploys = dql(
      [
        { name: "ts", type: "TIMESTAMP" },
        { name: "note", type: "STRING" },
      ],
      [["2026-01-01T00:00:00.000000Z", "deploy"]],
      "b",
    )
    const config: ChartConfig = {
      xColumn: "ts",
      queries: [
        { type: "line", yColumns: ["v"] },
        { type: "events", yColumns: [], enabled: false },
      ],
    }

    // When
    const on = resolveDraw(["a", "b"], [series, deploys], {
      ...config,
      queries: [config.queries[0], { type: "events", yColumns: [] }],
    })
    const off = resolveDraw(["a", "b"], [series, deploys], config)

    // Then
    expect(on.chart.events).toHaveLength(1)
    expect(off.chart.events).toBeUndefined()
  })
})

it("draws a standalone Q3 without compacting duplicate or empty query results", () => {
  // Given two identical SQL statements with one empty result and an unrelated Q2
  const queries = ["select x", "select y", "select x"]
  const columns = [
    { name: "label", type: "SYMBOL" },
    { name: "v", type: "INT" },
  ]
  const frame = toChartResult(
    {
      results: queries.map((query, i) => ({
        type: "dql" as const,
        query,
        columns,
        dataset: i === 0 ? [] : [["item", i]],
        count: i === 0 ? 0 : 1,
      })),
      activeResultIndex: 0,
      timestamp: 0,
    },
    queries,
  )
  if (frame.kind !== "settled") throw new Error("expected settled frame")
  // When Q3 alone supplies a pie
  const config: ChartConfig = {
    singleQuery: 2,
    xColumn: "label",
    queries: [null, null, { type: "pie", yColumns: ["v"] }],
  }
  const resolved = resolveDraw(queries, frame.results, config)
  // Then Q2 is excluded and Q3's slices retain their original source
  expect(
    resolved.renderQueries.map((q) => [q.index, q.type, q.dataset]),
  ).toEqual([[2, "pie", [["item", 2]]]])
  expect(
    resolveDraw(
      queries,
      frame.results.filter((r) => r.statementIndex !== 2),
      config,
    ).renderQueries,
  ).toEqual([])
})
