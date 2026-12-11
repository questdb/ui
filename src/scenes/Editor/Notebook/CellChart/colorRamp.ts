import { lerp } from "zrender/lib/tool/color.js"
import {
  paletteColor,
  isPaletteHue,
  type PaletteHue,
} from "../../../../theme/chartPalette"
import { withAlpha } from "../../../../theme"
import type { ColorShape } from "../../../../types/styled"

export type ColorRampKind =
  | "heatmap"
  | "scatter"
  | "countries"
  | "liquidityHeatmap"

export const defaultScaleHue = (kind: ColorRampKind): PaletteHue =>
  kind === "countries" ? "pink" : "blue"

export const colorRamp = (
  kind: ColorRampKind,
  colors: ColorShape,
  hue?: unknown,
): string[] => {
  const selected = isPaletteHue(hue) ? hue : defaultScaleHue(kind)
  const strong = paletteColor(colors, selected)
  switch (kind) {
    case "heatmap":
      return [lerp(0.12, [colors.surfaceInset, strong]), strong]
    case "scatter":
      return [withAlpha(strong, 0.25), strong]
    case "countries":
      return [lerp(0.35, [colors.surfaceInset, strong]), strong]
    case "liquidityHeatmap":
      return selected === "blue"
        ? [
            withAlpha(strong, 0.08),
            withAlpha(strong, 0.55),
            strong,
            paletteColor(colors, "amber"),
          ]
        : [lerp(0.24, [colors.surfaceInset, strong]), strong]
  }
}
