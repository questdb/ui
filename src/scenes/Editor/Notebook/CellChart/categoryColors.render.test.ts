import { describe, expect, it } from "vitest"
import * as echarts from "echarts"
import type { EChartsOption } from "echarts"
import { darkColors, lightColors, withAlpha } from "../../../../theme"
import "./echartsSetup"
import { buildEchartsOption, type ResolvedQuery } from "./buildEchartsOption"
import { createQuestdbTheme } from "./questdbTheme"
import {
  chordOption,
  graphOption,
  sankeyOption,
  sunburstOption,
  treemapOption,
  volumeProfileOption,
} from "../visuals/visualOptions"
import type { StatementRows } from "../visuals/statementRows"
import type { VisualConfig } from "./chartTypes"

const columns = [
  { name: "asset", type: "SYMBOL" },
  { name: "region", type: "SYMBOL" },
  { name: "price", type: "DOUBLE" },
  { name: "volume", type: "DOUBLE" },
]
const query: ResolvedQuery = {
  index: 0,
  xColumn: "asset",
  type: "pie",
  axis: "left",
  yColumns: ["price"],
  columns,
  dataset: [
    ["BTC", "N", 10, 20],
    ["ETH", "S", 20, 30],
    ["SOL", "N", 30, 40],
  ],
}
type Chart = ReturnType<typeof echarts.init>
const legendColor = (color: string) =>
  new RegExp(
    'fill="' +
      color +
      '"[^>]*ecmeta_ssr_type="legend"|ecmeta_ssr_type="legend"[^>]*fill="' +
      color +
      '"',
  )

type VisualItem = {
  name: string
  itemStyle: { color: string }
  children?: VisualItem[]
}
const firstData = (option: EChartsOption) =>
  (option.series as { data: VisualItem[] }[])[0].data

describe.each([
  ["light", lightColors],
  ["dark", darkColors],
] as const)("%s category colors", (theme, colors) => {
  const draw = (test: (chart: Chart) => void) => {
    echarts.registerTheme(theme, createQuestdbTheme(colors))
    const chart = echarts.init(null, theme, {
      renderer: "svg",
      ssr: true,
      width: 640,
      height: 400,
    })
    try {
      test(chart)
    } finally {
      chart.dispose()
    }
  }
  const optionOf = (queries: ResolvedQuery[]) =>
    buildEchartsOption({ xColumn: "asset" }, queries, {
      colors,
      notebook: true,
    })
  const visualContext = (
    visual: VisualConfig,
    rows: StatementRows["rows"],
  ) => ({
    colors,
    visual,
    statements: [
      { columns, rows },
      { columns, rows },
    ],
    formats: {},
  })

  it.each(["pie", "donut", "halfDonut"] as const)(
    "pins a %s slice through refresh while other slices and their legend keep the native palette",
    (pieShape) =>
      draw((chart) => {
        // Given three ordinary slices
        const set = (q: ResolvedQuery) =>
          chart.setOption(
            { ...optionOf([q]), animation: false },
            { notMerge: true },
          )
        const actual = () =>
          [0, 1, 2].map((dataIndex) =>
            chart.getVisual({ seriesIndex: 0, dataIndex }, "color"),
          )
        const defaults = [
          colors.dataSeries9,
          colors.dataNegative,
          colors.dataSeries3,
        ]
        set({ ...query, pieShape })
        expect(actual()).toEqual(defaults)

        // When BTC has a pin, disappears, then returns at another position
        const pinned = {
          ...query,
          pieShape,
          categoryColors: [
            { column: "asset", value: "BTC", color: "orange" as const },
          ],
        }
        set(pinned)
        expect(actual()).toEqual([colors.dataSeries5, ...defaults.slice(1)])
        expect(chart.renderToSVGString()).toMatch(
          legendColor(colors.dataSeries5),
        )
        set({ ...pinned, dataset: query.dataset.slice(1) })
        expect(actual().slice(0, 2)).toEqual(defaults.slice(0, 2))
        set({
          ...pinned,
          dataset: [query.dataset[1], query.dataset[0], query.dataset[2]],
        })

        // Then only the same category has the pin, until Default clears it
        expect(actual()).toEqual([defaults[0], colors.dataSeries5, defaults[2]])
        set(query)
        expect(actual()).toEqual(defaults)
      }),
  )

  it("matches a partition by slot, grouping column, metric and the actual category", () =>
    draw((chart) => {
      // Given two slots, two metrics and two categories
      const first = {
        ...query,
        type: "line" as const,
        partitionByColumn: "region",
        yColumns: ["price", "volume"],
      }
      const pins = [
        {
          column: "region",
          metric: "price",
          value: "N",
          color: "purple" as const,
        },
      ]
      const set = (a: ResolvedQuery) =>
        chart.setOption(
          {
            ...optionOf([a, { ...first, index: 1 }]),
            animation: false,
          },
          { notMerge: true },
        )
      const actual = () =>
        [0, 1, 2, 3, 4].map((seriesIndex) =>
          chart.getVisual({ seriesIndex }, "color"),
        )
      set(first)
      const defaults = [
        colors.dataSeries9,
        colors.dataNegative,
        colors.dataSeries3,
        colors.dataSeries6,
        colors.dataSeries9,
      ]
      expect(actual()).toEqual(defaults)

      // When only the first metric in slot one gets a pin
      set({ ...first, categoryColors: pins })

      // Then all other series retain their native colors and scoped pins do not move
      expect(actual()).toEqual([colors.dataSeries6, ...defaults.slice(1)])
      const remapped = {
        ...first,
        partitionByColumn: "other region",
        columns: [...first.columns, { name: "other region", type: "SYMBOL" }],
        dataset: first.dataset.map((row) => [...row, row[1]]),
      }
      set({ ...remapped, categoryColors: pins })
      expect(actual()).toEqual(defaults)
      set({ ...first, categoryColors: pins })
      expect(actual()[0]).toBe(colors.dataSeries6)
      set(first)
      expect(actual()).toEqual(defaults)
    }))

  it("shares one Pie pin for the blank label and leaves literal NULL separate", () =>
    draw((chart) => {
      // Given empty text, SQL NULL and the literal text NULL
      const q = {
        ...query,
        dataset: [
          [null, "N", 9, 1],
          ["", "N", 11, 2],
          ["NULL", "N", 20, 3],
        ],
      }
      const read = () =>
        [0, 1, 2].map((dataIndex) =>
          chart.getVisual({ seriesIndex: 0, dataIndex }, "color"),
        )
      chart.setOption({ ...optionOf([q]), animation: false })

      // When pinning the blank label
      chart.setOption({
        ...optionOf([
          {
            ...q,
            categoryColors: [{ column: "asset", value: "", color: "olive" }],
          },
        ]),
        animation: false,
      })

      // Then both blank slices draw with that hue and retain the literal's palette slot
      expect(read()).toEqual([
        colors.dataSeries10,
        colors.dataSeries10,
        colors.dataSeries3,
      ])
    }))

  it("keeps partition identities independent when their display names collide", () =>
    draw((chart) => {
      // Given two distinct groups and columns form the same display label
      const q: ResolvedQuery = {
        ...query,
        type: "scatter",
        partitionByColumn: "region",
        columns: [...columns, { name: "part · price", type: "DOUBLE" }],
        yColumns: ["price", "part · price"],
        dataset: [
          ["BTC", "N", 10, 20, 30],
          ["BTC", "N · part", 20, 30, 40],
        ],
        categoryColors: [
          {
            column: "region",
            metric: "price",
            value: "N · part",
            color: "olive",
          },
        ],
      }
      const set = (input: ResolvedQuery) =>
        chart.setOption(
          { ...optionOf([input]), animation: false },
          { notMerge: true },
        )

      // When drawing a plain Scatter, then mapping a numeric scale
      set(q)
      const series = chart.getOption().series as { name: string }[]
      expect(series[1].name).not.toBe(series[2].name)
      expect(chart.getVisual({ seriesIndex: 1, dataIndex: 0 }, "color")).toBe(
        colors.dataNegative,
      )
      expect(chart.getVisual({ seriesIndex: 2, dataIndex: 0 }, "color")).toBe(
        colors.dataSeries10,
      )
      set({ ...q, scatter: { color: "volume" } })

      // Then the numeric scale takes over, and clearing it restores the pin
      expect(
        chart.getVisual({ seriesIndex: 2, dataIndex: 0 }, "color"),
      ).not.toBe(colors.dataSeries10)
      set(q)
      expect(chart.getVisual({ seriesIndex: 2, dataIndex: 0 }, "color")).toBe(
        colors.dataSeries10,
      )
    }))

  it("keeps volume profile colors distinct and the point of control visible as groups are hidden", () =>
    draw((chart) => {
      // Given four groups, including two that share the highest-volume price level
      const rows = [
        [null, "R", 6, 4],
        ["", "R", 7, 5],
        ["(NULL)", "R", 8, 6],
        ["other", "R", 8, 1],
      ]
      const visual: VisualConfig = {
        type: "volumeProfile",
        source: 0,
        columns: { group: "asset", value: "volume", price: "price" },
        categoryColors: [
          { source: 0, column: "asset", value: null, color: "purple" },
          { source: 0, column: "asset", value: "", color: "teal" },
          { source: 0, column: "asset", value: "(NULL)", color: "orange" },
        ],
        barColors: [{ source: 0, color: "red" }],
      }
      const set = (v: VisualConfig) =>
        chart.setOption(
          {
            ...volumeProfileOption(visualContext(v, rows)).option!,
            animation: false,
          },
          { notMerge: true },
        )
      const actual = (i: number) => chart.getVisual({ seriesIndex: i }, "color")

      // When the chart splits by asset
      set(visual)
      expect([0, 1, 2, 3].map(actual)).toEqual([
        colors.dataSeries6,
        colors.dataSeries2,
        colors.dataSeries5,
        colors.dataSeries6,
      ])
      const legend = (chart.getOption().legend as { data?: unknown[] }[])[0]
      expect(legend).toBeDefined()
      const series = chart.getOption().series as {
        name: string
        type: string
      }[]
      const groupNames = series
        .filter(({ type }) => type === "bar")
        .map(({ name }) => name)

      // Then the four legend entries are distinct and only toggle the group bars
      expect(new Set(groupNames).size).toBe(4)
      expect(chart.renderToSVGString()).toMatch(legendColor(colors.dataSeries6))
      expect(chart.renderToSVGString()).toMatch(legendColor(colors.dataSeries5))
      expect(chart.renderToSVGString()).toMatch(legendColor(colors.dataSeries6))

      // When the last group, then every group, is hidden
      const marker = new RegExp(
        `stroke="${colors.statusWarning}"[^>]*stroke-dasharray`,
      )
      for (const name of [...groupNames].reverse()) {
        chart.dispatchAction({ type: "legendUnSelect", name })
        // Then the dashed marker for the original total still renders
        const svg = chart.renderToSVGString()
        expect(svg).toMatch(marker)
        expect(svg).toContain(">Point of control</text>")
      }
      expect(legend.data).toEqual(groupNames)
      // A new blank pin works on NULL too. Older explicit NULL pins still win.
      set({
        ...visual,
        categoryColors: visual.categoryColors?.filter(
          (pin) => pin.value !== null,
        ),
      })
      expect([0, 1, 2].map(actual)).toEqual([
        colors.dataSeries2,
        colors.dataSeries2,
        colors.dataSeries5,
      ])
      set({ ...visual, columns: { ...visual.columns, group: undefined } })
      expect(actual(0)).toBe(colors.dataNegative)
      set({
        ...visual,
        source: 1,
        columns: { ...visual.columns, group: undefined },
      })
      expect(actual(0)).toBe(colors.dataSeries9)
      set(visual)
      expect(actual(0)).toBe(colors.dataSeries6)
    }))

  it.each([
    ["treemap", treemapOption],
    ["sunburst", sunburstOption],
  ] as const)(
    "uses the %s group color for descendants with no matching rule",
    (type, build) => {
      // Given two child values of the same group and one threshold
      const visual: VisualConfig = {
        type,
        columns: {
          path: ["region", "asset"],
          value: "volume",
          change: "price",
        },
        categoryColors: [
          { source: 0, column: "region", value: "N", color: "purple" },
        ],
      }
      const ctx = visualContext(visual, query.dataset)
      const fill = (hue: string) =>
        type === "treemap"
          ? withAlpha(hue, 0.2)
          : echarts.color.lerp(0.2, [colors.surfaceInset, hue])

      // When the format matches only the SOL leaf
      const data = firstData(
        build({
          ...ctx,
          formats: {
            price: { thresholds: [{ value: 25, tone: "negative" }] },
          },
        }).option!,
      )

      // Then the parent and the other child inherit the pin, and the second group uses its palette slot
      expect(data[0].itemStyle.color).toBe(fill(colors.dataSeries6))
      expect(data[0].children?.map((node) => node.itemStyle.color)).toEqual([
        fill(colors.dataSeries6),
        fill(colors.dataNegative),
      ])
      expect(data[1].itemStyle.color).toBe(fill(colors.dataNegative))
    },
  )

  it.each([
    ["graph", graphOption],
    ["sankey", sankeyOption],
    ["chord", chordOption],
  ] as const)(
    "pins a %s node whether it is a source or target, scoped to both mapped columns and the source slot",
    (type, build) => {
      // Given two links share North as an endpoint
      const visual: VisualConfig = {
        type,
        columns: { from: "asset", to: "region" },
        categoryColors: [
          {
            source: 0,
            column: "asset",
            to: "region",
            value: "North",
            color: "purple",
          },
        ],
      }
      const rows = [
        ["West", "North", 1, 10],
        ["North", "East", 2, 20],
        ["West", "North", 3, 30],
      ]
      const fill = (v: VisualConfig, r = rows) =>
        firstData(build(visualContext(v, r)).option!).find(
          (node) => node.name === "North",
        )?.itemStyle.color

      // When North's endpoint role changes on refresh
      expect(fill(visual, rows.slice(0, 1))).toBe(colors.dataSeries6)
      expect(fill(visual, rows.slice(1, 2))).toBe(colors.dataSeries6)

      // Then it has one color for either role and the pin never leaks to a different binding
      expect(fill(visual)).toBe(colors.dataSeries6)
      expect(
        fill({ ...visual, columns: { from: "asset", to: "volume" } }),
      ).toBe(colors.dataSeries3)
      expect(fill({ ...visual, source: 1 })).toBe(colors.dataNegative)
    },
  )
})
