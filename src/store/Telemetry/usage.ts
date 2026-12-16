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
  const wal = (event: number, aggregate: string) => `
    SELECT created::long, ${event}::short, case when v > 32_767 or v < 0 then 32_767::short else v::short end FROM (
      SELECT created, ${aggregate} AS v FROM "${walTable}"
      WHERE ${interval} AND rowCount > 0 SAMPLE BY 1h ALIGN TO CALENDAR
    )`

  // Limit only raw events. /config follows the last row of the combined result.
  return `
    SELECT * FROM (
      ${wal(1000, "ceil(sum(rowCount) / 1000.0)")}
      UNION ALL
      ${wal(2000, "count()")}
      UNION ALL
      ${wal(3000, "max(latency) / 1000.0")}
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
