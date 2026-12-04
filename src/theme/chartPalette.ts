import type { ColorShape } from "../types/styled"

export const paletteTokens = {
  blue: "dataSeries9",
  red: "dataNegative",
  amber: "dataSeries3",
  purple: "dataSeries6",
  olive: "dataSeries10",
  pink: "dataSeries8",
  green: "dataPositive",
  orange: "dataSeries5",
  teal: "dataSeries2",
  lime: "dataSeries4",
} as const satisfies Record<string, keyof ColorShape>

export type PaletteHue = keyof typeof paletteTokens
export type PaletteToken = (typeof paletteTokens)[PaletteHue]
export const paletteHues = Object.keys(paletteTokens) as PaletteHue[]
export const paletteOrder = paletteHues.map((hue) => paletteTokens[hue])

export const isPaletteHue = (value: unknown): value is PaletteHue =>
  typeof value === "string" && Object.hasOwn(paletteTokens, value)

export const paletteColor = (colors: ColorShape, hue: PaletteHue) =>
  colors[paletteTokens[hue]]

export const paletteHueForToken = (token: PaletteToken) =>
  paletteHues.find((hue) => paletteTokens[hue] === token)

export const paletteHueForColor = (colors: ColorShape, color: string) =>
  paletteHues.find((hue) => paletteColor(colors, hue) === color)

export const paletteLabel = (hue: PaletteHue) =>
  `Color ${paletteHues.indexOf(hue) + 1}`
