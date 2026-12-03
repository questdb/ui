import { tokenOfHue } from "../../../../components/ResultGrid/highlight/types"
import type { ColorShape } from "../../../../types/styled"
import { visualColumnsOf } from "./visualCatalog"
import type { StateMapping, VisualConfig } from "../CellChart/chartTypes"
import {
  columnIndex,
  toLabel,
  toTime,
  type StatementRows,
} from "./statementRows"

// States over time, per lane, as the state timeline and the uptime bars read
// them: rows of (time, lane, state[, end]). Without an end column a state
// lasts until the lane's next row; a lane's last state lasts until the end of
// the range, which runs one sampling step (the median gap between a lane's
// rows) past the newest row, so the newest sample counts.

export const stateColor = (
  mapping: StateMapping | undefined,
  colors: ColorShape,
) =>
  mapping?.color ? colors[tokenOfHue(mapping.color)] : colors.contentPrimary

export type StateMappings = ReadonlyMap<string, StateMapping>

// A lane's state from start to end.
export type Span = {
  lane: string
  state: string
  start: number
  end: number
}

export type Segment = Span & {
  // The row the segment was read from.
  row: number
}

export type StateSegments = {
  lanes: string[]
  states: string[]
  segments: Segment[]
  // The lane column, and the rows each lane was read from.
  laneColumn: number
  laneRows: ReadonlyMap<string, number[]>
  from: number
  to: number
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

  const laneRows = new Map<string, number[]>()
  const open: (Omit<Segment, "end"> & { end: number | null })[] = []
  rows.rows.forEach((row, index) => {
    const start = toTime(row[timeIdx])
    if (start === null) return
    const lane =
      laneIdx < 0 ? rows.columns[stateIdx].name : toLabel(row[laneIdx])
    const read = laneRows.get(lane)
    if (read) read.push(index)
    else laneRows.set(lane, [index])
    open.push({
      lane,
      state: toLabel(row[stateIdx]),
      start,
      end: endIdx >= 0 ? toTime(row[endIdx]) : null,
      row: index,
    })
  })
  if (open.length === 0) return "No row has a valid time."
  const byLane = new Map<string, typeof open>()
  for (const s of open) {
    const lane = byLane.get(s.lane)
    if (lane) lane.push(s)
    else byLane.set(s.lane, [s])
  }
  for (const list of byLane.values()) list.sort((a, b) => a.start - b.start)
  const step = open.some((s) => s.end === null) ? samplingStep(byLane) : 0
  let to = -Infinity
  for (const s of open) to = Math.max(to, s.end ?? s.start + step)
  let from = Infinity
  for (const s of open) from = Math.min(from, s.start)
  const segments: Segment[] = []
  for (const list of byLane.values()) {
    list.forEach((s, i) =>
      segments.push({ ...s, end: s.end ?? list[i + 1]?.start ?? to }),
    )
  }
  return {
    lanes: [...byLane.keys()].sort(naturalOrder),
    states: [...new Set(segments.map((s) => s.state))],
    segments,
    laneColumn: laneIdx < 0 ? stateIdx : laneIdx,
    laneRows,
    from,
    to,
  }
}

// The median gap between consecutive rows of a lane, over every lane: how
// long one sample stands for. A single sample of each lane stands for 1 ms.
const samplingStep = (byLane: Map<string, { start: number }[]>): number => {
  const gaps: number[] = []
  for (const list of byLane.values())
    for (let i = 1; i < list.length; i++) {
      const gap = list[i].start - list[i - 1].start
      if (gap > 0) gaps.push(gap)
    }
  if (gaps.length === 0) return 1
  gaps.sort((a, b) => a - b)
  return gaps[Math.floor(gaps.length / 2)]
}

export const latestStateByLane = (segments: Span[]): Map<string, string> => {
  const latest = new Map<string, Span>()
  for (const segment of segments) {
    const previous = latest.get(segment.lane)
    if (!previous || segment.start >= previous.start)
      latest.set(segment.lane, segment)
  }
  return new Map([...latest].map(([lane, segment]) => [lane, segment.state]))
}

export type Bucket = {
  from: number
  to: number
  /** Milliseconds spent in each state inside the bucket. */
  time: Map<string, number>
}

/** Splits [from, to) into equal buckets and adds up each lane's state time. */
export const bucketLanes = (
  read: Pick<StateSegments, "lanes" | "states" | "from" | "to"> & {
    segments: Span[]
  },
  count: number,
): Map<string, Bucket[]> => {
  const n = Math.max(1, Math.floor(count))
  const width = Math.max(read.to - read.from, 1) / n
  const out = new Map<string, Bucket[]>()
  for (const lane of read.lanes) {
    out.set(
      lane,
      Array.from({ length: n }, (_, i) => ({
        from: read.from + i * width,
        to: read.from + (i + 1) * width,
        time: new Map(),
      })),
    )
  }
  const coveredUntil = new Map<string, Map<string, number>>()
  for (const s of [...read.segments].sort((a, b) => a.start - b.start)) {
    const buckets = out.get(s.lane)
    if (!buckets || s.end <= s.start) continue
    const lane = coveredUntil.get(s.lane) ?? new Map<string, number>()
    coveredUntil.set(s.lane, lane)
    const start = Math.max(s.start, lane.get(s.state) ?? -Infinity)
    if (s.end <= start) continue
    lane.set(s.state, s.end)
    const first = Math.max(0, Math.floor((start - read.from) / width))
    const last = Math.min(n - 1, Math.floor((s.end - read.from) / width))
    for (let i = first; i <= last; i++) {
      const b = buckets[i]
      const overlap = Math.min(s.end, b.to) - Math.max(start, b.from)
      if (overlap > 0) b.time.set(s.state, (b.time.get(s.state) ?? 0) + overlap)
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
  let longest = 0
  let hasOutage = false
  for (const [state, ms] of bucket.time) {
    if (ms <= 0) continue
    const outage = mappings.get(state)?.countsAs === "down"
    if ((outage && !hasOutage) || (outage === hasOutage && ms > longest)) {
      selected = state
      longest = ms
      hasOutage = outage
    }
  }
  return selected
}

/** Union of classified intervals, with downtime winning any overlap. */
export const uptimeByLane = (
  segments: Span[],
  mappings: StateMappings,
): Map<string, number> => {
  const totals = new Map<
    string,
    { covered: number; coveredTo: number; down: number; downTo: number }
  >()
  for (const { lane, state, start, end } of [...segments].sort(
    (a, b) => a.start - b.start,
  )) {
    const countsAs = mappings.get(state)?.countsAs
    if (end <= start || (countsAs !== "up" && countsAs !== "down")) continue
    const total = totals.get(lane) ?? {
      covered: 0,
      coveredTo: -Infinity,
      down: 0,
      downTo: -Infinity,
    }
    total.covered += Math.max(0, end - Math.max(start, total.coveredTo))
    total.coveredTo = Math.max(end, total.coveredTo)
    if (countsAs === "down") {
      total.down += Math.max(0, end - Math.max(start, total.downTo))
      total.downTo = Math.max(end, total.downTo)
    }
    totals.set(lane, total)
  }
  return new Map(
    [...totals].map(([lane, { covered, down }]) => [
      lane,
      (covered - down) / covered,
    ]),
  )
}
