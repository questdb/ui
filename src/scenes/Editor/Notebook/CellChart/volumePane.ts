import type { EChartsOption } from "echarts"
import type { ColorShape } from "../../../../types"
import { maxOf, minOf } from "../../../../utils/values"
import type { ColumnRole } from "./chartTypes"

// Candles over volume: a second pane under the price pane, on an x axis of its
// own that always spans what the price pane spans.

const VOLUME_PANE_SHARE = 0.2
const VOLUME_PANE_MIN_HEIGHT = 48
const VOLUME_PANE_GAP = 5
const VOLUME_AXIS_PAD = 0.1
const PANE_AXIS_LABEL_SPACE = 22
const PANE_LEFT = 76
const PANE_RIGHT = 64
// A narrow chart takes up to this much of the margins back to keep a plot this
// wide. What is left of them, 118 px, is what a single pane needs for its
// margins and labels, so both run out of plot at the same width.
const PANE_MARGIN_SLACK = 22
const OUTLIER_FENCE = 3
const QUIET_BUCKET_TOLERANCE = 0.05

export const VOLUME_BAR_STYLE = { opacity: 0.7 }
export const VOLUME_BAR_MIN_HEIGHT = 1
// The bar's true volume, beside its x, its drawn height and its direction.
export const VOLUME_SLOT = 3

export const CANDLE_UP = 1
export const CANDLE_DOWN = -1
export const CANDLE_FLAT = 0

export const volumeAxisProblem = (role: ColumnRole): string | undefined =>
  role === "temporal" || role === "numeric"
    ? undefined
    : "Volume bars require a time or numeric X-axis."

type VolumeBounds = { min: number; max: number }

const quantile = (sorted: number[], q: number): number =>
  sorted[Math.floor(q * (sorted.length - 1))]

// Bars measure from zero, so the range holds zero and every reading. The one
// exception: when no reading is negative and the pack is not flat, the floor
// lifts to the pack to show its spread.
export const volumeAxisBounds = (volumes: number[]): VolumeBounds | null => {
  if (volumes.length === 0) return null
  const values = [...volumes].sort((a, b) => a - b)
  const smallest = values[0]
  const largest = values[values.length - 1]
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
  const smallestKept = values.find((v) => v >= outlierCutoff) ?? smallest
  const lifted = smallest >= 0 && smallestKept < largest
  const low = lifted ? smallestKept : Math.min(0, smallest)
  const high = Math.max(0, largest)
  if (low === high) return null
  const pad = (high - low) * VOLUME_AXIS_PAD
  return { min: low < 0 ? low - pad : Math.max(0, low - pad), max: high + pad }
}

// Smaller and larger ticks are written with an exponent.
const isPlain = (abs: number) => abs === 0 || (abs >= 1e-4 && abs < 1e15)

// ECharts takes the step of the ticks from the range alone. Between nearly
// equal volumes the labels would run past the chart's edge and lose their unit,
// so no step is finer than what fits PANE_RIGHT: six digits, seven decimals.
const finestTickStep = ({ min, max }: VolumeBounds): number => {
  const largest = Math.max(Math.abs(min), Math.abs(max))
  if (!isPlain(largest)) return 0
  const power = Math.floor(Math.log10(largest))
  return Number(`1e${Math.max(power - 5, -7)}`)
}

/** The value of a tick in short, with every digit the tick has. */
const compactNumber = (value: number): string => {
  const abs = Math.abs(value)
  // Drops only the noise of the arithmetic, which starts at the 16th digit.
  const exact = (n: number) => Number(n.toPrecision(15))
  if (!isPlain(abs)) return exact(value).toExponential().replace("+", "")
  const [divisor, suffix] =
    abs >= 1e9
      ? [1e9, "B"]
      : abs >= 1e6
        ? [1e6, "M"]
        : abs >= 1e3
          ? [1e3, "k"]
          : [1, ""]
  return `${exact(value / divisor)}${suffix}`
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
) => ({
  type: "value" as const,
  gridIndex: 1,
  position: "right" as const,
  ...bounds,
  // A bar starts at a lifted floor. From zero, under the pane, ECharts would
  // clip a stub to nothing instead of giving it the minimum height.
  startValue: Math.max(0, bounds?.min ?? 0),
  splitNumber: 2,
  minInterval: bounds ? finestTickStep(bounds) : 0,
  axisLabel: {
    ...axisLabel,
    formatter: compactNumber,
    showMinLabel: false,
    showMaxLabel: false,
  },
  splitLine: { show: false },
})

// Both panes take the same margins, so they line up exactly. ECharts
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

/**
 * The volume pane takes a fifth of the plot, the candles the rest. Both give
 * up the same part of their margins when the chart is narrow.
 */
export const fitVolumePane = (
  option: EChartsOption,
  { width = Infinity, height }: { width?: number; height: number },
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
  const missing = PANE_LEFT + PANE_RIGHT + PANE_MARGIN_SLACK - width
  const taken = Math.min(PANE_MARGIN_SLACK, Math.max(0, missing))
  const margins = {
    left: PANE_LEFT - taken / 2,
    right: PANE_RIGHT - taken / 2,
  }
  return {
    ...option,
    grid: [
      {
        ...candles,
        ...margins,
        bottom: volume.bottom + paneHeight + VOLUME_PANE_GAP,
      },
      { ...volume, ...margins, height: paneHeight },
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

const sharedXAxisNames = new WeakMap<object, string>()

export const volumePaneXAxisName = (axis: object): string | undefined =>
  sharedXAxisNames.get(axis)

export const copyVolumePaneXAxisName = <T extends object>(
  from: object,
  to: T,
): T => {
  const name = sharedXAxisNames.get(from)
  if (name) sharedXAxisNames.set(to, name)
  return to
}

export const volumePaneXAxes = (xAxis: EChartsOption["xAxis"]) => {
  const axis = xAxis as AxisOption
  // Linked panes would each print the hovered time under their own axis.
  const axisPointer = {
    ...(axis.axisPointer as object | undefined),
    label: { show: false },
  }
  const price = {
    ...axis,
    name: "",
    axisLabel: { show: false },
    axisLine: { show: false },
    axisTick: { show: false },
    axisPointer,
  }
  if (typeof axis.name === "string" && axis.name)
    sharedXAxisNames.set(price, axis.name)
  return [
    price,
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

const xsOf = (data: unknown) =>
  Array.isArray(data)
    ? data.map(xCoordinate).filter((x): x is number => x !== null)
    : []

// ECharts makes room at the ends of an axis for its closest two bars, and for
// its closest two candles. Those of any few series are the closest two of one
// of them or of a pair, so these marks of each series stand for all it has.
const closestMarks = (series: number[][]) => {
  const closest = series.map((xs) => new Set(xs.slice(0, 1)))
  const gaps = series.map(() => series.map(() => Infinity))
  const last = series.map(() => -Infinity)
  const marks = series.flatMap((xs, i) => xs.map((x) => ({ x, i })))
  for (const { x, i } of marks.sort((a, b) => a.x - b.x)) {
    last.forEach((before, j) => {
      const gap = x - before
      if (gap === 0 || gap >= gaps[i][j]) return
      gaps[i][j] = gaps[j][i] = gap
      closest[i].add(x)
      closest[j].add(before)
    })
    last[i] = x
  }
  return closest
}

// ECharts fits each axis to its own series. A line, an event or a guide that
// reaches past the candles must widen the volume pane too, or a bar no longer
// sits under its candle. An empty twin of each bar and candle series in the
// other pane, hidden with it by the legend, makes the room at the ends the same.
export const withLinkedPanes = (
  option: EChartsOption,
  volumeYAxisIndex: number,
): EChartsOption => {
  if (!Array.isArray(option.xAxis) || !Array.isArray(option.series))
    return option
  const [candles, volume] = option.xAxis as AxisOption[]
  const series = option.series as AxisOption[]
  const drawn = series.map(({ data }) => xsOf(data))
  const xs = [candles.dataMin, candles.dataMax, ...drawn.flat()].filter(
    (x): x is number => typeof x === "number",
  )
  const linked = xs.length > 0 ? { dataMin: minOf(xs), dataMax: maxOf(xs) } : {}
  const closest = closestMarks(drawn)
  const twins = series.flatMap(({ type, name, xAxisIndex: pane }, i) =>
    type === "bar" || type === "candlestick"
      ? {
          id: `pane-room-${i}`,
          name,
          type: type === "bar" ? "boxplot" : "candlestick",
          xAxisIndex: pane ? 0 : 1,
          yAxisIndex: pane ? 0 : volumeYAxisIndex,
          data: Array.from(closest[i], (x) => [x]),
          silent: true,
          tooltip: { show: false },
        }
      : [],
  )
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
      copyVolumePaneXAxisName(candles, { ...candles, ...linked }),
      { ...volume, ...linked },
    ] as EChartsOption["xAxis"],
    series: [...option.series, ...guides, ...twins] as EChartsOption["series"],
  }
}

const NO_LABEL = { show: false }
export const X_GUIDES_ID = "chart-references-x"
