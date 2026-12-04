import { describe, expect, it } from "vitest"
import * as echarts from "echarts"
import type { EChartsOption } from "echarts"
import { darkColors, lightColors } from "../../../../theme"
import { resolveDraw } from "../DrawCanvas/drawCanvasUtils"
import { ensureMaps } from "../customChart/maps"
import { liquidityHeatmapOption, mapOption } from "../visuals/visualOptions"
import type { ChartConfig } from "./chartTypes"
import { buildEchartsOption } from "./buildEchartsOption"
import { createQuestdbTheme } from "./questdbTheme"

type Chart = ReturnType<typeof echarts.init>
type Graphic = {
  style: { fill: string }
  childAt?: (index: number) => Graphic
  useState: (state: string) => void
  clearStates: () => void
}

const seriesOf = (chart: Chart, index: number) =>
  (
    chart as unknown as {
      getModel: () => {
        getSeriesByIndex: (index: number) => {
          getDataParams: (index: number) => { value: unknown }
          getData: () => {
            indexOfName: (name: string) => number
            getItemGraphicEl: (index: number) => Graphic | undefined
          }
        }
      }
    }
  )
    .getModel()
    .getSeriesByIndex(index)

const dataOf = (chart: Chart, index: number) => seriesOf(chart, index).getData()

const draw = (chart: Chart, option: EChartsOption) =>
  chart.setOption({ ...option, animation: false }, { notMerge: true })

const legend = (option: EChartsOption, index = 0) =>
  (Array.isArray(option.visualMap)
    ? option.visualMap[index]
    : option.visualMap) as {
    min: number
    max: number
    inRange: { color: string[] }
  }

const rgba = (color: unknown) => {
  if (typeof color !== "string") throw new Error("Expected a solid color")
  return echarts.color.parse(color)
}
const columnsOf = (...pairs: [string, string][]) =>
  pairs.map(([name, type]) => ({ name, type }))

describe.each([
  ["light", lightColors],
  ["dark", darkColors],
] as const)("%s notebook chart colors", (theme, colors) => {
  const makeChart = () => {
    echarts.registerTheme(theme, createQuestdbTheme(colors))
    return echarts.init(null, theme, {
      renderer: "svg",
      ssr: true,
      width: 640,
      height: 400,
    })
  }

  it("recolors Heatmap strips and their legend over the same global scale", () => {
    // Given duplicated coordinates, both signs of volume, and one missing reading
    const result = {
      type: "dql" as const,
      query: "SELECT bucket, asset, volume",
      count: 5,
      columns: columnsOf(
        ["bucket", "SYMBOL"],
        ["asset", "SYMBOL"],
        ["volume", "DOUBLE"],
      ),
      dataset: [
        ["09:00", "BTC", 800],
        ["09:00", "BTC", -10],
        ["10:00", "ETH", 2000],
        ["09:00", "ETH", null],
        ["10:00", "BTC", 14],
      ],
    }
    const config: ChartConfig = {
      xColumn: "bucket",
      queries: [
        {
          type: "heatmap",
          yColumns: [],
          heatmap: { y: "asset", value: "volume" },
        },
      ],
    }
    const optionFor = (query: ChartConfig["queries"][number]) => {
      const { chart, renderQueries } = resolveDraw([result.query], [result], {
        ...config,
        queries: [query],
      })
      return buildEchartsOption(chart, renderQueries, {
        colors,
        formats: { volume: { suffix: " BTC" } },
      })
    }
    const chart = makeChart()
    try {
      // When the author changes Blue to Purple
      draw(chart, optionFor(config.queries[0]))
      expect(rgba(dataOf(chart, 0).getItemGraphicEl(1)!.style.fill)).toEqual(
        rgba(colors.dataSeries9),
      )
      const purple = optionFor({ ...config.queries[0]!, colorScale: "purple" })
      draw(chart, purple)

      // Then the rendered high and low cells match the one legend and null stays empty
      const data = dataOf(chart, 0)
      expect(legend(purple)).toMatchObject({ min: -10, max: 2000 })
      expect(rgba(data.getItemGraphicEl(0)!.style.fill)).toEqual(
        rgba(legend(purple).inRange.color[0]),
      )
      expect(rgba(data.getItemGraphicEl(1)!.style.fill)).toEqual(
        rgba(colors.dataSeries6),
      )
      expect(legend(purple).inRange.color[1]).toBe(colors.dataSeries6)
      expect(data.getItemGraphicEl(2)).toBeUndefined()
      const tooltip = purple.tooltip as {
        formatter: (point: unknown) => string
      }
      expect(tooltip.formatter({ value: [1, 1, 2000] })).toContain("2,000 BTC")
    } finally {
      chart.dispose()
    }
  })

  it("changes Liquidity cells without recoloring the price line", () => {
    // Given multiple depth buckets and a separate price line measured against them
    const context = {
      statements: [
        {
          columns: columnsOf(
            ["ts", "TIMESTAMP"],
            ["price", "DOUBLE"],
            ["size", "DOUBLE"],
            ["mid", "DOUBLE"],
          ),
          rows: [
            ["2026-01-01T00:00:00Z", 10, -5, 11],
            ["2026-01-01T00:00:00Z", 11, null, 11],
            ["2026-01-01T00:00:01Z", 11, 5, 12],
          ],
        },
      ],
      formats: { size: { suffix: " BTC" } },
      colors,
    }
    const drawOption = (colorScale?: "blue" | "purple") =>
      liquidityHeatmapOption({
        ...context,
        visual: {
          type: "liquidityHeatmap",
          columns: { line: "mid" },
          colorScale,
        },
      }).option!
    const chart = makeChart()
    try {
      // When comparing Blue against Purple
      const original = drawOption()
      expect(legend(drawOption("blue")).inRange).toEqual(
        legend(original).inRange,
      )
      draw(chart, original)
      expect(rgba(dataOf(chart, 0).getItemGraphicEl(1)!.style.fill)).toEqual(
        rgba(colors.dataSeries3),
      )
      const purple = drawOption("purple")
      draw(chart, purple)

      // Then the depth cells follow the legend, while the line and tooltip values stay the same
      expect(legend(purple)).toMatchObject({ min: -5, max: 5 })
      expect(rgba(dataOf(chart, 0).getItemGraphicEl(1)!.style.fill)).toEqual(
        rgba(colors.dataSeries6),
      )
      expect(legend(purple).inRange.color[1]).toBe(colors.dataSeries6)
      expect(dataOf(chart, 0).getItemGraphicEl(2)).toBeUndefined()
      const line = (purple.series as { lineStyle: unknown }[])[1]
      expect(line.lineStyle).toMatchObject({
        color: colors.contentPrimary,
        shadowColor: colors.surfaceInset,
      })
      const tooltip = purple.tooltip as {
        formatter: (point: unknown) => string
      }
      expect(tooltip.formatter({ value: [0, 11, 5] })).toBe("11<br/>5 BTC")
    } finally {
      chart.dispose()
    }
  })

  it("keeps map zero, missing land, and the hover highlight distinct after a refresh", async () => {
    // Given a country total, a measured zero, a NULL, and unmeasured land
    await ensureMaps(["world"])
    const optionFor = (total: number, colorScale?: "purple") =>
      mapOption({
        visual: { type: "map", mapMode: "countries", colorScale },
        formats: { rain: { suffix: " mm" } },
        colors,
        statements: [
          {
            columns: columnsOf(["country", "SYMBOL"], ["rain", "DOUBLE"]),
            rows: [
              ["TR", total],
              ["TUR", 2],
              ["Germany", 0],
              ["Spain", null],
            ],
          },
        ],
      }).option!
    const chart = makeChart()
    try {
      draw(chart, optionFor(4))
      const region = (name: string) => {
        const data = dataOf(chart, 0)
        return data.getItemGraphicEl(data.indexOfName(name))!.childAt!(0)
      }
      expect(rgba(region("Turkey").style.fill)).toEqual(
        rgba(colors.dataSeries8),
      )

      // When a refresh changes the maximum while the user is using the Purple scale
      for (const total of [4, 11]) {
        const purple = optionFor(total, "purple")
        draw(chart, purple)
        expect(legend(purple)).toMatchObject({ min: 0, max: total + 2 })
        expect(rgba(region("Turkey").style.fill)).toEqual(
          rgba(colors.dataSeries6),
        )
        expect(rgba(region("Germany").style.fill)).toEqual(
          rgba(legend(purple).inRange.color[0]),
        )
        expect(rgba(region("Spain").style.fill)).toEqual(
          rgba(colors.chartMapLand),
        )
        expect(rgba(region("France").style.fill)).toEqual(
          rgba(colors.chartMapLand),
        )

        // Then actual hovered paths retain the existing emphasis and show the current reading
        const tooltip = purple.tooltip as {
          valueFormatter: (value: unknown) => string
        }
        for (const [name, reading] of [
          ["Germany", "0 mm"],
          ["Spain", "—"],
        ] as const) {
          const path = region(name)
          path.useState("emphasis")
          expect(rgba(path.style.fill)).toEqual(rgba(colors.chartMapHover))
          const index = dataOf(chart, 0).indexOfName(name)
          const { value } = seriesOf(chart, 0).getDataParams(index)
          expect(tooltip.valueFormatter(value)).toBe(reading)
          path.clearStates()
        }
      }
    } finally {
      chart.dispose()
    }
  })

  it("updates a shared Scatter range while keeping another column's constant scale", () => {
    // Given two queries that colour by humidity and one that colours by temperature
    const run = (q: number, name: string, values: (number | null)[]) => ({
      type: "dql" as const,
      query: `SELECT ${q}`,
      count: values.length,
      columns: columnsOf(
        ["ts", "TIMESTAMP"],
        ["value", "DOUBLE"],
        [name, "DOUBLE"],
      ),
      dataset: values.map((value, i) => [
        `2026-01-01T00:00:0${i}Z`,
        i + q,
        value,
      ]),
    })
    const config: ChartConfig = {
      xColumn: "ts",
      queries: ["humidity", "humidity", "temperature"].map((column) => ({
        type: "scatter",
        yColumns: ["value"],
        scatter: { color: column },
      })),
      scatterColorScales: [
        { column: "humidity", color: "purple" },
        { column: "temperature", color: "teal" },
      ],
    }
    const optionFor = (max: number, overrides = config.scatterColorScales) => {
      const results = [
        run(0, "humidity", [-5, null]),
        run(1, "humidity", [max]),
        run(2, "temperature", [40]),
      ]
      const { chart, renderQueries } = resolveDraw(
        results.map((r) => r.query),
        results,
        {
          ...config,
          scatterColorScales: overrides,
        },
      )
      return buildEchartsOption(chart, renderQueries, { colors })
    }
    const chart = makeChart()
    try {
      // When a refresh changes humidity and only humidity is restored to Blue
      for (const max of [5, 25]) {
        const option = optionFor(max)
        draw(chart, option)
        expect(legend(option)).toMatchObject({
          min: -5,
          max,
          seriesIndex: [0, 1],
        })
        expect(legend(option, 1)).toMatchObject({
          min: 40,
          max: 40,
          seriesIndex: [2],
        })
        expect(
          rgba(chart.getVisual({ seriesIndex: 0, dataIndex: 0 }, "color")),
        ).toEqual(rgba(legend(option).inRange.color[0]))
        expect(
          rgba(chart.getVisual({ seriesIndex: 1, dataIndex: 0 }, "color")),
        ).toEqual(rgba(colors.dataSeries6))
      }
      const reset = optionFor(25, [{ column: "temperature", color: "teal" }])
      draw(chart, reset)

      // Then both humidity series use their original ramp and temperature keeps its choice
      expect(
        rgba(chart.getVisual({ seriesIndex: 0, dataIndex: 0 }, "color")),
      ).toEqual(rgba(legend(reset).inRange.color[0]))
      expect(
        rgba(chart.getVisual({ seriesIndex: 1, dataIndex: 0 }, "color")),
      ).toEqual(rgba(colors.dataSeries9))
      expect(legend(reset, 1).inRange.color[1]).toBe(colors.dataSeries2)
    } finally {
      chart.dispose()
    }
  })
})
