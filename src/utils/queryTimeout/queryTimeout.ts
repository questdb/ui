const SECOND_MS = 1_000
const MINUTE_MS = 60 * SECOND_MS
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

export const MIN_QUERY_TIMEOUT_MS = 1
export const MAX_QUERY_TIMEOUT_MS = 2_147_483_647

export const QUERY_TIMEOUT_PRESETS_MS = [
  5 * MINUTE_MS,
  10 * MINUTE_MS,
  15 * MINUTE_MS,
  30 * MINUTE_MS,
  HOUR_MS,
]

export const SERVER_DEFAULT_TIMEOUT = "server-default"

export type QueryTimeoutOverride = number | typeof SERVER_DEFAULT_TIMEOUT

export const parseQueryTimeoutMs = (text: string): number | undefined => {
  const trimmed = text.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const ms = Number(trimmed)
  return ms >= MIN_QUERY_TIMEOUT_MS && ms <= MAX_QUERY_TIMEOUT_MS
    ? ms
    : undefined
}

const DURATION_UNITS: [suffix: string, unitMs: number][] = [
  ["d", DAY_MS],
  ["h", HOUR_MS],
  ["m", MINUTE_MS],
  ["s", SECOND_MS],
]

export const formatQueryTimeout = (ms: number): string => {
  if (ms % SECOND_MS !== 0) return `${ms}ms`
  let remainingMs = ms
  const parts: string[] = []
  for (const [suffix, unitMs] of DURATION_UNITS) {
    const count = Math.floor(remainingMs / unitMs)
    if (count > 0) parts.push(`${count}${suffix}`)
    remainingMs %= unitMs
  }
  return parts.join(" ")
}

export const resolveStatementTimeoutMs = (
  override: QueryTimeoutOverride | undefined,
  defaultTimeoutMs: number | undefined,
): number | undefined => {
  if (override === SERVER_DEFAULT_TIMEOUT) return undefined
  return override ?? defaultTimeoutMs
}
