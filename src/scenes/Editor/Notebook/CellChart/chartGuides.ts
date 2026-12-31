import {
  copyVolumePaneXAxisName,
  volumePaneXAxisName,
  X_GUIDES_ID,
} from "./volumePane"
import { columnIndexesOf } from "../../../../utils/questdb/columnBindings"
import { paletteColor } from "../../../../theme/chartPalette"
import { queryLabel } from "../queryPreview"
import type {
  CustomSeriesOption,
  EChartsOption,
  LineSeriesOption,
} from "echarts"
import type { ColorShape } from "../../../../types/styled"
import { formatPaletteHue } from "../../../../utils/formats/columnFormat"
import type { StatementRows } from "../visuals/statementRows"
import type { ChartReference } from "./chartTypes"
import { guideTime } from "./chartReferences"
import { classifyColumn } from "./inferChartConfig"
import { categoryKey, categoryLabelOfKey } from "./categories"

export type GuideAxis = {
  id: NonNullable<ChartReference["axis"]>
  kind: NonNullable<ChartReference["kind"]>
  name: string
  dim: "xAxis" | "yAxis"
  index: number
  categories: string[]
  categoryKeys?: string[]
  timeCoordinate?: (value: unknown) => number | undefined
  minimum?: number
  maximum?: number
}

// Some category axes display shortened ticks or encode their categories as indices.
// Keep the original identities alongside the option without exporting ECharts internals.
const categoryNames = new WeakMap<
  object,
  Pick<GuideAxis, "categories" | "categoryKeys">
>()

// A value axis can retain submillisecond times that ECharts rounds on a time axis.
const timeCoordinates = new WeakMap<
  object,
  NonNullable<GuideAxis["timeCoordinate"]>
>()
export const withTimeCoordinates = <const T extends object>(
  axis: T,
  coordinate: NonNullable<GuideAxis["timeCoordinate"]>,
): T => {
  timeCoordinates.set(axis, coordinate)
  return axis
}

export function withCategoryNames<const T extends object>(
  axis: T,
  names: string[],
  keys?: string[],
): T {
  categoryNames.set(axis, {
    categories: names,
    ...(keys && { categoryKeys: keys }),
  })
  return axis
}

export const copyCategoryNames = <T extends object>(from: object, to: T): T => {
  const categories = categoryNames.get(from)
  if (categories) categoryNames.set(to, categories)
  return to
}

// The prefix is outside the category key encoding, which uses the same
// separator followed by a JSON array. Keep legacy strings readable as before.
const FIXED_CATEGORY_PREFIX = "\u241ffixed:"
const fixedGuideValue = (key: string) => FIXED_CATEGORY_PREFIX + key
const fixedGuideKey = (value: string) =>
  value.startsWith(FIXED_CATEGORY_PREFIX)
    ? value.slice(FIXED_CATEGORY_PREFIX.length)
    : undefined

export const guideCategoryChoices = (axis: GuideAxis | undefined) => {
  const keys = axis?.categoryKeys
  return [...new Set(keys ?? axis?.categories)].map((key) => ({
    value: fixedGuideValue(key),
    label: keys ? categoryLabelOfKey(key) : key || "(empty)",
  }))
}

export const savedGuideCategoryChoice = (
  axis: GuideAxis | undefined,
  value: string,
) => {
  if (fixedGuideKey(value) !== undefined) return value
  const keys = axis?.categoryKeys
  const index = axis?.categories.indexOf(value) ?? -1
  return fixedGuideValue(
    keys?.includes(value) ? value : (keys?.[index] ?? value),
  )
}

export const guideCategoryLabel = (value: string) => {
  const key = fixedGuideKey(value)
  return key === undefined ? value : categoryLabelOfKey(key)
}

export function guideAxes(
  option: EChartsOption,
  horizontal = false,
): GuideAxis[] {
  if (!option.xAxis || !option.yAxis) return []
  const axes: GuideAxis[] = []
  for (const dim of ["xAxis", "yAxis"] as const) {
    const raw = option[dim]
    const measures = horizontal ? dim === "xAxis" : dim === "yAxis"
    for (const [index, axis] of (Array.isArray(raw) ? raw : [raw]).entries()) {
      if (!axis || axis.show === false || (index > 0 && !measures)) continue
      // The volume pane's axis is not an axis a guide can name.
      if ("gridIndex" in axis && axis.gridIndex) continue
      const timeCoordinate = timeCoordinates.get(axis)
      const kind =
        timeCoordinate || axis.type === "time"
          ? "time"
          : axis.type === "value"
            ? "number"
            : axis.type === "category"
              ? "category"
              : undefined
      if (!kind) continue
      const side = horizontal
        ? measures
          ? index
            ? "Top"
            : "Bottom"
          : "Y"
        : dim === "xAxis"
          ? "X"
          : index
            ? "Right Y"
            : "Y"
      const label =
        axis.name ||
        (dim === "xAxis" && !measures ? volumePaneXAxisName(axis) : undefined)
      axes.push({
        id: measures ? (index ? "right" : "left") : "x",
        kind,
        name: [side, label].filter(Boolean).join(" · "),
        dim,
        index,
        ...(timeCoordinate && { timeCoordinate }),
        ...(categoryNames.get(axis) ?? {
          categories:
            axis.type === "category"
              ? (axis.data ?? []).map((v) =>
                  String(
                    typeof v === "object" && v !== null && "value" in v
                      ? v.value
                      : v,
                  ),
                )
              : [],
        }),
        minimum: typeof axis.min === "number" ? axis.min : undefined,
        maximum: typeof axis.max === "number" ? axis.max : undefined,
      })
    }
  }
  return axes
}

export type GuideMark = { from: number; to: number; label?: string }
export function resolveGuide(
  ref: ChartReference,
  axis: GuideAxis | undefined,
  statements: readonly (StatementRows | null | undefined)[],
): { marks: GuideMark[]; message?: string } {
  const marks: GuideMark[] = []
  const kind = ref.kind ?? "number"
  if (!axis)
    return {
      marks,
      message:
        ref.axis === "right" ? "Right axis unavailable" : "Axis unavailable",
    }
  if (kind !== axis.kind)
    return {
      marks,
      message: `Requires a ${kind === "number" ? "numeric" : kind} axis`,
    }
  const source = ref.source !== undefined ? statements[ref.source] : undefined
  if (ref.source !== undefined) {
    if (!source)
      return { marks, message: `${queryLabel(ref.source)} is unavailable` }
    if (source.partial)
      return {
        marks,
        message: `${queryLabel(ref.source)} returned only part of its rows. Narrow the query to draw this guide.`,
      }
  }
  const fields =
    ref.type === "line" ? (["value"] as const) : (["from", "to"] as const)
  const columns = columnIndexesOf(source?.columns ?? [])
  const categorySlots = new Map<string, number>()
  const legacySlots = new Map<string, number>()
  const keys = axis.categoryKeys ?? axis.categories
  keys.forEach((c, i) => {
    if (!categorySlots.has(c)) categorySlots.set(c, i)
    const legacy = axis.categories[i]
    if (!legacySlots.has(legacy)) legacySlots.set(legacy, i)
  })
  if (source) {
    for (const field of fields) {
      const name = ref[field]
      if (name == null) continue
      const index = typeof name === "string" ? columns.get(name) : undefined
      if (index === undefined)
        return {
          marks,
          message: `${queryLabel(ref.source!)} is missing column "${name}"`,
        }
      const role = classifyColumn(source.columns[index])
      if (
        (kind === "time" && role !== "temporal") ||
        (kind === "number" && role !== "numeric")
      )
        return {
          marks,
          message: `Column "${name}" must be ${kind === "time" ? "a timestamp" : "numeric"}`,
        }
    }
    if (ref.labelColumn && !columns.has(ref.labelColumn))
      return { marks, message: `Missing label column "${ref.labelColumn}"` }
  }
  let skipped = 0
  let missing: string | undefined
  const resolve = (
    field: "value" | "from" | "to",
    row: unknown[] | undefined,
  ) => {
    const input = ref[field]
    if (input === undefined && ref.kind !== undefined) return
    if (input == null)
      return field === "from"
        ? -Infinity
        : field === "to"
          ? Infinity
          : undefined
    const raw = row ? row[columns.get(String(input))!] : input
    if (kind === "category" && !row && typeof raw === "string") {
      const key = fixedGuideKey(raw)
      if (key !== undefined) {
        const position = categorySlots.get(key)
        if (position === undefined) missing = categoryLabelOfKey(key)
        return position
      }
    }
    if (kind === "category" && axis.categoryKeys) {
      const position = row
        ? raw === undefined
          ? undefined
          : categorySlots.get(categoryKey(raw))
        : (categorySlots.get(String(raw)) ?? legacySlots.get(String(raw)))
      if (position === undefined) missing = String(raw)
      return position
    }
    if (
      typeof raw !== "string" &&
      typeof raw !== "number" &&
      typeof raw !== "boolean"
    )
      return
    if (kind === "time") return (axis.timeCoordinate ?? guideTime)(raw)
    if (kind === "category") {
      const position = categorySlots.get(String(raw))
      if (position === undefined) missing = String(raw)
      return position
    }
    if (typeof raw !== "number" && typeof raw !== "string") return
    const n = typeof raw === "number" ? raw : raw.trim() ? Number(raw) : NaN
    return Number.isFinite(n) ? n : undefined
  }
  for (const row of source ? source.rows : [undefined]) {
    const a = resolve(fields[0], row)
    const b = ref.type === "line" ? a : resolve("to", row)
    if (
      a === undefined ||
      b === undefined ||
      (!Number.isFinite(a) && !Number.isFinite(b))
    ) {
      skipped++
      continue
    }
    const label =
      row && ref.labelColumn ? row[columns.get(ref.labelColumn)!] : ref.label
    marks.push({
      from: Math.min(a, b),
      to: Math.max(a, b),
      label: label == null ? undefined : String(label),
    })
  }
  if (skipped)
    return {
      marks,
      message: source
        ? `Skipped ${skipped} ${skipped === 1 ? "row" : "rows"} with a missing or invalid guide value.`
        : missing !== undefined
          ? `"${missing}" is missing from ${axis.name}.`
          : "Choose a valid guide value.",
    }
  if (
    marks.some(
      (m) =>
        m.to < (axis.minimum ?? -Infinity) ||
        m.from > (axis.maximum ?? Infinity),
    )
  )
    return { marks, message: "Outside axis limits" }
  return { marks }
}

type ShadedSlot = GuideMark & { color?: string }
// Category bands reach halfway to adjacent slots, even for an axis without a
// boundary gap. Computing pixels at render time keeps them aligned through zoom.
const categoryBandSeries = (
  axis: GuideAxis,
  bands: ShadedSlot[],
): CustomSeriesOption => ({
  id: `guide-slots-${axis.id}`,
  type: "custom",
  silent: true,
  clip: true,
  // Filled heatmap cells also need to show the translucent band.
  z: 6,
  animation: false,
  tooltip: { show: false },
  [axis.dim === "xAxis" ? "xAxisIndex" : "yAxisIndex"]: axis.index,
  encode: { x: -1, y: -1 },
  data: bands.map((_, i) => i),
  renderItem: (params, api) => {
    const rect = params.coordSys as unknown as {
      x: number
      y: number
      width: number
      height: number
    }
    const band = bands[params.dataIndex]
    const x = axis.dim === "xAxis",
      d = x ? 0 : 1
    const center = (v: number) => api.coord(x ? [v, 0] : [0, v])[d]
    const size = api.size!([1, 1])
    const half = Math.abs(Array.isArray(size) ? size[d] : size) / 2
    const first = center(Number.isFinite(band.from) ? band.from : 0)
    const last = center(
      Number.isFinite(band.to) ? band.to : axis.categories.length - 1,
    )
    const start = Math.max(x ? rect.x : rect.y, Math.min(first, last) - half)
    const end = Math.min(
      x ? rect.x + rect.width : rect.y + rect.height,
      Math.max(first, last) + half,
    )
    if (end <= start) return
    const shape = x
      ? { ...rect, x: start, width: end - start }
      : { ...rect, y: start, height: end - start }
    return {
      type: "group",
      children: [
        { type: "rect", shape, style: { fill: band.color, opacity: 0.14 } },
        ...(band.label
          ? [
              {
                type: "text" as const,
                style: {
                  x: shape.x + 4,
                  y: shape.y + 3,
                  text: band.label,
                  fill: band.color,
                },
              },
            ]
          : []),
      ],
    }
  },
})

export function applyChartGuides(
  option: EChartsOption,
  refs: ChartReference[] | undefined,
  statements: readonly (StatementRows | null | undefined)[],
  colors?: ColorShape,
  horizontal = false,
  report?: (message: string) => void,
  generatedLimits = false,
): EChartsOption {
  if (!refs?.length || !Array.isArray(option.series)) return option
  const out = { ...option },
    series = [...option.series]
  const axes = guideAxes(option, horizontal)
  for (const [i, r] of refs.entries())
    if (!axes.some((a) => a.id === (r.axis ?? "left")))
      report?.(
        `Guide ${i + 1}: ${r.axis === "right" ? "Right axis unavailable" : "Axis unavailable"}`,
      )
  for (const axis of axes) {
    const { dim, index } = axis
    const lines = [],
      areas = [],
      slots: ShadedSlot[] = []
    let lo = Infinity,
      hi = -Infinity
    for (const [i, ref] of refs.entries()) {
      if ((ref.axis ?? "left") !== axis.id) continue
      const { marks, message } = resolveGuide(
        ref,
        generatedLimits
          ? { ...axis, minimum: undefined, maximum: undefined }
          : axis,
        statements,
      )
      if (message) report?.(`Guide ${i + 1}: ${message}`)
      const color =
        colors && paletteColor(colors, formatPaletteHue(ref.color) ?? "blue")
      for (const { from, to, label } of marks) {
        if (Number.isFinite(from)) {
          lo = Math.min(lo, from)
          hi = Math.max(hi, from)
        }
        if (Number.isFinite(to)) {
          lo = Math.min(lo, to)
          hi = Math.max(hi, to)
        }
        if (ref.type === "line") {
          lines.push({
            [dim]: from,
            lineStyle: { color, type: "dashed", width: 1 },
            label: {
              show: !!label || (!ref.kind && ref.source === undefined),
              formatter: () => label ?? String(from),
              position: "insideEndTop",
              color,
            },
          })
        } else if (axis.kind === "category")
          slots.push({ from, to, label, color })
        else
          areas.push([
            {
              coord: dim === "xAxis" ? [from, -Infinity] : [-Infinity, from],
              itemStyle: { color, opacity: 0.14 },
              label: {
                show: !!label,
                formatter: () => label ?? "",
                position: "insideTop",
                color,
              },
            },
            { coord: dim === "xAxis" ? [to, Infinity] : [Infinity, to] },
          ])
      }
    }
    if (lines.length || areas.length)
      series.push({
        id: axis.id === "x" ? X_GUIDES_ID : `chart-references-${index}`,
        type: "line",
        data: [],
        silent: true,
        tooltip: { show: false },
        [dim === "xAxis" ? "xAxisIndex" : "yAxisIndex"]: index,
        ...(lines.length && {
          markLine: {
            symbol: "none",
            silent: true,
            animation: false,
            data: lines,
          },
        }),
        ...(areas.length && {
          markArea: { z: 6, silent: true, animation: false, data: areas },
        }),
      } as LineSeriesOption)
    if (slots.length) series.push(categoryBandSeries(axis, slots))
    if (axis.kind === "category" || lo > hi) continue
    const old = out[dim]
    const update = (a: object) =>
      copyVolumePaneXAxisName(a, {
        ...a,
        dataMin:
          "dataMin" in a && typeof a.dataMin === "number"
            ? Math.min(a.dataMin, lo)
            : lo,
        dataMax:
          "dataMax" in a && typeof a.dataMax === "number"
            ? Math.max(a.dataMax, hi)
            : hi,
        ...(generatedLimits && axis.minimum !== undefined
          ? { min: Math.min(lo, axis.minimum) }
          : {}),
        ...(generatedLimits && axis.maximum !== undefined
          ? { max: Math.max(hi, axis.maximum) }
          : {}),
      })
    Object.assign(out, {
      [dim]: Array.isArray(old)
        ? old.map((a, i) => (i === index ? update(a) : a))
        : update(old!),
    })
  }
  return { ...out, series }
}
