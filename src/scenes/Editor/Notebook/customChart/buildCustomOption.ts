import { classifyColumn } from "../CellChart/inferChartConfig"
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
  query?: number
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

type Report = (
  path: string,
  message: string,
  severity?: OptionProblem["severity"],
) => void

// Where bound rows go (and the type of the series they go in), and whether
// their items carry picks.
type Binding = { path: string; pickable: boolean; seriesType?: string }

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
  statements: (StatementRows | null)[],
  binding: Binding,
  report: Report,
): unknown => {
  const { path } = binding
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
    return bindRows(spec, statements, binding, report)
  } catch (error) {
    report(
      path,
      `The rows could not be bound: ${error instanceof Error ? error.message : String(error)}`,
      "error",
    )
    return []
  }
}

const bindRows = (
  spec: RowsSpec,
  statements: (StatementRows | null)[],
  binding: Binding,
  report: Report,
): unknown => {
  const { path, pickable } = binding
  const query = spec.query ?? 0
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
    if (Number.isInteger(query) && query >= 0 && query < statements.length)
      report(
        path,
        `Dataset ${JSON.stringify(datasetId(query))} has no available result.`,
      )
    else
      report(
        path,
        `Dataset ${JSON.stringify(datasetId(query))} was not found. Choose an existing dataset or restore its query.`,
        "error",
      )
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
      // A tuple is drawn from its row's first column, its x.
      return rows.rows.map((row, r) =>
        pickedValue(
          idx.map((i) => cell(row, i)),
          r,
          idx[0],
        ),
      )
    }
    case "column": {
      // A column's value names nothing: it is drawn from no column.
      const i = col(spec.column, "column")
      return rows.rows.map((row, r) => pickedValue(cell(row, i), r))
    }
    case "value": {
      const i = col(spec.column, "column")
      return i < 0 || rows.rows.length === 0
        ? null
        : chartNumber(rows.rows[0][i])
    }
    case "items": {
      const nameIdx = col(spec.name, "name")
      const values = Array.isArray(spec.value) ? spec.value : [spec.value]
      const valueIdx = values.map((v) => col(v, "value"))
      // An item is drawn from its row's name.
      return rows.rows.map((row, r) =>
        picked(
          {
            name: nameIdx < 0 ? "" : toLabel(row[nameIdx]),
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
      if (pathIdx.some((i) => i < 0) || valueIdx < 0) return []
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
  if (Array.isArray(node))
    return node.map((n, i) =>
      fillRows(n, statements, { ...binding, path: `${path}[${i}]` }, report),
    )
  if (!isRecord(node)) return node
  const spec = rowsSpecOf(node)
  if (spec) return resolveRows(spec, statements, binding, report)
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
          { ...binding, path: path ? `${path}.${k}` : k, seriesType },
          report,
        ),
      ]),
  )
}

const checkEncodes = (
  series: Record<string, unknown>,
  seriesIndex: number,
  rows: StatementRows,
  id: string,
  report: Report,
) => {
  if (
    !isRecord(series.encode) ||
    series.dimensions ||
    series.seriesLayoutBy === "row"
  )
    return
  const names = new Set(rows.columns.map((c) => c.name))
  for (const [dim, value] of Object.entries(series.encode)) {
    for (const column of Array.isArray(value) ? value : [value]) {
      if (typeof column === "string" && !names.has(column))
        report(
          `series[${seriesIndex}].encode.${dim}`,
          `Column ${JSON.stringify(column)} is not in dataset ${id} (columns: ${[...names].join(", ")}).`,
        )
    }
  }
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
  dataset?: number
  inline: boolean
  missing?: true
}

export type BuiltCustomOption = {
  option: Record<string, unknown>
  problems: OptionProblem[]
  plots?: PlotSource[]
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

const asList = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : value === undefined ? [] : [value]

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
  | { dataset: number; root: number; derived: Record<string, unknown>[] }
  | { missing: string }

const datasetName = (id: unknown, index: unknown) =>
  typeof index === "number"
    ? `at index ${index}`
    : typeof id === "string"
      ? JSON.stringify(id)
      : "at index 0"

/** Resolve the effective dataset and its root using ECharts' index/ID precedence. */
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
  const effective = index
  let name = datasetName(series.datasetId, series.datasetIndex)
  if (!explicit && datasets.length === 0) return undefined
  const seen = new Set<number>()
  const derived: Record<string, unknown>[] = []
  while (index >= 0 && index < datasets.length && !seen.has(index)) {
    const dataset = datasets[index]
    if (!isRecord(dataset)) break
    if (dataset.transform == null && dataset.fromTransformResult == null)
      return { dataset: effective, root: index, derived }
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
    const query = spec.query ?? 0
    if (Number.isInteger(query) && query >= 0) statements.add(query)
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

const filterDimensions = (condition: unknown): (string | number)[] => {
  if (!isRecord(condition)) return []
  const branches = condition.and || condition.or
  if (branches) return asList(branches).flatMap(filterDimensions)
  if (condition.not) return filterDimensions(condition.not)
  const { dimension } = condition
  return typeof dimension === "number" || typeof dimension === "string"
    ? [dimension]
    : []
}

/** The built-in filter and sort preserve their input schema. Validate filter
 * bindings while the upstream schema is known, before ECharts applies them. */
const missingFilterDimension = (
  derived: Record<string, unknown>[],
  rows: StatementRows,
): string | number | undefined => {
  const names = new Set(rows.columns.map(({ name }) => name))
  for (let i = derived.length - 1; i >= 0; i--) {
    const dataset = derived[i]
    if (
      dataset.fromTransformResult != null &&
      dataset.fromTransformResult !== 0
    )
      return
    for (const transform of asList(dataset.transform)) {
      if (!isRecord(transform)) return
      if (transform.type === "sort") continue
      if (transform.type !== "filter") return
      for (const dimension of filterDimensions(transform.config)) {
        if (typeof dimension === "string" && names.has(dimension)) continue
        const position = Number(dimension)
        if (
          !Number.isInteger(position) ||
          position < 0 ||
          position >= rows.columns.length ||
          String(position) !== String(dimension)
        )
          return dimension
      }
    }
  }
}

const plotSourcesOf = (
  series: unknown,
  authoredSeries: unknown,
  datasets: unknown[],
  datasetIds: (string | undefined)[],
  authoredDatasets: unknown[],
  results: (StatementRows | null)[],
  report: Report,
): PlotSource[] => {
  const templates = asList(authoredSeries)
  return asList(series).map((entry, index) => {
    const statements = new Set<number>()
    const template = templates[index]
    if (!isRecord(entry) || !isRecord(template))
      return { statements: [], inline: false }
    const binding = seriesDataset(entry, datasets, datasetIds)
    if (binding && "missing" in binding) {
      report(`series[${index}].dataset`, binding.missing, "error")
      return { statements: [], inline: false, missing: true }
    }
    let inline: boolean
    if (binding) {
      if (binding.root < results.length) {
        statements.add(binding.root)
        inline = false
        const rows = results[binding.root]
        const missing =
          rows && binding.derived.length > 0
            ? missingFilterDimension(binding.derived, rows)
            : undefined
        if (missing != null) {
          report(
            `series[${index}].dataset`,
            `Filter column ${JSON.stringify(missing)} was not found in dataset ${JSON.stringify(datasetId(binding.root))}. Update the filter or restore the column in SQL.`,
            "error",
          )
          return { statements: [], inline: false, missing: true }
        }
        if (binding.dataset === binding.root && rows)
          checkEncodes(entry, index, rows, datasetId(binding.root), report)
      } else {
        const root = authoredDatasets[binding.root - results.length]
        inline = isRecord(root) && plottedData(root.source, statements, true)
      }
    } else if (typeof entry.type === "string" && GRAPH_SERIES.has(entry.type)) {
      const nodes = entry.data ? template.data : template.nodes
      const edges = entry.edges ? template.edges : template.links
      inline = plottedData([nodes, edges], statements)
    } else {
      inline = plottedData(template.data, statements)
    }
    return { statements: [...statements], inline, dataset: binding?.dataset }
  })
}

/**
 * Where a dataset-bound series' marks come from: the statement its rows are
 * of, and the column it draws them from, by name: its `encode.itemName`,
 * else its dimension on a category axis. An unbound click on its marks
 * selects that column.
 */
export const datasetSource = (
  option: Record<string, unknown>,
  statements: (StatementRows | null)[],
  seriesIndex: number,
): { datasetStatement: number; drawnColumn?: string } | undefined => {
  const series = asList(option.series)[seriesIndex]
  const datasets = asList(option.dataset)
  const datasetIds = datasets.map((d) =>
    isRecord(d) && typeof d.id === "string" ? d.id : undefined,
  )
  const binding = seriesDataset(series, datasets, datasetIds)
  const statement = binding && "root" in binding ? binding.root : undefined
  if (
    statement === undefined ||
    statement >= statements.length ||
    !isRecord(series)
  )
    return undefined
  const source = (drawnColumn: string | undefined) => ({
    datasetStatement: statement,
    ...(drawnColumn === undefined ? {} : { drawnColumn }),
  })
  const columns = statements[statement]?.columns ?? []
  const encode = isRecord(series.encode) ? series.encode : {}
  const nameOf = (value: unknown) => {
    const dim = asList(value)[0]
    if (typeof dim === "number") return columns[dim]?.name
    return columns.some((c) => c.name === dim) ? (dim as string) : undefined
  }
  if (encode.itemName !== undefined) return source(nameOf(encode.itemName))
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
    return source(nameOf(encode.x))
  if (
    encode.y !== undefined &&
    axisType("yAxis", series.yAxisIndex) === "category"
  )
    return source(nameOf(encode.y))
  return source(undefined)
}

export const buildCustomOption = (
  sanitized: Record<string, unknown>,
  statements: (StatementRows | null)[],
  live: boolean,
  // Clicks set a variable: bound items and dataset rows say what they are
  // drawn from.
  pickable = false,
): BuiltCustomOption => {
  const problems = partialDatasetWarnings(statements)
  let fatal: OptionProblem | undefined
  const report: Report = (path, message, severity = "warning") => {
    if (severity === "error" && path === "")
      fatal ??= { path, message, severity }
    else if (problems.length < 50) problems.push({ path, message, severity })
  }
  const bound = fillRows(sanitized, statements, { path: "", pickable }, report)
  if (fatal) return { option: {}, problems: [fatal] }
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
    return [{ dataset, authored: authoredDatasets[index] }]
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
    base.series,
    sanitized.series,
    datasets,
    datasetIds,
    kept.map(({ authored }) => authored),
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
          ? { ...series, data: [] }
          : series,
      ),
    }),
    dataset: datasets,
    tooltip: { ...tooltip, confine: true, renderMode: "richText" },
    ...(live ? { animation: false } : {}),
  }
  return { option, problems, plots }
}

/**
 * The pick of a clicked mark of a dataset-bound series: the rows of its
 * statement that hold exactly the clicked row's values (rows that match are
 * identical, so any column of them reads the same), drawn from the series'
 * item-name or category column.
 */
export const datasetPick = (
  option: Record<string, unknown>,
  statements: (StatementRows | null)[],
  seriesIndex: number,
  value: unknown,
): Pick | undefined => {
  const source = datasetSource(option, statements, seriesIndex)
  if (!source || !Array.isArray(value)) return undefined
  const statement = statements[source.datasetStatement]
  if (!statement || value.length !== statement.columns.length) return undefined
  const numeric = numericColumns(statement)
  const rows: number[] = []
  statement.rows.forEach((row, r) => {
    const drawn = datasetRow(row, numeric)
    if (drawn.every((cell, k) => Object.is(cell, value[k]))) rows.push(r)
  })
  if (rows.length === 0) return undefined
  const column =
    source.drawnColumn === undefined
      ? undefined
      : statement.columns.findIndex((c) => c.name === source.drawnColumn)
  return pickOf(source.datasetStatement, rows, column)
}
