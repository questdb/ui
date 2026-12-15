import { TelemetryTable } from "../../consts"
import { Type, type Client } from "../../utils/questdb"
import { TELEMETRY_QUERY_OPTIONS } from "../../utils/telemetryQueries"

const MAX_ROWS = 10_000
const HOUR_MICROS = 3_600_000_000

// Both bounds are UTC. The upper bound comes from the instance, not the browser.
const usageQuery = (since?: string) => {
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

type Reader = Pick<Client, "queryRaw">

const readRows = async (quest: Reader, sql: string) => {
  const result = await quest.queryRaw(sql, TELEMETRY_QUERY_OPTIONS)
  if (result.type !== Type.DQL) return
  const { columns, count, dataset } = result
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

  return { columns, dataset }
}

export const readBatch = async (quest: Reader, since?: string) => {
  const result = await readRows(quest, usageQuery(since))
  if (!result) return
  const { columns, dataset } = result

  // /config follows arrival order, so raw events and WAL must be ordered
  // together. Preserve the wire representation of LONG microseconds.
  const rows = [...dataset].sort((a, b) => Number(a[0]) - Number(b[0]))
  if (rows.length <= MAX_ROWS) return { columns, dataset: rows }

  const next = Math.floor(Number(rows[MAX_ROWS][0]) / HOUR_MICROS) * HOUR_MICROS
  const end = rows.findIndex(([created]) => Number(created) >= next)
  const start = new Date(next / 1000).toISOString()
  if (end > 0) return { columns, dataset: rows.slice(0, end), next: start }

  // The first hour alone overflows. The lookahead contains its oldest
  // events, so reread just that hour from the end, keeping all WAL summaries.
  const wal = rows.filter(
    ([created, event]) =>
      Number(created) === next &&
      (event === 1000 || event === 2000 || event === 3000),
  )
  const limit = MAX_ROWS - wal.length
  const until = new Date((next + HOUR_MICROS) / 1000).toISOString()
  const tail = await readRows(
    quest,
    `SELECT cast(created as long) AS created, event, origin FROM (` +
      `SELECT created, event, origin FROM ${TelemetryTable.MAIN} ` +
      `WHERE created >= '${start}' and created < '${until}' ORDER BY created ASC LIMIT -${limit})`,
  )
  if (
    !tail ||
    tail.dataset.length !== limit ||
    tail.dataset.some(
      ([t]) => Number(t) < next || Number(t) >= next + HOUR_MICROS,
    )
  )
    return
  console.warn(`Telemetry capped at ${MAX_ROWS} rows for UTC hour ${start}`)
  return { columns, dataset: [...wal, ...tail.dataset], next: until }
}
