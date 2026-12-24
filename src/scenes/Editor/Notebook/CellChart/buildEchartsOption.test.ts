import { describe, it, expect } from "vitest"
import { SVGRenderer } from "echarts/renderers"
import { darkTheme } from "../../../../theme"
import type { ColumnDefinition } from "../../../../utils/questdb/types"
import {
  buildEchartsOption,
  buildPresetChart,
  type ChartGlobals,
  type ResolvedQuery,
} from "./buildEchartsOption"
import { echarts } from "./echartsSetup"
import { createQuestdbTheme } from "./questdbTheme"

echarts.use([SVGRenderer])

// A server-side ECharts instance with the console's dark chart theme.
const renderChart = () =>
  echarts.init(null, createQuestdbTheme(darkTheme.color), {
    renderer: "svg",
    ssr: true,
    width: 800,
    height: 300,
  })

// The part of ECharts' model (not public API) that holds drawn elements.
type ChartModelAccess = {
  getModel: () => {
    getSeriesByIndex: (index: number) => {
      getData: () => {
        count: () => number
        getItemGraphicEl: (index: number) => unknown
      }
    }
  }
}

// The point symbols the first series draws.
const pointSymbolCount = (chart: ReturnType<typeof renderChart>): number => {
  const data = (chart as unknown as ChartModelAccess)
    .getModel()
    .getSeriesByIndex(0)
    .getData()
  let count = 0
  for (let i = 0; i < data.count(); i++) if (data.getItemGraphicEl(i)) count++
  return count
}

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

it("counts the same identifier-keyed bars as ECharts paints", () => {
  // Given a notebook bar chart with one missing measurement.
  const queries = [
    resolved({
      columns: [col("address", "IPv4"), col("measure", "DOUBLE")],
      dataset: [
        ["192.0.2.1", 2],
        ["192.0.2.2", null],
        ["192.0.2.3", 3],
      ],
      xColumn: "address",
      type: "bar",
      yColumns: ["measure"],
    }),
  ]
  const chart = renderChart()
  try {
    // When the builder runs and ECharts applies the resulting option.
    const { option, marks } = buildPresetChart(
      { xColumn: "address" },
      queries,
      { notebook: true, colors: darkTheme.color },
    )
    chart.setOption(option)

    // Then the missing reading is a gap and the report counts the two bars.
    expect(pointSymbolCount(chart)).toBe(2)
    expect(marks).toMatchObject({ series: 1, points: 2 })
  } finally {
    chart.dispose()
  }
})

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
        dataset: [
          ["B", 16, "ETH"],
          ["C", 20, "BTC"],
        ],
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
      data: [
        { value: 16, pick: { statement: 0, rows: [0], column: 0 } },
        { value: 20, pick: { statement: 0, rows: [1], column: 0 } },
      ],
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

  it("stepArea ends at each series' last value and preserves interior gaps", () => {
    // Given bid and ask at different prices, with a gap within the bid series.
    const dataset = [
      depthDataset[0],
      [100.5, null, null],
      ...depthDataset.slice(1),
    ]

    // When both sides share the same numeric axis.
    const opt = buildEchartsOption(chart, [
      resolved({
        columns: depthColumns,
        dataset,
        xColumn: "price",
        type: "stepArea",
        yColumns: ["cum_bid", "cum_ask"],
      }),
    ])

    // Then both are step areas and neither reaches into the spread.
    const series = seriesList(opt.series)
    expect(series).toHaveLength(2)
    for (const s of series) {
      expect(s.type).toBe("line")
      expect(s.step).toBe("end")
      expect(s.areaStyle).toBeDefined()
      expect(s.smooth).toBeUndefined()
    }
    expect(series.map((s) => s.data)).toEqual([
      [
        [100, 5],
        [100.5, null],
        [101, 3],
      ],
      [
        [102, 4],
        [103, 7],
      ],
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

  it("draws grid lines on the right axis when every series is on it", () => {
    // Given an RSI line put on the right axis for its 0..100 bounds
    const rsiOnRight = resolved({
      columns,
      dataset,
      xColumn: "ts",
      type: "line",
      yColumns: ["close"],
      axis: "right",
    })

    // When
    const opt = buildEchartsOption(
      { xColumn: "ts", rightAxis: { name: "RSI", min: 0, max: 100 } },
      [rsiOnRight],
    )

    // Then
    const [left, right] = opt.yAxis as Array<{
      show?: boolean
      splitLine?: { show?: boolean }
    }>
    expect(left.show).toBe(false)
    expect(right.splitLine?.show).toBe(true)
  })

  it("keeps grid lines on the left axis when it has series", () => {
    // When
    const opt = buildEchartsOption({ xColumn: "ts" }, [
      resolved({
        columns,
        dataset,
        xColumn: "ts",
        type: "line",
        yColumns: ["close"],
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

    // Then
    const [left, right] = opt.yAxis as Array<{
      show?: boolean
      splitLine?: { show?: boolean }
    }>
    expect(left.show).toBe(true)
    expect(right.splitLine?.show).toBe(false)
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

  it("ends the right axis name at the axis line", () => {
    // Given a chart with a series on the right axis
    const columns = [
      col("ts", "TIMESTAMP"),
      col("a", "DOUBLE"),
      col("traded_amount_usd", "DOUBLE"),
    ]
    const dataset = [[1000, 1, 100]]
    // When the option builds
    const opt = buildEchartsOption({ xColumn: "ts" }, [
      resolved({ columns, dataset, xColumn: "ts", yColumns: ["a"] }),
      resolved({
        index: 1,
        columns,
        dataset,
        xColumn: "ts",
        yColumns: ["traded_amount_usd"],
        axis: "right",
      }),
    ])
    // Then the name grows to the left of the axis, away from the chart's
    // top-right corner where the Close results button floats
    const rightAxis = (opt.yAxis as Record<string, unknown>[])[1]
    expect(rightAxis).toHaveProperty("name", "traded_amount_usd")
    expect(rightAxis).toHaveProperty("nameTextStyle.align", "right")
  })
})

describe("buildEchartsOption — sparse line series", () => {
  const columns = [col("ts", "TIMESTAMP"), col("ms", "DOUBLE")]
  const chart: ChartGlobals = { xColumn: "ts" }
  const series = (dataset: (string | number | null)[][], type = "line") =>
    seriesList(
      buildEchartsOption(chart, [
        resolved({
          columns,
          dataset,
          xColumn: "ts",
          type: type as ResolvedQuery["type"],
          yColumns: ["ms"],
        }),
      ]).series,
    )[0]

  // The theme hides symbols, and a line needs two points to draw anything.
  it.each(["line", "area", "stepLine", "stepArea"])(
    "shows the point of a single-value %s series",
    (type) => {
      const single = series([["2026-01-01T00:00:00Z", 184]], type)
      expect(single.showSymbol).toBe(true)
      expect(single.symbol).toBe("circle")
    },
  )

  it("paints valid points separated by a gap when there is no line segment", () => {
    // Given two readings with a missing reading between them.
    const dataset = [
      ["2026-01-01T00:00:00Z", 184],
      ["2026-01-01T01:00:00Z", null],
      ["2026-01-01T02:00:00Z", 248],
    ]
    const rendered = renderChart()
    try {
      // When ECharts applies the chart option.
      const { option, marks } = buildPresetChart(chart, [
        resolved({ columns, dataset, xColumn: "ts", yColumns: ["ms"] }),
      ])
      rendered.setOption(option)

      // Then both readings and the gap are represented in the actual plot.
      expect(pointSymbolCount(rendered)).toBe(2)
      expect(marks.points).toBe(2)
    } finally {
      rendered.dispose()
    }
  })

  // ChartRenderer merges each option into the previous one (notMerge false),
  // so a series that grows past one value must turn its symbols off again
  // instead of leaving the keys out.
  it.each([
    { type: "line", restingSymbol: "circle" },
    { type: "stepLine", restingSymbol: "circle" },
    { type: "area", restingSymbol: "none" },
    { type: "stepArea", restingSymbol: "none" },
  ])(
    "switches the symbols of a $type series as it grows and shrinks",
    ({ type, restingSymbol }) => {
      // Given a series with one point, then a line segment with a gap after it.
      const one = [["2026-01-01T00:00:00Z", 184]]
      const several = [
        ["2026-01-01T00:00:00Z", 184],
        ["2026-01-01T01:00:00Z", 248],
        ["2026-01-01T02:00:00Z", null],
      ]

      // When each is drawn
      const symbols = [one, several, one].map((dataset) => {
        const s = series(dataset, type)
        return { showSymbol: s.showSymbol, symbol: s.symbol }
      })

      // Then only the single value shows its point; otherwise the symbols are
      // hidden as in the theme
      expect(symbols).toEqual([
        { showSymbol: true, symbol: "circle" },
        { showSymbol: false, symbol: restingSymbol },
        { showSymbol: true, symbol: "circle" },
      ])
    },
  )

  it("switches the symbols of each partition series as it grows", () => {
    // Given a partitioned line where host b has one value, then two
    const partitioned = (dataset: (string | number | null)[][]) =>
      seriesList(
        buildEchartsOption(chart, [
          resolved({
            columns: [...columns, col("host", "SYMBOL")],
            dataset,
            xColumn: "ts",
            yColumns: ["ms"],
            partitionByColumn: "host",
          }),
        ]).series,
      ).map((s) => ({
        name: s.name,
        showSymbol: s.showSymbol,
        symbol: s.symbol,
      }))
    const before = partitioned([
      ["2026-01-01T00:00:00Z", 1, "a"],
      ["2026-01-01T01:00:00Z", 2, "a"],
      ["2026-01-01T00:00:00Z", 3, "b"],
    ])

    // When host b grows to two values
    const after = partitioned([
      ["2026-01-01T00:00:00Z", 1, "a"],
      ["2026-01-01T01:00:00Z", 2, "a"],
      ["2026-01-01T00:00:00Z", 3, "b"],
      ["2026-01-01T01:00:00Z", 4, "b"],
    ])

    // Then each series states its symbols, and b's point goes away
    expect(before).toEqual([
      { name: "a", showSymbol: false, symbol: "circle" },
      { name: "b", showSymbol: true, symbol: "circle" },
    ])
    expect(after).toEqual([
      { name: "a", showSymbol: false, symbol: "circle" },
      { name: "b", showSymbol: false, symbol: "circle" },
    ])
  })

  it("draws the same points after a merge as a fresh chart", () => {
    // Given a real ECharts chart with the console theme, updated the way
    // ChartRenderer updates it (setOption with notMerge false)
    const option = (dataset: (string | number | null)[][]) =>
      buildEchartsOption(chart, [
        resolved({ columns, dataset, xColumn: "ts", yColumns: ["ms"] }),
      ])
    const one = [["2026-01-01T00:00:00Z", 184]]
    const three = [
      ["2026-01-01T00:00:00Z", 184],
      ["2026-01-01T01:00:00Z", 200],
      ["2026-01-01T02:00:00Z", 248],
    ]
    const merged = renderChart()

    // When the series grows from one value to three, then back to one
    const drawnPoints: number[] = []
    for (const dataset of [one, three, one]) {
      merged.setOption(option(dataset), { notMerge: false })
      drawnPoints.push(pointSymbolCount(merged))
    }

    // Then it draws the points a fresh chart of each result draws: the single
    // value's point, none for the line, the single point again
    const freshPoints = [one, three, one].map((dataset) => {
      const fresh = renderChart()
      fresh.setOption(option(dataset))
      const count = pointSymbolCount(fresh)
      fresh.dispose()
      return count
    })
    expect(freshPoints).toEqual([1, 0, 1])
    expect(drawnPoints).toEqual(freshPoints)
    merged.dispose()
  })

  it("does not add symbols to bars", () => {
    expect(series([["2026-01-01T00:00:00Z", 1]], "bar").showSymbol).toBe(
      undefined,
    )
  })
})
