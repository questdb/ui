// How the query client maps `/exec` request parameters and timings to QWP. It
// loads with the console, so it imports nothing from the QWP client, which
// loads later and only when SQL runs over QWP.
import type { QwpQueryStats } from "@questdb/browser-client"
import type { Timings } from "../types"

export type RowWindow = { skipRows: number; maxRows?: number }

const INTEGER = /^-?\d+$/

// Numbers.parseLong() of the `limit` text, which throws on anything else.
const parseLong = (text: string) => {
  if (!INTEGER.test(text)) throw new RangeError(text)
  return Number(text)
}

/**
 * The rows `/exec` returns for its `limit` parameter: `hi` alone, or `lo,hi`
 * with a one-based `lo`. Parsed as the server does, including its fallback to
 * the defaults on malformed text.
 */
export const parseLimit = (limit: string | undefined): RowWindow => {
  let skip = 0
  let stop = Number.POSITIVE_INFINITY
  if (limit !== undefined) {
    const separator = limit.indexOf(",")
    try {
      if (separator > 0) {
        skip = parseLong(limit.slice(0, separator)) - 1
        if (separator + 1 < limit.length) {
          stop = parseLong(limit.slice(separator + 1))
        }
      } else {
        stop = parseLong(limit)
      }
    } catch {
      // The server keeps whatever it parsed before the malformed part.
    }
  }
  skip = Math.max(skip, 0)
  stop = Math.max(stop, 0)
  return stop === Number.POSITIVE_INFINITY
    ? { skipRows: skip }
    : { skipRows: skip, maxRows: Math.max(stop - skip, 0) }
}

/**
 * `/exec` timings from QWP statistics. Both servers start the execution timer
 * before compiling the query, so the execution time includes the compile time.
 */
export const timingsFromStats = (
  stats: QwpQueryStats | undefined,
  fetchNanos: number,
): Timings => ({
  authentication: 0,
  compiler: stats ? Number(stats.compileNanos) : 0,
  execute: stats ? Number(stats.executeNanos) : 0,
  count: stats ? Number(stats.countNanos) : 0,
  fetch: fetchNanos,
})
