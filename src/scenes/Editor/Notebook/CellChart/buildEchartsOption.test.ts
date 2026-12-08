import { describe, it, expect } from "vitest"
import type { ColumnDefinition } from "../../../../utils/questdb/types"
import {
  buildEchartsOption,
  type ChartGlobals,
  type ResolvedQuery,
} from "./buildEchartsOption"

const col = (name: string, type: string): ColumnDefinition => ({ name, type })

const resolved = (over: Partial<ResolvedQuery>): ResolvedQuery => ({
  index: 0,
  columns: [],
  dataset: [],
  xColumn: null,
  type: "line",
  yColumns: [],
  axis: "left",
  ...over,
})

// Narrow the loose echarts option types for assertions.
const firstAxis = (axis: unknown): Record<string, unknown> =>
  (Array.isArray(axis) ? axis[0] : axis) as Record<string, unknown>
const seriesList = (s: unknown): Record<string, unknown>[] =>
  (Array.isArray(s) ? s : [s]) as Record<string, unknown>[]

it.each(["area", "stepArea"] as const)(
  "enables hover hit targets for a bound %s",
  (type) => {
    const chart = { xColumn: "label" }
    const queries = [
      resolved({
        columns: [
          col("label", "STRING"),
          col("price", "DOUBLE"),
          col("symbol", "SYMBOL"),
        ],
        dataset: [["B", 16, "ETH"]],
        xColumn: "label",
        type,
        yColumns: ["price"],
      }),
    ]
    const clickable = buildEchartsOption(chart, queries, {
      clickEnabled: true,
    })
    expect(seriesList(clickable.series)[0]).toMatchObject({
      symbol: "circle",
      showSymbol: false,
      data: [{ value: 16, pick: { statement: 0, rows: [0], column: 0 } }],
    })
    const plain = buildEchartsOption(chart, queries)
    expect(seriesList(plain.series)[0]).toMatchObject({
      symbol: "none",
      showSymbol: false,
    })
  },
)

describe("buildEchartsOption — order-book depth (numeric value x-axis + step)", () => {
  const depthColumns = [
    col("price", "DOUBLE"),
    col("cum_bid", "DOUBLE"),
    col("cum_ask", "DOUBLE"),
  ]
  const depthDataset: (number | null)[][] = [
    [100, 5, null],
    [101, 3, null],
    [102, null, 4],
    [103, null, 7],
  ]
  const chart: ChartGlobals = { xColumn: "price" }

  it("renders a continuous value x-axis (not a category axis) for numeric x", () => {
    const opt = buildEchartsOption(chart, [
      resolved({
        columns: depthColumns,
        dataset: depthDataset,
        xColumn: "price",
        type: "stepArea",
        yColumns: ["cum_bid", "cum_ask"],
      }),
    ])
    const x = firstAxis(opt.xAxis)
    expect(x.type).toBe("value")
    expect(x.name).toBe("price")
    // A category axis would carry a `data` array of price labels; a value axis must not.
    expect(x.data).toBeUndefined()
  })

  it("stepArea emits stepped, area-filled line series with [x,y] numeric pairs", () => {
    const opt = buildEchartsOption(chart, [
      resolved({
        columns: depthColumns,
        dataset: depthDataset,
        xColumn: "price",
        type: "stepArea",
        yColumns: ["cum_bid", "cum_ask"],
      }),
    ])
    const series = seriesList(opt.series)
    expect(series).toHaveLength(2)
    for (const s of series) {
      expect(s.type).toBe("line")
      expect(s.step).toBe("end")
      expect(s.areaStyle).toBeDefined()
      expect(s.smooth).toBeUndefined() // stepped curves must not smooth
    }
    // x is carried positionally as [price, value] pairs along the value axis.
    expect(series[0].data).toEqual([
      [100, 5],
      [101, 3],
      [102, null],
      [103, null],
    ])
  })

  it("stepLine is stepped but NOT area-filled", () => {
    const opt = buildEchartsOption(chart, [
      resolved({
        columns: depthColumns,
        dataset: depthDataset,
        xColumn: "price",
        type: "stepLine",
        yColumns: ["cum_bid"],
      }),
    ])
    const s = seriesList(opt.series)[0]
    expect(s.type).toBe("line")
    expect(s.step).toBe("end")
    expect(s.areaStyle).toBeUndefined()
  })

  it("plain line over a numeric x also gets a value axis (was a category axis)", () => {
    const opt = buildEchartsOption(chart, [
      resolved({
        columns: depthColumns,
        dataset: depthDataset,
        xColumn: "price",
        type: "line",
        yColumns: ["cum_bid"],
      }),
    ])
    expect(firstAxis(opt.xAxis).type).toBe("value")
    expect(seriesList(opt.series)[0].step).toBeUndefined()
  })
})

describe("buildEchartsOption — volume bars overlaid on candlesticks", () => {
  const columns = [
    col("ts", "TIMESTAMP"),
    col("open", "DOUBLE"),
    col("high", "DOUBLE"),
    col("low", "DOUBLE"),
    col("close", "DOUBLE"),
    col("volume", "DOUBLE"),
  ]
  const dataset: number[][] = [
    [1000, 10, 12, 9, 11, 500],
    [2000, 11, 13, 10, 12, 700],
  ]

  it("makes the volume bars translucent and lifts candlesticks above them", () => {
    const opt = buildEchartsOption({ xColumn: "ts" }, [
      resolved({
        columns,
        dataset,
        xColumn: "ts",
        type: "candlestick",
        ohlc: { open: "open", high: "high", low: "low", close: "close" },
      }),
      resolved({
        index: 1,
        columns,
        dataset,
        xColumn: "ts",
        type: "bar",
        yColumns: ["volume"],
        axis: "right",
      }),
    ])
    const series = seriesList(opt.series)
    const bar = series.find((s) => s.type === "bar")
    const candle = series.find((s) => s.type === "candlestick")
    expect((bar?.itemStyle as { opacity?: number })?.opacity).toBeLessThan(1)
    expect(candle?.z).toBe(3) // candles render above the translucent bars
  })

  it("leaves a pure bar chart fully opaque (no overlay)", () => {
    const opt = buildEchartsOption({ xColumn: "ts" }, [
      resolved({
        columns,
        dataset,
        xColumn: "ts",
        type: "bar",
        yColumns: ["volume"],
      }),
    ])
    const bar = seriesList(opt.series).find((s) => s.type === "bar")
    expect(bar?.itemStyle).toBeUndefined()
  })

  it("emits an empty candle ('-') when any OHLC component is null", () => {
    const ohlcColumns = [
      col("ts", "TIMESTAMP"),
      col("open", "DOUBLE"),
      col("high", "DOUBLE"),
      col("low", "DOUBLE"),
      col("close", "DOUBLE"),
    ]
    const opt = buildEchartsOption({ xColumn: "ts" }, [
      resolved({
        columns: ohlcColumns,
        dataset: [
          [1000, 10, 12, 9, 11],
          [2000, null, null, null, null],
        ],
        xColumn: "ts",
        type: "candlestick",
        ohlc: { open: "open", high: "high", low: "low", close: "close" },
      }),
    ])
    const candle = seriesList(opt.series).find((s) => s.type === "candlestick")
    // [ts, open, close, low, high]; the empty bucket must stay a gap, not [0,0,0,0].
    expect(candle?.data).toEqual([
      [1000, 10, 11, 9, 12],
      [2000, "-", "-", "-", "-"],
    ])
  })
})

describe("buildEchartsOption — scatter keeps nulls as gaps (no fabricated zeros)", () => {
  it("emits null for a missing x or y instead of plotting a point at 0", () => {
    const opt = buildEchartsOption({ xColumn: "a" }, [
      resolved({
        columns: [col("a", "DOUBLE"), col("b", "DOUBLE")],
        dataset: [
          [1, 100],
          [2, null],
          [null, 300],
        ],
        xColumn: "a",
        type: "scatter",
        yColumns: ["b"],
      }),
    ])
    const s = seriesList(opt.series)[0]
    expect(s.type).toBe("scatter")
    // A null measurement must be a gap, not a real point pinned to 0.
    expect(s.data).toEqual([
      [1, 100],
      [2, null],
      [null, 300],
    ])
  })
})

describe("buildEchartsOption — categorical x preserves duplicate rows", () => {
  const columns = [col("side", "SYMBOL"), col("qty", "LONG")]
  // Non-aggregated rows: "buy" and "sell" each appear twice.
  const dataset: (string | number)[][] = [
    ["buy", 10],
    ["sell", 5],
    ["buy", 20],
    ["sell", 7],
  ]

  it("renders one axis slot and one value per row (no last-write-wins collapse)", () => {
    const opt = buildEchartsOption({ xColumn: "side" }, [
      resolved({
        columns,
        dataset,
        xColumn: "side",
        type: "bar",
        yColumns: ["qty"],
      }),
    ])
    const x = firstAxis(opt.xAxis)
    expect(x.type).toBe("category")
    // All four rows survive — duplicates are kept, not deduped into a Set.
    expect(x.data).toEqual(["buy", "sell", "buy", "sell"])
    expect(seriesList(opt.series)[0].data).toEqual([10, 5, 20, 7])
  })

  it("still dedupes onto a shared category union when overlaying multiple queries", () => {
    const opt = buildEchartsOption({ xColumn: "side" }, [
      resolved({
        columns,
        dataset: [
          ["buy", 10],
          ["sell", 5],
        ],
        xColumn: "side",
        type: "bar",
        yColumns: ["qty"],
      }),
      resolved({
        index: 1,
        columns: [col("side", "SYMBOL"), col("price", "DOUBLE")],
        dataset: [
          ["sell", 200],
          ["buy", 100],
        ],
        xColumn: "side",
        type: "line",
        yColumns: ["price"],
      }),
    ])
    const x = firstAxis(opt.xAxis)
    // Two queries share one axis: union is deduped and each series aligns to it.
    expect(x.data).toEqual(["buy", "sell"])
    const series = seriesList(opt.series)
    expect(series[0].data).toEqual([10, 5])
    expect(series[1].data).toEqual([100, 200])
  })
})

describe("buildEchartsOption — partitioned categorical x aligns to the shared union", () => {
  const columns = [
    col("region", "SYMBOL"),
    col("grp", "SYMBOL"),
    col("qty", "LONG"),
  ]
  // Partition "A" has both regions (north twice → last-write-wins);
  // partition "B" only has north → south must align to null, not shift.
  const dataset: (string | number)[][] = [
    ["north", "A", 10],
    ["south", "A", 20],
    ["north", "B", 30],
    ["north", "A", 99],
  ]

  it("pivots partitions to series and aligns each to the category union (last row wins, missing → null)", () => {
    const opt = buildEchartsOption({ xColumn: "region" }, [
      resolved({
        columns,
        dataset,
        xColumn: "region",
        partitionByColumn: "grp",
        type: "bar",
        yColumns: ["qty"],
      }),
    ])
    const x = firstAxis(opt.xAxis)
    expect(x.type).toBe("category")
    expect(x.data).toEqual(["north", "south"])
    const series = seriesList(opt.series)
    const a = series.find((s) => s.name === "A")
    const b = series.find((s) => s.name === "B")
    // A: north keeps the last row (99, not 10); south present (20).
    expect(a?.data).toEqual([99, 20])
    // B: north present (30); south absent → aligned to null, not collapsed.
    expect(b?.data).toEqual([30, null])
  })
})

describe("buildEchartsOption — step over a temporal x", () => {
  it("keeps a time axis and applies the step to the line series", () => {
    const columns = [col("ts", "TIMESTAMP"), col("state", "DOUBLE")]
    const dataset: (number | null)[][] = [
      [1000, 0],
      [2000, 1],
      [3000, 0],
    ]
    const opt = buildEchartsOption({ xColumn: "ts" }, [
      resolved({
        columns,
        dataset,
        xColumn: "ts",
        type: "stepLine",
        yColumns: ["state"],
      }),
    ])
    expect(firstAxis(opt.xAxis).type).toBe("time")
    const s = seriesList(opt.series)[0]
    expect(s.type).toBe("line")
    expect(s.step).toBe("end")
    expect(s.data).toEqual([
      [1000, 0],
      [2000, 1],
      [3000, 0],
    ])
  })
})

describe("buildEchartsOption — timestamps render in UTC, like the result grid", () => {
  it("marks a temporal x-axis as UTC so labels and tooltips match the grid", () => {
    // Given a designated timestamp plotted against a numeric column
    const columns = [col("ts", "TIMESTAMP"), col("price", "DOUBLE")]
    const dataset: (number | null)[][] = [
      [1704067200000, 42],
      [1704153600000, 43],
    ]

    // When the chart option is built
    const opt = buildEchartsOption({ xColumn: "ts" }, [
      resolved({ columns, dataset, xColumn: "ts", yColumns: ["price"] }),
    ])

    // Then echarts is told to format in UTC rather than the browser's timezone
    expect(firstAxis(opt.xAxis).type).toBe("time")
    expect(opt.useUTC).toBe(true)
  })
})

describe("buildEchartsOption — axis labels", () => {
  it("formats numeric notebook X ticks using the resolved column", () => {
    // Given a notebook line resolved to a numeric X column
    const chart = { xColumn: null }
    const queries = [
      resolved({
        columns: [col("ratio", "DOUBLE"), col("requests", "INT")],
        dataset: [[0.5, 12]],
        xColumn: "ratio",
        yColumns: ["requests"],
      }),
    ]

    // When the X column has a saved percent format
    const plain = buildEchartsOption(chart, queries, { notebook: true })
    const formatted = buildEchartsOption(chart, queries, {
      notebook: true,
      formats: { ratio: { kind: "percent", decimals: 2 } },
    })

    // Then only the display of numeric X ticks changes
    const labels = firstAxis(formatted.xAxis).axisLabel as {
      formatter?: (tick: number) => string
    }
    expect(labels.formatter?.(0.5)).toBe("50.00%")
    expect(firstAxis(plain.xAxis).axisLabel).not.toHaveProperty("formatter")
    expect(formatted.series).toEqual(plain.series)
    expect(formatted.yAxis).toEqual(plain.yAxis)
  })

  it("hides overlapping x-axis labels so a narrow chart thins them instead of colliding", () => {
    // Given a temporal x column with more ticks than a narrow chart can fit
    const columns = [col("ts", "TIMESTAMP"), col("v", "DOUBLE")]
    const dataset = Array.from({ length: 15 }, (_, i) => [i * 120_000, i])
    // When the option builds
    const opt = buildEchartsOption({ xColumn: "ts" }, [
      resolved({
        columns,
        dataset,
        xColumn: "ts",
        type: "bar",
        yColumns: ["v"],
      }),
    ])
    // Then the x-axis label config asks ECharts to hide overlaps
    expect(firstAxis(opt.xAxis).axisLabel).toMatchObject({ hideOverlap: true })
  })
})

describe("buildEchartsOption — independent value axes", () => {
  it.each([false, true])(
    "hides the unused axis and restores its own guide with horizontal=%s",
    (horizontal) => {
      // Given a chart with bounds and a guide on each side
      const chart = {
        xColumn: "label",
        horizontal,
        leftAxis: { min: -10, max: 10 },
        rightAxis: { min: 0, max: 100 },
        references: [
          { type: "line", axis: "left", value: 4 },
          { type: "line", axis: "right", value: 80 },
        ] as const,
      }
      const query = resolved({
        type: "bar",
        axis: "right",
        columns: [col("label", "STRING"), col("value", "DOUBLE")],
        dataset: [["A", 3]],
        xColumn: "label",
        yColumns: ["value"],
      })
      const optionFor = (...queries: ResolvedQuery[]) =>
        buildEchartsOption(
          { ...chart, references: [...chart.references] },
          queries,
        )
      const dim = horizontal ? "xAxis" : "yAxis"
      const indexKey = horizontal ? "xAxisIndex" : "yAxisIndex"

      // When the right axis alone has data, its gridlines and guide are the only ones drawn
      const rightOnly = optionFor(query, {
        ...query,
        index: 1,
        axis: "left",
        yColumns: [],
      })
      expect(rightOnly[dim]).toMatchObject([
        { show: false },
        {
          position: horizontal ? "top" : "right",
          min: 0,
          max: 100,
          splitLine: { show: true },
        },
      ])
      expect(seriesList(rightOnly.series)).toMatchObject([
        { [indexKey]: 1 },
        { [indexKey]: 1, markLine: { data: [{ [dim]: 80 }] } },
      ])

      // Then moving a query left restores the saved left limits and guide
      const both = optionFor(query, { ...query, index: 1, axis: "left" })
      expect(both[dim]).toMatchObject([
        { show: true, min: -10, max: 10 },
        { min: 0, max: 100, splitLine: { show: false } },
      ])
      expect(seriesList(both.series)).toMatchObject([
        { [indexKey]: 1 },
        { [indexKey]: 0 },
        { [indexKey]: 0, markLine: { data: [{ [dim]: 4 }] } },
        { [indexKey]: 1, markLine: { data: [{ [dim]: 80 }] } },
      ])
    },
  )

  it("leaves cleared bounds unset", () => {
    // Given a chart with a right axis whose min/max were cleared
    const columns = [
      col("ts", "TIMESTAMP"),
      col("a", "DOUBLE"),
      col("b", "DOUBLE"),
    ]
    const dataset = [[1000, 1, 100]]
    // When the option builds
    const opt = buildEchartsOption({ xColumn: "ts", rightAxis: {} }, [
      resolved({ columns, dataset, xColumn: "ts", yColumns: ["a"] }),
      resolved({
        index: 1,
        columns,
        dataset,
        xColumn: "ts",
        yColumns: ["b"],
        axis: "right",
      }),
    ])
    // Then the axis fits its data (every draw replaces the whole option)
    const rightAxis = (opt.yAxis as Record<string, unknown>[])[1]
    expect(rightAxis).not.toHaveProperty("min")
    expect(rightAxis).not.toHaveProperty("max")
  })

  it("keeps a one-sided manual range ascending when all values are outside it", () => {
    // Given a minimum greater than the displayed data's maximum
    const option = buildEchartsOption(
      { xColumn: "label", leftAxis: { min: 100 } },
      [
        resolved({
          columns: [col("label", "STRING"), col("v", "DOUBLE")],
          dataset: [["A", 50]],
          xColumn: "label",
          yColumns: ["v"],
        }),
      ],
    )

    // When ECharts calculates the automatic maximum for each data extent
    const axis = firstAxis(option.yAxis)
    const autoMax = axis.max as (data: {
      min: number
      max: number
    }) => number | undefined
    // Then the fixed bound remains and in-range data still uses automatic scaling
    expect(axis.min).toBe(100)
    expect(autoMax({ min: 50, max: 50 })).toBeGreaterThan(100)
    expect(autoMax({ min: 50, max: 120 })).toBeUndefined()
  })
})
