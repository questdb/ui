import { getValue } from "./localStorage"
import { StoreKey } from "./localStorage/types"
import { API } from "../consts"
import type { TelemetryConfigShape } from "../store/Telemetry/types"
import { fromFetch } from "rxjs/fetch"

const MAX_RETRIES_ENT = 3
const RETRY_BASE_DELAY_MS_ENT = 1000

export const sendServerInfoTelemetry = async (
  serverInfo: Readonly<TelemetryConfigShape>,
) => {
  const releaseType = getValue(StoreKey.RELEASE_TYPE)
  if (releaseType === "EE" || serverInfo?.enabled) {
    for (let attempt = 0; attempt <= MAX_RETRIES_ENT; attempt++) {
      try {
        const response = await fetch(`${API}/add-ent`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            ...serverInfo,
            releaseType,
            sender: "console",
          }),
        })
        if (response.ok) {
          return true
        }
      } catch {
        // no-op, try again if not reached to max limit
      }
      if (attempt < MAX_RETRIES_ENT) {
        await new Promise((resolve) =>
          setTimeout(resolve, RETRY_BASE_DELAY_MS_ENT * Math.pow(2, attempt)),
        )
      }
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
