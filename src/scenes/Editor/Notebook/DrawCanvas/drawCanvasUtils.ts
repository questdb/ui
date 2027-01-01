import {
  columnIndexOf,
  missingColumnNames,
} from "../../../../utils/questdb/columnBindings"
import type { QueryExecResult } from "../../../../hooks/useQueryExecution"
import type { CellResult, SingleQueryResult } from "../../../../store/notebook"
import type { ColumnDefinition } from "../../../../utils/questdb/types"
import { queryLabel } from "../queryPreview"
import { hasPendingResult, statementKeysFor } from "../statementIdentity"
import { normalizeQueryText } from "../../Monaco/utils"
import type { RenderProblem } from "../renderReports"
import {
  CANDLE_ROLES,
  chartTypeLabel,
  ROLE_COLUMNS,
  ROLE_FIELD,
  isRoleChartType,
  type ChartConfig,
  type ChartType,
  type QueryChart,
} from "../CellChart/chartTypes"
import { categoryKey } from "../CellChart/categories"
import { PARTITION_TYPES } from "../CellChart/categoryColors"
import {
  drawsAlone,
  type ChartGlobals,
  type ResolvedEvents,
  type ResolvedQuery,
} from "../CellChart/buildEchartsOption"
import {
  chartAxisRole,
  findOhlc,
  groupColumns,
  guessRoleColumns,
  eventColumnsOf,
  inferChartConfig,
  inferredChartAtX,
  MAX_PARTITION_SERIES,
} from "../CellChart/inferChartConfig"

// Preserve SQL positions across filtering, including repeated identical statements.
type ChartStatementResult = QueryExecResult & { statementIndex?: number }

// Keep only DQL results that actually returned rows. The chart can't render
// empty datasets, and non-DQL results (error/ddl/dml) have no columns.
export const successResults = <T extends QueryExecResult>(
  results: (T | null)[],
): T[] =>
  results.filter(
    (r): r is T => r !== null && r.type === "dql" && r.dataset.length > 0,
  )

// Rehydrate a persisted snapshot entry into the QueryExecResult shape DrawCanvas
// works with. Only DQL carries chartable data; other types map to empty results
// (which successResults() then filters out).
export const toExecResult = (r: SingleQueryResult): QueryExecResult => {
  if (r.type === "dql") {
    return {
      type: "dql",
      query: r.query,
      columns: r.columns,
      dataset: r.dataset,
      count: r.count,
      timestamp: r.timestamp,
      timings: r.timings,
      notice: r.notice,
    }
  }
  if (r.type === "error") {
    return {
      type: "error",
      query: r.query,
      columns: [],
      dataset: [],
      count: 0,
      error: r.error,
    }
  }
  if (r.type === "ddl" || r.type === "dml") {
    return { type: r.type, query: r.query, columns: [], dataset: [], count: 0 }
  }
  // transient (running/queued/cancelled) — not chartable
  return { type: "error", query: r.query, columns: [], dataset: [], count: 0 }
}

// True when an existing, complete cell result was produced by exactly the
// CURRENT queries (same count, same per-statement query text). The run grid
// stores the raw cell value verbatim (trailing `;`, surrounding whitespace)
// while the draw side parses each statement, so both sides are normalized
// before comparing. A result left over from edited-but-not-rerun SQL or capped
// by the notebook byte limit fails this, so the chart re-fetches.
export const resultMatchesQueries = (
  result: CellResult | null | undefined,
  queries: string[],
): result is CellResult =>
  result != null &&
  result.results.length === queries.length &&
  result.results.every(
    (r, i) =>
      !(r.type === "dql" && r.truncated) &&
      normalizeQueryText(r.query) === normalizeQueryText(queries[i]),
  )

export type ChartResult =
  | { kind: "missing" }
  | { kind: "stale" }
  | { kind: "pending" }
  | {
      kind: "settled"
      results: ChartStatementResult[]
      hadError: boolean
    }

export const toChartResult = (
  result: CellResult | null | undefined,
  queries: string[],
): ChartResult => {
  if (result == null) return { kind: "missing" }
  if (!resultMatchesQueries(result, queries)) return { kind: "stale" }
  if (hasPendingResult(result)) return { kind: "pending" }
  return {
    kind: "settled",
    results: successResults(
      result.results.map((r, statementIndex) => ({
        ...toExecResult(r),
        statementIndex,
      })),
    ),
    hadError: result.results.some((r) => r.type === "error"),
  }
}

// Share the mounted chart's clock with notebook reads. This includes polls
// that verified the rows without replacing them, and custom charts whose
// plotted statement is known only after ECharts applied the option.
export const chartFetchTimes = new WeakMap<
  CellResult,
  { config: ChartConfig | undefined; fetchedAt: number | undefined }
>()

// A fresh series must not make an older series on the same chart look fresh.
export const oldestPlottedFetchTime = (
  frame: CellResult,
  queries: string[],
  plotted: number[],
  verifiedAt: ReadonlyMap<string, number> | undefined,
): number | undefined => {
  const keys = statementKeysFor(queries)
  let oldest: number | undefined
  for (const index of plotted) {
    const result = frame.results[index]
    if (result?.type !== "dql") return undefined
    const verified = verifiedAt?.get(keys[index])
    const fetchedAt =
      verified === undefined
        ? result.fetchedAt
        : Math.max(result.fetchedAt ?? verified, verified)
    if (fetchedAt === undefined || !Number.isFinite(fetchedAt)) return undefined
    oldest = oldest === undefined ? fetchedAt : Math.min(oldest, fetchedAt)
  }
  return oldest
}

export const resultsEquivalent = (
  a: QueryExecResult[],
  b: QueryExecResult[],
): boolean => {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    // Query identity is the primary discriminator. Formatting differences
    // introduced by parsing (surrounding whitespace / trailing semicolon) do
    // not make a new result, but different SQL must always replace the prior
    // frame even when it happens to return identical rows.
    if (normalizeQueryText(x.query) !== normalizeQueryText(y.query)) {
      return false
    }
    if (x.type !== y.type) return false
    if (x.count !== y.count) return false
    if (x.error !== y.error) return false
    if (x.notice !== y.notice) return false
    // Cheap O(1) reject before the O(rows×cols) walk: a live poll that moved
    // almost always changes the row count or the first/last row's x value, so
    // most ticks bail here without scanning every cell.
    if (x.dataset.length !== y.dataset.length) return false
    if (x.dataset.length > 0) {
      const last = x.dataset.length - 1
      if (x.dataset[0][0] !== y.dataset[0][0]) return false
      if (x.dataset[last][0] !== y.dataset[last][0]) return false
    }
    if (x.columns.length !== y.columns.length) return false
    for (let c = 0; c < x.columns.length; c++) {
      const colX = x.columns[c]
      const colY = y.columns[c]
      if (
        colX.name !== colY.name ||
        colX.type !== colY.type ||
        colX.dim !== colY.dim ||
        colX.elemType !== colY.elemType
      )
        return false
    }
    for (let r = 0; r < x.dataset.length; r++) {
      const rowA = x.dataset[r]
      const rowB = y.dataset[r]
      if (rowA.length !== rowB.length) return false
      for (let c = 0; c < rowA.length; c++) {
        if (rowA[c] !== rowB[c]) return false
      }
    }
  }
  return true
}

export type QueryTab = {
  index: number
  label: string
  query: string
  columns: ColumnDefinition[]
  xColumn: string | null // the column it is drawn at
  inferredX: string | null
  compatible: boolean
  inferredChart: QueryChart
}

export type DrawResolution = {
  chart: ChartGlobals
  renderQueries: ResolvedQuery[] // enabled & x-compatible, anchor first — for echarts
  axisWarnings: RenderProblem[] // shared by the drawing and its report
  effectiveConfig: ChartConfig // dense, statement-aligned — for the settings drawer
  tabs: QueryTab[] // one per successful query — for the drawer tab strip
}

export const xRoleOf = (columns: ColumnDefinition[], name: string | null) => {
  const col = columns[columnIndexOf(columns, name)]
  return col ? chartAxisRole(col) : "other"
}

type Statement = { columns: ColumnDefinition[]; inferredX: string | null }
// What a statement draws: its settings, saved or inferred, and its rows.
type Drawn = { chart: QueryChart; rows: readonly (readonly unknown[])[] }

const PERCENT_STACK_TYPES: readonly ChartType[] = [
  "area",
  "stepArea",
  "stackedBar",
]

/**
 * Whether a statement drawn at a category next to others shows every row. A
 * shared category axis keeps one row per category and series, the last one. A
 * 100% stack adds its rows up instead, and sized or colored points all draw.
 * Series past the partition limit are not drawn at all.
 */
const showsEveryRow = (
  columns: ColumnDefinition[],
  { chart, rows }: Drawn,
  category: string | null,
): boolean => {
  const at = (name: string | null | undefined) => columnIndexOf(columns, name)
  const drawsRepeats =
    (chart.percentStack === true && PERCENT_STACK_TYPES.includes(chart.type)) ||
    (chart.type === "scatter" &&
      (at(chart.scatter?.size) >= 0 || at(chart.scatter?.color) >= 0))
  const x = at(category)
  const partition =
    PARTITION_TYPES.includes(chart.type) && chart.partitionByColumn !== category
      ? at(chart.partitionByColumn)
      : -1
  const series = new Set<string>()
  const marks = new Set<string>()
  for (const row of rows) {
    const name = partition < 0 ? "" : categoryKey(row[partition])
    series.add(name)
    if (series.size > MAX_PARTITION_SERIES) return false
    if (drawsRepeats) continue
    const mark = JSON.stringify([categoryKey(row[x]), name])
    if (marks.has(mark)) return false
    marks.add(mark)
  }
  return true
}

/**
 * The x column of a statement drawn next to the anchor, and whether the two
 * share an axis. Timestamps and categories pair up whatever their columns are
 * called. Automatic numeric axes may also pair by kind, but a named numeric
 * axis requires that column, even when it is what inference would pick.
 * A statement moves to a chosen category only when every row shows there.
 * Otherwise it stays at a category of its own that shows every row, or cannot
 * share the axis.
 */
const siblingXAxis = (
  anchor: Statement,
  selectedX: string | null,
  { columns, inferredX }: Statement,
  drawn: Drawn,
): { xColumn: string | null; compatible: boolean } => {
  const anchorX = selectedX ?? anchor.inferredX
  const role = xRoleOf(anchor.columns, anchorX)
  if (role === "other") return { xColumn: inferredX, compatible: false }
  const chosen = selectedX !== null
  const own = {
    xColumn: inferredX,
    compatible:
      xRoleOf(columns, inferredX) === role && !(chosen && role === "numeric"),
  }
  const takesAnchorX =
    (chosen || (role === "numeric" && own.compatible)) &&
    xRoleOf(columns, anchorX) === role
  if (!takesAnchorX) return own
  if (
    role !== "categorical" ||
    anchorX === inferredX ||
    showsEveryRow(columns, drawn, anchorX)
  )
    return { xColumn: anchorX, compatible: true }
  return {
    ...own,
    compatible: own.compatible && showsEveryRow(columns, drawn, inferredX),
  }
}

export const resolveOhlc = (
  qc: QueryChart,
  columns: ColumnDefinition[],
): QueryChart["ohlc"] | undefined => {
  if (qc.type !== "candlestick") return undefined
  const saved = qc.ohlc
  if (saved)
    return CANDLE_ROLES.every(
      (role) => columnIndexOf(columns, saved[role]) >= 0,
    )
      ? saved
      : undefined

  return findOhlc(groupColumns(columns).numeric)
}

/**
 * The columns a heatmap, band, range bar or boxplot reads: the saved ones
 * when configured, otherwise the unambiguous names and kinds.
 */
export const resolveRoles = (
  qc: QueryChart,
  columns: ColumnDefinition[],
  xColumn: string | null,
): Record<string, string> | undefined => {
  if (!isRoleChartType(qc.type)) return undefined
  const saved = qc[ROLE_FIELD[qc.type]] as Record<string, string> | undefined
  if (saved)
    return ROLE_COLUMNS[qc.type].every(
      ([role]) => columnIndexOf(columns, saved[role]) >= 0,
    )
      ? saved
      : undefined
  return guessRoleColumns(qc.type, columns, xColumn) as
    | Record<string, string>
    | undefined
}

// Drop stale columns and keep an overlay's shared dimension out of its series.
const pruneQuery = (
  qc: QueryChart,
  columns: ColumnDefinition[],
  sharedX: string | null,
): QueryChart => {
  const next: QueryChart = {
    ...qc,
    yColumns: (Array.isArray(qc.yColumns) ? qc.yColumns : []).filter(
      (n) => n !== sharedX && columnIndexOf(columns, n) >= 0,
    ),
  }
  if (
    next.partitionByColumn &&
    columnIndexOf(columns, next.partitionByColumn) < 0
  )
    delete next.partitionByColumn
  if (next.volume && columnIndexOf(columns, next.volume) < 0) delete next.volume
  return next
}

// Partitioning by the x column yields one series per x value, each holding a
// single point: nothing to connect, and every tooltip lists all series.
const dropPartitionOnX = (
  qc: QueryChart,
  xColumn: string | null,
): QueryChart => {
  if (qc.partitionByColumn !== xColumn) return qc
  const { partitionByColumn: _dropped, ...rest } = qc
  return rest
}

// The same placement supplies both the chart and the drawer as X, the settings
// or the rows change. Always start with the original inference, not the
// previous projection.
export const placeQuery = (
  anchor: Statement | undefined,
  selectedX: string | null,
  query: Statement & { inferredChart: QueryChart },
  drawn: Drawn,
) => {
  const axis = !anchor
    ? { xColumn: query.inferredX, compatible: false }
    : query === anchor
      ? { xColumn: selectedX ?? anchor.inferredX, compatible: true }
      : siblingXAxis(anchor, selectedX, query, drawn)
  const chart = inferredChartAtX(
    query.inferredChart,
    query.columns,
    axis.xColumn,
  )
  return { ...axis, inferredChart: dropPartitionOnX(chart, axis.xColumn) }
}

// A mapped statement contributes only guides until the user configures its
// series. With no other series candidate, the first statement supplies both.
export function isGuideOnly(
  config: ChartConfig | undefined,
  index: number,
  count: number,
): boolean {
  const sources = config?.references
  if (
    !sources?.some((ref) => ref.source === index) ||
    config?.singleQuery === index
  )
    return false
  const saved = config?.queries[index]
  if (saved) return saved.enabled === false
  if (index !== 0) return true
  return Array.from({ length: count - 1 }, (_, i) => i + 1).some((i) => {
    const q = config?.queries[i]
    return q
      ? q.enabled !== false && q.type !== "events"
      : !sources.some((ref) => ref.source === i)
  })
}

// Resolves the cell's queries into everything the chart + drawer need: matches
// each successful result to its statement (stable index, tolerant of failures),
// merges saved config with per-query inference, picks the anchor x-axis, and
// flags x-incompatible queries. Pure so it can be memoized and tested.
export const resolveDraw = (
  statements: string[],
  results: ChartStatementResult[],
  config: ChartConfig | undefined,
): DrawResolution => {
  const used = new Set<number>()
  const items = results.map((r) => {
    let idx = r.statementIndex ?? statements.indexOf(r.query)
    if (idx >= 0 && used.has(idx)) {
      idx = statements.findIndex((s, i) => s === r.query && !used.has(i))
    }
    if (idx >= 0) used.add(idx)
    const inferred = inferChartConfig(r.columns, r.dataset, r.query)
    const saved = idx >= 0 ? config?.queries[idx] : undefined
    return {
      idx,
      r,
      columns: r.columns,
      inferredX: inferred.xColumn,
      inferredChart: inferred.chart,
      qc: saved ?? inferred.chart,
      hasSavedConfig: !!saved,
    }
  })

  // Event statements mark the time axis; they never anchor or add series.
  const eventItems = items.filter((it) => it.qc.type === "events")
  const drawnEventItems = eventItems.filter((it) => it.qc.enabled !== false)
  const seriesItems = items.filter((it) => it.qc.type !== "events")
  const events: ResolvedEvents[] = drawnEventItems.map((it) => ({
    index: it.idx,
    columns: it.r.columns,
    dataset: it.r.dataset,
    ...(it.r.count > it.r.dataset.length && { partial: true }),
    columnsRole: it.qc.events ?? eventColumnsOf(it.r.columns),
  }))

  const single = config?.singleQuery
  const guideOnly = (idx: number) => isGuideOnly(config, idx, statements.length)
  const anchor =
    single === undefined
      ? seriesItems.find((it) => !guideOnly(it.idx))
      : seriesItems.find((it) => it.idx === single)
  const savedX = config?.xColumn ?? null
  const anchorX = savedX ?? anchor?.inferredX ?? null
  const placedItems = seriesItems.map((it) => {
    const {
      xColumn: ownX,
      compatible,
      inferredChart,
    } = placeQuery(anchor, savedX, it, { chart: it.qc, rows: it.r.dataset })
    // The drawer needs the full saved list even when one of its measures is
    // temporarily the shared dimension.
    const qc = it.hasSavedConfig ? dropPartitionOnX(it.qc, ownX) : inferredChart
    return { ...it, ownX, compatible, qc }
  })

  const tabs: QueryTab[] = []
  const renderQueries: ResolvedQuery[] = []
  const axisWarnings: RenderProblem[] = []
  placedItems.forEach((it) => {
    const isAnchor = it.idx === anchor?.idx
    const { ownX, compatible } = it
    const enabled = !guideOnly(it.idx) && (isAnchor || it.qc.enabled !== false)
    const label = queryLabel(it.idx)
    if (it.idx >= 0) {
      tabs.push({
        index: it.idx,
        label,
        query: it.r.query,
        columns: it.r.columns,
        xColumn: ownX,
        inferredX: it.inferredX,
        compatible,
        inferredChart: it.inferredChart,
      })
    }
    if ((single !== undefined && single !== it.idx) || !enabled) return
    if (!compatible) {
      axisWarnings.push({
        message: `${label} was left out: its x-axis (${ownX ?? "none"}) does not match the first query's.`,
        severity: "warning",
        structural: `${label} was left out: its x-axis does not match the first query's.`,
      })
      return
    }
    // Prune the render copy only. A transient SQL result must not erase the
    // saved mappings when the user changes an unrelated setting.
    const render =
      single === it.idx && it.hasSavedConfig
        ? it.qc
        : pruneQuery(it.qc, it.r.columns, isAnchor ? null : ownX)
    const yColumns = render.yColumns ?? []
    // A compatible tab stays editable even when it has nothing to plot.
    // Bands, other role charts and candles have marks independent of Y.
    if (
      !isAnchor &&
      yColumns.length === 0 &&
      !isRoleChartType(render.type) &&
      render.type !== "candlestick"
    ) {
      axisWarnings.push({
        message: `${label} was left out: no series to draw against the x-axis ${JSON.stringify(ownX)}.`,
        severity: "warning",
        structural: `${label} was left out: no series to draw against the x-axis.`,
      })
      return
    }
    renderQueries.push({
      index: it.idx,
      columns: it.r.columns,
      dataset: it.r.dataset,
      ...(it.r.count > it.r.dataset.length ? { partial: true } : {}),
      xColumn: ownX,
      type: it.qc.type,
      yColumns,
      ohlc: resolveOhlc(it.qc, it.r.columns),
      ...(it.qc.type === "candlestick" &&
        render.volume &&
        columnIndexOf(it.r.columns, render.volume) >= 0 && {
          volume: render.volume,
        }),
      roles: resolveRoles(it.qc, it.r.columns, ownX),
      ...(it.qc.colorScale && { colorScale: it.qc.colorScale }),
      ...(it.qc.seriesColors && { seriesColors: it.qc.seriesColors }),
      ...(it.qc.categoryColors && { categoryColors: it.qc.categoryColors }),
      ...(it.qc.roleColors && { roleColors: it.qc.roleColors }),
      percentStack: it.qc.percentStack,
      pieShape: it.qc.pieShape,
      scatter: it.qc.scatter,
      partitionByColumn: render.partitionByColumn,
      axis: it.qc.axis ?? "left",
      // A line, a bar or the like has the name of its column.
      name: PARTITION_TYPES.includes(it.qc.type) ? undefined : it.qc.name,
    })
  })

  for (const it of eventItems) {
    if (it.idx < 0) continue
    tabs.push({
      index: it.idx,
      label: queryLabel(it.idx),
      query: it.r.query,
      columns: it.r.columns,
      xColumn: it.inferredX,
      inferredX: it.inferredX,
      compatible: true,
      inferredChart: it.inferredChart,
    })
  }
  tabs.sort((a, b) => a.index - b.index)

  // Dense, statement-aligned config for the drawer: a concrete QueryChart per
  // statement that ran, else the saved override, else `null` for unresolved statements.
  const denseQueries: (QueryChart | null)[] = statements.map((_stmt, i) => {
    const eventItem = eventItems.find((x) => x.idx === i)
    if (eventItem)
      return {
        ...eventItem.qc,
        events: eventItem.qc.events ?? eventColumnsOf(eventItem.r.columns),
      }
    const it = placedItems.find((x) => x.idx === i)
    if (it) {
      const qc: QueryChart = { ...it.qc }
      const oh = resolveOhlc(qc, it.r.columns)
      if (oh) qc.ohlc = oh
      // The drawer shows the columns the chart uses, guessed ones included.
      const roles =
        isRoleChartType(qc.type) && qc[ROLE_FIELD[qc.type]]
          ? qc[ROLE_FIELD[qc.type]]
          : resolveRoles(qc, it.r.columns, it.ownX)
      if (roles && isRoleChartType(qc.type))
        Object.assign(qc, { [ROLE_FIELD[qc.type]]: roles })
      return qc
    }
    return config?.queries[i] ?? null
  })

  if (
    single !== undefined &&
    single >= denseQueries.length &&
    config?.queries[single]
  ) {
    // Keep an explicit source editable when its SQL has been removed.
    return {
      chart: { xColumn: savedX },
      renderQueries: [],
      axisWarnings,
      effectiveConfig: { ...config },
      tabs,
    }
  }
  return {
    chart: {
      xColumn: anchorX,
      leftAxis: config?.leftAxis,
      ...(config?.fitXAxisToData && { fitXAxisToData: true }),
      rightAxis: config?.rightAxis,
      horizontal: config?.horizontal,
      ...(config?.scatterColorScales && {
        scatterColorScales: config.scatterColorScales,
      }),
      references: config?.references,
      ...(config?.references?.some((r) => r.source !== undefined)
        ? {
            guideSources: statements.map((_, i) => {
              const it = items.find((it) => it.idx === i)
              return it
                ? {
                    columns: it.r.columns,
                    rows: it.r.dataset,
                    ...(it.r.count > it.r.dataset.length && {
                      partial: true as const,
                    }),
                  }
                : null
            }),
          }
        : {}),
      ...(single === undefined && events.length > 0 ? { events } : {}),
    },
    renderQueries,
    axisWarnings,
    effectiveConfig: {
      ...(single !== undefined ? { singleQuery: single } : {}),
      xColumn: anchorX,
      leftAxis: config?.leftAxis,
      rightAxis: config?.rightAxis,
      ...(config?.horizontal ? { horizontal: true } : {}),
      ...(config?.scatterColorScales && {
        scatterColorScales: config.scatterColorScales,
      }),
      ...(config?.references ? { references: config.references } : {}),
      ...(config?.fitXAxisToData && { fitXAxisToData: true }),
      queries: denseQueries,
    },
    tabs,
  }
}

/**
 * The statements whose rows a combined preset chart draws as marks, which a
 * click binding can read: the ones it renders from the statements that
 * returned rows. While none returned rows, the ones it would render.
 */
export const clickSourcesOf = (
  statements: string[],
  results: ChartStatementResult[],
  config: ChartConfig | undefined,
): number[] => {
  const drawn = resolveDraw(
    statements,
    successResults(results),
    config,
  ).renderQueries
  return (
    drawn.length
      ? drawn
      : resolveDraw(statements, results, config).renderQueries
  ).map(({ index }) => index)
}

const queryTypeLabel = (
  query: Pick<ResolvedQuery, "type" | "columns" | "roles">,
) => chartTypeLabel(query.type, query.type === "rangeBar" && drawsAlone(query))

export const mappingProblem = (
  tab: QueryTab,
  query: QueryChart,
  missing: string[],
): string => {
  const roles = isRoleChartType(query.type) ? ROLE_COLUMNS[query.type] : []
  const saved = isRoleChartType(query.type)
    ? (query[ROLE_FIELD[query.type]] as Record<string, string> | undefined)
    : undefined
  const detail = missing.length
    ? `Missing ${missing
        .map((name) => {
          const fields = roles.filter(([role]) => saved?.[role] === name)
          const labels = fields.map(([, label]) => label).join(", ")
          return JSON.stringify(name) + (labels ? ` (${labels})` : "")
        })
        .join(", ")}.`
    : `Choose columns for ${roles.map(([, label]) => label).join(", ")}.`
  const label = queryTypeLabel({
    type: query.type,
    columns: tab.columns,
    roles: query.range,
  })
  return `${tab.label}: ${detail} Cannot draw ${label}.`
}

/**
 * What a preset chart left out or could not draw, for the agent's render
 * report: statements on another x-axis, missing columns, and types that draw
 * alone next to others.
 */
export const drawProblems = (
  resolution: DrawResolution,
  config: ChartConfig | undefined,
): RenderProblem[] => {
  const problems = [...resolution.axisWarnings]
  ;(config?.queries ?? []).forEach((q, index) => {
    const tab = resolution.tabs.find((t) => t.index === index)
    if (
      !q ||
      !tab ||
      q.enabled === false ||
      (config?.singleQuery !== undefined && config.singleQuery !== index)
    )
      return
    const missing = (name: string | undefined) =>
      name !== undefined && columnIndexOf(tab.columns, name) < 0
    const axis = config?.xColumn
    const selected = resolution.renderQueries[0]?.index === index
    const roles = [
      ...(selected && axis != null ? [[axis, "X-axis"]] : []),
      [q.partitionByColumn, "partition"],
      ...(q.type === "candlestick"
        ? [
            ...Object.entries(q.ohlc ?? {}).map(([role, column]) => [
              column,
              role,
            ]),
            [q.volume, "volume"],
          ]
        : []),
    ]
    for (const [name, role] of roles)
      if (missing(name))
        problems.push({
          message: `${queryLabel(index)}: ${role} column ${JSON.stringify(name)} is not in the result.`,
          severity: "warning",
          structural: true,
        })
    // Heatmaps, box plots and range bars read their own columns, not y.
    const readsY = !isRoleChartType(q.type) || q.type === "band"
    if (readsY)
      for (const y of q.yColumns ?? [])
        if (missing(y))
          problems.push({
            message: `${queryLabel(index)}: column "${y}" is not in the result and was left out.`,
            severity: "warning",
            structural: true,
          })
    if (q.type === "scatter")
      for (const c of [q.scatter?.size, q.scatter?.color])
        if (missing(c))
          problems.push({
            message: `${queryLabel(index)}: column "${c}" for the points' size or colour is not in the result; the points draw plain.`,
            severity: "warning",
            structural: true,
          })
    if (!isRoleChartType(q.type)) return
    const saved = q[ROLE_FIELD[q.type]] as Record<string, string> | undefined
    const missingRoles = missingColumnNames(
      tab.columns,
      Object.values(saved ?? {}),
    )
    const drawn = resolution.renderQueries.find((r) => r.index === index)
    if (!drawn) return
    if (!drawn.roles) {
      problems.push({
        message: mappingProblem(tab, q, missingRoles),
        severity: "error",
        structural: true,
      })
    }
  })
  const drawnQueries = resolution.renderQueries
  const notBars = drawnQueries.filter(
    (q) => !(["bar", "stackedBar", "rangeBar"] as string[]).includes(q.type),
  )
  if (config?.horizontal && notBars.length > 0)
    problems.push({
      message: `horizontal is ignored: it lays down bars only, and ${notBars
        .map((q) => `${queryLabel(q.index)} uses ${queryTypeLabel(q)}`)
        .join(", ")}.`,
      severity: "warning",
      structural: true,
    })
  // Types on axes of their own draw alone: the first query decides.
  const [anchor, ...rest] = resolution.renderQueries
  // A pie draws alone only as the only query; next to others it is left out.
  const anchorAlone =
    anchor !== undefined &&
    drawsAlone(anchor) &&
    (anchor.type !== "pie" || rest.length === 0)
  if (anchorAlone)
    for (const q of rest)
      problems.push({
        message: `${queryLabel(q.index)} was left out: the ${queryTypeLabel(anchor)} chart of ${queryLabel(anchor.index)} draws alone.`,
        severity: "warning",
        structural: true,
      })
  else
    for (const q of resolution.renderQueries)
      if (drawsAlone(q))
        problems.push({
          message:
            q.type === "pie"
              ? `${queryLabel(q.index)} was left out: a pie chart only shows as the only query.`
              : `${queryLabel(q.index)} was left out: the ${queryTypeLabel(q)} chart draws alone, so it only shows as the first query.`,
          severity: "warning",
          structural: true,
        })
  return problems
}
