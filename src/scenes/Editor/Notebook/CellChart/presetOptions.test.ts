import { describe, expect, it } from "vitest"
import type { ColumnDefinition } from "../../../../utils/questdb/types"
import { lightColors } from "../../../../theme"
import {
  buildEchartsOption,
  pieColorPreviews,
  seriesColorPreviews,
  sharesProblem,
  withZoomDensity,
  type ResolvedQuery,
} from "./buildEchartsOption"
import {
  mapChartOptions,
  mapQueryChart,
} from "../../../../utils/tools/chartConfigWire"
import { toChartConfigWire } from "../../../../utils/ai/notebookSnapshot"
import { drawProblems, resolveDraw } from "../DrawCanvas/drawCanvasUtils"
import { chartOptionsOffered, withoutUnofferedOptions } from "./chartOptions"
import { chartZoomDensity } from "./chartDensity"
import { echarts } from "./echartsSetup"
import { CHART_TYPES, type ChartType } from "./chartTypes"
import {
  guideAxes,
  guideCategoryChoices,
  resolveGuide,
  savedGuideCategoryChoice,
} from "./chartGuides"
import { parseReference } from "./chartReferences"
import { tokenOfHue } from "../../../../components/ResultGrid/highlight/types"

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

type Loose = Record<string, unknown>
const seriesOf = (option: unknown) => (option as { series: Loose[] }).series
const first = (axis: unknown) => (Array.isArray(axis) ? axis[0] : axis) as Loose
type ZoomableOption = Parameters<typeof withZoomDensity>[0]
const zoomSlider = (option: ZoomableOption) =>
  (
    withZoomDensity(option, { slider: true, wheel: true }).dataZoom as Loose[]
  )[1]
// The text ECharts' slider shows for a category at a window end: the category
// through the slider's labelFormatter when it has one (formatLabel in
// echarts/lib/component/dataZoom/SliderZoomView.js).
const sliderLabels = (option: ZoomableOption) => {
  const { labelFormatter } = zoomSlider(option) as {
    labelFormatter?: (value: number, valueStr: string) => string
  }
  return (first(option.xAxis).data as string[]).map((category, index) =>
    typeof labelFormatter === "function"
      ? labelFormatter(index, category)
      : category,
  )
}

const venues = query({
  type: "bar",
  columns: [col("venue", "SYMBOL"), col("volume", "DOUBLE")],
  dataset: [
    ["EBS", 30],
    ["LMAX", 10],
  ],
  xColumn: "venue",
  yColumns: ["volume"],
})

const categoryValues = [null, "", "NULL", "desk"]
const categoryLabels = ["(null)", "(empty)", "NULL", "desk"]
const categoryFixture = query({
  columns: [
    col("kind", "VARCHAR"),
    col("group", "VARCHAR"),
    col("amount", "INT"),
  ],
  dataset: categoryValues.map((value, i) => [value, value, i + 1]),
  xColumn: "kind",
  yColumns: ["amount"],
})
const cartesianCategories = [
  "line",
  "area",
  "stepLine",
  "stepArea",
  "bar",
  "stackedBar",
  "scatter",
] as ChartType[]

it.each(CHART_TYPES.filter((type) => cartesianCategories.includes(type)))(
  "keeps %s category slots and partitions distinct",
  (type) => {
    // Given four SQL values on the shared X and as partition values.
    const q = { ...categoryFixture, type, partitionByColumn: "group" }
    const props = { xColumn: "kind" }
    const option = buildEchartsOption(props, [q, { ...q, index: 1 }], {
      notebook: true,
    })
    const axis = first(option.xAxis)
    const keys = axis.data as string[]
    const { formatter } = axis.axisLabel as {
      formatter: (key: string) => string
    }

    // Then four slots and four series per query survive, with the two legacy-blank series still separate.
    expect(new Set(keys).size).toBe(4)
    expect(keys.map(formatter)).toEqual(categoryLabels)
    // And the zoom slider names the window ends as the axis does
    expect(sliderLabels(option)).toEqual(categoryLabels)
    const items = seriesOf(option)
    expect(items).toHaveLength(8)
    expect(items.slice(0, 4).map(({ data }) => data)).toEqual([
      [1, null, null, null],
      [null, 2, null, null],
      [null, null, 3, null],
      [null, null, null, 4],
    ])
    expect(items[1].id).toBe('notebook-series:[0,"amount","group",""]')
    expect(items[2].id).toBe('notebook-series:[0,"amount","group","NULL"]')
    if (type === "stackedBar") {
      const shares = buildEchartsOption(props, [{ ...q, percentStack: true }], {
        notebook: true,
      })
      expect(seriesOf(shares).map(({ data }) => data)).toEqual([
        [100, null, null, null],
        [null, 100, null, null],
        [null, null, 100, null],
        [null, null, null, 100],
      ])
    }
  },
)

it("keeps one legacy blank color across independent Pie legend entries and partitioned series", () => {
  // Given a saved pin for the formerly shared blank category.
  const context = { notebook: true, colors: lightColors } as const
  const q = { ...categoryFixture, type: "pie" as const }
  const chart = { xColumn: "kind" }
  const pinned = buildEchartsOption(
    chart,
    [{ ...q, categoryColors: [{ column: "kind", value: "", color: "red" }] }],
    context,
  )
  const pie = seriesOf(pinned)[0]
  const slices = pie.data as { name: string; itemStyle: { color: string } }[]
  const { formatter } = pinned.legend as { formatter: (name: string) => string }
  expect(slices.map(({ name }) => formatter(name))).toEqual(categoryLabels)
  expect(slices.map(({ itemStyle }) => itemStyle.color).slice(0, 2)).toEqual([
    lightColors[tokenOfHue("red")],
    lightColors[tokenOfHue("red")],
  ])
  expect(slices[2].itemStyle.color).toBe(
    lightColors[tokenOfHue(pieColorPreviews(q, lightColors).get("NULL")!)],
  )

  // When toggling the NULL slice, then the empty-text slice stays selected.
  const rendered = echarts.init(null, undefined, {
    renderer: "svg",
    ssr: true,
    width: 600,
    height: 400,
  })
  try {
    rendered.setOption(pinned)
    rendered.dispatchAction({ type: "legendUnSelect", name: slices[0].name })
    const selected = rendered.getOption().legend as {
      selected: Record<string, boolean>
    }[]
    expect(selected[0].selected[slices[0].name]).toBe(false)
    expect(selected[0].selected[slices[1].name]).not.toBe(false)
    expect(rendered.renderToSVGString()).toContain("(empty):")
  } finally {
    rendered.dispose()
  }

  const partition = { ...q, type: "line" as const, partitionByColumn: "group" }
  const preview = seriesColorPreviews(chart, [partition], lightColors)
  const [_, blank, literal] = seriesOf(
    buildEchartsOption(
      chart,
      [
        {
          ...partition,
          categoryColors: [
            { column: "group", value: "", metric: "amount", color: "red" },
          ],
        },
      ],
      context,
    ),
  )
  expect(blank.itemStyle).toMatchObject({
    color: lightColors[tokenOfHue("red")],
  })
  expect(literal.itemStyle).toMatchObject({
    color: lightColors[tokenOfHue(preview.get(String(literal.id))!)],
  })
})

it.each(["heatmap", "gantt", "horizontal bar"] as const)(
  "matches %s guides to the raw category",
  (type) => {
    // Given the same four categories as chart rows and query-backed guide values.
    const q =
      type === "gantt"
        ? query({
            type: "rangeBar",
            columns: [
              ...categoryFixture.columns,
              col("start", "TIMESTAMP"),
              col("end", "TIMESTAMP"),
            ],
            dataset: categoryFixture.dataset.map((row) => [
              ...row,
              "2025-01-01T00:00:00Z",
              "2025-01-01T01:00:00Z",
            ]),
            xColumn: "kind",
            roles: { start: "start", end: "end" },
          })
        : {
            ...categoryFixture,
            type: type === "heatmap" ? ("heatmap" as const) : ("bar" as const),
            roles: { y: "group", value: "amount" },
          }
    const horizontal = type === "horizontal bar"
    const option = buildEchartsOption({ xColumn: "kind", horizontal }, [q], {
      notebook: true,
    })
    const axis = guideAxes(option, horizontal).find(
      ({ kind }) => kind === "category",
    )!
    // Then each query value points to its own plotted slot, across axis encodings.
    expect(
      resolveGuide(
        { type: "line", kind: "category", source: 0, value: "kind" },
        axis,
        [{ columns: q.columns, rows: q.dataset }],
      ).marks.map(({ from }) => from),
    ).toEqual([0, 1, 2, 3])
    if (type === "heatmap")
      expect(
        resolveGuide(
          { type: "line", kind: "category", value: "(empty)" },
          axis,
          [],
        ).marks,
      ).toMatchObject([{ from: 1, to: 1 }])
    expect(
      guideCategoryChoices(axis).map(({ label, value }) => [
        label,
        resolveGuide({ type: "line", kind: "category", value }, axis, [])
          .marks[0]?.from,
      ]),
    ).toEqual(categoryLabels.map((label, i) => [label, i]))
  },
)

it("pauses newly selected fixed guides when only the legacy label matches", () => {
  const axisFor = (type: string, value: string | boolean) =>
    guideAxes(
      buildEchartsOption(
        { xColumn: "kind" },
        [
          {
            ...categoryFixture,
            type: "bar",
            columns: [col("kind", type), col("amount", "INT")],
            dataset: [[value, 5]],
          },
        ],
        { notebook: true },
      ),
    )[0]
  const textAxis = axisFor("VARCHAR", "true")
  const booleanAxis = axisFor("BOOLEAN", true)
  const picked = guideCategoryChoices(textAxis)[0]
  const legacy = { type: "line", kind: "category", value: "true" } as const
  expect(savedGuideCategoryChoice(booleanAxis, picked.value)).toBe(picked.value)
  expect(savedGuideCategoryChoice(booleanAxis, legacy.value)).toBe(
    guideCategoryChoices(booleanAxis)[0].value,
  )

  for (const selected of [
    { ...legacy, value: picked.value },
    { type: "band", kind: "category", from: picked.value, to: null },
  ]) {
    const saved = parseReference(JSON.parse(JSON.stringify(selected)))
    if (typeof saved === "string") throw new Error(saved)
    expect(resolveGuide(saved, booleanAxis, [])).toEqual({
      marks: [],
      message: '"true" is missing from X · kind.',
    })
    expect(resolveGuide(saved, textAxis, []).marks).toMatchObject([{ from: 0 }])
  }
  expect(resolveGuide(legacy, booleanAxis, []).marks).toMatchObject([
    { from: 0, to: 0 },
  ])
})

const adjacentLongs = ["9007199254740992", "9007199254740993"]
const candle = { open: "value", close: "value", low: "value", high: "value" }
const precisionCases = {
  line: {},
  area: {},
  stepLine: {},
  stepArea: {},
  bar: {},
  stackedBar: {},
  scatter: { scatter: { size: "value", color: "value" }, xColumn: "position" },
  pie: {},
  candlestick: { ohlc: candle },
  heatmap: { roles: { y: "group", value: "value" } },
  band: { roles: { lower: "value", upper: "value" } },
  boxplot: {
    roles: {
      min: "value",
      q1: "value",
      median: "value",
      q3: "value",
      max: "value",
    },
  },
  rangeBar: "time ranges have timestamp text rather than numeric readings",
  events: "event labels are already SQL text",
} satisfies Record<ChartType, Partial<ResolvedQuery> | string>

it.each(CHART_TYPES.filter((type) => typeof precisionCases[type] !== "string"))(
  "keeps the displayed %s reading separate from its plot number",
  (type) => {
    // Given two distinct SQL readings that occupy the same numeric height.
    const fixture = precisionCases[type]
    if (typeof fixture === "string") return
    const q = query({
      type,
      columns: [
        col("group", "SYMBOL"),
        col("value", "LONG"),
        col("position", "DOUBLE"),
      ],
      xColumn: "group",
      yColumns: ["value"],
      dataset: adjacentLongs.map((v, i) => [`mark ${i}`, v, i]),
      ...fixture,
    })
    // When the notebook formats each plotted mark's tooltip.
    const option = buildEchartsOption({ xColumn: q.xColumn }, [q], {
      notebook: true,
      formats: { value: { kind: "text" } },
    })
    const item = seriesOf(option)[0]
    const root = option.tooltip as Loose
    const local = (item.tooltip ?? {}) as Loose
    const points = item.data as Loose[]
    if (type === "scatter" || type === "heatmap")
      expect(option.visualMap).toMatchObject({
        min: Number(adjacentLongs[0]),
        max: Number(adjacentLongs[0]),
        text: [
          adjacentLongs[1],
          type === "scatter" ? `value  ${adjacentLongs[0]}` : adjacentLongs[0],
        ],
      })
    // Then each tooltip identifies its own row, with the same numeric geometry.
    expect(
      points[0].value === points[1].value ||
        JSON.stringify(points[1].value).includes("9007199254740992"),
    ).toBe(true)
    const format = (local.formatter ?? root.formatter) as
      | ((v: unknown) => string)
      | undefined
    const valueFormatter = (local.valueFormatter ?? root.valueFormatter) as
      | ((v: unknown, i: number) => string)
      | undefined
    for (const [index, expected] of adjacentLongs.entries()) {
      const data = points[index]
      const value =
        type === "boxplot" ? [index, ...(data.value as unknown[])] : data.value
      const datum = {
        seriesName: "value",
        seriesIndex: 0,
        name: `mark ${index}`,
        dataIndex: index,
        value,
        data,
      }
      const text = format
        ? format(root.trigger === "axis" ? [datum] : datum)
        : valueFormatter?.(value, index)
      expect(text).toContain(expected)
      expect(text).not.toContain(adjacentLongs[1 - index])
    }
  },
)

it("keeps exact stacked Bar tooltips attached to raw marks after zoom", () => {
  // Given two partitions, each with the same two rounded heights.
  const option = buildEchartsOption(
    { xColumn: "group" },
    [
      query({
        type: "stackedBar",
        xColumn: "group",
        yColumns: ["value"],
        partitionByColumn: "side",
        columns: [
          col("group", "SYMBOL"),
          col("value", "LONG"),
          col("side", "SYMBOL"),
        ],
        dataset: [
          ["first", adjacentLongs[0], "asks"],
          ["second", adjacentLongs[1], "asks"],
          ["second", adjacentLongs[0], "bids"],
        ],
      }),
    ],
    { notebook: true, formats: { value: { kind: "text" } } },
  )
  const chart = echarts.init(null, undefined, {
    renderer: "svg",
    ssr: true,
    width: 400,
    height: 260,
  })
  try {
    // When zoom leaves the second category as the first visible point.
    chart.setOption({
      ...option,
      dataZoom: [
        { type: "inside", startValue: 1, endValue: 1, filterMode: "filter" },
      ],
    })
    type TooltipBlock = {
      blocks: { rawDataIndex: number; value: unknown }[]
    }
    const model = (
      chart as unknown as {
        getModel(): {
          getSeriesByIndex(i: number): {
            formatTooltip(i: number, multiple: boolean): TooltipBlock
            getData(): { count(): number }
          }
        }
      }
    )
      .getModel()
      .getSeriesByIndex(0)
    const block = model.formatTooltip(0, true)
    const { rawDataIndex, value } = block.blocks[0]
    // Then the formatter resolves by raw series index, never by SQL or visible index.
    expect(rawDataIndex).toBe(1)
    expect(model.getData().count()).toBe(1)
    const tooltip = seriesOf(option)[0].tooltip as {
      valueFormatter: (v: unknown, i: number) => string
    }
    expect(tooltip.valueFormatter(value, rawDataIndex)).toBe(adjacentLongs[1])
  } finally {
    chart.dispose()
  }
})

it("uses exact Pie totals in the slice labels after legend filtering", () => {
  // Given three slices, with the slightly larger third slice rounded to the other heights.
  const option = buildEchartsOption(
    { xColumn: "venue" },
    [
      {
        ...venues,
        type: "pie",
        columns: [col("venue", "SYMBOL"), col("volume", "LONG")],
        dataset: [
          ["A", adjacentLongs[0]],
          ["B", adjacentLongs[0]],
          ["C", adjacentLongs[1]],
        ],
      },
    ],
    { notebook: true },
  )
  const chart = echarts.init(null, undefined, {
    renderer: "svg",
    ssr: true,
    width: 640,
    height: 400,
  })
  try {
    // When all slices are visible, then the extra hundredth goes to the largest.
    chart.setOption(option)
    expect(chart.renderToSVGString()).toContain("C: 33.34%")
    // When the user hides a slice, then the labels use the two remaining readings.
    chart.dispatchAction({ type: "legendUnSelect", name: "B" })
    const svg = chart.renderToSVGString()
    expect(svg).toContain("C: 50%")
    expect(svg).not.toContain("B: 33.33%")
  } finally {
    chart.dispose()
  }
})

it("uses the source value in a numeric X tooltip header", () => {
  // Given an X value that rounds to the preceding integer for plotting.
  const exact = adjacentLongs[1]
  const option = buildEchartsOption(
    { xColumn: "sample" },
    [
      query({
        xColumn: "sample",
        yColumns: ["reading"],
        columns: [col("sample", "LONG"), col("reading", "DOUBLE")],
        dataset: [[exact, 1]],
      }),
    ],
    { notebook: true },
  )
  const [mark] = seriesOf(option)[0].data as { value: number[] }[]
  // When the chart receives the rounded axis heading, then it reads the mark's exact X.
  const { formatter } = option.tooltip as { formatter: (p: unknown) => string }
  expect(mark.value).toEqual([9007199254740992, 1])
  expect(
    formatter([
      {
        seriesIndex: 0,
        seriesName: "reading",
        data: mark,
        value: mark.value,
        axisValueLabel: adjacentLongs[0],
      },
    ]),
  ).toContain(exact)
})

describe("preset options", () => {
  it("lays bars down: categories down the side, values across from zero", () => {
    // Given / When
    const option = buildEchartsOption({ xColumn: "venue", horizontal: true }, [
      venues,
    ])

    // Then
    expect(first(option.yAxis)).toMatchObject({
      type: "category",
      data: ["EBS", "LMAX"],
      inverse: true,
    })
    expect(first(option.xAxis)).toMatchObject({ type: "value", scale: false })
    expect(seriesOf(option)[0]).toMatchObject({ xAxisIndex: 0 })
    // The renderer zooms along the rows
    const zoomed = withZoomDensity(option, { slider: false, wheel: true }, true)
    expect((zoomed.dataZoom as Loose[])[0]).toMatchObject({
      type: "inside",
      yAxisIndex: 0,
      disabled: false,
      zoomOnMouseWheel: "ctrl",
      moveOnMouseWheel: false,
    })
    expect((zoomed.dataZoom as Loose[])[0]).not.toHaveProperty(
      "moveOnMouseMove",
      false,
    )
  })

  it("does not swap dimensions for a bar with a numeric base axis", () => {
    const bars = query({
      type: "bar",
      columns: [col("level", "LONG"), col("volume", "DOUBLE")],
      xColumn: "level",
      yColumns: ["volume"],
      dataset: [
        [10, 100],
        [20, 200],
      ],
    })
    const option = buildEchartsOption({ xColumn: "level", horizontal: true }, [
      bars,
    ])
    expect(first(option.xAxis)).toMatchObject({ type: "value", name: "level" })
    expect(seriesOf(option)[0].data).toEqual([
      [10, 100],
      [20, 200],
    ])
    expect(seriesOf(option)[0].encode).toBeUndefined()
  })

  it("keeps a chart with lines upright even when horizontal is set", () => {
    // Given
    const line = { ...venues, index: 1, type: "line" as const }

    // When
    const option = buildEchartsOption({ xColumn: "venue", horizontal: true }, [
      venues,
      line,
    ])

    // Then
    expect(first(option.xAxis)).toMatchObject({ type: "category" })
  })

  it("starts an axis of bars at zero, but fits other axes to their values", () => {
    // Given / When
    const bars = buildEchartsOption({ xColumn: "venue" }, [venues])
    const lines = buildEchartsOption({ xColumn: "venue" }, [
      { ...venues, type: "line" },
    ])

    // Then
    expect(first(bars.yAxis)).toMatchObject({ scale: false })
    expect(first(lines.yAxis)).toMatchObject({ scale: true })
  })

  it("stacks areas to shares of 100 per x", () => {
    // Given two fuels over two hours
    const mix = query({
      type: "area",
      percentStack: true,
      columns: [
        col("ts", "TIMESTAMP"),
        col("fuel", "SYMBOL"),
        col("mw", "DOUBLE"),
      ],
      dataset: [
        ["2026-01-01T00:00:00.000000Z", "gas", 30],
        ["2026-01-01T00:00:00.000000Z", "wind", 10],
        ["2026-01-01T01:00:00.000000Z", "gas", 5],
        ["2026-01-01T01:00:00.000000Z", "wind", 15],
      ],
      xColumn: "ts",
      yColumns: ["mw"],
      partitionByColumn: "fuel",
    })

    // When
    const option = buildEchartsOption({ xColumn: "ts" }, [mix])

    // Then
    const [gas, wind] = seriesOf(option)
    expect(gas.data).toEqual([
      ["2026-01-01T00:00:00.000000Z", 75],
      ["2026-01-01T01:00:00.000000Z", 25],
    ])
    expect(wind.data).toEqual([
      ["2026-01-01T00:00:00.000000Z", 25],
      ["2026-01-01T01:00:00.000000Z", 75],
    ])
    expect(gas.stack).toBe(wind.stack)
    expect(first(option.yAxis)).toMatchObject({ dataMin: 0, dataMax: 100 })
    const tooltip = gas.tooltip as { valueFormatter: (v: unknown) => string }
    expect(tooltip.valueFormatter(75)).toBe("75.0%")
  })

  it.each([
    ["stackedBar", "SYMBOL", "north", "south"],
    ["stepArea", "TIMESTAMP", "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z"],
    ["area", "INT", 1, 2],
  ] as const)(
    "shows the signed contributions to a %s magnitude stack",
    (type, xType, x, next) => {
      // Given two gains and a loss at one x, with one series contributing both signs
      const option = buildEchartsOption({ xColumn: "x" }, [
        query({
          type,
          percentStack: true,
          xColumn: "x",
          yColumns: ["net"],
          partitionByColumn: "desk",
          columns: [
            col("x", xType),
            col("desk", "SYMBOL"),
            col("net", "DOUBLE"),
          ],
          dataset: [
            [x, "A", 2],
            [x, "A", -5],
            [x, "B", 3],
            [next, "A", 8],
            [next, "B", -2],
          ],
        }),
      ])
      // When a reader inspects the series at the shared point
      const hover = (s: Loose, index: number) => {
        const point = (s.data as unknown[])[index]
        const share: unknown = Array.isArray(point) ? point[1] : point
        return (
          s.tooltip as { valueFormatter: (v: unknown, i: number) => string }
        ).valueFormatter(share, index)
      }
      // Then geometry uses all 10 units of magnitude, and the tooltip retains the net source value.
      const [a, b] = seriesOf(option)
      expect(hover(a, 0)).toBe("70.0% (net -3)")
      expect(hover(b, 0)).toBe("30.0% (net 3)")
      expect(hover(a, 1)).toBe("80.0% (net 8)")
      expect(hover(b, 1)).toBe("20.0% (net -2)")
    },
  )

  it("aligns sparse time buckets before stacking percent areas", () => {
    const stamps = Array.from(
      { length: 3 },
      (_, i) => `2026-01-01T0${i}:00:00Z`,
    )
    const option = buildEchartsOption({ xColumn: "ts" }, [
      query({
        type: "area",
        percentStack: true,
        xColumn: "ts",
        yColumns: ["mw"],
        partitionByColumn: "fuel",
        columns: [
          col("ts", "TIMESTAMP"),
          col("fuel", "SYMBOL"),
          col("mw", "DOUBLE"),
        ],
        dataset: [
          [stamps[0], "gas", 30],
          [stamps[0], "wind", 10],
          [stamps[1], "gas", 5],
          [stamps[2], "wind", 15],
        ],
      }),
    ])
    const [gas, wind] = seriesOf(option)
    expect(gas.data).toEqual([
      [stamps[0], 75],
      [stamps[1], 100],
      [stamps[2], null],
    ])
    expect(wind.data).toEqual([
      [stamps[0], 25],
      [stamps[1], null],
      [stamps[2], 100],
    ])
    expect(gas.stack).toBe(wind.stack)
  })

  it("aggregates duplicate timestamps before drawing percentages", () => {
    const ts = "2026-01-01T00:00:00Z"
    const mix = query({
      type: "area",
      percentStack: true,
      xColumn: "ts",
      yColumns: ["mw"],
      partitionByColumn: "fuel",
      columns: [
        col("ts", "TIMESTAMP"),
        col("fuel", "SYMBOL"),
        col("mw", "DOUBLE"),
      ],
      dataset: [
        [ts, "gas", 30],
        [ts, "gas", 20],
        [ts, "wind", 50],
      ],
    })
    const [gas, wind] = seriesOf(buildEchartsOption({ xColumn: "ts" }, [mix]))
    expect(gas.data).toEqual([[ts, 50]])
    expect(wind.data).toEqual([[ts, 50]])
  })

  it.each([31, 15])(
    "rejects incomplete or oversized percent stacks (%d partitions)",
    (count) => {
      const mix = query({
        type: "area",
        percentStack: true,
        xColumn: "x",
        yColumns: ["mw"],
        partitionByColumn: "fuel",
        columns: [col("x", "INT"), col("fuel", "SYMBOL"), col("mw", "DOUBLE")],
        dataset: Array.from({ length: count === 31 ? 31 : 6000 }, (_, i) => [
          i,
          String(i % count),
          1,
        ]),
      })
      expect(buildEchartsOption({ xColumn: "x" }, [mix]).series).toBeUndefined()
    },
  )

  it("keeps the saved preset options when a refresh has no query tabs", () => {
    const config = {
      xColumn: "venue",
      horizontal: true,
      queries: [{ type: "bar" as const, yColumns: ["price"] }],
    }
    expect(withoutUnofferedOptions(config, [])).toEqual(config)
  })

  it("includes repeated categorical observations in percentage totals", () => {
    const mix = query({
      type: "stackedBar",
      percentStack: true,
      xColumn: "site",
      yColumns: ["mw"],
      partitionByColumn: "fuel",
      columns: [
        col("site", "SYMBOL"),
        col("fuel", "SYMBOL"),
        col("mw", "DOUBLE"),
      ],
      dataset: [
        ["North", "gas", 30],
        ["North", "gas", 20],
        ["North", "wind", 50],
      ],
    })
    const [gas, wind] = seriesOf(buildEchartsOption({ xColumn: "site" }, [mix]))
    expect(gas.data).toEqual([50])
    expect(wind.data).toEqual([50])
  })

  it("does not validate a stack the standalone heatmap ignores", () => {
    const heatmap = query({
      index: 0,
      type: "heatmap",
      xColumn: "ts",
      columns: [
        col("ts", "TIMESTAMP"),
        col("market", "SYMBOL"),
        col("amount", "DOUBLE"),
      ],
      dataset: [["2026-01-01T00:00:00Z", "A", 1]],
      roles: { x: "ts", y: "market", value: "amount" },
    })
    const capped = query({
      index: 1,
      type: "area",
      partial: true,
      percentStack: true,
    })
    expect(
      seriesOf(buildEchartsOption({ xColumn: "ts" }, [heatmap, capped])).map(
        (series) => series.name,
      ),
    ).toEqual(["amount"])
  })

  it("gives linked timestamp Scatter a time pointer without changing item tooltips", () => {
    const scatter = query({
      type: "scatter",
      xColumn: "ts",
      yColumns: ["price"],
      columns: [col("ts", "TIMESTAMP"), col("price", "DOUBLE")],
      dataset: [["2026-01-01T00:00:00Z", 2]],
    })
    const build = (sharedTimePointer: boolean) =>
      buildEchartsOption({ xColumn: "ts" }, [scatter], { sharedTimePointer })
    expect(build(true).xAxis).toMatchObject({
      type: "time",
      axisPointer: { show: true, snap: false },
    })
    expect(build(true).tooltip).toMatchObject({ trigger: "item" })
    expect(build(false).xAxis).toMatchObject({ axisPointer: { show: false } })
  })

  it.each(["area", "stepArea", "stackedBar"] as const)(
    "draws complete companion bars beside a capped %s stack with no mapped metric",
    (type) => {
      // Given a capped stack whose only mapped metric is absent.
      const capped = {
        ...venues,
        type,
        partial: true,
        percentStack: true,
        yColumns: ["missing"],
      }
      const companion = { ...venues, index: 1 }
      const queries = [capped, companion]

      // When the builder draws the combined chart.
      const option = buildEchartsOption({ xColumn: "venue" }, queries)

      // Then only the complete bars contribute and require no refusal.
      expect(sharesProblem(queries)).toBeUndefined()
      expect(seriesOf(option)).toMatchObject([
        { type: "bar", name: "volume", data: [30, 10] },
      ])
    },
  )

  it("rejects a capped denominator but leaves absolute bars drawable", () => {
    const sql = "select ts, fuel, mw"
    const resolved = resolveDraw(
      [sql],
      [
        {
          type: "dql",
          query: sql,
          count: 3,
          columns: [
            col("ts", "TIMESTAMP"),
            col("fuel", "SYMBOL"),
            col("mw", "DOUBLE"),
          ],
          dataset: [
            ["2026-01-01T00:00:00Z", "gas", 2],
            ["2026-01-01T01:00:00Z", "wind", 1],
          ],
        },
      ],
      {
        xColumn: "ts",
        queries: [
          {
            type: "stackedBar",
            yColumns: ["mw"],
            partitionByColumn: "fuel",
            percentStack: true,
          },
        ],
      },
    )
    expect(sharesProblem(resolved.renderQueries)).toBe(
      "Query 1: a 100% stack requires complete results. Narrow the query or aggregate the result in SQL.",
    )
    expect(
      buildEchartsOption(resolved.chart, resolved.renderQueries).series,
    ).toBeUndefined()
    expect(
      buildEchartsOption(
        resolved.chart,
        resolved.renderQueries.map((q) => ({ ...q, percentStack: false })),
      ).series,
    ).toHaveLength(2)
  })

  it("refuses a pie of a row-capped result, whose shares would be of the rows that came back", () => {
    // Given a pie over a result cut at the row limit (3 rows, 2 returned)
    const sql = "SELECT fuel, mw FROM mix"
    const result = (count: number) => ({
      type: "dql" as const,
      query: sql,
      count,
      columns: [col("fuel", "SYMBOL"), col("mw", "DOUBLE")],
      dataset: [
        ["gas", 2],
        ["wind", 1],
      ],
    })
    const pie = {
      xColumn: "fuel",
      queries: [{ type: "pie" as const, yColumns: ["mw"] }],
    }

    // When / Then it says why and draws nothing; the complete result draws
    const capped = resolveDraw([sql], [result(3)], pie)
    expect(sharesProblem(capped.renderQueries)).toBe(
      "Query 1: a pie requires complete results. Narrow the query or aggregate the result in SQL.",
    )
    expect(
      buildEchartsOption(capped.chart, capped.renderQueries).series,
    ).toBeUndefined()
    const whole = resolveDraw([sql], [result(2)], pie)
    expect(
      buildEchartsOption(whole.chart, whole.renderQueries).series,
    ).toHaveLength(1)
  })

  it("enables per-row Band hit targets only for configured selections", () => {
    const band = query({
      type: "band",
      xColumn: "x",
      roles: { lower: "lo", upper: "hi" },
      columns: [col("x", "STRING"), col("lo", "DOUBLE"), col("hi", "DOUBLE")],
      dataset: [
        ["a", 0, 5],
        ["b", 1, 6],
      ],
    })
    const build = (clickEnabled: boolean) =>
      seriesOf(
        buildEchartsOption({ xColumn: "x" }, [band], { clickEnabled }),
      )[0]
    expect(build(true).itemPayload).toMatchObject({ clickEnabled: true })
    expect(build(false).itemPayload).toMatchObject({ clickEnabled: false })
  })

  it("clears old units and percent bounds when updating the same chart", () => {
    // Given a mounted chart with percentage stacking and a percent format
    const chart = echarts.init(null, undefined, {
      renderer: "svg",
      ssr: true,
      width: 800,
      height: 400,
    })
    // ChartRenderer replaces the whole option on every draw.
    const render = (percentStack: boolean, formatted = false) => {
      chart.setOption(
        buildEchartsOption(
          { xColumn: "venue" },
          [{ ...venues, type: "stackedBar", percentStack }],
          formatted ? { formats: { volume: { kind: "percent" } } } : {},
        ),
        { notMerge: true },
      )
      return chart.getOption() as { yAxis: Loose[]; series: Loose[] }
    }
    try {
      expect(render(true).yAxis[0]).toMatchObject({ dataMin: 0, dataMax: 100 })
      const formatted = render(false, true)
      expect((formatted.yAxis[0].axisLabel as Loose).formatter).toBeTypeOf(
        "function",
      )
      expect((formatted.series[0].tooltip as Loose).valueFormatter).toBeTypeOf(
        "function",
      )

      // When these settings are cleared, then the live chart uses its defaults
      const cleared = render(false)
      expect(cleared.yAxis[0].dataMin).not.toBe(0)
      expect(cleared.yAxis[0].dataMax).not.toBe(100)
      expect((cleared.yAxis[0].axisLabel as Loose).formatter).toBeUndefined()
      expect(
        (cleared.series[0].tooltip as Loose | undefined)?.valueFormatter,
      ).toBeUndefined()
    } finally {
      chart.dispose()
    }
  })

  it("draws a pie as a full pie, a ring or a half ring", () => {
    // Given
    const pie = (pieShape?: "pie" | "donut" | "halfDonut") =>
      seriesOf(
        buildEchartsOption({ xColumn: "venue" }, [
          { ...venues, type: "pie", pieShape },
        ]),
      )[0]

    // When / Then
    expect(pie("pie").radius).toBe("70%")
    expect(pie(undefined).radius).toEqual(["35%", "70%"])
    expect(pie("halfDonut")).toMatchObject({ startAngle: 180, endAngle: 360 })
  })

  it("restores full geometry when a half donut becomes a donut", () => {
    // Given an existing half donut
    const build = (pieShape: "donut" | "halfDonut") =>
      buildEchartsOption({ xColumn: "venue" }, [
        { ...venues, type: "pie", pieShape },
      ])
    const chart = echarts.init(null, undefined, {
      renderer: "svg",
      ssr: true,
      width: 640,
      height: 360,
    })
    try {
      chart.setOption(build("halfDonut"))
      expect(seriesOf(chart.getOption())[0].startAngle).toBe(180)

      // When ChartRenderer redraws the same chart as a full donut
      chart.setOption(build("donut"), { notMerge: true })

      // Then the previous arc and offset no longer apply
      expect(seriesOf(chart.getOption())[0]).toMatchObject({
        center: ["50%", "50%"],
        startAngle: 90,
        endAngle: "auto",
      })
    } finally {
      chart.dispose()
    }
  })

  it("uses independent legends for different scatter color measures", () => {
    const measure = (name: string, values: number[]) =>
      query({
        type: "scatter",
        columns: [col("x", "DOUBLE"), col("y", "DOUBLE"), col(name, "DOUBLE")],
        dataset: values.map((value, index) => [index, index, value]),
        xColumn: "x",
        yColumns: ["y"],
        scatter: { color: name },
      })
    const option = buildEchartsOption(
      { xColumn: "x" },
      [measure("score", [2, 9]), measure("pressure", [100, 900])],
      { colors: lightColors },
    )
    expect(option.visualMap).toMatchObject([
      { min: 2, max: 9, seriesIndex: [0], text: ["9", "score  2"] },
      { min: 100, max: 900, seriesIndex: [1], text: ["900", "pressure  100"] },
    ])
  })

  it("sizes and colours points by columns", () => {
    // Given
    const points = query({
      type: "scatter",
      columns: [
        col("spread", "DOUBLE"),
        col("latency", "DOUBLE"),
        col("volume", "DOUBLE"),
        col("score", "DOUBLE"),
      ],
      dataset: [
        [1, 2, 0, 10],
        [3, 4, 100, 90],
      ],
      xColumn: "spread",
      yColumns: ["latency"],
      scatter: { size: "volume", color: "score" },
    })

    // When
    const option = buildEchartsOption({ xColumn: "spread" }, [points], {
      colors: lightColors,
    })

    // Then
    const s = seriesOf(option)[0]
    expect(s.data).toEqual([
      [1, 2, 0, 10],
      [3, 4, 100, 90],
    ])
    const size = s.symbolSize as (v: unknown) => number
    expect(size([1, 2, 0, 10])).toBe(6)
    expect(size([3, 4, 100, 90])).toBe(32)
    expect(option.visualMap).toMatchObject({
      dimension: 3,
      min: 10,
      max: 90,
      seriesIndex: [0],
    })
    expect(option.tooltip).toMatchObject({ trigger: "item" })
    // The colour scale names its column
    expect((option.visualMap as { text: string[] }).text[1]).toMatch(/^score/)
  })

  it("shows each of a point's values in its own column's format", () => {
    // Given latency in ms and volume compact
    const points = query({
      type: "scatter",
      columns: [
        col("spread", "DOUBLE"),
        col("latency", "DOUBLE"),
        col("volume", "DOUBLE"),
      ],
      dataset: [[1, 2.5, 12000]],
      xColumn: "spread",
      yColumns: ["latency"],
      scatter: { size: "volume" },
    })
    const option = buildEchartsOption({ xColumn: "spread" }, [points], {
      formats: {
        latency: { decimals: 1, suffix: " ms" },
        volume: { compact: true },
      },
    })

    // When
    const tooltip = seriesOf(option)[0].tooltip as {
      formatter: (p: unknown) => string
    }
    const html = tooltip.formatter({
      seriesName: "latency",
      value: [1, 2.5, 12000, null],
    })

    // Then
    expect(html).toContain("latency <b>2.5 ms</b>")
    expect(html).toContain("volume <b>12K</b>")
    expect(html).not.toContain("12000 ms")
  })

  it("draws lines and open bands together, with bounds and orientation taken from the measure axis", () => {
    for (const horizontal of [true, false]) {
      const option = buildEchartsOption(
        {
          xColumn: "venue",
          horizontal,
          references: [
            { type: "line", value: 70, label: "Target", color: "warning" },
            { type: "band", from: 85, color: "negative" },
            { type: "band", to: 20 },
          ],
        },
        [venues],
        { colors: lightColors },
      )
      const marks = seriesOf(option).find((s) => s.id === "chart-references-0")
      const axis = horizontal ? "xAxis" : "yAxis"
      expect(first(option[axis])).toMatchObject({ dataMin: 20, dataMax: 85 })
      expect(marks?.markLine).toMatchObject({
        data: [{ [axis]: 70, lineStyle: { color: lightColors.dataSeries3 } }],
      })
      expect(marks?.markArea).toMatchObject({
        data: [
          [
            {
              coord: horizontal ? [85, -Infinity] : [-Infinity, 85],
              itemStyle: { color: lightColors.dataNegative },
            },
            { coord: [Infinity, Infinity] },
          ],
          [
            { coord: [-Infinity, -Infinity] },
            { coord: horizontal ? [20, Infinity] : [Infinity, 20] },
          ],
        ],
      })
      const chart = echarts.init(null, undefined, {
        renderer: "svg",
        ssr: true,
        width: 640,
        height: 360,
      })
      try {
        chart.setOption(option)
        expect(chart.renderToSVGString()).toContain("Target")
        chart.setOption(buildEchartsOption({ xColumn: "venue" }, [venues]), {
          notMerge: true,
        })
        expect(chart.renderToSVGString()).not.toContain("Target")
      } finally {
        chart.dispose()
      }
    }
  })

  it("pauses a right-axis reference until a right-axis series is present", () => {
    const config = {
      xColumn: "venue",
      rightAxis: { max: 130 },
      references: [
        { type: "line" as const, axis: "right" as const, value: 120 },
      ],
    }
    const right = { ...venues, index: 1, axis: "right" as const }
    const paused = buildEchartsOption(config, [venues])
    expect(seriesOf(paused)).toHaveLength(1)
    const option = buildEchartsOption(config, [venues, right])
    expect(seriesOf(option)).toContainEqual(
      expect.objectContaining({ id: "chart-references-1", yAxisIndex: 1 }),
    )
    expect((option.yAxis as Loose[])[1]).toMatchObject({
      max: 130,
      dataMax: 120,
    })
  })

  it("clears bounds when Events replaces a reference line on a mounted axis", () => {
    const series = query({
      columns: [col("ts", "TIMESTAMP"), col("volume", "DOUBLE")],
      dataset: [
        ["2026-01-01T00:00:00Z", 10],
        ["2026-01-01T00:01:00Z", 20],
      ],
      xColumn: "ts",
      yColumns: ["volume"],
    })
    const context = {
      formats: {
        volume: { thresholds: [{ value: 1000, tone: "warning" as const }] },
      },
    }
    const chart = echarts.init(null, undefined, {
      renderer: "svg",
      ssr: true,
      width: 640,
      height: 360,
    })
    const extent = () =>
      (
        chart as unknown as {
          getModel: () => {
            getComponent: (axis: string) => {
              axis: { scale: { getExtent: () => number[] } }
            }
          }
        }
      )
        .getModel()
        .getComponent("yAxis")
        .axis.scale.getExtent()
    try {
      chart.setOption(
        buildEchartsOption(
          { xColumn: "ts", references: [{ type: "line", value: 1000 }] },
          [series],
          context,
        ),
      )
      expect(extent()[1]).toBeGreaterThanOrEqual(1000)
      chart.setOption(
        buildEchartsOption(
          {
            xColumn: "ts",
            events: [
              {
                index: 1,
                columns: [col("ts", "TIMESTAMP"), col("note", "STRING")],
                dataset: [["2026-01-01T00:00:30Z", "Deploy"]],
                columnsRole: {},
              },
            ],
          },
          [series],
          context,
        ),
        // ChartRenderer replaces the whole option on every draw.
        { notMerge: true },
      )
      expect(extent()).toEqual([10, 20])
    } finally {
      chart.dispose()
    }
  })

  it("builds reference bands for 160,000 points without spreading them as arguments", () => {
    const names = Array.from({ length: 16 }, (_, i) => `metric${i}`)
    const dataset = Array.from({ length: 10_000 }, (_, i) => [
      i,
      ...names.map((_, j) => i + j),
    ])
    const option = buildEchartsOption(
      { xColumn: "axis", references: [{ type: "band", to: 100 }] },
      [
        query({
          columns: [
            col("axis", "INT"),
            ...names.map((name) => col(name, "INT")),
          ],
          dataset,
          xColumn: "axis",
          yColumns: names,
        }),
      ],
      {
        colors: lightColors,
        formats: { metric0: { thresholds: [{ value: 100, tone: "warning" }] } },
      },
    )
    expect(
      seriesOf(option).find((series) => series.id === "chart-references-0"),
    ).toHaveProperty("markArea")
  })

  it("drops options a chart no longer offers when saving", () => {
    // Given a laid-down chart that became a pie, with references
    const tab = {
      index: 0,
      label: "Q1",
      query: "a",
      columns: [col("venue", "SYMBOL"), col("volume", "DOUBLE")],
      xColumn: "venue",
      inferredX: "venue",
      compatible: true,
      inferredChart: { type: "bar" as const, yColumns: ["volume"] },
    }

    // When
    const saved = withoutUnofferedOptions(
      {
        xColumn: "venue",
        horizontal: true,
        references: [{ type: "line", value: 25 }],
        queries: [{ type: "pie", yColumns: ["volume"] }],
      },
      [tab],
    )

    // Then
    expect(saved.horizontal).toBeUndefined()
    expect(saved.references).toEqual([{ type: "line", value: 25 }])
  })

  it("offers options by the queries the chart draws", () => {
    // Given bars, a line on another x-axis (left out), and a pie next to a line
    const tab = (index: number, compatible: boolean) => ({
      index,
      label: `Q${index + 1}`,
      query: "a",
      columns: [col("venue", "SYMBOL"), col("volume", "DOUBLE")],
      xColumn: "venue",
      inferredX: "venue",
      compatible,
      inferredChart: { type: "bar" as const, yColumns: ["volume"] },
    })

    // When
    const barsAndLeftOut = chartOptionsOffered(
      {
        xColumn: "venue",
        queries: [
          { type: "bar", yColumns: ["volume"] },
          { type: "line", yColumns: ["volume"] },
        ],
      },
      [tab(0, true), tab(1, false)],
    )
    const pieAndLine = chartOptionsOffered(
      {
        xColumn: "venue",
        queries: [
          { type: "pie", yColumns: ["volume"] },
          { type: "line", yColumns: ["volume"] },
        ],
      },
      [tab(0, true), tab(1, true)],
    )

    // Then the left-out line does not stop the bars lying down, and a pie
    // next to a line is left out, so the line can show references
    expect(barsAndLeftOut.lieDown).toBe(true)
    expect(pieAndLine).toMatchObject({
      lieDown: false,
    })
  })

  it("measures crowding of lying bars down the plot's height", () => {
    // Given 30 bars lying down
    const bars = query({
      type: "bar",
      columns: [col("venue", "SYMBOL"), col("volume", "DOUBLE")],
      dataset: Array.from({ length: 30 }, (_, i) => [`v${i}`, i + 1]),
      xColumn: "venue",
      yColumns: ["volume"],
    })
    const option = buildEchartsOption({ xColumn: "venue", horizontal: true }, [
      bars,
    ])

    // When / Then: a wide, short cell is crowded, a tall one is not
    expect(chartZoomDensity(option, 1000, 300).wheel).toBe(true)
    expect(chartZoomDensity(option, 300, 3000).wheel).toBe(false)
  })

  it("maps the agent's options both ways", () => {
    // Given / When
    const q = mapQueryChart({
      type: "scatter",
      y_columns: ["y"],
      percent_stack: null,
      pie_shape: null,
      scatter: { size: "n", color: null },
    })

    // Then
    expect(q).toEqual({
      type: "scatter",
      yColumns: ["y"],
      scatter: { size: "n" },
    })
    expect(
      mapChartOptions({
        horizontal: true,
        references: [{ type: "band", from: 20, to: null }],
      }),
    ).toEqual({ horizontal: true, references: [{ type: "band", from: 20 }] })
    expect(mapChartOptions({ horizontal: null, references: null })).toEqual({})
    expect(mapChartOptions({ horizontal: false, references: [] })).toEqual({
      horizontal: undefined,
      references: undefined,
    })
    expect(
      toChartConfigWire({
        xColumn: "x",
        horizontal: true,
        references: [{ type: "line", value: 25 }],
        queries: [{ type: "pie", yColumns: ["v"], pieShape: "halfDonut" }],
      }),
    ).toMatchObject({
      horizontal: true,
      references: [{ type: "line", value: 25 }],
      queries: [{ pie_shape: "halfDonut" }],
    })
  })

  it("reports options that cannot apply", () => {
    // Given a line chart asked to lie down and to draw on an unavailable right axis
    const columns = [col("ts", "TIMESTAMP"), col("n", "LONG")]
    const result = {
      query: "a",
      columns,
      dataset: [["2026-01-01T00:00:00.000000Z", 1]],
      count: 1,
      timestamp: -1,
    }
    const config = {
      xColumn: "ts",
      horizontal: true,
      references: [
        { type: "line" as const, value: 42, axis: "right" as const },
      ],
      queries: [{ type: "line" as const, yColumns: ["n"] }],
    }

    // When
    const problems = drawProblems(
      resolveDraw(["a"], [result] as never, config),
      config,
    )

    // Then
    expect(problems.map((p) => p.message)).toEqual([
      expect.stringMatching(
        /^horizontal is ignored: .*Query 1 uses Line/,
      ) as string,
    ])
  })
})

describe("zoom slider labels", () => {
  const chart = (type: string, x: (string | number)[]) =>
    buildEchartsOption(
      { xColumn: "x" },
      [
        query({
          columns: [col("x", type), col("y", "DOUBLE")],
          dataset: x.map((value, i) => [value, i]),
          xColumn: "x",
          yColumns: ["y"],
        }),
      ],
      { notebook: true },
    )
  it.each([
    ["a numeric X", () => chart("LONG", [10, 20])],
    [
      "a time X",
      () =>
        chart("TIMESTAMP", [
          "2026-01-01T00:00:00.000000Z",
          "2026-01-01T00:01:00.000000Z",
        ]),
    ],
    ["plain text categories", () => chart("SYMBOL", ["EBS", "LMAX"])],
    [
      "legacy categories",
      () =>
        buildEchartsOption({ xColumn: "kind" }, [
          { ...categoryFixture, type: "bar" },
        ]),
    ],
    [
      "an opaque custom option",
      () =>
        ({
          xAxis: { type: "category", data: ["\u241f[true]", "\u241f[false]"] },
          yAxis: { type: "value" },
          series: [{ type: "bar", data: [1, 2] }],
        }) as ZoomableOption,
    ],
  ] as const)("keeps ECharts' own slider labels for %s", (_, build) => {
    // Given a zoomed chart whose X is not notebook-encoded categories
    // Then its slider keeps ECharts' own label text
    expect(zoomSlider(build()).labelFormatter).toBeUndefined()
  })
})
