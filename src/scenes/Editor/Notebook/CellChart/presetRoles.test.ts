import { describe, expect, it, vi } from "vitest"
import type { ColumnDefinition } from "../../../../utils/questdb/types"
import {
  buildEchartsOption,
  spanLabel,
  timeCategoryLabels,
  withZoomDensity,
  type ResolvedQuery,
} from "./buildEchartsOption"
import {
  areaRangeRenderItem,
  barRangeRenderItem,
  footprintRenderItem,
  echarts,
} from "./echartsSetup"
import { chartZoomDensity } from "./chartDensity"
import {
  availableChartTypes,
  groupColumns,
  guessRoleColumns,
} from "./inferChartConfig"
import {
  drawProblems,
  resolveDraw,
  resolveRoles,
} from "../DrawCanvas/drawCanvasUtils"
import { interactionEvents } from "../interactions/chartInteractions"
import { presetDraw } from "../DrawCanvas/presetOutcome"
import { maxOf, minOf } from "../../../../utils/values"

const col = (name: string, type: string): ColumnDefinition => ({ name, type })

const query = (over: Partial<ResolvedQuery>): ResolvedQuery => ({
  index: 0,
  columns: [],
  dataset: [],
  xColumn: null,
  type: "line",
  yColumns: [],
  axis: "left",
  ...over,
})

const seriesOf = (option: unknown) =>
  (option as { series: Record<string, unknown>[] }).series

// What a click on a data item of the query's chart writes, bound to `column`.
const clickWrites = (
  q: ResolvedQuery,
  column: string | undefined,
  data: unknown,
) => {
  const written: Record<string, string>[] = []
  interactionEvents(
    { click: { variable: "v", column } },
    (values) => written.push(values),
    () => [{ columns: q.columns, rows: q.dataset }],
  ).click({ componentType: "series", data }, {} as never)
  return written[0]?.v
}

it("reports the SQL indexes producing preset series, ignoring guide-only statements", () => {
  // Given an overlay with two plotted queries and a query-backed guide.
  const cols = [col("ts", "TIMESTAMP"), col("value", "DOUBLE")]
  const data = [["2026-05-02T00:00:00Z", 8]]
  const chart = {
    xColumn: "ts",
    queries: [
      { type: "line", yColumns: ["value"] },
      { type: "line", yColumns: ["value"] },
    ],
    references: [
      { type: "line", axis: "x", kind: "time", source: 2, value: "ts" },
    ],
  } as const
  const configured = {
    ...chart,
    queries: chart.queries.map((q) => ({ ...q, yColumns: [...q.yColumns] })),
    references: [...chart.references],
  }
  const queries = ["a", "b", "guide"]
  const results = queries.map((query, statementIndex) => ({
    type: "dql" as const,
    columns: cols,
    dataset: data,
    query,
    count: 1,
    statementIndex,
  }))
  const plotted: number[] = []
  // When the renderer config is built for the combined chart.
  presetDraw({
    results,
    statementErrors: undefined,
    resolution: resolveDraw(queries, results, configured),
    config: configured,
    formats: {},
    context: { onPlottedQuery: (index) => plotted.push(index) },
  })
  // Then the guide is excluded from the chart's result freshness.
  expect(plotted).toEqual([0, 1])
})

it.each([
  { highs: [12, 13, 14], volumes: [500, 700, 300], series: 2, points: 6 },
  { highs: [12, 13, 14], volumes: [500, null, 300], series: 2, points: 5 },
  { highs: [12, 13, null], volumes: [500, null, 0], series: 2, points: 4 },
  { highs: [12, 13, 14], volumes: [null, null, null], series: 1, points: 3 },
  { highs: [null, null, null], volumes: [500, 700, 300], series: 1, points: 3 },
])(
  "reports candles and volume bars independently for highs $highs and volumes $volumes",
  ({ highs, volumes, series, points }) => {
    // Given an inferred OHLCV chart with independently missing readings
    const result = {
      type: "dql" as const,
      query: "SELECT ts, open, high, low, close, volume FROM candles",
      columns: ["ts", "open", "high", "low", "close", "volume"].map((name, i) =>
        col(name, i === 0 ? "TIMESTAMP" : "DOUBLE"),
      ),
      dataset: highs.map((high, i) => [
        1000 * (i + 1),
        10,
        high,
        9,
        11,
        volumes[i],
      ]),
      count: highs.length,
    }
    const plotted: number[] = []
    // When building the notebook draw report
    const { outcome } = presetDraw({
      results: [result],
      statementErrors: undefined,
      resolution: resolveDraw([result.query], [result], undefined),
      config: undefined,
      formats: {},
      context: { onPlottedQuery: (index) => plotted.push(index) },
    })
    // Then each nonempty series contributes its marks, but only one SQL result
    expect(outcome.drawn).toEqual({ series, points, events: 0 })
    expect(plotted).toEqual([0])
  },
)

describe("preset chart interactions", () => {
  it("keeps the unplotted bound field on each numeric range bar", () => {
    const bars = query({
      type: "rangeBar",
      xColumn: "market",
      roles: { start: "low", end: "high" },
      columns: [
        col("market", "SYMBOL"),
        col("low", "INT"),
        col("high", "INT"),
        col("code", "SYMBOL"),
      ],
      dataset: [["London", 5, 10, "LON"]],
    })
    const option = buildEchartsOption({ xColumn: "market" }, [bars], {
      clickEnabled: true,
    })
    const data = (seriesOf(option)[0].data as unknown[])[0]
    expect(data).toEqual({
      value: ["London", 5, 10],
      pick: { statement: 0, rows: [0], column: 0 },
    })
    expect(clickWrites(bars, "code", data)).toBe("'LON'")
    expect(clickWrites(bars, undefined, data)).toBe("'London'")
  })
  it("retains the raw bound field without changing a candle's OHLC tuple", () => {
    const ts = "2026-01-01T12:00:00.000000Z"
    const option = buildEchartsOption(
      { xColumn: "ts" },
      [
        query({
          type: "candlestick",
          xColumn: "ts",
          yColumns: [],
          columns: [
            col("ts", "TIMESTAMP"),
            col("o", "DOUBLE"),
            col("c", "DOUBLE"),
            col("l", "DOUBLE"),
            col("h", "DOUBLE"),
            col("venue", "SYMBOL"),
          ],
          dataset: [[ts, 10, 12, 9, 13, "London"]],
          ohlc: { open: "o", close: "c", low: "l", high: "h" },
        }),
      ],
      { clickEnabled: true },
    )
    expect(seriesOf(option)[0].data).toEqual([
      {
        value: [ts, 10, 12, 9, 13],
        pick: { statement: 0, rows: [0], column: 0 },
      },
    ])
  })

  it.each(["bar", "pie"] as const)(
    "writes the bound source column for a %s",
    (type) => {
      const bars = query({
        type,
        xColumn: "desk",
        yColumns: ["volume"],
        columns: [
          col("desk", "SYMBOL"),
          col("volume", "INT"),
          col("code", "SYMBOL"),
        ],
        dataset: [
          ["London", 4, "LON"],
          ["Tokyo", 9, "TYO"],
        ],
      })
      const chart = echarts.init(null, undefined, {
        renderer: "svg",
        ssr: true,
        width: 600,
        height: 400,
      })
      try {
        chart.setOption(
          buildEchartsOption({ xColumn: "desk" }, [bars], {
            clickEnabled: true,
          }),
        )
        const model = (
          chart as unknown as {
            getModel(): {
              getSeriesByIndex(index: number): {
                getDataParams(index: number): unknown
              }
            }
          }
        ).getModel()
        const params = model.getSeriesByIndex(0).getDataParams(1)
        const setVariables = vi.fn()
        interactionEvents(
          { click: { variable: "selection", column: "code" } },
          setVariables,
          () => [{ columns: bars.columns, rows: bars.dataset }],
        ).click(params, chart)
        expect(setVariables).toHaveBeenCalledWith({ selection: "'TYO'" })
      } finally {
        chart.dispose()
      }
    },
  )
})

describe("role chart types", () => {
  it("guesses the columns from names, then from kinds", () => {
    // Given
    const band = [
      col("ts", "TIMESTAMP"),
      col("actual", "DOUBLE"),
      col("p95", "DOUBLE"),
      col("p05", "DOUBLE"),
    ]
    const jobs = [
      col("job", "SYMBOL"),
      col("started", "TIMESTAMP"),
      col("finished", "TIMESTAMP"),
    ]
    const quartiles = [
      col("venue", "SYMBOL"),
      ...["max", "p75", "median", "p25", "min"].map((n) => col(n, "DOUBLE")),
    ]

    // When / Then
    expect(guessRoleColumns("band", band, "ts")).toEqual({
      lower: "p05",
      upper: "p95",
    })
    expect(guessRoleColumns("rangeBar", jobs, "job")).toEqual({
      start: "started",
      end: "finished",
    })
    expect(guessRoleColumns("boxplot", quartiles, "venue")).toEqual({
      min: "min",
      q1: "p25",
      median: "median",
      q3: "p75",
      max: "max",
    })
    expect(
      guessRoleColumns(
        "heatmap",
        [col("hour", "INT"), col("day", "SYMBOL"), col("n", "LONG")],
        "hour",
      ),
    ).toEqual({ y: "day", value: "n" })
    expect(
      guessRoleColumns(
        "heatmap",
        [col("hour", "INT"), col("bucket", "INT"), col("n", "LONG")],
        "hour",
      ),
    ).toEqual({ y: "bucket", value: "n" })
  })

  it("offers each type only when the result can draw it", () => {
    // Given / When
    const twoNumbers = availableChartTypes(
      groupColumns([
        col("ts", "TIMESTAMP"),
        col("a", "DOUBLE"),
        col("b", "DOUBLE"),
      ]),
      false,
    )
    const oneNumber = availableChartTypes(
      groupColumns([col("ts", "TIMESTAMP"), col("a", "DOUBLE")]),
      false,
    )

    // Then
    expect(twoNumbers).toEqual(
      expect.arrayContaining(["heatmap", "band", "rangeBar"]),
    )
    expect(twoNumbers).not.toContain("boxplot")
    expect(oneNumber).not.toContain("band")
  })

  it("keeps saved column names and refuses missing bindings", () => {
    // Given
    const columns = [
      col("ts", "TIMESTAMP"),
      col("lo", "DOUBLE"),
      col("hi", "DOUBLE"),
    ]

    // When / Then
    expect(
      resolveRoles(
        { type: "band", yColumns: [], band: { lower: "hi", upper: "lo" } },
        columns,
        "ts",
      ),
    ).toEqual({ lower: "hi", upper: "lo" })
    expect(
      resolveRoles(
        { type: "band", yColumns: [], band: { lower: "gone", upper: "lo" } },
        columns,
        "ts",
      ),
    ).toBeUndefined()
  })

  it("draws a band as a range area with its lines over a time axis", () => {
    // Given
    const option = buildEchartsOption({ xColumn: "ts" }, [
      query({
        type: "band",
        columns: [
          col("ts", "TIMESTAMP"),
          col("actual", "DOUBLE"),
          col("lo", "DOUBLE"),
          col("hi", "DOUBLE"),
        ],
        dataset: [["2026-01-01T00:00:00.000000Z", 5, 4, 6]],
        xColumn: "ts",
        yColumns: ["actual"],
        roles: { lower: "lo", upper: "hi" },
      }),
    ])

    // Then
    const [band, line] = seriesOf(option)
    expect(band).toMatchObject({
      type: "custom",
      renderItem: "areaRange",
      data: [["2026-01-01T00:00:00.000000Z", 4, 6]],
    })
    expect(line).toMatchObject({ type: "line", name: "actual" })
  })

  it("orders the band and its lines by numeric X while clicks still refer to the source rows", () => {
    // Given in-bounds readings returned out of X order
    const forecast = query({
      type: "band",
      columns: ["x", "low", "mid", "high"].map((name) => col(name, "INT")),
      dataset: [
        [2, 29, 30, 31],
        [4, 19, 20, 21],
        [1, 19, 20, 21],
        [3, 9, 10, 11],
      ],
      xColumn: "x",
      yColumns: ["mid"],
      roles: { lower: "low", upper: "high" },
    })
    // When drawing the fill and its line
    const [band, line] = seriesOf(
      buildEchartsOption({ xColumn: "x" }, [forecast], {
        notebook: true,
        clickEnabled: true,
      }),
    )
    // Then both paths visit the same rows from left to right
    const order = [2, 0, 3, 1]
    expect(band.data).toMatchObject(
      order.map((i) => {
        const [x, low, , high] = forecast.dataset[i]
        return { value: [x, low, high], pick: { rows: [i] } }
      }),
    )
    expect(line.data).toMatchObject(
      order.map((i) => {
        const [x, , mid] = forecast.dataset[i]
        return { value: [x, mid], pick: { rows: [i] } }
      }),
    )
  })

  it("lays range bars down as lanes when start and end are times", () => {
    // Given
    const option = buildEchartsOption({ xColumn: "job" }, [
      query({
        type: "rangeBar",
        columns: [
          col("job", "SYMBOL"),
          col("s", "TIMESTAMP"),
          col("e", "TIMESTAMP"),
        ],
        dataset: [
          [
            "ingest",
            "2026-01-01T00:00:00.000000Z",
            "2026-01-01T02:00:00.000000Z",
          ],
          [
            "backup",
            "2026-01-01T01:00:00.000000Z",
            "2026-01-01T03:00:00.000000Z",
          ],
        ],
        xColumn: "job",
        roles: { start: "s", end: "e" },
      }),
    ])

    // Then
    expect(option.yAxis).toMatchObject({
      type: "category",
      data: ["ingest", "backup"],
    })
    expect(option.xAxis).toMatchObject({ type: "time" })
    expect(seriesOf(option)[0]).toMatchObject({
      renderItem: "barRange",
      encode: { y: 0, x: [1, 2] },
    })
  })

  it("keeps distinct subsecond heatmap coordinates on both axes", () => {
    const a = "2026-01-01T00:00:01.100000Z"
    const b = "2026-01-01T00:00:01.900000Z"
    const option = buildEchartsOption({ xColumn: "x" }, [
      query({
        type: "heatmap",
        xColumn: "x",
        roles: { y: "y", value: "usage" },
        columns: [
          col("x", "TIMESTAMP"),
          col("y", "TIMESTAMP"),
          col("usage", "INT"),
        ],
        dataset: [
          [a, a, 4],
          [b, b, 9],
        ],
      }),
    ])
    expect(seriesOf(option)[0].data).toMatchObject([
      { value: [0, 0, 4] },
      { value: [1, 1, 9] },
    ])
  })

  it("draws SQL null and empty text in separate heatmap cells", () => {
    // Given a missing category and an actual empty VARCHAR
    const option = buildEchartsOption({ xColumn: "label" }, [
      query({
        type: "heatmap",
        xColumn: "label",
        roles: { y: "bucket", value: "usage" },
        columns: [
          col("label", "VARCHAR"),
          col("bucket", "INT"),
          col("usage", "INT"),
        ],
        dataset: [
          [null, 1, 5],
          ["", 1, 9],
        ],
      }),
    ])
    const chart = echarts.init(null, undefined, {
      renderer: "svg",
      ssr: true,
      width: 800,
      height: 400,
    })
    try {
      // When the chart renders, both coordinates and labels are distinct
      chart.setOption(option)
      expect(seriesOf(option)[0].data).toMatchObject([
        { value: [0, 0, 5] },
        { value: [1, 0, 9] },
      ])
      expect(chart.convertToPixel({ xAxisIndex: 0 }, 0)).not.toBe(
        chart.convertToPixel({ xAxisIndex: 0 }, 1),
      )
      expect(chart.renderToSVGString()).toContain("(null)")
      expect(chart.renderToSVGString()).toContain("(empty)")
    } finally {
      chart.dispose()
    }
  })

  it("renders unbroken strips across adjacent cells with a gap between rows", () => {
    const chart = echarts.init(null, undefined, {
      renderer: "svg",
      ssr: true,
      width: 600,
      height: 320,
    })
    try {
      const option = buildEchartsOption({ xColumn: "hour" }, [
        query({
          type: "heatmap",
          xColumn: "hour",
          roles: { y: "asset", value: "volume" },
          columns: [
            col("hour", "INT"),
            col("asset", "SYMBOL"),
            col("volume", "DOUBLE"),
          ],
          dataset: [
            [1, "BTC", 0],
            [2, "BTC", 12],
            [1, "ETH", 5],
            [2, "ETH", null],
          ],
        }),
      ])
      chart.setOption({ ...option, animation: false })
      const center = (x: number, y: number): number[] =>
        chart.convertToPixel({ gridIndex: 0 }, [x, y])
      const [x0, y0] = center(0, 0)
      const [x1, y1] = center(1, 1)
      const strips = chart
        .getZr()
        .storage.getDisplayList()
        .filter((element) => element.type === "rect")
        .map((element) => element.getBoundingRect())
        .filter((rect) => Math.abs(rect.width - (x1 - x0 + 1)) < 0.01)
      expect(strips).toHaveLength(3)
      for (const strip of strips) {
        expect(strip.height).toBeCloseTo(Math.abs(y1 - y0) * 0.8)
      }
      const covers = (x: number, y: number) =>
        strips.some((strip) => strip.contain(x, y))
      expect(covers((x0 + x1) / 2, y0)).toBe(true)
      expect(covers(x0, (y0 + y1) / 2)).toBe(false)
      expect(covers(x0, y0)).toBe(true) // A real zero has a shade.
      expect(covers(x1, y1)).toBe(false) // SQL null leaves the slot empty.
    } finally {
      chart.dispose()
    }
  })

  it("orders a numeric heatmap y by value, not as text", () => {
    // Given price levels as y
    const option = buildEchartsOption({ xColumn: "ts" }, [
      query({
        type: "heatmap",
        columns: [col("ts", "STRING"), col("px", "DOUBLE"), col("n", "LONG")],
        dataset: [1.0835, null, 1.084, -2, -1].map((px) => ["a", px, 1]),
        xColumn: "ts",
        roles: { y: "px", value: "n" },
      }),
    ])

    // Then
    const axis = option.yAxis as {
      data: string[]
      axisLabel: { formatter: (key: string) => string }
    }
    expect(axis.data.map(axis.axisLabel.formatter)).toEqual([
      "-2",
      "-1",
      "1.0835",
      "1.084",
      "(null)",
    ])
  })

  it("draws a heatmap of x by y in the result's order for text", () => {
    // Given
    const cells = query({
      type: "heatmap",
      columns: [col("hour", "INT"), col("bucket", "SYMBOL"), col("n", "LONG")],
      dataset: [
        [0, "b10", 1],
        [0, "b2", 2],
        [1, "b10", 3],
      ],
      xColumn: "hour",
      roles: { y: "bucket", value: "n" },
    })
    const option = buildEchartsOption({ xColumn: "hour" }, [cells], {
      clickEnabled: true,
    })

    // Then
    const axis = option.yAxis as {
      data: string[]
      axisLabel: { formatter: (key: string) => string }
    }
    expect(axis.data.map(axis.axisLabel.formatter)).toEqual(["b10", "b2"])
    const heatmap = seriesOf(option)[0]
    expect(heatmap.name).toBe("n")
    expect(
      (heatmap.data as { value: unknown[] }[]).map((d) => d.value),
    ).toEqual([
      [0, 0, 1],
      [0, 1, 2],
      [1, 0, 3],
    ])
    // A click can set a variable from any of the row's columns.
    const cell = (heatmap.data as unknown[])[1]
    expect(clickWrites(cells, "bucket", cell)).toBe("'b2'")
    expect(clickWrites(cells, undefined, cell)).toBe("0")
  })

  it("uses the last result row per heatmap cell for its value, scale and click", () => {
    // Given interleaved updates, including a cell whose last value is null
    const cells = query({
      type: "heatmap",
      columns: [col("hour", "INT"), col("day", "SYMBOL"), col("n", "LONG")],
      dataset: [
        [8, "Mon", 100],
        [8, "Tue", 9],
        [9, "Mon", -50],
        [8, "Mon", 4],
        [9, "Mon", null],
      ],
      xColumn: "hour",
      roles: { y: "day", value: "n" },
    })

    // When the heatmap is drawn
    const option = buildEchartsOption({ xColumn: "hour" }, [cells], {
      clickEnabled: true,
    })

    // Then the superseded values affect neither the colour scale nor selection
    const data = seriesOf(option)[0].data as unknown[]
    expect(data).toMatchObject([
      { value: [0, 0, 4] },
      { value: [0, 1, 9] },
      { value: [1, 0, null] },
    ])
    expect(option.visualMap).toMatchObject({ min: 4, max: 9 })
    expect(clickWrites(cells, "n", data[0])).toBe("4")
  })

  it.each([
    [
      "partly NULL",
      [
        [8, "Mon", 4],
        [9, "Mon", null],
      ],
      "drawn",
      1,
    ],
    ["all NULL", [[8, "Mon", null]], "empty", undefined],
  ] satisfies [string, (string | number | null)[][], string, unknown][])(
    "reports only the heatmap cells it draws when readings are %s",
    (_case, dataset, status, points) => {
      // Given a heatmap result where some or every reading is missing
      const columns = [
        col("hour", "INT"),
        col("day", "SYMBOL"),
        col("n", "LONG"),
      ]
      const results = [
        {
          type: "dql" as const,
          query: "q0",
          statementIndex: 0,
          columns,
          dataset,
          count: dataset.length,
        },
      ]
      const config = {
        xColumn: "hour",
        queries: [
          {
            type: "heatmap" as const,
            yColumns: [],
            heatmap: { y: "day", value: "n" },
          },
        ],
      }

      // When the notebook draws it
      const { option, outcome } = presetDraw({
        results,
        resolution: resolveDraw(["q0"], results, config),
        config,
        statementErrors: undefined,
        formats: {},
        context: {},
      })

      // Then a gap is not a drawn point, and nothing drawn is an empty state
      expect(outcome.status).toBe(status)
      expect(outcome.drawn.points).toBe(points)
      if (status === "empty")
        expect(outcome.message).toBe("No numeric cell values to draw.")
      // And the axes keep every returned position
      expect((option.xAxis as { data: unknown[] }).data).toHaveLength(
        new Set(dataset.map(([hour]) => hour)).size,
      )
    },
  )

  it("draws a boxplot from the five columns", () => {
    // Given
    const option = buildEchartsOption(
      { xColumn: "venue", references: [{ type: "band", from: 2, to: 4 }] },
      [
        query({
          type: "boxplot",
          columns: [
            col("venue", "SYMBOL"),
            ...["a", "b", "c", "d", "e"].map((n) => col(n, "DOUBLE")),
          ],
          dataset: [["EBS", 1, 2, 3, 4, 5]],
          xColumn: "venue",
          roles: { min: "a", q1: "b", median: "c", q3: "d", max: "e" },
        }),
      ],
      { clickEnabled: true },
    )

    // Then
    expect(seriesOf(option)[1]).toMatchObject({
      markArea: {
        data: [[{ coord: [-Infinity, 2] }, { coord: [Infinity, 4] }]],
      },
    })
    expect(seriesOf(option)[0]).toMatchObject({
      type: "boxplot",
      data: [
        {
          value: [1, 2, 3, 4, 5],
          pick: { statement: 0, rows: [0], column: 0 },
        },
      ],
    })
  })

  it("labels times as categories by what tells them apart", () => {
    // Given / When / Then
    expect(
      timeCategoryLabels([
        "2026-01-01T09:00:00.000000Z",
        "2026-01-01T10:00:00.000000Z",
      ]),
    ).toEqual(["09:00", "10:00"])
    expect(
      timeCategoryLabels([
        "2026-01-01T00:00:00.000000Z",
        "2026-01-02T00:00:00.000000Z",
      ]),
    ).toEqual(["2026-01-01", "2026-01-02"])
  })

  it.each([undefined, "Latency <ms>"])(
    "escapes the box plot name %s and category and formats each tooltip statistic",
    (name) => {
      // Given columns with distinct formats and an unformatted quartile
      const values = [1.001, 2.126, 3.25, 4.5, 5.789]
      const option = buildEchartsOption(
        { xColumn: "venue" },
        [
          query({
            type: "boxplot",
            name,
            columns: [
              col("venue", "SYMBOL"),
              ...["a", "b", "c", "d", "e"].map((n) => col(n, "DOUBLE")),
            ],
            dataset: [["<img src=x>", ...values]],
            xColumn: "venue",
            roles: { min: "a", q1: "b", median: "c", q3: "d", max: "e" },
          }),
        ],
        {
          formats: {
            a: { suffix: " <ms>" },
            b: { decimals: 2 },
            c: { decimals: 0 },
            e: { decimals: 3 },
          },
        },
      )

      // When
      const formatter = (
        option.tooltip as { formatter: (p: unknown) => string }
      ).formatter
      const html = formatter({
        name: "<img src=x>",
        value: [0, ...values],
      })

      // Then
      if (name) expect(option.legend).toMatchObject({ data: [name] })
      else expect(option.legend).toBeUndefined()
      const heading = name
        ? "Latency &lt;ms&gt; · &lt;img src=x&gt;"
        : "&lt;img src=x&gt;"
      expect(html).toBe(
        `<b>${heading}</b><br/>max 5.789<br/>q3 4.5<br/>median 3<br/>q1 2.13<br/>min 1.001 &lt;ms&gt;`,
      )
      const axis = option.yAxis as {
        axisLabel: { formatter: (v: number) => string }
      }
      expect(axis.axisLabel.formatter(5.789)).toBe("6")
    },
  )

  it("formats band and range tooltips and the y-axis with the drawn columns", () => {
    // Given
    const formats = { lo: { decimals: 0, suffix: " MW" } }
    const option = buildEchartsOption(
      { xColumn: "ts" },
      [
        query({
          type: "band",
          columns: [
            col("ts", "TIMESTAMP"),
            col("lo", "DOUBLE"),
            col("hi", "DOUBLE"),
          ],
          dataset: [["2026-01-01T00:00:00.000000Z", 4.2, 6.7]],
          xColumn: "ts",
          roles: { lower: "lo", upper: "hi" },
        }),
      ],
      { formats: { ...formats, hi: formats.lo } },
    )

    // Then
    const band = seriesOf(option)[0] as {
      tooltip: { valueFormatter: (v: unknown) => string }
    }
    expect(band.tooltip.valueFormatter(4.2)).toBe("4 MW")
    const y = (
      Array.isArray(option.yAxis) ? option.yAxis[0] : option.yAxis
    ) as {
      axisLabel: { formatter: (v: number) => string }
    }
    expect(y.axisLabel.formatter(4.2)).toBe("4")
  })

  it("orders a numeric heatmap x and keeps the row for clicks", () => {
    // Given hours that come back unordered
    const option = buildEchartsOption({ xColumn: "hour" }, [
      query({
        type: "heatmap",
        columns: [col("hour", "INT"), col("day", "SYMBOL"), col("n", "LONG")],
        dataset: [
          [10, "Mon", 1],
          [2, "Mon", 2],
        ],
        xColumn: "hour",
        roles: { y: "day", value: "n" },
      }),
    ])

    // Then
    const axis = option.xAxis as {
      data: string[]
      axisLabel: { formatter: (key: string) => string }
    }
    expect(axis.data.map(axis.axisLabel.formatter)).toEqual(["2", "10"])
  })

  it("puts events on a timeline", () => {
    // Given a Gantt and a deploy marker
    const build = (name?: string) =>
      buildEchartsOption(
        {
          xColumn: "job",
          events: [
            {
              index: 1,
              columns: [col("at", "TIMESTAMP"), col("what", "STRING")],
              dataset: [["2026-01-01T01:00:00.000000Z", "deploy"]],
              columnsRole: { time: "at", label: "what" },
            },
          ],
        },
        [
          query({
            type: "rangeBar",
            name,
            columns: [
              col("job", "SYMBOL"),
              col("s", "TIMESTAMP"),
              col("e", "TIMESTAMP"),
            ],
            dataset: [
              [
                "ingest",
                "2026-01-01T00:00:00.000000Z",
                "2026-01-01T02:00:00.000000Z",
              ],
            ],
            xColumn: "job",
            roles: { start: "s", end: "e" },
          }),
        ],
      )

    // When the renderer measures it and adds its zoom
    const option = build()
    const zoomed = withZoomDensity(option, chartZoomDensity(option, 900))

    // Then the markers draw, and linked charts can follow the pointer and zoom
    expect(seriesOf(option)[1]).toMatchObject({
      markLine: { data: [{ xAxis: Date.parse("2026-01-01T01:00:00Z") }] },
    })
    expect(option.legend).toBeUndefined()
    const named = build("Night <shift>")
    expect(named.legend).toMatchObject({ data: ["Night <shift>"] })
    const bar = (seriesOf(named)[0].data as { value: unknown[] }[])[0]
    const hover = (chart: typeof option) =>
      (chart.tooltip as { formatter: (p: unknown) => string }).formatter({
        componentType: "series",
        value: bar.value,
      })
    expect(hover(named)).toContain(
      "<b>Night &lt;shift&gt; · ingest</b><br/>00:00 → 02:00",
    )
    expect(hover(option)).toContain("<b>ingest</b><br/>00:00 → 02:00")
    expect(option.xAxis).toMatchObject({ axisPointer: { show: true } })
    // The timeline keeps its own zoom, armed even with few bars
    expect((zoomed.dataZoom as unknown[])[0]).toMatchObject({
      type: "inside",
      filterMode: "weakFilter",
      disabled: false,
    })
  })

  it.each([
    ["TIMESTAMP", "000900", "001100", "200 µs"],
    ["TIMESTAMP_NS", "000000999", "000001001", "2 ns"],
    ["TIMESTAMP", "000100", "020600", "20.5 ms"],
  ])(
    "preserves %s job durations in the plotted bar's tooltip",
    (type, start, end, duration) => {
      // Given a job with precise endpoints
      const option = buildEchartsOption({ xColumn: "job" }, [
        query({
          type: "rangeBar",
          columns: [
            col("job", "SYMBOL"),
            col("started", type),
            col("finished", type),
          ],
          dataset: [
            [
              "ingest",
              `2026-01-01T00:00:00.${start}Z`,
              `2026-01-01T00:00:00.${end}Z`,
            ],
          ],
          xColumn: "job",
          roles: { start: "started", end: "finished" },
        }),
      ])
      // When the operator hovers the rendered bar
      const [bar] = seriesOf(option)[0].data as { value: unknown[] }[]
      const tooltip = option.tooltip as { formatter: (item: unknown) => string }
      const label = tooltip.formatter({
        componentType: "series",
        value: bar.value,
      })
      // Then the duration includes the difference between the original fractions.
      expect(label.split(" · ").at(-1)).toBe(duration)
    },
  )

  it("labels a span with its ends and its length", () => {
    // Given / When / Then
    expect(
      spanLabel("2026-01-01T09:00:00.000000Z", "2026-01-01T10:30:00.000000Z"),
    ).toMatch(/^09:00 → 10:30 · /)
  })

  it("draws the band from the first row in view after a zoom", () => {
    // Given 1000 rows zoomed to the last 10: ECharts passes the raw index
    // as dataIndex and the index among the rows in view as dataIndexInside
    const values = (dim: number, i: number) => [i, i, i + 2][dim]
    const api = {
      value: values,
      coord: ([x, y]: number[]) => [x * 10, y],
      visual: () => "teal",
    }
    const params = {
      dataIndex: 999,
      dataIndexInside: 9,
      dataInsideLength: 10,
      encode: { x: [0], y: [1, 2] },
      itemPayload: { opacity: 0.2 },
    }

    // When
    const drawn = (
      areaRangeRenderItem as unknown as (
        p: unknown,
        a: unknown,
      ) => { children: { shape: { points: number[][] } }[] }
    )(params, api)

    // Then one polygon with 10 lows and 10 highs
    expect(drawn.children).toHaveLength(1)
    expect(drawn.children[0].shape.points).toHaveLength(20)
  })

  it("gives each Band row its own non-silent footprint inside the fill", () => {
    const api = {
      value: (dim: number, i: number) => [i * 10, 2, 8][dim],
      coord: ([x, y]: number[]) => [x, y],
      visual: () => "teal",
    }
    const draw = (i: number, clickEnabled: boolean) =>
      (
        areaRangeRenderItem as unknown as (
          p: unknown,
          a: unknown,
        ) => {
          children: { silent?: boolean; shape: { points: number[][] } }[]
        }
      )(
        {
          dataIndexInside: i,
          dataInsideLength: 2,
          encode: { x: [0], y: [1, 2] },
          itemPayload: { clickEnabled },
        },
        api,
      ).children
    const hits = [draw(0, true), draw(1, true)].map((shapes) =>
      shapes.filter((shape) => !shape.silent),
    )
    expect(hits.map((points) => points.length)).toEqual([1, 1])
    expect(
      hits.map(([shape]) => [
        minOf(shape.shape.points.map(([x]) => x)),
        maxOf(shape.shape.points.map(([x]) => x)),
      ]),
    ).toEqual([
      [0, 5],
      [5, 10],
    ])
    expect(draw(0, false)).toEqual([])
    expect(draw(1, false).map((shape) => shape.silent)).toEqual([true])
  })

  it("sizes range bars on a time axis by the plot's length", () => {
    // Given 4 bars on a 400 px wide time axis (no category band)
    const params = {
      encode: { x: [0], y: [1, 2] },
      itemPayload: { barWidth: "50%" },
      coordSys: { width: 400, height: 200 },
      dataInsideLength: 4,
    }
    const api = {
      value: (dim: number) => [100, 1, 3][dim],
      coord: ([x, y]: number[]) => [x, y * 10],
      size: () => [0, 0],
      visual: () => "teal",
    }

    // When
    const drawn = (
      barRangeRenderItem as unknown as (
        p: unknown,
        a: unknown,
      ) => { shape: { width: number } }
    )(params, api)

    // Then each bar takes half of its 100 px share
    expect(drawn.shape.width).toBe(50)
  })

  it("tints imbalances and outlines both cells of the busiest footprint level", () => {
    // Given footprint levels on a time axis: 10 px per ms, 2 px per price unit
    const draw = (
      sell: number,
      buy: number,
      poc: number,
      maxVolume?: number,
      dt = 10,
      borderColor?: string,
      ink = "#f8f8f2",
    ) =>
      (
        footprintRenderItem as unknown as (
          p: unknown,
          a: unknown,
        ) => {
          children: {
            shape: { x: number; width: number; height: number }
            style: { fill: string; fillOpacity: number; stroke?: string }
            textContent: {
              style: { text: string; fontWeight: string; stroke?: string }
            }
          }[]
        }
      )(
        {
          encode: { x: [0], y: [1] },
          itemPayload: {
            dt,
            maxVolume,
            hasCandle: true,
            step: 25,
            sell: 2,
            buy: 3,
            poc: 4,
            color: "green",
            color0: "red",
            borderColor,
            label: { color: ink },
          },
        },
        {
          value: (dim: number) => [0, 100, sell, buy, poc][dim],
          coord: ([x, y]: number[]) => [x * 10, 1000 - y * 2],
          size: () => [0, 0],
          visual: () => "grey",
        },
      )

    const [sell, buy] = draw(2, 3, 1, 9).children
    expect(sell.shape.x + sell.shape.width).toBeLessThan(50)
    expect(buy.shape.x).toBe(100 - sell.shape.x - sell.shape.width)
    expect(sell.shape.height).toBe(49)
    expect(sell.textContent.style.text).toBe("2")
    expect(buy.textContent.style.text).toBe("3")
    expect(sell.style.fill).toBe("red")
    expect(buy.style.fill).toBe("green")
    expect(sell.style.fillOpacity).toBeLessThan(buy.style.fillOpacity)
    expect([sell.style.stroke, buy.style.stroke]).toEqual(["red", "green"])
    expect(draw(2, 3, 0, 9).children.map((cell) => cell.style.stroke)).toEqual([
      undefined,
      undefined,
    ])
    expect(
      draw(2, 3, 1, 9, 10, "gold").children.map((c) => c.style.stroke),
    ).toEqual(["gold", "gold"])
    expect(draw(1, 3, 0).children.map((c) => c.style.fill)).toEqual([
      "grey",
      "green",
    ])
    expect(draw(4, 1, 0).children.map((c) => c.style.fill)).toEqual([
      "red",
      "grey",
    ])
    for (const ink of ["#f8f8f2", "#1c2029"]) {
      const [sell, buy] = draw(1, 3, 0, 9, 10, undefined, ink).children
      expect(sell.textContent.style.fontWeight).toBe("normal")
      expect(sell.textContent.style.stroke).toBeUndefined()
      expect(buy.textContent.style.fontWeight).toBe("bold")
      expect(buy.textContent.style.stroke).toBe(
        ink === "#f8f8f2" ? ink : undefined,
      )
    }
    const missing = draw(NaN, 9, 0).children
    expect(missing.map((c) => c.style.fill)).toEqual(["grey", "grey"])
    expect(missing[0].textContent.style.text).toBe("–")
    expect(missing[0].style.stroke).toBeUndefined()
    expect(draw(0, 4, 0).children[0].textContent.style.text).toBe("0")
    expect(
      draw(2, 3, 0, 9, 1).children.map((c) => c.textContent.style.text),
    ).toEqual(["", ""])
  })

  it("reports statements a chart that draws alone leaves out", () => {
    // Given a heatmap and a line over the same x
    const columns = [
      col("ts", "TIMESTAMP"),
      col("day", "SYMBOL"),
      col("n", "LONG"),
    ]
    const result = (q: string) => ({
      query: q,
      columns,
      dataset: [["2026-01-01T00:00:00.000000Z", "Mon", 2]],
      count: 1,
      timestamp: -1,
    })
    const config = {
      xColumn: "ts",
      queries: [
        { type: "heatmap" as const, yColumns: [] },
        { type: "line" as const, yColumns: ["n"] },
      ],
    }
    const resolution = resolveDraw(
      ["a", "b"],
      [result("a"), result("b")] as never,
      config,
    )

    // When
    const problems = drawProblems(resolution, config)

    // Then
    expect(problems).toHaveLength(1)
    expect(problems[0].severity).toBe("warning")
    expect(problems[0].message).toBe(
      "Query 2 was left out: the Heatmap chart of Query 1 draws alone.",
    )
  })

  it("reports a pie next to other queries as shown only alone", () => {
    // Given a pie and a line over the same x
    const columns = [col("ts", "TIMESTAMP"), col("n", "LONG")]
    const result = (q: string) => ({
      query: q,
      columns,
      dataset: [["2026-01-01T00:00:00.000000Z", 2]],
      count: 1,
      timestamp: -1,
    })
    const config = {
      xColumn: "ts",
      queries: [
        { type: "pie" as const, yColumns: ["n"] },
        { type: "line" as const, yColumns: ["n"] },
      ],
    }

    // When
    const problems = drawProblems(
      resolveDraw(["a", "b"], [result("a"), result("b")] as never, config),
      config,
    )

    // Then
    expect(problems.map((p) => p.message)).toEqual([
      "Query 1 was left out: a pie chart only shows as the only query.",
    ])
  })

  it("reports role columns the result no longer has, but not for disabled queries", () => {
    // Given a band whose saved edges were renamed
    const columns = [
      col("ts", "TIMESTAMP"),
      col("low", "DOUBLE"),
      col("high", "DOUBLE"),
    ]
    const result = {
      query: "a",
      columns,
      dataset: [["2026-01-01T00:00:00.000000Z", 1, 2]],
      count: 1,
      timestamp: -1,
    }
    const band = {
      type: "band" as const,
      yColumns: [],
      band: { lower: "lo", upper: "hi" },
    }

    // When
    const live = drawProblems(
      resolveDraw(["a"], [result] as never, { xColumn: "ts", queries: [band] }),
      { xColumn: "ts", queries: [band] },
    )
    const disabled = drawProblems(
      resolveDraw(["a"], [result] as never, {
        xColumn: "ts",
        queries: [{ ...band, enabled: false }],
      }),
      { xColumn: "ts", queries: [{ ...band, enabled: false }] },
    )

    // Then
    expect(live.map((p) => p.message)).toEqual([
      'Query 1: Missing "lo" (Lower edge), "hi" (Upper edge). Cannot draw Band (area between two columns).',
    ])
    expect(disabled).toEqual([])
  })
})
