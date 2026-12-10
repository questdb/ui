import { classifyColumn } from "../CellChart/inferChartConfig"
import { exactReading } from "../CellChart/preciseReadings"
import {
  columnIndex,
  linksFrom,
  nodesFrom,
  toLabel,
  toNumber,
  treeFromPath,
  type StatementRows,
} from "../visuals/statementRows"
import { PICK_KEY, pickOf, type Pick } from "../interactions/selection"
import type { OptionProblem } from "./sanitizeOption"
import { enforceSinks } from "./sinks"
import {
  MAX_SANKEY_LINKS,
  SANKEY_LINK_LIMIT_MESSAGE,
} from "../visuals/sankeyLayoutLimit"
import { isRecord } from "../../../../utils/values"
import {
  columnIndexOf,
  dimensionIndexOf,
} from "../../../../utils/questdb/columnBindings"
import {
  asList,
  missingLabelColumns,
  missingSeriesColumn,
  resolveDatasetColumns,
} from "./datasetBindings"

// Turns a sanitized agent option into the option ECharts draws: the cell's
// statements become datasets "q0", "q1", …, `{"$rows": …}` placeholders
// become data in the shape a series needs, and the console sets the options
// it always owns.
//
// When clicks set a variable, every bound item carries the statement rows it
// is drawn from (a `pick`, see selection.ts). A dataset-bound series' mark is
// matched back to its statement rows by value when it is clicked
// (`datasetPick`), since ECharts copies dataset rows.

const dimensionType = (type: string): "time" | "float" | "ordinal" => {
  const role = classifyColumn({ name: "", type })
  if (role === "temporal") return "time"
  if (role === "numeric") return "float"
  return "ordinal"
}

export const datasetId = (index: number) => `q${index}`

const datasetIndexOf = (
  ids: (string | undefined)[],
  index: unknown,
  id: unknown,
) =>
  typeof index === "number"
    ? index
    : typeof id === "string"
      ? ids.indexOf(id)
      : 0

// Plot coordinates must not be rounded for display before reaching ECharts.
export const chartNumber = (value: unknown): number | null => toNumber(value)

// A statement row as its dataset holds it: numbers parsed for plotting, the
// exact text kept where parsing would change it.
const datasetRow = (row: unknown[], numeric: number[]): unknown[] => {
  if (numeric.length === 0) return row
  const copy: unknown[] = row.slice()
  for (const k of numeric) {
    const raw = row[k]
    const number = chartNumber(raw)
    // ECharts parses float dimensions for plotting. Retain the exact text in
    // raw event data for clicks and tooltips.
    copy[k] = typeof raw === "string" && number !== null ? raw : number
  }
  return copy
}

const numericColumns = (s: StatementRows | null): number[] =>
  (s?.columns ?? []).flatMap((c, k) =>
    classifyColumn(c) === "numeric" ? [k] : [],
  )

const datasetsOf = (statements: (StatementRows | null)[]) =>
  statements.map((s, i) => {
    const numeric = numericColumns(s)
    return {
      id: datasetId(i),
      dimensions: (s?.columns ?? []).map((c) => ({
        name: c.name,
        type: dimensionType(c.type),
      })),
      // QuestDB provides schema separately; the first array is always data.
      sourceHeader: false,
      source: (s?.rows ?? []).map((row) => datasetRow(row, numeric)),
    }
  })

const ROWS_KEY = "$rows"

type RowsSpec = {
  // Authored JSON: checked by `rowsQueryOf`, not by this type.
  query?: unknown
  shape?: string
  columns?: string[]
  column?: string
  name?: string
  value?: string | string[]
  path?: string[]
  source?: string
  target?: string
  color?: string
}

const rowsSpecOf = (node: Record<string, unknown>): RowsSpec | undefined =>
  Object.keys(node).length === 1 && isRecord(node[ROWS_KEY])
    ? (node[ROWS_KEY] as RowsSpec)
    : undefined

/** The statement a placeholder binds: the first when `query` is omitted.
 * Anything but a whole number from 0 (a quoted "0" too) is invalid, never
 * coerced: undefined. Binding, graphic sources and plotted statements all
 * read the index from here. */
const rowsQueryOf = (spec: RowsSpec): number | undefined => {
  const { query } = spec
  if (query === undefined) return 0
  return typeof query === "number" && Number.isInteger(query) && query >= 0
    ? query
    : undefined
}

const INVALID_ROWS_QUERY =
  "$rows query must be a statement index: a whole number from 0, without quotes."

const missingStatementDataset = (query: number) =>
  `Dataset ${JSON.stringify(datasetId(query))} was not found. Choose an existing dataset or restore its query.`

// A string is a value-free description of a binding problem. The agent's
// restricted report comes from the authored option, before this builder runs.
type Wire = true | string | undefined

type Report = (
  path: string,
  message: string,
  severity?: OptionProblem["severity"],
  wire?: Wire,
) => void

type GraphicTarget =
  | "graphics"
  | "graphic"
  | "elements"
  | "element"
  | "textStyle"
  | "text"

// Where bound rows go (and the type of the series they go in), whether their
// items carry picks, and who is told which statement each placeholder binds.
type Binding = {
  path: string
  pickable: boolean
  seriesType?: string
  graphicTarget?: GraphicTarget
  bound?: (path: string, query: number | undefined) => void
  tupleSources?: TupleSources
}

// The tuple at each offset was projected from that offset in the statement.
// Keep this mapping outside the ECharts option.
type TupleSource = { statement: number; columns: number[]; rows: unknown[][] }
type TupleSources = WeakMap<unknown[], TupleSource>

const SERIES_PATH = /^series(\[\d+\])?$/

// Series whose data may be `{ value }` items instead of plain values (a
// theme river reads its tuples as they are).
const VALUE_ITEM_SERIES = new Set([
  "line",
  "bar",
  "pie",
  "scatter",
  "effectScatter",
  "candlestick",
  "boxplot",
  "heatmap",
  "funnel",
  "pictorialBar",
  "custom",
])

// Plain values (tuples, a column) become items only as such a series' data.
const isValueItems = ({ path, seriesType }: Binding) =>
  /^series(\[\d+\])?\.data$/.test(path) &&
  seriesType !== undefined &&
  VALUE_ITEM_SERIES.has(seriesType)

// A placeholder that does not bind (a wrong field type in an agent's or an
// imported option) reports a problem and binds nothing: it must not take the
// console down with it.
const resolveRows = (
  spec: RowsSpec,
  query: number | undefined,
  statements: (StatementRows | null)[],
  binding: Binding,
  report: Report,
): unknown => {
  const { path } = binding
  if (query === undefined) {
    report(path, INVALID_ROWS_QUERY, "error", true)
    return []
  }
  for (const key of ["columns", "path"] as const)
    if (spec[key] !== undefined && !Array.isArray(spec[key])) {
      report(
        `${path}.${key}`,
        `${key} must be a list of column names.`,
        "error",
      )
      return []
    }
  try {
    return bindRows(spec, query, statements, binding, report)
  } catch (error) {
    report(
      path,
      `The rows could not be bound: ${error instanceof Error ? error.message : String(error)}`,
      "error",
      "The rows could not be bound.",
    )
    return []
  }
}

const bindRows = (
  spec: RowsSpec,
  query: number,
  statements: (StatementRows | null)[],
  binding: Binding,
  report: Report,
): unknown => {
  const { path, pickable } = binding
  // An item drawn from rows of the statement, by `column` when it has one.
  const picked = <T extends object>(
    item: T,
    rows: number[],
    column?: number,
  ) => (pickable ? { ...item, [PICK_KEY]: pickOf(query, rows, column) } : item)
  // A plain value becomes an item, drawn from its row, as a series' data.
  const pickedValue = (value: unknown, row: number, column?: number) =>
    pickable && isValueItems(binding)
      ? { value, [PICK_KEY]: pickOf(query, [row], column) }
      : value
  const rows = statements[query]
  if (!rows) {
    if (query < statements.length)
      report(
        path,
        `Dataset ${JSON.stringify(datasetId(query))} has no available result.`,
        "warning",
        true,
      )
    else report(path, missingStatementDataset(query), "error", true)
    return []
  }
  const col = (name: string | undefined, role: string) => {
    const i = columnIndex(rows, name)
    if (i < 0)
      report(
        path,
        `Column ${JSON.stringify(name ?? role)} is not in statement ${query} (columns: ${rows.columns.map((c) => c.name).join(", ")}).`,
        "error",
      )
    return i
  }
  // LONG values arrive as strings (to keep their precision); a chart wants
  // numbers.
  const cell = (row: unknown[], i: number) =>
    i < 0
      ? null
      : classifyColumn(rows.columns[i]) === "numeric"
        ? chartNumber(row[i])
        : row[i]
  switch (spec.shape ?? "tuples") {
    case "tuples": {
      if (!spec.columns?.length) {
        report(
          path,
          "Choose the result columns for each tuple in columns.",
          "error",
        )
        return []
      }
      const idx = spec.columns.map((n) => col(n, "column"))
      if (idx.includes(-1)) return []
      const tuples = rows.rows.map((row) => idx.map((i) => cell(row, i)))
      if (/^dataset(\[\d+\])?\.source$/.test(path))
        binding.tupleSources?.set(tuples, {
          statement: query,
          columns: idx,
          rows: tuples,
        })
      // A tuple is drawn from its row's first column, its x.
      return pickable && isValueItems(binding)
        ? tuples.map((tuple, r) => picked({ value: tuple }, [r], idx[0]))
        : tuples
    }
    case "column": {
      // A column's value names nothing: it is drawn from no column.
      const i = col(spec.column, "column")
      return i < 0
        ? []
        : rows.rows.map((row, r) => pickedValue(cell(row, i), r))
    }
    case "value": {
      const i = col(spec.column, "column")
      if (i < 0 || rows.rows.length === 0) return null
      const raw = rows.rows[0][i]
      const number = chartNumber(raw)
      if (binding.graphicTarget !== "text" || number === null) return number
      const exact = exactReading(raw, rows.columns[i].type)
      return exact !== undefined && exact !== String(number) ? exact : number
    }
    case "items": {
      const nameIdx = col(spec.name, "name")
      const values = Array.isArray(spec.value) ? spec.value : [spec.value]
      const valueIdx = values.map((v) => col(v, "value"))
      if (nameIdx < 0 || valueIdx.includes(-1)) return []
      // An item is drawn from its row's name.
      return rows.rows.map((row, r) =>
        picked(
          {
            name: toLabel(row[nameIdx]),
            value:
              valueIdx.length === 1
                ? chartNumber(row[valueIdx[0]])
                : valueIdx.map((i) => chartNumber(row[i])),
          },
          [r],
          nameIdx,
        ),
      )
    }
    case "tree": {
      if (rows.partial) {
        report(
          "",
          `Statement ${query} returned only part of its rows. Aggregate by path in SQL or reduce the result before drawing this hierarchy.`,
          "error",
        )
        return []
      }
      const pathIdx = (spec.path ?? []).map((n) => col(n, "path"))
      const valueIdx = col(spec.value as string | undefined, "value")
      const colorIdx = spec.color !== undefined ? col(spec.color, "color") : -1
      if (!pathIdx.length) {
        report(path, "Choose the hierarchy columns in path.", "error")
        return []
      }
      if (
        pathIdx.includes(-1) ||
        valueIdx < 0 ||
        (spec.color !== undefined && colorIdx < 0)
      )
        return []
      const tree = treeFromPath(rows, pathIdx, valueIdx, colorIdx)
      // `colorValue` becomes the second value so a visualMap can colour by
      // it. A node is drawn from the rows under it, by its level's column.
      const withColor = (nodes: typeof tree): unknown[] =>
        nodes.map((n) =>
          picked(
            {
              name: n.name,
              value:
                n.colorValue !== undefined ? [n.value, n.colorValue] : n.value,
              ...(n.children ? { children: withColor(n.children) } : {}),
            },
            n.rows,
            n.column,
          ),
        )
      return withColor(tree)
    }
    case "lines": {
      // Routes for a `lines` series: columns = from lon, from lat, to lon,
      // to lat.
      const idx = (spec.columns ?? []).map((n) => col(n, "column"))
      if (idx.length !== 4 || idx.some((i) => i < 0)) {
        report(
          path,
          "shape lines needs columns: [from lon, from lat, to lon, to lat].",
        )
        return []
      }
      const nameIdx = spec.name !== undefined ? col(spec.name, "name") : -1
      const valueIdx =
        typeof spec.value === "string" ? col(spec.value, "value") : -1
      if (
        (spec.name !== undefined && nameIdx < 0) ||
        (typeof spec.value === "string" && valueIdx < 0)
      )
        return []
      const [a, b, c, d] = idx
      // A route is drawn from its row, named by its name column.
      return rows.rows.map((row, r) =>
        picked(
          {
            ...(nameIdx >= 0 ? { name: toLabel(row[nameIdx]) } : {}),
            coords: [
              [toNumber(row[a]), toNumber(row[b])],
              [toNumber(row[c]), toNumber(row[d])],
            ],
            ...(valueIdx >= 0 ? { value: toNumber(row[valueIdx]) } : {}),
          },
          [r],
          nameIdx,
        ),
      )
    }
    case "links":
    case "nodes": {
      if (rows.partial) {
        report(
          "",
          `Statement ${query} returned only part of its rows. Aggregate links in SQL or reduce the result before drawing this graph.`,
          "error",
        )
        return []
      }
      const fromIdx = col(spec.source, "source")
      const toIdx = col(spec.target, "target")
      const valueIdx =
        spec.value !== undefined ? col(spec.value as string, "value") : -1
      if (
        fromIdx < 0 ||
        toIdx < 0 ||
        (spec.value !== undefined && valueIdx < 0)
      )
        return []
      // A link is drawn from its row but no column; a node from the rows it
      // is the source (else the target) of, by that column.
      return spec.shape === "links"
        ? linksFrom(rows, fromIdx, toIdx, valueIdx).map(
            ({ readings, ...link }, r) =>
              picked(
                readings?.value === undefined
                  ? link
                  : { ...link, exactReading: readings.value },
                [r],
              ),
          )
        : nodesFrom(rows, query, fromIdx, toIdx).map(({ pick, ...node }) =>
            picked(node, pick.rows, pick.column),
          )
    }
    default:
      report(
        `${path}.shape`,
        `Unknown shape ${JSON.stringify(spec.shape)}: use tuples, column, value, items, tree, links, nodes or lines.`,
      )
      return []
  }
}

// Follow the graphic option's element lists and groups to a text style.
const graphicTargetOf = (
  { path, graphicTarget }: Binding,
  node: Record<string, unknown>,
  key: string,
): GraphicTarget | undefined => {
  if (path === "" && key === "graphic")
    return Array.isArray(node.graphic) ? "graphics" : "graphic"
  if (graphicTarget === "graphic" && node.elements)
    return key === "elements" ? "elements" : undefined
  if (graphicTarget === "graphic" || graphicTarget === "element") {
    if (node.type === "group" && key === "children") return "elements"
    if (node.type === "text" && key === "style") return "textStyle"
  }
  if (graphicTarget === "textStyle" && key === "text") return "text"
}

// Values bound from rows arrive after the option was made safe, so they get
// its image rule again: an `image://` symbol other than a data: image would
// make the browser fetch any URL, which a query can fill with its results.
const fillRows = (
  node: unknown,
  statements: (StatementRows | null)[],
  binding: Binding,
  report: Report,
): unknown => {
  const { path } = binding
  if (Array.isArray(node)) {
    const graphicTarget =
      binding.graphicTarget === "graphics"
        ? "graphic"
        : binding.graphicTarget === "elements"
          ? "element"
          : undefined
    return node.map((n, i) =>
      fillRows(
        n,
        statements,
        { ...binding, path: `${path}[${i}]`, graphicTarget },
        report,
      ),
    )
  }
  if (!isRecord(node)) return node
  const spec = rowsSpecOf(node)
  if (spec) {
    const query = rowsQueryOf(spec)
    binding.bound?.(path, query)
    return resolveRows(spec, query, statements, binding, report)
  }
  const seriesType =
    SERIES_PATH.test(path) && typeof node.type === "string"
      ? node.type
      : binding.seriesType
  return Object.fromEntries(
    Object.entries(node)
      // Only bound rows say what a click selects.
      .filter(([k]) => k !== PICK_KEY)
      .map(([k, v]) => [
        k,
        fillRows(
          v,
          statements,
          {
            ...binding,
            path: path ? `${path}.${k}` : k,
            seriesType,
            graphicTarget: graphicTargetOf(binding, node, k),
          },
          report,
        ),
      ]),
  )
}

const sankeyProblem = (node: unknown): string | undefined => {
  if (Array.isArray(node)) {
    for (const child of node) {
      const problem = sankeyProblem(child)
      if (problem) return problem
    }
    return
  }
  if (!isRecord(node)) return
  if (node.type === "sankey") {
    const links = node.links ?? node.edges
    if (Array.isArray(links)) {
      if (links.length > MAX_SANKEY_LINKS) return SANKEY_LINK_LIMIT_MESSAGE
      const outgoing = new Map<string, string[]>()
      const incoming = new Map<string, number>()
      for (const link of links) {
        if (!isRecord(link)) continue
        const { source, target } = link
        if (
          (typeof source !== "string" && typeof source !== "number") ||
          (typeof target !== "string" && typeof target !== "number")
        )
          continue
        const from = String(source)
        const to = String(target)
        const children = outgoing.get(from) ?? []
        children.push(to)
        outgoing.set(from, children)
        if (!incoming.has(from)) incoming.set(from, 0)
        incoming.set(to, (incoming.get(to) ?? 0) + 1)
      }
      const sources = [...incoming]
        .filter(([, count]) => count === 0)
        .map(([name]) => name)
      for (const from of sources) {
        for (const to of outgoing.get(from) ?? []) {
          const remaining = (incoming.get(to) ?? 0) - 1
          incoming.set(to, remaining)
          if (remaining === 0) sources.push(to)
        }
      }
      if (sources.length !== incoming.size)
        return "Sankey links contain a cycle. Remove cycles or choose a graph visual."
    }
  }
  return sankeyProblem(node.series)
}

export const customSeriesCount = (option: Record<string, unknown>): number => {
  const series = option.series
  return Array.isArray(series) ? series.length : isRecord(series) ? 1 : 0
}

export const hasCustomGraphics = (value: unknown): boolean =>
  Array.isArray(value)
    ? value.some(hasCustomGraphics)
    : isRecord(value) &&
      (hasCustomGraphics(value.elements) ||
        (value.type === "group"
          ? hasCustomGraphics(value.children)
          : typeof value.type === "string"))

export type PlotSource = {
  statements: number[]
  inline: boolean
  missing?: true
}

/** A `$rows` placeholder in the option's `graphic`: the value it shows comes
 * from that statement. `failed`: it did not bind (a missing column or
 * dataset), and its problem says why. */
export type GraphicBinding = { path: string; query: number; failed: boolean }

export type BuiltCustomOption = {
  option: Record<string, unknown>
  // `structural` marks a problem that names only the author's configuration:
  // it can be shared without access to query results. `wireMessage` replaces
  // a message that names a value from query results.
  problems: (OptionProblem & { structural?: true; wireMessage?: string })[]
  plots?: PlotSource[]
  graphicBindings?: GraphicBinding[]
  tupleSources?: TupleSources
}

export const partialDatasetWarnings = (
  statements: (StatementRows | null)[],
): OptionProblem[] =>
  statements.flatMap((rows, index) =>
    rows?.partial
      ? [
          {
            path: `dataset.q${index}`,
            severity: "warning" as const,
            message: `Statement ${index + 1} returned only part of its rows. Chart transformations use the returned rows only.`,
          },
        ]
      : [],
  )

// Series types that draw a dataset's rows when they have no data of their
// own.
const DATASET_SERIES = new Set([
  "line",
  "bar",
  "pie",
  "scatter",
  "effectScatter",
  "candlestick",
  "boxplot",
  "heatmap",
  "funnel",
  "parallel",
  "pictorialBar",
  "custom",
])

type DatasetBinding =
  | { root: number; derived: Record<string, unknown>[] }
  | { missing: string }

const datasetName = (id: unknown, index: unknown) =>
  typeof index === "number"
    ? `at index ${index}`
    : typeof id === "string"
      ? JSON.stringify(id)
      : "at index 0"

/** Resolve a series' dataset to its root using ECharts' index/ID precedence. */
const seriesDataset = (
  series: unknown,
  datasets: unknown[],
  datasetIds: (string | undefined)[],
): DatasetBinding | undefined => {
  if (!isRecord(series) || series.data != null) return undefined
  const explicit = series.datasetIndex != null || series.datasetId != null
  if (
    !explicit &&
    (typeof series.type !== "string" || !DATASET_SERIES.has(series.type))
  )
    return undefined
  let index = datasetIndexOf(datasetIds, series.datasetIndex, series.datasetId)
  let name = datasetName(series.datasetId, series.datasetIndex)
  if (!explicit && datasets.length === 0) return undefined
  const seen = new Set<number>()
  const derived: Record<string, unknown>[] = []
  while (index >= 0 && index < datasets.length && !seen.has(index)) {
    const dataset = datasets[index]
    if (!isRecord(dataset)) break
    if (dataset.transform == null && dataset.fromTransformResult == null)
      return { root: index, derived }
    derived.push(dataset)
    seen.add(index)
    name = datasetName(dataset.fromDatasetId, dataset.fromDatasetIndex)
    index = datasetIndexOf(
      datasetIds,
      dataset.fromDatasetIndex,
      dataset.fromDatasetId,
    )
  }
  return {
    missing: seen.has(index)
      ? `Dataset ${name} has a circular source binding.`
      : `Dataset ${name} was not found. Choose an existing dataset or restore its query.`,
  }
}

// Read the original data declarations: a placeholder contributes its SQL
// statement even after binding replaces it with an empty array.
const plottedData = (
  node: unknown,
  statements: Set<number>,
  dataset = false,
): boolean => {
  if (Array.isArray(node)) {
    const items: unknown[] = node
    return items.reduce<boolean>(
      (inline, item) => plottedData(item, statements, dataset) || inline,
      false,
    )
  }
  if (!isRecord(node)) return node != null
  const spec = rowsSpecOf(node)
  if (spec) {
    const query = rowsQueryOf(spec)
    if (query !== undefined) statements.add(query)
    return false
  }
  // Dataset rows and keyed columns can use arbitrary column names.
  if (dataset) return plottedData(Object.values(node), statements, true)
  const values = [node.value, node.children, node.coords].filter(
    (value) => value !== undefined,
  )
  if (values.length > 0) return plottedData(values, statements)
  return node.name != null || (node.source != null && node.target != null)
}

const GRAPH_SERIES = new Set(["graph", "chord", "sankey"])

/** Whether nothing in `node` is filled from query results. */
const fromAuthor = (node: unknown): boolean =>
  Array.isArray(node)
    ? node.every(fromAuthor)
    : !isRecord(node) ||
      (!rowsSpecOf(node) && Object.values(node).every(fromAuthor))

const without = (node: unknown, keys: string[]) =>
  isRecord(node)
    ? Object.fromEntries(
        Object.entries(node).filter(([k]) => !keys.includes(k)),
      )
    : node

const hasFailedBinding = (paths: ReadonlySet<string>, prefix: string) =>
  [...paths].some(
    (path) =>
      path === prefix ||
      path.startsWith(`${prefix}.`) ||
      path.startsWith(`${prefix}[`),
  )

const DEFAULT_COORDINATES: Record<string, string> = {
  ...Object.fromEntries(
    [...DATASET_SERIES].map((type) => [type, "cartesian2d"]),
  ),
  pie: "none",
  funnel: "none",
  parallel: "parallel",
  radar: "radar",
  themeRiver: "singleAxis",
}

const COMPONENT_DATA: Record<string, [component: string, property: string][]> =
  {
    cartesian2d: [
      ["xAxis", "data"],
      ["yAxis", "data"],
    ],
    radar: [["radar", "indicator"]],
    singleAxis: [["singleAxis", "data"]],
    polar: [
      ["angleAxis", "data"],
      ["radiusAxis", "data"],
    ],
    parallel: [["parallelAxis", "data"]],
  }

/** Explicitly bound categories and radar indicators are part of the series'
 * data. Do not let a failed binding fall back to inferred categories. */
const hasFailedComponentData = (
  series: Record<string, unknown>,
  option: Record<string, unknown>,
  failedRows: ReadonlySet<string>,
) => {
  if (failedRows.size === 0) return false
  const coordinate =
    series.coordinateSystem ?? DEFAULT_COORDINATES[String(series.type)]
  if (typeof coordinate !== "string") return false
  return (COMPONENT_DATA[coordinate] ?? []).some(([component, property]) => {
    const components = asList(option[component])
    if (coordinate === "polar" || coordinate === "parallel") {
      return components.some((axis, index) => {
        if (!isRecord(axis)) return false
        const axisIndex = axis[`${coordinate}Index`] ?? 0
        const seriesIndex = series[`${coordinate}Index`] ?? 0
        const path = Array.isArray(option[component])
          ? `${component}[${index}]`
          : component
        return (
          axisIndex === seriesIndex &&
          hasFailedBinding(failedRows, `${path}.${property}`)
        )
      })
    }
    const id = series[`${component}Id`]
    const index = series[`${component}Index`]
    const selected =
      typeof index === "number"
        ? index
        : typeof id === "string"
          ? components.findIndex((entry) => isRecord(entry) && entry.id === id)
          : 0
    const path = Array.isArray(option[component])
      ? `${component}[${selected}]`
      : component
    return (
      components[selected] !== undefined &&
      hasFailedBinding(failedRows, `${path}.${property}`)
    )
  })
}

// Where a binding diagnostic's column reference, and the columns it looks the
// reference up in, come from: written by the author, or filled from rows.
type Provenance = { reference: boolean; columns: boolean }

// A reference filled from rows is a result value: the report names neither it
// nor anything chosen by it. Columns filled from rows are result details.
const wireOf = ({ reference, columns }: Provenance, generic: string): Wire =>
  !reference ? generic : columns ? true : undefined

const checkSeriesColumns = (
  series: Record<string, unknown>,
  index: number,
  source: string,
  // What the source is to the series, for a message that cannot name it.
  sourceKind: "dataset" | "dimensions",
  columns: { name?: string }[] | undefined,
  report: Report,
  provenance: Provenance,
): boolean => {
  if (!columns) return true
  const invalid = missingSeriesColumn(series, columns)
  if (invalid !== undefined) {
    report(
      `series[${index}].dataset`,
      `Column ${JSON.stringify(invalid)} is not in ${source}. Update the series binding or restore the column in SQL.`,
      "error",
      wireOf(
        provenance,
        `A column reference filled from query results is not in the series' ${sourceKind}. Update the series binding or restore the column in SQL.`,
      ),
    )
    return false
  }
  for (const column of missingLabelColumns(series, columns))
    report(
      `series[${index}].label`,
      `Label column ${JSON.stringify(column)} was not found in ${source}.`,
      "warning",
      wireOf(
        provenance,
        `A label column filled from query results was not found in the series' ${sourceKind}.`,
      ),
    )
  return true
}

const checkAuthoredRows = (
  node: unknown,
  path: string,
  statementCount: number,
  problems: OptionProblem[],
): void => {
  if (Array.isArray(node)) {
    node.forEach((item: unknown, i) =>
      checkAuthoredRows(item, `${path}[${i}]`, statementCount, problems),
    )
    return
  }
  if (!isRecord(node)) return
  const spec = rowsSpecOf(node)
  if (spec) {
    const query = rowsQueryOf(spec)
    const message =
      query === undefined
        ? INVALID_ROWS_QUERY
        : query >= statementCount
          ? missingStatementDataset(query)
          : undefined
    if (message) problems.push({ path, severity: "error", message })
    return
  }
  for (const [key, value] of Object.entries(node))
    checkAuthoredRows(
      value,
      path ? `${path}.${key}` : key,
      statementCount,
      problems,
    )
}

/** Missing dataset links inferable from authored JSON and SQL statement slots. */
export const authoredDatasetProblems = (
  option: Record<string, unknown>,
  statementCount: number,
): OptionProblem[] => {
  const problems: OptionProblem[] = []
  checkAuthoredRows(option, "", statementCount, problems)
  const reserved = Array.from({ length: statementCount }, (_, i) =>
    datasetId(i),
  )
  const authored = asList(option.dataset)
  if (authored.some((dataset) => !fromAuthor(without(dataset, ["source"]))))
    return problems
  const datasets = [
    ...reserved.map((id) => ({ id })),
    ...authored.filter(
      (dataset) =>
        !isRecord(dataset) ||
        typeof dataset.id !== "string" ||
        !reserved.includes(dataset.id),
    ),
  ]
  const ids = datasets.map((dataset) =>
    isRecord(dataset) && typeof dataset.id === "string"
      ? dataset.id
      : undefined,
  )
  asList(option.series).forEach((series, i) => {
    if (!fromAuthor(series)) return
    const source = seriesDataset(series, datasets, ids)
    if (source && "missing" in source) {
      problems.push({
        path: `series[${i}].dataset`,
        message: source.missing,
        severity: "error",
      })
    }
  })
  return problems
}

const plotSourcesOf = (
  option: Record<string, unknown>,
  authoredOption: Record<string, unknown>,
  datasets: unknown[],
  datasetIds: (string | undefined)[],
  authoredDatasets: { authored: unknown; index: number }[],
  failedRows: ReadonlySet<string>,
  results: (StatementRows | null)[],
  report: Report,
): PlotSource[] => {
  const templates = asList(authoredOption.series)
  const pathOf = (key: "series" | "dataset", index: number) =>
    Array.isArray(authoredOption[key]) ? `${key}[${index}]` : key
  // A series finds its dataset by the ids and source references of every
  // dataset, not by their rows.
  const datasetLinksAuthored = authoredDatasets.every(({ authored }) =>
    fromAuthor(without(authored, ["source"])),
  )
  return asList(option.series).map((entry, index) => {
    const statements = new Set<number>()
    const template = templates[index]
    if (!isRecord(entry) || !isRecord(template))
      return { statements: [], inline: false }
    // The series' own settings, apart from the data it binds and the
    // dimensions it names its columns by.
    const seriesAuthored = fromAuthor(
      without(template, ["data", "links", "edges", "nodes", "dimensions"]),
    )
    const dimensionsAuthored = fromAuthor(template.dimensions)
    const binding = seriesDataset(entry, datasets, datasetIds)
    if (binding && "missing" in binding) {
      report(
        `series[${index}].dataset`,
        binding.missing,
        "error",
        seriesAuthored && datasetLinksAuthored
          ? true
          : "The dataset this series reads, chosen by a value filled from query results, was not found. Choose an existing dataset or restore its query.",
      )
      return { statements: [], inline: false, missing: true }
    }
    let inline: boolean
    if (binding) {
      const root = datasets[binding.root]
      if (binding.root < results.length) {
        statements.add(binding.root)
        inline = false
      } else {
        const { authored } = authoredDatasets[binding.root - results.length]
        inline =
          isRecord(authored) && plottedData(authored.source, statements, true)
      }
      const unavailable = [...statements].some((query) => !results[query])
      const stages = [root, ...binding.derived].map(
        (stage) => authoredDatasets[datasets.indexOf(stage) - results.length],
      )
      const sourceFailed = stages.some(
        (stage) =>
          stage !== undefined &&
          hasFailedBinding(failedRows, pathOf("dataset", stage.index)),
      )
      if (unavailable || sourceFailed)
        return { statements: [...statements], inline, missing: true }
      if (statements.size > 0 && isRecord(root)) {
        // SQL datasets are named by the console and hold the SQL's columns.
        const provenance = {
          reference: seriesAuthored && datasetLinksAuthored,
          columns:
            dimensionsAuthored &&
            stages.every((stage) => !stage || fromAuthor(stage.authored)),
        }
        const id =
          typeof root.id === "string"
            ? JSON.stringify(root.id)
            : `at index ${binding.root}`
        const { columns, missing } = resolveDatasetColumns(
          root,
          binding.derived,
          entry,
        )
        if (missing) {
          const { transform, reference } = missing
          const label = transform[0].toUpperCase() + transform.slice(1)
          report(
            `series[${index}].dataset`,
            `${label} column ${JSON.stringify(reference)} was not found in dataset ${id}. Update the ${transform} or restore the column in SQL.`,
            "error",
            wireOf(
              provenance,
              `A ${transform} column reference filled from query results was not found in the series' dataset. Update the ${transform} or restore the column in SQL.`,
            ),
          )
          return { statements: [...statements], inline, missing: true }
        }
        if (
          !checkSeriesColumns(
            entry,
            index,
            `dataset ${id}`,
            "dataset",
            columns,
            report,
            provenance,
          )
        )
          return { statements: [...statements], inline, missing: true }
      }
    } else if (typeof entry.type === "string" && GRAPH_SERIES.has(entry.type)) {
      const nodes = entry.data ? template.data : template.nodes
      const edges = entry.edges ? template.edges : template.links
      inline = plottedData([nodes, edges], statements)
    } else {
      inline = plottedData(template.data, statements)
      if (statements.size > 0 && Array.isArray(entry.dimensions)) {
        const { columns } = resolveDatasetColumns(entry, [], entry)
        if (
          !checkSeriesColumns(
            entry,
            index,
            "the series dimensions",
            "dimensions",
            columns,
            report,
            { reference: seriesAuthored, columns: dimensionsAuthored },
          )
        )
          return { statements: [...statements], inline, missing: true }
      }
    }
    const dataFailed = ["data", "links", "edges", "nodes"].some(
      (key) =>
        hasFailedBinding(failedRows, `series[${index}].${key}`) ||
        (index === 0 && hasFailedBinding(failedRows, `series.${key}`)),
    )
    if (
      dataFailed ||
      hasFailedComponentData(entry, authoredOption, failedRows) ||
      [...statements].some((query) => !results[query])
    )
      return { statements: [...statements], inline, missing: true }
    return { statements: [...statements], inline }
  })
}

/**
 * The column selected by an unbound click: its `encode.itemName`, else its
 * dimension on a category axis.
 */
const drawnDatasetDimension = (
  option: Record<string, unknown>,
  series: Record<string, unknown>,
  columns: { name?: string }[] | undefined,
): number | undefined => {
  const encode = isRecord(series.encode) ? series.encode : {}
  const indexOf = (value: unknown) =>
    columns && dimensionIndexOf(columns, asList(value)[0])
  if (encode.itemName !== undefined) return indexOf(encode.itemName)
  const axisType = (key: "xAxis" | "yAxis", index: unknown) => {
    const axis = asList(option[key])[typeof index === "number" ? index : 0]
    const type = isRecord(axis) ? axis.type : undefined
    // ECharts' own defaults: x a category axis, y a value axis.
    return type ?? (key === "xAxis" ? "category" : "value")
  }
  if (
    encode.x !== undefined &&
    axisType("xAxis", series.xAxisIndex) === "category"
  )
    return indexOf(encode.x)
  if (
    encode.y !== undefined &&
    axisType("yAxis", series.yAxisIndex) === "category"
  )
    return indexOf(encode.y)
  return undefined
}

export const buildCustomOption = (
  sanitized: Record<string, unknown>,
  statements: (StatementRows | null)[],
  live: boolean,
  // Clicks set a variable: bound items and dataset rows say what they are
  // drawn from.
  pickable = false,
): BuiltCustomOption => {
  const problems: BuiltCustomOption["problems"] =
    partialDatasetWarnings(statements)
  let fatal: OptionProblem | undefined
  const report: Report = (path, message, severity = "warning", wire) => {
    if (severity === "error" && path === "")
      fatal ??= { path, message, severity }
    else if (problems.length < 50)
      problems.push({
        path,
        message,
        severity,
        ...(wire === true && { structural: true as const }),
        ...(typeof wire === "string" && { wireMessage: wire }),
      })
  }
  const failedRows = new Set<string>()
  const tupleSources: TupleSources | undefined = pickable
    ? new WeakMap()
    : undefined
  const placeholders: { path: string; query: number | undefined }[] = []
  const bound = fillRows(
    sanitized,
    statements,
    {
      path: "",
      pickable,
      tupleSources,
      bound: (path, query) => placeholders.push({ path, query }),
    },
    (path, message, severity, wire) => {
      if (severity === "error") failedRows.add(path)
      report(path, message, severity, wire)
    },
  )
  if (fatal) return { option: {}, problems: [fatal] }
  const graphicBindings = placeholders.flatMap(({ path, query }) =>
    /^graphic($|[.[])/.test(path)
      ? [
          {
            path,
            query: query ?? -1,
            failed: query === undefined || hasFailedBinding(failedRows, path),
          },
        ]
      : [],
  )
  // Bound rows can carry links and image URLs too: make the drawn option
  // safe, not only the template.
  const filled = enforceSinks(bound as Record<string, unknown>, report)
  const invalidSankey = sankeyProblem(filled)
  if (invalidSankey) {
    return {
      option: {},
      problems: [
        {
          path: "",
          message: invalidSankey,
          severity: "error",
        },
      ],
    }
  }
  const base = filled
  const theirs: unknown = base.dataset
  const theirList: unknown[] = Array.isArray(theirs)
    ? (theirs as unknown[])
    : theirs
      ? [theirs]
      : []
  const reserved = new Set(statements.map((_, i) => datasetId(i)))
  const authoredDatasets = asList(sanitized.dataset)
  const kept = theirList.flatMap((dataset, index) => {
    if (
      isRecord(dataset) &&
      typeof dataset.id === "string" &&
      reserved.has(dataset.id)
    ) {
      report(
        "dataset",
        `Dataset id ${JSON.stringify(dataset.id)} is reserved for the cell's statements; use another id.`,
      )
      return []
    }
    return [{ dataset, authored: authoredDatasets[index], index }]
  })
  const keptDatasets = kept.map(({ dataset }) => dataset)
  const datasetIds = [
    ...reserved,
    ...keptDatasets.map((dataset) =>
      isRecord(dataset) && typeof dataset.id === "string"
        ? dataset.id
        : undefined,
    ),
  ]
  const datasets = [...datasetsOf(statements), ...keptDatasets]
  const plots = plotSourcesOf(
    base,
    sanitized,
    datasets,
    datasetIds,
    kept,
    failedRows,
    statements,
    report,
  )

  const tooltip = isRecord(base.tooltip)
    ? base.tooltip
    : base.tooltip === false
      ? { show: false }
      : {}
  const option = {
    useUTC: true,
    ...base,
    ...(plots.some(({ missing }) => missing) && {
      // Give broken series explicit empty data so ECharts cannot bind them to
      // another dataset or visit their broken transform chains.
      series: asList(base.series).map((series, i) =>
        plots[i]?.missing && isRecord(series)
          ? {
              ...series,
              data: [],
              ...(GRAPH_SERIES.has(String(series.type)) && {
                links: [],
                edges: [],
                nodes: [],
              }),
            }
          : series,
      ),
    }),
    dataset: datasets,
    tooltip: { ...tooltip, confine: true, renderMode: "richText" },
    ...(live ? { animation: false } : {}),
  }
  return { option, problems, plots, graphicBindings, tupleSources }
}

// ECharts copies the arrays in a dataset row (an ARRAY column): they match
// by their elements, every element and in full.
const sameCell = (drawn: unknown, clicked: unknown): boolean =>
  Object.is(drawn, clicked) ||
  (Array.isArray(drawn) &&
    Array.isArray(clicked) &&
    drawn.length === clicked.length &&
    drawn.every((item, k) => sameCell(item, clicked[k])))

type DatasetClick = { pick: Pick } | { blocked: true; ambiguous?: true }

/** Match the raw values of an ECharts mark against rows of its dataset. */
export const datasetClick = (
  option: Record<string, unknown>,
  statements: (StatementRows | null)[],
  seriesIndex: number,
  value: unknown,
  tupleSources?: TupleSources,
): DatasetClick | undefined => {
  const series = asList(option.series)[seriesIndex]
  if (!isRecord(series)) return undefined
  const datasets = asList(option.dataset)
  const datasetIds = datasets.map((dataset) =>
    isRecord(dataset) && typeof dataset.id === "string"
      ? dataset.id
      : undefined,
  )
  const binding = seriesDataset(series, datasets, datasetIds)
  if (!binding || "missing" in binding) return undefined
  const { root, derived } = binding
  const dataset = datasets[root]
  if (!isRecord(dataset)) return undefined
  if (root >= statements.length) {
    if (!tupleSources) return undefined
    const { source } = dataset
    const projection = Array.isArray(source) && tupleSources.get(source)
    if (
      !projection ||
      derived.length > 0 ||
      (series.seriesLayoutBy ?? dataset.seriesLayoutBy) === "row" ||
      !Array.isArray(value)
    )
      return { blocked: true }
    let matched: number | undefined
    for (const [row, tuple] of projection.rows.entries()) {
      if (!sameCell(tuple, value)) continue
      if (matched !== undefined) return { blocked: true, ambiguous: true }
      matched = row
    }
    if (matched === undefined) return { blocked: true }
    const { columns } = resolveDatasetColumns(dataset, [], series)
    const dimension = drawnDatasetDimension(option, series, columns)
    return {
      pick: pickOf(
        projection.statement,
        [matched],
        dimension === undefined ? undefined : projection.columns[dimension],
      ),
    }
  }

  if (series.seriesLayoutBy === "row" || !Array.isArray(value)) return undefined
  const statement = statements[root]
  if (!statement || value.length !== statement.columns.length) return undefined
  const { columns, missing } = resolveDatasetColumns(dataset, derived, series)
  if (missing) return undefined
  const numeric = numericColumns(statement)
  const rows: number[] = []
  statement.rows.forEach((row, r) => {
    const drawn = datasetRow(row, numeric)
    if (drawn.every((cell, k) => sameCell(cell, value[k]))) rows.push(r)
  })
  if (rows.length === 0) return undefined
  const dimension = drawnDatasetDimension(option, series, columns)
  const column =
    dimension === undefined
      ? undefined
      : columnIndexOf(statement.columns, statement.columns[dimension]?.name)
  return { pick: pickOf(root, rows, column) }
}

export const datasetPick = (
  option: Record<string, unknown>,
  statements: (StatementRows | null)[],
  seriesIndex: number,
  value: unknown,
): Pick | undefined => {
  const click = datasetClick(option, statements, seriesIndex, value)
  return click && "pick" in click ? click.pick : undefined
}
