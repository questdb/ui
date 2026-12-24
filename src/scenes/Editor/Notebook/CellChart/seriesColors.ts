import type { EChartsOption } from "echarts"
import type { ColorShape } from "../../../../types"
import {
  isHighlightHue,
  tokenOfHue,
  type HighlightHue,
} from "../../../../components/ResultGrid/highlight/types"
import type { SeriesColorRole } from "./chartTypes"

export const seriesHue = (
  colors: ColorShape,
  hue: HighlightHue | undefined,
  fallback: string,
) => (isHighlightHue(hue) ? colors[tokenOfHue(hue)] : fallback)

type SeriesBinding =
  | { column: string; partition?: string; group?: string | null }
  | { role: SeriesColorRole | "candle" | "volume" }

const SERIES_PREFIX = "notebook-series:"

export const notebookSeriesId = (index: number, binding: SeriesBinding) =>
  SERIES_PREFIX +
  JSON.stringify(
    "role" in binding
      ? [index, binding.role]
      : [index, binding.column, binding.partition, binding.group],
  )

export const notebookLegendKeys = (option: EChartsOption | undefined) =>
  (Array.isArray(option?.series) ? option.series : []).flatMap(
    ({ id, name }) =>
      typeof id === "string" &&
      id.startsWith(SERIES_PREFIX) &&
      typeof name === "string"
        ? [[name, id] as const]
        : [],
  )
