import { paletteColor } from "../../../../theme/chartPalette"
import type { ColorShape } from "../../../../types/styled"
import { stateTime } from "./stateTime"
import { visualColumnsOf } from "./visualCatalog"
import type { StateMapping, VisualConfig } from "../CellChart/chartTypes"
import { columnIndex, type StatementRows } from "./statementRows"
import { categoryKey, legacyCategoryOfKey } from "../CellChart/categories"

// States over time, per lane, as the state timeline and the uptime bars read
// them: rows of (time, lane, state[, end]). Without an end column a state
// lasts until the lane's next row; a lane's last state lasts until the end of
// the range, which runs one sampling step (the median gap between a lane's
// rows) past the newest row, so the newest sample counts.

export const stateColor = (
  mapping: StateMapping | undefined,
  colors: ColorShape,
) => paletteColor(colors, mapping?.color ?? "blue")

export type StateMappings = ReadonlyMap<string, StateMapping>
export type StateLane = string

// Saved state mappings keep their text key. A legacy blank mapping applies
// to both NULL and empty text even though their buckets stay separate.
export const stateMapping = (mappings: StateMappings, state: string) =>
  mappings.get(legacyCategoryOfKey(state))

// A lane's state from start to end, in epoch nanoseconds.
export type Span = {
  lane: StateLane
  state: string
  start: bigint
  end: bigint
}

export type Segment = Span & {
  // The row the segment was read from.
  row: number
}

export type StateSegments = {
  lanes: StateLane[]
  states: string[]
  segments: Segment[]
  // The lane column, and the rows each lane was read from.
  laneColumn: number
  laneRows: ReadonlyMap<StateLane, number[]>
  from: bigint
  to: bigint
}

export const naturalOrder = (a: string, b: string) =>
  a.localeCompare(b, undefined, { numeric: true })

export const readStateSegments = (
  visual: VisualConfig,
  rows: StatementRows | null,
): StateSegments | string => {
  if (!rows || rows.rows.length === 0) return "The query returned no rows."
  const c = visualColumnsOf(visual, rows.columns)
  const names = () => rows.columns.map((x) => x.name).join(", ")
  const timeIdx = columnIndex(rows, c.time)
  const endIdx = c.end !== undefined ? columnIndex(rows, c.end) : -1
  const laneIdx = columnIndex(rows, c.lane)
  const stateIdx = columnIndex(rows, c.state)
  for (const [idx, role, set] of [
    [timeIdx, "time", c.time],
    [laneIdx, "lane", c.lane],
    [stateIdx, "state", c.state],
    [endIdx, "end", c.end],
  ] as const) {
    if (idx < 0 && (set !== undefined || (role !== "end" && role !== "lane")))
      return !set
        ? `Choose a column for ${role}.`
        : `${role}: column ${JSON.stringify(set)} not found. Columns: ${names()}.`
  }

  const laneRows = new Map<StateLane, number[]>()
  const open: (Omit<Segment, "end"> & { end: bigint | null })[] = []
  rows.rows.forEach((row, index) => {
    const start = stateTime(row[timeIdx])
    if (start === null) return
    const lane = categoryKey(
      laneIdx < 0 ? rows.columns[stateIdx].name : row[laneIdx],
    )
    const read = laneRows.get(lane)
    if (read) read.push(index)
    else laneRows.set(lane, [index])
    open.push({
      lane,
      state: categoryKey(row[stateIdx]),
      start,
      end: endIdx >= 0 ? stateTime(row[endIdx]) : null,
      row: index,
    })
  })
  if (open.length === 0) return "No row has a valid time."
  const byLane = new Map<StateLane, typeof open>()
  for (const s of open) {
    const lane = byLane.get(s.lane)
    if (lane) lane.push(s)
    else byLane.set(s.lane, [s])
  }
  for (const list of byLane.values())
    list.sort((a, b) => compareTime(a.start, b.start))
  const step = open.some((s) => s.end === null)
    ? samplingStep(byLane)
    : BigInt(0)
  let from = open[0].start
  let to = from
  for (const s of open) {
    from = minTime(from, s.start)
    to = maxTime(to, s.end ?? s.start + step)
  }
  const segments: Segment[] = []
  for (const list of byLane.values()) {
    list.forEach((s, i) =>
      segments.push({ ...s, end: s.end ?? list[i + 1]?.start ?? to }),
    )
  }
  return {
    lanes: [...byLane.keys()].sort((a, b) =>
      naturalOrder(legacyCategoryOfKey(a), legacyCategoryOfKey(b)),
    ),
    states: [...new Set(segments.map((s) => s.state))],
    segments,
    laneColumn: laneIdx < 0 ? stateIdx : laneIdx,
    laneRows,
    from,
    to,
  }
}

const compareTime = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0)
const minTime = (a: bigint, b: bigint) => (a < b ? a : b)
const maxTime = (a: bigint, b: bigint) => (a > b ? a : b)

// The median gap between consecutive rows of a lane, over every lane: how
// long one sample stands for. A single sample of each lane stands for 1 ms.
const samplingStep = (byLane: Map<StateLane, { start: bigint }[]>): bigint => {
  const gaps: bigint[] = []
  for (const list of byLane.values())
    for (let i = 1; i < list.length; i++) {
      const gap = list[i].start - list[i - 1].start
      if (gap > 0) gaps.push(gap)
    }
  if (gaps.length === 0) return BigInt(1_000_000)
  gaps.sort(compareTime)
  return gaps[Math.floor(gaps.length / 2)]
}

export const latestStateByLane = (segments: Span[]): Map<StateLane, string> => {
  const latest = new Map<StateLane, Span>()
  for (const segment of segments) {
    const previous = latest.get(segment.lane)
    if (!previous || segment.start >= previous.start)
      latest.set(segment.lane, segment)
  }
  return new Map([...latest].map(([lane, segment]) => [lane, segment.state]))
}

export type Bucket = {
  from: bigint
  to: bigint
  /** Nanoseconds spent in each state inside the bucket. */
  time: Map<string, bigint>
}

/** Splits [from, to) into equal buckets and adds up each lane's state time. */
export const bucketLanes = (
  read: Pick<StateSegments, "lanes" | "states" | "from" | "to"> & {
    segments: Span[]
  },
  count: number,
): Map<StateLane, Bucket[]> => {
  const duration = maxTime(read.to - read.from, BigInt(1))
  const n = Math.max(1, Math.min(Number(duration), Math.floor(count)))
  const bucketCount = BigInt(n)
  const boundary = (index: number) =>
    read.from + (BigInt(index) * duration) / bucketCount
  const out = new Map<StateLane, Bucket[]>()
  for (const lane of read.lanes) {
    out.set(
      lane,
      Array.from({ length: n }, (_, i) => ({
        from: boundary(i),
        to: boundary(i + 1),
        time: new Map(),
      })),
    )
  }
  const coveredUntil = new Map<StateLane, Map<string, bigint>>()
  for (const s of [...read.segments].sort((a, b) =>
    compareTime(a.start, b.start),
  )) {
    const buckets = out.get(s.lane)
    if (!buckets || s.end <= s.start) continue
    const lane = coveredUntil.get(s.lane) ?? new Map<string, bigint>()
    coveredUntil.set(s.lane, lane)
    const start = maxTime(s.start, lane.get(s.state) ?? s.start)
    if (s.end <= start) continue
    lane.set(s.state, s.end)
    const first = Math.max(
      0,
      Number(((start - read.from) * bucketCount) / duration),
    )
    const last = Math.min(
      n - 1,
      Number(((s.end - read.from) * bucketCount) / duration),
    )
    for (let i = first; i <= last; i++) {
      const b = buckets[i]
      const overlap = minTime(s.end, b.to) - maxTime(start, b.from)
      if (overlap > 0)
        b.time.set(s.state, (b.time.get(s.state) ?? BigInt(0)) + overlap)
    }
  }
  return out
}

/** An outage takes priority. Within the same priority, duration wins. */
export const bucketState = (
  bucket: Bucket,
  mappings: StateMappings,
): string | null => {
  let selected: string | null = null
  let longest = BigInt(0)
  let hasOutage = false
  for (const [state, duration] of bucket.time) {
    if (duration <= 0) continue
    const outage = stateMapping(mappings, state)?.countsAs === "down"
    if (
      (outage && !hasOutage) ||
      (outage === hasOutage && duration > longest)
    ) {
      selected = state
      longest = duration
      hasOutage = outage
    }
  }
  return selected
}

/** Union of classified intervals, with downtime winning any overlap. */
export const uptimeByLane = (
  segments: Span[],
  mappings: StateMappings,
): Map<StateLane, number> => {
  const totals = new Map<
    StateLane,
    { covered: bigint; coveredTo: bigint; down: bigint; downTo: bigint }
  >()
  for (const { lane, state, start, end } of [...segments].sort((a, b) =>
    compareTime(a.start, b.start),
  )) {
    const countsAs = stateMapping(mappings, state)?.countsAs
    if (end <= start || (countsAs !== "up" && countsAs !== "down")) continue
    const total = totals.get(lane) ?? {
      covered: BigInt(0),
      coveredTo: start,
      down: BigInt(0),
      downTo: start,
    }
    total.covered += maxTime(BigInt(0), end - maxTime(start, total.coveredTo))
    total.coveredTo = maxTime(end, total.coveredTo)
    if (countsAs === "down") {
      total.down += maxTime(BigInt(0), end - maxTime(start, total.downTo))
      total.downTo = maxTime(end, total.downTo)
    }
    totals.set(lane, total)
  }
  return new Map(
    [...totals].map(([lane, { covered, down }]) => [
      lane,
      Number(covered - down) / Number(covered),
    ]),
  )
}
