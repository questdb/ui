import type { StatementRows } from "./statementRows"
import { hasStateMappings } from "../CellChart/chartTypes"
import type { ColumnDefinition } from "../../../../utils/questdb/types"
import { classifyColumn } from "../CellChart/inferChartConfig"
import type {
  VisualColumns,
  VisualConfig,
  VisualType,
} from "../CellChart/chartTypes"

export type RoleKind =
  | "numeric"
  | "categorical"
  | "temporal"
  | "array"
  | "any"
  | "timestamp"

const matchesRole = (kind: RoleKind, column: ColumnDefinition) =>
  (kind === "timestamp" &&
    ["TIMESTAMP", "TIMESTAMP_NS"].includes(column.type.toUpperCase())) ||
  kind === "any" ||
  (kind === "array"
    ? column.type.toUpperCase() === "ARRAY"
    : classifyColumn(column) === kind)

export type RoleSpec = {
  role: Exclude<keyof VisualColumns, "path">
  label: string
  accepts: RoleKind
  optional?: boolean
}

export type VisualOption = "range" | "animateDigits"

export type VisualSpec = {
  type: VisualType
  label: string
  // The query shape, in a sentence.
  shape: string
  roles: RoleSpec[]
  columnsTitle: string
  details?: { title: string; roles: RoleSpec["role"][] }
  // Text columns from outer to inner level (treemap, sunburst).
  path?: boolean
  options: VisualOption[]
  // A row-capped result: refused, with why, when a prefix of the rows would
  // draw a wrong total, duration or flow; "draw" when what a prefix shows is
  // still correct. Checked once, before the visual is built
  // (incompleteResultProblem).
  partialResult: { refuse: string } | "draw"
}

const value = (): RoleSpec => ({
  role: "value",
  label: "Value",
  accepts: "numeric",
})

const label = (): RoleSpec => ({
  role: "label",
  label: "Label",
  accepts: "categorical",
})

const stateRoles: RoleSpec[] = [
  { role: "time", label: "State start time", accepts: "timestamp" },
  {
    role: "lane",
    label: "Split into rows by",
    accepts: "categorical",
    optional: true,
  },
  { role: "state", label: "State", accepts: "any" },
  {
    role: "end",
    label: "State end time (optional)",
    accepts: "timestamp",
    optional: true,
  },
]

const flowRoles: RoleSpec[] = [
  { role: "from", label: "From", accepts: "categorical" },
  { role: "to", label: "To", accepts: "categorical" },
  value(),
]

export const isHierarchyVisual = (type: VisualType) =>
  type === "treemap" || type === "sunburst"

const hierarchySettings = {
  columnsTitle: "Hierarchy",
  roles: [
    value(),
    {
      role: "change",
      label: "Color by (optional)",
      accepts: "numeric",
      optional: true,
    },
  ],
  path: true,
  options: [],
  partialResult: {
    refuse:
      "The query returned only part of its rows. Aggregate by path in SQL or reduce the result before drawing this hierarchy.",
  },
} satisfies Pick<
  VisualSpec,
  "columnsTitle" | "roles" | "path" | "options" | "partialResult"
>

export const VISUAL_CATALOG: VisualSpec[] = [
  {
    type: "stat",
    label: "Stat tiles",
    shape:
      "One tile per row of the selected source: a value with its label, and optionally a change and a line of context.",
    columnsTitle: "Tile",
    details: {
      title: "Tile details",
      roles: ["caption", "change", "sparkline"],
    },
    roles: [
      label(),
      value(),
      {
        role: "caption",
        label: "Caption",
        accepts: "any",
        optional: true,
      },
      {
        role: "change",
        label: "Change (a fraction, 0.012 = +1.2%)",
        accepts: "numeric",
        optional: true,
      },
      {
        role: "sparkline",
        label: "Sparkline (history array)",
        accepts: "array",
        optional: true,
      },
    ],
    options: ["animateDigits"],
    partialResult: "draw",
  },
  {
    type: "gauge",
    label: "Gauge",
    shape:
      "The first row's value on a scale. Colour bands come from the value column's format thresholds.",
    columnsTitle: "Metric",
    roles: [{ ...label(), optional: true }, value()],
    options: ["range"],
    partialResult: "draw",
  },
  {
    type: "bullet",
    label: "Bullet bars",
    shape:
      "One bar per row: a value against its target, such as usage against a limit.",
    columnsTitle: "Measure and target",
    roles: [
      label(),
      value(),
      {
        role: "target",
        label: "Target",
        accepts: "numeric",
        optional: true,
      },
    ],
    options: ["range"],
    partialResult: "draw",
  },
  {
    type: "orderBook",
    label: "Order book",
    shape:
      "One row per price level, with a side column identifying bids and asks. Prices are sorted from best to worst.",
    columnsTitle: "Price levels",
    roles: [
      {
        role: "price",
        label: "Price",
        accepts: "numeric",
      },
      { role: "size", label: "Size", accepts: "numeric" },
    ],
    options: ["animateDigits"],
    partialResult: "draw",
  },
  {
    type: "uptime",
    label: "Uptime",
    shape:
      "Map states to Up or Down to calculate uptime. Other states and gaps are excluded.",
    columnsTitle: "State transitions",
    roles: stateRoles,
    options: [],
    partialResult: {
      refuse:
        "Uptime requires a complete result. Narrow the time window or aggregate the query.",
    },
  },
  {
    type: "stateTimeline",
    label: "State timeline",
    shape:
      "Each bar starts at the state start time. Without an end time, it continues until the next observation in that row.",
    columnsTitle: "State transitions",
    roles: stateRoles,
    options: [],
    partialResult: {
      refuse:
        "A state timeline requires a complete result. Narrow the time window or aggregate the query.",
    },
  },
  {
    type: "treemap",
    label: "Treemap",
    shape: "Each rectangle is sized by its group’s total value.",
    ...hierarchySettings,
  },
  {
    type: "sunburst",
    label: "Sunburst",
    shape:
      "Text columns from the inner to the outer ring, and a value that sizes each leaf.",
    ...hierarchySettings,
  },
  {
    type: "sankey",
    label: "Sankey",
    shape: "One row per flow: from, to and how much.",
    columnsTitle: "Flow",
    roles: flowRoles,
    options: [],
    partialResult: {
      refuse:
        "The query returned only part of its rows. Aggregate flows in SQL or reduce the result before drawing this Sankey chart.",
    },
  },
  {
    type: "graph",
    label: "Graph",
    shape:
      "One row per link: from, to and its weight. Nodes are sized by their total flow.",
    columnsTitle: "Links",
    roles: flowRoles,
    options: [],
    partialResult: {
      refuse:
        "The query returned only part of its rows. Aggregate links in SQL or reduce the result before drawing.",
    },
  },
  {
    type: "chord",
    label: "Chord",
    shape: "One row per flow: from, to and how much, drawn around a circle.",
    columnsTitle: "Flow",
    roles: flowRoles,
    options: [],
    partialResult: {
      refuse:
        "The query returned only part of its rows. Aggregate links in SQL or reduce the result before drawing.",
    },
  },
  {
    type: "map",
    label: "World map",
    shape: "",
    columnsTitle: "Location",
    roles: [
      { role: "region", label: "Country", accepts: "categorical" },
      { ...value(), label: "Color by" },
    ],
    options: [],
    partialResult: {
      refuse:
        "Country totals require complete results. Aggregate by country in SQL or narrow the query.",
    },
  },
  {
    type: "liquidityHeatmap",
    label: "Liquidity heatmap",
    shape:
      "Time and price buckets with a value per cell. An optional price-line column supplies one price per time bucket.",
    columnsTitle: "Heatmap cells",
    details: { title: "Price overlay", roles: ["line"] },
    roles: [
      {
        role: "time",
        label: "Time",
        accepts: "temporal",
      },
      {
        role: "price",
        label: "Price",
        accepts: "numeric",
      },
      value(),
      { role: "line", label: "Price line", accepts: "numeric", optional: true },
    ],
    options: [],
    partialResult: {
      refuse:
        "Liquidity heatmap requires a complete set of buckets. Narrow the query or aggregate into larger buckets in SQL.",
    },
  },
  {
    type: "volumeProfile",
    label: "Volume profile",
    shape: "",
    columnsTitle: "Data",
    roles: [
      { role: "price", label: "Price", accepts: "numeric" },
      { role: "value", label: "Volume", accepts: "numeric" },
      {
        role: "group",
        label: "Split by",
        accepts: "categorical",
        optional: true,
      },
    ],
    options: [],
    partialResult: {
      refuse:
        "Volume profile requires a complete result to calculate the point of control. Aggregate by price in SQL or narrow the query.",
    },
  },
  {
    type: "footprint",
    label: "Footprint",
    shape:
      "Use one row per bar and price level, with separate buy and sell volumes.",
    columnsTitle: "Price levels",
    details: { title: "Volume", roles: ["buy", "sell"] },
    roles: [
      {
        role: "time",
        label: "Bar time",
        accepts: "temporal",
      },
      {
        role: "price",
        label: "Price level",
        accepts: "numeric",
      },
      {
        role: "buy",
        label: "Buy",
        accepts: "numeric",
      },
      {
        role: "sell",
        label: "Sell",
        accepts: "numeric",
      },
    ],
    options: [],
    partialResult: {
      refuse:
        "Footprint requires every price level of every bar to find each bar's point of control. Narrow the time range or use larger price levels in SQL.",
    },
  },
  {
    type: "planTree",
    label: "Query plan",
    shape:
      "Choose an EXPLAIN result; the plan is drawn as a tree of operators.",
    columnsTitle: "Query plan",
    roles: [
      {
        role: "text",
        label: "Plan column",
        accepts: "any",
      },
    ],
    options: [],
    partialResult: "draw",
  },
]

export const visualSpecOf = (type: VisualType): VisualSpec =>
  VISUAL_CATALOG.find((s) => s.type === type) ?? VISUAL_CATALOG[0]

const seriesStatSpec: VisualSpec = {
  ...visualSpecOf("stat"),
  shape:
    "Use all readings for one tile, or split them into tiles by a column. Choose a time column to order readings by timestamp. Otherwise, tiles use query order.",
  roles: [
    {
      role: "label",
      label: "Split into tiles by",
      accepts: "categorical",
      optional: true,
    },
    value(),
    { role: "time", label: "Time", accepts: "temporal", optional: true },
  ],
  details: undefined,
  partialResult: {
    refuse:
      "The result was truncated. Narrow the query so each tile includes all its readings.",
  },
}

const tradeFootprintSpec: VisualSpec = {
  ...visualSpecOf("footprint"),
  shape: "Use one row per trade for a single instrument.",
  columnsTitle: "Trades",
  roles: [
    { role: "time", label: "Trade time", accepts: "timestamp" },
    { role: "price", label: "Price", accepts: "numeric" },
    { role: "value", label: "Quantity", accepts: "numeric" },
    { role: "group", label: "Side", accepts: "any" },
  ],
  details: undefined,
  partialResult: {
    refuse:
      "The result was truncated. Narrow the time range so each bar includes all its trades.",
  },
}

const pointMapSpec: VisualSpec = {
  ...visualSpecOf("map"),
  partialResult: "draw",
  roles: [
    { role: "lat", label: "Latitude", accepts: "numeric" },
    { role: "lon", label: "Longitude", accepts: "numeric" },
    { ...label(), label: "Label (optional)", optional: true },
    { ...value(), label: "Size by (optional)", optional: true },
  ],
}

export const mapModeOf = (visual: VisualConfig, mapped: VisualColumns) =>
  visual.mapMode ?? (mapped.lat && mapped.lon ? "points" : "countries")

export const specForVisual = (visual: VisualConfig): VisualSpec => {
  if (visual.type === "footprint" && visual.footprintTrades)
    return tradeFootprintSpec
  if (visual.type === "map" && visual.mapMode === "points") return pointMapSpec
  if (visual.type === "stat" && visual.statSeries) return seriesStatSpec
  return visualSpecOf(visual.type)
}

// Maps saved before the mode selector inferred the view from coordinate columns.
const legacyMapRoles: RoleSpec[] = [
  { role: "region", label: "Country", accepts: "categorical" },
  ...pointMapSpec.roles
    .slice(0, 2)
    .map((role) => ({ ...role, optional: true })),
  { ...label(), optional: true },
  value(),
]

const ROLE_ALIASES: Partial<Record<RoleSpec["role"], string[]>> = {
  time: ["ts", "timestamp"],
  from: ["source", "src"],
  to: ["target", "dst"],
  target: ["limit", "budget", "max"],
  price: ["lvl"],
  size: ["volume"],
  text: ["QUERY PLAN"],
  region: ["country"],
}

// Older configurations can omit column mappings. Use a conventional name or
// the only compatible column. Ambiguous roles need a selection in the drawer.
export const visualColumnsOf = (
  visual: VisualConfig,
  columns: ColumnDefinition[],
): VisualColumns => {
  const mapped = { ...visual.columns }
  if (visual.footprintTrades) return mapped
  if (visual.type === "volumeProfile") {
    const { price, value, group } = mapped
    return {
      ...(price && { price }),
      ...(value && { value }),
      ...(group && { group }),
    }
  }
  if (visual.type === "orderBook") {
    for (const role of ["price", "size"] as const) {
      if (
        !visual.book &&
        !mapped[role] &&
        columns.some((column) => column.name === role)
      )
        mapped[role] = role
    }
    return mapped
  }
  if (visual.type === "map" && visual.mapMode) {
    const active = new Set(
      specForVisual(visual).roles.map(
        (role) => role.role as keyof VisualColumns,
      ),
    )
    for (const key of Object.keys(mapped) as (keyof VisualColumns)[])
      if (!active.has(key)) delete mapped[key]
  }
  if (visual.source !== undefined) return mapped
  const spec = specForVisual(visual)
  const legacyMap = visual.type === "map" && !visual.mapMode
  const roles = legacyMap ? legacyMapRoles : spec.roles
  for (const { role, accepts } of roles) {
    if (
      mapped[role] !== undefined ||
      role === "group" ||
      (spec.path && role === "change")
    )
      continue
    const aliases =
      visual.mapMode === "points" && role === "lat"
        ? ["latitude"]
        : visual.mapMode === "points" && role === "lon"
          ? ["longitude", "lng"]
          : (ROLE_ALIASES[role] ?? [])
    const match = [role, ...aliases].find((name) =>
      columns.some(
        (column) => column.name === name && matchesRole(accepts, column),
      ),
    )
    if (match) mapped[role] = match
  }
  const used = new Set(Object.values(mapped).flat())
  for (const { role, accepts, optional } of roles) {
    if (
      mapped[role] !== undefined ||
      optional ||
      (visual.type === "map" && visual.mapMode === "points")
    )
      continue
    const candidates = columns.filter(
      (column) => !used.has(column.name) && matchesRole(accepts, column),
    )
    if (candidates.length === 1) {
      mapped[role] = candidates[0].name
      used.add(candidates[0].name)
    }
  }
  if (hasStateMappings(visual.type) && mapped.state && !mapped.lane) {
    const lanes = columns.filter(
      (c) => !used.has(c.name) && matchesRole("categorical", c),
    )
    if (lanes.length === 1) mapped.lane = lanes[0].name
  }
  if (legacyMap && mapped.lat && mapped.lon) mapped.label ??= mapped.region
  if (spec.path && mapped.path === undefined) {
    const levels = columns.filter(
      (column) => classifyColumn(column) === "categorical",
    )
    if (levels.length === 1) mapped.path = [levels[0].name]
  }
  return mapped
}

/** Components drawn in HTML rather than as a chart: no picture of them. */
export const HTML_VISUAL_TYPES: ReadonlySet<string> = new Set([
  "stat",
  "bullet",
  "orderBook",
  "uptime",
  "planTree",
])

/**
 * Why a visual is not drawn from its result: the result was capped at the
 * row limit and the visual's catalog entry refuses a prefix of the rows.
 */
export const incompleteResultProblem = (
  visual: VisualConfig,
  statements: readonly (StatementRows | null)[],
): string | undefined => {
  const main = statements[visual.source ?? 0]
  if (!main?.partial) return
  const resolved =
    visual.type === "map" && !visual.mapMode
      ? {
          ...visual,
          mapMode: mapModeOf(visual, visualColumnsOf(visual, main.columns)),
        }
      : visual
  const policy = specForVisual(resolved).partialResult
  return policy === "draw" ? undefined : policy.refuse
}
