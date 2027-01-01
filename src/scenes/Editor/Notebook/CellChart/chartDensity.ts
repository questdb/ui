import type { EChartsOption } from "echarts"

// A bar or candle body narrower than this reads as a line, not a shape.
export const MIN_MARK_PX = 6
// Lines and scatter downsample to the pixel grid, so detail is lost only once
// points outnumber pixels.
export const MIN_POINT_PX = 1
const Y_AXIS_LABEL_WIDTH_PX = 48
// ECharts keeps 20% of a band as the category gap and 20% of a bar between
// grouped columns, so one column is 0.8 / (1.2k - 0.2) of its band. A candle
// body is half its band.
const CANDLE_FILL_RATIO = 0.5

type SeriesSpec = {
  type?: string
  stack?: string
  data?: unknown[]
  renderItem?: unknown
  encode?: { x?: unknown }
}

const seriesOf = (option: EChartsOption): SeriesSpec[] => {
  const raw = option.series
  return (Array.isArray(raw) ? raw : raw ? [raw] : []) as SeriesSpec[]
}

const firstOf = <T>(value: T | T[] | undefined): T | undefined =>
  Array.isArray(value) ? value[0] : value

const dataLength = (series: SeriesSpec): number =>
  Array.isArray(series.data) ? series.data.length : 0

const maxDataLength = (list: SeriesSpec[]): number =>
  list.reduce((max, series) => Math.max(max, dataLength(series)), 0)

const barFillRatio = (columns: number): number => 0.8 / (1.2 * columns - 0.2)

const barColumns = (bars: SeriesSpec[]): number => {
  const stacks = new Set(bars.map((s) => s.stack).filter(Boolean))
  return bars.filter((s) => !s.stack).length + stacks.size
}

const plotWidthOf = (
  option: EChartsOption,
  containerWidthPx: number,
): number => {
  const grid = firstOf(option.grid) as
    | { left?: number; right?: number; containLabel?: boolean }
    | undefined
  const yAxisCount = Array.isArray(option.yAxis)
    ? option.yAxis.filter(
        (axis) =>
          axis != null && axis.show !== false && (axis.gridIndex ?? 0) === 0,
      ).length
    : 1
  // `containLabel` puts the labels between the margins and the plot. Without
  // it, the margins of a grid already hold them.
  const labelsInMargins = grid !== undefined && !grid.containLabel
  return (
    containerWidthPx -
    (grid?.left ?? 0) -
    (grid?.right ?? 0) -
    (labelsInMargins ? 0 : Y_AXIS_LABEL_WIDTH_PX * yAxisCount)
  )
}

// Wheel zoom arms while marks are merely tight — this many times the readable
// floor — since it costs no plot space; the slider waits for the floor itself.
export const WHEEL_ZOOM_HEADROOM = 3

export type ChartZoomDensity = {
  slider: boolean
  wheel: boolean
}

// Rows down the side: grid top plus the room under the plot.
const LYING_CHROME_PX = 40 + 56

export const chartZoomDensity = (
  option: EChartsOption,
  containerWidthPx: number,
  containerHeightPx = 0,
): ChartZoomDensity => {
  // A chart that brings its own inside zoom (the timeline) always zooms.
  const ownZoom = (Array.isArray(option.dataZoom) ? option.dataZoom : []).some(
    (z) => (z as { type?: string }).type === "inside",
  )
  // Bars lying down share the plot's height, so crowding is measured there.
  const lying =
    (firstOf(option.xAxis) as { type?: string } | undefined)?.type ===
      "value" &&
    (firstOf(option.yAxis) as { type?: string } | undefined)?.type !== "value"
  const plotWidth = lying
    ? containerHeightPx - LYING_CHROME_PX
    : plotWidthOf(option, containerWidthPx)
  if (plotWidth <= 0) return { slider: false, wheel: ownZoom }

  const series = seriesOf(option)
  // Range bars are a custom series drawn like bars; on a timeline (which
  // zooms on its own) their count says nothing about crowding.
  const bars = series.filter(
    (s) =>
      s.type === "bar" ||
      (s.type === "custom" && s.renderItem === "barRange" && !ownZoom),
  )
  const candles = series.filter((s) => s.type === "candlestick")
  const points = series.filter((s) => s.type === "line" || s.type === "scatter")
  const sideAxis = firstOf(lying ? option.yAxis : option.xAxis) as
    | { data?: unknown[] }
    | undefined
  const categorySlots = Array.isArray(sideAxis?.data) ? sideAxis.data.length : 0
  const bandSlots = (list: SeriesSpec[]) =>
    Math.max(categorySlots, maxDataLength(list))

  const density = { slider: false, wheel: ownZoom }
  const include = (slots: number, fillRatio: number, minPx: number) => {
    if (slots <= 0) return
    const markPx = (plotWidth / slots) * fillRatio
    density.slider ||= markPx < minPx
    density.wheel ||= markPx < minPx * WHEEL_ZOOM_HEADROOM
  }
  if (bars.length > 0) {
    include(bandSlots(bars), barFillRatio(barColumns(bars)), MIN_MARK_PX)
  }
  if (candles.length > 0) {
    include(bandSlots(candles), CANDLE_FILL_RATIO, MIN_MARK_PX)
  }
  include(maxDataLength(points), 1, MIN_POINT_PX)
  return density
}
