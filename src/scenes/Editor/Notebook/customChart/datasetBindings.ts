import { dimensionIndexOf } from "../../../../utils/questdb/columnBindings"
import { isRecord } from "../../../../utils/values"

const dimensionName = (value: unknown): string | undefined =>
  typeof value === "string" ||
  typeof value === "number" ||
  typeof value === "boolean"
    ? String(value)
    : undefined

export const asList = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : value === undefined ? [] : [value]

/** The columns exposed by a dataset, including authored dimension aliases. */
const dimensionsOf = (
  dataset: Record<string, unknown>,
  overrides?: Record<string, unknown>,
) => {
  const dimensions = overrides?.dimensions ?? dataset.dimensions
  if (Array.isArray(dimensions))
    return dimensions.map((dimension: unknown) => {
      const name = isRecord(dimension) ? dimension.name : dimension
      return { name: dimensionName(name) }
    })
  const { source } = dataset
  if (isRecord(source)) return Object.keys(source).map((name) => ({ name }))
  if (!Array.isArray(source)) return
  const first: unknown = source.find((row: unknown) => row != null)
  if (isRecord(first)) return Object.keys(first).map((name) => ({ name }))
  if (!Array.isArray(first)) return
  const layout = overrides?.seriesLayoutBy ?? dataset.seriesLayoutBy
  const leading: unknown[] =
    layout === "row"
      ? source.map((row: unknown) => {
          const cells: unknown[] = Array.isArray(row) ? row : []
          return cells[0]
        })
      : first
  const header = overrides?.sourceHeader ?? dataset.sourceHeader
  const sample = leading
    .slice(0, 10)
    .filter((value) => value != null && value !== "-")
  const hasNames =
    header == null || header === "auto"
      ? sample.length > 0 && sample.every((value) => typeof value === "string")
      : header === true || header === 1
  return leading.map((value) => ({
    name: hasNames ? (dimensionName(value) ?? "") : undefined,
  }))
}

const PRESERVES_DIMENSIONS = new Set(["filter", "sort"])

const transformDimensions = (config: unknown): unknown[] => {
  if (Array.isArray(config)) return config.flatMap(transformDimensions)
  if (!isRecord(config)) return []
  if (config.and || config.or || config.not)
    return transformDimensions(config.and || config.or || config.not)
  return typeof config.dimension === "string" ||
    typeof config.dimension === "number"
    ? [config.dimension]
    : []
}

/** Walk the same dataset chain for every consumer. Filter, sort and chains
 * of either use one lookup. Both built-in transforms preserve dimensions. */
export const resolveDatasetColumns = (
  dataset: Record<string, unknown>,
  derived: readonly Record<string, unknown>[],
  series: Record<string, unknown>,
) => {
  const columns = dimensionsOf(dataset)
  for (const stage of derived.slice().reverse()) {
    if (stage.fromTransformResult != null && stage.fromTransformResult !== 0)
      return {}
    for (const transform of asList(stage.transform)) {
      if (
        !isRecord(transform) ||
        typeof transform.type !== "string" ||
        !PRESERVES_DIMENSIONS.has(transform.type) ||
        !columns
      )
        return {}
      const missing = transformDimensions(transform.config).find(
        (reference) => dimensionIndexOf(columns ?? [], reference, true) < 0,
      )
      if (missing !== undefined)
        return { missing: { reference: missing, transform: transform.type } }
    }
  }
  return { columns: dimensionsOf(dataset, series) ?? columns }
}

export const missingSeriesColumn = (
  series: Record<string, unknown>,
  columns: { name?: string }[],
) => {
  const references = isRecord(series.encode)
    ? Object.values(series.encode).flatMap((item) => {
        const values = asList(item)
        // A single negative position disables the encoding in ECharts.
        return values.length === 1 &&
          typeof values[0] === "number" &&
          values[0] < 0
          ? []
          : values
      })
    : []
  if (series.type === "custom" && series.renderItem === "footprint") {
    const payload = isRecord(series.itemPayload) ? series.itemPayload : {}
    references.push(payload.buy ?? "buy", payload.sell ?? "sell")
    if (payload.poc != null) references.push(payload.poc)
  }
  return references.find(
    (name) =>
      (typeof name === "number" || typeof name === "string") &&
      dimensionIndexOf(columns, name) < 0,
  )
}

export const missingLabelColumns = (
  series: Record<string, unknown>,
  columns: { name?: string }[],
): string[] => {
  const states = [series, series.emphasis, series.blur, series.select]
  const names = new Set<string>()
  for (const state of states) {
    if (!isRecord(state)) continue
    for (const label of [state.label, state.endLabel]) {
      if (!isRecord(label) || typeof label.formatter !== "string") continue
      for (const [, name] of label.formatter.matchAll(/\{@([^}]+)\}/g)) {
        if (!/^\[\d*\]$/.test(name) && dimensionIndexOf(columns, name) < 0)
          names.add(name)
      }
    }
  }
  return [...names]
}
