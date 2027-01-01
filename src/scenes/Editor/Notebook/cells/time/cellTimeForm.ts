import Joi from "joi"
import type { TimeRange } from "../../../../../store/notebook"
import {
  timeRangeSchema,
  toStoredBound,
} from "../../../TimeRangePicker/rangeSchema"
import { isDateToken, utcTimestamp } from "../../../TimeRangePicker/utils"
import {
  cellTimeEntries,
  parseTimeShift,
  TIME_SHIFT_ERROR,
  type CellTime,
} from "../../variables/cellTime"
import { isValidTimeRange, sameTimeRange } from "../../variables/timeRange"

export type CellTimeFormValues = {
  dateFrom: string
  dateTo: string
  shift: string
}

export const SHIFT_PRESETS = ["-1h", "-6h", "-1d", "-1w", "+1d"]

export const cellTimeFormValues = (cell: CellTime): CellTimeFormValues => ({
  dateFrom: cell.timeRange?.from ?? "",
  dateTo: cell.timeRange?.to ?? "",
  shift: cell.timeShift ?? "",
})

export const cellTimeFormSchema = timeRangeSchema({
  allowEmpty: true,
  zone: "utc",
}).keys({
  shift: Joi.string()
    .allow("")
    .custom((value: string, helpers) =>
      value === "" || parseTimeShift(value)
        ? value
        : helpers.error("string.timeShift"),
    )
    .messages({ "string.timeShift": TIME_SHIFT_ERROR }),
})

const storedBound = (value: string): string =>
  isDateToken(value) || utcTimestamp(value).micros !== null
    ? toStoredBound(value, "utc")
    : value

export const cellTimeFromForm = (values: CellTimeFormValues): CellTime => {
  const timeRange =
    values.dateFrom && values.dateTo
      ? {
          from: storedBound(values.dateFrom),
          to: storedBound(values.dateTo),
        }
      : undefined
  const timeShift = values.shift === "" ? undefined : values.shift
  return {
    timeRange,
    timeShift,
  }
}

export const sameCellTimeSetting = (a: CellTime, b: CellTime): boolean =>
  sameTimeRange(a.timeRange, b.timeRange) && a.timeShift === b.timeShift

export const isCellTimeFormDirty = (
  draft: CellTimeFormValues,
  initial: CellTimeFormValues,
): boolean => {
  if (cellTimeFormSchema.validate(draft).error) {
    return (
      draft.dateFrom.trim() !== initial.dateFrom.trim() ||
      draft.dateTo.trim() !== initial.dateTo.trim() ||
      draft.shift.trim() !== initial.shift.trim()
    )
  }
  return !sameCellTimeSetting(
    cellTimeFromForm(draft),
    cellTimeFromForm(initial),
  )
}

export const previewEntries = (
  notebookRange: TimeRange | undefined,
  values: CellTimeFormValues,
) => {
  const range = { from: values.dateFrom, to: values.dateTo }
  return cellTimeEntries(notebookRange, {
    timeRange: isValidTimeRange(range) ? range : undefined,
    timeShift: parseTimeShift(values.shift) ? values.shift : undefined,
  })
}
