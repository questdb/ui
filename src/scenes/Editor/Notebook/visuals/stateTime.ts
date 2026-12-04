import { toTime } from "./statementRows"

const NS_PER_MS = BigInt(1_000_000)
const NS_PER_SECOND = BigInt(1_000_000_000)

/** Parse the same ISO timestamps and epoch milliseconds as the chart axes,
 * retaining QuestDB's submillisecond digits for interval arithmetic. */
export const stateTime = (value: unknown): bigint | null => {
  const ms = toTime(value)
  if (ms === null || !Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return null
  const fraction =
    typeof value === "string"
      ? Number(
          (value.match(/:\d{2}\.\d{3}(\d{1,6})/)?.[1] ?? "").padEnd(6, "0"),
        )
      : Math.round((ms % 1) * 1_000_000)
  return BigInt(Math.trunc(ms)) * NS_PER_MS + BigInt(fraction)
}

export const milliseconds = (ns: bigint): number =>
  Number(ns / NS_PER_MS) + Number(ns % NS_PER_MS) / 1_000_000

/** UTC clock text for the two state views, keeping significant fractions. */
export const stateClock = (ns: bigint, withDate = false): string => {
  const fraction = ((ns % NS_PER_SECOND) + NS_PER_SECOND) % NS_PER_SECOND
  const [date, time] = new Date(milliseconds(ns - fraction))
    .toISOString()
    .split("T")
  const seconds = time.slice(0, 8)
  const digits = String(fraction).padStart(9, "0").replace(/0+$/, "")
  const clock = digits ? `${seconds}.${digits}` : seconds
  return withDate ? `${date} ${clock}` : clock
}

export const stateDuration = (ns: bigint): string => {
  const ms = milliseconds(ns)
  if (ms <= 0) return "0 s"
  if (ms < 0.001) return `${ns} ns`
  if (ms < 1) return `${Number(ns) / 1_000} µs`
  if (ms < 1000) return `${ms} ms`
  if (ms < 60_000) return `${Number((ms / 1000).toFixed(3))} s`
  const minutes = Math.round(ms / 60_000)
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) {
    const rest = minutes % 60
    return rest > 0 ? `${hours} h ${rest} min` : `${hours} h`
  }
  return `${Math.round(hours / 24)} days`
}
