import { parseReference } from "./chartReferences"
import type { ColumnDefinition } from "../../../../utils/questdb/types"
import {
  classifyColumn,
  groupColumns,
  MAX_DEFAULT_SERIES,
} from "./inferChartConfig"
import isEqual from "lodash.isequal"
import type {
  CellInteractions,
  NotebookCell,
  DeclareEntry,
} from "../../../../store/notebook"
import type { ColumnFormats } from "../../../../utils/formats/columnFormat"
import {
  chartAxisBoundsProblem,
  footprintMappingProblem,
  orderBookSidesProblem,
  stateMappingProblem,
  supportsVisualClick,
  type ChartConfig,
  type QueryChart,
  type VisualConfig,
} from "./chartTypes"
import {
  MAX_OPTION_DEPTH,
  MAX_OPTION_NODES,
  copyPlainOption,
} from "../../../../store/notebookFormat"
import { formatsToSave } from "../CellFormats/formatSummary"
import type { VariableSlot } from "../interactions/InteractionsEditor"
import { interactionsToSave } from "../interactions/interactionsToSave"
import { isGuideOnly, type QueryTab } from "../DrawCanvas/drawCanvasUtils"
import { withoutUnofferedOptions } from "./chartOptions"

// What the chart settings drawer edits: everything a draw cell shows, saved in
// one update. A draw cell is drawn as one of three kinds: a preset chart, a
// component (a visual), or a custom ECharts option. The preset settings stay
// in the config whichever kind is drawn, so switching back restores them.

export type DrawKind = "chart" | "component" | "custom"

/** The saved settings of a draw cell. */
export type DrawSettings = {
  chartConfig: ChartConfig
  formats?: ColumnFormats
  interactions?: CellInteractions
}

/** The drawer's working copy: every kind's settings, until save. */
export type DrawDraft = {
  kind: DrawKind
  // The preset chart, without `visual` or `custom`. Query defaults are
  // filled in for editing; a null X keeps the shared axis automatic.
  chart: ChartConfig
  // Whether the user changed the preset chart. A component or custom cell
  // whose preset was not touched keeps its saved preset (often none), so
  // inferred defaults are not frozen into it.
  guidesEdited?: boolean
  chartEdited: boolean
  // A type selection previews a preset. Its fields have to be edited to
  // replace a dormant preset when saving another kind.
  presetFieldsEdited?: true
  // A Pie conversion waiting for an explicit numeric value in this query.
  pendingPieIndex?: number
  rangeKind?: "numeric" | "temporal"
  savedChart: ChartConfig
  // The effective chart before editing, including inferred settings.
  initialChart: ChartConfig
  // Saved query mappings with the edits made during this session.
  authoredQueries: ChartConfig["queries"]
  visual: VisualConfig | null
  // The custom option as the user types it, so it can be invalid JSON while
  // they edit.
  customJson: string
  formats?: ColumnFormats
  interactions?: CellInteractions
  // Variables the Interactions section creates, by the slot using them.
  created: Partial<Record<VariableSlot, DeclareEntry>>
}

const customExample = (columns: ColumnDefinition[]) => {
  const groups = groupColumns(columns)
  const x =
    groups.temporal.length === 1
      ? groups.temporal[0]
      : groups.categorical.length === 1
        ? groups.categorical[0]
        : undefined
  const measures = groups.numeric.map((column) => column.name)
  if (measures.length > MAX_DEFAULT_SERIES) measures.sort()
  return JSON.stringify(
    {
      xAxis: {
        type: x && classifyColumn(x) === "temporal" ? "time" : "category",
      },
      yAxis: { type: "value" },
      series: x
        ? measures.slice(0, MAX_DEFAULT_SERIES).map((y) => ({
            type: "line",
            datasetId: "q0",
            encode: { x: x.name, y },
          }))
        : [],
    },
    null,
    2,
  )
}

const NO_CHART: ChartConfig = { xColumn: null, queries: [] }

/** A cell's draw settings, as the drawer edits them. */
export const drawSettingsOf = (
  cell: Pick<NotebookCell, "chartConfig" | "formats" | "interactions">,
): DrawSettings => ({
  chartConfig: cell.chartConfig ?? NO_CHART,
  ...(cell.formats ? { formats: cell.formats } : {}),
  ...(cell.interactions ? { interactions: cell.interactions } : {}),
})

/** The same saved settings: each field the same object as before. */
export const sameDrawSettings = (
  a: DrawSettings | undefined,
  b: DrawSettings | undefined,
): boolean =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    a.chartConfig === b.chartConfig &&
    a.formats === b.formats &&
    a.interactions === b.interactions)

export const kindOf = (config: ChartConfig | undefined): DrawKind =>
  config?.visual ? "component" : config?.custom ? "custom" : "chart"

const presetOnly = (config: ChartConfig): ChartConfig => {
  const chart = { ...config }
  delete chart.visual
  delete chart.custom
  return chart
}

/**
 * The draft for a cell. `effective` is the preset chart the cell resolves to
 * (with inferred defaults filled in); `saved` carries the visual and custom
 * option.
 */
export const draftOf = (
  saved: DrawSettings,
  effective: ChartConfig,
  columns: ColumnDefinition[] = [],
): DrawDraft => {
  const custom = saved.chartConfig.custom
  const chart = presetOnly(effective)
  // The displayed axis is not a choice until the user selects a column.
  chart.xColumn = saved.chartConfig.xColumn ?? null
  return {
    kind: kindOf(saved.chartConfig),
    chart,
    initialChart: chart,
    chartEdited: false,
    savedChart: presetOnly(saved.chartConfig),
    authoredQueries: saved.chartConfig.queries,
    visual: saved.chartConfig.visual ?? null,
    customJson: custom
      ? JSON.stringify(custom.option, null, 2)
      : customExample(columns),
    formats: saved.formats,
    interactions: saved.interactions,
    created: {},
  }
}

export type CustomParse =
  | { ok: true; option: Record<string, unknown> }
  | { ok: false; error: string }

export const parseCustomJson = (text: string): CustomParse => {
  if (text.trim() === "")
    return { ok: false, error: "Write an ECharts option as a JSON object." }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : "This is not valid JSON.",
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return { ok: false, error: "The option must be a JSON object: { … }." }
  // The limits every other way in (agent tools, import) applies.
  const plain = copyPlainOption(value)
  if (!plain)
    return {
      ok: false,
      error: `The option is too large or too deeply nested (at most ${MAX_OPTION_NODES.toLocaleString("en-US")} values, ${MAX_OPTION_DEPTH} levels).`,
    }
  return { ok: true, option: plain }
}

export type SaveResult =
  | { ok: true; settings: DrawSettings }
  | { ok: false; error: string }

/** Whether the current chart supports click bindings. */
export const supportsInteractions = (
  draft: Pick<DrawDraft, "kind" | "visual">,
): boolean =>
  draft.kind !== "component" || supportsVisualClick(draft.visual?.type)

const customJsonOf = (config: ChartConfig): string =>
  config.custom ? JSON.stringify(config.custom.option, null, 2) : ""

export type PresetQueryEdit = {
  index: number
  // Omitted when replacing the query, as with Reset query settings.
  patch?: Partial<QueryChart>
}

/** Keep the preview's projection separate from the authored query edits. */
export const editPreset = (
  draft: DrawDraft,
  chart: ChartConfig,
  edits: PresetQueryEdit[],
): DrawDraft => {
  const authoredQueries = [...draft.authoredQueries]
  for (const { index, patch } of edits) {
    const authored = authoredQueries[index]
    authoredQueries[index] =
      authored && patch
        ? { ...authored, ...patch }
        : (chart.queries[index] ?? null)
  }
  return { ...draft, chart, authoredQueries, chartEdited: true }
}

const authorQueries = ({ chart, authoredQueries }: DrawDraft) =>
  Array.from(
    { length: Math.max(chart.queries.length, authoredQueries.length) },
    (_, i) => authoredQueries[i] ?? null,
  )

/** An inferred source can supply guides without enabling its series. */
export const guideOnlyMask = (draft: DrawDraft, count: number): string => {
  const config = { ...draft.chart, queries: authorQueries(draft) }
  return Array.from({ length: count }, (_, i) =>
    isGuideOnly(config, i, count) ? "1" : "0",
  ).join("")
}

/** The settings controls and previews reflect guide-only suppression. */
export const queriesForControls = (
  queries: ChartConfig["queries"],
  guideOnly: string,
): ChartConfig["queries"] =>
  guideOnly.includes("1")
    ? queries.map((q, i) =>
        guideOnly[i] === "1" && q && q.enabled !== false
          ? { ...q, enabled: false }
          : q,
      )
    : queries

const editedPresetOf = (draft: DrawDraft, tabs: QueryTab[]): ChartConfig => {
  const { chart, initialChart, savedChart } = draft
  const guideOnly = guideOnlyMask(draft, chart.queries.length)
  const edited = withoutUnofferedOptions(
    { ...chart, queries: queriesForControls(chart.queries, guideOnly) },
    tabs,
  )
  const next = { ...savedChart, queries: authorQueries(draft) }
  if (chart.xColumn !== initialChart.xColumn) next.xColumn = chart.xColumn
  if (chart.fitXAxisToData !== initialChart.fitXAxisToData) {
    if (chart.fitXAxisToData) next.fitXAxisToData = true
    else delete next.fitXAxisToData
  }
  if (chart.leftAxis !== initialChart.leftAxis) next.leftAxis = chart.leftAxis
  if (chart.rightAxis !== initialChart.rightAxis)
    next.rightAxis = chart.rightAxis
  if (chart.singleQuery !== initialChart.singleQuery) {
    if (chart.singleQuery === undefined) delete next.singleQuery
    else next.singleQuery = chart.singleQuery
  }
  if (edited.horizontal !== initialChart.horizontal) {
    if (edited.horizontal) next.horizontal = true
    else delete next.horizontal
  }
  if (chart.references !== initialChart.references)
    next.references = chart.references
  return next
}

/**
 * The settings a save stores. Each section is the saved one, the same object,
 * unless the user changed it in the drawer; an edited section is rebuilt as
 * the drawer shows it and tidied. So a save never rewrites what the user left
 * alone from the current result, which may have no rows, or lack a column.
 *
 * The chart section saves the chosen kind only, with the preset kept for
 * switching back. Options the preset no longer offers after an edit (bars
 * lying down after a switch to lines) are not saved;
 * `tabs` are the current result's statements, which tell.
 */
export const settingsOf = (
  draft: DrawDraft,
  saved: DrawSettings,
  tabs: QueryTab[] = [],
): SaveResult => {
  const savedConfig = saved.chartConfig
  if (draft.kind === "chart") {
    const problem = chartAxisBoundsProblem(draft.chart, draft.initialChart)
    if (problem) {
      const label = draft.chart.horizontal
        ? problem.side === "left"
          ? "Bottom axis"
          : "Top axis"
        : problem.side === "left"
          ? "Left Y-axis"
          : "Right Y-axis"
      return { ok: false, error: `${label}. ${problem.message}` }
    }
  }
  let custom: Record<string, unknown> | undefined
  if (draft.kind === "component") {
    if (!draft.visual)
      return { ok: false, error: "Choose a component to draw." }
    const sidesError = orderBookSidesProblem(draft.visual.book)
    if (sidesError) return { ok: false, error: sidesError }
    const mappingError = stateMappingProblem(draft.visual.stateMappings)
    if (mappingError) return { ok: false, error: mappingError }
    const footprintError = footprintMappingProblem(draft.visual)
    if (footprintError) return { ok: false, error: footprintError }
    const { priceInterval } = draft.visual
    if (
      priceInterval !== undefined &&
      !(Number.isFinite(priceInterval) && priceInterval > 0)
    )
      return { ok: false, error: "Price interval must be greater than zero." }
    const { min, max } = draft.visual
    if (min !== undefined && max !== undefined && min >= max)
      return { ok: false, error: "The minimum must be below the maximum." }
  } else if (draft.kind === "custom") {
    const parsed = parseCustomJson(draft.customJson)
    if (!parsed.ok) return parsed
    custom = parsed.option
  }
  const presetEdited =
    draft.chartEdited && (draft.kind === "chart" || draft.presetFieldsEdited)
  const chartEdited =
    draft.kind !== kindOf(savedConfig) ||
    presetEdited ||
    (draft.kind === "component" &&
      !isEqual(draft.visual, savedConfig.visual)) ||
    (draft.kind === "custom" &&
      draft.customJson !== customJsonOf(savedConfig) &&
      !isEqual(custom, savedConfig.custom?.option))
  let chartConfig = savedConfig
  if (chartEdited) {
    chartConfig = presetEdited
      ? editedPresetOf(draft, tabs)
      : { ...draft.savedChart }
    if (draft.kind === "component" && draft.visual)
      chartConfig.visual = draft.visual
    else if (custom) chartConfig.custom = { option: custom }
  }
  if (draft.guidesEdited) {
    chartConfig = { ...chartConfig }
    // Full notebook snapshots have one configuration slot per statement.
    // Null preserves inference for previously unconfigured guide sources.
    if (
      draft.kind === "chart" &&
      chartConfig.queries.length < draft.chart.queries.length
    )
      chartConfig.queries = authorQueries(draft)
    if (draft.chart.references?.length)
      chartConfig.references = draft.chart.references
    else delete chartConfig.references
  }
  if (draft.chart.scatterColorScales !== draft.savedChart.scatterColorScales) {
    chartConfig = { ...chartConfig }
    if (draft.chart.scatterColorScales?.length)
      chartConfig.scatterColorScales = draft.chart.scatterColorScales
    else delete chartConfig.scatterColorScales
  }
  if ((draft.guidesEdited || chartEdited) && chartConfig.references?.length) {
    const references = []
    for (const [i, ref] of chartConfig.references.entries()) {
      const parsed = parseReference(ref)
      if (typeof parsed !== "string") references.push(parsed)
      else if (draft.guidesEdited || draft.kind === "chart")
        return { ok: false, error: `Guide ${i + 1}: ${parsed}` }
    }
    // A different visualization can be saved with an unfinished preset draft.
    // Keep only complete references in the stored preset.
    if (references.length) chartConfig.references = references
    else delete chartConfig.references
  }
  const formats = formatsToSave(saved.formats, draft.formats)
  // A switch to a visual without click support clears the binding. The grid
  // can still use its saved binding when editing a visual of the same type.
  const interactions = supportsInteractions(draft)
    ? interactionsToSave(saved.interactions, draft)
    : draft.visual?.type !== savedConfig.visual?.type
      ? undefined
      : saved.interactions
  return {
    ok: true,
    settings: {
      chartConfig,
      ...(formats ? { formats } : {}),
      ...(interactions ? { interactions } : {}),
    },
  }
}
