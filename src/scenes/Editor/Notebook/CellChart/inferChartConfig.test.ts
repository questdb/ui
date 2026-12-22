import { describe, it, expect } from "vitest"
import type { ColumnDefinition } from "../../../../utils/questdb/types"
import type { ColumnRole } from "./chartTypes"
import { lightColors } from "../../../../theme"
import { resolveDraw, successResults } from "../DrawCanvas/drawCanvasUtils"
import { presetDraw } from "../DrawCanvas/presetOutcome"
import {
  inferChartConfig,
  classifyColumn,
  availableChartTypes,
  groupColumns,
  MAX_DEFAULT_SERIES,
} from "./inferChartConfig"

const col = (name: string, type: string): ColumnDefinition => ({ name, type })

// Server result types and their roles in notebook chart inference.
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

const identifierExamples: Record<string, [string, string]> = {
  UUID: [
    "00000000-0000-0000-0000-000000000001",
    "00000000-0000-0000-0000-000000000002",
  ],
  IPv4: ["192.0.2.1", "192.0.2.2"],
  LONG128: ["0x1", "0x2"],
  LONG256: ["0x1", "0x2"],
  "GEOHASH(8c)": ["u09tvw0r", "u09tyw0r"],
  "GEOHASH(5b)": ["u", "v"],
}

const exampleValues = ({ type, role }: (typeof SERVER_COLUMN_TYPES)[number]) =>
  identifierExamples[type] ??
  (role === "temporal"
    ? ["2026-01-01T12:00:00Z", "2026-01-01T13:00:00Z"]
    : role === "numeric"
      ? [1, 2]
      : type === "BOOLEAN"
        ? [true, false]
        : ["a", "b"])

const shapeOf = (shape: typeof SERVER_COLUMN_TYPES) => {
  const roles = (role: ColumnRole) =>
    shape.filter((column) => column.role === role).length
  const measures = roles("numeric")
  const categories = roles("categorical")
  if (!measures)
    return roles("temporal") && shape.some(({ type }) => type === "BOOLEAN")
      ? "bar"
      : undefined
  if (roles("temporal")) return "line"
  if (categories === 1 && measures === 1) return "pie"
  if (categories || shape.some(({ type }) => identifierExamples[type]))
    return "bar"
  if (measures >= 2) return "scatter"
}

const resolveShape = (
  shape: typeof SERVER_COLUMN_TYPES,
  state: "complete" | "gap" | "no readings" | "zero rows",
) => {
  const columns = shape.map(({ type }, index) => col(`c${index + 1}`, type))
  const row = (index: number) =>
    shape.map((column) => exampleValues(column)[index])
  const dataset =
    state === "zero rows"
      ? []
      : state === "no readings"
        ? [row(0), row(1)].map((values) =>
            values.map((value, index) =>
              shape[index].role === "numeric" || shape[index].type === "BOOLEAN"
                ? null
                : value,
            ),
          )
        : state === "gap"
          ? [row(0), shape.map(() => null), row(1)]
          : [row(0), row(1)]
  const result = {
    type: "dql" as const,
    query: `SELECT ${columns.map(({ name }) => name).join(", ")}`,
    columns,
    dataset,
    count: dataset.length,
  }
  const results = successResults([result])
  const resolution = resolveDraw([result.query], results, undefined)
  const { outcome } = presetDraw({
    results,
    statementErrors: undefined,
    resolution,
    config: undefined,
    formats: {},
    context: { colors: lightColors },
  })
  return { outcome, query: resolution.renderQueries[0] }
}

const checkShape = (shape: typeof SERVER_COLUMN_TYPES) => {
  const label = shape.map(({ type }) => type).join(" + ")
  const expected = shapeOf(shape)
  // Given each ordered shape with readings, a gap, missing measures, and zero rows.
  for (const state of [
    "complete",
    "gap",
    "no readings",
    "zero rows",
  ] as const) {
    // When the chart goes through automatic mapping and the notebook draw path.
    const { outcome, query } = resolveShape(shape, state)
    const context = `${label}, ${state}`

    // Then the status follows drawability, and every plotted measure is numeric.
    if (state === "zero rows") {
      expect(outcome.status, context).toBe("empty")
    } else if (expected === undefined) {
      expect(outcome.status, context).toBe("refused")
    } else if (state === "no readings") {
      expect(outcome.status, context).toBe("empty")
    } else {
      const hasNumeric = shape.some(({ role }) => role === "numeric")
      const measures = shape
        .flatMap(({ role, type }, index) =>
          role === "numeric" || (!hasNumeric && type === "BOOLEAN")
            ? [`c${index + 1}`]
            : [],
        )
        .filter((name) => name !== query.xColumn)
      expect(query.type, context).toBe(expected)
      expect(query.yColumns, context).toEqual(measures)
      const split =
        expected === "line" &&
        shape.filter(({ role }) => role === "categorical").length === 1
      expect(outcome, context).toMatchObject({
        status: "drawn",
        drawn: {
          series: (split ? 2 : 1) * measures.length,
          points: 2 * measures.length,
        },
      })
    }
  }
}

describe("automatic notebook chart through the draw path", () => {
  it.each(SERVER_COLUMN_TYPES)(
    "draws or refuses $type paired with every SQL type",
    (first) => {
      for (const second of SERVER_COLUMN_TYPES) checkShape([first, second])
    },
  )

  const tripleTypes = SERVER_COLUMN_TYPES.filter(({ type }) =>
    ["DOUBLE", "TIMESTAMP_NS", "SYMBOL", "UUID", "BINARY"].includes(type),
  )
  it.each(tripleTypes)(
    "draws or refuses $type in every ordered three-column role combination",
    (first) => {
      for (const second of tripleTypes) {
        for (const third of tripleTypes) checkShape([first, second, third])
      }
    },
  )

  it.each([
    {
      key: "SYMBOL",
      labels: ["east", "west"],
      values: [-2, 3],
      type: "bar",
      status: "drawn",
    },
    {
      key: "IPv4",
      labels: ["192.0.2.1", "192.0.2.2"],
      values: [null, null],
      type: "bar",
      status: "empty",
    },
    {
      key: "DOUBLE",
      labels: [1, 2],
      values: [null, null],
      type: "scatter",
      status: "empty",
    },
    {
      key: "TIMESTAMP",
      labels: [null, null],
      values: [1, 2],
      type: "line",
      status: "empty",
    },
  ])(
    "reports $status for $key and $values",
    ({ key, labels, values, type, status }) => {
      // Given values unsuitable for pie, insufficient coordinates, or an unsupported axis
      const result = {
        type: "dql" as const,
        query: "SELECT x, measurement",
        columns: [col("x", key), col("measurement", "DOUBLE")],
        dataset: labels.map((value, i) => [value, values[i]]),
        count: labels.length,
      }
      // When the automatic chart is built
      const resolution = resolveDraw([result.query], [result], undefined)
      const { outcome } = presetDraw({
        results: [result],
        statementErrors: undefined,
        resolution,
        config: undefined,
        formats: {},
        context: { colors: lightColors },
      })
      // Then the builder chooses a suitable shape or describes the absence of marks
      expect(resolution.renderQueries[0].type).toBe(type)
      expect(outcome.status).toBe(status)
      if (outcome.status !== "drawn") expect(outcome.message).not.toBe("")
    },
  )
})

it("keeps numeric-text fallback series and skips mixed text and identifiers", () => {
  // Given a category and readings encoded as text alongside other labels.
  const columns = [
    col("category", "SYMBOL"),
    col("numeric_text", "VARCHAR"),
    col("mixed_text", "VARCHAR"),
    col("hex_id", "LONG256"),
  ]
  const rows = [
    ["a", "12.5", "12", "0x1"],
    ["b", "20", "north", "0x2"],
  ]

  // When inferring a chart with no numeric-typed measure.
  const inferred = inferChartConfig(columns, rows, "SELECT * FROM samples")

  // Then only text consistently representing numbers is a measure.
  expect(inferred).toEqual({
    xColumn: "category",
    chart: { type: "bar", yColumns: ["numeric_text"] },
  })
})

it("counts only complete candles in an inferred OHLC chart", () => {
  // Given OHLC results with one complete row and one missing a high.
  const result = {
    type: "dql" as const,
    query: "SELECT ts, open, high, low, close",
    columns: [
      col("ts", "TIMESTAMP"),
      ...["open", "high", "low", "close"].map((name) => col(name, "DOUBLE")),
    ],
    dataset: [
      ["2026-01-01T12:00:00Z", 1, 4, 1, 3],
      ["2026-01-01T13:00:00Z", 2, null, 2, 4],
    ],
    count: 2,
  }
  // When the notebook builds the chart and its draw report.
  const resolution = resolveDraw([result.query], [result], undefined)
  const { outcome } = presetDraw({
    results: [result],
    statementErrors: undefined,
    resolution,
    config: undefined,
    formats: {},
    context: { colors: lightColors },
  })

  // Then a missing coordinate does not count as a candle.
  expect(resolution.renderQueries[0].type).toBe("candlestick")
  expect(outcome).toMatchObject({
    status: "drawn",
    drawn: { series: 1, points: 1 },
  })
})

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
    expect(config.chart.volume).toBeUndefined()
  })

  it("maps a volume column next to OHLC on the first draw", () => {
    // Given
    const ohlcv = (extra: string) => [
      col("ts", "TIMESTAMP"),
      col("open", "DOUBLE"),
      col("high", "DOUBLE"),
      col("low", "DOUBLE"),
      col("close", "DOUBLE"),
      col(extra, "DOUBLE"),
    ]
    const infer = (extra: string) =>
      inferChartConfig(ohlcv(extra), [], "SELECT * FROM t SAMPLE BY 15m").chart
    // When / Then: common names are picked, case-insensitively
    expect(infer("total_volume").volume).toBe("total_volume")
    expect(infer("Volume").volume).toBe("Volume")
    expect(infer("amount").volume).toBe("amount")
    // and an unrelated numeric column is not
    expect(infer("vwap").volume).toBeUndefined()
  })

  it("prefers a column named volume over a weaker match", () => {
    // Given
    const columns = [
      col("ts", "TIMESTAMP"),
      col("open", "DOUBLE"),
      col("high", "DOUBLE"),
      col("low", "DOUBLE"),
      col("close", "DOUBLE"),
      col("amount", "DOUBLE"),
      col("volume", "DOUBLE"),
    ]
    // When
    const config = inferChartConfig(columns, [], "SELECT * FROM t")
    // Then
    expect(config.chart.volume).toBe("volume")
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

  it.each([
    {
      name: "one numeric measure and two category columns",
      columns: [
        col("side", "SYMBOL"),
        col("venue", "STRING"),
        col("total", "DOUBLE"),
      ],
      dataset: [
        ["buy", "London", 4],
        ["buy", "Paris", 6],
      ],
      xColumn: "side",
      chart: { type: "bar", yColumns: ["total"] },
    },
    {
      name: "two numeric measures and two unnamed category columns",
      columns: [
        col("sym", "SYMBOL"),
        col("side", "STRING"),
        col("price", "DOUBLE"),
        col("amount", "DOUBLE"),
      ],
      dataset: [["AAA", "buy", 10, 4]],
      xColumn: "sym",
      chart: { type: "bar", yColumns: ["price", "amount"] },
    },
    {
      name: "two numeric measures without an axis alias",
      columns: [col("price", "DOUBLE"), col("amount", "DOUBLE")],
      dataset: [[10, 4]],
      xColumn: "price",
      chart: { type: "scatter", yColumns: ["amount"] },
    },
    {
      name: "an explicit numeric axis and two unnamed category columns",
      columns: [
        col("sym", "SYMBOL"),
        col("side", "STRING"),
        col("amount", "DOUBLE"),
        col("x", "DOUBLE"),
      ],
      dataset: [["AAA", "buy", 4, 10]],
      xColumn: "x",
      chart: { type: "scatter", yColumns: ["amount"] },
    },
    {
      name: "two unnamed temporal columns",
      columns: [
        col("opened", "TIMESTAMP"),
        col("closed", "TIMESTAMP"),
        col("bid", "DOUBLE"),
        col("ask", "DOUBLE"),
      ],
      dataset: [["2026-01-01", "2026-01-02", 1, 2]],
      xColumn: "opened",
      chart: { type: "line", yColumns: ["bid", "ask"] },
    },
  ])(
    "infers a drawable notebook chart with $name",
    ({ columns, dataset, xColumn, chart }) => {
      // Given / When a notebook opens Draw without saved settings
      const inferred = inferChartConfig(columns, dataset, "SELECT * FROM t")

      // Then the axis and measures can draw the result
      expect(inferred).toEqual({ xColumn, chart })
    },
  )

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
    },
  )

  it("leaves the series empty for a result with only unsupported columns", () => {
    const columns = [col("u", "UUID"), col("b", "BINARY")]
    const config = inferChartConfig(columns, [], "SELECT u, b FROM t")
    expect(config.chart.type).toBe("bar")
    expect(config.xColumn).toBeNull()
    expect(config.chart.yColumns).toEqual([])
  })

  it("caps default series in SELECT order", () => {
    // Given a result with more numeric measures than the default chart shows
    const measures = Array.from({ length: MAX_DEFAULT_SERIES + 2 }, (_, i) =>
      col(`c${i + 1}`, "DOUBLE"),
    )
    const columns = [col("ts", "TIMESTAMP"), ...measures]

    // When the chart is inferred, then the first measures are kept in order
    expect(inferChartConfig(columns, [], "SELECT * FROM t")).toEqual({
      xColumn: "ts",
      chart: {
        type: "line",
        yColumns: measures.slice(0, MAX_DEFAULT_SERIES).map(({ name }) => name),
      },
    })
  })

  it("does not throw on empty columns", () => {
    const config = inferChartConfig([], [], "")
    expect(config.chart.type).toBe("bar")
    expect(config.xColumn).toBeNull()
    expect(config.chart.yColumns).toEqual([])
  })
})

describe("classifyColumn", () => {
  it("treats a DECIMAL of any precision and scale as a number to chart", () => {
    // Given / When / Then
    expect(classifyColumn(col("amount", "DECIMAL(18,2)"))).toBe("numeric")
    expect(classifyColumn(col("amount", "decimal(38,18)"))).toBe("numeric")
    const groups = groupColumns([
      col("ts", "TIMESTAMP"),
      col("amount", "DECIMAL(18,2)"),
    ])
    expect(groups.numeric.map((c) => c.name)).toEqual(["amount"])
  })
})
