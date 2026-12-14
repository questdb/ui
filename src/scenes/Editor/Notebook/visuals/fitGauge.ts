import type { EChartsOption, GaugeSeriesOption } from "echarts"
import { echarts } from "../CellChart/echartsSetup"
import { CHART_FONT } from "../CellChart/questdbTheme"

/** Lay out the built-in semicircle and reserve a separate baseline for its scale. */
export function fitGauge(
  option: EChartsOption,
  size: { width: number; height: number },
): EChartsOption {
  const gauge = (option.series as GaugeSeriesOption[])[0]
  const inset = Math.min(16, size.height * 0.06, size.width * 0.06)
  const maxLabelFont = 17
  const scaleGap = 6
  const radius = Math.max(
    1,
    Math.min(
      (size.width - 2 * inset) / 2,
      (size.height - 2 * inset - maxLabelFont - scaleGap) / 1.04,
    ),
  )
  const stroke = Math.max(3, Math.min(15, Math.round(radius * 0.08)))
  const scaleOffset = stroke / 2 + scaleGap
  const labelFont = Math.max(
    11,
    Math.min(maxLabelFont, Math.round(radius * 0.12)),
  )
  const cx = size.width / 2
  const cy = (size.height + radius - scaleOffset - labelFont) / 2
  const contentWidth = Math.max(1, (radius - stroke) * 1.55)
  const reading = gauge.detail?.formatter
  const text = typeof reading === "function" ? reading(0) : ""
  const measured = new echarts.graphic.Text({
    style: { text, font: `600 40px ${CHART_FONT}` },
  }).getBoundingRect().width
  const valueFont = Math.max(
    1,
    Math.min(
      48,
      Math.round(radius * 0.28),
      Math.floor((40 * contentWidth) / Math.max(1, measured)),
    ),
  )
  const valueY = -radius * 0.34
  const labelY = valueY + (valueFont + labelFont) / 2 + 5
  const progressRatio =
    (gauge.progress?.width ?? 1) / (gauge.axisLine?.lineStyle?.width ?? 1)
  return {
    ...option,
    graphic: Array.isArray(option.graphic)
      ? option.graphic.map((label, i) => ({
          ...label,
          ...(i === 0
            ? { left: cx - radius }
            : { right: size.width - cx - radius }),
          top: cy + scaleOffset,
          style: {
            ...("style" in label ? label.style : {}),
            fontSize: labelFont,
            fontFamily: CHART_FONT,
            width: Math.max(1, radius - 4),
            overflow: "truncate",
          },
        }))
      : option.graphic,
    series: [
      {
        ...gauge,
        center: [cx, cy],
        radius,
        axisLine: {
          ...gauge.axisLine,
          lineStyle: { ...gauge.axisLine?.lineStyle, width: stroke },
        },
        progress: {
          ...gauge.progress,
          width: Math.max(1, Math.round(stroke * progressRatio)),
        },
        detail: {
          ...gauge.detail,
          fontSize: valueFont,
          offsetCenter: [0, valueY],
        },
        title: {
          ...gauge.title,
          fontSize: labelFont,
          width: contentWidth,
          overflow: "truncate",
          offsetCenter: [0, labelY],
        },
      },
    ],
  }
}
