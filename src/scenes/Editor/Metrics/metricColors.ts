import { darkColors, lightColors } from "../../../theme"
import { paletteOrder, paletteTokens } from "../../../theme/chartPalette"

export const metricColorTokens = paletteOrder
export type MetricColorToken = (typeof metricColorTokens)[number]

export const DEFAULT_METRIC_COLOR_TOKEN = paletteTokens.red

const legacyTokens = new Map<string, MetricColorToken>([
  ["dataSeries1", paletteTokens.red],
  ["dataSeries7", paletteTokens.green],
])
const hexToToken = new Map<string, MetricColorToken>()
for (const palette of [darkColors, lightColors]) {
  for (const token of metricColorTokens)
    hexToToken.set(palette[token].toLowerCase(), token)
  hexToToken.set(palette.dataSeries1.toLowerCase(), paletteTokens.red)
  hexToToken.set(palette.dataSeries7.toLowerCase(), paletteTokens.green)
}

export const toMetricColorToken = (stored: string): MetricColorToken => {
  const token = metricColorTokens.find((entry) => entry === stored)
  return (
    token ??
    legacyTokens.get(stored) ??
    hexToToken.get(stored.trim().toLowerCase()) ??
    DEFAULT_METRIC_COLOR_TOKEN
  )
}

export const getTokenForNewMetric = (
  usedTokens: MetricColorToken[],
  lastToken: MetricColorToken,
): MetricColorToken => {
  const candidates = metricColorTokens.filter((token) => token !== lastToken)
  const unused = candidates.filter((token) => !usedTokens.includes(token))
  const pool = unused.length > 0 ? unused : candidates
  return pool[Math.floor(Math.random() * pool.length)]
}
