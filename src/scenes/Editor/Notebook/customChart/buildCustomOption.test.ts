import { describe, expect, it, vi } from "vitest"
import {
  buildCustomOption,
  chartNumber,
  datasetPick,
} from "./buildCustomOption"
import { pickOf } from "../interactions/selection"
import { interactionEvents } from "../interactions/chartInteractions"
import type { StatementRows } from "../visuals/statementRows"
import { echarts } from "../CellChart/echartsSetup"
import { renderReportWire } from "../renderReports"
import { darkTheme } from "../../../../theme"
import { prepareCustomOption, problemsOf } from "./prepareCustomOption"
import { customRenderData } from "./customRenderData"
import { ensureMaps } from "./maps"

const rows = (
  columns: [string, string][],
  data: (string | number)[][],
): StatementRows => ({
  columns: columns.map(([name, type]) => ({ name, type })),
  rows: data,
})

describe("buildCustomOption", () => {
  it.each([
    ["tree", { shape: "tree", path: "sector" }],
    ["tuples", { shape: "tuples", columns: "sector" }],
    ["lines", { shape: "lines", columns: 4 }],
  ])(
    "reports a %s placeholder with a field of the wrong type instead of throwing",
    (_shape, spec) => {
      const built = buildCustomOption(
        { series: [{ type: "treemap", data: { $rows: spec } }] },
        [rows([["sector", "SYMBOL"]], [["tech"]])],
        false,
      )
      expect(built.problems).toContainEqual(
        expect.objectContaining({ severity: "error" }),
      )
    },
  )

  it("selects NULL for an unbound click on an item with a NULL name", () => {
    // Given items named by a desk, one of them NULL
    const statements = [
      rows(
        [
          ["desk", "SYMBOL"],
          ["v", "DOUBLE"],
        ],
        [
          ["a", 1],
          [null as unknown as string, 2],
        ],
      ),
    ]
    const built = buildCustomOption(
      {
        series: [
          {
            type: "pie",
            data: { $rows: { shape: "items", name: "desk", value: "v" } },
          },
        ],
      },
      statements,
      false,
      true,
    )
    const [pie] = built.option.series as { data: object[] }[]

    // When the user clicks each slice, then it selects its desk: NULL for
    // the unnamed one, not its value
    const set = vi.fn()
    const events = interactionEvents(
      { click: { variable: "desk" } },
      set,
      () => statements,
    )
    events.click({ data: pie.data[0] }, {} as never)
    events.click({ data: pie.data[1], name: "", value: 2 }, {} as never)
    expect(set.mock.calls).toEqual([[{ desk: "'a'" }], [{ desk: "null" }]])
  })

  it("keeps tuples plain where a series reads them as they are", () => {
    // Given clickable tuples for a theme river, which reads each tuple's
    // fields, and for a scatter
    const statements = [
      rows(
        [
          ["day", "VARCHAR"],
          ["v", "DOUBLE"],
          ["kind", "SYMBOL"],
        ],
        [["2026-01-01", 1, "a"]],
      ),
    ]
    const tuples = { $rows: { shape: "tuples", columns: ["day", "v", "kind"] } }
    const built = buildCustomOption(
      {
        series: [
          { type: "themeRiver", data: tuples },
          { type: "scatter", data: tuples },
        ],
      },
      statements,
      false,
      true,
    )

    // Then only the scatter's points become items that carry their row
    const [river, points] = built.option.series as { data: unknown[] }[]
    expect(river.data).toEqual([["2026-01-01", 1, "a"]])
    expect(points.data).toEqual([
      {
        value: ["2026-01-01", 1, "a"],
        pick: { statement: 0, rows: [0], column: 0 },
      },
    ])
  })

  it("drops a pick an option writes itself", () => {
    // Given an option whose own data claims to be drawn from a row
    const built = buildCustomOption(
      {
        series: [
          {
            type: "bar",
            data: [{ value: 1, pick: { statement: 0, rows: [0], column: 0 } }],
          },
        ],
      },
      [rows([["v", "DOUBLE"]], [[1]])],
      false,
      true,
    )

    // Then only bound rows say what a click selects
    const [bar] = built.option.series as { data: object[] }[]
    expect(bar.data[0]).toEqual({ value: 1 })
  })

  it("applies the data:-only image rule to symbols bound from rows", () => {
    // Given an option that binds a text column into a mark line's symbols
    const pixel = "image://data:image/png;base64,AAAA"
    const built = buildCustomOption(
      {
        series: [
          {
            type: "line",
            markLine: {
              symbol: { $rows: { shape: "column", column: "sym" } },
            },
          },
        ],
      },
      [
        rows(
          [["sym", "VARCHAR"]],
          [["image://https://example.com/leak.png?d=42"], [pixel], ["arrow"]],
        ),
      ],
      false,
    )

    // Then a query value cannot make the chart fetch another URL
    const [series] = built.option.series as {
      markLine: { symbol: string[] }
    }[]
    expect(series.markLine.symbol).toEqual(["circle", pixel, "arrow"])
    expect(built.problems).toContainEqual({
      path: "series[0].markLine.symbol[0]",
      message: "Only data: images are allowed; the symbol is a circle.",
      severity: "warning",
    })
  })

  it("warns when a filter can only see a partial statement dataset", () => {
    const built = buildCustomOption(
      {
        dataset: [
          {
            id: "alerts",
            fromDatasetId: "q0",
            transform: {
              type: "filter",
              config: { dimension: "state", "=": "ALERT" },
            },
          },
        ],
        series: [{ type: "scatter", datasetId: "alerts" }],
      },
      [{ ...rows([["state", "SYMBOL"]], [["OK"]]), partial: true }],
      true,
    )
    expect(
      built.problems.some(
        ({ severity, message }) =>
          severity === "warning" && message.includes("returned only part"),
      ),
    ).toBe(true)
  })
  it("does not build query-bound flow links from partial rows", () => {
    const built = buildCustomOption(
      { series: [{ type: "sankey", links: { $rows: { shape: "links" } } }] },
      [
        {
          ...rows(
            [
              ["from", "SYMBOL"],
              ["to", "SYMBOL"],
              ["size", "INT"],
            ],
            [["A", "B", 1]],
          ),
          partial: true,
        },
      ],
      false,
    )
    expect(built.option).toEqual({})
    expect(built.problems[0]?.message).toContain("part of its rows")
  })

  it("makes incomplete tree bindings a chart-level error", () => {
    // Given a custom tree based on an incomplete statement result
    const built = buildCustomOption(
      {
        series: [
          {
            type: "treemap",
            data: { $rows: { shape: "tree", path: ["desk"], value: "volume" } },
          },
        ],
      },
      [
        {
          ...rows(
            [
              ["desk", "SYMBOL"],
              ["volume", "INT"],
            ],
            [["east", 5]],
          ),
          partial: true,
        },
      ],
      false,
    )

    // Then the pane can show a fatal diagnostic instead of a partial total
    expect(built.option).toEqual({})
    expect(built.problems[0]?.path).toBe("")
    expect(built.problems[0]?.severity).toBe("error")
    expect(built.problems[0]?.message).toContain("Aggregate by path in SQL")
  })

  it("rejects Custom Sankey edges beyond the shared layout budget", () => {
    const built = buildCustomOption(
      {
        series: {
          type: "sankey",
          links: {
            $rows: {
              shape: "links",
              source: "source",
              target: "target",
              value: "weight",
            },
          },
        },
      },
      [
        rows(
          [
            ["source", "SYMBOL"],
            ["target", "SYMBOL"],
            ["weight", "INT"],
          ],
          Array.from({ length: 2001 }, (_, index) => [
            "hub",
            `site-${index}`,
            1,
          ]),
        ),
      ],
      true,
    )
    expect(built.option).toEqual({})
    expect(built.problems[0]?.message).toContain("limited to 2,000 links")
  })

  it("diagnoses a cycle after binding Sankey query rows", () => {
    const option = {
      series: [
        {
          type: "sankey",
          links: {
            $rows: { query: 0, shape: "links", source: "from", target: "to" },
          },
        },
      ],
    }
    const edgeRows = (data: string[][]) => [
      rows(
        [
          ["from", "SYMBOL"],
          ["to", "SYMBOL"],
        ],
        data,
      ),
    ]
    const cyclic = buildCustomOption(
      option,
      edgeRows([
        ["a", "b"],
        ["b", "a"],
      ]),
      false,
    )
    expect(cyclic.option).toEqual({})
    expect(cyclic.problems[0]?.severity).toBe("error")
    expect(cyclic.problems[0]?.message).toContain("contain a cycle")
    expect(
      buildCustomOption(
        option,
        edgeRows([
          ["a", "b"],
          ["b", "c"],
        ]),
        false,
      ).problems,
    ).toEqual([])
  })
  it("does not merge distinct, exactly representable LONGs", () => {
    expect([
      chartNumber("9007199254740990"),
      chartNumber("9007199254740991"),
    ]).toEqual([9_007_199_254_740_990, 9_007_199_254_740_991])
  })
  it("keeps tooltips on the chart renderer after binding and in nested options", () => {
    const { option } = buildCustomOption(
      {
        tooltip: { trigger: "axis" },
        series: [{ type: "bar", tooltip: { formatter: "Series {b}" } }],
        media: [{ option: { tooltip: "Media {b}" } }],
      },
      [],
      false,
    )
    expect(option).toMatchObject({
      tooltip: { trigger: "axis", renderMode: "richText", confine: true },
      series: [
        { tooltip: { formatter: "Series {b}", renderMode: "richText" } },
      ],
      media: [
        {
          option: {
            tooltip: { formatter: "Media {b}", renderMode: "richText" },
          },
        },
      ],
    })
  })

  it("removes external navigation from treemap nodes without disabling drill-down", () => {
    const { option } = buildCustomOption(
      {
        series: [
          {
            type: "treemap",
            nodeClick: "zoomToNode",
            data: [
              {
                name: "Region",
                children: [
                  {
                    name: "Desk",
                    value: 3,
                    link: "https://example.com/report",
                    target: "blank",
                  },
                ],
              },
            ],
          },
        ],
      },
      [],
      false,
    )
    expect(option.series).toEqual([
      {
        type: "treemap",
        nodeClick: "zoomToNode",
        data: [{ name: "Region", children: [{ name: "Desk", value: 3 }] }],
      },
    ])
  })

  it("removes sunburst navigation inherited from the series and its levels", () => {
    const { option } = buildCustomOption(
      {
        series: [
          {
            type: "sunburst",
            nodeClick: "link",
            link: "https://example.com/report",
            target: "blank",
            levels: [{}, { link: "https://example.com/level", r0: 10 }],
            data: [{ name: "Desk", value: 3 }],
          },
        ],
      },
      [],
      false,
    )
    expect(option.series).toEqual([
      {
        type: "sunburst",
        nodeClick: "link",
        levels: [{}, { r0: 10 }],
        data: [{ name: "Desk", value: 3 }],
      },
    ])
  })

  it("removes navigation metadata from titles at the renderer boundary", () => {
    const title = {
      text: "Daily volume",
      link: "https://example.com/report",
      target: "blank",
    }
    const { option } = buildCustomOption(
      { title, baseOption: { title: [title] }, media: [{ option: { title } }] },
      [],
      false,
    )
    expect(option.title).toEqual({ text: "Daily volume" })
    const base = option.baseOption as { title: unknown[] }
    expect(base.title).toEqual([{ text: "Daily volume" }])
    expect(option.media).toEqual([
      { option: { title: { text: "Daily volume" } } },
    ])
  })

  it("puts each statement first as a dataset q<i>", () => {
    // Given
    const trades = rows(
      [
        ["ts", "TIMESTAMP"],
        ["price", "DOUBLE"],
      ],
      [["2026-01-01T00:00:00.000000Z", 1]],
    )

    // When
    const { option } = buildCustomOption(
      {
        dataset: [{ id: "f", fromDatasetId: "q0" }],
        series: [
          { type: "line", datasetId: "q0", encode: { x: "ts", y: "price" } },
        ],
      },
      [trades],
      false,
    )

    // Then
    const datasets = option.dataset as { id: string }[]
    expect(datasets.map((d) => d.id)).toEqual(["q0", "f"])
    expect(datasets[0]).toMatchObject({
      dimensions: [
        { name: "ts", type: "time" },
        { name: "price", type: "float" },
      ],
    })
  })

  it("reports encode columns missing from the dataset", () => {
    // Given
    const trades = rows([["price", "DOUBLE"]], [[1]])

    // When
    const { problems } = buildCustomOption(
      { series: [{ type: "line", datasetId: "q0", encode: { y: "qty" } }] },
      [trades],
      false,
    )

    // Then
    expect(problems[0].message).toContain('"qty"')
  })

  it("keeps sort, filter, encodes and click picks bound through a SELECT reorder", () => {
    const option = {
      xAxis: { type: "category" },
      yAxis: { type: "value" },
      dataset: [
        {
          fromDatasetIndex: 0,
          transform: [
            { type: "filter", config: { dimension: "amount", ">": 3 } },
            { type: "sort", config: { dimension: "amount", order: "desc" } },
          ],
        },
      ],
      series: {
        type: "bar",
        datasetIndex: 1,
        encode: { x: "desk", y: "amount", itemName: "desk" },
      },
    }
    const result = rows(
      [
        ["amount", "DOUBLE"],
        ["desk", "SYMBOL"],
      ],
      [
        [5, "A"],
        [3, "B"],
        [8, "C"],
      ],
    )
    const built = buildCustomOption(option, [result], false)
    expect(built.problems).toEqual([])
    const chart = echarts.init(null, undefined, {
      ssr: true,
      renderer: "svg",
      width: 400,
      height: 300,
    })
    try {
      chart.setOption(built.option)
      type Model = {
        getSeriesByIndex(i: number): {
          getData(): { getRawDataItem(i: number): unknown; count(): number }
        }
      }
      const data = (chart as unknown as { getModel(): Model })
        .getModel()
        .getSeriesByIndex(0)
        .getData()
      expect(data.count()).toBe(2)
      expect(data.getRawDataItem(0)).toEqual([8, "C"])
      expect(
        datasetPick(built.option, [result], 0, data.getRawDataItem(0)),
      ).toEqual(pickOf(0, [2], 1))
    } finally {
      chart.dispose()
    }
  })

  it("picks the clicked row by the values of an unplotted ARRAY column", () => {
    // Given rows that differ only in, or by the length of, an unplotted array
    const result: StatementRows = {
      columns: [
        { name: "team", type: "SYMBOL" },
        { name: "amount", type: "DOUBLE" },
        { name: "history", type: "ARRAY", dim: 1, elemType: "DOUBLE" },
      ],
      rows: [
        ["east", 4, [2, 4]],
        ["east", 4, [2, 5]],
        ["east", 4, [2]],
      ],
    }
    const built = buildCustomOption(
      {
        xAxis: { type: "category" },
        yAxis: { type: "value" },
        series: { type: "bar", encode: { x: "team", y: "amount" } },
      },
      [result],
      false,
    )
    const chart = echarts.init(null, undefined, {
      ssr: true,
      renderer: "svg",
      width: 400,
      height: 300,
    })
    try {
      chart.setOption(built.option)
      type Model = {
        getSeriesByIndex(i: number): {
          getData(): { getRawDataItem(i: number): unknown }
        }
      }
      const data = (chart as unknown as { getModel(): Model })
        .getModel()
        .getSeriesByIndex(0)
        .getData()
      // When each bar's item, as ECharts hands it to a click, is matched
      const picks = [0, 1, 2].map((i) => {
        const item = data.getRawDataItem(i) as unknown[]
        expect(item[2]).not.toBe(result.rows[i][2])
        return datasetPick(built.option, [result], 0, item)
      })
      // Then each resolves to its own row, never to a partial match
      expect(picks).toEqual([0, 1, 2].map((r) => pickOf(0, [r], 0)))
    } finally {
      chart.dispose()
    }
  })

  it("uses explicit series dimension aliases while reporting missing label fields", () => {
    const result = rows(
      [
        ["desk", "SYMBOL"],
        ["amount", "DOUBLE"],
      ],
      [["A", 5]],
    )
    const built = buildCustomOption(
      {
        series: {
          type: "bar",
          dimensions: ["category", "measure"],
          encode: {
            x: "category",
            y: "measure",
            itemName: "category",
            tooltip: -1,
          },
          label: { show: true, formatter: "{@measure} / {@retired} / {@[1]}" },
        },
      },
      [result],
      false,
    )
    expect(built.problems).toHaveLength(1)
    expect(built.problems[0].path).toBe("series[0].label")
    expect(built.problems[0].message).toContain('"retired"')
    expect(datasetPick(built.option, [result], 0, ["A", 5])).toEqual(
      pickOf(0, [0], 0),
    )
  })

  it("does not draw Footprint with a missing named payload column", () => {
    const result = rows(
      [
        ["desk", "SYMBOL"],
        ["amount", "DOUBLE"],
        ["sell", "DOUBLE"],
      ],
      [["A", 5, 1]],
    )
    const built = buildCustomOption(
      {
        series: {
          type: "custom",
          renderItem: "footprint",
          encode: { x: "desk", y: "amount" },
          itemPayload: { buy: "old_buy", sell: "sell" },
        },
      },
      [result],
      false,
    )
    expect(built.problems[0]?.message).toContain('"old_buy"')
    expect(built.option.series).toMatchObject([{ data: [] }])
  })

  it.each([
    ["tuples", { columns: ["desk", "old"] }],
    ["column", { column: "old" }],
    ["items", { name: "desk", value: ["amount", "old"] }],
    ["tree", { path: ["desk"], value: "amount", color: "old" }],
    [
      "lines",
      { columns: ["amount", "amount", "amount", "amount"], name: "old" },
    ],
    ["links", { source: "desk", target: "desk", value: "old" }],
    ["nodes", { source: "desk", target: "old" }],
  ])(
    "does not substitute data for a missing $rows %s column",
    (shape, fields) => {
      const result = rows(
        [
          ["desk", "SYMBOL"],
          ["amount", "DOUBLE"],
        ],
        [["A", 5]],
      )
      const built = buildCustomOption(
        { series: { type: "line", data: { $rows: { shape, ...fields } } } },
        [result],
        false,
      )
      expect(built.problems[0]?.severity).toBe("error")
      expect(built.problems[0]?.message).toContain('"old"')
      expect(built.plots?.[0]).toMatchObject({ missing: true })
      expect(built.option.series).toMatchObject([{ data: [] }])
    },
  )

  it("drops dependent series when a bound axis or authored dataset source is missing", () => {
    const result = rows(
      [
        ["desk", "SYMBOL"],
        ["amount", "DOUBLE"],
      ],
      [["A", 5]],
    )
    const built = buildCustomOption(
      {
        xAxis: [
          {
            type: "category",
            data: { $rows: { shape: "column", column: "old" } },
          },
          { type: "category" },
        ],
        dataset: {
          id: "detail",
          dimensions: ["desk", "amount"],
          source: { $rows: { columns: ["desk", "old"] } },
        },
        series: [
          { type: "bar", data: [5] },
          { type: "bar", xAxisIndex: 1, datasetId: "detail" },
          { type: "bar", xAxisIndex: 1, data: [8] },
        ],
      },
      [result],
      false,
    )
    expect(built.plots?.map((plot) => plot.missing ?? false)).toEqual([
      true,
      true,
      false,
    ])
    expect(built.option.series).toMatchObject([
      { data: [] },
      { data: [] },
      { data: [8] },
    ])
  })

  it("checks named inline encodes and nested $rows values before drawing", () => {
    const result = rows(
      [
        ["desk", "SYMBOL"],
        ["amount", "DOUBLE"],
      ],
      [["A", 5]],
    )
    const built = buildCustomOption(
      {
        series: [
          {
            type: "scatter",
            dimensions: ["desk", "amount"],
            data: { $rows: { columns: ["desk", "amount"] } },
            encode: { x: "desk", y: "previous" },
          },
          {
            type: "gauge",
            data: [
              {
                name: "Amount",
                value: { $rows: { shape: "value", column: "previous" } },
              },
            ],
          },
        ],
      },
      [result],
      false,
    )
    expect(built.problems.map((problem) => problem.path)).toEqual([
      "series[1].data[0].value",
      "series[0].dataset",
    ])
    expect(built.plots?.map((plot) => plot.missing)).toEqual([true, true])
    expect(built.option.series).toMatchObject([{ data: [] }, { data: [] }])
  })

  it("fills $rows placeholders in the shape a series needs", () => {
    // Given
    const flows = rows(
      [
        ["src", "SYMBOL"],
        ["dst", "SYMBOL"],
        ["mw", "DOUBLE"],
      ],
      [
        ["Solar", "Grid", 10],
        ["Grid", "Homes", 8],
      ],
    )

    // When
    const { option } = buildCustomOption(
      {
        series: [
          {
            type: "sankey",
            data: { $rows: { shape: "nodes", source: "src", target: "dst" } },
            links: {
              $rows: {
                shape: "links",
                source: "src",
                target: "dst",
                value: "mw",
              },
            },
          },
        ],
      },
      [flows],
      true,
    )

    // Then
    const [sankey] = option.series as { data: unknown; links: unknown }[]
    expect(sankey.data).toEqual([
      { name: "Solar" },
      { name: "Grid" },
      { name: "Homes" },
    ])
    expect(sankey.links).toEqual([
      { source: "Solar", target: "Grid", value: 10 },
      { source: "Grid", target: "Homes", value: 8 },
    ])
    expect(option.animation).toBe(false)
  })

  it("builds a tree from path columns", () => {
    // Given
    const caps = rows(
      [
        ["sector", "SYMBOL"],
        ["sym", "SYMBOL"],
        ["cap", "DOUBLE"],
      ],
      [
        ["Tech", "A", 2],
        ["Tech", "B", 3],
        ["Energy", "C", 5],
      ],
    )

    // When
    const { option } = buildCustomOption(
      {
        series: [
          {
            type: "treemap",
            data: {
              $rows: { shape: "tree", path: ["sector", "sym"], value: "cap" },
            },
          },
        ],
      },
      [caps],
      false,
    )

    // Then
    const [treemap] = option.series as { data: unknown }[]
    expect(treemap.data).toEqual([
      {
        name: "Tech",
        value: 5,
        children: [
          { name: "A", value: 2 },
          { name: "B", value: 3 },
        ],
      },
      { name: "Energy", value: 5, children: [{ name: "C", value: 5 }] },
    ])
  })

  it("shapes routes for a lines series", () => {
    // Given
    const routes = rows(
      [
        ["route", "STRING"],
        ["lon1", "DOUBLE"],
        ["lat1", "DOUBLE"],
        ["lon2", "DOUBLE"],
        ["lat2", "DOUBLE"],
        ["flights", "LONG"],
      ],
      [["LHR-JFK", -0.45, 51.47, -73.78, 40.64, 42]],
    )

    // When
    const { option } = buildCustomOption(
      {
        series: [
          {
            type: "lines",
            data: {
              $rows: {
                shape: "lines",
                columns: ["lon1", "lat1", "lon2", "lat2"],
                name: "route",
                value: "flights",
              },
            },
          },
        ],
      },
      [routes],
      false,
    )

    // Then
    const series = option.series as { data: unknown[] }[]
    expect(series[0].data).toEqual([
      {
        name: "LHR-JFK",
        coords: [
          [-0.45, 51.47],
          [-73.78, 40.64],
        ],
        value: 42,
      },
    ])
  })

  it("turns LONG strings into numbers in tuples", () => {
    // Given LONG values as the HTTP client returns them
    const counts = rows(
      [
        ["hour", "LONG"],
        ["day", "SYMBOL"],
      ],
      [["7", "Mon"]],
    )

    // When
    const { option } = buildCustomOption(
      {
        series: [
          {
            type: "heatmap",
            data: { $rows: { shape: "tuples", columns: ["hour", "day"] } },
          },
        ],
      },
      [counts],
      false,
    )

    // Then
    const series = option.series as { data: unknown[] }[]
    expect(series[0].data).toEqual([[7, "Mon"]])
  })

  it("keeps headerless SQL rows and exact IDs in chart event data", () => {
    const data = rows(
      [
        ["ts", "TIMESTAMP"],
        ["id", "LONG"],
      ],
      [
        ["2026-01-01T00:00:00Z", "9007199254740993"],
        ["2026-01-02T00:00:00Z", "9007199254740992"],
      ],
    )
    const { option } = buildCustomOption(
      {
        xAxis: { type: "time" },
        yAxis: { type: "value" },
        series: [
          { type: "scatter", datasetId: "q0", encode: { x: "ts", y: "id" } },
        ],
      },
      [data],
      false,
    )
    const chart = echarts.init(null, undefined, {
      renderer: "svg",
      ssr: true,
      width: 640,
      height: 360,
    })
    try {
      chart.setOption(option)
      expect(option.dataset).toMatchObject([
        { id: "q0", sourceHeader: false, source: data.rows },
      ])
      expect(chart.getOption().dataset).toMatchObject([{ source: data.rows }])
    } finally {
      chart.dispose()
    }
  })

  it("preserves distinct doubles in the plotted dataset", () => {
    const measured = [[4.1], [4.1000000000000005]]
    const latency = rows([["ms", "DOUBLE"]], measured)

    // When
    const { option } = buildCustomOption({}, [latency], false)

    // Then
    const [q0] = option.dataset as { source: unknown[][] }[]
    expect(q0.source).toEqual(measured)
  })

  describe("clickable dataset rows", () => {
    const desks = rows(
      [
        ["ts", "TIMESTAMP"],
        ["desk", "SYMBOL"],
        ["pnl", "DOUBLE"],
        ["id", "LONG"],
      ],
      [
        ["2026-01-01T00:00:00.000000Z", "a", 1, "9007199254740993"],
        ["2026-01-02T00:00:00.000000Z", "b", 2, "5"],
        ["2026-01-03T00:00:00.000000Z", "a", 3, "6"],
      ],
    )
    // What ECharts draws for the first series' items: tooltip markup, labels
    // and colours.
    const drawn = (raw: Record<string, unknown>, pickable: boolean) => {
      const { option, problems } = buildCustomOption(
        raw,
        [desks],
        false,
        pickable,
      )
      const chart = echarts.init(null, undefined, {
        renderer: "svg",
        ssr: true,
        width: 640,
        height: 360,
      })
      try {
        chart.setOption(option)
        const series = (
          chart as unknown as {
            getModel(): {
              getSeriesByIndex(i: number): {
                formatTooltip(i: number, multiple: boolean): unknown
                getData(): {
                  count(): number
                  mapDimensionsAll(key: string): string[]
                  getItemVisual(i: number, key: string): { fill?: string }
                }
              }
            }
          }
        )
          .getModel()
          .getSeriesByIndex(0)
        const data = series.getData()
        return {
          problems,
          labels: data.mapDimensionsAll("defaultedLabel"),
          items: Array.from({ length: data.count() }, (_, i) => ({
            tooltip: JSON.stringify(series.formatTooltip(i, false)),
            fill: data.getItemVisual(i, "style")?.fill,
          })),
        }
      } finally {
        chart.dispose()
      }
    }

    it.each([
      [
        "points over time, with an axis tooltip",
        {
          xAxis: { type: "time" },
          yAxis: {},
          tooltip: { trigger: "axis" },
          series: [
            { type: "scatter", datasetId: "q0", encode: { x: "ts", y: "pnl" } },
          ],
        },
      ],
      [
        "bars behind a filter",
        {
          dataset: [
            {
              id: "a",
              fromDatasetId: "q0",
              transform: {
                type: "filter",
                config: { dimension: "desk", "=": "a" },
              },
            },
          ],
          xAxis: { type: "category" },
          yAxis: {},
          series: [
            { type: "bar", datasetId: "a", encode: { x: "desk", y: "pnl" } },
          ],
        },
      ],
      [
        "ranges of times by category, which tooltip every column",
        {
          xAxis: { type: "time" },
          yAxis: { type: "category" },
          series: [
            {
              type: "custom",
              renderItem: "barRange",
              datasetId: "q0",
              encode: { x: ["ts", "ts"], y: "desk" },
            },
          ],
        },
      ],
      [
        "a heatmap coloured by its last column",
        {
          xAxis: { type: "category" },
          yAxis: { type: "category" },
          visualMap: { min: 0, max: 10 },
          series: [
            {
              type: "heatmap",
              datasetId: "q0",
              encode: { x: "ts", y: "desk" },
            },
          ],
        },
      ],
      [
        "bars without an encoding",
        {
          xAxis: { type: "category" },
          yAxis: {},
          series: [{ type: "bar", datasetId: "q0" }],
        },
      ],
      [
        "a pie",
        {
          series: [
            {
              type: "pie",
              datasetId: "q0",
              encode: { itemName: "desk", value: "pnl" },
              label: { formatter: "{@desk}: {@pnl}" },
            },
          ],
        },
      ],
    ])("draws %s as it does without them", (_name, raw) => {
      // Given / When / Then
      expect(drawn(raw, true)).toEqual(drawn(raw, false))
    })

    it("keeps each statement's rows as they are", () => {
      // Given / When
      const { option } = buildCustomOption({}, [desks], false, true)

      // Then
      const [q0] = option.dataset as {
        dimensions: { name: string }[]
        source: unknown[][]
      }[]
      expect(q0.dimensions.map((d) => d.name)).toEqual([
        "ts",
        "desk",
        "pnl",
        "id",
      ])
      expect(q0.source[0]).toHaveLength(4)
    })

    // The raw rows ECharts reports for a series' items, as a click does.
    const clickedRows = (
      raw: Record<string, unknown>,
      statements = [desks],
    ) => {
      const { option } = buildCustomOption(raw, statements, false, true)
      const chart = echarts.init(null, undefined, {
        renderer: "svg",
        ssr: true,
        width: 640,
        height: 360,
      })
      try {
        chart.setOption(option)
        const data = (
          chart as unknown as {
            getModel(): {
              getSeriesByIndex(i: number): {
                getData(): {
                  count(): number
                  getRawDataItem(i: number): unknown
                }
              }
            }
          }
        )
          .getModel()
          .getSeriesByIndex(0)
          .getData()
        return {
          option,
          values: Array.from({ length: data.count() }, (_, i) =>
            data.getRawDataItem(i),
          ),
        }
      } finally {
        chart.dispose()
      }
    }

    it("matches a clicked row behind a filter to its statement row", () => {
      // Given a bar series over the rows of desk "a" only
      const { option, values } = clickedRows({
        dataset: [
          {
            id: "a",
            fromDatasetId: "q0",
            transform: {
              type: "filter",
              config: { dimension: "desk", "=": "a" },
            },
          },
        ],
        xAxis: { type: "category" },
        yAxis: {},
        series: [
          {
            type: "bar",
            datasetId: "a",
            encode: { x: "id", y: "pnl", itemName: "desk" },
          },
        ],
      })

      // When / Then each item maps to its own row, drawn from the item name
      expect(values.map((v) => datasetPick(option, [desks], 0, v))).toEqual([
        pickOf(0, [0], 1),
        pickOf(0, [2], 1),
      ])
    })

    it("takes every identical row and the category column", () => {
      // Given two identical rows on a category axis
      const twice = rows(
        desks.columns.map((c): [string, string] => [c.name, c.type]),
        [desks.rows[1], desks.rows[1]] as never,
      )
      const { option, values } = clickedRows(
        {
          xAxis: { type: "category" },
          yAxis: {},
          series: [
            { type: "bar", datasetId: "q0", encode: { x: "desk", y: "pnl" } },
          ],
        },
        [twice],
      )

      // When / Then
      expect(datasetPick(option, [twice], 0, values[0])).toEqual(
        pickOf(0, [0, 1], 1),
      )
    })

    it("has no drawn column on a time axis, and no pick for an unknown row", () => {
      // Given points over time
      const { option, values } = clickedRows({
        xAxis: { type: "time" },
        yAxis: {},
        series: [
          { type: "line", datasetId: "q0", encode: { x: "ts", y: "pnl" } },
        ],
      })

      // When / Then
      expect(datasetPick(option, [desks], 0, values[1])).toEqual(pickOf(0, [1]))
      expect(
        datasetPick(option, [desks], 0, ["x", "y", 0, "0"]),
      ).toBeUndefined()
    })
  })
})

describe("binding diagnostics on the agent wire", () => {
  const desks = rows(
    [
      ["desk", "SYMBOL"],
      ["pnl", "DOUBLE"],
    ],
    [["West", 5]],
  )
  const filtered = (dimension: unknown) => ({
    dataset: {
      id: "f",
      fromDatasetId: "q0",
      transform: { type: "filter", config: { dimension, ">": 0 } },
    },
    series: { type: "bar", datasetId: "f", encode: { x: "desk", y: "pnl" } },
  })
  const fromRows = (spec: Record<string, unknown>) => ({ $rows: spec })

  // Shared: in full to any reader. Detail: in full with read access only.
  // Generic: a configuration message with read access, never the value.
  it.each([
    [
      "an authored encode column",
      { series: { type: "bar", encode: { x: "desk", y: "retired" } } },
      'Column "retired" is not in dataset "q0".',
      "shared",
    ],
    [
      "an authored filter column",
      filtered("retired"),
      'Filter column "retired" was not found in dataset "q0".',
      "shared",
    ],
    [
      "an authored dataset that is missing",
      { series: { type: "bar", datasetId: "retired" } },
      'Dataset "retired" was not found.',
      "shared",
    ],
    [
      "an authored column of a dataset filled from the rows",
      {
        dataset: { id: "d", source: fromRows({ columns: ["desk", "pnl"] }) },
        series: { type: "bar", datasetId: "d", encode: { x: 0, y: "retired" } },
      },
      'Column "retired" is not in dataset "d".',
      "detail",
    ],
    [
      "an encode column read from the rows",
      {
        series: {
          type: "bar",
          encode: {
            x: "desk",
            y: fromRows({ shape: "column", column: "desk" }),
          },
        },
      },
      'Column "West" is not in dataset "q0".',
      "generic",
    ],
    [
      "a filter column read from the rows",
      filtered(fromRows({ shape: "value", column: "pnl" })),
      'Filter column 5 was not found in dataset "q0".',
      "generic",
    ],
    [
      "a dataset index read from the rows",
      {
        series: {
          type: "bar",
          datasetIndex: fromRows({ shape: "value", column: "pnl" }),
        },
      },
      "Dataset at index 5 was not found.",
      "generic",
    ],
  ])("reports %s", (_, option, message, sharing) => {
    // Given a chart whose series names a column or dataset that is not there
    const prepared = prepareCustomOption(option, {
      colors: darkTheme.color,
      statements: [desks],
      live: false,
    })
    const problem = problemsOf(prepared).find(
      ({ path }) => path === "series[0].dataset",
    )
    // The pane and the chart editor's Check name it
    expect(problem?.message).toContain(message)

    // When agents with and without the 'read' permission read the report
    const report = {
      kind: "custom" as const,
      status: "refused" as const,
      drawn: {},
      problems: [problem!],
      at: Date.now(),
    }
    const [withRead] = renderReportWire(report, true).problems
    const withoutRead = renderReportWire(report, false)

    // Then a render-time diagnostic is restricted even if part is authored.
    expect(withoutRead.problems).toEqual([])
    if (sharing === "generic") {
      expect(withRead.message).not.toBe(problem!.message)
      expect(withRead.message).toContain("filled from query results")
      for (const value of ["West", "5"])
        expect(JSON.stringify([withRead, withoutRead])).not.toContain(value)
    } else expect(withRead.message).toBe(problem!.message)
  })

  it("shares a placeholder's missing dataset, which the author named", () => {
    const prepared = prepareCustomOption(
      { series: { type: "bar", data: fromRows({ query: 3, columns: ["a"] }) } },
      { colors: darkTheme.color, statements: [desks], live: false },
    )
    const report = {
      kind: "custom" as const,
      status: "refused" as const,
      drawn: {},
      problems: problemsOf(prepared),
      at: Date.now(),
    }
    expect(renderReportWire(report, true).problems).toContainEqual({
      path: "series[0].data",
      severity: "error",
      message:
        'Dataset "q3" was not found. Choose an existing dataset or restore its query.',
    })
  })
})

describe("graphic bindings", () => {
  const kpi = rows([["total", "DOUBLE"]], [[42]])
  const text = (value: unknown) => ({ type: "text", style: { text: value } })

  it("keeps the exact LONG in graphic text and a number for its coordinate", () => {
    // Given a LONG that the query returns as exact text
    const result = rows([["reading", "LONG"]], [["9007199254740993"]])
    const reading = { $rows: { query: 0, shape: "value", column: "reading" } }

    // When the scalar feeds a text graphic and its coordinate
    const { option } = buildCustomOption(
      { graphic: { elements: [{ ...text(reading), x: reading }] } },
      [result],
      false,
    )

    // Then neither field loses the representation its renderer expects
    expect(option.graphic).toMatchObject({
      elements: [
        { style: { text: "9007199254740993" }, x: 9_007_199_254_740_992 },
      ],
    })
  })

  it("records the statement each bound graphic value comes from", () => {
    // Given a heading and two values bound from different statements, one to
    // a column the statement does not have
    const built = buildCustomOption(
      {
        graphic: {
          elements: [
            text("Desk P&L"),
            text({ $rows: { query: 1, shape: "value", column: "total" } }),
            text({ $rows: { query: 0, shape: "value", column: "gone" } }),
          ],
        },
      },
      [kpi, kpi],
      false,
    )

    // Then each bound value names its statement, and whether it bound
    expect(built.graphicBindings).toEqual([
      { path: "graphic.elements[1].style.text", query: 1, failed: false },
      { path: "graphic.elements[2].style.text", query: 0, failed: true },
    ])
    expect(built.option.graphic).toMatchObject({
      elements: [{}, { style: { text: 42 } }, {}],
    })
  })

  describe("the statement index a bound value names", () => {
    const path = "graphic.elements[0].style.text"
    const check = (rowsSpec: Record<string, unknown>) =>
      prepareCustomOption(
        { graphic: { elements: [text({ $rows: rowsSpec })] } },
        { colors: darkTheme.color, statements: [kpi, kpi], live: false },
      )
    const value = { shape: "value", column: "total" }

    it.each([
      ["omitted, the first statement", value, 0],
      ["0", { ...value, query: 0 }, 0],
      ["1", { ...value, query: 1 }, 1],
    ])("binds a numeric index: %s", (_, rowsSpec, query) => {
      const prepared = check(rowsSpec)
      expect(problemsOf(prepared)).toEqual([])
      expect(prepared.built.graphicBindings).toEqual([
        { path, query, failed: false },
      ])
      expect(prepared.built.option.graphic).toMatchObject({
        elements: [{ style: { text: 42 } }],
      })
    })

    it.each([
      ["a quoted index", "0"],
      ["a quoted later index", "1"],
      ["null", null],
      ["a boolean", false],
      ["a list", [0]],
      ["an object", { index: 0 }],
      ["a negative index", -1],
      ["a fractional index", 0.5],
    ])("rejects %s instead of coercing it", (_, query) => {
      // Given a KPI whose index is not a whole number from 0
      const prepared = check({ ...value, query })

      // Then Check names the setting at the placeholder, the value is not
      // bound, and the graphic's source is marked failed
      expect(problemsOf(prepared)).toEqual([
        {
          path,
          severity: "error",
          structural: true,
          message:
            "$rows query must be a statement index: a whole number from 0, without quotes.",
        },
      ])
      expect(prepared.built.graphicBindings).toEqual([
        { path, query: -1, failed: true },
      ])
      expect(JSON.stringify(prepared.built.option.graphic)).not.toContain("42")
    })

    it("still says a numeric index past the statements was not found", () => {
      expect(problemsOf(check({ ...value, query: 2 }))).toEqual([
        expect.objectContaining({
          path,
          severity: "error",
          message:
            'Dataset "q2" was not found. Choose an existing dataset or restore its query.',
        }),
      ])
    })
  })

  it("records none for literal graphics or series data", () => {
    const built = buildCustomOption(
      {
        graphic: [text("Heading")],
        series: { type: "line", data: { $rows: { columns: ["total"] } } },
      },
      [kpi],
      false,
    )
    expect(built.graphicBindings).toEqual([])
  })
})

describe("what the pane learns from an applied option", () => {
  const desks = (amounts: (number | null)[]): StatementRows => ({
    columns: [
      { name: "label", type: "SYMBOL" },
      { name: "a", type: "DOUBLE" },
    ],
    rows: amounts.map((amount, i) => [`L${i}`, amount]),
  })
  const countries = rows(
    [
      ["country", "SYMBOL"],
      ["v", "DOUBLE"],
    ],
    ["France", "Germany"].map((name, i) => [name, i + 1]),
  )
  const books = (count: number) =>
    rows(
      [
        ["region", "SYMBOL"],
        ["pnl", "DOUBLE"],
      ],
      Array.from({ length: count }, (_, i) => [`R${i}`, i + 1]),
    )
  const axes = { xAxis: { type: "category" }, yAxis: { type: "value" } }
  const highAmounts = {
    ...axes,
    dataset: {
      id: "high",
      fromDatasetId: "q0",
      transform: { type: "filter", config: { dimension: "a", ">": 3 } },
    },
    series: { type: "bar", datasetId: "high", encode: { x: "label", y: "a" } },
  }
  const treemap = {
    series: {
      type: "treemap",
      data: { $rows: { shape: "tree", path: ["region"], value: "pnl" } },
    },
  }

  it.each([
    [
      "a world map",
      {
        series: {
          type: "map",
          map: "world",
          data: { $rows: { shape: "items", name: "country", value: "v" } },
        },
      },
      [countries],
      { drawsSeries: true, hasItems: true },
    ],
    [
      "a filter keeping some rows",
      highAmounts,
      [desks([1, 5])],
      { drawsSeries: true, hasItems: true },
    ],
    [
      "a filter keeping no rows",
      highAmounts,
      [desks([1, 2])],
      { drawsSeries: false, hasItems: false },
    ],
    [
      "only NULL values",
      {
        ...axes,
        series: {
          type: "bar",
          datasetId: "q0",
          encode: { x: "label", y: "a" },
        },
      },
      [desks([null])],
      { drawsSeries: false, hasItems: true },
    ],
    ["a treemap", treemap, [books(2)], { drawsSeries: true, hasItems: true }],
    [
      "a treemap of no rows",
      treemap,
      [books(0)],
      { drawsSeries: false, hasItems: false },
    ],
  ])(
    "finds whether %s has an item to draw",
    async (_, option, statements, expected) => {
      // Given an option ECharts applied
      await ensureMaps(["world"])
      const built = buildCustomOption(option, statements, false)
      expect(built.problems).toEqual([])
      const chart = echarts.init(null, undefined, {
        ssr: true,
        renderer: "svg",
        width: 400,
        height: 300,
      })
      try {
        chart.setOption(built.option)

        // Then the pane knows whether to show the chart or its empty state
        expect(customRenderData(chart, built.plots ?? [])).toEqual(expected)
      } finally {
        chart.dispose()
      }
    },
  )
})
