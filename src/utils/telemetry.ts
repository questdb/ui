import { getValue } from "./localStorage"
import { StoreKey } from "./localStorage/types"
import { API } from "../consts"
import type { TelemetryConfigShape } from "../store/Telemetry/types"
import { fromFetch } from "rxjs/fetch"
import { authSessionState } from "../modules/OAuth2/authSessionState"
import type { Client } from "./questdb/client"
import { readTelemetryConfig } from "./telemetryQueries"

const MAX_RETRIES_ENT = 3
const RETRY_BASE_DELAY_MS_ENT = 1000

export const sendServerInfoTelemetry = async (
  serverInfo: Readonly<TelemetryConfigShape>,
  quest: Pick<Client, "query">,
  signal?: AbortSignal,
) => {
  const session = authSessionState.capture()
  const releaseType = getValue(StoreKey.RELEASE_TYPE)
  let config = serverInfo
  for (let attempt = 0; attempt <= MAX_RETRIES_ENT; attempt++) {
    if (attempt > 0) {
      await new Promise((resolve) =>
        setTimeout(resolve, RETRY_BASE_DELAY_MS_ENT * Math.pow(2, attempt - 1)),
      )
      if (signal?.aborted || !session.isCurrent()) return false
      const current = await readTelemetryConfig(quest)
      if (!current.config || current.config.id !== serverInfo.id) return false
      config = current.config
    }
    if (signal?.aborted || !session.isCurrent()) return false
    if (releaseType !== "EE" && !config.enabled) return false
    try {
      const response = await fetch(`${API}/add-ent`, {
        signal,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          ...config,
          releaseType,
          sender: "console",
        }),
      })
      if (response.ok) {
        return true
      }
    } catch {
      if (signal?.aborted) return false
    }
  }
  return false
}

export const getTelemetryTimestamp = (serverInfo: TelemetryConfigShape) =>
  fromFetch(`${API}/config`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(serverInfo),
    selector: async (response) => {
      if (!response.ok) throw new Error("Telemetry lookup failed")
      const data: unknown = await response.json()
      if (
        !data ||
        typeof data !== "object" ||
        Array.isArray(data) ||
        "error" in data
      )
        throw new Error("Invalid telemetry config")
      if (!("lastUpdated" in data)) return undefined
      const { lastUpdated } = data
      if (
        typeof lastUpdated !== "string" ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(lastUpdated)
      )
        throw new Error("Invalid telemetry cursor")

      const next = new Date(lastUpdated)
      next.setUTCHours(next.getUTCHours() + 1, 0, 0, 0)
      return next.toISOString()
    },
  })
