import Joi from "joi"
import { formatISO } from "date-fns"
import {
  boundMicros,
  exceedsMicrosecondPrecision,
  isDateToken,
  utcTimestamp,
  type DateRange,
  type RangeEdge,
  type RangeZone,
} from "./utils"

type Options = {
  maxRangeSeconds?: number
  allowEmpty?: boolean
  zone?: RangeZone
}

export const toStoredBound = (
  value: string,
  zone: RangeZone = "browser",
): string => {
  if (isDateToken(value)) return value
  return zone === "utc" ? utcTimestamp(value).toISOString() : formatISO(value)
}

const siblingValues = (helpers: Joi.CustomHelpers): DateRange =>
  (helpers.state.ancestors as unknown as DateRange[])[0]

export const timeRangeSchema = ({
  maxRangeSeconds,
  allowEmpty = false,
  zone = "browser",
}: Options = {}) => {
  const maxRangeDays = maxRangeSeconds
    ? Math.round(maxRangeSeconds / 86400)
    : undefined

  const messages = {
    "string.empty": "Please enter a date or duration",
    "string.invalidDate":
      "Date format or duration is invalid. Examples: 2026-09-17 10:00, now-1h, now/d",
    "string.precision": "Use at most six fractional digits for timestamps",
    "string.toIsBeforeFrom": "To date must be after From date",
    "string.dateInFuture": "Please set a date in the past or use `now`",
    "string.fromIsAfterTo": "From date must be before To date",
    "string.sameValues": "From and To dates cannot be the same",
    "any.custom": "One of the values is invalid",
    "string.maxDateRange": `Date range cannot exceed ${maxRangeDays} days`,
  }

  const bound = (edge: RangeEdge) =>
    Joi.any()
      .required()
      .custom((value: string, helpers) => {
        const { dateFrom, dateTo } = siblingValues(helpers)
        if (allowEmpty && !dateFrom && !dateTo) return value
        if (value === "") return helpers.error("string.empty")
        const now = new Date()
        const time = boundMicros(value, edge, zone, now)
        if (time === null) {
          return helpers.error(
            zone === "utc" && exceedsMicrosecondPrecision(value)
              ? "string.precision"
              : "string.invalidDate",
          )
        }

        const from =
          edge === "from" ? time : boundMicros(dateFrom, "from", zone, now)
        const to = edge === "to" ? time : boundMicros(dateTo, "to", zone, now)
        const span = from !== null && to !== null ? to - from : null
        if (span !== null && span <= 0) {
          return helpers.error(
            edge === "from" ? "string.fromIsAfterTo" : "string.toIsBeforeFrom",
          )
        }
        const timeNow = BigInt(now.getTime()) * BigInt(1000)
        if (!isDateToken(value) && time > timeNow) {
          return helpers.error("string.dateInFuture")
        }
        if (time === timeNow && (zone === "browser" || !isDateToken(value))) {
          return helpers.error("string.sameValues")
        }
        if (
          span !== null &&
          maxRangeSeconds !== undefined &&
          span > maxRangeSeconds * 1_000_000
        ) {
          return helpers.error("string.maxDateRange")
        }
        return value
      })
      .messages(messages)

  return Joi.object({ dateFrom: bound("from"), dateTo: bound("to") })
}
