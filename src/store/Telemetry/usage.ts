import { TelemetryTable } from "../../consts"
import type { RawDqlResult } from "../../utils/questdb"

const MAX_ROWS = 10_000
const HOUR_MICROS = 3_600_000_000

// Both bounds are UTC. The upper bound comes from the instance, not the browser.
export const usageQuery = (since?: string) => {
  const lower = since ? `created >= '${since}' and ` : ""
  const interval = `${lower}created < timestamp_floor('h', now())`
  const wal = (event: number, aggregate: string) => `
    SELECT cast(created as long), cast(${event} as short),
      cast(case when v > 32767 or v < 0 then 32767 else v end as short)
    FROM (
      SELECT created, ${aggregate} AS v
      FROM ${TelemetryTable.WAL}
      WHERE ${interval} and rowCount > 0
      SAMPLE BY 1h ALIGN TO CALENDAR
    )`

  // One extra raw row exposes an hour that crosses the batch limit.
  return `
    with tel as (
      SELECT created, event, origin
      FROM ${TelemetryTable.MAIN}
      WHERE ${interval}
      ORDER BY created ASC LIMIT ${MAX_ROWS + 1}
    )
    SELECT cast(created as long) AS created, event, origin FROM tel
    UNION ALL ${wal(1000, "ceil(sum(rowCount) / 1000.0)")}
    UNION ALL ${wal(2000, "count()")}
    UNION ALL ${wal(3000, "max(latency) / 1000.0")}
  `
    .replace(/\s+/g, " ")
    .trim()
}

export const completeBatch = ({
  columns,
  count,
  dataset,
}: Pick<RawDqlResult, "columns" | "count" | "dataset">) => {
  if (
    count !== dataset.length ||
    dataset.some(
      ([created, event, origin]) =>
        !(
          typeof created === "number" ||
          (typeof created === "string" && /^\d+$/.test(created))
        ) ||
        !Number.isSafeInteger(Number(created)) ||
        typeof event !== "number" ||
        typeof origin !== "number",
    )
  )
    return

  // /config follows arrival order, so raw events and WAL must be ordered
  // together. Preserve the wire representation of LONG microseconds.
  const rows = [...dataset].sort((a, b) => Number(a[0]) - Number(b[0]))
  if (rows.length <= MAX_ROWS) return { columns, dataset: rows }

  const next = Math.floor(Number(rows[MAX_ROWS][0]) / HOUR_MICROS) * HOUR_MICROS
  const end = rows.findIndex(([created]) => Number(created) >= next)
  // A single oversized hour cannot be split safely with an hourly cursor.
  if (end === 0) {
    console.warn(
      `Telemetry upload paused: one UTC hour exceeds ${MAX_ROWS} rows`,
    )
    return
  }
  return {
    columns,
    dataset: rows.slice(0, end),
    next: new Date(next / 1000).toISOString(),
  }
}
