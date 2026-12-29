import Bowser from "bowser"
import { API as DEFAULT_API } from "../../consts"

const API: string =
  (import.meta.env.VITE_TELEMETRY_DEV as string) || DEFAULT_API
import { StoreKey } from "../../utils/localStorage/types"
import { questClient } from "../../utils/questdb/queryClient"
import {
  readTelemetryConfig,
  type TelemetryConfigReadResult,
} from "../../utils/telemetryQueries"
import * as telemetryDb from "./db"
import type { TelemetryConfigShape } from "../../store/Telemetry/types"

const MAX_BATCH_SIZE = 1_000
const MAX_RETRIES = 9
const BASE_DELAY = 1_000
const POLL_INTERVAL_MS = 5_000
const MAX_CONFIG_DELAY_MS = 5 * 60_000

let config: TelemetryConfigShape | null = null
let intervalId: ReturnType<typeof setInterval> | null = null

const getClientId = (): string => {
  try {
    let clientId = localStorage.getItem(StoreKey.CLIENT_ID)
    if (!clientId) {
      clientId = crypto.randomUUID()
      localStorage.setItem(StoreKey.CLIENT_ID, clientId)
    }
    return clientId
  } catch {
    // localStorage unavailable — session-only ID
    return crypto.randomUUID()
  }
}

const checkLatest = async (
  id: string,
  clientId: string,
): Promise<{ ok: boolean; status: number; cursor: number }> => {
  const params = new URLSearchParams({ id, client_id: clientId })
  const response = await fetch(`${API}/console-events-config?${params}`)

  if (!response.ok) {
    return { ok: false, status: response.status, cursor: 0 }
  }

  const data = (await response.json()) as { lastUpdated?: string }
  const cursor = data.lastUpdated ? new Date(data.lastUpdated).getTime() : 0
  if (isNaN(cursor)) {
    return { ok: false, status: 422, cursor: 0 }
  }
  return { ok: true, status: response.status, cursor }
}

const getBrowserInfo = (): {
  browser?: string
  browser_version?: string
  client_os?: string
} => {
  if (typeof navigator === "undefined") return {}

  const parsed = Bowser.parse(navigator.userAgent)

  return {
    browser: parsed.browser.name,
    browser_version: parsed.browser.version,
    client_os: parsed.os.name,
  }
}

const sendEntries = async (
  entries: Array<{ created: number; name: string; props?: string }>,
  clientId: string,
): Promise<{ ok: boolean; status: number }> => {
  if (!config) return { ok: false, status: 0 }

  const { browser, browser_version, client_os } = getBrowserInfo()
  const consoleVersion = String(import.meta.env.CONSOLE_VERSION ?? "")

  const response = await fetch(`${API}/add-console-events`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id: config.id,
      client_id: clientId,
      version: config.version,
      console_version: consoleVersion,
      ...(client_os ? { client_os } : {}),
      ...(browser ? { browser } : {}),
      ...(browser_version ? { browser_version } : {}),
      events: entries.map((e) => ({
        name: e.name,
        ...(e.props ? { props: e.props } : {}),
        created: e.created,
      })),
    }),
  })

  return { ok: response.ok, status: response.status }
}

let backoff = async (attempt: number): Promise<void> => {
  if (attempt === 0) return
  const delay = BASE_DELAY * 2 ** (attempt - 1)
  await new Promise((r) => setTimeout(r, delay))
}

let stopped = false
let activeRun: symbol | undefined
let configRetry: { at: number; delay: number } | undefined
let checkAttempt = 0
let sendAttempt = 0
let onDisabled: (result: TelemetryConfigReadResult) => void = () =>
  stopPipeline()

const isWaiting = () =>
  activeRun !== undefined ||
  (configRetry !== undefined && performance.now() < configRetry.at)

const run = async (): Promise<void> => {
  if (!config?.id || isWaiting()) return
  // Stop can be followed by another start before an old await settles.
  // Only the owner may change retry state, deliver events or release the lock.
  const token = Symbol()
  activeRun = token
  let sent = false
  const clientId = getClientId()

  while (!sent && !stopped) {
    const attempt = Math.max(checkAttempt, sendAttempt)
    await backoff(attempt)
    if (activeRun !== token) return

    let current
    try {
      current = await readTelemetryConfig(questClient)
    } catch {
      if (activeRun !== token) return
      // Leave events queued. Reuse the poll timer so a long outage never
      // exhausts the collector's retry budget or permanently stops delivery.
      const delay = configRetry
        ? Math.min(configRetry.delay * 2, MAX_CONFIG_DELAY_MS)
        : POLL_INTERVAL_MS
      configRetry = { at: performance.now() + delay, delay }
      break
    }
    if (activeRun !== token) return
    configRetry = undefined
    if (!current.config?.enabled) {
      onDisabled(current)
      break
    }

    let cursor: number | null = null
    try {
      const { ok, status, cursor: c } = await checkLatest(config.id, clientId)
      if (activeRun !== token) return
      if (!ok) {
        throw new Error(`checkLatest failed with ${status}`)
      }
      cursor = c
      checkAttempt = 0
    } catch (e) {
      if (activeRun !== token) return
      console.error("checkLatest failed", e)
      checkAttempt++
      if (checkAttempt > MAX_RETRIES) break
      continue
    }

    const entries = await telemetryDb.getEntriesAfter(cursor, MAX_BATCH_SIZE)
    if (activeRun !== token) return
    if (entries.length === 0) {
      // Events up to the cursor were delivered already, or would never be sent.
      await telemetryDb.deleteEntriesUpTo(cursor)
      break
    }

    try {
      const { ok, status } = await sendEntries(entries, clientId)
      if (activeRun !== token) return
      if (!ok) {
        throw new Error(`sendEntries failed with ${status}`)
      }
      sendAttempt = 0
    } catch (e) {
      if (activeRun !== token) return
      console.error("sendEntries failed", e)
      sendAttempt++
      if (sendAttempt > MAX_RETRIES) break
      continue
    }

    const lastSentCreated = entries[entries.length - 1].created
    await telemetryDb.deleteEntriesUpTo(lastSentCreated)
    sent = true
  }
  if (activeRun !== token) return
  activeRun = undefined
  if (checkAttempt > MAX_RETRIES || sendAttempt > MAX_RETRIES) {
    stopPipeline()
  }
}

export const startPipeline = (
  telemetryConfig: TelemetryConfigShape,
  stopTracking: (result: TelemetryConfigReadResult) => void,
): void => {
  stopPipeline()
  config = telemetryConfig
  onDisabled = stopTracking
  stopped = false
  void run()
  const interval = setInterval(async () => {
    if (isWaiting()) return
    const events = await telemetryDb.getEntryCount()
    if (events && intervalId === interval) void run()
  }, POLL_INTERVAL_MS)
  intervalId = interval
}

export const stopPipeline = (): void => {
  stopped = true
  configRetry = undefined
  config = null
  activeRun = undefined
  checkAttempt = 0
  sendAttempt = 0
  if (intervalId) {
    clearInterval(intervalId)
    intervalId = null
  }
}

// Exported for testing
export const _internals = {
  getClientId,
  checkLatest,
  sendEntries,
  run,
  get backoff() {
    return backoff
  },
  set backoff(fn: typeof backoff) {
    backoff = fn
  },
  MAX_RETRIES,
  get checkAttempt() {
    return checkAttempt
  },
  get sendAttempt() {
    return sendAttempt
  },
  get stopped() {
    return stopped
  },
  resetState: () => {
    stopPipeline()
    stopped = false
  },
  setConfig: (c: TelemetryConfigShape) => {
    config = c
  },
}
