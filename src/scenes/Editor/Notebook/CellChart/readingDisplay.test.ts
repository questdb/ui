import { expect, it } from "vitest"
import { gridCellDisplay } from "../../../../components/ResultGrid/inlineGridUtils"
import { lightColors } from "../../../../theme"
import type {
  ColumnFormat,
  ColumnFormats,
} from "../../../../utils/formats/columnFormat"
import { renderReportWire } from "../renderReports"
import { gaugeOption } from "../visuals/visualOptions"
import { buildEchartsOption, type ResolvedQuery } from "./buildEchartsOption"

const readings: {
  type: string
  raw: number | string
  format?: ColumnFormat
  text: string
  gaugeMax?: number
  gaugeMaxLabel?: string
}[] = [
  {
    type: "LONG",
    raw: "9007199254829999",
    format: { kind: "duration" },
    text: "2501999793 h 0 m",
  },
  {
    type: "DECIMAL(22,20)",
    raw: "0.49999999999999999999",
    format: { kind: "bytes" },
    text: "0 B",
  },
  {
    type: "DECIMAL(22,20)",
    raw: "-0.49999999999999999999",
    format: { kind: "bytes", prefix: "(", suffix: ")" },
    text: "(-0 B)",
  },
  {
    type: "DECIMAL(22,20)",
    raw: "59.99999999999999999999",
    format: { kind: "duration", decimals: 2 },
    text: "60 ms",
  },
  {
    type: "DECIMAL(22,18)",
    raw: "99.999999999999999999",
    format: { kind: "text" },
    text: "99.999999999999999999",
    gaugeMax: 100,
    gaugeMaxLabel: "100",
  },
  {
    type: "LONG",
    raw: "9007199254740993",
    format: { kind: "price", decimals: 2 },
    text: "9,007,199,254,740,993.00",
  },
  {
    type: "DECIMAL(22,20)",
    raw: "0.14499999999999999999",
    format: { kind: "percent", decimals: 0 },
    text: "14%",
  },
  {
    type: "DECIMAL(22,20)",
    raw: "1.05000000000000000000",
    format: { kind: "number" },
    text: "1.05000000000000000000",
  },
  {
    type: "DOUBLE",
    raw: 1e308,
    text: "1e+308",
  },
  {
    type: "DOUBLE",
    raw: 0.0031,
    text: "0.0031",
  },
  {
    type: "DOUBLE",
    raw: -0.0031,
    format: { kind: "number", suffix: " ms" },
    text: "-0.0031 ms",
  },
]

it.each(readings)(
  "displays $raw ($type) from its source value",
  ({ type, raw, format, text, gaugeMax, gaugeMaxLabel }) => {
    const column = { name: "reading", type }
    const q: ResolvedQuery = {
      index: 0,
      type: "scatter",
      columns: [{ name: "x", type: "INT" }, column],
      xColumn: "x",
      yColumns: ["reading"],
      scatter: { color: "reading", size: "reading" },
      dataset: [[1, raw]],
      axis: "left",
    }
    const formats: ColumnFormats = format ? { reading: format } : {}
    const option = buildEchartsOption({ xColumn: "x" }, [q], {
      notebook: true,
      colors: lightColors,
      formats,
    })
    const [scatter] = option.series as {
      data: ({ value: number[] } | number[])[]
      tooltip: { formatter: (data: unknown) => string }
    }[]
    const [point] = scatter.data
    const plotted = Array.isArray(point) ? point : point.value
    expect(plotted[1]).toBe(Number(raw))
    expect(
      scatter.tooltip.formatter({ data: point, value: plotted }),
    ).toContain(text)
    expect(option.visualMap).toMatchObject({ text: [text, `reading  ${text}`] })
    if (format && format.kind !== "text")
      expect(gridCellDisplay(raw, column, format).text).toBe(text)

    const gauge = gaugeOption({
      visual: { type: "gauge", columns: { value: "reading" } },
      colors: lightColors,
      statements: [{ columns: q.columns, rows: q.dataset }],
      formats,
    })
    const [track] = gauge.option?.series as {
      max: number
      detail: { formatter: () => string }
      data: { value: number }[]
    }[]
    expect(track.detail.formatter()).toBe(text)
    const report = renderReportWire(
      {
        at: 0,
        kind: "visual",
        status: "drawn",
        drawn: gauge.drawn,
        problems: gauge.problems,
      },
      true,
    )
    expect(report.drawn).toMatchObject({
      value: track.data[0].value,
      max: gaugeMax ?? track.max,
      rawValue: raw,
    })
    if (gaugeMaxLabel !== undefined)
      expect(gauge.option?.graphic).toMatchObject([
        {},
        { style: { text: gaugeMaxLabel } },
      ])
  },
)
