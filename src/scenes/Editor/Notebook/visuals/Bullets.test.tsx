// @vitest-environment jsdom
import React from "react"
import { screen } from "@testing-library/react"
import { expect, it } from "vitest"
import { renderComponent } from "../../../../test/component"
import type { ColumnFormat } from "../../../../utils/formats/columnFormat"
import type { VisualConfig } from "../CellChart/chartTypes"
import { Bullets, bulletRows } from "./Bullets"

function renderBullet(
  type: string,
  value: string | number | boolean | null,
  limit: string | number | boolean | null,
  format?: ColumnFormat,
) {
  const visual: VisualConfig = {
    type: "bullet",
    columns: { value: "reading", target: "budget" },
  }
  const read = bulletRows(visual, {
    columns: [
      { name: "reading", type },
      { name: "budget", type },
    ],
    rows: [[value, limit]],
  })
  if ("error" in read) throw new Error(read.error)
  return renderComponent(
    <Bullets
      visual={visual}
      read={read}
      formats={format ? { reading: format } : {}}
    />,
  )
}

it.each([
  ["LONG", "9007199254740992", "9007199254740993", "100.0%", "1"],
  ["LONG", "-9007199254740992", "-9007199254740993", "100.0%", "-1"],
  [
    "DECIMAL(38,18)",
    "1.000000000000000002",
    "1.000000000000000001",
    "100.0%",
    "-0.000000000000000001",
  ],
  ["DECIMAL(4,2)", "2.20", "3.10", "71.0%", "0.90"],
  ["DOUBLE", 1.1, 1.2, "91.7%", "0.1"],
  ["BOOLEAN", true, false, "—", "-1"],
] as const)(
  "shows the %s reading %s, its limit and their signed difference",
  (type, value, limit, usage, headroom) => {
    // Given a measured value and target in the same column type
    const measured = value === true ? "1" : String(value)
    const target = limit === false ? "0" : String(limit)

    // When the user reads the Bullet summary and its details
    renderBullet(type, value, limit)

    // Then the distance from the target retains the digits in the readings
    expect(
      screen.getByText(`of ${target}`).parentElement?.textContent,
    ).toContain(`${measured} of ${target}`)
    expect(
      screen.getAllByRole("definition").map((dd) => dd.textContent),
    ).toEqual([measured, target, usage, headroom])
  },
)

it.each([
  [1234.56789, "1,234.57"],
  [1e-120, `0.${"0".repeat(119)}1`],
])("uses automatic DOUBLE precision for headroom of %s", (limit, expected) => {
  // Given a DOUBLE whose fraction has no fixed SQL scale
  // When headroom is displayed using automatic number formatting
  renderBullet("DOUBLE", 0, limit, { kind: "number" })

  // Then the derived value uses the same precision as the limit
  const readings = screen.getAllByRole("definition")
  expect(readings[1].textContent).toBe(expected)
  expect(readings[3].textContent).toBe(expected)
})

it("applies the value format and threshold to the exact LONG in both parts of the Bullet", () => {
  // Given a reading one unit below the breach threshold
  const format: ColumnFormat = {
    decimals: 0,
    suffix: " B",
    baseTone: "positive",
    thresholds: [{ value: 9_007_199_254_740_996, tone: "negative" }],
  }

  // When both the reading and its limit require full LONG precision
  renderBullet("LONG", "9007199254740995", "9007199254740997", format)

  // Then its status, headline and headroom agree
  expect(screen.getByText("OK")).toBeVisible()
  expect(
    screen.getByText("of 9,007,199,254,740,997 B").parentElement,
  ).toHaveTextContent("9,007,199,254,740,995 B of 9,007,199,254,740,997 B")
  expect(
    screen
      .getAllByRole("definition")
      .map((dd) => dd.textContent)
      .slice(0, 4),
  ).toEqual([
    "9,007,199,254,740,995 B",
    "9,007,199,254,740,997 B",
    "100.0%",
    "2 B",
  ])
})

it.each([
  ["124999999999999999", "12%", "12.5%"],
  ["-123499999999999999", "-12%", "-12.3%"],
] as const)(
  "rounds usage of %s at each displayed precision",
  (value, summary, details) => {
    // Given a LONG fraction one unit short of a percent rounding boundary
    // When the Bullet shows the used fraction to zero and one decimal place
    renderBullet("LONG", value, "1000000000000000000")

    // Then neither rounds the operands before dividing
    expect(screen.getByText(`· ${summary}`)).toBeVisible()
    expect(screen.getAllByRole("definition")[2]).toHaveTextContent(details)
  },
)

it("keeps a standalone LONG measurement when the limit is missing", () => {
  // Given a row with only a measurement
  // When the Bullet is read without a limit
  renderBullet("LONG", "9007199254740993", null)

  // Then both readings are exact and the limit details are absent
  expect(
    screen.getByText("9007199254740993", { selector: "span" }),
  ).toBeVisible()
  expect(screen.getAllByRole("definition").map((dd) => dd.textContent)).toEqual(
    ["9007199254740993"],
  )
})
