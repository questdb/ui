import { describe, expect, it } from "vitest"
import * as echarts from "echarts"
import type { EChartsOption } from "echarts"
import { darkColors, lightColors, withAlpha } from "../../../../theme"
import "./echartsSetup"
import { buildEchartsOption, type ResolvedQuery } from "./buildEchartsOption"
import { createQuestdbTheme } from "./questdbTheme"
import { bindChartZoom } from "./chartZoomBinding"
import { chartLegendSelected } from "../cellVirtualization/chartZoomStore"
import { ensureMaps } from "../customChart/maps"
import { resolveDraw } from "../DrawCanvas/drawCanvasUtils"
import { mapOption } from "../visuals/visualOptions"
import { DEFAULT_ZOOM, withViewState } from "./zoomWindow"

const result: ResolvedQuery = {
  index: 0,
  xColumn: "region",
  type: "line",
  axis: "left",
  yColumns: ["price", "volume", "fee"],
  columns: [
    { name: "region", type: "SYMBOL" },
    { name: "price", type: "DOUBLE" },
    { name: "volume", type: "DOUBLE" },
    { name: "fee", type: "DOUBLE" },
  ],
  dataset: [
    ["east", 10, 30, 2],
    ["west", 34, 20, 4],
  ],
}
type Series = { id: string; name: string; itemStyle?: { color?: string } }
const seriesOf = (option: EChartsOption) => option.series as Series[]
type Chart = ReturnType<typeof echarts.init>
const modelOf = (chart: Chart, index: number) =>
  (
    chart as unknown as {
      getModel: () => {
        getSeriesByIndex: (index: number) => {
          getDataParams: (index: number) => {
            seriesName: string
            color: string
            value: unknown
          }
          getData: () => {
            getItemGraphicEl: (index: number) => {
              style: { fill: string; stroke: string }
            }
          }
        }
      }
    }
  )
    .getModel()
    .getSeriesByIndex(index)

describe.each([
  ["light", lightColors],
  ["dark", darkColors],
] as const)("%s named series colors", (theme, colors) => {
  const draw = (test: (chart: ReturnType<typeof echarts.init>) => void) => {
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
  const optionOf = (queries: ResolvedQuery[], notebook = true) =>
    buildEchartsOption({ xColumn: "region" }, queries, { colors, notebook })

  it.each([
    "line",
    "area",
    "stepLine",
    "stepArea",
    "bar",
    "stackedBar",
    "scatter",
  ] as const)(
    "recolors only the first %s series and preserves default palette assignments",
    (type) =>
      draw((chart) => {
        // Given three ordinary palette entries
        const query = { ...result, type }
        const actual = () =>
          query.yColumns.map((_, seriesIndex) =>
            chart.getVisual({ seriesIndex, dataIndex: 0 }, "color"),
          )
        const defaults = [
          colors.dataSeries9,
          colors.dataNegative,
          colors.dataSeries3,
        ]
        chart.setOption({ ...optionOf([query], false), animation: false })
        expect(actual()).toEqual(defaults)

        // When the first column gets a named color and then returns to Default
        const pinned = {
          ...query,
          seriesColors: [{ column: "price", color: "purple" as const }],
        }
        chart.setOption(
          { ...optionOf([pinned]), animation: false },
          { notMerge: true },
        )

        // Then the points and the legend use that hue and the other colors stay put
        expect(actual()).toEqual([colors.dataSeries6, ...defaults.slice(1)])
        expect(chart.renderToSVGString()).toMatch(
          new RegExp(
            `fill="${colors.dataSeries6}"[^>]*ecmeta_ssr_type="legend"|ecmeta_ssr_type="legend"[^>]*fill="${colors.dataSeries6}"`,
            "i",
          ),
        )
        chart.setOption(
          { ...optionOf([query]), animation: false },
          { notMerge: true },
        )
        expect(actual()).toEqual(defaults)
      }),
  )

  it("uses independently selectable legend entries for the same label in two query slots", () =>
    draw((chart) => {
      // Given the same mapped metric in two slots
      const first: ResolvedQuery = {
        ...result,
        yColumns: ["price"],
        seriesColors: [{ column: "price", color: "purple" }],
      }
      const second: ResolvedQuery = {
        ...first,
        index: 1,
        axis: "right",
        seriesColors: [{ column: "price", color: "amber" }],
      }
      const option = optionOf([first, second])
      expect(seriesOf(option).map((series) => series.name)).toEqual([
        "price (Query 1)",
        "price (Query 2)",
      ])
      chart.setOption({ ...option, animation: false })
      expect(chart.getVisual({ seriesIndex: 0 }, "color")).toBe(
        colors.dataSeries6,
      )
      expect(chart.getVisual({ seriesIndex: 1 }, "color")).toBe(
        colors.dataSeries3,
      )
      const scope = { cellId: `duplicate-${theme}`, bufferId: 1 }
      let authored = option
      const binding = bindChartZoom(chart, scope, () => authored)

      // When the first is hidden and a fresh result can use the ordinary label
      chart.dispatchAction({
        type: "legendToggleSelect",
        name: "price (Query 1)",
      })
      expect(chart.renderToSVGString()).not.toContain(
        `stroke="${colors.dataSeries6}"`,
      )
      expect(chart.renderToSVGString()).toContain(
        `stroke="${colors.dataSeries3}"`,
      )
      const refreshed = optionOf([
        {
          ...first,
          dataset: [
            ["east", 3, 1, 0],
            ["west", 6, 1, 0],
          ],
        },
      ])
      expect(modelOf(chart, 1).getDataParams(0)).toMatchObject({
        seriesName: "price (Query 2)",
        color: colors.dataSeries3,
        value: 10,
      })
      const hidden = chartLegendSelected(scope)
      expect(hidden?.[seriesOf(option)[0].id]).toBe(false)
      authored = refreshed
      chart.setOption(
        {
          ...withViewState(refreshed, () => DEFAULT_ZOOM, hidden).option,
          animation: false,
        },
        { notMerge: true },
      )

      // Then the surviving series keeps its visibility state under its new label
      expect(chart.renderToSVGString()).not.toContain(
        `stroke="${colors.dataSeries6}"`,
      )
      binding.dispose()
    }))

  it("keeps a metric hue dormant on partitions and reserves defaults for both labels in a collision", () =>
    draw((chart) => {
      // Given labels which collide only after the renderer joins the group and metric
      const partition: ResolvedQuery = {
        ...result,
        yColumns: ["price", "extra · price"],
        dataset: [
          ["east", 10, 30, 2, 4, "late"],
          ["west", 34, 20, 4, 2, "late · extra"],
        ],
        columns: [
          ...result.columns,
          { name: "extra · price", type: "DOUBLE" },
          { name: "groups", type: "SYMBOL" },
        ],
        partitionByColumn: "groups",
        seriesColors: [{ column: "price", color: "amber" }],
      }
      chart.setOption({ ...optionOf([partition], false), animation: false })
      const visible = (option: EChartsOption) =>
        seriesOf(option).map((_, seriesIndex) =>
          chart.getVisual({ seriesIndex }, "color"),
        )
      const automatic = visible(optionOf([partition], false))

      // When the partition generates independent legend entries
      const partitioned = optionOf([partition])
      chart.setOption({ ...partitioned, animation: false }, { notMerge: true })

      // Then the collision has distinct identities, and the original palette and dormant hue survive
      expect(visible(partitioned)).toEqual(automatic)
      const duplicates = seriesOf(partitioned).filter((series) =>
        series.name.startsWith("late · extra · price ("),
      )
      expect(duplicates).toHaveLength(2)
      expect(
        new Set(duplicates.map(({ id, name }) => JSON.stringify([id, name])))
          .size,
      ).toBe(2)
      const plain = optionOf([
        {
          ...partition,
          partitionByColumn: undefined,
          yColumns: ["extra · price", "price"],
        },
      ])
      chart.setOption({ ...plain, animation: false }, { notMerge: true })
      expect(visible(plain)).toEqual([colors.dataSeries9, colors.dataSeries3])
    }))

  it("draws a Band and its line with independent hues, and reuses role hues for ranges and boxes", () =>
    draw((chart) => {
      // Given a named role and an ordinary line inside its band
      const band: ResolvedQuery = {
        ...result,
        type: "band",
        name: "Envelope",
        yColumns: ["price"],
        roles: { lower: "fee", upper: "volume" },
        roleColors: { band: "purple", range: "amber", box: "teal" },
        seriesColors: [{ column: "price", color: "red" }],
      }

      // When rendering the band, a renamed range, a Gantt and a box
      const option = optionOf([band])
      chart.setOption({ ...option, animation: false }, { notMerge: true })
      // Then the legend and tooltip identify the metric separately from the fill
      expect(seriesOf(option).map((s) => s.name)).toEqual(["Envelope", "price"])
      expect(modelOf(chart, 1).getDataParams(0)).toMatchObject({
        seriesName: "price",
        value: 10,
      })
      expect(chart.renderToSVGString()).toMatch(
        new RegExp(`fill="${colors.dataSeries6}" fill-opacity="0.22"`, "i"),
      )
      expect(chart.renderToSVGString()).toContain(
        `stroke="${colors.dataNegative}"`,
      )
      const range: ResolvedQuery = {
        ...band,
        type: "rangeBar",
        name: "Renamed interval",
        roles: { start: "fee", end: "volume" },
      }
      chart.setOption(
        { ...optionOf([range]), animation: false },
        { notMerge: true },
      )
      expect(modelOf(chart, 0).getDataParams(0)).toMatchObject({
        seriesName: "Renamed interval",
        color: colors.dataSeries3,
      })
      const gantt: ResolvedQuery = {
        ...range,
        columns: result.columns.map((c) =>
          c.name === "fee" || c.name === "volume"
            ? { ...c, type: "TIMESTAMP" }
            : c,
        ),
        dataset: [
          ["east", 10, "2026-01-01T01:00:00.000Z", "2026-01-01T00:00:00.000Z"],
        ],
      }
      chart.setOption(
        { ...optionOf([gantt]), animation: false },
        { notMerge: true },
      )
      expect(chart.getVisual({ seriesIndex: 0 }, "color")).toBe(
        colors.dataSeries3,
      )
      const box: ResolvedQuery = {
        ...band,
        type: "boxplot",
        roles: {
          min: "fee",
          q1: "fee",
          median: "price",
          q3: "volume",
          max: "volume",
        },
      }
      chart.setOption(
        { ...optionOf([box]), animation: false },
        { notMerge: true },
      )

      // Then the box's outline and tint come from its own hue
      const { fill, stroke } = modelOf(chart, 0)
        .getData()
        .getItemGraphicEl(0).style
      expect(stroke).toBe(colors.dataSeries2)
      expect(echarts.color.parse(fill)).toEqual([
        ...echarts.color.parse(colors.dataSeries2).slice(0, 3),
        Math.round(255 * 0.18) / 255,
      ])
    }))

  it("keeps a hue by metric name as result columns and SQL statements move", () =>
    draw((chart) => {
      // Given two positional slots with the same mapped metric and different hues
      const config = {
        xColumn: "region",
        queries: [
          {
            type: "line" as const,
            yColumns: ["price", "volume"],
            seriesColors: [{ column: "price", color: "purple" as const }],
          },
          {
            type: "line" as const,
            yColumns: ["price"],
            seriesColors: [{ column: "price", color: "orange" as const }],
          },
        ],
      }
      const read = (query: string, price: number, statementIndex: number) => ({
        type: "dql" as const,
        query,
        statementIndex,
        columns: [
          result.columns[1],
          result.columns[0],
          ...result.columns.slice(2),
        ],
        dataset: [[price, "east", 30, 2]],
        count: 1,
      })
      const examine = (slots: string[], results: ReturnType<typeof read>[]) => {
        const { chart: settings, renderQueries } = resolveDraw(
          slots,
          results,
          config,
        )
        const option = buildEchartsOption(settings, renderQueries, {
          colors,
          notebook: true,
        })
        chart.setOption({ ...option, animation: false }, { notMerge: true })
        return seriesOf(option).map((_, i) =>
          modelOf(chart, i).getDataParams(0),
        )
      }

      // When a new statement takes the first slot, and when the first statement disappears
      const inserted = examine(
        ["new", "old", "last"],
        [read("new", 100, 0), read("old", 50, 1), read("last", 20, 2)],
      )
      const removed = examine(["last"], [read("last", 20, 0)])

      // Then names still bind after a SELECT reorder, and the colors follow the slot
      expect(inserted[0]).toMatchObject({
        value: 100,
        color: colors.dataSeries6,
      })
      expect(inserted[2]).toMatchObject({
        value: 50,
        color: colors.dataSeries5,
      })
      expect(removed[0]).toMatchObject({ value: 20, color: colors.dataSeries6 })
    }))

  it("keeps the preserved hue behind Scatter's numeric scale and uses it for size-only points", () =>
    draw((chart) => {
      // Given a Scatter metric with its own hue and a size encoding
      const points: ResolvedQuery = {
        ...result,
        type: "scatter",
        yColumns: ["price"],
        scatter: { size: "volume" },
        seriesColors: [{ column: "price", color: "orange" }],
      }

      // When drawing before, during and after a numeric hue mapping
      const drawPoints = (q: ResolvedQuery) => {
        chart.setOption(
          { ...optionOf([q]), animation: false },
          { notMerge: true },
        )
        return chart.getVisual({ seriesIndex: 0, dataIndex: 0 }, "color")
      }
      const first = drawPoints(points)
      const mapped = drawPoints({
        ...points,
        scatter: { ...points.scatter, color: "fee" },
      })
      const restored = drawPoints(points)

      // Then only the numeric mapping replaces the chosen hue
      expect(first).toBe(colors.dataSeries5)
      if (typeof mapped !== "string")
        throw new Error("Expected a solid point color")
      expect(echarts.color.parse(mapped)).toEqual(
        echarts.color.parse(withAlpha(colors.dataSeries9, 0.25)),
      )
      expect(restored).toBe(colors.dataSeries5)
    }))

  it("uses the point hue for a measured zero and the hollow outline of a missing size", async () => {
    // Given a measured zero, an unknown size, and a nonzero point
    await ensureMaps(["world"])
    const statements = [
      {
        columns: [
          { name: "lat", type: "DOUBLE" },
          { name: "lon", type: "DOUBLE" },
          { name: "size", type: "DOUBLE" },
        ],
        rows: [
          [0, 0, 0],
          [25, 25, null],
          [50, 25, 30],
        ],
      },
    ]
    const { option } = mapOption({
      visual: {
        type: "map",
        mapMode: "points",
        pointColor: "orange",
        columns: { lat: "lat", lon: "lon", value: "size" },
      },
      statements,
      colors,
      formats: {},
    })

    // When drawing that world map with its named hue
    draw((chart) => {
      chart.setOption({ ...option, animation: false })
      const data = modelOf(chart, 0).getData()
      const svg = chart.renderToSVGString()

      // Then the zero's marker is filled, while the missing marker has that hue only on its outline
      expect(chart.getVisual({ seriesIndex: 0, dataIndex: 0 }, "color")).toBe(
        colors.dataSeries5,
      )
      expect(chart.getVisual({ seriesIndex: 0, dataIndex: 1 }, "color")).toBe(
        "transparent",
      )
      expect(chart.getVisual({ seriesIndex: 0, dataIndex: 2 }, "color")).toBe(
        colors.dataSeries5,
      )
      expect(svg).toContain(`stroke="${colors.dataSeries5}"`)
      expect(data.getItemGraphicEl(1)).toBeDefined()
    })
  })
})
