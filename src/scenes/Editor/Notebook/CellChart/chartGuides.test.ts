import { visualDraw } from "../visuals/visualOutcome"
import { describe, it, expect } from "vitest"
import type { EChartsOption } from "echarts"
import type { ChartConfig, ChartReference } from "./chartTypes"
import { buildEchartsOption } from "./buildEchartsOption"
import { guideAxes, resolveGuide, applyChartGuides } from "./chartGuides"
import { guideTime, parseReference } from "./chartReferences"
import { resolveDraw } from "../DrawCanvas/drawCanvasUtils"
import { presetDraw } from "../DrawCanvas/presetOutcome"
import { echarts } from "./echartsSetup"
import { darkColors, lightColors } from "../../../../theme"

const categoryChart = (categories: string[]): EChartsOption => ({
  grid: { left: 30, right: 30, top: 30, bottom: 30 },
  xAxis: { type: "category", data: categories, boundaryGap: true },
  yAxis: { type: "value" },
  series: [{ type: "bar", data: categories.map((_, i) => i + 1) }],
})

describe("chart guides", () => {
  it.each([lightColors, darkColors])(
    "draws a palette color for named, legacy and automatic guide colors",
    (colors) => {
      const option = applyChartGuides(
        categoryChart(["A"]),
        [
          { type: "line", value: 1, color: "blue" },
          { type: "line", value: 2, color: "series1" },
          { type: "line", value: 3 },
        ],
        [],
        colors,
      )
      expect(option.series).toMatchObject([
        {},
        {
          markLine: {
            data: [
              { lineStyle: { color: colors.dataSeries9 } },
              { lineStyle: { color: colors.dataSeries9 } },
              { lineStyle: { color: colors.dataSeries9 } },
            ],
          },
        },
      ])
    },
  )
  it("resolves named endpoints in plotted order, keeps the first duplicate and resumes after refresh", () => {
    const ref: ChartReference = {
      type: "band",
      axis: "x",
      kind: "category",
      from: "P1",
      to: "P2",
    }
    const draw = (names: string[]) =>
      resolveGuide(ref, guideAxes(categoryChart(names))[0], [])
    expect(draw(["P2", "P3", "P1", "P2"]).marks).toEqual([{ from: 0, to: 2 }])
    expect(draw(["P1"]).marks).toEqual([])
    expect(draw(["P3", "P1", "P2"]).marks).toEqual([{ from: 1, to: 2 }])
    expect(
      resolveGuide(ref, guideAxes(categoryChart(["P2"]))[1], []),
    ).toMatchObject({ message: "Requires a category axis", marks: [] })
  })
  it("renders both entire category slots even when the order of the endpoints is reversed", () => {
    const option = applyChartGuides(
      categoryChart(["before", "P2", "P1", "after"]),
      [
        {
          type: "band",
          axis: "x",
          kind: "category",
          from: "P1",
          to: "P2",
          color: "warning",
          label: "Active",
        },
      ],
      [],
      lightColors,
    )
    const chart = echarts.init(null, undefined, {
      ssr: true,
      renderer: "svg",
      width: 460,
      height: 260,
    })
    try {
      chart.setOption(option)
      const svg = chart.renderToSVGString()
      expect(svg).toContain("Active")
      const middle = chart.convertToPixel({ xAxisIndex: 0 }, 1)
      const next = chart.convertToPixel({ xAxisIndex: 0 }, 2)
      const width = next - middle
      // Check the actual rectangle painted by ECharts in plot coordinates.
      const shape = chart
        .getZr()
        .storage.getDisplayList(true)
        .find(
          (el) =>
            el.type === "rect" &&
            "style" in el &&
            (el.style as { opacity?: number }).opacity === 0.14,
        ) as unknown as { shape: { x: number; width: number } }
      expect(shape.shape.x).toBeCloseTo(middle - width / 2)
      expect(shape.shape.width).toBeCloseTo(2 * width)
    } finally {
      chart.dispose()
    }
  })
  it("skips null SQL bounds while drawing valid reversed bands and reading labels by column name", () => {
    const ref: ChartReference = {
      type: "band",
      axis: "left",
      kind: "number",
      source: 0,
      from: "a",
      to: "b",
      labelColumn: "note",
    }
    const axis = guideAxes(categoryChart(["v"]))[1]
    const data = {
      columns: [
        { name: "note", type: "STRING" },
        { name: "b", type: "DOUBLE" },
        { name: "a", type: "DOUBLE" },
      ],
      rows: [
        ["release", 3, 10],
        ["unused", null, 12],
      ],
    }
    const resolved = resolveGuide(ref, axis, [data])
    expect(resolved.marks).toEqual([{ from: 3, to: 10, label: "release" }])
    expect(resolved.message).toContain("Skipped 1 row")
    expect(resolveGuide({ ...ref, to: null }, axis, [data]).marks).toHaveLength(
      2,
    )
    expect(parseReference({ ...ref, to: undefined })).toBeTypeOf("string")
    expect(parseReference({ ...ref, to: null })).toMatchObject({ to: null })
    expect(parseReference({ ...ref, label: "fixed" })).toBeTypeOf("string")
    const renamed = {
      ...data,
      columns: [{ name: "new_note", type: "STRING" }, ...data.columns.slice(1)],
    }
    expect(resolveGuide(ref, axis, [renamed])).toEqual({
      marks: [],
      message: 'Missing label column "note"',
    })
    expect(resolveGuide({ ...ref, to: "old_end" }, axis, [data])).toEqual({
      marks: [],
      message: 'Query 1 is missing column "old_end"',
    })
    expect(resolveGuide(ref, axis, [data]).marks).toEqual(resolved.marks)
  })
  it("extends the UTC time axis beyond the series, preserves existing zoom and respects a pinned maximum", () => {
    const t = Date.UTC(2026, 0, 1),
      target = "2026-01-05T03:45",
      value = Date.UTC(2026, 0, 5, 3, 45)
    const data: EChartsOption = {
      xAxis: { type: "time" },
      yAxis: { type: "value", max: 100 },
      dataZoom: [{ type: "inside", start: 0, end: 100 }],
      series: [
        {
          type: "line",
          data: [
            [t, 1],
            [t + 86400000, 10],
          ],
        },
      ],
    }
    const option = applyChartGuides(
      data,
      [
        {
          type: "line",
          axis: "x",
          kind: "time",
          value: target,
          label: "Deadline",
        },
        { type: "line", kind: "number", value: 300 },
      ],
      [],
      lightColors,
    )
    expect(guideTime(target)).toBe(value)
    expect(guideTime("2026-02-30")).toBeUndefined()
    expect(option.dataZoom).toBe(data.dataZoom)
    const chart = echarts.init(null, undefined, {
      ssr: true,
      renderer: "svg",
      width: 600,
      height: 300,
    })
    try {
      chart.setOption(option)
      expect(chart.renderToSVGString()).toContain("Deadline")
      expect(
        chart.containPixel("grid", chart.convertToPixel("grid", [value, 100])),
      ).toBe(true)
      expect(
        chart.containPixel("grid", chart.convertToPixel("grid", [t, 300])),
      ).toBe(false)
    } finally {
      chart.dispose()
    }
  })
  it("draws guides on a state timeline while preserving the component's empty state", () => {
    const columns = [
      { name: "ts", type: "TIMESTAMP" },
      { name: "lane", type: "SYMBOL" },
      { name: "state", type: "SYMBOL" },
    ]
    const main = {
      columns,
      rows: [
        ["2026-01-01T00:00:00Z", "host", "up"],
        ["2026-01-01T01:00:00Z", "host", "down"],
      ],
    }
    const events = { columns: [columns[0]], rows: [["2026-01-03T00:00:00Z"]] }
    const draw = (rows: typeof main.rows) =>
      visualDraw({
        visual: { type: "stateTimeline" },
        mapStatus: "ready",
        statements: [{ columns, rows }, events],
        colors: lightColors,
        formats: {},
        references: [
          { type: "line", kind: "time", axis: "x", source: 1, value: "ts" },
        ],
      })
    expect(draw([]).outcome.status).toBe("empty")
    const { read, outcome } = draw(main.rows)
    expect(outcome.status).toBe("drawn")
    expect(read?.kind === "echarts" && read.option.xAxis).toMatchObject({
      type: "time",
      dataMax: Date.UTC(2026, 0, 3),
    })
  })
  it("keeps a guide query independent of the series, including when either query returns no rows", () => {
    const columns = [
      { name: "x", type: "SYMBOL" },
      { name: "value", type: "DOUBLE" },
    ]
    const result = (i: number) => ({
      type: "dql" as const,
      statementIndex: i,
      query: "q" + i,
      columns,
      dataset: [["A", 10]],
      count: 1,
    })
    const config: ChartConfig = {
      xColumn: "x",
      queries: [{ type: "line", yColumns: ["value"] }, null],
      references: [
        {
          type: "line",
          axis: "left",
          kind: "number",
          source: 1,
          value: "value",
        },
      ],
    }
    const draw = (rows: ReturnType<typeof result>[], cfg = config) =>
      presetDraw({
        results: rows,
        resolution: resolveDraw(["q0", "q1"], rows, cfg),
        config: cfg,
        statementErrors: undefined,
        formats: {},
        context: {},
      })
    expect(draw([result(1)]).outcome.status).toBe("empty")
    expect(draw([result(0)]).outcome.drawn).toMatchObject({
      series: 1,
      points: 1,
    })
    expect(draw([result(0), result(1)]).outcome.drawn).toMatchObject({
      series: 1,
      points: 1,
    })
    expect(
      draw([result(0), result(1)], {
        ...config,
        queries: [config.queries[0], config.queries[0]],
      }).outcome.drawn,
    ).toMatchObject({ series: 2, points: 2 })
    const cappedGuide = draw([result(0), { ...result(1), count: 2 }], {
      ...config,
      references: [...config.references!, { type: "line", value: 5 }],
    })
    expect(cappedGuide.outcome.problems).toEqual([
      {
        message:
          "Guide 1: Query 2 returned only part of its rows. Narrow the query to draw this guide.",
        severity: "warning",
      },
    ])
    expect(cappedGuide.option.series).toMatchObject([
      { type: "line" },
      { markLine: { data: [{ yAxis: 5 }] } },
    ])
    const firstGuide: ChartConfig = {
      ...config,
      references: [{ ...config.references![0], source: 0 }],
      queries: [null, config.queries[0]],
    }
    expect(draw([result(0)], firstGuide).outcome.status).toBe("empty")
    expect(
      draw([result(0), result(1)], firstGuide).outcome.drawn,
    ).toMatchObject({ series: 1, points: 1 })
  })

  it("keeps the X column name on volume-paned candlesticks without affecting Y or non-volume multi-grid axes", () => {
    // Given temporal and numeric candlesticks with volume (plus a right-Y overlay), a non-volume multi-grid chart, and a horizontal dual-axis chart
    const timeOhlcv = {
      type: "dql" as const,
      statementIndex: 0,
      query: "SELECT ts, open, high, low, close, volume FROM bars",
      columns: [
        { name: "ts", type: "TIMESTAMP" },
        { name: "open", type: "DOUBLE" },
        { name: "high", type: "DOUBLE" },
        { name: "low", type: "DOUBLE" },
        { name: "close", type: "DOUBLE" },
        { name: "volume", type: "DOUBLE" },
      ],
      dataset: [["2026-01-01T00:00:00Z", 10, 12, 9, 11, 500]],
      count: 1,
    }
    const overlay = {
      type: "dql" as const,
      statementIndex: 1,
      query: "SELECT ts, spread FROM bars",
      columns: [
        { name: "ts", type: "TIMESTAMP" },
        { name: "spread", type: "DOUBLE" },
      ],
      dataset: [["2026-01-01T00:00:00Z", 1.5]],
      count: 1,
    }
    const timeRes = resolveDraw(
      [timeOhlcv.query, overlay.query],
      [timeOhlcv, overlay],
      {
        xColumn: "ts",
        queries: [null, { type: "line", yColumns: ["spread"], axis: "right" }],
        references: [
          {
            type: "line",
            axis: "x",
            kind: "time",
            value: "2026-01-01T00:00:00Z",
          },
        ],
      },
    )
    const timeOption = buildEchartsOption(
      timeRes.chart,
      timeRes.renderQueries,
      { notebook: true, colors: lightColors },
    )

    const numericOhlcv = {
      ...timeOhlcv,
      query: "SELECT bucket, open, high, low, close, volume FROM bars",
      columns: [
        { name: "bucket", type: "LONG" },
        ...timeOhlcv.columns.slice(1),
      ],
      dataset: [[1, 10, 12, 9, 11, 500]],
    }
    const numericRes = resolveDraw([numericOhlcv.query], [numericOhlcv], {
      xColumn: "bucket",
      queries: [
        {
          type: "candlestick",
          yColumns: ["open", "high", "low", "close"],
          ohlc: {
            open: "open",
            high: "high",
            low: "low",
            close: "close",
          },
          volume: "volume",
        },
      ],
    })
    const numericOption = buildEchartsOption(
      numericRes.chart,
      numericRes.renderQueries,
      { notebook: true, colors: lightColors },
    )

    const multiGrid: EChartsOption = {
      grid: [
        { top: 10, height: 100 },
        { top: 130, height: 100 },
      ],
      xAxis: [
        { type: "time", gridIndex: 0 },
        { type: "time", name: "other_x", gridIndex: 1 },
      ],
      yAxis: [
        { type: "value", gridIndex: 0 },
        { type: "value", name: "other_y", gridIndex: 1 },
      ],
      series: [],
    }
    const horizontalDual: EChartsOption = {
      xAxis: [
        { type: "value", name: "" },
        { type: "value", name: "TopSeries" },
      ],
      yAxis: { type: "category", data: ["A"] },
      series: [],
    }

    // When extracting guide axes
    const timeAxes = guideAxes(timeOption)
    const numericAxes = guideAxes(numericOption)
    const multiGridAxes = guideAxes(multiGrid)
    const horizontalAxes = guideAxes(horizontalDual, true)

    // Then volume-paned candlesticks preserve X · <xColumn>, while Y-axes, non-volume multi-grid, and horizontal dual axes stay unchanged
    expect(timeAxes.map(({ id, kind, name }) => ({ id, kind, name }))).toEqual([
      { id: "x", kind: "time", name: "X · ts" },
      { id: "left", kind: "number", name: "Y" },
      { id: "right", kind: "number", name: "Right Y · spread" },
    ])
    expect(
      numericAxes.map(({ id, kind, name }) => ({ id, kind, name })),
    ).toEqual([
      { id: "x", kind: "number", name: "X · bucket" },
      { id: "left", kind: "number", name: "Y" },
    ])
    expect(
      multiGridAxes.map(({ id, kind, name }) => ({ id, kind, name })),
    ).toEqual([
      { id: "x", kind: "time", name: "X" },
      { id: "left", kind: "number", name: "Y" },
    ])
    expect(
      horizontalAxes.map(({ id, kind, name }) => ({ id, kind, name })),
    ).toEqual([
      { id: "left", kind: "number", name: "Bottom" },
      { id: "right", kind: "number", name: "Top · TopSeries" },
      { id: "x", kind: "category", name: "Y" },
    ])
  })
})
