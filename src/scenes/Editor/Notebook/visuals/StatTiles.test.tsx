// @vitest-environment jsdom
import React from "react"
import { fireEvent, screen } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import type { ColumnFormat } from "../../../../utils/formats/columnFormat"
import {
  STAT_CALCULATIONS,
  type StatCalculation,
  type VisualConfig,
} from "../CellChart/chartTypes"
import { pickLiteral, type Pick } from "../interactions/selection"
import { StatTiles, statTiles } from "./StatTiles"
import { statementResultsOf, type StatementRows } from "./statementRows"
import { sparklinePointsOf } from "../../../../components/ResultGrid/cellVisuals"

it.each([32, 20_000])("reports the full row total of %s tiles", (count) => {
  // Given a one-tile-per-row visual whose result may be capped
  const query = "SELECT reading FROM measurements"
  const visual: VisualConfig = { type: "stat", columns: { value: "reading" } }
  const results = statementResultsOf(
    {
      results: [
        {
          type: "dql",
          query,
          columns: [{ name: "reading", type: "INT" }],
          dataset: Array.from({ length: Math.min(count, 10_000) }, (_, i) => [
            i,
          ]),
          count,
        },
      ],
      activeResultIndex: 0,
      timestamp: 1,
    },
    [query],
  )
  if (results.kind !== "settled") throw new Error("Expected a settled result")

  // When the display budget limits the number of tiles
  const read = statTiles(visual, results.statements)

  // Then the notice uses the query's total instead of the fetched row count
  expect(read.tiles).toHaveLength(24)
  expect(read.limitNotice).toBe(
    `Showing 24 of ${count.toLocaleString("en-US")} tiles.`,
  )
})

function renderSeries(
  calculation: StatCalculation,
  type: string,
  values: ReadonlyArray<StatementRows["rows"][number][number]>,
  format?: ColumnFormat,
) {
  const visual: VisualConfig = {
    type: "stat",
    columns: { value: "reading" },
    statSeries: { calculation },
  }
  const read = statTiles(visual, [
    { columns: [{ name: "reading", type }], rows: values.map((v) => [v]) },
  ])
  renderComponent(
    <StatTiles
      visual={visual}
      read={read}
      formats={format ? { reading: format } : {}}
    />,
  )
}

it.each(STAT_CALCULATIONS)(
  "keeps adjacent LONG readings distinct for %s",
  (calculation) => {
    // Given two adjacent integers that round to the same double
    const expected: Record<StatCalculation, string> = {
      latest: "9,007,199,254,740,993",
      min: "9,007,199,254,740,992",
      max: "9,007,199,254,740,993",
      mean: "9,007,199,254,740,992.5",
    }

    // When the user reads the selected series calculation
    renderSeries(calculation, "LONG", ["9007199254740992", "9007199254740993"])

    // Then the headline retains every displayed digit
    expect(screen.getByText(expected[calculation])).toBeVisible()
  },
)

it.each([
  ["LONG", ["9007199254740993", null, "-9007199254740992"], "0.5"],
  ["LONG", [1, "9007199254740993"], "4,503,599,627,370,497"],
  [
    "LONG",
    ["9007199254740993", "9007199254740993", "9007199254740994"],
    "9,007,199,254,740,993.33",
  ],
  ["DECIMAL(2,1)", ["0.1", "0.2", "0.2"], "0.1667"],
  ["DECIMAL(4,2)", ["0.01", "0.04"], "0.025"],
  ["DECIMAL(9,4)", ["0.0001", "0.0002"], "0.00015"],
  [
    "DECIMAL(18,17)",
    ["1.00000000000000001", "-1.00000000000000000"],
    "0.000000000000000005",
  ],
  [
    "DECIMAL(38,18)",
    ["1.000000000000000001", "-1.000000000000000000"],
    "0.0000000000000000005",
  ],
  [
    "DECIMAL(76,38)",
    [`1.${"0".repeat(37)}1`, `-1.${"0".repeat(38)}`],
    `0.${"0".repeat(38)}5`,
  ],
  ["BYTE", [-128, 127], "-0.5"],
  ["SHORT", [-32768, 32767], "-0.5"],
  ["INT", [-2147483648, 2147483647], "-0.5"],
  ["BOOLEAN", [true, null, false], "0.5"],
  ["FLOAT", [1.25, 3.25], "2.25"],
  ["DOUBLE", [0.1, 0.2], "0.15"],
] as const)("shows the mean of %s readings %j", (type, values, expected) => {
  // Given a series containing numeric readings and optional SQL nulls
  // When the tile displays its mean
  renderSeries("mean", type, values)

  // Then it rounds only the result for display and counts only the readings
  expect(screen.getByText(expected)).toBeVisible()
})

it("rounds the exact DECIMAL mean to the configured number of places", () => {
  // Given two readings that average to just below a price rounding boundary
  const values = [
    "9007199254740992.014999999999999999",
    "9007199254740992.015000000000000000",
  ]

  // When the user displays the mean as a price
  renderSeries("mean", "DECIMAL(38,18)", values, { kind: "price", prefix: "$" })

  // Then the fraction below half a cent rounds down
  expect(screen.getByText("$9,007,199,254,740,992.01")).toBeVisible()
})

it("rounds a repeating DECIMAL mean at the configured percent precision", () => {
  // Given three readings whose mean is just below the threshold for 13%
  const values = [
    "0.124999999999999999",
    "0.125000000000000000",
    "0.125000000000000000",
  ]

  // When the tile displays the mean as a whole percent
  renderSeries("mean", "DECIMAL(18,18)", values, {
    kind: "percent",
    decimals: 0,
  })

  // Then the original digits keep the ratio on the 12% side of the boundary
  expect(screen.getByText("12%")).toBeVisible()
})

it("gives SQL NULL and literal placeholder tiles different accessible labels", () => {
  const visual: VisualConfig = {
    type: "stat",
    columns: { label: "station", value: "reading" },
    statSeries: { calculation: "latest" },
  }
  const statements: StatementRows[] = [
    {
      columns: [
        { name: "station", type: "VARCHAR" },
        { name: "reading", type: "INT" },
      ],
      rows: [
        [null, 7],
        ["(null)", 7],
      ],
    },
  ]
  const literalFor = (pick: Pick) => pickLiteral(pick, "station", statements)
  const onSelect = vi.fn(literalFor)
  renderComponent(
    <StatTiles
      visual={visual}
      read={statTiles(visual, statements)}
      formats={{}}
      onSelect={onSelect}
      pickLiteral={literalFor}
    />,
  )

  fireEvent.click(screen.getByRole("button", { name: "(null) 7" }))
  fireEvent.click(screen.getByRole("button", { name: '"(null)" 7' }))
  expect(onSelect.mock.calls.map(([pick]) => literalFor(pick))).toEqual([
    "null",
    "'(null)'",
  ])
})

it("keeps each array reading at its own place across the tile, as the grid does", () => {
  // Given ARRAY histories whose NaN elements arrive as null: gaps before,
  // between and after the readings, and one with a single reading
  const gaps = [null, 1, null, null, 5, 5, null, 3, null]
  const visual: VisualConfig = {
    type: "stat",
    columns: { label: "site", value: "latest", sparkline: "history" },
  }
  const read = statTiles(visual, [
    {
      columns: [
        { name: "site", type: "SYMBOL" },
        { name: "latest", type: "DOUBLE" },
        { name: "history", type: "ARRAY", dim: 1, elemType: "DOUBLE" },
      ],
      rows: [
        ["A", 3, gaps],
        ["B", 4, [null, 4, null]],
      ],
    },
  ])
  const points = (value: string | null | undefined) =>
    (value ?? "")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((point) => point.split(",").map(Number))

  // When the tiles draw their sparklines
  renderComponent(<StatTiles visual={visual} read={read} formats={{}} />)
  const [gapped, single] = Array.from(
    document.querySelectorAll<HTMLElement>('[data-hook="stat-tile"]'),
  )

  // Then x is the array position over 8 slots, and y stays in the tile's
  // band: 28 - (v - 1) / (5 - 1) * 26
  const drawn = points(gapped.querySelector("polyline")?.getAttribute("points"))
  expect(drawn).toEqual([
    [12.5, 28],
    [50, 2],
    [62.5, 2],
    [87.5, 15],
  ])
  // And the grid cell draws the same array at the same x positions
  expect(drawn.map(([x]) => x)).toEqual(
    points(sparklinePointsOf(gaps)).map(([x]) => x),
  )
  // And a single reading draws no line and keeps the centred layout
  expect(single.querySelector("svg")).toBeNull()
  expect(getComputedStyle(single).justifyContent).toBe("center")
})
