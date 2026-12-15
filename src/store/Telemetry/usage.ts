import { TelemetryTable } from "../../consts"
import { Type, type Client } from "../../utils/questdb"
import { TELEMETRY_QUERY_OPTIONS } from "../../utils/telemetryQueries"

const MAX_RAW_EVENTS = 10_000

// Both bounds are UTC. The upper bound comes from the instance, not the browser.
const usageQuery = (since?: string) => {
  const lower = since ? `created >= '${since}' and ` : ""
  const interval = `${lower}created < timestamp_floor('h', now())`
  const wal = (event: number, aggregate: string) => `
    SELECT cast(created as long) AS created, cast(${event} as short) AS event,
      cast(case when v > 32767 or v < 0 then 32767 else v end as short) AS origin
    FROM (
      SELECT created, ${aggregate} AS v
      FROM ${TelemetryTable.WAL}
      WHERE ${interval} and rowCount > 0
      SAMPLE BY 1h ALIGN TO CALENDAR
    )`

  // Like Core, limit only the newest raw events across the entire interval.
  // WAL summaries are independent of this limit.
  return `
    with tel as (
      SELECT created, event, origin
      FROM ${TelemetryTable.MAIN}
      WHERE ${interval}
      LIMIT -${MAX_RAW_EVENTS}
    )
    ${wal(1000, "ceil(sum(rowCount) / 1000.0)")}
    UNION ALL ${wal(2000, "count()")}
    UNION ALL ${wal(3000, "max(latency) / 1000.0")}
    UNION ALL SELECT cast(created as long), event, origin FROM tel
  `
    .replace(/\s+/g, " ")
    .trim()
}

export const readBatch = async (
  quest: Pick<Client, "queryRaw">,
  since?: string,
) => {
  const result = await quest.queryRaw(
    usageQuery(since),
    TELEMETRY_QUERY_OPTIONS,
  )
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

  // /config follows the last received row. Sort by source time in the browser
  // without changing the wire representation of LONG microseconds.
  return {
    columns,
    dataset: [...dataset].sort((a, b) => Number(a[0]) - Number(b[0])),
  }
}
