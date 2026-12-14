// @vitest-environment jsdom
import React from "react"
import { fireEvent, screen } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import type { StatementRows } from "./statementRows"

const counter = vi.hoisted(() => ({ bucketState: 0 }))
vi.mock("./stateSegments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./stateSegments")>()
  return {
    ...actual,
    bucketState: (...args: Parameters<typeof actual.bucketState>) => {
      counter.bucketState++
      return actual.bucketState(...args)
    },
  }
})

import { UptimeBars } from "./UptimeBars"
import { readStateSegments } from "./stateSegments"

const T0 = Date.parse("2024-01-01T00:00:00Z")
const VISUAL = { type: "uptime" as const }

// The segments of `lanes` lanes, read as the visual's outcome reads them.
const segments = (lanes: number) => {
  const read = readStateSegments(VISUAL, statement(lanes))
  if (typeof read === "string") throw new Error(read)
  return read
}

const statement = (lanes: number): StatementRows => ({
  columns: [
    { name: "ts", type: "TIMESTAMP" },
    { name: "lane", type: "SYMBOL" },
    { name: "state", type: "SYMBOL" },
  ],
  rows: Array.from({ length: lanes * 48 }, (_, i) => [
    new Date(T0 + (i % 48) * 3_600_000).toISOString(),
    `svc-${Math.floor(i / 48)}`,
    i % 7 === 0 ? "down" : "up",
  ]),
})

it("redraws only the lanes whose hovered bar changed", () => {
  renderComponent(<UptimeBars read={segments(5)} visual={VISUAL} />)
  const lanes = Array.from(document.querySelectorAll("[data-lane-index]"))
  expect(lanes).toHaveLength(5)
  const barsPerLane = lanes[0].querySelectorAll("i").length
  const enter = (lane: number, bar: number) => {
    const before = counter.bucketState
    fireEvent.mouseOver(lanes[lane].querySelectorAll("i")[bar])
    return counter.bucketState - before
  }
  // Moving within a lane redraws that lane's bars only.
  expect(enter(0, 10)).toBe(barsPerLane)
  expect(enter(0, 11)).toBe(barsPerLane)
  // Moving to another lane redraws the lane left and the lane entered.
  expect(enter(3, 5)).toBe(2 * barsPerLane)
  // Re-entering the same bar redraws nothing.
  expect(enter(3, 5)).toBe(0)
  expect(document.querySelectorAll("[data-lane-index] i")).toHaveLength(
    5 * barsPerLane,
  )
})

it("calculates separate uptime for an SQL NULL lane and an empty VARCHAR lane", () => {
  // Given simultaneously reported Up and Down states from distinct lane values.
  const visual = {
    ...VISUAL,
    columns: { time: "ts", end: "end", lane: "lane", state: "state" },
    stateMappings: [
      { value: "up", countsAs: "up" as const },
      { value: "down", countsAs: "down" as const },
    ],
  }
  const read = readStateSegments(visual, {
    columns: [
      { name: "ts", type: "TIMESTAMP" },
      { name: "end", type: "TIMESTAMP" },
      { name: "lane", type: "VARCHAR" },
      { name: "state", type: "SYMBOL" },
    ],
    rows: [
      ["2024-01-01T00:00:00Z", "2024-01-01T01:00:00Z", null, "up"],
      ["2024-01-01T00:00:00Z", "2024-01-01T01:00:00Z", "", "down"],
    ],
  })
  if (typeof read === "string") throw new Error(read)
  const onSelect = vi.fn()
  // When Uptime renders the result and the operator selects both lanes.
  renderComponent(
    <UptimeBars
      read={read}
      visual={visual}
      pickLiteral={() => "selection"}
      onSelect={onSelect}
    />,
  )
  const lanes = screen.getAllByRole("button")
  lanes.forEach((lane) => fireEvent.click(lane))

  // Then the values have separate percentages and selections target their own rows.
  expect(lanes).toHaveLength(2)
  expect(screen.getByText("100 % uptime")).toBeVisible()
  expect(screen.getByText("0.00 % uptime")).toBeVisible()
  expect(onSelect.mock.calls).toEqual([
    [{ statement: 0, rows: [0], column: 2 }],
    [{ statement: 0, rows: [1], column: 2 }],
  ])
})

it("opens a lower lane's bucket card above its bars, inside the pane", () => {
  // Given two lanes, the second at the bottom of the pane
  renderComponent(<UptimeBars read={segments(2)} visual={VISUAL} />)
  const root = document.querySelector<HTMLElement>('[data-hook="uptime-bars"]')
  const [top, bottom] = Array.from(
    document.querySelectorAll<HTMLElement>("[data-lane-index]"),
  )
  if (!root || !top || !bottom) throw new Error("uptime not rendered")
  vi.spyOn(root, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 400, 200),
  )
  vi.spyOn(top, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 40, 400, 70),
  )
  vi.spyOn(bottom, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 120, 400, 70),
  )

  // When the pointer rests on a bar of the top lane, then of the bottom lane
  fireEvent.mouseOver(top.querySelectorAll("i")[10])
  expect(top).not.toHaveAttribute("data-card-above")
  fireEvent.mouseOut(top.querySelectorAll("i")[10])
  fireEvent.mouseOver(bottom.querySelectorAll("i")[10])

  // Then the bottom lane's card opens upwards, over its own heading
  expect(bottom).toHaveAttribute("data-card-above")
  const card = bottom.lastElementChild
  expect(card && getComputedStyle(card).top).toBe("auto")
})

it.each([
  ["TIMESTAMP", "000000", "000500", "001000"],
  ["TIMESTAMP_NS", "000000001", "000000002", "000000003"],
])(
  "counts short Down and Up intervals equally for %s",
  (type, first, middle, last) => {
    // Given two equal intervals, with an explicit end or one inferred from the next observation
    const visual = {
      ...VISUAL,
      stateMappings: [
        { value: "Down", countsAs: "down" as const },
        { value: "Up", countsAs: "up" as const },
      ],
    }
    const timestamp = (fraction: string) => `2024-01-12T12:00:00.${fraction}Z`
    for (const explicit of [false, true]) {
      const config = {
        ...visual,
        columns: {
          time: "ts",
          state: "state",
          ...(explicit && { end: "end" }),
        },
      }
      const read = readStateSegments(config, {
        columns: [
          { name: "ts", type },
          { name: "state", type: "SYMBOL" },
          ...(explicit ? [{ name: "end", type }] : []),
        ],
        rows: [
          [timestamp(middle), "Up", ...(explicit ? [timestamp(last)] : [])],
          [timestamp(first), "Down", ...(explicit ? [timestamp(middle)] : [])],
        ],
      })
      if (typeof read === "string") throw new Error(read)
      // When reading the historical lane
      const view = renderComponent(<UptimeBars visual={visual} read={read} />)
      // Then half the covered time was available and both endpoints use the UTC clock.
      expect(screen.getByText("50.00 % uptime")).toBeVisible()
      const digits = first.replace(/0+$/, "")
      expect(
        screen.getByText(
          `2024-01-12 12:00:00${digits ? `.${digits}` : ""} UTC`,
        ),
      ).toBeVisible()
      view.unmount()
    }
  },
)

it.each([
  ["2024-01-02", false],
  ["2024-01-03", true],
  ["2024-01-04", false],
] as const)("dates the inferred interval relative to %s", (today, live) => {
  // Given daily state changes whose final interval ends on January 3
  const read = readStateSegments(VISUAL, {
    columns: [
      { name: "ts", type: "TIMESTAMP" },
      { name: "state", type: "SYMBOL" },
    ],
    rows: [
      ["2024-01-01T00:00:00Z", "up"],
      ["2024-01-02T00:00:00Z", "down"],
    ],
  })
  if (typeof read === "string") throw new Error(read)
  const clock = vi
    .spyOn(Date, "now")
    .mockReturnValue(Date.parse(today + "T00:00:00Z"))
  try {
    // When the operator reads the time range
    renderComponent(<UptimeBars read={read} visual={VISUAL} />)
    // Then only a range ending near the current time gets relative labels.
    expect(
      screen.getByText(live ? "Now" : "2024-01-03 00:00:00 UTC"),
    ).toBeVisible()
    expect(
      screen.getByText(live ? "2 days ago" : "2024-01-01 00:00:00 UTC"),
    ).toBeVisible()
  } finally {
    clock.mockRestore()
  }
})
