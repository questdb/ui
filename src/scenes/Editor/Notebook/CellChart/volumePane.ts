import type { EChartsOption } from "echarts"
import type { ColorShape } from "../../../../types"
import { maxOf, minOf } from "../../../../utils/values"

// Candles over volume: a second pane under the price pane, on an x axis of its
// own that always spans what the price pane spans.

const VOLUME_PANE_SHARE = 0.2
const VOLUME_PANE_MIN_HEIGHT = 48
const VOLUME_PANE_GAP = 5
const VOLUME_AXIS_PAD = 0.1
const PANE_AXIS_LABEL_SPACE = 22
const PANE_LEFT = 76
const PANE_RIGHT = 64
const OUTLIER_FENCE = 3
const QUIET_BUCKET_TOLERANCE = 0.05

export const VOLUME_BAR_STYLE = { opacity: 0.7 }
export const VOLUME_BAR_MIN_HEIGHT = 1
// The bar's true volume, beside its x, its drawn height and its direction.
export const VOLUME_SLOT = 3

export const CANDLE_UP = 1
export const CANDLE_DOWN = -1
export const CANDLE_FLAT = 0

type VolumeBounds = { min: number; max: number }

const quantile = (sorted: number[], q: number): number =>
  sorted[Math.floor(q * (sorted.length - 1))]

export const volumeAxisBounds = (volumes: number[]): VolumeBounds | null => {
  if (volumes.length === 0) return null
  const values = [...volumes].sort((a, b) => a - b)
  const max = values[values.length - 1]
  if (max <= 0) return null
  // A bar far under the pack, such as the bucket still filling, is an outlier
  // and is drawn as a stub. Two guards decide "far": Tukey's outer fence, 3 IQR
  // under the lower quartile, which keeps everything on spiky data, and a 5%
  // band under that quartile, which protects a genuine quiet bucket when the
  // pack is so tight that a few IQR is a rounding error.
  const q1 = quantile(values, 0.25)
  const outlierCutoff = Math.min(
    q1 - OUTLIER_FENCE * (quantile(values, 0.75) - q1),
    q1 * (1 - QUIET_BUCKET_TOLERANCE),
  )
  const smallestKept = values.find((v) => v >= outlierCutoff) ?? values[0]
  const pad = (max - smallestKept) * VOLUME_AXIS_PAD
  return { min: Math.max(0, smallestKept - pad), max: max + pad }
}

export const compactNumber = (value: number): string => {
  const abs = Math.abs(value)
  const [divisor, suffix] =
    abs >= 1e9
      ? [1e9, "B"]
      : abs >= 1e6
        ? [1e6, "M"]
        : abs >= 1e3
          ? [1e3, "k"]
          : [1, ""]
  const scaled = value / divisor
  return `${Number.isInteger(scaled) ? scaled : scaled.toFixed(1)}${suffix}`
}

export const volumeColorMap = (seriesIndex: number[], colors: ColorShape) => ({
  type: "piecewise" as const,
  show: false,
  seriesIndex,
  dimension: 2,
  pieces: [
    { value: CANDLE_UP, color: colors.chartUp },
    { value: CANDLE_DOWN, color: colors.chartDown },
    { value: CANDLE_FLAT, color: colors.contentSecondary },
  ],
})

export const volumeAxisOf = (
  bounds: VolumeBounds | null,
  axisLabel: object,
  formatter: (value: number) => string,
) => ({
  type: "value" as const,
  gridIndex: 1,
  position: "right" as const,
  ...bounds,
  splitNumber: 2,
  axisLabel: {
    ...axisLabel,
    formatter,
    showMinLabel: false,
    showMaxLabel: false,
  },
  splitLine: { show: false },
})

// Both panes take the same fixed margins, so they line up exactly. ECharts
// would otherwise narrow one pane alone to fit its own long labels.
const PANE = {
  left: PANE_LEFT,
  right: PANE_RIGHT,
  outerBoundsMode: "none" as const,
}

export const volumePaneGrids = (top: number, bottom: number) => {
  const paneBottom = bottom + PANE_AXIS_LABEL_SPACE
  return [
    {
      ...PANE,
      top,
      bottom: paneBottom + VOLUME_PANE_MIN_HEIGHT + VOLUME_PANE_GAP,
    },
    { ...PANE, bottom: paneBottom, height: VOLUME_PANE_MIN_HEIGHT },
  ]
}

type PaneGrid = { top?: unknown; bottom?: unknown; height?: unknown }

export const hasVolumePane = (option: EChartsOption): boolean =>
  Array.isArray(option.grid)

/** The volume pane takes a fifth of the plot, the candles the rest. */
export const fitVolumePane = (
  option: EChartsOption,
  { height }: { height: number },
): EChartsOption => {
  if (!Array.isArray(option.grid)) return option
  const [candles, volume] = option.grid as PaneGrid[]
  if (typeof candles?.top !== "number" || typeof volume?.bottom !== "number")
    return option
  const plotHeight = height - candles.top - volume.bottom - VOLUME_PANE_GAP
  const paneHeight = Math.max(
    VOLUME_PANE_MIN_HEIGHT,
    Math.round(plotHeight * VOLUME_PANE_SHARE),
  )
  return {
    ...option,
    grid: [
      { ...candles, bottom: volume.bottom + paneHeight + VOLUME_PANE_GAP },
      { ...volume, height: paneHeight },
    ] as EChartsOption["grid"],
  }
}

/** Every pane moves up by the slider's height; none of them changes height. */
export const liftPanes = (
  grid: EChartsOption["grid"],
  lift: number,
): EChartsOption["grid"] =>
  (grid as PaneGrid[]).map((pane) =>
    typeof pane.bottom === "number"
      ? { ...pane, bottom: pane.bottom + lift }
      : pane,
  ) as EChartsOption["grid"]

type AxisOption = Record<string, unknown>

export const volumePaneXAxes = (xAxis: EChartsOption["xAxis"]) => {
  const axis = xAxis as AxisOption
  // Linked panes would each print the hovered time under their own axis.
  const axisPointer = {
    ...(axis.axisPointer as object | undefined),
    label: { show: false },
  }
  return [
    {
      ...axis,
      name: "",
      axisLabel: { show: false },
      axisLine: { show: false },
      axisTick: { show: false },
      axisPointer,
    },
    { ...axis, gridIndex: 1, axisPointer },
  ] as EChartsOption["xAxis"]
}

const xCoordinate = (item: unknown): number | null => {
  const value: unknown =
    typeof item === "object" && item !== null && "value" in item
      ? item.value
      : item
  const x: unknown = Array.isArray(value) ? value[0] : undefined
  const at = typeof x === "string" ? Date.parse(x) : x
  return typeof at === "number" && Number.isFinite(at) ? at : null
}

const xExtentOf = (series: { data?: unknown }[]) => {
  const xs = series.flatMap(({ data }) =>
    Array.isArray(data)
      ? data.map(xCoordinate).filter((x): x is number => x !== null)
      : [],
  )
  return xs.length > 0 ? { dataMin: minOf(xs), dataMax: maxOf(xs) } : {}
}

// ECharts fits each axis to its own series. A line, an event or a guide that
// reaches past the candles must widen the volume pane too, or a bar no longer
// sits under its candle.
export const withLinkedPanes = (
  option: EChartsOption,
  volumeYAxisIndex: number,
): EChartsOption => {
  if (!Array.isArray(option.xAxis) || !Array.isArray(option.series))
    return option
  const [candles, volume] = option.xAxis as AxisOption[]
  const extent = xExtentOf(
    (option.series as { xAxisIndex?: number; data?: unknown }[]).filter(
      ({ xAxisIndex }) => (xAxisIndex ?? 0) === 0,
    ),
  )
  const widest = (
    key: "dataMin" | "dataMax",
    pick: (v: number[]) => number,
  ) => {
    const values = [candles[key], extent[key]].filter(
      (v): v is number => typeof v === "number",
    )
    return values.length > 0 ? { [key]: pick(values) } : {}
  }
  const linked = { ...widest("dataMin", minOf), ...widest("dataMax", maxOf) }
  const guides = option.series.flatMap((s) => {
    const guide = s as AxisOption
    if (guide.id !== X_GUIDES_ID) return []
    const unlabelled = (mark: unknown) =>
      mark && {
        ...(mark as AxisOption),
        data: ((mark as { data?: unknown[] }).data ?? []).map((entry) =>
          Array.isArray(entry)
            ? entry.map((end: AxisOption) => ({ ...end, label: NO_LABEL }))
            : { ...(entry as AxisOption), label: NO_LABEL },
        ),
      }
    return [
      {
        ...guide,
        id: `${X_GUIDES_ID}-volume`,
        xAxisIndex: 1,
        yAxisIndex: volumeYAxisIndex,
        ...(guide.markLine !== undefined && {
          markLine: unlabelled(guide.markLine),
        }),
        ...(guide.markArea !== undefined && {
          markArea: unlabelled(guide.markArea),
        }),
      },
    ]
  })
  return {
    ...option,
    xAxis: [
      { ...candles, ...linked },
      { ...volume, ...linked },
    ] as EChartsOption["xAxis"],
    series: [...option.series, ...guides] as EChartsOption["series"],
  }
}

const NO_LABEL = { show: false }
export const X_GUIDES_ID = "chart-references-x"
