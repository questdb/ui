import * as telemetryDb from "./db"
import { startPipeline, stopPipeline } from "./sendPipeline"
import type { TelemetryConfigShape } from "../../store/Telemetry/types"

const MAX_EVENTS = 10_000
const MAX_PENDING_EVENTS = 100

let activeStart: symbol | undefined
let pending: Array<{ name: string; props?: string }> = []

export const trackEvent = async (
  name: string,
  payload?: Record<string, unknown>,
): Promise<void> => {
  try {
    const props = payload ? JSON.stringify(payload) : undefined
    if (!activeStart) {
      if (pending.length < MAX_PENDING_EVENTS) pending.push({ name, props })
      return
    }
    await telemetryDb.putEvent(name, props)
  } catch {
    console.error("Could not track event in IndexedDB:", name)
  }
}

export const start = async (config: TelemetryConfigShape): Promise<void> => {
  if (activeStart) return
  if (
    import.meta.env.MODE === "development" &&
    !import.meta.env.VITE_TELEMETRY_DEV
  )
    return
  // A stop and a new start can both happen while IndexedDB is opening.
  const token = Symbol()
  activeStart = token

  await telemetryDb.trimToMaxRows(MAX_EVENTS)
  if (activeStart !== token) return

  const queued = pending
  pending = []
  for (const event of queued) {
    await telemetryDb.putEvent(event.name, event.props)
    if (activeStart !== token) return
  }

  startPipeline(config, stop)
}

export const stop = (): void => {
  stopPipeline()
  activeStart = undefined
  pending = []
}
