import { describe, expect, it } from "vitest"
import { darkColors, lightColors, withAlpha } from "../../../../theme"
import {
  chordOption,
  footprintOption,
  gaugeOption,
  graphOption,
  liquidityHeatmapOption,
  mapOption,
  sankeyOption,
  stateTimelineOption,
  sunburstOption,
  treemapOption,
  volumeProfileOption,
} from "./visualOptions"
import * as echarts from "echarts"
import { fitLayout } from "../CellChart/fitLayout"
import { ensureMaps } from "../customChart/maps"
import { createQuestdbTheme } from "../CellChart/questdbTheme"
import { fitGauge } from "./fitGauge"
import { sparklineGeometry, statTiles } from "./StatTiles"
import { visualDraw } from "./visualOutcome"
import { bulletRows } from "./Bullets"
import { interactionEvents } from "../interactions/chartInteractions"
import type { StatementRows } from "./statementRows"
import {
  VISUAL_TYPES,
  type VisualConfig,
  type VisualType,
} from "../CellChart/chartTypes"
import {
  columnToneColor,
  type ColumnFormats,
} from "../../../../utils/formats/columnFormat"
import { renderReportWire } from "../renderReports"

const rows = (
  columns: [string, string][],
  data: StatementRows["rows"],
): StatementRows => ({
  columns: columns.map(([name, type]) => ({ name, type })),
  rows: data,
})

const rawCategories = [null, "", "NULL", "desk"]
const distinctLabels = ["(null)", "(empty)", "NULL", "desk"]

it("reports a missing optional column in a saved visual with an implicit source", () => {
  const visual: VisualConfig = {
    type: "gauge",
    columns: { value: "amount", label: "desk" },
  }
  const renamed = rows(
    [
      ["desk_name", "SYMBOL"],
      ["amount", "DOUBLE"],
    ],
    [["A", 5]],
  )
  const draw = visualDraw({
    statements: [renamed],
    visual,
    colors: lightColors,
    formats: {},
    mapStatus: "ready",
  })
  expect(draw.outcome.status).toBe("drawn")
  const problem = draw.outcome.problems.find((entry) =>
    entry.message.includes("desk"),
  )
  expect(problem).toMatchObject({ severity: "warning" })
})

const hierarchies = { treemap: treemapOption, sunburst: sunburstOption }
const flowsByType = {
  graph: graphOption,
  sankey: sankeyOption,
  chord: chordOption,
}
const groupedVisuals = [
  ...Object.keys(hierarchies),
  ...Object.keys(flowsByType),
  "stateTimeline",
  "uptime",
]

it.each(VISUAL_TYPES.filter((type) => groupedVisuals.includes(type)))(
  "keeps %s groups distinct for NULL, empty text, and ordinary text",
  (type) => {
    // Given independent SQL values that previously shared a display string.
    if (type === "treemap" || type === "sunburst") {
      const statements = [
        rows(
          [
            ["kind", "VARCHAR"],
            ["amount", "INT"],
          ],
          rawCategories.map((v, i) => [v, i + 1]),
        ),
      ]
      const { option } = hierarchies[type]({
        visual: { type, columns: { path: ["kind"], value: "amount" } },
        statements,
        colors: lightColors,
        formats: {},
      })
      // Then each group keeps its own total and selection.
      const nodes = series(option)[0].data as { name: string; value: number }[]
      expect(nodes.map(({ name, value }) => [name, value])).toEqual(
        distinctLabels.map((label, i) => [label, i + 1]),
      )
      expect(
        nodes.map((node) => clickWrites(statements, undefined, node)),
      ).toEqual(["null", "''", "'NULL'", "'desk'"])
    } else if (type === "graph" || type === "sankey" || type === "chord") {
      const statements = [
        rows(
          [
            ["src", "VARCHAR"],
            ["dst", "VARCHAR"],
            ["amount", "INT"],
          ],
          rawCategories.map((v, i) => [
            v,
            i === 3 ? "end" : rawCategories[i + 1],
            i + 1,
          ]),
        ),
      ]
      const { option } = flowsByType[type]({
        visual: { type, columns: { from: "src", to: "dst", value: "amount" } },
        statements,
        colors: lightColors,
        formats: {},
      })
      // Then the NULL-to-empty edge joins distinct nodes and is not a cycle.
      const [flow] = series(option)
      const nodes = flow.data as { name: string; id?: string }[]
      const links = flow.links as {
        source: string
        target: string
        value: number
      }[]
      expect(nodes.map(({ name }) => name)).toEqual([...distinctLabels, "end"])
      expect(links[0]).toMatchObject({
        source: nodes[0].id,
        target: nodes[1].id,
        value: 1,
      })
      expect(links[0].source).not.toBe(links[0].target)
    } else {
      const statements = [
        rows(
          [
            ["ts", "TIMESTAMP"],
            ["end", "TIMESTAMP"],
            ["lane", "VARCHAR"],
            ["state", "VARCHAR"],
          ],
          rawCategories.map((v) => [
            wallTime,
            "2026-01-01T11:00:00.000Z",
            v,
            v,
          ]),
        ),
      ]
      const result = visualDraw({
        visual: {
          type,
          columns: { time: "ts", end: "end", lane: "lane", state: "state" },
        },
        statements,
        colors: lightColors,
        formats: {},
        mapStatus: "ready",
      })
      // Then all four interval identities survive in both lanes and state groups.
      if (type === "uptime") {
        if (result.read?.kind !== "uptime")
          throw new Error("Missing Uptime lanes")
        expect(result.read.read.states).toHaveLength(4)
        expect([...result.read.read.laneRows.values()]).toEqual([
          [0],
          [1],
          [2],
          [3],
        ])
      } else {
        expect(result.outcome.drawn).toMatchObject({
          lanes: 4,
          states: 4,
          segments: 4,
        })
      }
    }
  },
)

it.each([
  ["stat", "value", "value"],
  ["gauge", "value", "value"],
  ["map", "region", "Country"],
  ["liquidityHeatmap", "time", "time"],
  ["volumeProfile", "price", "Price"],
  ["footprint", "time", "time"],
] as const)(
  "keeps the authored %s mapping separate from the local column list",
  (type, role, label) => {
    // Given a local author viewing a stale mapping
    const configured = `${label}: column "previous" not found.`
    const visual = { type, columns: { [role]: "previous" } }
    const statements = [rows([["current", "DOUBLE"]], [[1]])]

    // When the visual reports which part of the configuration needs attention
    const { outcome } = visualDraw({
      visual,
      statements,
      mapStatus: "ready",
      colors: lightColors,
      formats: {},
    })

    // Then the console retains the full explanation and records the authored part separately.
    expect(outcome.message).toBe(`${configured} Columns: current.`)
    expect(outcome.problems[0]).toEqual({
      message: outcome.message,
      severity: "error",
      structural: configured,
    })
  },
)

const series = (option: unknown) =>
  (option as { series: Record<string, unknown>[] }).series

const fixedPoint = [["value", "DECIMAL(20,2)"]] as [string, string][]
const decimalRows = ["0.70", "0.35"]
const preciseLong = "9007199254740993"
const fractions = (
  columns: [string, string][],
  prefix: (i: number) => unknown[],
) =>
  rows(
    [...columns, ...fixedPoint],
    decimalRows.map(
      (v, i) => [...prefix(i), v] as StatementRows["rows"][number],
    ),
  )
const hierarchyRows = fractions(
  [
    ["group", "SYMBOL"],
    ["leaf", "SYMBOL"],
  ],
  () => ["group", "leaf"],
)
const flowRows = fractions(
  [
    ["source", "SYMBOL"],
    ["target", "SYMBOL"],
  ],
  (i) => ["origin", `destination ${i}`],
)
const wallTime = "2026-01-01T10:00:00.000Z"
const timeRows = fractions(
  [
    ["time", "TIMESTAMP"],
    ["price", "DOUBLE"],
  ],
  () => [wallTime, 100],
)
const longRows = rows([["value", "LONG"]], [[preciseLong]])

type PrecisionCase = {
  visual?: Omit<VisualConfig, "type">
  result: StatementRows
  expect: string
}
const visualCases = {
  stat: "Stat Tiles were excluded from this change",
  gauge: { result: longRows, expect: preciseLong },
  bullet: { result: longRows, expect: preciseLong },
  orderBook: {
    result: rows(
      [
        ["side", "SYMBOL"],
        ["price", "DOUBLE"],
        ["size", "LONG"],
      ],
      [["buy", 100, preciseLong]],
    ),
    expect: preciseLong,
  },
  stateTimeline: "states and timestamps have their own display formats",
  uptime: "state percentages are computed from time spans",
  treemap: {
    visual: { columns: { path: ["group", "leaf"], value: "value" } },
    result: hierarchyRows,
    expect: "1.05",
  },
  sunburst: {
    visual: { columns: { path: ["group", "leaf"], value: "value" } },
    result: hierarchyRows,
    expect: "1.05",
  },
  graph: { result: flowRows, expect: "1.05" },
  sankey: { result: flowRows, expect: "1.05" },
  chord: { result: flowRows, expect: "1.05" },
  map: {
    visual: { columns: { region: "country", value: "value" } },
    result: fractions([["country", "SYMBOL"]], (i) => [
      i === 0 ? "DE" : "Germany",
    ]),
    expect: "1.05",
  },
  liquidityHeatmap: { result: timeRows, expect: "0.70" },
  volumeProfile: {
    visual: { columns: { price: "price", value: "value" } },
    result: fractions(
      [
        ["time", "TIMESTAMP"],
        ["price", "LONG"],
      ],
      () => [wallTime, preciseLong],
    ),
    expect: "1.05",
  },
  footprint: {
    result: rows(
      [
        ["time", "TIMESTAMP"],
        ["price", "LONG"],
        ["buy", "INT"],
        ["sell", "INT"],
      ],
      [[wallTime, preciseLong, 4, 5]],
    ),
    expect: "9,007,199,254,740,993",
  },
  planTree: "query plans display text",
} satisfies Record<VisualType, PrecisionCase | string>

it.each(VISUAL_TYPES.filter((type) => typeof visualCases[type] !== "string"))(
  "reads %s numbers without the plotting conversion",
  (type) => {
    // Given a fixed-point result with exact totals or a LONG above the double boundary.
    const fixture: PrecisionCase | string = visualCases[type]
    if (typeof fixture === "string") return
    // When the configured visual builds the marks and their display.
    const { read, outcome } = visualDraw({
      visual: { type, ...fixture.visual },
      statements: [fixture.result],
      mapStatus: "ready",
      colors: lightColors,
      formats: {
        value: { kind: "text" },
        ...(type === "volumeProfile" && {
          price: { kind: "number", compact: true },
        }),
      },
    })
    expect(outcome.status).toBe("drawn")
    if (read?.kind === "bullet") {
      expect(read.read.rows.rows[0][read.read.valueIdx]).toBe(fixture.expect)
      return
    }
    if (read?.kind === "orderBook") {
      expect(read.read.bids.levels[0].rawSize).toBe(fixture.expect)
      return
    }
    if (read?.kind !== "echarts") throw new Error("Expected an ECharts visual")
    const [draw] = series(read.option)
    const [mark] = draw.data as {
      name: string
      value: unknown
      tip?: string
      children?: { value: number }[]
    }[]
    const tooltip = read.option.tooltip as {
      formatter?: (p: unknown) => string
    }
    const label = draw.label as
      | { formatter?: (p: unknown) => string }
      | undefined
    const datum = {
      name: mark.name,
      data: mark,
      value: mark.value,
      dataType: "node",
    }
    const detail = draw.detail as
      | { formatter?: (v: unknown) => string }
      | undefined
    const itemTooltip = draw.tooltip as
      | { valueFormatter?: (v: unknown, index: number) => string }
      | undefined
    // Then the chart's tooltip or label shows the exact digits (and keeps the plot numeric).
    const text =
      mark.tip ??
      detail?.formatter?.(mark.value) ??
      tooltip?.formatter?.(datum) ??
      itemTooltip?.valueFormatter?.(mark.value, 0)
    expect(text).toContain(fixture.expect)
    const report = renderReportWire(
      { ...outcome, kind: "visual", at: Date.now() },
      true,
    )
    if (type === "gauge") {
      expect(mark.value).toBe(Number(preciseLong))
      expect(report.drawn).toMatchObject({
        max: Number(preciseLong),
        value: Number(preciseLong),
        rawValue: preciseLong,
      })
      expect(read.option.graphic).toMatchObject([
        {},
        { style: { text: preciseLong } },
      ])
    }
    if (type === "liquidityHeatmap" || type === "map") {
      expect(read.option.visualMap).toMatchObject({
        text: type === "map" ? ["1.05", "1.05"] : ["0.70", "0.35"],
      })
    }
    if (type === "volumeProfile")
      expect(report.drawn?.pointOfControl).toBe(preciseLong)
    if (type === "treemap" || type === "sunburst") {
      const leaf = mark.children![0]
      expect(
        tooltip.formatter?.({ ...datum, value: leaf.value, data: leaf }),
      ).toContain("1.05")
      expect(mark.value).toBe(1.0499999999999998)
      if (type === "treemap")
        expect(
          label?.formatter?.({ ...datum, value: leaf.value, data: leaf }),
        ).toContain("1.05")
    }
    if (type === "graph" || type === "chord" || type === "sankey") {
      const [edge] = draw.links as { value: number }[]
      expect(edge.value).toBe(0.7)
      expect(
        tooltip.formatter?.({
          ...datum,
          data: edge,
          value: edge.value,
          dataType: "edge",
        }),
      ).toContain("0.70")
    }
  },
)

it.each(["treemap", "sunburst"] as const)(
  "sizes %s by absolute leaf totals while displaying signed totals",
  (type) => {
    // Given a group with gains and losses, including two rows in the same leaf
    const statement = rows(
      [
        ["desk", "SYMBOL"],
        ["book", "SYMBOL"],
        ["pnl", "DOUBLE"],
      ],
      [
        ["X", "A", 110],
        ["X", "A", -10],
        ["X", "B", -80],
        ["Y", "C", 30],
        ["Y", "D", -50],
      ],
    )

    // When both levels of the hierarchy are drawn
    const { option } = hierarchies[type]({
      visual: { type, columns: { path: ["desk", "book"], value: "pnl" } },
      statements: [statement],
      colors: lightColors,
      formats: {},
    })
    const [tree] = series(option)
    type Node = { name: string; value: number; children?: Node[] }
    const [x, y] = tree.data as Node[]
    const params = (data: Node) => ({
      name: data.name,
      value: data.value,
      data,
    })
    const tooltip = (option!.tooltip as { formatter: (p: unknown) => string })
      .formatter

    // Then parent and child sizes agree, and labels and tooltips preserve the net amounts
    expect([x.value, y.value]).toEqual([180, 80])
    expect(x.children?.map(({ value }) => value)).toEqual([100, 80])
    expect(y.children?.map(({ value }) => value)).toEqual([30, 50])
    expect(tooltip(params(x))).toBe("<b>X</b><br/>20")
    expect(tooltip(params(y))).toBe("<b>Y</b><br/>-20")
    const loss = x.children![1]
    expect(tooltip(params(loss))).toBe("<b>B</b><br/>-80")
    if (type === "treemap") {
      const label = tree.label as { formatter: (p: unknown) => string }
      expect(label.formatter(params(loss))).toBe("{name|B}\n{value|-80}")
    }
  },
)

it.each([treemapOption, sunburstOption])(
  "compares a hierarchy color reading before conversion",
  (build) => {
    // Given a DECIMAL just below a threshold that rounds to the threshold when plotted.
    const statements = [
      rows(
        [
          ["group", "SYMBOL"],
          ["value", "DOUBLE"],
          ["change", "DECIMAL(24,20)"],
        ],
        [
          ["lower", 1, "0.99999999999999999999"],
          ["equal", 1, "1.00000000000000000000"],
        ],
      ),
    ]
    const { option } = build({
      visual: {
        type: build === treemapOption ? "treemap" : "sunburst",
        columns: { path: ["group"], value: "value", change: "change" },
      },
      statements,
      colors: lightColors,
      formats: {
        change: {
          kind: "text",
          baseTone: "blue",
          thresholds: [{ value: 1, tone: "red" }],
        },
      },
    })
    // When both tiles are plotted at the same numeric value.
    const data = series(option)[0].data as {
      name: string
      itemStyle: { color: string }
      value: number[]
    }[]
    // Then the threshold applies only to the exact value that reaches it.
    expect(data.map((d) => d.value)).toEqual([
      [1, 1],
      [1, 1],
    ])
    const tint = (tone: "red" | "blue") => {
      const hue = columnToneColor(tone, lightColors)
      return build === treemapOption
        ? withAlpha(hue, 0.2)
        : echarts.color.lerp(0.2, [lightColors.surfaceInset, hue])
    }
    expect(data.map((d) => d.itemStyle.color)).toEqual([
      tint("blue"),
      tint("red"),
    ])
  },
)

// What a click on a data item writes, bound to `column`: that column (else
// the item's drawn column) of the rows the item was drawn from.
const clickWrites = (
  statements: StatementRows[],
  column: string | undefined,
  data: unknown,
  params: Record<string, unknown> = {},
): string | undefined => {
  const written: Record<string, string>[] = []
  interactionEvents(
    { click: { variable: "v", column } },
    (values) => written.push(values),
    () => statements,
  ).click({ componentType: "series", ...params, data }, {} as never)
  return written[0]?.v
}

it("reads the bound gauge click value from its first row, not its reading or label", () => {
  // Given a gauge with a clamped reading and a separate selection column
  const statements = [
    rows(
      [
        ["load", "DOUBLE"],
        ["station", "SYMBOL"],
      ],
      [
        [65, "east"],
        [2, "west"],
      ],
    ),
  ]
  const { option } = gaugeOption({
    visual: { type: "gauge", max: 50 },
    colors: lightColors,
    formats: {},
    statements,
  })

  // When the non-silent progress series is clicked
  const [{ data }] = series(option)
  const datum = (data as { value: number }[])[0]

  // Then the interaction uses the raw bound column
  expect(series(option)).toHaveLength(1)
  expect(datum.value).toBe(50)
  expect(clickWrites(statements, "station", datum)).toBe("'east'")
  // And with no label column an unbound click names nothing to write
  expect(clickWrites(statements, undefined, datum)).toBeUndefined()
})

it("retains a graph edge's query column for selection", () => {
  const statements = [
    rows(
      [
        ["from", "SYMBOL"],
        ["to", "SYMBOL"],
        ["weight", "INT"],
        ["route", "SYMBOL"],
      ],
      [["east", "west", 1, "r1"]],
    ),
  ]
  const { option } = graphOption({
    visual: { type: "graph" },
    colors: lightColors,
    formats: {},
    statements,
  })
  const [graph] = series(option)
  const edge = (graph.links as unknown[])[0]
  expect(clickWrites(statements, "route", edge, { dataType: "edge" })).toBe(
    "'r1'",
  )
})

it("keeps all links in a large graph without scheduling force layout", () => {
  const links = Array.from({ length: 251 }, (_, i) => [
    `from-${i}`,
    `to-${i}`,
    1,
  ])
  const { option, drawn } = graphOption({
    visual: { type: "graph" },
    colors: lightColors,
    formats: {},
    statements: [
      rows(
        [
          ["from", "SYMBOL"],
          ["to", "SYMBOL"],
          ["weight", "INT"],
        ],
        links,
      ),
    ],
  })
  expect(drawn).toEqual({ nodes: 502, links: 251 })
  expect(series(option)[0]).toMatchObject({
    layout: "circular",
    draggable: false,
  })
  expect(series(option)[0].links).toHaveLength(251)
})

describe("stateTimelineOption", () => {
  it.each([
    [
      "2024-01-12T12:00:05Z",
      "2024-01-12T12:00:25Z",
      "12:00:05–12:00:25 UTC · 20 s",
    ],
    [
      "2024-01-12T12:00:00.000000001Z",
      "2024-01-12T12:00:00.000000002Z",
      "12:00:00.000000001–12:00:00.000000002 UTC · 1 ns",
    ],
  ])(
    "shows the UTC bounds and measured duration from %s to %s",
    (start, end, detail) => {
      // Given a short outage with explicit timestamp bounds
      const { option } = stateTimelineOption({
        visual: {
          type: "stateTimeline",
          columns: { time: "ts", end: "end", state: "state" },
        },
        statements: [
          rows(
            [
              ["ts", "TIMESTAMP_NS"],
              ["end", "TIMESTAMP_NS"],
              ["state", "SYMBOL"],
            ],
            [[start, end, "Down"]],
          ),
        ],
        colors: lightColors,
        formats: {},
      })
      // When hovering the actual segment
      const data = (series(option)[0].data as { value: number[] }[])[0]
      const formatter = (
        option as { tooltip: { formatter: (params: unknown) => string } }
      ).tooltip.formatter
      // Then the interval retains its clock precision and unit.
      expect(formatter({ data, value: data.value })).toContain(detail)
    },
  )
  it("carries each segment's bound source value through time sorting", () => {
    // Given two readings for the same lane with different selection values
    const statements = [
      rows(
        [
          ["ts", "TIMESTAMP"],
          ["lane", "SYMBOL"],
          ["state", "SYMBOL"],
          ["cluster_code", "SYMBOL"],
        ],
        [
          ["2026-01-01T00:01:00Z", "host", "up", "west"],
          ["2026-01-01T00:00:00Z", "host", "up", "east"],
        ],
      ),
    ]
    const { option } = stateTimelineOption({
      visual: { type: "stateTimeline" },
      formats: {},
      colors: lightColors,
      statements,
    })

    // When each segment is clicked, then it uses the value from its own row
    const [state] = series(option)
    expect(
      (state.data as unknown[]).map((data) =>
        clickWrites(statements, "cluster_code", data),
      ),
    ).toEqual(["'east'", "'west'"])
    // And an unbound click selects the segment's lane
    expect(
      clickWrites(statements, undefined, (state.data as unknown[])[0]),
    ).toBe("'host'")
  })
  const states = rows(
    [
      ["ts", "TIMESTAMP"],
      ["robot", "SYMBOL"],
      ["state", "SYMBOL"],
    ],
    [
      ["2026-01-01T00:00:00.000000Z", "R-10", "error"],
      ["2026-01-01T00:00:00.000000Z", "R-2", "charging"],
      ["2026-01-01T00:00:00.000000Z", "R-1", "picking"],
      ["2026-01-01T01:00:00.000000Z", "R-1", "moving"],
    ],
  )

  it("escapes lane and state names in its tooltip", () => {
    // Given a lane named with markup, as any writer could ingest
    const ctx = {
      visual: { type: "stateTimeline" as const },
      statements: [
        rows(
          [
            ["ts", "TIMESTAMP"],
            ["robot", "SYMBOL"],
            ["state", "SYMBOL"],
          ],
          [["2026-01-01T00:00:00.000000Z", "<img src=x>", "<b>up"]],
        ),
      ],
      colors: lightColors,
      formats: {},
    }

    // When
    const { option } = stateTimelineOption(ctx)
    const formatter = (
      option as { tooltip: { formatter: (p: unknown) => string } }
    ).tooltip.formatter
    const html = formatter((series(option)[0].data as unknown[])[0])

    // Then
    expect(html).not.toContain("<img")
    expect(html).toContain("&lt;img src=x&gt;")
    expect(html).toContain("&lt;b&gt;up")
  })

  it("orders lanes naturally and uses exact mappings for legend, tooltip and color", () => {
    // Given
    const ctx = {
      visual: {
        type: "stateTimeline" as const,
        stateMappings: [
          {
            value: "charging",
            color: "purple" as const,
            label: "Battery <charging>",
          },
        ],
      },
      statements: [states],
      colors: lightColors,
      formats: {},
    }

    // When
    const { option } = stateTimelineOption(ctx)

    // Then
    const yAxis = (option as { yAxis: { data: string[] } }).yAxis
    expect(yAxis.data).toEqual(["R-1", "R-2", "R-10"])
    const stateSeries = series(option)
    expect(stateSeries.map((s) => s.name)).toEqual([
      "charging",
      "error",
      "moving",
      "picking",
    ])
    expect(
      stateSeries.map((s) =>
        (s.data as { value: number[] }[])[0].value.slice(2),
      ),
    ).toEqual([
      [1, 0, 1],
      [2, 1, 0],
      [0, 2, 3],
      [0, 3, 2],
    ])
    const colorOf = (name: string) =>
      (
        series(option).find((s) => s.name === name) as {
          itemStyle: { color: string }
        }
      ).itemStyle.color
    expect(colorOf("charging")).toBe(lightColors.dataSeries6)
    for (const state of ["moving", "error", "picking"]) {
      expect(colorOf(state)).toBe(lightColors.dataSeries9)
    }
    const chart = option as {
      legend: { formatter: (value: string) => string }
      tooltip: { formatter: (p: unknown) => string }
    }
    expect(chart.legend.formatter("charging")).toBe("Battery <charging>")
    expect(chart.legend.formatter("moving")).toBe("moving")
    expect(
      chart.tooltip.formatter((stateSeries[0].data as unknown[])[0]),
    ).toContain("Battery &lt;charging&gt;")
  })
})

it("sets an unbound liquidity heatmap click to the cell's time, not epoch ms", () => {
  // Given a liquidity heatmap whose click keeps the default (no column)
  const statements = [
    rows(
      [
        ["ts", "TIMESTAMP"],
        ["price", "DOUBLE"],
        ["size", "DOUBLE"],
      ],
      [["2026-01-01T00:00:00.000000Z", 100, 5]],
    ),
  ]
  const built = liquidityHeatmapOption({
    visual: { type: "liquidityHeatmap" },
    colors: lightColors,
    formats: {},
    statements,
  })
  const [cells] = built.option?.series as { data: unknown[] }[]

  // When the user clicks the cell, which ECharts gives no name
  const written = clickWrites(statements, undefined, cells.data[0], {
    name: "",
  })

  // Then the variable holds the time as a timestamp literal
  expect(written).toBe("'2026-01-01T00:00:00.000000Z'")
})

it("draws a liquidity heatmap's price line with a surface halo", () => {
  const built = liquidityHeatmapOption({
    visual: { type: "liquidityHeatmap", columns: { line: "mid" } },
    colors: darkColors,
    formats: {},
    statements: [
      rows(
        [
          ["ts", "TIMESTAMP"],
          ["price", "DOUBLE"],
          ["size", "DOUBLE"],
          ["mid", "DOUBLE"],
        ],
        [["2026-01-01T00:00:00Z", 100, 5, 100]],
      ),
    ],
  })
  // Then the light line keeps a dark edge over the brightest cells
  const line = (built.option?.series as { lineStyle?: object }[])[1]
  expect(line.lineStyle).toMatchObject({
    color: darkColors.contentPrimary,
    shadowColor: darkColors.surfaceInset,
  })
})

it("keeps a named liquidity bucket selection with the rendered row", () => {
  const statements = [
    rows(
      [
        ["ts", "TIMESTAMP"],
        ["price", "LONG"],
        ["size", "DOUBLE"],
      ],
      [["2026-01-01T00:00:00Z", "9007199254740993", 10]],
    ),
  ]
  const built = liquidityHeatmapOption({
    visual: { type: "liquidityHeatmap" },
    colors: lightColors,
    formats: {},
    statements,
  })
  const [cells] = built.option?.series as { data: unknown[] }[]
  expect(cells.data).toEqual([
    {
      value: [1767225600000, 9007199254740992, 10],
      readings: { 0: "9007199254740993", 1: undefined },
      pick: { statement: 0, rows: [0], column: 0 },
    },
  ])
  expect(clickWrites(statements, "price", cells.data[0])).toBe(
    "9007199254740993",
  )
  const tooltip = built.option?.tooltip as { formatter: (p: unknown) => string }
  expect(
    tooltip.formatter({
      data: cells.data[0],
      value: [1767225600000, 9007199254740992, 10],
    }),
  ).toContain("9,007,199,254,740,993")
})

it("retains exact leaf selections but doesn't pick among conflicting rows", () => {
  const statements = [
    rows(
      [
        ["symbol", "SYMBOL"],
        ["size", "INT"],
        ["instrument", "LONG"],
      ],
      [
        ["Alpha", 1, "9007199254740993"],
        ["Beta", 2, "101"],
        ["Beta", 3, "102"],
      ],
    ),
  ]
  const result = treemapOption({
    visual: { type: "treemap", columns: { path: ["symbol"], value: "size" } },
    colors: lightColors,
    formats: {},
    statements,
  })
  const [series] = result.option?.series as { data: unknown[] }[]
  expect(series.data[0]).toMatchObject({ name: "Alpha" })
  expect(clickWrites(statements, "instrument", series.data[0])).toBe(
    "9007199254740993",
  )
  expect(series.data[1]).toMatchObject({ name: "Beta", value: 5 })
  expect(clickWrites(statements, "instrument", series.data[1])).toBeUndefined()
  expect(clickWrites(statements, undefined, series.data[1])).toBe("'Beta'")
})

it("reports a liquidity heatmap with no drawable cells", () => {
  const result = liquidityHeatmapOption({
    visual: { type: "liquidityHeatmap" },
    colors: lightColors,
    formats: {},
    statements: [
      {
        columns: [
          { name: "ts", type: "TIMESTAMP" },
          { name: "price", type: "INT" },
          { name: "amount", type: "DOUBLE" },
        ],
        rows: [["2026-01-01T00:00:00Z", 10, null]],
      },
    ],
  })
  expect(result.option).toBeNull()
  expect(result.problems[0]?.message).toContain("No drawable liquidity")
})

it.each(["countries", "points"] as const)(
  "centers the whole world in wide and tall panels for localized %s data",
  async (mapMode) => {
    // Given a result containing only US data
    await ensureMaps(["world"])
    const countries = mapMode === "countries"
    const { option } = mapOption({
      visual: { type: "map", mapMode },
      formats: {},
      colors: lightColors,
      statements: [
        countries
          ? rows(
              [
                ["country", "SYMBOL"],
                ["value", "INT"],
              ],
              [["US", 10]],
            )
          : rows(
              [
                ["lat", "DOUBLE"],
                ["lon", "DOUBLE"],
              ],
              [
                [37, -122],
                [38, -120],
              ],
            ),
      ],
    })
    const chart = echarts.init(null, undefined, {
      renderer: "svg",
      ssr: true,
      width: 960,
      height: 260,
    })
    try {
      // When the same map is drawn, then resized to a portrait panel
      for (const size of [
        { width: 960, height: 260 },
        { width: 280, height: 520 },
      ]) {
        chart.resize(size)
        chart.setOption(fitLayout(option!, size), { notMerge: true })
        const finder = countries ? { seriesIndex: 0 } : { geoIndex: 0 }
        const [west, north] = chart.convertToPixel(finder, [-180, 83.6])
        const [east, south] = chart.convertToPixel(finder, [180, -90])
        // Then the atlas fits the plot, centered above the country color scale.
        const top = 16
        const bottom = size.height - (countries ? 40 : 16)
        expect(west).toBeGreaterThanOrEqual(23)
        expect(east).toBeLessThanOrEqual(size.width - 23)
        expect(north).toBeGreaterThanOrEqual(top - 1)
        expect(south).toBeLessThanOrEqual(bottom + 1)
        expect(Math.abs((west + east) / 2 - size.width / 2)).toBeLessThan(1)
        expect(Math.abs((north + south) / 2 - (top + bottom) / 2)).toBeLessThan(
          1,
        )
        expect(Math.min(west - 24, north - top)).toBeLessThan(1)
      }
    } finally {
      chart.dispose()
    }
  },
)

it.each([lightColors, darkColors])(
  "colors treemap leaves by the selected column format and keeps size on the tile",
  (colors) => {
    // Given two readings for the same city, with the latest temperature exactly at the threshold
    const { option } = treemapOption({
      visual: {
        type: "treemap",
        columns: {
          path: ["country", "city"],
          value: "population",
          change: "temperature",
        },
      },
      colors,
      formats: {
        population: { suffix: " people" },
        temperature: {
          baseTone: "info",
          thresholds: [{ value: 30, tone: "warning" }],
          suffix: " °C",
        },
      },
      statements: [
        rows(
          [
            ["country", "SYMBOL"],
            ["city", "SYMBOL"],
            ["population", "INT"],
            ["temperature", "INT"],
          ],
          [
            ["TR", "A", 10, 20],
            ["TR", "A", 20, 30],
            ["TR", "B", 40, 28],
          ],
        ),
      ],
    })
    // When the same leaves are drawn, labelled and hovered
    const [tree] = series(option)
    const [{ children }] = tree.data as {
      children: {
        name: string
        value: number[]
        itemStyle: { color: string }
      }[]
    }[]
    const [a, b] = children
    const label = tree.label as { formatter: (p: typeof a) => string }
    const tooltip = (
      option as unknown as { tooltip: { formatter: (p: typeof a) => string } }
    ).tooltip
    // Then size is summed and the color is evaluated separately, using the last numeric reading
    expect(a.itemStyle.color).toBe(withAlpha(colors.dataSeries3, 0.2))
    expect(b.itemStyle.color).toBe(withAlpha(colors.dataSeries9, 0.2))
    expect(label.formatter(a)).toBe("{name|A}\n{value|30 people}")
    expect(tooltip.formatter(a)).toContain("30 °C")
    expect(tooltip.formatter(a)).toContain("30 people")
  },
)

it.each([darkColors, lightColors])(
  "uses an unoutlined name and quieter value on tinted treemap tiles",
  (colors) => {
    const { option } = treemapOption({
      visual: { type: "treemap" },
      formats: {},
      colors,
      statements: [
        rows(
          [
            ["market", "SYMBOL"],
            ["volume", "INT"],
          ],
          [
            ["Alpha", 10],
            ["Beta", 10],
          ],
        ),
      ],
    })
    const { rich } = series(option)[0].label as {
      rich: Record<"name" | "value", Record<string, unknown>>
    }
    expect(rich.name).toMatchObject({
      fontSize: 13,
      fontWeight: 600,
      color: colors.contentPrimary,
    })
    expect(rich.value).toMatchObject({
      fontSize: 12,
      fontWeight: 400,
      color: colors.contentSecondary,
    })
    for (const style of [rich.name, rich.value])
      expect(style.textBorderWidth ?? 0).toBe(0)
  },
)

it("drops the value before the name as treemap tiles shrink", () => {
  // Given a single city, so resizing the stage directly controls the tile
  const { option } = treemapOption({
    visual: { type: "treemap", columns: { path: ["city"], value: "people" } },
    formats: { people: { suffix: " people" } },
    colors: darkColors,
    statements: [
      rows(
        [
          ["city", "SYMBOL"],
          ["people", "INT"],
        ],
        [["Ankara", 75]],
      ),
    ],
  })
  const chart = echarts.init(null, undefined, {
    renderer: "svg",
    ssr: true,
    width: 180,
    height: 80,
  })
  try {
    chart.setOption({ ...option, animation: false })
    // When each smaller tile fits one fewer line, hover data remains intact
    expect(chart.renderToSVGString()).toContain(">75 people<")
    chart.resize({ width: 180, height: 38 })
    expect(chart.renderToSVGString()).toContain(">Ankara<")
    expect(chart.renderToSVGString()).not.toContain(">75 people<")
    chart.resize({ width: 27, height: 80 })
    expect(chart.renderToSVGString()).not.toMatch(/<text\b/)
    chart.resize({ width: 180, height: 18 })
    expect(chart.renderToSVGString()).not.toContain(">Ankara<")
  } finally {
    chart.dispose()
  }
})

it.each([lightColors, darkColors])(
  "draws readable Sunburst labels directly on the group and formatted sector fills",
  (colors) => {
    const { option } = sunburstOption({
      visual: {
        type: "sunburst",
        columns: {
          path: ["market", "desk"],
          value: "volume",
          change: "temperature",
        },
      },
      colors,
      formats: {
        temperature: {
          thresholds: [{ value: 30, tone: "warning" }],
          suffix: " °C",
        },
      },
      statements: [
        rows(
          [
            ["market", "SYMBOL"],
            ["desk", "SYMBOL"],
            ["volume", "INT"],
            ["temperature", "INT"],
          ],
          [
            ["Europe", "West", 50, 20],
            ["Europe", "East", 50, 30],
            ["Europe", "Tiny", 1, 0],
          ],
        ),
      ],
    })
    const [chart] = series(option)
    const [group] = chart.data as {
      itemStyle: { color: string }
      label: { color: string }
      children: {
        name: string
        value: number[]
        itemStyle: { color: string }
        label: { color: string }
      }[]
    }[]
    const [west, east] = group.children
    expect(group.itemStyle.color).toBe(west.itemStyle.color)
    expect(east.itemStyle.color).toBe(
      echarts.color.lerp(0.2, [colors.surfaceInset, colors.dataSeries3]),
    )
    const luminance = (color: string) => {
      const [r, g, b] = echarts.color
        .parse(color)
        .slice(0, 3)
        .map((c) => c / 255)
        .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    for (const node of [group, ...group.children]) {
      const ink = luminance(node.label.color),
        fill = luminance(node.itemStyle.color)
      expect(
        (Math.max(ink, fill) + 0.05) / (Math.min(ink, fill) + 0.05),
      ).toBeGreaterThanOrEqual(4.5)
      expect(node.label).not.toHaveProperty("backgroundColor")
    }
    expect(chart.label).not.toHaveProperty("backgroundColor")
    expect(chart.label).toMatchObject({ textBorderWidth: 0 })
    const rendered = echarts.init(null, undefined, {
      renderer: "svg",
      ssr: true,
      width: 420,
      height: 420,
    })
    try {
      rendered.setOption({ ...option, animation: false })
      const svg = rendered.renderToSVGString()
      expect(svg).toContain(">West<")
      expect(svg).not.toContain(">Tiny<")
    } finally {
      rendered.dispose()
    }
    const tooltip = (
      option as unknown as { tooltip: { formatter: (data: unknown) => string } }
    ).tooltip
    expect(
      tooltip.formatter({
        ...east,
        treePathInfo: [{ name: "Europe" }, { name: "East" }],
      }),
    ).toContain("Europe › East</b><br/>50<br/>temperature: 30 °C")
  },
)

it("sizes World map points by magnitude when every value is negative", () => {
  const { option } = mapOption({
    visual: { type: "map" },
    formats: {},
    colors: lightColors,
    statements: [
      rows(
        [
          ["lat", "DOUBLE"],
          ["lon", "DOUBLE"],
          ["pnl", "DOUBLE"],
        ],
        [
          [37, -122, -100],
          [35, 139, -1],
          [51, 0, -0.001],
        ],
      ),
    ],
  })
  const [points] = series(option)
  const sizeOf = points.symbolSize as (value: number[]) => number
  const sizes = (points.data as { value: number[] }[]).map((d) =>
    sizeOf(d.value),
  )
  // Then the largest loss gets the largest point, and all stay within 6–24 px
  expect(sizes[0]).toBe(24)
  for (const size of sizes) {
    expect(size).toBeGreaterThanOrEqual(6)
    expect(size).toBeLessThanOrEqual(24)
  }
})

it.each([undefined, "countries", "points"] as const)(
  "requires complete totals while preserving raw points in %s map mode",
  (mapMode) => {
    // Given multiple readings for one country, with optional point coordinates
    const country = rows(
      [
        ["country", "SYMBOL"],
        ["value", "DOUBLE"],
      ],
      [
        ["DE", 2],
        ["DE", 5],
      ],
    )
    const coordinates = rows(
      [
        ["lat", "DOUBLE"],
        ["lon", "DOUBLE"],
        ["country", "SYMBOL"],
        ["value", "DOUBLE"],
      ],
      [
        [51, 13, "DE", 2],
        [52, 14, "DE", 5],
      ],
    )
    const draw = (statement: StatementRows) =>
      visualDraw({
        visual: { type: "map", mapMode },
        statements: [statement],
        mapStatus: "ready",
        colors: lightColors,
        formats: {},
      })

    // When a country map aggregates the readings, it needs the full result.
    if (mapMode !== "points") {
      const complete = draw(country)
      expect(
        complete.read?.kind === "echarts" && complete.read.option.series,
      ).toMatchObject([{ type: "map", data: [{ name: "Germany", value: 7 }] }])
      const capped = draw({ ...country, partial: true })
      expect(capped.outcome.status).toBe("refused")
      expect(capped.outcome.message).toBe(
        "Country totals require complete results. Aggregate by country in SQL or narrow the query.",
      )
      expect(capped.read).toBeNull()
    }

    // Then a capped set of coordinates still shows its points, including in older maps.
    const capped = draw({ ...coordinates, partial: true })
    if (mapMode === "countries") {
      expect(capped.outcome.status).toBe("refused")
    } else {
      expect(
        capped.read?.kind === "echarts" && capped.read.option.series,
      ).toMatchObject([
        {
          type: "effectScatter",
          data: [{ value: [13, 51, 2] }, { value: [14, 52, 5] }],
        },
      ])
    }
  },
)

it("reevaluates country matches on refresh and excludes unknown rows from the scale", () => {
  // Given an explicit country map with coordinate columns also present
  const draw = (names: string[]) =>
    mapOption({
      visual: {
        type: "map",
        mapMode: "countries",
        source: 0,
        columns: { region: "country", value: "rain", lat: "lat", lon: "lon" },
      },
      colors: darkColors,
      formats: {},
      statements: [
        rows(
          [
            ["country", "SYMBOL"],
            ["rain", "INT"],
            ["lat", "DOUBLE"],
            ["lon", "DOUBLE"],
          ],
          names.map((name, i) => [name, i + 1, 0, 0]),
        ),
      ],
    })
  // When a refresh introduces an unmatched region, only drawable values enter the scale
  expect(draw(["DE"]).problems).toEqual([])
  const partial = draw(["TUR", "DEU", "EMEA", "EMEA"])
  expect(partial.option?.visualMap).toMatchObject({ min: 1, max: 2 })
  expect(series(partial.option)[0].data).toMatchObject([
    { name: "Turkey" },
    { name: "Germany" },
  ])
  expect(partial.problems[0].severity).toBe("warning")
  expect(partial.problems[0].message).toContain("1 of 3 distinct values")
  const aliases = draw(["TR", "Turkey", "DE", "Türkiye"])
  expect(aliases.option?.visualMap).toMatchObject({ min: 3, max: 7 })
  expect(series(aliases.option)[0].data).toMatchObject([
    { name: "Turkey", value: 7 },
    { name: "Germany", value: 3 },
  ])
  // Then a completely unmatched result explains how to correct the selected column
  const unmatched = draw(["EMEA"])
  expect(unmatched.option).toBeNull()
  expect(unmatched.problems).toHaveLength(1)
  expect(unmatched.problems[0].message).toContain(
    "No countries matched “country”",
  )
  expect(draw(["France"]).problems).toEqual([])
})

it("keeps an incomplete point mapping in points mode and shows only real tooltip values", () => {
  // Given a point map over a result that could also draw a country map
  const draw = (lon?: string) =>
    mapOption({
      visual: {
        type: "map",
        mapMode: "points",
        source: 0,
        columns: { lat: "latitude", lon, label: "name", region: "country" },
      },
      colors: darkColors,
      formats: {},
      statements: [
        rows(
          [
            ["latitude", "DOUBLE"],
            ["longitude", "DOUBLE"],
            ["name", "SYMBOL"],
            ["country", "SYMBOL"],
          ],
          [[10, 20, "Station", "DE"]],
        ),
      ],
    })
  // When longitude is missing
  expect(draw().problems[0].message).toContain("Longitude")
  // Then completing the mapping draws a fixed-size point with its label alone
  const { option } = draw("longitude")
  expect(series(option)[0]).toMatchObject({
    symbolSize: 10,
    data: [{ value: [20, 10] }],
  })
  const tooltip = option?.tooltip as { formatter: (p: unknown) => string }
  expect(tooltip.formatter({ name: "Station", value: [20, 10] })).toBe(
    "Station",
  )
})

it("scales a World map's region colours over its real values, not NULL as 0", () => {
  const { option } = mapOption({
    visual: { type: "map" },
    formats: {},
    colors: lightColors,
    statements: [
      rows(
        [
          ["country", "SYMBOL"],
          ["gdp", "DOUBLE"],
        ],
        [
          ["France", 40],
          ["Germany", 50],
          ["Spain", null],
        ],
      ),
    ],
  })
  // Then the scale runs from the lowest to the highest reported value
  expect(option?.visualMap).toMatchObject({ min: 40, max: 50 })
  // And the lowest value is not drawn like a country with no data
  const noData = createQuestdbTheme(lightColors).map.itemStyle.areaColor
  const ramp = (option?.visualMap as { inRange: { color: string[] } }).inRange
    .color
  expect(ramp[0]).not.toBe(noData)
})

it("sets no variable for an unbound click on a World map point with no name", () => {
  // Given lat/lon points with no label column
  const statements = [
    rows(
      [
        ["lat", "DOUBLE"],
        ["lon", "DOUBLE"],
        ["mag", "DOUBLE"],
      ],
      [[51.5, -0.12, 3]],
    ),
  ]
  const { option } = mapOption({
    visual: { type: "map" },
    formats: {},
    colors: lightColors,
    statements,
  })
  const [points] = series(option)

  // When the user clicks a point, whose value starts with its longitude
  const written = clickWrites(
    statements,
    undefined,
    (points.data as unknown[])[0],
    { name: "", value: [-0.12, 51.5, 3] },
  )

  // Then the variable is not set to the longitude
  expect(written).toBeUndefined()
})

it("selects NULL for an unbound click on a World map point with a NULL label", () => {
  // Given lat/lon points labelled by city, one with no city
  const statements = [
    rows(
      [
        ["city", "SYMBOL"],
        ["lat", "DOUBLE"],
        ["lon", "DOUBLE"],
      ],
      [[null, 51.5, -0.12]],
    ),
  ]
  const { option } = mapOption({
    visual: { type: "map" },
    formats: {},
    colors: lightColors,
    statements,
  })
  const [points] = series(option)

  // When the user clicks that point
  const written = clickWrites(
    statements,
    undefined,
    (points.data as unknown[])[0],
    { name: "", value: [-0.12, 51.5, 1] },
  )

  // Then the variable is NULL, not the longitude
  expect(written).toBe("null")
})

it.each(["treemap", "sunburst"] as const)(
  "retains NULL selections and exact LONG totals in %s nodes",
  (type) => {
    // Given a NULL sector and a sector whose desks sum to more than 2^53
    const build = type === "treemap" ? treemapOption : sunburstOption
    const statements = [
      rows(
        [
          ["sector", "SYMBOL"],
          ["desk", "SYMBOL"],
          ["volume", "LONG"],
        ],
        [
          [null, "other", 7],
          ["tech", "main", "9007199254740993"],
          ["tech", "main", 4],
          ["tech", "side", 6],
        ],
      ),
    ]
    const { option } = build({
      visual: { type, columns: { path: ["sector", "desk"], value: "volume" } },
      formats: { volume: { kind: "number", compact: false, decimals: 0 } },
      colors: lightColors,
      statements,
    })
    const [tree] = series(option)
    type Node = { name: string; value: number; children: Node[] }
    const [nullSector, tech] = tree.data as Node[]
    const [main] = tech.children
    const params = (data: Node) => ({
      name: data.name,
      value: data.value,
      data,
    })
    const tooltip = (option!.tooltip as { formatter: (p: unknown) => string })
      .formatter

    // When a reader clicks the NULL sector or inspects the LONG measure
    const written = clickWrites(statements, undefined, nullSector, {
      name: "",
      value: 7,
    })

    // Then the selection is NULL and the labels and tooltips display the exact sums.
    expect(written).toBe("null")
    expect(main.value).toBe(9007199254740996)
    expect(tech.value).toBe(9007199254741002)
    if (type === "treemap") {
      const label = tree.label as { formatter: (p: unknown) => string }
      expect(label.formatter(params(main))).toBe(
        "{name|main}\n{value|9,007,199,254,740,997}",
      )
    }
    expect(tooltip(params(main))).toBe("<b>main</b><br/>9,007,199,254,740,997")
    expect(tooltip(params(tech))).toBe("<b>tech</b><br/>9,007,199,254,741,003")
  },
)

it("selects NULL for an unbound click on a state timeline segment of a NULL lane", () => {
  // Given a lane with no name
  const statements = [
    rows(
      [
        ["ts", "TIMESTAMP"],
        ["host", "SYMBOL"],
        ["state", "SYMBOL"],
      ],
      [["2026-01-01T00:00:00Z", null, "up"]],
    ),
  ]
  const { option } = stateTimelineOption({
    visual: { type: "stateTimeline" },
    formats: {},
    colors: lightColors,
    statements,
  })
  const [segments] = series(option)

  // When the user clicks its segment, which ECharts names ""
  const written = clickWrites(
    statements,
    undefined,
    (segments.data as unknown[])[0],
    { name: "", value: (segments.data as { value: number[] }[])[0].value },
  )

  // Then the variable is NULL, not the segment's start time
  expect(written).toBe("null")
})

it.each([false, true])(
  "counts only mappable coordinates (valid point: %s)",
  (valid) => {
    // Given a point layer with a missing coordinate and an optional valid row
    const result = mapOption({
      visual: {
        type: "map",
        mapMode: "points",
        columns: { lat: "lat", lon: "lon", label: "city", value: "magnitude" },
      },
      formats: {},
      colors: lightColors,
      statements: [
        rows(
          [
            ["city", "SYMBOL"],
            ["lat", "DOUBLE"],
            ["lon", "DOUBLE"],
            ["magnitude", "DOUBLE"],
          ],
          [
            ["Missing", null, 10, 1000],
            ...(valid ? [["Origin", 0, 0, 5]] : []),
          ],
        ),
      ],
    })

    // Then only valid rows set the scale and count, with source indexes intact
    if (valid) {
      expect(result.drawn.points).toBe(1)
      const [points] = series(result.option)
      expect(points.data).toEqual([
        {
          name: "Origin",
          value: [0, 0, 5],
          pick: { statement: 0, rows: [1], column: 0 },
        },
      ])
      expect(
        (points.symbolSize as (value: number[]) => number)([0, 0, 5]),
      ).toBe(24)
    } else {
      expect(result.option).toBeNull()
      expect(result.problems[0].message).toBe("No rows have valid coordinates.")
    }
  },
)

it("keeps a World map point with a NULL value missing, not 0", () => {
  const { option } = mapOption({
    visual: { type: "map" },
    formats: {},
    colors: lightColors,
    statements: [
      rows(
        [
          ["city", "SYMBOL"],
          ["lat", "DOUBLE"],
          ["lon", "DOUBLE"],
          ["temp", "DOUBLE"],
        ],
        [
          ["London", 51.5, -0.12, null],
          ["Paris", 48.8, 2.35, 0],
          ["Berlin", 52.5, 13.4, 10],
        ],
      ),
    ],
  })
  const [points] = series(option)
  const data = points.data as {
    value: (number | null)[]
    itemStyle?: { color?: string }
  }[]
  // Then the missing reading keeps no value and is drawn hollow
  expect(data[0].value[2]).toBeNull()
  expect(data[0].itemStyle?.color).toBe("transparent")
  // And a real 0 is drawn as a filled point
  expect(data[1].value[2]).toBe(0)
  expect(data[1].itemStyle).toBeUndefined()
  // And the tooltip shows a missing value, not 0
  const tooltip = (option?.tooltip as { formatter: (p: unknown) => string })
    .formatter
  expect(tooltip({ name: "London", value: data[0].value })).toBe("London<br/>—")
  expect(tooltip({ name: "Paris", value: data[1].value })).toBe("Paris<br/>0")
})

it("does not start World map ripples on a settled coordinate frame", () => {
  const { option } = mapOption({
    visual: { type: "map" },
    formats: {},
    colors: lightColors,
    statements: [
      rows(
        [
          ["lat", "DOUBLE"],
          ["lon", "DOUBLE"],
        ],
        [[37, -122]],
      ),
    ],
  })
  expect(series(option)[0]).toMatchObject({
    type: "effectScatter",
    showEffectOn: "emphasis",
  })
})

it("keeps the mapped point’s exact selection field separate from its coordinates", () => {
  const statements = [
    rows(
      [
        ["lat", "DOUBLE"],
        ["lon", "DOUBLE"],
        ["value", "INT"],
        ["site", "SYMBOL"],
      ],
      [[12, 34, 5, "west"]],
    ),
  ]
  const { option } = mapOption({
    visual: { type: "map" },
    formats: {},
    colors: lightColors,
    statements,
  })
  const [points] = series(option)
  expect(clickWrites(statements, "site", (points.data as unknown[])[0])).toBe(
    "'west'",
  )
})

describe("volumeProfileOption", () => {
  const common = { colors: lightColors, formats: {} }
  it("sums trades by price interval and split, including decimal boundaries and negative prices", () => {
    const visual = {
      type: "volumeProfile" as const,
      source: 0,
      priceInterval: 0.1,
      columns: { price: "px", value: "qty", group: "side" },
    }
    const statements = [
      rows(
        [
          ["px", "DOUBLE"],
          ["qty", "DOUBLE"],
          ["side", "SYMBOL"],
        ],
        [
          [100.01, 7, "B"],
          [100.04, 8, "S"],
          [100.1, 10, "B"],
          [-0.01, 3, "S"],
          [100.04, 2, "S"],
          [null, 99, "B"],
        ],
      ),
    ]
    const result = volumeProfileOption({ ...common, visual, statements })
    expect(result.drawn).toMatchObject({
      levels: 3,
      pointOfControl: "100.0–100.1",
    })
    expect(result.option?.yAxis).toMatchObject({
      data: ["100.1–100.2", "100.0–100.1", "-0.1–0.0"],
    })
    expect(result.option?.series).toMatchObject([
      { name: "B", data: [{ value: [10, 0] }, { value: [7, 1] }] },
      {
        name: "S",
        data: [{ value: [10, 1], pick: { rows: [1, 4] } }, { value: [3, 2] }],
      },
    ])
    // Without an interval, repeated raw prices still share one bar.
    const exact = volumeProfileOption({
      ...common,
      statements,
      visual: {
        ...visual,
        priceInterval: undefined,
        columns: { price: "px", value: "qty" },
      },
    })
    expect(exact.drawn.levels).toBe(4)
    expect(series(exact.option)[0].data).toMatchObject([
      { value: 10 },
      { value: 10 },
      { value: 7 },
      { value: 3 },
    ])
    expect(series(exact.option)).toHaveLength(1)
  })
  it("draws the configured volume guide without changing rounded price labels", () => {
    // Given prices that round to the same display label and a user-defined guide
    const { outcome, read } = visualDraw({
      ...common,
      mapStatus: "ready",
      references: [{ type: "line", axis: "x", kind: "number", value: 8 }],
      visual: {
        type: "volumeProfile",
        columns: { price: "price", value: "volume" },
      },
      formats: { price: { decimals: 0 } },
      statements: [
        rows(
          [
            ["price", "DOUBLE"],
            ["volume", "INT"],
          ],
          [
            [100.02, 12],
            [100.01, 5],
          ],
        ),
      ],
    })
    // Then both prices keep their labels and only the configured guide draws
    expect(outcome.status).toBe("drawn")
    if (read?.kind !== "echarts") throw new Error("Expected volume profile")
    expect(read.guideWarnings).toEqual([])
    expect(read.option.yAxis).toMatchObject({ data: ["100", "100"] })
    expect(read.option.series).toMatchObject([
      { type: "bar" },
      { markLine: { data: [{ xAxis: 8 }] } },
    ])
  })
  it("reports no point of control for two absent volumes", () => {
    const rendered = volumeProfileOption({
      ...common,
      visual: {
        type: "volumeProfile",
        columns: { price: "price", value: "volume" },
      },
      statements: [
        {
          columns: [
            { name: "price", type: "INT" },
            { name: "volume", type: "DOUBLE" },
          ],
          rows: [
            [10, null],
            [11, null],
          ],
        },
      ],
    })
    expect(rendered.drawn.pointOfControl).toBe("")
    expect(rendered.option?.series).toMatchObject([
      { data: [{ value: null }, { value: null }] },
    ])
    const series = rendered.option?.series as unknown[] | undefined
    expect(series?.[0]).not.toHaveProperty("markLine")
  })
  it("requires a selected Volume even when the result and previous mappings have buy and sell", () => {
    const result = volumeProfileOption({
      ...common,
      visual: {
        type: "volumeProfile",
        columns: { price: "price", buy: "buy", sell: "sell" },
      },
      statements: [
        rows(
          [
            ["price", "INT"],
            ["buy", "INT"],
            ["sell", "INT"],
          ],
          [
            [10, 4, 20],
            [11, 5, 0],
          ],
        ),
      ],
    })
    expect(result.option).toBeNull()
    expect(result.problems[0]?.message).toBe("Choose a column for Volume.")
  })
  it("ranks exact LONG volumes for point of control", () => {
    const result = volumeProfileOption({
      ...common,
      visual: {
        type: "volumeProfile",
        columns: { price: "price", value: "volume" },
      },
      statements: [
        rows(
          [
            ["price", "INT"],
            ["volume", "LONG"],
          ],
          [
            [101, "9007199254740992"],
            [100, "9007199254740993"],
          ],
        ),
      ],
    })
    expect(result.drawn.pointOfControl).toBe("100")
  })
  it("shows exact aggregated quantities for single and split volume bars", () => {
    // Given trades with exact sums and sparse split groups
    const statements = [
      rows(
        [
          ["price", "DOUBLE"],
          ["qty", "DECIMAL(38,17)"],
          ["side", "SYMBOL"],
        ],
        [
          [101.25, "9007199254740992", "buy"],
          [101.25, "1", "buy"],
          [101.25, "2", "sell"],
          [102, "1.23456789012345678", "sell"],
          [100, null, "buy"],
        ],
      ),
    ]

    // When ECharts reads the tooltip values by each series' raw data index
    const tooltipValues = (group?: "side") => {
      const { option } = volumeProfileOption({
        ...common,
        statements,
        visual: {
          type: "volumeProfile",
          columns: { price: "price", value: "qty", group },
        },
      })
      const bars = series(option).filter(({ type }) => type === "bar") as {
        name: string
        data: { value: number | null | [number | null, number] }[]
        tooltip?: {
          valueFormatter: (value: number | null, i: number) => string
        }
      }[]
      return bars.map(({ name, data, tooltip }) => [
        name,
        ...data.map(({ value }, i) => {
          const weight = Array.isArray(value) ? value[0] : value
          return (
            tooltip?.valueFormatter(weight, i) ??
            echarts.format.addCommas(weight ?? "-")
          )
        }),
      ])
    }

    // Then each hover value retains its digits, including the split subtotals.
    expect(tooltipValues()).toEqual([
      ["qty", "1.23456789012345678", "9,007,199,254,740,995", "-"],
    ])
    expect(tooltipValues("side")).toEqual([
      ["buy", "9,007,199,254,740,993", "-"],
      ["sell", "1.23456789012345678", "2"],
    ])
  })
  it("uses the saved Volume format for hover values and axis ticks", () => {
    // Given an exact aggregate and a saved format for its SQL column
    const statements = [
      rows(
        [
          ["price", "DOUBLE"],
          ["qty", "DECIMAL(20,2)"],
        ],
        [
          [102, "9007199254740992.25"],
          [102, "1"],
        ],
      ),
    ]
    const volumeLabels = (formats: ColumnFormats) => {
      const { option } = volumeProfileOption({
        ...common,
        visual: {
          type: "volumeProfile",
          columns: { price: "price", value: "qty" },
        },
        statements,
        formats,
      })
      const [bar] = series(option)
      const tooltip = bar.tooltip as {
        valueFormatter: (value: number, index: number) => string
      }
      const axis = option?.xAxis as {
        axisLabel: { formatter: (value: number) => string }
      }
      return [
        tooltip.valueFormatter(9007199254740994, 0),
        axis.axisLabel.formatter(1234.5),
      ]
    }

    // When a viewer hovers the bar and reads an axis tick
    const unformatted = volumeLabels({})
    const formatted = volumeLabels({ qty: { decimals: 0, suffix: " BTC" } })

    // Then the configured decimals and suffix apply in both places
    expect(unformatted).toEqual(["9,007,199,254,740,993.25", "1.2K"])
    expect(formatted).toEqual(["9,007,199,254,740,993 BTC", "1,235 BTC"])
  })
  it("keeps raw price metadata in split and single volume bars", () => {
    const statements = [
      rows(
        [
          ["price", "INT"],
          ["buy", "INT"],
          ["sell", "INT"],
          ["side", "SYMBOL"],
        ],
        [
          [10, 4, 20, "A"],
          [11, 5, 0, "B"],
        ],
      ),
    ]
    const split = volumeProfileOption({
      ...common,
      visual: {
        type: "volumeProfile",
        columns: { price: "price", value: "buy", group: "side" },
      },
      statements,
    })
    expect(split.drawn.pointOfControl).toBe("11")
    const atPrice = (row: number) => ({
      pick: { statement: 0, rows: [row], column: 0 },
    })
    expect(
      series(split.option).filter(({ type }) => type === "bar"),
    ).toMatchObject([
      { name: "A", data: [{ value: [4, 1], ...atPrice(0) }] },
      { name: "B", data: [{ value: [5, 0], ...atPrice(1) }] },
    ])
    const [, second] = split.option?.series as { data: unknown[] }[]
    expect(clickWrites(statements, "price", second.data[0])).toBe("11")
    expect(clickWrites(statements, "sell", second.data[0])).toBe("0")
    const single = volumeProfileOption({
      ...common,
      visual: {
        type: "volumeProfile",
        columns: { price: "price", value: "buy" },
      },
      statements,
    })
    expect(series(single.option)[0].data).toMatchObject([
      { value: 5, ...atPrice(1) },
      { value: 4, ...atPrice(0) },
    ])
  })
  it.each([
    ["DECIMAL(10,2)", "63000.50", { prefix: "$" }, "63000.50m"],
    ["DOUBLE", 63000.5, undefined, "63000.5"],
  ] as const)(
    "sets an unbound click on a %s price to the price, not its label",
    (type, price, format, literal) => {
      // Given a volume profile whose click keeps the default (no column)
      const statements = [
        rows(
          [
            ["price", type],
            ["volume", "DOUBLE"],
          ],
          [[price, 4]],
        ),
      ]
      const built = volumeProfileOption({
        colors: lightColors,
        formats: format ? { price: format } : {},
        visual: {
          type: "volumeProfile",
          columns: { price: "price", value: "volume" },
        },
        statements,
      })
      const [bars] = built.option?.series as { data: unknown[] }[]

      // When the user clicks the bar, named by its formatted price label
      const written = clickWrites(statements, undefined, bars.data[0], {
        name: "$63,000.50",
      })

      // Then the variable holds the price as a number of its type
      expect(written).toBe(literal)
    },
  )
})

describe("sankeyOption", () => {
  it.each([2000, 2001])(
    "keeps Sankey layout bounded for %d complete links",
    (count) => {
      const built = sankeyOption({
        visual: { type: "sankey" },
        colors: lightColors,
        formats: {},
        statements: [
          rows(
            [
              ["source", "SYMBOL"],
              ["target", "SYMBOL"],
              ["weight", "INT"],
            ],
            Array.from({ length: count }, (_, i) => [
              `from-${i % 50}`,
              `to-${Math.floor(i / 50)}`,
              1,
            ]),
          ),
        ],
      })
      if (count === 2000) {
        expect(built.drawn.links).toBe(count)
        expect(built.option).not.toBeNull()
      } else {
        expect(built.option).toBeNull()
        expect(built.problems[0].message).toContain("limited to 2,000 links")
      }
    },
  )
  it("reports cycles instead of handing an unsupported flow to ECharts", () => {
    const option = sankeyOption({
      visual: { type: "sankey" },
      statements: [
        rows(
          [
            ["source", "SYMBOL"],
            ["target", "SYMBOL"],
          ],
          [
            ["orders", "workers"],
            ["workers", "orders"],
          ],
        ),
      ],
      colors: lightColors,
      formats: {},
    })
    expect(option.option).toBeNull()
    expect(option.problems[0]?.message).toContain("contain a cycle")
  })

  it("does not invent unit weights when an explicit weight column is missing", () => {
    const statements = [
      rows(
        [
          ["source", "SYMBOL"],
          ["target", "SYMBOL"],
        ],
        [["a", "b"]],
      ),
    ]
    const bound = sankeyOption({
      visual: { type: "sankey", columns: { value: "bytes" } },
      statements,
      colors: lightColors,
      formats: {},
    })
    expect(bound.option).toBeNull()
    expect(bound.problems[0]?.message).toContain('column "bytes" not found')
    const unbound = sankeyOption({
      visual: { type: "sankey" },
      statements,
      colors: lightColors,
      formats: {},
    })
    expect(unbound.option?.series).toMatchObject([{ links: [{ value: 1 }] }])
  })
})

describe("gaugeOption", () => {
  it.each([
    [10, 50, true],
    [75, 75, false],
    [125, 100, true],
  ])(
    "bounds the Gauge arc for %s and keeps the original reading",
    (value, position, outside) => {
      const rendered = gaugeOption({
        visual: { type: "gauge", min: 50, max: 100 },
        statements: [rows([["reading", "DOUBLE"]], [[value]])],
        colors: lightColors,
        formats: {},
      })
      expect(series(rendered.option)[0].data).toMatchObject([
        { value: position },
      ])
      expect(rendered.drawn).toMatchObject({ value: position, rawValue: value })
      expect(rendered.problems.length > 0).toBe(outside)
    },
  )

  it.each([lightColors, darkColors])(
    "keeps the track neutral and fills it with the base hue or matching rule",
    (colors) => {
      // Given a Gauge with a threshold at 80 and an explicit base hue
      const formats = {
        value: { thresholds: [{ value: 80, tone: "warning" as const }] },
      }
      const render = (value: number, format = formats.value) => {
        const { option } = gaugeOption({
          visual: { type: "gauge", min: -100, max: 100, baseColor: "purple" },
          statements: [rows([["value", "DOUBLE"]], [[value]])],
          colors,
          formats: { value: format },
        })
        return series(option)[0]
      }

      // When the reading crosses the threshold
      const below = render(79)
      const at = render(80)

      // Then the filled arc changes hue while the empty track remains neutral
      expect(below.progress).toMatchObject({
        itemStyle: { color: colors.dataSeries6 },
      })
      expect(at.progress).toMatchObject({
        itemStyle: { color: colors.dataSeries3 },
      })
      const track = {
        lineStyle: { width: 18, color: [[1, colors.controlTrack]] },
      }
      expect(below.axisLine).toMatchObject(track)
      expect(at.axisLine).toMatchObject(track)
      expect(at.progress).toMatchObject({ width: track.lineStyle.width })
    },
  )

  it("reads a named parameterized QuestDB DECIMAL alongside an integer", () => {
    const rendered = gaugeOption({
      visual: { type: "gauge", columns: { value: "reading" } },
      colors: lightColors,
      formats: {},
      statements: [
        rows(
          [
            ["reading", "DECIMAL(10,2)"],
            ["count", "INT"],
          ],
          [["12.34", 2]],
        ),
      ],
    })
    expect(rendered.drawn).toMatchObject({ value: 12.34, rawValue: "12.34" })
  })
  it("rejects inverted effective bounds and formats the original LONG on a valid scale", () => {
    const build = (value: string, max?: number) =>
      gaugeOption({
        visual: { type: "gauge", max },
        statements: [rows([["reading", "LONG"]], [[value]])],
        colors: lightColors,
        formats: { reading: { kind: "number" } },
      })
    expect(build("-20", -10).problems[0]?.message).toContain(
      "maximum must be greater",
    )
    const rendered = build("9007199254740993")
    expect(rendered.drawn).toMatchObject({
      value: 9007199254740992,
      rawValue: "9007199254740993",
    })
    const series = rendered.option?.series as
      | { detail: { formatter?: () => string } }[]
      | undefined
    expect(series?.[0].detail.formatter?.()).toBe("9,007,199,254,740,993")
  })
  it("does not substitute another metric when the configured column disappears", () => {
    const result = gaugeOption({
      visual: { type: "gauge", columns: { value: "cpu_percent" } },
      statements: [
        { columns: [{ name: "memory_percent", type: "DOUBLE" }], rows: [[72]] },
      ],
      colors: lightColors,
      formats: {},
    })
    expect(result.option).toBeNull()
    expect(result.problems[0]?.message).toContain(
      'column "cpu_percent" not found',
    )
  })

  it("reports NULL as missing while keeping a genuine zero", () => {
    const build = (value: number | null) =>
      gaugeOption({
        visual: { type: "gauge" },
        statements: [
          { columns: [{ name: "value", type: "DOUBLE" }], rows: [[value]] },
        ],
        colors: lightColors,
        formats: {},
      })
    expect(build(null).option).toBeNull()
    expect(build(null).problems[0]?.message).toContain("No numeric value")
    expect(build(0).drawn.value).toBe(0)
  })

  it("shows the value large and only the scale ends as labels", () => {
    // Given
    const memory = rows([["bytes", "LONG"]], [[300]])

    // When
    const { option } = gaugeOption({
      visual: { type: "gauge", min: 0, max: 1000 },
      statements: [memory],
      colors: lightColors,
      formats: {},
    })

    // Then
    for (const size of [
      { width: 240, height: 160 },
      { width: 900, height: 520 },
    ]) {
      const fitted = fitGauge(option!, size)
      const [progress] = series(fitted) as unknown as {
        center: number[]
        data: { value: number }[]
        detail: { fontSize: number }
        title: { fontSize: number }
        progress: { width: number }
      }[]
      expect(progress.data[0].value).toBe(300)
      expect(progress.detail.fontSize).toBeGreaterThanOrEqual(
        size.width > 240 ? 40 : 26,
      )
      const labels = fitted.graphic as {
        style: { text: string; fontSize: number }
        top: number
      }[]
      expect(labels.map((l) => l.style.text)).toEqual(["0", "1000"])
      expect(labels.map((l) => l.style.fontSize)).toEqual([
        progress.title.fontSize,
        progress.title.fontSize,
      ])
      expect(progress.detail.fontSize).toBeLessThanOrEqual(48)
      expect(progress.progress.width).toBeLessThanOrEqual(15)
      expect(
        labels.every(
          (l) =>
            l.top > progress.center[1] + progress.progress.width / 2 &&
            l.top < size.height,
        ),
      ).toBe(true)
    }
  })
})

describe("statTiles", () => {
  const weather = rows(
    [
      ["time", "TIMESTAMP_NS"],
      ["station", "SYMBOL"],
      ["reading", "DOUBLE"],
    ],
    [
      ["2026-05-03T00:00:00.000000002Z", "North", 14],
      ["2026-05-01", "South", 20],
      ["2026-05-03T00:00:00.000000001Z", "North", 15],
      ["2026-05-01", "North", 12],
      ["2026-05-02", "South", 18],
      ["2026-05-04", "North", null],
    ],
  )
  const columns = { time: "time", value: "reading", label: "station" }
  it.each([
    ["latest", 14],
    ["mean", 41 / 3],
    ["min", 12],
    ["max", 15],
  ] as const)(
    "calculates %s per station from ordinary rows, retaining chronological history and source rows",
    (calculation, expected) => {
      const { tiles } = statTiles(
        {
          type: "stat",
          columns,
          statSeries: { calculation, showChange: true },
        },
        [weather],
      )
      expect(tiles).toHaveLength(2)
      expect(tiles[0].value).toBeCloseTo(expected)
      expect(tiles[0]).toMatchObject({
        label: "North",
        spark: [12, 15, 14],
        change: 2 / 12,
        pick: { statement: 0, rows: [3, 2, 0], column: 1 },
      })
      expect(tiles[1]).toMatchObject({
        label: "South",
        spark: [20, 18],
        change: -0.1,
      })
    },
  )
  it.each([
    [-10, -5, 0.5],
    [-5, -10, -1],
  ])("keeps the change direction from %s to %s", (first, last, expected) => {
    // Given a series starting below zero
    const data = rows([["reading", "DOUBLE"]], [[first], [last]])

    // When the tile computes its percentage change
    const { tiles } = statTiles(
      {
        type: "stat",
        columns: { value: "reading" },
        statSeries: { calculation: "latest", showChange: true },
      },
      [data],
    )

    // Then the change's sign follows the direction of the readings
    expect(tiles[0].change).toBe(expected)
  })
  it("draws one unsplit tile, uses query order without time, and omits undefined changes", () => {
    const data = rows([["reading", "DOUBLE"]], [[0], [4], [2]])
    const visual = {
      type: "stat" as const,
      source: 0,
      columns: { value: "reading" },
      statSeries: {
        calculation: "latest" as const,
        showChange: true,
        showSparkline: false,
      },
    }
    expect(statTiles(visual, [data]).tiles).toMatchObject([
      { label: "reading", value: 2, spark: [], change: null },
    ])
    expect(
      statTiles(visual, [{ ...data, rows: [[5]] }]).tiles[0].change,
    ).toBeNull()
    expect(
      statTiles({ ...visual, columns }, [data]).problems[0].message,
    ).toMatch(/missing/)
  })
  it("caps tiles after grouping and includes later readings of displayed stations", () => {
    const data = rows(
      [
        ["station", "SYMBOL"],
        ["reading", "DOUBLE"],
      ],
      [...Array.from({ length: 25 }, (_, i) => [String(i), 1]), ["0", 9]],
    )
    const result = statTiles(
      {
        type: "stat",
        columns: { label: "station", value: "reading" },
        statSeries: { calculation: "latest" },
      },
      [data],
    )
    expect(result.tiles).toHaveLength(24)
    expect(result.tiles[0]).toMatchObject({ value: 9, spark: [1, 9] })
    expect(result.limitNotice).toContain("24 of 25")
    expect(
      sparklineGeometry([1, 2, 3], [0, 2, 10]).split(" ")[1].split(",")[0],
    ).toBe("20")
  })

  it("bounds sparkline geometry while retaining endpoints and spikes", () => {
    const values = Array.from({ length: 9_600 }, () => 0)
    values[2_345] = -50
    values[2_346] = 50
    const points = sparklineGeometry(values).split(" ")
    const xs = points.map((p) => Number(p.split(",")[0]))
    expect(points.length).toBeLessThanOrEqual(202)
    expect(xs[0]).toBe(0)
    expect(xs.at(-1)).toBe(100)
    expect(xs).toEqual([...xs].sort((a, b) => a - b))
    expect(points.find((p) => p.endsWith(",28"))).toBeDefined()
    expect(points.find((p) => p.endsWith(",2"))).toBeDefined()
  })

  it("keeps each history array with its own tile, including identical labels and absent history", () => {
    const summary = rows(
      [
        ["site", "SYMBOL"],
        ["value", "LONG"],
        ["history", "ARRAY"],
      ],
      [
        ["East", 2, [1, 2]],
        ["East", 5, [9, 5]],
        ["West", 7, null],
      ],
    )
    expect(
      statTiles(
        { type: "stat", columns: { label: "site", sparkline: "history" } },
        [summary],
      ).tiles.map((t) => t.spark),
    ).toEqual([[1, 2], [9, 5], []])
    expect(
      statTiles({ type: "stat", columns: { label: "site" } }, [
        summary,
        summary,
      ]).tiles.map((t) => t.spark),
    ).toEqual([[], [], []])
  })

  it("reads a caption column under each value", () => {
    // Given
    const summary = rows(
      [
        ["label", "STRING"],
        ["value", "LONG"],
        ["caption", "STRING"],
      ],
      [["Tables", 256, "254 use WAL"]],
    )

    // When
    const { tiles } = statTiles(
      { type: "stat", columns: { caption: "caption" } },
      [summary],
    )

    // Then
    expect(tiles[0]).toMatchObject({ label: "Tables", caption: "254 use WAL" })
  })
})

describe("bulletRows", () => {
  it("finds the target in a column named limit when none is given", () => {
    // Given
    const desks = rows(
      [
        ["desk", "SYMBOL"],
        ["var", "DOUBLE"],
        ["limit", "DOUBLE"],
      ],
      [["Spot", 40, 50]],
    )

    // When
    const read = bulletRows({ type: "bullet" }, desks)

    // Then
    expect(read).toMatchObject({ valueIdx: 1, targetIdx: 2, labelIdx: 0 })
  })
})

describe("visual tooltips", () => {
  it("escape formatted values, whose prefix and suffix come from formats", () => {
    // Given formats whose affixes are markup, as an import could carry
    const formats = {
      size: { prefix: "<img src=x ", suffix: " onerror=a>" },
      w: { prefix: "<b>" },
    }
    const tree = treemapOption({
      visual: { type: "treemap" as const },
      statements: [
        rows(
          [
            ["name", "SYMBOL"],
            ["size", "DOUBLE"],
          ],
          [["a", 1]],
        ),
      ],
      colors: lightColors,
      formats,
    })
    const graph = graphOption({
      visual: { type: "graph" as const },
      statements: [
        rows(
          [
            ["src", "SYMBOL"],
            ["dst", "SYMBOL"],
            ["w", "DOUBLE"],
          ],
          [["a", "b", 2]],
        ),
      ],
      colors: lightColors,
      formats,
    })
    const tooltip = (option: unknown) =>
      (option as { tooltip: { formatter: (p: unknown) => string } }).tooltip
        .formatter

    // When
    const treeHtml = tooltip(tree.option)({ name: "a", value: 1 })
    const edgeHtml = tooltip(graph.option)({
      dataType: "edge",
      data: { source: "a", target: "b", value: 2 },
    })

    // Then
    expect(treeHtml).not.toContain("<img")
    expect(treeHtml).toContain("&lt;img src=x")
    expect(edgeHtml).not.toContain("<b>2")
  })
})

describe("unbound clicks on flow visuals", () => {
  const flows = (source: string | null) =>
    rows(
      [
        ["src", "SYMBOL"],
        ["dst", "SYMBOL"],
        ["amount", "DOUBLE"],
      ],
      [
        [source, "b", 4],
        [null, "c", 3],
        ["a", "b", 5],
      ],
    )
  const build = { graph: graphOption, sankey: sankeyOption, chord: chordOption }

  it.each(["graph", "sankey", "chord"] as const)(
    "selects NULL, not the total flow, on a %s node of NULL endpoints",
    (type) => {
      // Given flows from a NULL source, total flow 7
      const statements = [flows(null)]
      const { option } = build[type]({
        visual: { type },
        colors: lightColors,
        formats: {},
        statements,
      })
      const nodes = series(option)[0].data as { name: string }[]

      // When the user clicks the unlabelled node
      const written = clickWrites(
        statements,
        undefined,
        nodes.find((node) => node.name === "(null)"),
        { dataType: "node", name: "(null)", value: 7 },
      )

      // Then the variable is NULL
      expect(written).toBe("null")
    },
  )

  it("selects the original NULL or empty endpoint independently", () => {
    // Given NULL and empty text in the source column
    const statements = [flows("")]
    const { option } = sankeyOption({
      visual: { type: "sankey" },
      colors: lightColors,
      formats: {},
      statements,
    })

    // Then each node selects the SQL value it represents
    const nodes = series(option)[0].data as Record<string, unknown>[]
    const empty = nodes.find((node) => node.name === "(empty)")
    const missing = nodes.find((node) => node.name === "(null)")
    expect(clickWrites(statements, undefined, empty)).toBe("''")
    expect(clickWrites(statements, undefined, missing)).toBe("null")
    // And a node that is a source selects its source column
    const a = nodes.find((node) => node.name === "a")
    expect(clickWrites(statements, undefined, a)).toBe("'a'")
    expect(clickWrites(statements, "amount", a)).toBe("5")
  })

  it("sets nothing for an unbound click on a link, but the bound column for a bound one", () => {
    // Given a link between two exchanges
    const statements = [
      rows(
        [
          ["src", "SYMBOL"],
          ["dst", "SYMBOL"],
          ["amount", "DOUBLE"],
          ["route", "SYMBOL"],
        ],
        [["NYSE", "LSE", 4, "transatlantic"]],
      ),
    ]
    const { option } = sankeyOption({
      visual: { type: "sankey" },
      colors: lightColors,
      formats: {},
      statements,
    })
    const [link] = series(option)[0].links as unknown[]
    const edge = { dataType: "edge", name: "NYSE > LSE" }

    // When the user clicks the link with and without a bound column
    const unbound = clickWrites(statements, undefined, link, edge)
    const bound = clickWrites(statements, "route", link, edge)

    // Then only the bound click writes, and never the link's label
    expect(unbound).toBeUndefined()
    expect(bound).toBe("'transatlantic'")
  })
})

describe("footprintOption", () => {
  const levels = rows(
    [
      ["ts", "TIMESTAMP"],
      ["lvl", "DOUBLE"],
      ["buy", "DOUBLE"],
      ["sell", "DOUBLE"],
    ],
    [
      ["2026-01-01T10:00:00.000000Z", 100, 1, 4],
      ["2026-01-01T10:00:00.000000Z", 125, 9, 2],
      ["2026-01-01T10:15:00.000000Z", 125, 3, 3],
      ["2026-01-01T10:15:00.000000Z", 150, 2, 1],
    ],
  )
  type Cells = {
    renderItem: string
    itemPayload: Record<string, unknown>
    data: { value: number[]; tip: string }[]
  }

  it("builds volume bands and chronological candles from the same individual trades", () => {
    const trades = rows(
      [
        ["t", "TIMESTAMP_NS"],
        ["p", "DOUBLE"],
        ["q", "LONG"],
        ["direction", "SYMBOL"],
      ],
      [
        ["2026-05-01T10:00:00.000000002Z", 100.04, 7, "A"],
        ["2026-05-01T10:00:00.000000001Z", 100.01, 3, "B"],
        ["2026-05-01T10:04:59.999999999Z", 100.1, 1, "B"],
        ["2026-05-01T10:05:00.000000000Z", 99.99, 2, "A"],
      ],
    )
    const visual = {
      type: "footprint" as const,
      source: 0,
      columns: { time: "t", price: "p", value: "q", group: "direction" },
      priceInterval: 0.1,
      footprintTrades: { sellValue: "A", buyValue: "B" },
    }
    const input = {
      visual,
      statements: [trades],
      colors: lightColors,
      formats: {},
    }
    const result = footprintOption(input)
    const [levels, candles] = series(result.option)
    const t = Date.parse("2026-05-01T10:00Z")
    expect(candles.data).toEqual([
      [t, 100.01, 100.1, 100.01, 100.1],
      [t + 300000, 99.99, 99.99, 99.99, 99.99],
    ])
    expect(levels.data).toMatchObject([
      { value: [t, 100, 7, 3, 1], pick: { rows: [0, 1] } },
      { value: [t, 100.1, 0, 1, 0] },
      { value: [t + 300000, 99.9, 2, 0, 1] },
    ])
    expect(levels.itemPayload).toMatchObject({
      centerPrice: false,
      step: 0.1,
      dt: 300000,
    })
    expect(
      footprintOption({
        ...input,
        visual: {
          ...visual,
          footprintTrades: { ...visual.footprintTrades, showCandle: false },
        },
      }).option?.series,
    ).toHaveLength(1)
    const mismatch = footprintOption({
      ...input,
      visual: { ...visual, footprintTrades: { buyValue: "B" } },
    })
    expect(mismatch.option).toBeNull()
    expect(mismatch.problems[0].message).toContain('unmapped side ("A")')
  })

  it("maps shuffled OHLC columns from the same source and keeps one candle per time", () => {
    const main = {
      columns: [
        ...levels.columns,
        ...["c", "l", "h", "o"].map((name) => ({ name, type: "DOUBLE" })),
      ],
      rows: levels.rows.map((row) => [...row, 105, 90, 110, 100]),
    }
    const built = footprintOption({
      visual: {
        type: "footprint",
        source: 2,
        columns: {
          time: "ts",
          price: "lvl",
          buy: "buy",
          sell: "sell",
          open: "o",
          close: "c",
          high: "h",
          low: "l",
        },
      },
      statements: [levels, null, main],
      colors: lightColors,
      formats: {},
    })
    const [cells, overlay] = series(built.option)
    expect((cells.data as unknown[])[0]).toMatchObject({
      pick: { statement: 2, rows: [0], column: 1 },
    })
    expect(overlay.data).toEqual(
      ["10:00", "10:15"].map((t) => [
        Date.parse("2026-01-01T" + t + ":00Z"),
        100,
        110,
        90,
        105,
      ]),
    )
  })

  it("takes the last available price per time and picks its row in the selected result", () => {
    const main = {
      columns: [...levels.columns, { name: "px", type: "DOUBLE" }],
      rows: levels.rows.map((row, i) => [...row, [104, 105, 107, null][i]]),
    }
    const built = liquidityHeatmapOption({
      visual: {
        type: "liquidityHeatmap",
        source: 2,
        columns: { time: "ts", price: "lvl", value: "buy", line: "px" },
      },
      statements: [levels, null, main],
      colors: lightColors,
      formats: {},
    })
    expect(series(built.option)[1].data).toEqual([
      {
        value: [Date.parse("2026-01-01T10:00:00Z"), 105],
        pick: { statement: 2, rows: [1], column: 0 },
      },
      {
        value: [Date.parse("2026-01-01T10:15:00Z"), 107],
        pick: { statement: 2, rows: [2], column: 0 },
      },
    ])
  })

  it("flags each bar's busiest level and spans the last bar", () => {
    // Given two 15-minute bars of $25 levels
    // When
    const result = footprintOption({
      visual: { type: "footprint" },
      statements: [levels],
      colors: lightColors,
      formats: {},
    })

    // Then each level is a cell [time, price, sell, buy, poc] of the built-in
    // footprint series, and the bar's point of control is flagged
    const [cells] = result.option?.series as Cells[]
    expect(cells.renderItem).toBe("footprint")
    expect(cells.itemPayload).toMatchObject({
      dt: 15 * 60_000,
      step: 25,
      sell: 2,
      buy: 3,
      poc: 4,
    })
    expect(cells.data.map((d) => d.value.slice(1))).toEqual([
      [100, 4, 1, 0],
      [125, 2, 9, 1],
      [125, 3, 3, 1],
      [150, 1, 2, 0],
    ])
    // And the axes end past the last bar and the top level
    const t0 = Date.parse("2026-01-01T10:00:00Z")
    expect(result.option?.xAxis).toMatchObject({
      min: t0,
      max: t0 + 30 * 60_000,
    })
    expect(result.option?.yAxis).toMatchObject({ min: 87.5, max: 162.5 })
    expect(cells.data[1].tip).toContain("2026-01-01 10:00")
  })

  it("draws distinct SQL bars and points of control within the same millisecond", () => {
    const first = "2026-01-01T10:00:00.000100Z"
    const second = "2026-01-01T10:00:00.000200Z"
    const { outcome, read } = visualDraw({
      visual: { type: "footprint" },
      statements: [
        {
          ...levels,
          rows: levels.rows.map((row, i) => [
            i < 2 ? first : second,
            ...row.slice(1),
          ]),
        },
      ],
      references: [{ type: "line", axis: "x", kind: "time", value: second }],
      mapStatus: "ready",
      colors: lightColors,
      formats: {},
    })
    expect(outcome.drawn).toMatchObject({ bars: 2, levels: 4 })
    expect(read?.kind).toBe("echarts")
    if (read?.kind !== "echarts") throw new Error("Expected Footprint options")
    expect(read.guideWarnings).toEqual([])

    const [cells, guide] = read.option.series as [Cells, unknown]
    const [start, , next] = cells.data.map(({ value }) => value[0])
    expect(next).toBeGreaterThan(start)
    expect(cells.data.map(({ value }) => value[4])).toEqual([0, 1, 1, 0])
    expect(cells.data[0].tip).toContain("10:00:00.0001")
    expect(cells.data[2].tip).toContain("10:00:00.0002")
    expect(guide).toMatchObject({ markLine: { data: [{ xAxis: next }] } })

    const chart = echarts.init(null, undefined, {
      renderer: "svg",
      ssr: true,
      width: 420,
      height: 270,
    })
    try {
      chart.setOption(read.option)
      expect(chart.convertToPixel({ xAxisIndex: 0 }, next)).toBeGreaterThan(
        chart.convertToPixel({ xAxisIndex: 0 }, start),
      )
    } finally {
      chart.dispose()
    }
  })

  it("draws each bar's candle between the sell and buy columns at the same bar time", () => {
    // Given the bars' open, high, low and close as a second statement
    const candles = rows(
      [
        ["ts", "TIMESTAMP"],
        ["open", "DOUBLE"],
        ["high", "DOUBLE"],
        ["low", "DOUBLE"],
        ["close", "DOUBLE"],
      ],
      [
        ["2026-01-01T10:00:00.000000Z", 110, 160, 90, 140],
        ["2026-01-01T10:15:00.000000Z", 140, 155, 120, 130],
      ],
    )

    // When
    const result = footprintOption({
      visual: {
        type: "footprint",
        columns: { open: "open", high: "high", low: "low", close: "close" },
      },
      statements: [
        {
          columns: [...levels.columns, ...candles.columns.slice(1)],
          rows: levels.rows.map((row, i) => [
            ...row,
            ...candles.rows[Math.floor(i / 2)].slice(1),
          ]),
        },
      ],
      colors: lightColors,
      formats: {},
    })

    // Then a candle series follows the cells, which leave room for it, and
    // the price axis holds the candles' highs and lows
    const [cells, candle] = result.option?.series as (Cells & {
      data: number[][]
    })[]
    expect(cells.itemPayload.hasCandle).toBe(true)
    expect(candle.data).toHaveLength(2)
    expect(result.option?.yAxis).toMatchObject({ min: 87.5, max: 162.5 })
  })

  it("selects the clicked level's price", () => {
    // Given a footprint drawn from the levels
    const result = footprintOption({
      visual: { type: "footprint" },
      statements: [levels],
      colors: lightColors,
      formats: {},
    })
    const [cells] = result.option?.series as Cells[]

    // When the user clicks a cell, which ECharts gives no name
    const written = clickWrites([levels], undefined, cells.data[1], {
      name: "",
    })

    // Then the variable holds the level's price
    expect(written).toBe("125")
  })

  it("keeps a side with no volume unknown, and finds the busiest level exactly", () => {
    // Given LONG volumes past 2^53, and a level whose sell side is NULL
    const exact = rows(
      [
        ["ts", "TIMESTAMP"],
        ["lvl", "DOUBLE"],
        ["buy", "LONG"],
        ["sell", "LONG"],
      ],
      [
        ["2026-01-01T10:00:00.000000Z", 100, "9007199254740992", "0"],
        ["2026-01-01T10:00:00.000000Z", 125, "9007199254740993", "0"],
        ["2026-01-01T10:00:00.000000Z", 150, "5", null],
      ],
    )

    // When
    const result = footprintOption({
      visual: { type: "footprint" },
      statements: [exact],
      colors: lightColors,
      formats: {},
    })

    // Then the 125 level wins though both totals round to the same double,
    // and the NULL side stays unknown
    const [cells] = result.option?.series as Cells[]
    expect(cells.data.map((d) => d.value.slice(1))).toEqual([
      [100, 0, 9007199254740992, 0],
      [125, 0, 9007199254740992, 1],
      [150, null, 5, 0],
    ])
  })

  it("names a missing column", () => {
    // Given / When / Then
    expect(
      footprintOption({
        visual: { type: "footprint", columns: { sell: "asks" } },
        statements: [levels],
        colors: lightColors,
        formats: {},
      }).problems[0]?.message,
    ).toContain('sell: column "asks" not found')
  })
})
