import { TelemetryTable } from "../consts"
import type {
  TelemetryConfigShape,
  TelemetryDisableReason,
} from "../store/Telemetry/types"
import { Type, type Options } from "./questdb/types"
import { getServerParameters } from "./questdb/serverParameters"
import type { Client } from "./questdb/client"

export type TelemetryConfigReadResult =
  | {
      config: TelemetryConfigShape
      walTable?: string
      disabledCompletely: false
      telemetryEnabled: boolean
    }
  | {
      config: undefined
      walTable: undefined
      disabledCompletely: true
      telemetryEnabled: boolean
    }

export const getTelemetryDisableReason = (
  result: TelemetryConfigReadResult,
): TelemetryDisableReason | undefined => {
  if (result.config?.enabled) return undefined
  if (result.disabledCompletely && result.telemetryEnabled) {
    return "disabledCompletely"
  }
  return "disabled"
}

// Housekeeping must not renew an idle login or count as user execution.
export const TELEMETRY_QUERY_OPTIONS = {
  refreshAuth: false,
  background: true,
} as const satisfies Options

// The startup read runs once per console, right after the auth check, like
// the build version read: the login is not idle, and only a lost connection
// retries the read. Refused near expiry or after a failed renewal (e.g. every
// login of a token that lives under 30 seconds), it would leave Metrics
// unavailable until the next login. So it may renew the session like the
// console's other reads.
export const TELEMETRY_STARTUP_QUERY_OPTIONS = {
  background: true,
} as const satisfies Options

// Report each successful delivery independently. A lost report must not
// retry an accepted upload or prevent the next check.
export const reportTelemetryDelivered = (quest: Pick<Client, "queryRaw">) => {
  void quest
    .queryRaw("select 1", {
      ...TELEMETRY_QUERY_OPTIONS,
      telemetry: "delivered",
    })
    .catch(() => {})
}

// Complete shutdown stops updating telemetry_config, so even its last enabled
// row cannot grant permission. Distinguish opt-out from a failed read (retry).
export const readTelemetryConfig = async (
  quest: Pick<Client, "query">,
  options: Options = TELEMETRY_QUERY_OPTIONS,
): Promise<TelemetryConfigReadResult> => {
  const [configResult, parametersResult] = await Promise.allSettled([
    quest.query<TelemetryConfigShape>(
      `${TelemetryTable.CONFIG} limit -1`,
      options,
    ),
    getServerParameters(quest, options),
  ])
  if (parametersResult.status === "rejected") {
    throw parametersResult.reason
  }
  const parameters = parametersResult.value
  const disabled = parameters.disableCompletely
  // Like the server (Boolean.parseBoolean), read any value but "true" as false.
  // A missing or ambiguous value still cannot grant permission.
  if (disabled?.toLowerCase() === "true") {
    return {
      config: undefined,
      walTable: undefined,
      disabledCompletely: true,
      telemetryEnabled: parameters.telemetryEnabled?.toLowerCase() === "true",
    }
  }
  if (configResult.status === "rejected") {
    throw configResult.reason
  }
  const result = configResult.value
  if (
    typeof disabled !== "string" ||
    result.type !== Type.DQL ||
    result.count !== 1 ||
    result.data.length !== 1 ||
    typeof result.data[0].id !== "string" ||
    !result.data[0].id ||
    typeof result.data[0].enabled !== "boolean"
  )
    throw new Error("Cannot verify telemetry configuration")

  const prefix = parameters.systemTablePrefix
  // Keep local parameters out of the config sent to the collector.
  const walTable =
    typeof prefix === "string" && !prefix.includes('"')
      ? `${prefix}telemetry_wal`
      : undefined
  return {
    config: result.data[0],
    walTable,
    disabledCompletely: false,
    telemetryEnabled: result.data[0].enabled,
  }
}
