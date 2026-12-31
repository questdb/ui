import { describe, it, expect } from "vitest"
import { SVGRenderer } from "echarts/renderers"
import { darkTheme, lightTheme } from "../../../../theme"
import type { ColumnFormat } from "../../../../utils/formats/columnFormat"
import type { ColumnDefinition } from "../../../../utils/questdb/types"
import {
  buildEchartsOption,
  buildPresetChart,
  withZoomDensity,
  type ChartContext,
  type ChartGlobals,
  type ResolvedQuery,
} from "./buildEchartsOption"
import { fitVolumePane } from "./volumePane"
import { echarts } from "./echartsSetup"
import { createQuestdbTheme } from "./questdbTheme"

echarts.use([SVGRenderer])

// A server-side ECharts instance with the console's chart theme.
const renderChart = (colors = darkTheme.color) =>
  echarts.init(null, createQuestdbTheme(colors), {
    renderer: "svg",
    ssr: true,
    width: 800,
    height: 300,
  })

// The part of ECharts' model (not public API) that holds drawn elements.
type ChartModelAccess = {
  getModel: () => {
    getSeriesByIndex: (index: number) => {
      getDataParams: (index: number) => object
      getData: () => {
        count: () => number
        getRawIndex: (index: number) => number
        getItemGraphicEl: (index: number) =>
          | {
              style: { stroke?: string; fill?: string }
              shape: { height: number }
            }
          | undefined
      }
    }
  }
  getViewOfSeriesModel: (series: object) => {
    _polyline: { shape: { points: ArrayLike<number> } }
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

// The level a line series paints at x, or null where it paints nothing.
const paintedLevel = (
  chart: ReturnType<typeof renderChart>,
  name: string,
  x: number,
): number | null => {
  const seriesIndex = seriesList(chart.getOption().series).findIndex(
    (s) => s.name === name,
  )
  const access = chart as unknown as ChartModelAccess
  const { points } = access.getViewOfSeriesModel(
    access.getModel().getSeriesByIndex(seriesIndex),
  )._polyline.shape
  const vertex = (i: number) =>
    chart.convertFromPixel({ seriesIndex }, [points[i], points[i + 1]])
  for (let i = 2; i < points.length; i += 2) {
    const [[x0, y0], [x1, y1]] = [vertex(i - 2), vertex(i)]
    const level = Math.round(y0 * 100) / 100
    if (
      level === Math.round(y1 * 100) / 100 &&
      Math.min(x0, x1) < x &&
      x < Math.max(x0, x1)
    )
      return level
  }
  return null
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

const VIEWPORT = { height: 400 }
const NOTEBOOK = { notebook: true, colors: darkTheme.color }
// The option as a notebook cell draws it: built, then fitted to the cell.
const build = (
  chart: ChartGlobals,
  queries: ResolvedQuery[],
  viewport = VIEWPORT,
  context: ChartContext = {},
) => fitVolumePane(buildEchartsOption(chart, queries, context), viewport)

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
    const opt = build(chart, [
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

  it("spans a numeric x-axis edge to edge for line-family series and hides the boundary labels", () => {
    // Given / When
    const opt = build(chart, [
      resolved({
        columns: depthColumns,
        dataset: depthDataset,
        xColumn: "price",
        type: "stepLine",
        yColumns: ["cum_bid", "cum_ask"],
      }),
    ])
    // Then
    const x = firstAxis(opt.xAxis)
    expect(x.min).toBe("dataMin")
    expect(x.max).toBe("dataMax")
    expect(x.axisLabel).toMatchObject({
      showMinLabel: false,
      showMaxLabel: false,
    })
  })

  it("keeps the rounded padding for scatter over a numeric x and for a single x value", () => {
    // Given
    const scatter = build(chart, [
      resolved({
        columns: depthColumns,
        dataset: depthDataset,
        xColumn: "price",
        type: "scatter",
        yColumns: ["cum_bid"],
      }),
    ])
    const singleX = build(chart, [
      resolved({
        columns: depthColumns,
        dataset: [
          [100, 5, null],
          [100, 3, null],
        ],
        xColumn: "price",
        type: "line",
        yColumns: ["cum_bid"],
      }),
    ])
    // When / Then
    for (const opt of [scatter, singleX]) {
      const x = firstAxis(opt.xAxis)
      expect(x.scale).toBe(true)
      expect(x.min).toBeUndefined()
      expect(x.max).toBeUndefined()
    }
  })

  it("holds the last point of each non-null run for one interval in a step series", () => {
    // Given a bid/ask depth shape: bids end at 102, asks start at 103
    const opt = build(chart, [
      resolved({
        columns: depthColumns,
        dataset: [
          [100, 5, null],
          [101, 3, null],
          [102, 1, null],
          [103, null, 4],
          [104, null, 7],
        ],
        xColumn: "price",
        type: "stepLine",
        yColumns: ["cum_bid", "cum_ask"],
      }),
    ])
    // When
    const [bids, asks] = seriesList(opt.series).map((s) => s.data)
    // Then the bid run gains [103, 1] before its nulls, the ask run gains [105, 7] at the end
    expect(bids).toEqual([
      [100, 5],
      [101, 3],
      [102, 1],
      { value: [103, 1], held: true },
      [103, null],
      [104, null],
    ])
    expect(asks).toEqual([
      [100, null],
      [101, null],
      [102, null],
      [103, 4],
      [104, 7],
      { value: [105, 7], held: true },
    ])
  })

  it("keeps a falling step in row order and holds its end", () => {
    // Given bids ordered by price DESC, whose size adds up from the best bid down
    const bids = resolved({
      columns: [col("price", "DOUBLE"), col("cum_bid", "DOUBLE")],
      dataset: [
        [102, 1],
        [101, 3],
        [100, 6],
      ],
      xColumn: "price",
      type: "stepLine",
      yColumns: ["cum_bid"],
    })
    // When / Then the step ends below the lowest bid, not above the best one
    expect(seriesList(build(chart, [bids]).series)[0].data).toEqual([
      [102, 1],
      [101, 3],
      [100, 6],
      { value: [99, 6], held: true },
    ])
  })

  it.each(["line", "area"] as const)(
    "joins the rows of one %s in their own order, and by x beside others",
    (type) => {
      // Given a round trip, whose rows go east and come back
      const [out, turn, back] = [
        [13.1, 52.4],
        [13.3, 52.5],
        [13.2, 52.6],
      ]
      const track = resolved({
        columns: [col("longitude", "DOUBLE"), col("latitude", "DOUBLE")],
        dataset: [out, turn, back],
        xColumn: "longitude",
        type,
        yColumns: ["latitude"],
      })
      const pathOf = (queries: ResolvedQuery[]) =>
        seriesList(build(chart, queries).series)[0].data
      // When it is drawn alone, and together with another statement
      // Then only the chart of one statement is a path
      expect(pathOf([track])).toEqual([out, turn, back])
      expect(pathOf([track, { ...track, index: 1 }])).toEqual([out, back, turn])
      // And a statement without the columns it draws leaves it one
      const edgeless: ResolvedQuery = { ...track, index: 1, type: "band" }
      expect(pathOf([track, edgeless])).toEqual([out, turn, back])
    },
  )

  const bidRows = [
    [102, 1],
    [101, 3],
    [100, 6],
  ]
  const askRows = [
    [103, 2],
    [104, 5],
    [105, 9],
  ]
  const side = (over: Partial<ResolvedQuery>, cum = "cum") =>
    resolved({
      columns: [col("price", "DOUBLE"), col(cum, "DOUBLE")],
      xColumn: "price",
      type: "stepLine",
      yColumns: [cum],
      ...over,
    })
  const bidLevels = [6, 3, 1, null, null, null, null]
  const askLevels = [null, null, null, null, 2, 5, 9]

  it.each<[string, ResolvedQuery[], Record<"bid" | "ask", (number | null)[]>]>([
    [
      "two statements",
      [
        side({ dataset: bidRows }, "bid"),
        side({ index: 1, dataset: askRows }, "ask"),
      ],
      { bid: bidLevels, ask: askLevels },
    ],
    [
      "one statement with a side column",
      [
        side({
          columns: [
            col("price", "DOUBLE"),
            col("cum", "DOUBLE"),
            col("side", "SYMBOL"),
          ],
          dataset: [
            ...bidRows.map((row) => [...row, "bid"]),
            ...askRows.map((row) => [...row, "ask"]),
          ],
          partitionByColumn: "side",
        }),
      ],
      { bid: bidLevels, ask: askLevels },
    ],
    [
      "one statement with a column for each side",
      [
        side({
          columns: ["price", "bid", "ask"].map((name) => col(name, "DOUBLE")),
          dataset: [
            ...bidRows.map(([price, cum]) => [price, cum, null]),
            ...askRows.map(([price, cum]) => [price, null, cum]),
          ],
          yColumns: ["bid", "ask"],
        }),
      ],
      { bid: bidLevels, ask: askLevels },
    ],
    [
      "one statement ordered by price DESC, with a single bid",
      [
        side({
          columns: ["price", "bid", "ask"].map((name) => col(name, "DOUBLE")),
          dataset: [
            [104, null, 5],
            [103, null, 2],
            [102, 1, null],
          ],
          yColumns: ["bid", "ask"],
        }),
      ],
      {
        bid: [null, null, 1, null, null, null, null],
        ask: [null, null, null, 2, 5, null, null],
      },
    ],
    [
      "step areas, and asks in no order",
      [
        side({ type: "stepArea", dataset: bidRows }, "bid"),
        side(
          {
            index: 1,
            type: "stepArea",
            dataset: [askRows[1], askRows[0], askRows[2]],
          },
          "ask",
        ),
      ],
      {
        bid: [null, 3, 1, null, null, null, null],
        ask: [null, null, null, null, 2, 5, null],
      },
    ],
    [
      "shares of a falling stack with a level missing on one side",
      [
        side({
          type: "stepArea",
          percentStack: true,
          columns: ["price", "bid", "ask"].map((name) => col(name, "DOUBLE")),
          dataset: [
            [102, 1, null],
            [101, 3, 1],
            [100, 6, 6],
          ],
          yColumns: ["bid", "ask"],
        }),
      ],
      // The asks stack on the bids, up to 100.
      {
        bid: [null, 75, 100, null, null, null, null],
        ask: [null, 100, null, null, null, null, null],
      },
    ],
  ])(
    "paints the level each row holds until the next: %s",
    (_name, queries, expected) => {
      const drawn = renderChart()
      try {
        // Given both sides of a book, when ECharts paints them
        drawn.setOption(build(chart, queries))
        // Then the levels between the rows follow the order of the rows
        const at = (name: string) =>
          [99.5, 100.5, 101.5, 102.5, 103.5, 104.5, 105.5].map((price) =>
            paintedLevel(drawn, name, price),
          )
        expect({ bid: at("bid"), ask: at("ask") }).toEqual(expected)
      } finally {
        drawn.dispose()
      }
    },
  )

  it("combines two numeric-x statements and labels a shared series name with each statement", () => {
    // Given bids and asks that both select `size`
    const columns = [col("price", "DOUBLE"), col("size", "DOUBLE")]
    const bids = resolved({
      index: 0,
      columns,
      dataset: [
        [100, 5],
        [101, 3],
      ],
      xColumn: "price",
      type: "stepArea",
      yColumns: ["size"],
    })
    const asks = resolved({
      index: 1,
      columns,
      dataset: [
        [102, 4],
        [103, 7],
      ],
      xColumn: "price",
      type: "stepArea",
      yColumns: ["size"],
    })
    // When
    const series = seriesList(
      build(chart, [bids, asks], VIEWPORT, NOTEBOOK).series,
    )
    // Then the legend names each statement, and each has a colour of its own
    expect(series.map((s) => s.name)).toEqual([
      "size (Query 1)",
      "size (Query 2)",
    ])
    const [bid, ask] = series.map(
      (s) => (s.itemStyle as { color: string }).color,
    )
    expect(bid).not.toBe(ask)
    expect(firstAxis(build(chart, [bids, asks]).xAxis).type).toBe("value")
  })

  it("stepArea ends at each series' last value and preserves interior gaps", () => {
    // Given bid and ask at different prices, with a gap within the bid series.
    const dataset = [
      depthDataset[0],
      [100.5, null, null],
      ...depthDataset.slice(1),
    ]

    // When both sides share the same numeric axis.
    const opt = build(chart, [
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
    const opt = build(chart, [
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
    const opt = build(chart, [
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
    const opt = build({ xColumn: "ts" }, [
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
    const opt = build({ xColumn: "ts" }, [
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

  it("pins and titles the left axis from leftAxis while the right axis autoscales", () => {
    // Given
    const chart: ChartGlobals = {
      xColumn: "ts",
      leftAxis: { name: "Price", min: 0, max: 100 },
    }
    // When
    const opt = build(chart, [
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
    const [left, right] = opt.yAxis as Record<string, unknown>[]
    expect(left).toMatchObject({ name: "Price", min: 0, max: 100 })
    expect(right.min).toBeUndefined()
    expect(right.max).toBeUndefined()
  })

  it("anchors each y-axis title to its own axis so a long title grows over the plot", () => {
    // Given / When
    const opt = build(
      { xColumn: "ts", leftAxis: { name: "Buy share of volume (%)" } },
      [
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
      ],
    )
    // Then
    const [left, right] = opt.yAxis as Record<string, { align?: string }>[]
    expect(left.nameTextStyle.align).toBe("left")
    expect(right.nameTextStyle.align).toBe("right")
  })

  it("keeps the left axis autoscaled when leftAxis is absent", () => {
    // Given / When
    const opt = build({ xColumn: "ts" }, [
      resolved({
        columns,
        dataset,
        xColumn: "ts",
        type: "line",
        yColumns: ["close"],
      }),
    ])
    // Then
    const left = firstAxis(opt.yAxis)
    expect(left.min).toBeUndefined()
    expect(left.max).toBeUndefined()
    expect(left.name).toBeUndefined()
  })

  it("emits an empty candle ('-') when any OHLC component is null", () => {
    const ohlcColumns = [
      col("ts", "TIMESTAMP"),
      col("open", "DOUBLE"),
      col("high", "DOUBLE"),
      col("low", "DOUBLE"),
      col("close", "DOUBLE"),
    ]
    const opt = build({ xColumn: "ts" }, [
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
    const opt = build({ xColumn: "a" }, [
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
    const opt = build({ xColumn: "side" }, [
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
    const opt = build({ xColumn: "side" }, [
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
    const opt = build({ xColumn: "region" }, [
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
    const opt = build({ xColumn: "ts" }, [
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
    const opt = build({ xColumn: "ts" }, [
      resolved({ columns, dataset, xColumn: "ts", yColumns: ["price"] }),
    ])

    // Then echarts is told to format in UTC rather than the browser's timezone
    expect(firstAxis(opt.xAxis).type).toBe("time")
    expect(opt.useUTC).toBe(true)
  })
})

describe("buildEchartsOption — candlestick with a volume sub-pane", () => {
  const columns = [
    col("ts", "TIMESTAMP"),
    col("open", "DOUBLE"),
    col("high", "DOUBLE"),
    col("low", "DOUBLE"),
    col("close", "DOUBLE"),
    col("volume", "DOUBLE"),
  ]
  const dataset: (number | null)[][] = [
    [1000, 10, 12, 9, 11, 500],
    [2000, 11, 13, 10, 9, 700],
    [3000, null, 9, 9, 9, 300],
  ]
  const ohlc = { open: "open", high: "high", low: "low", close: "close" }
  const candle = (over: Partial<ResolvedQuery>) =>
    resolved({
      columns,
      dataset,
      xColumn: "ts",
      type: "candlestick",
      ohlc,
      volume: "volume",
      ...over,
    })
  const records = (v: unknown) => v as Record<string, unknown>[]

  it("stacks a second pane with shared margins and a right-hand volume axis", () => {
    // Given / When
    const opt = build({ xColumn: "ts" }, [candle({})])
    // Then
    const [price, volume] = records(opt.grid)
    expect(price.left).toBe(volume.left)
    expect(price.right).toBe(volume.right)
    // A fifth of the plot area: (400 - 40 top - 78 bottom - 5 gap) * 0.2
    expect(volume.height).toBe(55)
    // Tick labels and the axis title sit under the volume pane, above the legend
    expect(volume.bottom).toBe(56 + 22)
    expect(price.bottom).toBe(56 + 22 + 55 + 5)
    const [xPrice, xVolume] = records(opt.xAxis)
    expect(xPrice).toMatchObject({
      axisLabel: { show: false },
      axisLine: { show: false },
      axisTick: { show: false },
    })
    expect(xVolume.gridIndex).toBe(1)
    expect(records(opt.yAxis)).toHaveLength(2)
    const volumeAxis = records(opt.yAxis)[1]
    expect(volumeAxis).toMatchObject({ gridIndex: 1, position: "right" })
    expect(volumeAxis.max).toBeCloseTo(740)
    expect(volumeAxis.axisLabel).toMatchObject({
      showMinLabel: false,
      showMaxLabel: false,
    })
  })

  it("lifts the floor under a steady band and ignores the bucket still filling", () => {
    // Given twenty 15-minute buckets near 4.1B and one partial bucket at 852M
    const rows = Array.from({ length: 20 }, (_, i) => [
      i * 1000,
      1.33,
      1.34,
      1.32,
      1.335,
      4_100_000_000 + i * 5_000_000,
    ])
    rows.push([20_000, 1.33, 1.34, 1.32, 1.335, 852_539_807])
    // When
    const opt = build({ xColumn: "ts" }, [candle({ dataset: rows })])
    const axis = records(opt.yAxis)[1] as { min: number; max: number }
    // Then the band fills the pane and the partial bucket falls below the floor
    expect(axis.min).toBeGreaterThan(4_000_000_000)
    expect(axis.min).toBeLessThan(4_100_000_000)
    expect(axis.max).toBeCloseTo(4_204_500_000)
    // and the smallest full bucket keeps a visible height, not a hairline
    const smallestFull = 4_100_000_000
    expect((smallestFull - axis.min) / (axis.max - axis.min)).toBeGreaterThan(
      0.05,
    )
  })

  it("keeps a full bucket just under the pack and cuts only the bucket still filling", () => {
    // Given a steady pack, one genuine low bucket 0.6% under it, one partial
    const pack = Array.from({ length: 20 }, (_, i) => [
      i * 1000,
      1.14,
      1.15,
      1.13,
      1.145,
      4_110_000_000 + i * 6_000_000,
    ])
    const lowFullBucket = 4_085_000_000
    const partialBucket = 3_575_000_000
    const rows = [
      ...pack,
      [20_000, 1.14, 1.15, 1.13, 1.145, lowFullBucket],
      [21_000, 1.14, 1.15, 1.13, 1.145, partialBucket],
    ]
    // When
    const opt = build({ xColumn: "ts" }, [candle({ dataset: rows })])
    const axis = records(opt.yAxis)[1] as { min: number; max: number }
    // Then
    expect(axis.min).toBeLessThan(lowFullBucket)
    expect(axis.min).toBeGreaterThan(partialBucket)
    expect((lowFullBucket - axis.min) / (axis.max - axis.min)).toBeGreaterThan(
      0.05,
    )
  })

  it("draws a bucket under the floor as a stub at the floor and keeps its true volume", () => {
    // Given a steady pack and one partial bucket far below it
    const rows = Array.from({ length: 20 }, (_, i) => [
      i * 1000,
      1.14,
      1.15,
      1.13,
      1.145,
      4_100_000_000 + i * 5_000_000,
    ])
    rows.push([20_000, 1.14, 1.15, 1.13, 1.145, 852_539_807])
    // When
    const opt = build({ xColumn: "ts" }, [candle({ dataset: rows })])
    const axis = records(opt.yAxis)[1] as { min: number }
    const bars = seriesList(opt.series).find((s) => s.type === "bar")
    const partial = (bars?.data as (number | null)[][])[20]
    // Then
    expect(bars?.barMinHeight).toBe(1)
    expect(partial[1]).toBe(axis.min)
    expect(partial[3]).toBe(852_539_807)
  })

  it("shows a volume drop even when all the other buckets are equal", () => {
    // Given five full buckets followed by a full or still-filling one
    const height = (last: number) => {
      const rows = [100, 100, 100, 100, 100, last].map((v, i) => [
        i,
        1,
        2,
        0,
        2,
        v,
      ])
      const opt = build({ xColumn: "ts" }, [candle({ dataset: rows })])
      const { min, max } = records(opt.yAxis)[1] as { min: number; max: number }
      const bars = seriesList(opt.series)[1].data as number[][]
      return (bars[5][1] - min) / (max - min)
    }
    // When comparing the plotted heights, not the tooltip readings
    const flat = height(100)
    const low = height(10)
    // Then the final bar is a tenth as tall as the full one
    expect(flat).toBeGreaterThan(0)
    expect(low).toBeCloseTo(flat / 10)
  })

  // The range is worked out by hand: a tenth of the span is added past each end
  // but never past zero from above. A stub is a bar one pixel high.
  it.each([
    { name: "all positive", volumes: [500, 700, 300], range: [260, 740] },
    {
      name: "a low outlier",
      volumes: [100, 102, 104, 106, 108, 10],
      range: [99.2, 108.8],
      stubs: [5],
    },
    { name: "a flat pack", volumes: [100, 100, 100], range: [0, 110] },
    {
      name: "a flat pack with a low outlier",
      volumes: [100, 100, 100, 100, 100, 10],
      range: [0, 110],
    },
    { name: "all zero", volumes: [0, 0], range: [0, 1], stubs: [0, 1] },
    { name: "all negative", volumes: [-1, -2, -3], range: [-3.3, 0.3] },
    {
      name: "mixed signs",
      volumes: [500, -400, 0, 300],
      range: [-490, 590],
      stubs: [2],
    },
    { name: "one bar", volumes: [100], range: [0, 110] },
    { name: "no bars", volumes: [null, null], range: null },
  ])(
    "draws every bar as long as its reading: $name",
    ({ volumes, range, stubs = [] as number[] }) => {
      // Given one candle per volume
      const rows = volumes.map((v, i) => [(i + 1) * 1000, 10, 12, 9, 11, v])
      const opt = build(
        { xColumn: "ts" },
        [candle({ dataset: rows })],
        VIEWPORT,
        NOTEBOOK,
      )
      const chart = renderChart()
      const seriesModel = (index: number) =>
        (chart as unknown as ChartModelAccess)
          .getModel()
          .getSeriesByIndex(index)
      // The painted lengths in pixels: up is positive, down is negative.
      const lengths = () => {
        if (seriesList(opt.series).length < 2) return []
        const bars = seriesModel(1).getData()
        return Array.from(
          { length: bars.count() },
          (_, i) => -(bars.getItemGraphicEl(i)?.shape.height ?? NaN),
        )
      }
      const rounded = (values: number[]) =>
        values.map((v) => Number(v.toFixed(6)))
      try {
        // When ECharts paints them
        chart.setOption({
          ...withZoomDensity(opt, { slider: true, wheel: true }),
          animation: false,
        })
        // Then each bar runs from zero, or from the lifted floor, to its reading
        const [min, max] = range ?? [0, 0]
        const height = Number(records(opt.grid)[1]?.height)
        const expected = range
          ? volumes.map((v, i) =>
              stubs.includes(i)
                ? 1
                : ((Number(v) - Math.max(0, min)) / (max - min)) * height,
            )
          : []
        expect(rounded(lengths())).toEqual(rounded(expected))

        // And the tooltip keeps the reading, a stub's too
        const { formatter } = opt.tooltip as {
          formatter: (p: unknown) => string
        }
        expected.forEach((_, dataIndex) => {
          const html = formatter(
            [0, 1].map((i) => ({
              ...seriesModel(i).getDataParams(dataIndex),
              axisValueLabel: "",
            })),
          )
          expect(html).toContain(`volume <b>${volumes[dataIndex]}</b>`)
        })

        // And zooming to the last bar does not change its length
        chart.dispatchAction({
          type: "dataZoom",
          startValue: rows.length * 1000 - 500,
          endValue: rows.length * 1000,
        })
        expect(rounded(lengths())).toEqual(rounded(expected.slice(-1)))
      } finally {
        chart.dispose()
      }
    },
  )

  it("keeps a genuine quiet bucket in a very tight pack", () => {
    // Given a full day of 15-minute buckets whose middle half spans 1% of the
    // level, and one bucket 2.5% under the pack
    const rows = Array.from({ length: 95 }, (_, i) => [
      i * 1000,
      1.14,
      1.15,
      1.13,
      1.145,
      4_130_000_000 + (i % 10) * 4_000_000,
    ])
    const quietBucket = 4_045_000_000
    rows.push([95_000, 1.14, 1.15, 1.13, 1.145, quietBucket])
    // When
    const opt = build({ xColumn: "ts" }, [candle({ dataset: rows })])
    const axis = records(opt.yAxis)[1] as { min: number; max: number }
    const bars = seriesList(opt.series).find((s) => s.type === "bar")
    const drawn = (bars?.data as number[][])[95][1]
    // Then it is drawn at its own height, not clamped to the floor
    expect(drawn).toBe(quietBucket)
    expect(axis.min).toBeLessThan(quietBucket)
    expect((quietBucket - axis.min) / (axis.max - axis.min)).toBeGreaterThan(
      0.05,
    )
  })

  it("keeps a zero floor for spiky volume", () => {
    // Given
    const rows = [1_000_000, 5_000_000, 20_000_000, 100_000_000].map((v, i) => [
      i * 1000,
      1,
      2,
      0.5,
      1.5,
      v,
    ])
    // When
    const opt = build({ xColumn: "ts" }, [candle({ dataset: rows })])
    // Then
    expect((records(opt.yAxis)[1] as { min: number }).min).toBe(0)
  })

  it("scales the volume pane with the cell and never drops under its floor", () => {
    // Given / When
    const tall = records(
      build({ xColumn: "ts" }, [candle({})], { height: 900 }).grid,
    )
    const small = records(
      build({ xColumn: "ts" }, [candle({})], { height: 200 }).grid,
    )
    const unmeasured = records(
      build({ xColumn: "ts" }, [candle({})], { height: 0 }).grid,
    )
    // Then
    expect(tall[1].height).toBe(155)
    expect(small[1].height).toBe(48)
    expect(unmeasured[1].height).toBe(48)
  })

  it("colours each bar by its candle direction through a hidden visual map", () => {
    // Given / When
    const opt = build({ xColumn: "ts" }, [candle({})], VIEWPORT, {
      colors: darkTheme.color,
    })
    const bars = seriesList(opt.series).find((s) => s.type === "bar")
    // Then: up, down, and unknown direction as a third value per row
    expect(bars).toMatchObject({
      id: "volume-0",
      name: "volume",
      xAxisIndex: 1,
      yAxisIndex: 1,
    })
    expect(bars?.data).toEqual([
      [1000, 500, 1, 500],
      [2000, 700, -1, 700],
      [3000, 300, 0, 300],
    ])
    expect((bars?.itemStyle as { opacity: number }).opacity).toBe(0.7)
    expect(opt.visualMap).toMatchObject([
      {
        show: false,
        dimension: 2,
        seriesIndex: [1],
        pieces: [
          { value: 1, color: darkTheme.color.chartUp },
          { value: -1, color: darkTheme.color.chartDown },
          { value: 0, color: darkTheme.color.contentSecondary },
        ],
      },
    ])
  })

  it.each([darkTheme, lightTheme])(
    "colours tied candles and volume by the previous close across zoom and reset ($mode)",
    ({ color }) => {
      // Given ordinary ties and a one-unit LONG drop that plots as a tie
      const previous = "9007199254760992"
      const open = "9007199254740993"
      const close = "9007199254740992"
      const rows = [
        [1000, 10, 10, 10, 10, 100],
        [2000, 9, 9, 9, 9, 100],
        [3000, 9, 9, 9, 9, 100],
        [4000, 10, previous, 10, previous, 100],
        [5000, open, open, close, close, 100],
      ]
      // When both panes are built in statement order
      const query = candle({
        columns: columns.map((c, i) => (i ? col(c.name, "LONG") : c)),
        dataset: rows,
      })
      const opt = build({ xColumn: "ts" }, [query], VIEWPORT, {
        notebook: true,
        colors: color,
      })
      // Then only the first tie defaults up; later ties below the last close fall
      const bars = seriesList(opt.series)[1].data as number[][]
      expect(bars.map((bar) => bar[2])).toEqual([1, -1, 1, 1, -1])

      const chart = renderChart(color)
      const checkPair = (inside: number, row: number, expected: string) => {
        const model = (chart as unknown as ChartModelAccess).getModel()
        const [prices, volumes] = [0, 1].map((i) =>
          model.getSeriesByIndex(i).getData(),
        )
        expect(prices.getRawIndex(inside)).toBe(row)
        expect(volumes.getRawIndex(inside)).toBe(row)
        expect(prices.getItemGraphicEl(inside)?.style.stroke).toBe(expected)
        expect(volumes.getItemGraphicEl(inside)?.style.fill).toBe(expected)
      }
      try {
        chart.setOption({
          ...withZoomDensity(opt, { slider: true, wheel: true }),
          animation: false,
        })
        checkPair(0, 0, color.chartUp)
        for (const row of [1, 4]) {
          // When zoom hides the predecessor of the first visible candle
          checkPair(row, row, color.chartDown)
          chart.dispatchAction({
            type: "dataZoom",
            dataZoomIndex: 1,
            startValue: Number(rows[row][0]) - 500,
            endValue: 5000,
          })
          // Then the rendered pair still agrees, including after reset
          checkPair(0, row, color.chartDown)
          chart.dispatchAction({ type: "dataZoom", start: 0, end: 100 })
          checkPair(row, row, color.chartDown)
        }
      } finally {
        chart.dispose()
      }
    },
  )

  it("preserves prior close across null OHLC rows when colouring tied candles and volume", () => {
    // Given a leading null OHLC row and full/partial null OHLC gaps before tied candles
    const rows = [
      [1000, null, null, null, null, 100],
      [2000, 10, 10, 10, 10, 100],
      [3000, 10, 12, 9, 11, 100],
      [4000, null, null, null, null, 100],
      [5000, 15, 15, 15, 15, 100],
      [6000, null, 16, 14, 15, 100],
      [7000, 9, 9, 9, 9, 100],
    ]
    const color = darkTheme.color

    // When both panes are built and painted by ECharts
    const opt = build(
      { xColumn: "ts" },
      [candle({ dataset: rows })],
      VIEWPORT,
      { notebook: true, colors: color },
    )
    const bars = seriesList(opt.series)[1].data as number[][]
    expect(bars.map((bar) => bar[2])).toEqual([0, 1, 1, 0, 1, 0, -1])

    const chart = renderChart(color)
    const checkPair = (inside: number, row: number, expected: string) => {
      const model = (chart as unknown as ChartModelAccess).getModel()
      const [prices, volumes] = [0, 1].map((i) =>
        model.getSeriesByIndex(i).getData(),
      )
      expect(prices.getRawIndex(inside)).toBe(row)
      expect(volumes.getRawIndex(inside)).toBe(row)
      expect(prices.getItemGraphicEl(inside)?.style.stroke).toBe(expected)
      expect(volumes.getItemGraphicEl(inside)?.style.fill).toBe(expected)
    }
    try {
      chart.setOption({
        ...withZoomDensity(opt, { slider: true, wheel: true }),
        animation: false,
      })

      // Then ties after null rows follow the last finite close, even when zoomed past the nulls
      checkPair(1, 1, color.chartUp)
      checkPair(4, 4, color.chartUp)
      checkPair(6, 6, color.chartDown)

      chart.dispatchAction({
        type: "dataZoom",
        dataZoomIndex: 1,
        startValue: 4600,
        endValue: 7000,
      })
      checkPair(0, 4, color.chartUp)
      checkPair(2, 6, color.chartDown)
    } finally {
      chart.dispose()
    }
  })

  it("links the two panes and zooms both x-axes together", () => {
    // Given enough rows for the zoom slider
    const rows = Array.from({ length: 250 }, (_, i) => [
      i * 1000,
      10,
      12,
      9,
      11,
      100,
    ])
    // When the renderer adds the zoom controls with the slider shown
    const opt = build({ xColumn: "ts" }, [candle({ dataset: rows })])
    const zoomed = withZoomDensity(opt, { slider: true, wheel: true })
    // Then
    expect(opt.axisPointer).toEqual({ link: [{ xAxisIndex: "all" }] })
    for (const axis of records(opt.xAxis)) {
      expect(axis.axisPointer).toEqual({ label: { show: false } })
    }
    const zooms = records(zoomed.dataZoom)
    expect(zooms).toHaveLength(2)
    for (const zoom of zooms) {
      expect(zoom.xAxisIndex).toEqual([0, 1])
    }
    // And both panes lift by the slider's space, keeping the volume height
    const before = records(opt.grid)
    const after = records(zoomed.grid)
    expect(after).toHaveLength(2)
    const lift = (after[1].bottom as number) - (before[1].bottom as number)
    expect(lift).toBeGreaterThan(0)
    expect((after[0].bottom as number) - (before[0].bottom as number)).toBe(
      lift,
    )
    expect(after[1].height).toBe(before[1].height)
  })

  // Two hours of rows, one every so many minutes
  const every = (minutes: number) =>
    Array.from({ length: 120 / minutes + 1 }, (_, i) => [
      i * minutes * 60_000,
      ...[10, 12, 9, 11, 100],
    ])
  it.each<[string, number, Partial<ResolvedQuery>, number, string?]>([
    ["hourly bars", 5, { type: "bar", dataset: every(60) }, 30],
    ["a single bar", 5, { type: "bar", dataset: [every(60)[0]] }, 48],
    ["finer candles", 60, { dataset: every(5) }, 30],
    [
      "a single bar, once the legend hides the others",
      5,
      {
        type: "bar",
        partitionByColumn: "volume",
        dataset: [...every(5), [...every(60)[1].slice(0, -1), 200]],
      },
      48,
      "100",
    ],
  ])(
    "leaves the same room beside the candles and their volume: %s",
    (_name, minutes, other, room, hidden) => {
      // Given candles with volume, and a statement of another interval
      const opt = build({ xColumn: "ts" }, [
        candle({ dataset: every(minutes) }),
        candle({ index: 1, volume: undefined, yColumns: ["close"], ...other }),
      ])
      const chart = renderChart()
      // The minutes at both ends of each pane
      const ends = () =>
        records(opt.grid).map(({ left, right }, xAxisIndex) =>
          [Number(left), 800 - Number(right)].map((x) =>
            Math.round(chart.convertFromPixel({ xAxisIndex }, x) / 60_000),
          ),
        )
      try {
        // When ECharts paints them
        chart.setOption(withZoomDensity(opt, { slider: true, wheel: true }))
        if (hidden)
          chart.dispatchAction({ type: "legendUnSelect", name: hidden })
        // Then half of the widest bar or candle fits at both ends of both panes
        expect(ends()).toEqual([
          [-room, 120 + room],
          [-room, 120 + room],
        ])
        // And a zoom to the last hour leaves it at the end of the data
        chart.dispatchAction({ type: "dataZoom", start: 50, end: 100 })
        const [price, volume] = ends()
        expect(price).toEqual(volume)
        expect(price[0]).toBe(60)
        expect(price[1]).toBeGreaterThan(120)
      } finally {
        chart.dispose()
      }
    },
  )

  it("places the volume axis after an existing right axis and prints compact labels", () => {
    // Given
    const rsi = resolved({
      index: 1,
      columns,
      dataset,
      xColumn: "ts",
      type: "line",
      yColumns: ["close"],
      axis: "right",
    })
    // When
    const opt = build({ xColumn: "ts" }, [candle({}), rsi])
    // Then
    const yAxes = records(opt.yAxis)
    expect(yAxes).toHaveLength(3)
    const bars = seriesList(opt.series).find((s) => s.type === "bar")
    expect(bars?.yAxisIndex).toBe(2)
    const format = (yAxes[2].axisLabel as { formatter: (v: number) => string })
      .formatter
    expect([950, 1500, 2_000_000, 3_500_000_000].map(format)).toEqual([
      "950",
      "1.5k",
      "2M",
      "3.5B",
    ])
  })

  // The ticks are worked out by hand: the step is the 1, 2, 3 or 5 times a power
  // of ten next to half the range, and the pane hides the two ends of the range.
  type VolumeTicks = { volumes: number[]; ticks: [string, number][] }
  const steady: VolumeTicks = {
    volumes: Array.from({ length: 20 }, (_, i) => 4.1e9 + i * 5e6),
    ticks: [
      ["4.1B", 4.1e9],
      ["4.15B", 4.15e9],
      ["4.2B", 4.2e9],
    ],
  }
  it.each<VolumeTicks & { name: string; format?: ColumnFormat }>([
    { name: "a steady pack", ...steady },
    {
      name: "a steady pack with a color",
      ...steady,
      format: { kind: "number", baseTone: "red" },
    },
    {
      name: "a steady pack in compact dollars",
      ...steady,
      format: { kind: "number", compact: true, prefix: "$" },
    },
    {
      name: "a quiet pair",
      volumes: Array.from({ length: 20 }, (_, i) => 0.02 + i * 0.0035),
      ticks: [
        ["0.03", 0.03],
        ["0.06", 0.06],
        ["0.09", 0.09],
      ],
    },
    {
      name: "both sides of a unit",
      volumes: [980_000, 990_000, 1_000_000, 1_020_000],
      ticks: [
        ["980k", 980_000],
        ["1M", 1_000_000],
        ["1.02M", 1_020_000],
      ],
    },
    {
      name: "negative volumes",
      volumes: [-3.5e9, -1e9, -2e9],
      ticks: [
        ["-2B", -2e9],
        ["0", 0],
      ],
    },
    { name: "tiny volumes", volumes: [1.5e-7, 9e-7], ticks: [["5e-7", 5e-7]] },
    {
      name: "huge volumes",
      volumes: [4e21, 5.5e21, 7e21],
      ticks: [
        ["4e21", 4e21],
        ["6e21", 6e21],
      ],
    },
    {
      name: "a step whose label has no room",
      volumes: [1_000_001, 1_000_003],
      ticks: [],
    },
    {
      name: "a step whose label has no room, with a price format",
      volumes: [1_000_001, 1_000_003],
      ticks: [],
      format: { kind: "price", decimals: 2 },
    },
  ])(
    "labels each tick of the volume axis with its value: $name",
    ({ volumes, ticks, format }) => {
      // Given one candle per volume, and a format that the axis does not take
      const rows = volumes.map((v, i) => [(i + 1) * 1000, 10, 12, 9, 11, v])
      const opt = build(
        { xColumn: "ts" },
        [candle({ dataset: rows })],
        VIEWPORT,
        { ...NOTEBOOK, ...(format && { formats: { volume: format } }) },
      )
      const chart = renderChart()
      try {
        // When ECharts paints them
        chart.setOption({ ...opt, animation: false })
        const plotEnd = 800 - Number(records(opt.grid)[1].right)
        const painted = Array.from(
          chart
            .renderToSVGString()
            .matchAll(/translate\(([\d.]+) ([\d.]+)\)[^>]*>([^<]*)<\/text>/g),
          ([, x, y, text]) => ({ x: Number(x), y: Number(y), text }),
        ).filter(({ x }) => x > plotEnd)
        // Then every label stands at the height of the value it reads
        expect(painted.map(({ text, y }) => [text, Math.round(y)])).toEqual(
          ticks.map(([label, value]) => [
            label,
            Math.round(chart.convertToPixel({ yAxisIndex: 1 }, value)),
          ]),
        )
      } finally {
        chart.dispose()
      }
    },
  )

  it("writes one OHLCV block for both panes", () => {
    // Given a chart whose volume column has a format and a name with markup
    const volume = "<i>volume</i>"
    const opt = build(
      { xColumn: "ts" },
      [
        candle({
          columns: [...columns.slice(0, 5), col(volume, "DOUBLE")],
          volume,
        }),
      ],
      VIEWPORT,
      {
        ...NOTEBOOK,
        formats: { [volume]: { kind: "number", suffix: " lots" } },
      },
    )
    const formatter = (opt.tooltip as { formatter: (p: unknown) => string })
      .formatter
    const at = "2026-09-19 05:00:00"
    const series = seriesList(opt.series)
    // When the pointer is over the second candle, as ECharts reports it
    const html = formatter(
      series.map((s, seriesIndex) => ({
        seriesIndex,
        dataIndex: 1,
        seriesName: s.name,
        marker: "<m/>",
        axisValueLabel: at,
        data: (s.data as unknown[])[1],
        value: (s.data as unknown[][])[1],
      })),
    )
    // Then: one header, one marker, the formatted volume under an OHLCV title
    expect(html.split(at)).toHaveLength(2)
    expect(html.split("<m/>")).toHaveLength(2)
    expect(html).toContain("OHLCV")
    expect(html).toContain("open <b>11</b>")
    expect(html).toContain("&lt;i&gt;volume&lt;/i&gt; <b>700 lots</b>")
    expect(html).not.toContain("<i>")
  })

  it("keeps a single pane without a volume column and on a categorical x", () => {
    // Given / When
    const noVolume = build({ xColumn: "ts" }, [candle({ volume: undefined })])
    const categorical = build({ xColumn: "sym" }, [
      candle({
        columns: [col("sym", "SYMBOL"), ...columns.slice(1)],
        dataset: [["EURUSD", 10, 12, 9, 11, 500]],
        xColumn: "sym",
      }),
    ])
    // Then
    expect(Array.isArray(noVolume.grid)).toBe(false)
    expect(noVolume.visualMap).toEqual([])
    expect(Array.isArray(categorical.grid)).toBe(false)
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
    const opt = build({ xColumn: "ts" }, [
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
    const opt = build({ xColumn: "ts", rightAxis: {} }, [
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
