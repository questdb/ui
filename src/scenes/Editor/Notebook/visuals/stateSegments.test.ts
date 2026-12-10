import { describe, expect, it } from "vitest"
import {
  bucketLanes,
  bucketState,
  latestStateByLane,
  readStateSegments,
  uptimeByLane,
} from "./stateSegments"
import type { StatementRows } from "./statementRows"

it("does not infer end times when an explicitly bound end column is missing", () => {
  const frame = {
    columns: [
      { name: "time", type: "TIMESTAMP" },
      { name: "lane", type: "SYMBOL" },
      { name: "state", type: "SYMBOL" },
    ],
    rows: [
      ["2026-01-01T00:00:00Z", "db", "up"],
      ["2026-01-01T00:01:00Z", "db", "down"],
    ],
  }
  expect(
    readStateSegments({ type: "uptime", columns: { end: "end_time" } }, frame),
  ).toContain('end: column "end_time" not found')
  expect(readStateSegments({ type: "stateTimeline" }, frame)).toMatchObject({
    lanes: ["db"],
  })
})

it.each(["stateTimeline", "uptime"] as const)(
  "draws a single %s from a timestamp and a state value",
  (type) => {
    const read = readStateSegments(
      { type },
      {
        columns: [
          { name: "ts", type: "TIMESTAMP_NS" },
          { name: "mode", type: "SYMBOL" },
        ],
        rows: [
          ["2026-01-01T00:00:00Z", "moving"],
          ["2026-01-01T00:01:00Z", "parked"],
        ],
      },
    )
    expect(read).toMatchObject({
      lanes: ["mode"],
      states: ["moving", "parked"],
    })
  },
)

it("keeps the latest state per lane, preferring the last row on a tie", () => {
  // Given interleaved segments and two reports at the newest timestamp
  const segments = [
    { lane: "west", state: "down", start: BigInt(5), end: BigInt(7) },
    { lane: "east", state: "up", start: BigInt(2), end: BigInt(4) },
    { lane: "west", state: "up", start: BigInt(1), end: BigInt(5) },
    { lane: "west", state: "degraded", start: BigInt(5), end: BigInt(8) },
  ]

  // When computing current state, then older samples cannot replace newer ones
  expect(latestStateByLane(segments)).toEqual(
    new Map([
      ["west", "degraded"],
      ["east", "up"],
    ]),
  )
})

const HOUR = BigInt(3_600_000_000_000)
const at = (h: number) => new Date(Date.UTC(2026, 0, 1, h)).toISOString()

it("counts overlapping intervals of the same state once in hover buckets", () => {
  const bucket = bucketLanes(
    {
      from: BigInt(0),
      to: BigInt(6),
      lanes: ["db"],
      states: ["down"],
      segments: [
        { lane: "db", state: "down", start: BigInt(0), end: BigInt(6) },
        { lane: "db", state: "down", start: BigInt(0), end: BigInt(6) },
      ],
    },
    1,
  ).get("db")?.[0]
  expect(bucket?.time.get("down")).toBe(BigInt(6))
})

const states = (data: [number, string, string][]): StatementRows => ({
  columns: [
    { name: "ts", type: "TIMESTAMP" },
    { name: "lane", type: "SYMBOL" },
    { name: "state", type: "SYMBOL" },
  ],
  rows: data.map(([h, lane, state]) => [at(h), lane, state]),
})

describe("readStateSegments", () => {
  it("lasts each state until the lane's next row and sorts lanes naturally", () => {
    // Given
    const rows = states([
      [0, "R-10", "up"],
      [0, "R-2", "up"],
      [2, "R-2", "down"],
      [4, "R-2", "up"],
    ])

    // When
    const read = readStateSegments({ type: "uptime" }, rows)

    // Then
    if (typeof read === "string") throw new Error(read)
    expect(read.lanes).toEqual(["R-2", "R-10"])
    const down = read.segments.find((s) => s.state === "down")
    expect(down && (down.end - down.start) / HOUR).toBe(BigInt(2))
  })

  it("names a missing column", () => {
    // Given / When
    const read = readStateSegments(
      { type: "uptime", columns: { lane: "robot" } },
      states([[0, "a", "up"]]),
    )

    // Then
    expect(read).toContain("lane")
  })
})

describe("uptime buckets", () => {
  const mappings = new Map([
    ["up", { value: "up", countsAs: "up" as const }],
    ["down", { value: "down", countsAs: "down" as const }],
    ["offline", { value: "offline", countsAs: "down" as const }],
    ["maintenance", { value: "maintenance", countsAs: "exclude" as const }],
  ])
  it("colours a bucket by its worst state and counts uptime by time", () => {
    // Given 4 hours: up, down for one hour, up
    const read = readStateSegments(
      { type: "uptime" },
      states([
        [0, "db", "up"],
        [1, "db", "down"],
        [2, "db", "up"],
        [4, "db", "up"],
      ]),
    )
    if (typeof read === "string") throw new Error(read)

    // When split into hourly buckets (the newest row stands for one more
    // hour, the median gap between rows)
    const buckets = bucketLanes(read, 5).get("db") ?? []

    // Then
    expect(buckets.map((b) => bucketState(b, mappings))).toEqual([
      "up",
      "down",
      "up",
      "up",
      "up",
    ])
    expect(uptimeByLane(read.segments, mappings).get("db")).toBeCloseTo(0.8)
  })

  it("counts a lane's newest sample, also when every lane has one there", () => {
    // Given two hosts sampled hourly, one down at the newest sample
    const read = readStateSegments(
      { type: "uptime" },
      states([
        [0, "a", "up"],
        [1, "a", "down"],
        [0, "b", "up"],
        [1, "b", "up"],
      ]),
    )
    if (typeof read === "string") throw new Error(read)

    // When / Then the down sample shows in the last bucket and the uptime
    expect(
      (bucketLanes(read, 2).get("a") ?? []).map((b) =>
        bucketState(b, mappings),
      ),
    ).toEqual(["up", "down"])
    expect(uptimeByLane(read.segments, mappings).get("a")).toBeCloseTo(0.5)
    expect(uptimeByLane(read.segments, mappings).get("b")).toBe(1)
  })

  it("counts overlapping coverage once and treats any simultaneous bad state as down", () => {
    const uptime = uptimeByLane(
      [
        { lane: "db", state: "offline", start: BigInt(40), end: BigInt(60) },
        { lane: "db", state: "up", start: BigInt(0), end: BigInt(60) },
        { lane: "db", state: "down", start: BigInt(30), end: BigInt(50) },
        { lane: "replica", state: "up", start: BigInt(30), end: BigInt(60) },
        { lane: "invalid", state: "up", start: BigInt(60), end: BigInt(30) },
      ],
      mappings,
    )
    expect(uptime.get("db")).toBe(0.5)
    expect(uptime.get("replica")).toBe(1)
    expect(uptime.has("invalid")).toBe(false)
  })

  it("excludes gaps, unmapped values and explicitly excluded states from uptime", () => {
    // Given a lane with 50 up, 5 down, 5 excluded, an unknown state and a gap
    const segments = [
      { lane: "db", state: "up", start: BigInt(0), end: BigInt(50) },
      { lane: "db", state: "down", start: BigInt(50), end: BigInt(55) },
      { lane: "db", state: "maintenance", start: BigInt(55), end: BigInt(60) },
      { lane: "db", state: "running", start: BigInt(65), end: BigInt(70) },
      { lane: "other", state: "running", start: BigInt(0), end: BigInt(70) },
    ]
    // When / Then only classified time contributes
    expect(uptimeByLane(segments, mappings)).toEqual(new Map([["db", 50 / 55]]))
  })

  it("selects the longest outage even in a mostly healthy bar, otherwise the longest observed state", () => {
    // Given a short outage among longer stretches
    const time = new Map([
      ["up", BigInt(90)],
      ["offline", BigInt(1)],
      ["down", BigInt(2)],
      ["unknown", BigInt(95)],
    ])
    // When / Then outages take precedence even when shorter
    expect(
      bucketState({ from: BigInt(0), to: BigInt(200), time }, mappings),
    ).toBe("down")
    time.delete("down")
    time.delete("offline")
    expect(
      bucketState({ from: BigInt(0), to: BigInt(200), time }, mappings),
    ).toBe("unknown")
    time.clear()
    expect(
      bucketState({ from: BigInt(0), to: BigInt(200), time }, mappings),
    ).toBeNull()
  })
})
