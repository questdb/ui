import { paletteColor } from "../../../../theme/chartPalette"
import { visualCategoryHues } from "../CellChart/categoryColors"
import { seriesHue } from "../CellChart/seriesColors"
import {
  aggregateFootprintTrades,
  type FootprintLevel,
} from "./footprintTrades"
import { CANDLE_ROLES, footprintTradeProblem } from "../CellChart/chartTypes"
import {
  COUNTRY_FORMAT,
  countryMatchMessage,
  matchCountryValues,
} from "./mapCountries"
import { mapModeOf, visualColumnsOf } from "./visualCatalog"
import type { CustomSeriesRenderItem, EChartsOption } from "echarts"
import { pickReadableTextColor } from "../../../../utils/readableTextColor"
import { escapeHtml } from "../../../../utils/escapeHtml"
import type { ColorShape } from "../../../../types/styled"
import type { VisualConfig } from "../CellChart/chartTypes"
import { echarts } from "../CellChart/echartsSetup"
import {
  chartSeriesPalette as palette,
  CHART_FONT,
} from "../CellChart/questdbTheme"
import { getWidth } from "zrender/lib/contain/text.js"
import { withAlpha } from "../../../../theme"
import {
  formatValue,
  columnToneColor,
  toneOf,
  type ColumnFormat,
  type ColumnFormats,
} from "../../../../utils/formats/columnFormat"
import { volumeLevels, volumeGroupName } from "./volumeLevels"
import { milliseconds, stateClock, stateDuration, stateTime } from "./stateTime"
import {
  naturalOrder,
  readStateSegments,
  stateColor,
  stateMapping,
} from "./stateSegments"
import {
  categoryLabelOfKey,
  legacyCategoryOfKey,
} from "../CellChart/categories"
import {
  MAX_SANKEY_LINKS,
  SANKEY_LINK_LIMIT_MESSAGE,
} from "./sankeyLayoutLimit"
import { pickOf, type Pick as MarkPick } from "../interactions/selection"
import {
  asNumeric,
  compareValues,
  comparableText,
  toDecimal,
  sumOf,
  type Decimal,
} from "../../../../components/ResultGrid/highlight/comparable"
import type { CellValue } from "../../../../components/ResultGrid/types"
import {
  columnIndex,
  missingColumnProblem,
  linksFrom,
  nodesFrom,
  toLabel,
  toNumber,
  toTime,
  treeFromPath,
  type StatementRows,
  type TreeNode,
} from "./statementRows"
import { maxOf, minOf } from "../../../../utils/values"
import type { RenderProblem } from "../renderReports"
import { colorRamp } from "../CellChart/colorRamp"
import {
  withCategoryNames,
  withTimeCoordinates,
} from "../CellChart/chartGuides"
import { measurementScale } from "./measurementScale"
import {
  addReading,
  displayReading,
  exactReading,
  exactText,
  formatReading,
  formatReadingExtent,
  hasExactReadings,
  markReadings,
  readingExtent,
  trimReadingFraction,
  type MarkReadings,
} from "../CellChart/preciseReadings"

// Visuals drawn with ECharts: each builds an option from the cell's statements,
// in the console's style, and reports what it drew or what it could not find.
// Column roles are resolved to result names before reading rows.
// Clickable items carry the statement rows they are drawn from (a `pick`,
// see selection.ts).

export type VisualProblem = RenderProblem

export type VisualBuild = {
  option: EChartsOption | null
  drawn: Record<string, number | string | boolean>
  problems: VisualProblem[]
}

export type VisualContext = {
  visual: VisualConfig
  statements: (StatementRows | null)[]
  colors: ColorShape
  formats: ColumnFormats
}

const missing = (
  reason: string | RenderProblem,
  structural?: true,
): VisualBuild => ({
  option: null,
  drawn: {},
  problems: [
    typeof reason === "string"
      ? {
          message: reason,
          severity: "error",
          ...(structural && { structural }),
        }
      : reason,
  ],
})

const columnNames = (rows: StatementRows) =>
  rows.columns.map((c) => c.name).join(", ")

const need = (
  rows: StatementRows,
  index: number,
  role: string,
  name: string | undefined,
): RenderProblem | null =>
  index >= 0
    ? null
    : name
      ? missingColumnProblem(rows, role, name)
      : {
          message: `Choose a column for ${role}.`,
          severity: "error",
          structural: true,
        }

// ── Gauge ─────────────────────────────────────────────────────────────────

export const gaugeOption = ({
  visual,
  statements,
  colors,
  formats,
}: VisualContext): VisualBuild => {
  const rows = statements[visual.source ?? 0]
  if (!rows || rows.rows.length === 0)
    return missing("The query returned no rows.")
  const c = visualColumnsOf(visual, rows.columns)
  const valueColumn = c.value
  const valueIdx = columnIndex(rows, valueColumn)
  const err = need(rows, valueIdx, "value", c.value)
  if (err) return missing(err)
  const valueName = rows.columns[valueIdx].name
  const format = formats[valueName]
  const rawValue = rows.rows[0][valueIdx]
  const value = toNumber(rawValue)
  if (value === null)
    return missing(
      `No numeric value for ${JSON.stringify(valueName)} in the first row.`,
    )
  const labelIdx = columnIndex(rows, c.label)
  const min = visual.min ?? 0
  const max =
    visual.max ?? (format?.kind === "percent" ? 1 : Math.max(100, value))
  const scale = measurementScale(min, max)
  if (!scale)
    return missing("Gauge maximum must be greater than its minimum.", true)
  const tone = toneOf(rawValue, format)
  const valueColor = tone
    ? columnToneColor(tone, colors)
    : seriesHue(colors, visual.baseColor, paletteColor(colors, "blue"))
  const label = labelIdx >= 0 ? toLabel(rows.rows[0][labelIdx]) : valueName
  // The reading is drawn from the first row: named by its label column.
  const datum = {
    value: scale.clamp(value),
    name: label,
    ...markReadings(typeof rawValue === "string" ? rawValue : undefined),
    pick: pickOf(visual.source ?? 0, [0], labelIdx),
  }
  const plain = format ? { ...format, prefix: "", suffix: "" } : undefined
  const valueText = formatReading(datum, rawValue, format)
  const sourceReading = displayReading(datum, value)
  const magnitude = asNumeric(sourceReading) ?? value
  const autoMax =
    visual.max === undefined &&
    format?.kind !== "percent" &&
    compareValues(magnitude, 100) >= 0
  return {
    option: {
      graphic: [min, max].map((bound) => ({
        type: "text" as const,
        silent: true,
        style: {
          text:
            bound === max && autoMax
              ? formatReading(datum, bound, plain)
              : formatValue(bound, plain),
          fill: colors.contentSecondary,
        },
      })),
      series: [
        {
          type: "gauge",
          min,
          max,
          startAngle: 180,
          endAngle: 0,
          axisLine: {
            roundCap: true,
            lineStyle: { width: 18, color: [[1, colors.controlTrack]] },
          },
          progress: {
            show: true,
            roundCap: true,
            width: 18,
            itemStyle: { color: valueColor },
          },
          pointer: { show: false },
          anchor: { show: false },
          axisTick: { show: false },
          splitLine: { show: false },
          axisLabel: { show: false },
          title: { show: labelIdx >= 0, color: colors.contentSecondary },
          detail: {
            fontWeight: 600,
            color: colors.contentPrimary,
            formatter: () => valueText,
          },
          data: [datum],
        },
      ],
    },
    drawn: {
      value: datum.value,
      min,
      max,
      rawValue: sourceReading,
    },
    problems:
      value < min || value > max
        ? [
            {
              message: `The value is outside min ${min} … max ${max}; set min and max on the visual.`,
              severity: "warning",
            },
          ]
        : [],
  }
}

// ── State timeline ───────────────────────────────────────────────────────

const STATE_TIMELINE = "qdbStateTimeline"

const stateTimelineRenderItem: CustomSeriesRenderItem = (params, api) => {
  const lane = api.value(2)
  const start = api.coord([api.value(0), lane])
  const end = api.coord([api.value(1), lane])
  const height = Math.min((api.size?.([0, 1]) as number[])[1] * 0.56, 22)
  // A hairline gap between consecutive states keeps their edges visible.
  const x = start[0] + 1
  const width = Math.max(end[0] - start[0] - 2, 1)
  const coordSys = params.coordSys as unknown as {
    x: number
    y: number
    width: number
    height: number
  }
  const rect = echarts.graphic.clipRectByRect(
    { x, y: start[1] - height / 2, width, height },
    coordSys,
  )
  return (
    rect && {
      type: "rect",
      transition: ["shape"],
      shape: { ...rect, r: 2 },
      style: { fill: api.visual("color") as string },
    }
  )
}

echarts.registerCustomSeries(STATE_TIMELINE, stateTimelineRenderItem)

export const stateTimelineOption = ({
  visual,
  statements,
  colors,
}: VisualContext): VisualBuild => {
  const read = readStateSegments(visual, statements[visual.source ?? 0])
  if (typeof read === "string") return missing(read)
  const { lanes, segments: segs } = read
  const states = [...read.states].sort((a, b) =>
    naturalOrder(legacyCategoryOfKey(a), legacyCategoryOfKey(b)),
  )
  const mappings = new Map(
    visual.stateMappings?.map((entry) => [entry.value, entry]),
  )
  const colorFor = (state: string) =>
    stateColor(stateMapping(mappings, state), colors)
  const labelFor = (state: string) =>
    stateMapping(mappings, state)?.label || categoryLabelOfKey(state)
  const laneIndex = new Map(lanes.map((lane, index) => [lane, index]))
  const stateIndex = new Map(states.map((state, index) => [state, index]))
  type Item = { value: number[]; pick: MarkPick }
  const seriesData = states.map((): Item[] => [])
  for (const [segmentIndex, segment] of segs.entries()) {
    const lane = laneIndex.get(segment.lane)
    const state = stateIndex.get(segment.state)
    if (lane === undefined || state === undefined) continue
    // The axis uses milliseconds; the tooltip reads the exact bounds by segment index.
    seriesData[state].push({
      value: [
        milliseconds(segment.start),
        milliseconds(segment.end),
        lane,
        state,
        segmentIndex,
      ],
      pick: pickOf(visual.source ?? 0, [segment.row], read.laneColumn),
    })
  }
  return {
    option: {
      useUTC: true,
      tooltip: {
        formatter: (p: unknown) => {
          const { value } = p as Item
          const { start, end, lane, state } = segs[value[4]]
          const range = `${stateClock(start)}–${stateClock(end)} UTC`
          return `${escapeHtml(categoryLabelOfKey(lane))}<br/><b>${escapeHtml(labelFor(state))}</b><br/>${range} · ${stateDuration(end - start)}`
        },
      },
      grid: { left: 12, right: 32, top: 12, bottom: 36, containLabel: true },
      xAxis: { type: "time", name: "UTC", nameGap: 4 },
      yAxis: withCategoryNames(
        {
          type: "category" as const,
          data: lanes,
          axisLabel: { formatter: categoryLabelOfKey },
          inverse: true,
          axisTick: { show: false },
          axisLine: { show: false },
          splitLine: { show: false },
          splitArea: { show: true },
        },
        lanes.map(legacyCategoryOfKey),
        lanes,
      ),
      legend: { bottom: 0, data: states, formatter: labelFor },
      series: states.map((state, index) => ({
        type: "custom",
        name: state,
        renderItem: STATE_TIMELINE,
        encode: { x: [0, 1], y: 2 },
        itemStyle: { color: colorFor(state) },
        data: seriesData[index],
      })) as EChartsOption["series"],
    },
    drawn: {
      lanes: lanes.length,
      states: states.length,
      segments: segs.length,
    },
    problems: [],
  }
}

// ── Treemap and sunburst ─────────────────────────────────────────────────

const hierarchy = (
  ctx: VisualContext,
):
  | {
      tree: TreeNode[]
      groupColumn: string
      valueName: string
      colorName?: string
    }
  | string => {
  const rows = ctx.statements[ctx.visual.source ?? 0]
  if (!rows || rows.rows.length === 0) return "The query returned no rows."
  const c = visualColumnsOf(ctx.visual, rows.columns)
  const pathIdx = (c.path ?? []).map((name) => columnIndex(rows, name))
  if (pathIdx.length === 0 || pathIdx.some((i) => i < 0))
    return !c.path?.length
      ? "Choose the hierarchy levels."
      : `path: columns ${JSON.stringify(c.path ?? [])} not found. Columns: ${columnNames(rows)}.`
  const valueIdx = columnIndex(rows, c.value)
  if (valueIdx < 0)
    return !c.value
      ? "Choose a value column."
      : `value: column ${JSON.stringify(c.value)} not found. Columns: ${columnNames(rows)}.`
  const colorIdx = c.change !== undefined ? columnIndex(rows, c.change) : -1
  return {
    tree: treeFromPath(rows, pathIdx, valueIdx, colorIdx),
    groupColumn: rows.columns[pathIdx[0]].name,
    valueName: rows.columns[valueIdx].name,
    colorName: colorIdx >= 0 ? rows.columns[colorIdx].name : undefined,
  }
}

// ECharts sizes nodes by value. Keep the signed aggregate for display.
type HierarchyDatum = MarkReadings & {
  value: number | [number, number]
  signedValue: number
}

type HierarchyFormatterParams = {
  name: string
  value: HierarchyDatum["value"]
  data?: HierarchyDatum
  treePathInfo?: { name: string }[]
}

// A node is drawn from the rows under it, by its level's path column.
const hierarchyData = (
  nodes: TreeNode[],
  source: number,
  styleNode: (
    node: TreeNode,
    index: number,
    readings: MarkReadings,
  ) => {
    itemStyle?: { color: string }
    label?: {
      color?: string
      rich?: { name: { width: number }; value: { width: number } }
    }
  },
  parentGroup?: number,
): HierarchyDatum[] =>
  nodes.map((node, index) => {
    const group = parentGroup ?? index
    const children =
      node.children && hierarchyData(node.children, source, styleNode, group)
    const signedValue = node.value ?? 0
    const size = children
      ? children.reduce(
          (sum, { value }) => sum + (Array.isArray(value) ? value[0] : value),
          0,
        )
      : Math.abs(signedValue)
    const readings = markReadings([
      exactText(node.exactValue),
      node.colorReading,
    ])
    return {
      name: node.name,
      value: node.colorValue === undefined ? size : [size, node.colorValue],
      signedValue,
      ...readings,
      pick: pickOf(source, node.rows, node.column),
      ...styleNode(node, group, readings),
      ...(children && { children }),
    }
  })

const hierarchyView = (ctx: VisualContext) => {
  const h = hierarchy(ctx)
  if (typeof h === "string") return h
  const { colors, formats } = ctx
  const valueFormat = formats[h.valueName] ?? { compact: true }
  const colorFormat = h.colorName ? formats[h.colorName] : undefined
  const groupColors = palette(colors)
  const pins = visualCategoryHues(ctx.visual.categoryColors, {
    source: ctx.visual.source ?? 0,
    column: h.groupColumn,
  })
  const hues = h.tree.map(({ key }, index) =>
    seriesHue(
      colors,
      pins.get(legacyCategoryOfKey(key)),
      groupColors[index % groupColors.length],
    ),
  )
  const hueFor = (node: TreeNode, group: number) => {
    const tone = toneOf(node.colorReading ?? node.colorValue, colorFormat)
    return tone ? columnToneColor(tone, colors) : hues[group]
  }
  const tooltip = {
    formatter: (p: unknown) => {
      const { name, value, data, treePathInfo } = p as HierarchyFormatterParams
      const [v, c] = Array.isArray(value) ? value : [value, undefined]
      const reading = displayReading(data, data?.signedValue ?? v, 0)
      const colorReading = displayReading(data, c, 1)
      const path = (treePathInfo ?? [])
        .map((t) => t.name)
        .filter(Boolean)
        .join(" › ")
      return `<b>${escapeHtml(path || name)}</b><br/>${escapeHtml(formatValue(reading, valueFormat))}${
        colorReading !== undefined &&
        h.colorName &&
        (h.colorName !== h.valueName ||
          String(colorReading) !== String(reading))
          ? `<br/>${escapeHtml(h.colorName)}: ${escapeHtml(formatValue(colorReading, colorFormat))}`
          : ""
      }`
    },
  }
  return { tree: h.tree, valueFormat, hueFor, tooltip }
}

export const treemapOption = (ctx: VisualContext): VisualBuild => {
  const h = hierarchyView(ctx)
  if (typeof h === "string") return missing(h)
  const { colors } = ctx
  const { valueFormat } = h
  const grouped = h.tree.some((n) => n.children?.length)
  const data = hierarchyData(
    h.tree,
    ctx.visual.source ?? 0,
    (node, index, readings) => {
      const itemStyle = { color: withAlpha(h.hueFor(node, index), 0.2) }
      if (node.children) return { itemStyle }

      // Fixed token widths make ECharts omit a line that would lose digits or
      // units. Requiring the name to fit also prevents an unidentified value.
      const nameWidth = Math.ceil(getWidth(node.name, `600 13px ${CHART_FONT}`))
      const valueWidth = Math.ceil(
        getWidth(
          formatReading(readings, node.value, valueFormat, 0),
          `400 12px ${CHART_FONT}`,
        ),
      )
      return {
        itemStyle,
        label: {
          rich: {
            name: { width: nameWidth },
            value: { width: Math.max(nameWidth, valueWidth) },
          },
        },
      }
    },
  )
  return {
    option: {
      tooltip: h.tooltip,
      series: [
        {
          type: "treemap",
          roam: false,
          nodeClick: false,
          breadcrumb: { show: false },
          top: 2,
          left: 2,
          right: 2,
          bottom: 2,
          squareRatio: 1.2,
          label: {
            show: true,
            position: "insideTopLeft",
            padding: [6, 8],
            overflow: "truncate",
            textBorderWidth: 0,
            formatter: (p: unknown) => {
              const { name, value, data } = p as HierarchyFormatterParams
              const size = Array.isArray(value) ? value[0] : value
              return `{name|${name}}\n{value|${formatReading(data, data?.signedValue ?? size, valueFormat, 0)}}`
            },
            // ECharts fits these lines in order to the padded tile as it resizes.
            rich: {
              name: {
                fontSize: 13,
                fontWeight: 600,
                color: colors.contentPrimary,
                lineHeight: 18,
                textBorderWidth: 0,
              },
              value: {
                fontSize: 12,
                fontWeight: 400,
                color: colors.contentSecondary,
                lineHeight: 16,
                textBorderWidth: 0,
              },
            },
          },
          upperLabel: {
            show: grouped,
            formatter: "{b}",
            height: 24,
            padding: [0, 8],
            color: colors.contentSecondary,
            fontSize: 12,
            fontWeight: 500,
            textBorderWidth: 0,
          },
          itemStyle: {
            borderColor: colors.surfaceInset,
            borderWidth: 0,
            gapWidth: 1,
            borderRadius: 2,
          },
          levels: grouped
            ? [{ upperLabel: { show: false }, itemStyle: { gapWidth: 4 } }]
            : [],
          data,
        },
      ] as EChartsOption["series"],
    },
    drawn: { groups: h.tree.length },
    problems: [],
  }
}

export const sunburstOption = (ctx: VisualContext): VisualBuild => {
  const h = hierarchyView(ctx)
  if (typeof h === "string") return missing(h)
  const { colors } = ctx
  const styles = new Map<
    string,
    { itemStyle: { color: string }; label: { color: string } }
  >()
  const data = hierarchyData(h.tree, ctx.visual.source ?? 0, (node, group) => {
    const hue = h.hueFor(node, group)
    let style = styles.get(hue)
    if (!style) {
      const fill = echarts.color.lerp(0.2, [colors.surfaceInset, hue])
      style = {
        itemStyle: { color: fill },
        label: {
          color: pickReadableTextColor(fill, [
            colors.contentPrimary,
            colors.surfaceInset,
          ]),
        },
      }
      styles.set(hue, style)
    }
    return style
  })
  return {
    option: {
      tooltip: h.tooltip,
      series: [
        {
          type: "sunburst",
          radius: ["12%", "95%"],
          sort: undefined,
          nodeClick: false,
          itemStyle: { borderColor: colors.surfaceInset, borderWidth: 1.5 },
          label: {
            textBorderWidth: 0,
            fontSize: 11,
            minAngle: 8,
          },
          labelLayout: { hideOverlap: true },
          data,
        },
      ] as EChartsOption["series"],
    },
    drawn: { groups: h.tree.length },
    problems: [],
  }
}

// ── Graph, Sankey and chord ──────────────────────────────────────────────

const edges = (ctx: VisualContext) => {
  const rows = ctx.statements[ctx.visual.source ?? 0]
  if (!rows || rows.rows.length === 0) return "The query returned no rows."
  const c = visualColumnsOf(ctx.visual, rows.columns)
  const fromIdx = columnIndex(rows, c.from)
  const toIdx = columnIndex(rows, c.to)
  const valueIdx = columnIndex(rows, c.value)
  const err =
    need(rows, fromIdx, "from", c.from) ??
    need(rows, toIdx, "to", c.to) ??
    (c.value === undefined ? null : need(rows, valueIdx, "value", c.value))
  if (err) return err
  // A link is drawn from its row, but from no column: an unbound click on it
  // selects nothing.
  const links = linksFrom(rows, fromIdx, toIdx, valueIdx).map(
    (link, index) => ({
      ...link,
      pick: pickOf(ctx.visual.source ?? 0, [index]),
    }),
  )
  const source = ctx.visual.source ?? 0
  const pins = visualCategoryHues(ctx.visual.categoryColors, {
    source,
    column: rows.columns[fromIdx].name,
    to: rows.columns[toIdx].name,
  })
  const tones = palette(ctx.colors)
  const nodes = nodesFrom(rows, source, fromIdx, toIdx).map((node, i) => ({
    ...node,
    itemStyle: {
      color: seriesHue(
        ctx.colors,
        pins.get(legacyCategoryOfKey(node.id ?? node.name)),
        tones[i % tones.length],
      ),
    },
  }))
  return {
    links,
    nodes,
    exact: hasExactReadings(rows.columns[valueIdx]?.type),
    valueName: valueIdx >= 0 ? rows.columns[valueIdx].name : undefined,
  }
}

// Graph and Chord weigh a node by both ends. Sankey uses the greater
// of the incoming and outgoing flow. Keep the drawing's own layout weights.
const exactNodeWeights = (
  links: Exclude<ReturnType<typeof edges>, string | RenderProblem>["links"],
  sankey = false,
) => {
  const incoming = new Map<string, Decimal>()
  const outgoing = sankey ? new Map<string, Decimal>() : incoming
  const add = (
    map: Map<string, Decimal>,
    name: string,
    value: string | number,
  ) => {
    const sum = addReading(map.get(name), value)
    if (sum !== undefined) map.set(name, sum)
  }
  for (const link of links) {
    const value = displayReading(link, link.value)
    add(outgoing, link.source, value)
    add(incoming, link.target, value)
  }
  if (!sankey) return incoming
  for (const [name, value] of outgoing) {
    const other = incoming.get(name)
    if (other === undefined || compareValues(value, other) > 0)
      incoming.set(name, value)
  }
  for (const [name, value] of incoming)
    if (compareValues(value, 0) < 0) incoming.set(name, toDecimal(0))
  return incoming
}

type WeightedMark = {
  id?: string
  name?: string
  source?: string
  target?: string
  value?: number
}

const flowTooltip = (
  e: Exclude<ReturnType<typeof edges>, string | RenderProblem>,
  format: ColumnFormat | undefined,
  sankey: boolean,
) => {
  if (!e.exact && !e.nodes.some(({ id }) => id !== undefined))
    return {
      trigger: "item" as const,
      valueFormatter: (v: unknown) => formatValue(v, format),
    }
  const weights = e.exact ? exactNodeWeights(e.links, sankey) : undefined
  return {
    trigger: "item" as const,
    formatter: (p: unknown) => {
      const { dataType, data, name, marker, value } = p as {
        dataType: string
        data?: WeightedMark
        name: string
        marker?: string
        value: unknown
      }
      const edge = dataType === "edge"
      const label =
        edge && data
          ? `${categoryLabelOfKey(data.source ?? "")} ${sankey ? "--" : ">"} ${categoryLabelOfKey(data.target ?? "")}`
          : name
      const mark = edge
        ? data
        : markReadings(exactText(weights?.get(data?.id ?? name)))
      return `${marker ?? ""}${escapeHtml(label)}<b style="margin-left: 1em">${escapeHtml(formatReading(mark, value, format))}</b>`
    },
  }
}

// Force repulsion is quadratic in endpoint count, independent of the result
// row cap. Keep every link but choose ECharts' bounded circular layout above
// the force budget.
const MAX_FORCE_GRAPH_NODES = 500

export const graphOption = (ctx: VisualContext): VisualBuild => {
  const e = edges(ctx)
  if (typeof e === "string" || "message" in e) return missing(e)
  const { colors, formats } = ctx
  const weight = new Map<string, number>()
  for (const l of e.links) {
    weight.set(l.source, (weight.get(l.source) ?? 0) + l.value)
    weight.set(l.target, (weight.get(l.target) ?? 0) + l.value)
  }
  const maxWeight = Math.max(maxOf(weight.values()), 1)
  const maxLink = Math.max(maxOf(e.links.map((l) => l.value)), 1)
  const force = e.nodes.length <= MAX_FORCE_GRAPH_NODES
  const format = e.valueName ? formats[e.valueName] : undefined
  const exactWeights = e.exact ? exactNodeWeights(e.links) : undefined
  return {
    option: {
      tooltip: {
        formatter: (p: unknown) => {
          const { dataType, data } = p as {
            dataType: string
            data: WeightedMark
          }
          const esc = (t: string | undefined) => escapeHtml(t ?? "")
          if (dataType === "edge")
            return `${esc(categoryLabelOfKey(data.source ?? ""))} → ${esc(categoryLabelOfKey(data.target ?? ""))}<br/>${esc(formatReading(data, data.value, format))}`
          const id = data.id ?? data.name ?? ""
          const reading = markReadings(exactText(exactWeights?.get(id)))
          return `${esc(data.name)}<br/>${esc(formatReading(reading, weight.get(id), format))}`
        },
      },
      series: [
        {
          type: "graph",
          layout: force ? "force" : "circular",
          roam: true,
          draggable: force,
          ...(force && {
            force: { repulsion: 220, edgeLength: [60, 160], gravity: 0.08 },
          }),
          label: {
            show: force,
            position: "right",
            color: colors.contentPrimary,
            fontSize: 11,
          },
          lineStyle: {
            color: colors.borderStrong,
            curveness: 0.15,
            opacity: 0.8,
          },
          emphasis: { focus: "adjacency", lineStyle: { width: 4 } },
          edgeSymbol: ["none", "arrow"],
          edgeSymbolSize: 6,
          data: e.nodes.map((n) => ({
            ...n,
            symbolSize:
              10 +
              26 * Math.sqrt((weight.get(n.id ?? n.name) ?? 0) / maxWeight),
          })),
          links: e.links.map((l) => ({
            ...l,
            lineStyle: { width: 1 + 5 * (l.value / maxLink) },
          })),
        },
      ],
    },
    drawn: { nodes: e.nodes.length, links: e.links.length },
    problems: [],
  }
}

export const sankeyOption = (ctx: VisualContext): VisualBuild => {
  const e = edges(ctx)
  if (typeof e === "string" || "message" in e) return missing(e)
  if (e.links.length > MAX_SANKEY_LINKS)
    return missing(SANKEY_LINK_LIMIT_MESSAGE)
  // Labels sit right of their node, except on the last column, where they
  // would run off the chart.
  const depth = new Map<string, number>()
  const outgoing = new Map<string, string[]>()
  const incoming = new Map(e.nodes.map(({ id, name }) => [id ?? name, 0]))
  for (const { source, target } of e.links) {
    const targets = outgoing.get(source) ?? []
    targets.push(target)
    outgoing.set(source, targets)
    incoming.set(target, (incoming.get(target) ?? 0) + 1)
  }
  const ready = [...incoming]
    .filter(([, count]) => count === 0)
    .map(([id]) => id)
  let lastDepth = 0
  for (const source of ready) {
    const nextDepth = (depth.get(source) ?? 0) + 1
    for (const target of outgoing.get(source) ?? []) {
      const remaining = (incoming.get(target) ?? 0) - 1
      incoming.set(target, remaining)
      depth.set(target, Math.max(depth.get(target) ?? 0, nextDepth))
      lastDepth = Math.max(lastDepth, nextDepth)
      if (remaining === 0) ready.push(target)
    }
  }
  if (ready.length !== e.nodes.length)
    return missing(
      "Sankey links contain a cycle. Remove cycles or choose a graph visual.",
    )
  const { colors, formats } = ctx
  const format = e.valueName ? formats[e.valueName] : undefined
  return {
    option: {
      tooltip: flowTooltip(e, format, true),
      series: [
        {
          type: "sankey",
          left: 8,
          right: 8,
          top: 8,
          bottom: 8,
          nodeGap: 10,
          nodeWidth: 12,
          emphasis: { focus: "adjacency" },
          label: { color: colors.contentPrimary, fontSize: 11 },
          lineStyle: { color: "gradient", opacity: 0.35, curveness: 0.5 },
          itemStyle: { borderWidth: 0 },
          levels: [{ depth: lastDepth, label: { position: "left" } }],
          data: e.nodes,
          links: e.links,
        },
      ],
    },
    drawn: { nodes: e.nodes.length, links: e.links.length },
    problems: [],
  }
}

export const chordOption = (ctx: VisualContext): VisualBuild => {
  const e = edges(ctx)
  if (typeof e === "string" || "message" in e) return missing(e)
  const { colors, formats } = ctx
  const format = e.valueName ? formats[e.valueName] : undefined
  return {
    option: {
      tooltip: flowTooltip(e, format, false),
      series: [
        {
          type: "chord",
          radius: ["78%", "84%"],
          clockwise: false,
          label: { show: true, color: colors.contentPrimary, fontSize: 11 },
          lineStyle: { color: "gradient", opacity: 0.4 },
          emphasis: { focus: "adjacency" },
          data: e.nodes,
          links: e.links,
        },
      ],
    } as EChartsOption,
    drawn: { nodes: e.nodes.length, links: e.links.length },
    problems: [],
  }
}

// ── Map ──────────────────────────────────────────────────────────────────

export const mapOption = ({
  visual,
  statements,
  colors,
  formats,
}: VisualContext): VisualBuild => {
  const rows = statements[visual.source ?? 0]
  if (!rows || rows.rows.length === 0)
    return missing("The query returned no rows.")
  const c = visualColumnsOf(visual, rows.columns)
  const latIdx = columnIndex(rows, c.lat)
  const lonIdx = columnIndex(rows, c.lon)
  const valueIdx = columnIndex(rows, c.value)
  const labelIdx = columnIndex(rows, c.label)
  const format =
    valueIdx >= 0 ? formats[rows.columns[valueIdx].name] : undefined
  const geo = {
    map: "world",
    roam: true,
    emphasis: {
      label: { show: false },
    },
    label: { show: false },
  }
  if (mapModeOf(visual, c) === "points") {
    const pointColor = seriesHue(
      colors,
      visual.pointColor,
      paletteColor(colors, "pink"),
    )
    const err =
      need(rows, latIdx, "Latitude", c.lat) ??
      need(rows, lonIdx, "Longitude", c.lon)
    if (err) return missing(err)

    const points = rows.rows.flatMap((row, index) => {
      const lat = toNumber(row[latIdx])
      const lon = toNumber(row[lonIdx])
      if (lat === null || lon === null) return []
      // A missing measurement still draws, with a hollow point.
      const value = valueIdx >= 0 ? toNumber(row[valueIdx]) : null
      return [{ row, index, lat, lon, value }]
    })
    if (points.length === 0) return missing("No rows have valid coordinates.")
    const skipped = rows.rows.length - points.length
    // Sizes scale with magnitude, so the scale is the largest magnitude: a
    // negative value must not be measured against a positive (or no) maximum.
    const max = points.reduce(
      (m, { value }) => (value === null ? m : Math.max(m, Math.abs(value))),
      1e-9,
    )
    return {
      option: {
        backgroundColor: colors.chartMapWater,
        tooltip: {
          formatter: (p: unknown) => {
            const { name, value, data } = p as {
              name: string
              value: number[]
              data?: unknown
            }
            const title =
              name ||
              `${displayReading(data, value[1], 1)}, ${displayReading(data, value[0], 2)}`
            return valueIdx >= 0
              ? `${escapeHtml(title)}<br/>${escapeHtml(formatReading(data, value[2], format, 0))}`
              : escapeHtml(title)
          },
        },
        geo,
        series: [
          {
            type: "effectScatter",
            coordinateSystem: "geo",
            showEffectOn: "emphasis",
            rippleEffect: { scale: 2.5, brushType: "stroke" },
            itemStyle: { color: pointColor },
            symbolSize:
              valueIdx < 0
                ? 10
                : (v: (number | null)[]) =>
                    v[2] === null
                      ? 6
                      : 6 + 18 * Math.sqrt(Math.abs(v[2]) / max),
            data: points.map(({ row, index, lat, lon, value }) => ({
              name: labelIdx >= 0 ? toLabel(row[labelIdx]) : "",
              ...markReadings([
                value === null
                  ? undefined
                  : exactReading(row[valueIdx], rows.columns[valueIdx]?.type),
                exactReading(row[latIdx], rows.columns[latIdx]?.type),
                exactReading(row[lonIdx], rows.columns[lonIdx]?.type),
              ]),
              // A point is drawn from its row, named by its label column;
              // without one an unbound click selects nothing.
              pick: pickOf(visual.source ?? 0, [index], labelIdx),
              value: valueIdx < 0 ? [lon, lat] : [lon, lat, value],
              ...(valueIdx >= 0 && value === null
                ? {
                    itemStyle: {
                      color: "transparent",
                      borderColor: pointColor,
                      borderWidth: 1.5,
                    },
                  }
                : {}),
            })),
          },
        ],
      },
      drawn: { points: points.length },
      problems: skipped
        ? [
            {
              message: `Rows without valid coordinates were skipped (${skipped}).`,
              severity: "warning",
            },
          ]
        : [],
    }
  }
  const regionIdx = columnIndex(rows, c.region)
  const err =
    need(rows, regionIdx, "Country", c.region) ??
    need(rows, valueIdx, "Color by", c.value)
  if (err) return missing(err)
  const matches = matchCountryValues(rows.rows, regionIdx)
  if (!matches.matched)
    return missing(
      `No countries matched “${rows.columns[regionIdx].name}”. ${COUNTRY_FORMAT}`,
    )
  // ECharts sums rows for a region. Resolve aliases first so the scale and
  // interactions use exactly the same country totals as the drawing.
  const regions = new Map<
    string,
    { value: number | null; exact?: Decimal; rowIndices: number[] }
  >()
  const exact = hasExactReadings(rows.columns[valueIdx].type)
  rows.rows.forEach((row, index) => {
    const name = matches.byValue.get(row[regionIdx])
    if (!name) return
    const value = toNumber(row[valueIdx])
    const region = regions.get(name)
    if (region) {
      if (value !== null) {
        region.value = (region.value ?? 0) + value
        if (exact) region.exact = addReading(region.exact, row[valueIdx])
      }
      region.rowIndices.push(index)
    } else {
      regions.set(name, {
        value,
        ...(exact &&
          value !== null && { exact: addReading(undefined, row[valueIdx]) }),
        rowIndices: [index],
      })
    }
  })
  const data = Array.from(regions, ([name, { value, exact, rowIndices }]) => ({
    name,
    value,
    ...markReadings(exactText(exact)),
    pick: pickOf(visual.source ?? 0, rowIndices, regionIdx),
  }))
  // The colour scale spans the real values: a NULL region is not a 0.
  const known = data.flatMap((d) => (d.value === null ? [] : [d.value]))
  const values = known.length > 0 ? known : [0]
  const extent = exact
    ? readingExtent(data, (mark) => displayReading(mark, mark.value))
    : undefined
  const formatRegion = (v: unknown) =>
    formatValue(Number.isNaN(v) ? null : v, format)
  return {
    option: {
      backgroundColor: colors.chartMapWater,
      tooltip: {
        trigger: "item",
        // The map series aggregates NULL and absent regions to NaN.
        valueFormatter: formatRegion,
        ...(exact && {
          formatter: (p: unknown) => {
            const { name, marker, value, data } = p as {
              name: string
              marker?: string
              value: unknown
              data?: unknown
            }
            const reading = displayReading(data, value)
            return `${marker ?? ""}${escapeHtml(name)}<b style="margin-left: 1em">${escapeHtml(formatRegion(reading))}</b>`
          },
        }),
      },
      visualMap: {
        min: minOf(values),
        max: maxOf(values),
        left: 8,
        bottom: 8,
        itemHeight: 90,
        calculable: false,
        textStyle: { color: colors.contentSecondary, fontSize: 11 },
        formatter: (v: unknown) => formatValue(v, format),
        ...(extent && { text: formatReadingExtent(extent, format) }),
        // The lowest value is tinted: plain surface is how a country with
        // no data (or a NULL value) is drawn.
        inRange: {
          color: colorRamp("countries", colors, visual.colorScale),
        },
      },
      series: [
        {
          type: "map",
          ...geo,
          data,
        },
      ] as EChartsOption["series"],
    },
    drawn: { regions: regions.size },
    problems: matches.unmatched.length
      ? [{ message: countryMatchMessage(matches), severity: "warning" }]
      : [],
  }
}

// ── Liquidity heatmap and volume profile ─────────────────────────────────

const HEAT_CELLS = "qdbHeatCells"

const heatCellsRenderItem: CustomSeriesRenderItem = (params, api) => {
  const payload =
    (params as unknown as { itemPayload?: { dt?: number; dp?: number } })
      .itemPayload ?? {}
  const t = api.value(0) as number
  const p = api.value(1) as number
  const a = api.coord([t, p])
  const b = api.coord([t + (payload.dt ?? 0), p + (payload.dp ?? 0)])
  return {
    type: "rect",
    shape: {
      x: a[0],
      y: b[1],
      width: Math.max(b[0] - a[0], 1),
      height: Math.max(a[1] - b[1], 1),
    },
    style: { fill: api.visual("color") as string },
  }
}

echarts.registerCustomSeries(HEAT_CELLS, heatCellsRenderItem)

// The exact sum of a row's volume columns; null when none is reported.
const exactTotalOf = (
  row: StatementRows["rows"][number],
  indices: number[],
): Decimal | null => {
  const values = indices.flatMap((i) => {
    const value = i >= 0 ? asNumeric(row[i] as CellValue) : null
    return value === null ? [] : [value]
  })
  return values.length === 0 ? null : sumOf(values)
}

// The index of the largest total (the first of equals), -1 with none.
const busiestIndex = (totals: (Decimal | null)[]): number => {
  let best = -1
  totals.forEach((total, i) => {
    if (total === null) return
    const current = best < 0 ? null : totals[best]
    if (current === null || compareValues(total, current) > 0) best = i
  })
  return best
}

const smallestStep = (values: number[]): number => {
  const sorted = [...new Set(values)].sort((a, b) => a - b)
  let step = Infinity
  for (let i = 1; i < sorted.length; i++)
    step = Math.min(step, sorted[i] - sorted[i - 1])
  return Number.isFinite(step) && step > 0 ? step : 1
}

export const liquidityHeatmapOption = ({
  visual,
  statements,
  colors,
  formats,
}: VisualContext): VisualBuild => {
  const rows = statements[visual.source ?? 0]
  if (!rows || rows.rows.length === 0)
    return missing("The query returned no rows.")
  const c = visualColumnsOf(visual, rows.columns)
  const timeIdx = columnIndex(rows, c.time)
  const priceIdx = columnIndex(rows, c.price)
  const valueIdx = columnIndex(rows, c.value)
  const err =
    need(rows, timeIdx, "time", c.time) ??
    need(rows, priceIdx, "price", c.price) ??
    need(rows, valueIdx, "value", c.value)
  if (err) return missing(err)
  const cells = rows.rows.flatMap((row, index) => {
    const time = toTime(row[timeIdx])
    const price = toNumber(row[priceIdx])
    const size = toNumber(row[valueIdx])
    if (time === null || price === null || size === null) return []
    const value: [number, number, number] = [time, price, size]
    return [{ value, index }]
  })
  if (cells.length === 0)
    return missing("No drawable liquidity measurements were returned.")
  const dt = smallestStep(cells.map(({ value }) => value[0]))
  const dp = smallestStep(cells.map(({ value }) => value[1]))
  const values = cells.map(({ value }) => value[2])
  const priceFormat = formats[rows.columns[priceIdx].name] ?? {
    kind: "number" as const,
  }
  const valueFormat = formats[rows.columns[valueIdx].name]
  // The click uses the underlying timestamp even though the mark uses milliseconds.
  const seriesData = cells.map(({ value, index }) => ({
    value,
    ...markReadings(
      [priceIdx, valueIdx].map((i) =>
        exactReading(rows.rows[index][i], rows.columns[i]?.type),
      ),
    ),
    pick: pickOf(visual.source ?? 0, [index], timeIdx),
  }))
  const series: unknown[] = [
    {
      type: "custom",
      name: rows.columns[valueIdx].name,
      renderItem: HEAT_CELLS,
      itemPayload: { dt, dp },
      encode: { x: 0, y: 1 },
      data: seriesData,
      progressive: 0,
    },
  ]
  const lineIdx = columnIndex(rows, c.line)
  if (lineIdx >= 0) {
    const byTime = new Map<
      number,
      { value: [number, number]; pick: MarkPick } & MarkReadings
    >()
    rows.rows.forEach((row, i) => {
      const t = toTime(row[timeIdx])
      const price = toNumber(row[lineIdx])
      const exact = exactReading(row[lineIdx], rows.columns[lineIdx]?.type)
      if (t !== null && price !== null)
        byTime.set(t, {
          value: [t, price],
          ...markReadings([exact]),
          pick: pickOf(visual.source ?? 0, [i], timeIdx),
        })
    })
    if (byTime.size) {
      series.push({
        type: "line",
        name: rows.columns[lineIdx].name,
        showSymbol: false,
        z: 5,
        // A surface halo keeps the line readable over the brightest cells.
        lineStyle: {
          color: colors.contentPrimary,
          width: 1.5,
          shadowColor: colors.surfaceInset,
          shadowBlur: 4,
        },
        itemStyle: { color: colors.contentPrimary },
        // A point of the line is drawn from its row's time.
        data: Array.from(byTime.values()).sort(
          (a, b) => a.value[0] - b.value[0],
        ),
      })
    }
  }
  const legendFormat = valueFormat ?? { compact: true }
  const extent = hasExactReadings(rows.columns[valueIdx].type)
    ? readingExtent(seriesData, (mark) =>
        displayReading(mark, mark.value[2], 1),
      )
    : undefined
  return {
    option: {
      useUTC: true,
      tooltip: {
        trigger: "item",
        formatter: (p: unknown) => {
          const { value: v, data } = p as { value: number[]; data?: unknown }
          return `${escapeHtml(formatReading(data, v[1], priceFormat, 0))}<br/>${escapeHtml(formatReading(data, v[2], valueFormat, 1))}`
        },
      },
      grid: { left: 12, right: 72, top: 12, bottom: 32, containLabel: true },
      xAxis: { type: "time" },
      yAxis: {
        type: "value",
        scale: true,
        axisLabel: { formatter: (v: number) => formatValue(v, priceFormat) },
      },
      visualMap: {
        type: "continuous",
        seriesIndex: 0,
        dimension: 2,
        min: minOf(values),
        max: maxOf(values),
        right: 4,
        top: "middle",
        itemHeight: 120,
        calculable: false,
        textStyle: { color: colors.contentSecondary, fontSize: 10 },
        formatter: (v: unknown) => formatValue(v, legendFormat),
        ...(extent && { text: formatReadingExtent(extent, legendFormat) }),
        inRange: {
          color: colorRamp("liquidityHeatmap", colors, visual.colorScale),
        },
      },
      series: series as EChartsOption["series"],
    },
    drawn: { cells: cells.length, timeStep: dt, priceStep: dp },
    problems: [],
  }
}

export const volumeProfileOption = ({
  visual,
  statements,
  colors,
  formats,
}: VisualContext): VisualBuild => {
  const rows = statements[visual.source ?? 0]
  if (!rows || rows.rows.length === 0)
    return missing("The query returned no rows.")
  const c = visualColumnsOf(visual, rows.columns)
  const priceIdx = columnIndex(rows, c.price)
  const volumeIndex = columnIndex(rows, c.value)
  const splitIndex = columnIndex(rows, c.group)
  const err =
    need(rows, priceIdx, "Price", c.price) ??
    need(rows, volumeIndex, "Volume", c.value) ??
    (c.group ? need(rows, splitIndex, "Split by", c.group) : null)
  if (err) return missing(err)
  if (
    visual.priceInterval !== undefined &&
    !(Number.isFinite(visual.priceInterval) && visual.priceInterval > 0)
  )
    return missing("Price interval must be greater than zero.", true)
  const interval =
    visual.priceInterval === undefined
      ? undefined
      : toDecimal(visual.priceInterval)
  const { levels, groups } = volumeLevels(
    rows,
    priceIdx,
    volumeIndex,
    splitIndex,
    interval,
  )
  if (!levels.length) return missing("No numeric prices to plot.")
  const priceFormat = formats[rows.columns[priceIdx].name] ?? {
    kind: "number" as const,
  }
  const volumeFormat = formats[rows.columns[volumeIndex].name]
  const priceRanges = levels.map(({ labelValue, lower }) => ({
    lower: labelValue,
    upper: interval ? exactText(sumOf([lower, interval])) : undefined,
  }))
  const priceLabel = (
    { lower, upper }: (typeof priceRanges)[number],
    format?: ColumnFormat,
  ) => {
    const start = formatValue(lower, format)
    if (upper === undefined) return start
    const end = formatValue(upper, format)
    return start === end ? `${lower}–${upper}` : `${start}–${end}`
  }
  const prices = priceRanges.map((range) => priceLabel(range, priceFormat))
  const poc = busiestIndex(levels.map((level) => level.total))
  const pointOfControl =
    hasExactReadings(rows.columns[priceIdx].type) && poc >= 0
      ? priceLabel(priceRanges[poc])
      : (prices[poc] ?? "")
  type BarItem = MarkReadings & {
    value: number | null | [number | null, number]
    pick: MarkPick
  }
  const dataByGroup = new Map(groups.map((group) => [group, [] as BarItem[]]))
  levels.forEach((level, index) => {
    for (const [group, segment] of level.segments) {
      const exactVolume =
        segment.volume === null ? null : comparableText(segment.volume)
      const value = exactVolume === null ? null : Number(exactVolume)
      dataByGroup.get(group)!.push({
        value: splitIndex >= 0 ? [value, index] : value,
        ...markReadings(
          exactVolume === null ? undefined : trimReadingFraction(exactVolume),
        ),
        pick: pickOf(visual.source ?? 0, segment.rows, priceIdx),
      })
    }
  })
  const tones = palette(colors)
  const source = visual.source ?? 0
  const pins =
    splitIndex >= 0
      ? visualCategoryHues(visual.categoryColors, {
          source,
          column: rows.columns[splitIndex].name,
        })
      : undefined
  const barHue = visual.barColors?.find(
    (entry) => entry.source === source,
  )?.color
  const bars = groups.map((group, index) => {
    const data = dataByGroup.get(group)!
    return {
      type: "bar" as const,
      name: pins ? volumeGroupName(group) : rows.columns[volumeIndex].name,
      ...(groups.length > 1 && { stack: "volume" }),
      ...(splitIndex >= 0 && { encode: { x: 0, y: 1, tooltip: [0] } }),
      tooltip: {
        // ECharts supplies the raw index within this series, even for sparse stacks.
        valueFormatter: (_value: unknown, dataIndex: number) => {
          const mark = data[dataIndex]
          return mark?.readings
            ? formatReading(mark, null, volumeFormat ?? { kind: "number" })
            : "-"
        },
      },
      itemStyle: {
        color: seriesHue(
          colors,
          pins
            ? (pins.get(group) ?? (group === null ? pins.get("") : undefined))
            : barHue,
          tones[index % tones.length],
        ),
      },
      barCategoryGap: "12%",
      data,
    }
  })
  const series: EChartsOption["series"] = [...bars]
  // The point of control reflects all groups, including hidden ones.
  if (poc >= 0)
    series.push({
      id: "volume-profile-point-of-control",
      name: "",
      type: "line",
      data: [],
      markLine: {
        symbol: "none",
        tooltip: {
          trigger: "item",
          formatter: "Point of control · Highest total volume",
        },
        lineStyle: { color: colors.statusWarning, type: "dashed" },
        label: {
          formatter: "Point of control",
          color: colors.statusWarning,
          position: "insideEndTop",
        },
        data: [{ yAxis: poc }],
      },
    })
  return {
    option: {
      tooltip: { trigger: "axis", axisPointer: { type: "shadow" } },
      legend: { bottom: 0, data: bars.map(({ name }) => name) },
      grid: { left: 12, right: 44, top: 8, bottom: 32, containLabel: true },
      xAxis: {
        type: "value",
        splitNumber: 3,
        axisLabel: {
          hideOverlap: true,
          formatter: (v: number) =>
            formatValue(v, volumeFormat ?? { compact: true }),
        },
      },
      yAxis: {
        type: "category",
        data: prices,
        inverse: true,
        axisTick: { show: false },
        axisLabel: {
          formatter: (v: string, i: number) => (i === poc ? `{poc|${v}}` : v),
          rich: { poc: { color: colors.statusWarning, fontWeight: "bold" } },
        },
      },
      series,
    },
    drawn: { levels: levels.length, pointOfControl },
    problems: [],
  }
}

// ── Footprint ─────────────────────────────────────────────────────────────

// The candle occupies the gutter between the sell and buy columns.
const FOOTPRINT_CANDLE = "qdbFootprintCandle"

const footprintCandleRenderItem: CustomSeriesRenderItem = (params, api) => {
  const payload =
    (
      params as unknown as {
        itemPayload?: { dt?: number; up?: string; down?: string }
      }
    ).itemPayload ?? {}
  const t = api.value(0) as number
  const open = api.value(1) as number
  const high = api.value(2) as number
  const low = api.value(3) as number
  const close = api.value(4) as number
  const left = api.coord([t, open])[0]
  const width = api.coord([t + (payload.dt ?? 0), open])[0] - left
  const x = left + width / 2
  const body = Math.min(width * 0.12, 10)
  const yOpen = api.coord([t, open])[1]
  const yClose = api.coord([t, close])[1]
  const color = (close >= open ? payload.up : payload.down) ?? "currentColor"
  return {
    type: "group",
    children: [
      {
        type: "line",
        shape: {
          x1: x,
          y1: api.coord([t, high])[1],
          x2: x,
          y2: api.coord([t, low])[1],
        },
        style: { stroke: color, lineWidth: 1 },
      },
      {
        type: "rect",
        shape: {
          x: x - body / 2,
          y: Math.min(yOpen, yClose),
          width: body,
          height: Math.max(Math.abs(yOpen - yClose), 1),
        },
        style: { fill: color },
      },
    ],
  }
}

echarts.registerCustomSeries(FOOTPRINT_CANDLE, footprintCandleRenderItem)

// The bar a footprint level belongs to, as text for its tooltip.
const timeText = (value: unknown): string =>
  typeof value === "string"
    ? value.replace("T", " ").replace(/(:\d{2})(\.\d+)?Z$/, "$1")
    : toLabel(value)

export const footprintOption = ({
  visual,
  statements,
  colors,
  formats,
}: VisualContext): VisualBuild => {
  const rows = statements[visual.source ?? 0]
  if (!rows || rows.rows.length === 0)
    return missing("The query returned no rows.")
  const c = visualColumnsOf(visual, rows.columns)
  const timeIdx = columnIndex(rows, c.time)
  const priceIdx = columnIndex(rows, c.price)
  const trades = visual.footprintTrades
  const buyIdx = columnIndex(rows, trades ? c.value : c.buy)
  const sellIdx = trades ? buyIdx : columnIndex(rows, c.sell)
  const sideIdx = columnIndex(rows, c.group)
  const err =
    need(rows, timeIdx, "time", c.time) ??
    need(rows, priceIdx, "price", c.price) ??
    (trades
      ? (need(rows, buyIdx, "quantity", c.value) ??
        need(rows, sideIdx, "side", c.group))
      : (need(rows, buyIdx, "buy", c.buy) ??
        need(rows, sellIdx, "sell", c.sell)))
  if (err) return missing(err)
  const tradeProblem = trades && footprintTradeProblem(trades)
  if (tradeProblem) return missing(tradeProblem, true)
  let levels: FootprintLevel[]
  let candles: number[][]
  let preciseOrigin: bigint | undefined
  let exactBarTimes: (bigint | null)[] | undefined
  const interval = trades ? visual.priceInterval : undefined
  if (trades) {
    if (interval !== undefined && !(Number.isFinite(interval) && interval > 0))
      return missing("Price interval must be greater than zero.", true)
    const built = aggregateFootprintTrades(
      rows,
      { time: timeIdx, price: priceIdx, quantity: buyIdx, side: sideIdx },
      trades,
      interval,
    )
    if ("error" in built) return missing(built.error)
    levels = built.levels
    candles = built.candles
  } else {
    const barTimes = rows.rows.map((row) => stateTime(row[timeIdx]))
    let earliest: bigint | undefined
    let hasSubmillisecondBars = false
    for (const time of barTimes) {
      if (time === null) continue
      if (earliest === undefined || time < earliest) earliest = time
      if (time % BigInt(1_000_000) !== BigInt(0)) hasSubmillisecondBars = true
    }
    if (hasSubmillisecondBars) {
      preciseOrigin = earliest
      exactBarTimes = barTimes
    }

    // When fractional milliseconds are present, use offsets to retain them
    // through both the grouping and ECharts' numeric coordinate calculations.
    const timeAt = (row: unknown[], index: number): number | null => {
      if (preciseOrigin === undefined) return toTime(row[timeIdx])
      const time = barTimes[index]
      return time === null ? null : milliseconds(time - preciseOrigin)
    }
    levels = rows.rows.flatMap((row, index) => {
      const time = timeAt(row, index)
      const price = toNumber(row[priceIdx])
      const buy = toNumber(row[buyIdx])
      const sell = toNumber(row[sellIdx])
      if (time === null || price === null || (buy === null && sell === null))
        return []
      return [
        {
          time,
          price,
          priceText: exactReading(row[priceIdx], rows.columns[priceIdx]?.type),
          buy,
          sell,
          buyText: row[buyIdx],
          sellText: row[sellIdx],
          total: exactTotalOf(row, [buyIdx, sellIdx]),
          indices: [index],
        },
      ]
    })
    // Preserve candles explicitly mapped in older price-level configurations.
    const ohlc = CANDLE_ROLES.map((role) => columnIndex(rows, c[role]))
    const candleByTime = new Map<number | bigint, number[]>()
    if (new Set(ohlc).size === 4 && !ohlc.includes(-1)) {
      for (const [index, row] of rows.rows.entries()) {
        const time = timeAt(row, index)
        const values = ohlc.map((i) => toNumber(row[i]))
        if (time !== null && values.every((v): v is number => v !== null))
          candleByTime.set(exactBarTimes?.[index] ?? time, [time, ...values])
      }
    }
    candles = [...candleByTime.values()]
  }
  candles.sort((a, b) => a[0] - b[0])
  if (levels.length === 0)
    return missing("No drawable footprint levels were returned.")

  // A bar's point of control: its level with the most volume, on exact
  // totals.
  const levelsOf = new Map<number | bigint, number[]>()
  levels.forEach((level, i) => {
    const time = exactBarTimes?.[level.indices[0]] ?? level.time
    const bar = levelsOf.get(time)
    if (bar) bar.push(i)
    else levelsOf.set(time, [i])
  })
  const pocs = new Set<number>()
  for (const bar of levelsOf.values()) {
    const best = busiestIndex(bar.map((i) => levels[i].total))
    if (best >= 0) pocs.add(bar[best])
  }
  const times = [...levelsOf.values()].map(([index]) => levels[index].time)
  const origin = preciseOrigin
  const minTime = minOf(times)
  const maxTime = maxOf(times)
  const prices = levels.map((l) => l.price)
  // One bar or one level has no spacing to read: a minute, a price unit.
  const dt = trades
    ? (trades.barSeconds ?? 300) * 1000
    : times.length > 1
      ? smallestStep(times)
      : 60_000
  const step = interval ?? (new Set(prices).size > 1 ? smallestStep(prices) : 1)
  const priceName = rows.columns[priceIdx].name
  const priceFormat = formats[priceName] ?? { kind: "number" as const }
  const buyFormat = formats[rows.columns[buyIdx].name]
  const sellFormat = formats[rows.columns[sellIdx].name]
  const tip = (level: (typeof levels)[number]) => {
    const price = level.priceText ?? level.price
    const time = exactBarTimes?.[level.indices[0]]
    const upper =
      interval &&
      (level.priceText === undefined
        ? level.price + interval
        : exactText(addReading(addReading(undefined, price), interval)))
    return [
      time != null
        ? stateClock(time, true)
        : timeText(
            trades
              ? new Date(level.time).toISOString()
              : rows.rows[level.indices[0]][timeIdx],
          ),
      interval
        ? `${formatValue(price, priceFormat)} ≤ price < ${formatValue(upper, priceFormat)}`
        : formatValue(price, priceFormat),
      `${trades ? "Sell" : rows.columns[sellIdx].name} ${formatValue(level.sellText, sellFormat)} · ${trades ? "Buy" : rows.columns[buyIdx].name} ${formatValue(level.buyText, buyFormat)}`,
    ]
      .map(escapeHtml)
      .join("<br/>")
  }

  const cells = {
    type: "custom",
    name: "footprint",
    renderItem: "footprint",
    encode: { x: 0, y: 1 },
    itemStyle: { color: withAlpha(colors.contentMuted, 0.18) },
    itemPayload: {
      dt,
      step,
      sell: 2,
      buy: 3,
      poc: 4,
      ...((trades ||
        hasExactReadings(rows.columns[buyIdx]?.type) ||
        hasExactReadings(rows.columns[sellIdx]?.type)) && {
        readings: levels.map(({ sellText, buyText }) => [
          typeof sellText === "string" ? sellText : undefined,
          typeof buyText === "string" ? buyText : undefined,
        ]),
      }),
      hasCandle: candles.length > 0,
      centerPrice: interval === undefined,
      maxVolume: levels.reduce(
        (max, l) => Math.max(max, l.sell ?? 0, l.buy ?? 0),
        0,
      ),
      color: colors.chartUp,
      color0: colors.chartDown,
      label: { color: colors.contentPrimary },
    },
    // A level is drawn from its row's price.
    data: levels.map((level, i) => ({
      value: [
        level.time,
        level.price,
        level.sell,
        level.buy,
        pocs.has(i) ? 1 : 0,
      ],
      tip: tip(level),
      pick: pickOf(visual.source ?? 0, level.indices, priceIdx),
    })),
    progressive: 0,
  }
  const lows = [
    minOf(prices) - (interval ? 0 : step / 2),
    ...candles.map((candle) => candle[3]),
  ]
  const highs = [
    maxOf(prices) + (interval ?? step / 2),
    ...candles.map((candle) => candle[2]),
  ]
  const series: unknown[] = [cells]
  if (candles.length > 0)
    series.push({
      type: "custom",
      name: "candle",
      renderItem: FOOTPRINT_CANDLE,
      encode: { x: 0, y: [1, 2, 3, 4] },
      itemPayload: { dt, up: colors.chartUp, down: colors.chartDown },
      silent: true,
      tooltip: { show: false },
      data: candles,
    })
  return {
    option: {
      useUTC: true,
      tooltip: {
        trigger: "item",
        formatter: (p: unknown) =>
          (p as { data?: { tip?: string } }).data?.tip ?? "",
      },
      grid: { left: 12, right: 16, top: 12, bottom: 28, containLabel: true },
      xAxis:
        origin === undefined
          ? { type: "time", min: minTime, max: maxTime + dt }
          : withTimeCoordinates(
              {
                type: "value",
                min: minTime,
                max: maxTime + dt,
                axisLabel: {
                  formatter: (value: number) =>
                    stateClock(
                      origin + BigInt(Math.round(value * 1_000_000)),
                      maxTime - minTime >= 86_400_000,
                    ),
                },
              },
              (value) => {
                const time = stateTime(value)
                return time === null ? undefined : milliseconds(time - origin)
              },
            ),
      yAxis: {
        type: "value",
        min: minOf(lows),
        max: maxOf(highs),
        axisLabel: { formatter: (v: number) => formatValue(v, priceFormat) },
      },
      series: series as EChartsOption["series"],
    },
    drawn: {
      bars: times.length,
      levels: levels.length,
      priceStep: step,
      candles: candles.length,
    },
    problems: [],
  }
}
