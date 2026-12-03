import { lerp } from "zrender/lib/tool/color.js"
import {
  isHighlightHue,
  tokenOfHue,
} from "../../../../components/ResultGrid/highlight/types"
import { withAlpha } from "../../../../theme"
import type { ColorShape } from "../../../../types/styled"

export type ColorRampKind =
  | "heatmap"
  | "scatter"
  | "countries"
  | "liquidityHeatmap"

export const colorRamp = (
  kind: ColorRampKind,
  colors: ColorShape,
  hue?: unknown,
): string[] => {
  if (isHighlightHue(hue)) {
    const strong = colors[tokenOfHue(hue)]
    return [lerp(0.24, [colors.surfaceInset, strong]), strong]
  }
  const base = colors.chartSeries1
  switch (kind) {
    case "heatmap":
      return [lerp(0.12, [colors.surfaceInset, base]), base]
    case "scatter":
      return [withAlpha(base, 0.25), base]
    case "countries":
      return [colors.chartMapLow, colors.contentAccent]
    case "liquidityHeatmap":
      return [
        withAlpha(base, 0.08),
        withAlpha(base, 0.55),
        base,
        colors.statusWarning,
      ]
  }
}
