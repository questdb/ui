import * as telemetryDb from "./db"
import { startPipeline, stopPipeline } from "./sendPipeline"
import type { TelemetryConfigShape } from "../../store/Telemetry/types"
import type { TelemetryConfigReadResult } from "../../utils/telemetryQueries"

const MAX_EVENTS = 10_000
const MAX_PENDING_EVENTS = 100

let activeStart: symbol | undefined
let disabled = false
let pending: Array<{ name: string; props?: string }> = []

export const trackEvent = async (
  name: string,
  payload?: Record<string, unknown>,
): Promise<void> => {
  try {
    const props = payload ? JSON.stringify(payload) : undefined
    if (!activeStart) {
      if (!disabled && pending.length < MAX_PENDING_EVENTS) {
        pending.push({ name, props })
      }
      return
    }
    await telemetryDb.putEvent(name, props)
  } catch {
    console.error("Could not track event in IndexedDB:", name)
  }
}

export const disable = (): void => {
  stopPipeline()
  activeStart = undefined
  disabled = true
  pending = []
}

export const start = async (
  config: TelemetryConfigShape,
  onDisabled?: (result: TelemetryConfigReadResult) => void,
): Promise<void> => {
  if (activeStart) return
  if (
    import.meta.env.MODE === "development" &&
    !import.meta.env.VITE_TELEMETRY_DEV
  )
    return
  disabled = false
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

  startPipeline(config, (result) => {
    disable()
    onDisabled?.(result)
  })
}

export const stop = (): void => {
  stopPipeline()
  activeStart = undefined
  disabled = false
  pending = []
}
