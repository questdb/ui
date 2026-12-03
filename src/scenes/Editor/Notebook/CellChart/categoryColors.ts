import type { HighlightHue } from "../../../../components/ResultGrid/highlight/types"
import type { ChartType, VisualType } from "./chartTypes"

export type QueryCategoryColor = {
  column: string
  // Pie has no metric binding. A partition pin applies to one Y column.
  metric?: string
  value: string
  color: HighlightHue
}

export type VisualCategoryBinding = {
  source: number
  // The grouping column, or the From endpoint when To is also present.
  column: string
  to?: string
}

export type VisualCategoryColor = VisualCategoryBinding & {
  value: string | null
  color: HighlightHue
}

export type VolumeBarColor = { source: number; color: HighlightHue }

export const PARTITION_TYPES: readonly ChartType[] = [
  "line",
  "area",
  "stepLine",
  "stepArea",
  "bar",
  "stackedBar",
  "scatter",
]

export const isNodeVisual = (type: VisualType) =>
  type === "graph" || type === "sankey" || type === "chord"

export const queryCategoryKey = (value: string, metric?: string) =>
  JSON.stringify([value, metric])

export const visualCategoryKey = (binding: VisualCategoryBinding) =>
  JSON.stringify([binding.source, binding.column, binding.to])

export const visualCategoryColors = (
  entries: readonly VisualCategoryColor[] = [],
  { source, column, to }: VisualCategoryBinding,
) =>
  entries.filter(
    (pin) => pin.source === source && pin.column === column && pin.to === to,
  )

export const visualCategoryHues = (
  entries: readonly VisualCategoryColor[] | undefined,
  binding: VisualCategoryBinding,
) =>
  new Map(
    visualCategoryColors(entries, binding).map(({ value, color }) => [
      value,
      color,
    ]),
  )

export const categoryLabel = (value: string | null, separateNull = false) => {
  if (value === null) return "SQL NULL"
  if (value === "") return separateNull ? "Empty text" : "Blank"
  const reserved = separateNull
    ? ["Empty text", "SQL NULL", "(NULL)", "(empty text)"]
    : ["Blank"]
  return reserved.includes(value) ||
    value.trim() !== value ||
    value.startsWith('"') ||
    /[\n\r\t]/.test(value)
    ? JSON.stringify(value)
    : value
}
