import {
  paletteTokens as highlightHueTokens,
  paletteHueForToken,
  type PaletteHue as HighlightHue,
  type PaletteToken as HighlightColorToken,
} from "../../../theme/chartPalette"

export {
  paletteTokens as highlightHueTokens,
  paletteHues as highlightHues,
  paletteOrder as highlightColorTokens,
  isPaletteHue as isHighlightHue,
  type PaletteHue as HighlightHue,
  type PaletteToken as HighlightColorToken,
} from "../../../theme/chartPalette"

export const tokenOfHue = (hue: HighlightHue): HighlightColorToken =>
  highlightHueTokens[hue]

export const hueOfToken = (token: HighlightColorToken): HighlightHue =>
  paletteHueForToken(token) ?? "teal"

export const DEFAULT_RULE_COLOR: HighlightColorToken = "dataSeries2"
export const DEFAULT_BASE_COLOR: HighlightColorToken = "dataSeries3"

export type HighlightDisplay = "temporary" | "always"

// Where a match paints: its own cell, or every cell of the row. List order
// decides per cell, a row rule counting for each cell of its row.
export type HighlightAppliesTo = "cell" | "row"

export type RuleTarget =
  | { kind: "column"; name: string }
  | { kind: "allNumeric" }

export type ChangeUnit = "absolute" | "percent"

export type PreviousCondition =
  | { op: "gt" | "lt" | "changed" }
  | { op: "changedBy"; threshold: number; unit: ChangeUnit }

// A between range is either matched (solid) or used as a scale: the rule
// color at `from`, `highColor` at `to`, mixed in between, clamped beyond.
export type BetweenFill =
  | { kind: "solid" }
  | { kind: "gradient"; highColor: HighlightColorToken }

// A null bound is automatic: the column's current minimum for `from`, its
// current maximum for `to`, read from the result at evaluation time.
export type BetweenBound = number | string | null

export type ValueCondition =
  | { op: "gt" | "gte" | "lt" | "lte" | "eq"; value: number | string }
  | { op: "between"; from: BetweenBound; to: BetweenBound; fill: BetweenFill }
  | { op: "isNull" }
  | { op: "contains"; text: string }
  | { op: "matches"; pattern: string }

// A value takes the highest step it reaches (value >= from); below the
// lowest step it takes the rule's base color.
export type HighlightStep = {
  id: string
  from: number
  color: HighlightColorToken
}

type RuleBase = {
  id: string
  enabled: boolean
  display: HighlightDisplay
}

type TargetedRuleBase = RuleBase & {
  target: RuleTarget
  appliesTo: HighlightAppliesTo
}

// A row whose identity key was not in the previous result. It has no cell to
// point at, so it always paints the row and needs identity columns.
export type NewRowRule = RuleBase & {
  kind: "newRow"
  color: HighlightColorToken
}

export type PreviousRule = TargetedRuleBase & {
  kind: "previous"
  condition: PreviousCondition
  color: HighlightColorToken
}

export type ValueRule = TargetedRuleBase & {
  kind: "value"
  condition: ValueCondition
  color: HighlightColorToken
}

export type StepsRule = TargetedRuleBase & {
  kind: "steps"
  steps: HighlightStep[]
  baseColor: HighlightColorToken
}

export type TargetedRule = PreviousRule | ValueRule | StepsRule
export type HighlightRule = TargetedRule | NewRowRule

export type HighlightConfig = {
  // Null keeps the result's inferred identity. An empty list is explicit.
  identityColumns: string[] | null
  rules: HighlightRule[]
}

export type ResolvedHighlightConfig = HighlightConfig & {
  identityColumns: string[]
}

// `blend` mixes `color` toward another hue by `ratio` (0 = color, 1 = the
// other hue); only a gradient fill sets it.
type HighlightTint = {
  color: HighlightColorToken
  blend?: { color: HighlightColorToken; ratio: number }
}

export type CellHighlight = HighlightTint & {
  display: HighlightDisplay
  // The regular permanent tint visible beneath a temporary new-row flash.
  underlay?: HighlightTint
}

export type CellDirection = "up" | "down"

export type HighlightLookup = {
  background: (row: number, col: number) => CellHighlight | undefined
  row: (row: number) => CellHighlight | undefined
  direction: (row: number, col: number) => CellDirection | undefined
  hasDirection: (col: number) => boolean
}

export type MatchStats = {
  total: number
  matched: number
  added: number
  ambiguous: number
}

export type HighlightEvaluation = {
  lookup: HighlightLookup
  stats: MatchStats | null
}

export const EMPTY_HIGHLIGHT_LOOKUP: HighlightLookup = {
  background: () => undefined,
  row: () => undefined,
  direction: () => undefined,
  hasDirection: () => false,
}

export const defaultDisplayFor = (
  kind: HighlightRule["kind"],
): HighlightDisplay =>
  kind === "previous" || kind === "newRow" ? "temporary" : "always"
