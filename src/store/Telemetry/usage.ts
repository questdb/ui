import { TelemetryTable } from "../../consts"
import { Type, type Client } from "../../utils/questdb"
import { TELEMETRY_QUERY_OPTIONS } from "../../utils/telemetryQueries"

// TelemetryReader uses the configured system table prefix, not always "sys.".
export const readWalTable = async (quest: Pick<Client, "query">) => {
  const result = await quest.query<{ value: string }>(
    "SELECT value FROM (SHOW PARAMETERS) WHERE property_path = 'cairo.system.table.prefix'",
    TELEMETRY_QUERY_OPTIONS,
  )
  const prefix = result.type === Type.DQL ? result.data[0]?.value : undefined
  // QuestDB table names cannot contain a double quote.
  if (typeof prefix !== "string" || prefix.includes('"'))
    throw new Error("Invalid telemetry table prefix")
  return `${prefix}telemetry_wal`
}

// Match TelemetryReader.buildUsageSql. In place of Core's timestamp binds,
// use Long.MIN_VALUE + 1 for missing history and the instance's UTC clock.
const usageQuery = (walTable: string, since?: string) => {
  const from = since ? `'${since}'` : "-9223372036854775807"
  const interval = `created >= ${from} AND created < timestamp_floor('h', now())`
  // Scan WAL once, then expand each hourly summary into the three metric rows.
  // Limit only raw events. /config follows the last row of the combined result.
  return `
    SELECT * FROM (
      SELECT created::long, (x * 1000)::short, case x when 1 then rowsK when 2 then requests else latencyMax end FROM (
        (
          SELECT
            created,
            case when r > 32_767 or r < 0 then 32_767::short else r::short end AS rowsK,
            case when c > 32_767 or c < 0 then 32_767::short else c::short end AS requests,
            case when l > 32_767 then 32_767::short when l < 0 then 0::short else l::short end AS latencyMax
          FROM (
            SELECT created, ceil(sum(rowCount) / 1000.0) AS r, count() AS c, max(latency) / 1000.0 AS l
            FROM "${walTable}" WHERE ${interval} AND rowCount > 0 SAMPLE BY 1h ALIGN TO CALENDAR
          )
        ) CROSS JOIN long_sequence(3)
      )
      UNION ALL
      SELECT created::long, event, origin FROM (
        SELECT created, event, origin FROM ${TelemetryTable.MAIN} WHERE ${interval} LIMIT -10_000
      )
    ) ORDER BY 1 ASC
  `
    .replace(/\n\s*/g, " ")
    .trim()
}

export const readBatch = async (
  quest: Pick<Client, "queryRaw">,
  walTable: string,
  since?: string,
) => {
  const result = await quest.queryRaw(
    usageQuery(walTable, since),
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

  return { columns, dataset }
}
