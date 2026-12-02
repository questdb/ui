import { describe, it, expect } from "vitest"
import type { ColumnDefinition } from "../../../../utils/questdb/types"
import type { ColumnRole } from "./chartTypes"
import {
  inferChartConfig,
  isResultChartable,
  classifyColumn,
  availableChartTypes,
  groupColumns,
  MAX_DEFAULT_SERIES,
} from "./inferChartConfig"

const col = (name: string, type: string): ColumnDefinition => ({ name, type })

describe("availableChartTypes", () => {
  it("offers step types alongside line/area for temporal + numeric", () => {
    const groups = groupColumns([col("ts", "TIMESTAMP"), col("v", "DOUBLE")])
    const types = availableChartTypes(groups, false)
    expect(types).toContain("stepLine")
    expect(types).toContain("stepArea")
    expect(types).toContain("line")
  })

  it("offers line family + steps (no bars) for numeric-only x (depth charts)", () => {
    const groups = groupColumns([
      col("price", "DOUBLE"),
      col("cum_bid", "DOUBLE"),
      col("cum_ask", "DOUBLE"),
    ])
    const types = availableChartTypes(groups, false)
    expect(types).toEqual(
      expect.arrayContaining([
        "line",
        "area",
        "stepLine",
        "stepArea",
        "scatter",
      ]),
    )
    expect(types).not.toContain("bar")
    expect(types).not.toContain("stackedBar")
  })

  it("offers candlestick for temporal + 4 numeric even when columns aren't named open/high/low/close", () => {
    const groups = groupColumns([
      col("time", "TIMESTAMP"),
      col("open", "DOUBLE"),
      col("close", "DOUBLE"),
      col("lo", "DOUBLE"),
      col("hi", "DOUBLE"),
    ])
    expect(availableChartTypes(groups, false)).toContain("candlestick")
  })

  it("does not offer candlestick without a temporal axis, nor with fewer than 4 numeric", () => {
    const fourNumericNoTime = groupColumns([
      col("a", "DOUBLE"),
      col("b", "DOUBLE"),
      col("c", "DOUBLE"),
      col("d", "DOUBLE"),
    ])
    expect(availableChartTypes(fourNumericNoTime, false)).not.toContain(
      "candlestick",
    )
    const temporalThreeNumeric = groupColumns([
      col("ts", "TIMESTAMP"),
      col("a", "DOUBLE"),
      col("b", "DOUBLE"),
      col("c", "DOUBLE"),
    ])
    expect(availableChartTypes(temporalThreeNumeric, false)).not.toContain(
      "candlestick",
    )
  })
})

// Every column type string the server reports in a query result, with the
// chart role it must get. Numeric, text and Boolean columns are the default
// chart series (Q7); the others (UUID, BINARY, ...) cannot be plotted.
const SERVER_COLUMN_TYPES: { type: string; role: ColumnRole }[] = [
  { type: "BOOLEAN", role: "categorical" },
  { type: "BYTE", role: "numeric" },
  { type: "SHORT", role: "numeric" },
  { type: "CHAR", role: "categorical" },
  { type: "INT", role: "numeric" },
  { type: "LONG", role: "numeric" },
  { type: "FLOAT", role: "numeric" },
  { type: "DOUBLE", role: "numeric" },
  { type: "DECIMAL", role: "numeric" },
  { type: "DECIMAL(10,2)", role: "numeric" },
  { type: "DECIMAL(18,0)", role: "numeric" },
  { type: "DECIMAL(76,38)", role: "numeric" },
  { type: "DATE", role: "temporal" },
  { type: "TIMESTAMP", role: "temporal" },
  { type: "TIMESTAMP_NS", role: "temporal" },
  { type: "STRING", role: "categorical" },
  { type: "VARCHAR", role: "categorical" },
  { type: "SYMBOL", role: "categorical" },
  { type: "UUID", role: "other" },
  { type: "BINARY", role: "other" },
  { type: "LONG256", role: "other" },
  { type: "LONG128", role: "other" },
  { type: "IPv4", role: "other" },
  { type: "INTERVAL", role: "other" },
  { type: "GEOHASH(8c)", role: "other" },
  { type: "GEOHASH(5b)", role: "other" },
  { type: "ARRAY", role: "other" },
  { type: "DOUBLE[]", role: "other" },
  { type: "DOUBLE[][]", role: "other" },
  { type: "NULL", role: "other" },
]

describe("classifyColumn", () => {
  it.each(SERVER_COLUMN_TYPES)(
    "classifies $type as $role",
    ({ type, role }) => {
      // Given a result column of a server type
      const column = col("v", type)

      // When it is classified for charts
      // Then it gets the role of its type
      expect(classifyColumn(column)).toBe(role)
    },
  )

  it.each(SERVER_COLUMN_TYPES)(
    "keeps a $type column in the fallback series only when plottable",
    ({ type, role }) => {
      // Given a result no specific chart rule matches: an unplottable first
      // column, then one column of the type
      const columns = [col("id", "UUID"), col("v", type)]

      // When its chart is inferred
      const config = inferChartConfig(columns, [], "SELECT id, v FROM t")

      // Then the fallback Bar plots the column if it is numeric, text or
      // Boolean, and drops it otherwise
      expect(config.chart.type).toBe("bar")
      expect(config.xColumn).toBe("id")
      expect(config.chart.yColumns).toEqual(
        role === "numeric" || role === "categorical" ? ["v"] : [],
      )
    },
  )
})

describe("isResultChartable", () => {
  it("true with at least one numeric/temporal/categorical", () => {
    expect(isResultChartable([col("p", "DOUBLE")])).toBe(true)
  })
  it("false when all columns are non-chartable", () => {
    expect(isResultChartable([col("u", "UUID"), col("b", "BINARY")])).toBe(
      false,
    )
  })
})

describe("inferChartConfig", () => {
  it("picks candlestick for OHLC + temporal", () => {
    const columns = [
      col("ts", "TIMESTAMP"),
      col("open", "DOUBLE"),
      col("high", "DOUBLE"),
      col("low", "DOUBLE"),
      col("close", "DOUBLE"),
    ]
    const config = inferChartConfig(
      columns,
      [],
      "SELECT ts, open, high, low, close FROM t SAMPLE BY 1h",
    )
    expect(config.chart.type).toBe("candlestick")
    expect(config.xColumn).toBe("ts")
    expect(config.chart.ohlc).toEqual({
      open: "open",
      high: "high",
      low: "low",
      close: "close",
    })
  })

  it("OHLC detection is case-insensitive", () => {
    const columns = [
      col("ts", "TIMESTAMP"),
      col("Open", "DOUBLE"),
      col("HIGH", "DOUBLE"),
      col("Low", "DOUBLE"),
      col("CLOSE", "DOUBLE"),
    ]
    const config = inferChartConfig(columns, [], "SELECT * FROM t")
    expect(config.chart.type).toBe("candlestick")
  })

  it("picks line for temporal + numeric without OHLC", () => {
    const columns = [col("ts", "TIMESTAMP"), col("price", "DOUBLE")]
    const config = inferChartConfig(
      columns,
      [],
      "SELECT ts, price FROM trades SAMPLE BY 1m",
    )
    expect(config.chart.type).toBe("line")
    expect(config.xColumn).toBe("ts")
    expect(config.chart.yColumns).toEqual(["price"])
    expect(config.chart.partitionByColumn).toBeUndefined()
  })

  it("auto-partitions long-format temporal + categorical + numeric", () => {
    const columns = [
      col("time", "TIMESTAMP"),
      col("symbol", "SYMBOL"),
      col("rsi_14", "DOUBLE"),
    ]
    const dataset: (string | number)[][] = [
      ["2024-01-01", "BTC-USDT", 60],
      ["2024-01-01", "ETH-USDT", 55],
      ["2024-01-02", "BTC-USDT", 62],
      ["2024-01-02", "ETH-USDT", 50],
    ]
    const config = inferChartConfig(
      columns,
      dataset,
      "SELECT time, symbol, rsi_14 FROM ...",
    )
    expect(config.chart.type).toBe("line")
    expect(config.xColumn).toBe("time")
    expect(config.chart.partitionByColumn).toBe("symbol")
    expect(config.chart.yColumns).toEqual(["rsi_14"])
  })

  it("does not auto-partition when categorical cardinality is too high", () => {
    const columns = [
      col("time", "TIMESTAMP"),
      col("trade_id", "SYMBOL"),
      col("price", "DOUBLE"),
    ]
    const dataset: (string | number)[][] = Array.from(
      { length: 50 },
      (_, i) => ["2024-01-01", `id-${i}`, i],
    )
    const config = inferChartConfig(
      columns,
      dataset,
      "SELECT time, trade_id, price FROM ...",
    )
    expect(config.chart.type).toBe("line")
    expect(config.chart.partitionByColumn).toBeUndefined()
    expect(config.chart.yColumns).toEqual(["price"])
  })

  it("picks pie for low-cardinality categorical + numeric", () => {
    const columns = [col("symbol", "SYMBOL"), col("c", "LONG")]
    const dataset: (string | number)[][] = [
      ["BTC", 10],
      ["ETH", 8],
      ["SOL", 5],
    ]
    const config = inferChartConfig(
      columns,
      dataset,
      "SELECT symbol, count() FROM trades",
    )
    expect(config.chart.type).toBe("pie")
    expect(config.xColumn).toBe("symbol")
    expect(config.chart.yColumns).toEqual(["c"])
  })

  it("picks bar for high-cardinality categorical + numeric", () => {
    const columns = [col("symbol", "SYMBOL"), col("c", "LONG")]
    const dataset: (string | number)[][] = Array.from(
      { length: 30 },
      (_, i) => [`S${i}`, i],
    )
    const config = inferChartConfig(
      columns,
      dataset,
      "SELECT symbol, count() FROM trades",
    )
    expect(config.chart.type).toBe("bar")
  })

  it("picks bar for LATEST ON snapshot", () => {
    const columns = [col("symbol", "SYMBOL"), col("price", "DOUBLE")]
    const config = inferChartConfig(
      columns,
      [
        ["BTC", 1],
        ["ETH", 2],
      ],
      "SELECT symbol, price FROM trades LATEST ON ts PARTITION BY symbol",
    )
    expect(config.chart.type).toBe("bar")
    expect(config.xColumn).toBe("symbol")
  })

  it.each([
    "/* '/*' */",
    "/* 'a\n/* b' */",
    "/* disabled:\nSELECT 1 -- see /* below\n*/",
  ])("preserves the LATEST chart hint after %s", (prefix) => {
    // Given / When
    const config = inferChartConfig(
      [col("symbol", "SYMBOL"), col("price", "DOUBLE")],
      [
        ["BTC", 1],
        ["ETH", 2],
      ],
      `${prefix}\nSELECT symbol, price FROM trades LATEST ON ts PARTITION BY symbol`,
    )

    // Then LATEST remains a bar snapshot instead of the pie fallback
    expect(config.chart.type).toBe("bar")
    expect(config.xColumn).toBe("symbol")
  })

  it("picks scatter when only numerics, no temporal", () => {
    const columns = [col("x", "DOUBLE"), col("y", "DOUBLE")]
    const config = inferChartConfig(columns, [], "SELECT x, y FROM t")
    expect(config.chart.type).toBe("scatter")
    expect(config.xColumn).toBe("x")
    expect(config.chart.yColumns).toEqual(["y"])
  })

  it.each(["DECIMAL", "DECIMAL(10,2)", "DECIMAL(38,6)"])(
    "charts %s value columns over time as a line",
    (type) => {
      // Given a timestamp and two DECIMAL value columns
      const columns = [col("ts", "TIMESTAMP"), col("v", type), col("w", type)]

      // When its chart is inferred
      const config = inferChartConfig(columns, [], "SELECT ts, v, w FROM t")

      // Then both columns are line series over the timestamp
      expect(config).toEqual({
        xColumn: "ts",
        chart: { type: "line", yColumns: ["v", "w"] },
      })
      expect(isResultChartable(columns.slice(1))).toBe(true)
    },
  )

  it("leaves the series empty for a result with only unsupported columns", () => {
    const columns = [col("u", "UUID"), col("b", "BINARY")]
    const config = inferChartConfig(columns, [], "SELECT u, b FROM t")
    expect(config.chart.type).toBe("bar")
    expect(config.xColumn).toBe("u")
    expect(config.chart.yColumns).toEqual([])
  })

  it("keeps numeric series in the fallback alongside unsupported columns", () => {
    const columns = [col("u", "UUID"), col("b", "BINARY"), col("n", "LONG")]
    const config = inferChartConfig(columns, [], "SELECT u, b, n FROM t")
    expect(config.chart.type).toBe("bar")
    expect(config.xColumn).toBe("u")
    expect(config.chart.yColumns).toEqual(["n"])
  })

  // The last-resort Bar plots the numeric, text and Boolean columns after its
  // x column, in query order; types a chart cannot plot (UUID, BINARY) are
  // dropped.
  it.each([
    {
      result: "text and Boolean columns only",
      columns: [
        col("name", "VARCHAR"),
        col("in_stock", "BOOLEAN"),
        col("note", "STRING"),
      ],
      x: "name",
      series: ["in_stock", "note"],
    },
    {
      result: "text, Boolean and unplottable columns after a timestamp",
      columns: [
        col("ts", "TIMESTAMP"),
        col("sym", "SYMBOL"),
        col("id", "UUID"),
        col("flag", "BOOLEAN"),
        col("payload", "BINARY"),
        col("grade", "CHAR"),
        col("label", "VARCHAR"),
      ],
      x: "ts",
      series: ["sym", "flag", "grade", "label"],
    },
    {
      result: "an unplottable first column",
      columns: [
        col("id", "UUID"),
        col("ok", "BOOLEAN"),
        col("payload", "BINARY"),
        col("label", "VARCHAR"),
      ],
      x: "id",
      series: ["ok", "label"],
    },
  ])(
    "falls back to the plottable columns in query order: $result",
    ({ columns, x, series }) => {
      // Given a result no specific chart rule matches
      // When its chart is inferred
      const config = inferChartConfig(columns, [], "SELECT * FROM t")

      // Then it is a Bar over the plottable columns after the first one
      expect(config.chart.type).toBe("bar")
      expect(config.xColumn).toBe(x)
      expect(config.chart.yColumns).toEqual(series)
    },
  )

  it("caps the fallback series at MAX_DEFAULT_SERIES", () => {
    // Given more text columns than a default chart shows
    const columns = Array.from({ length: MAX_DEFAULT_SERIES + 3 }, (_, i) =>
      col(`s${i}`, "VARCHAR"),
    )

    // When its chart is inferred
    const config = inferChartConfig(columns, [], "SELECT * FROM t")

    // Then the first MAX_DEFAULT_SERIES columns after x are the series
    expect(config.chart.yColumns).toEqual(
      columns.slice(1, 1 + MAX_DEFAULT_SERIES).map((c) => c.name),
    )
  })

  it("caps default series at MAX_DEFAULT_SERIES", () => {
    const columns = [
      col("ts", "TIMESTAMP"),
      ...Array.from({ length: MAX_DEFAULT_SERIES + 4 }, (_, i) =>
        col(`m${i}`, "DOUBLE"),
      ),
    ]
    const config = inferChartConfig(columns, [], "SELECT * FROM t")
    expect(config.chart.type).toBe("line")
    expect(config.chart.yColumns).toHaveLength(MAX_DEFAULT_SERIES)
  })

  it("does not throw on empty columns", () => {
    const config = inferChartConfig([], [], "")
    expect(config.chart.type).toBe("bar")
    expect(config.xColumn).toBeNull()
    expect(config.chart.yColumns).toEqual([])
  })
})
