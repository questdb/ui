import React, { useEffect } from "react"
import { format } from "date-fns"
import { useFormContext } from "react-hook-form"
import { Box, Button, Calendar, Form, Popover } from "../../../components"
import { Calendar as CalendarIcon } from "../../../components/icons"
import { utcToLocal } from "../../../utils"
import {
  durationTokenToDate,
  type DateRange,
  type RangeEdge,
  type RangeZone,
} from "./utils"

// The calendar reads and writes days of the browser's clock. In UTC it gets
// dates whose browser clock shows the UTC time.
const utcClock = (date: Date): Date =>
  new Date(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate(),
    date.getUTCHours(),
    date.getUTCMinutes(),
    date.getUTCSeconds(),
  )

const calendarBound = (
  value: string,
  edge: RangeEdge,
  zone: RangeZone,
): string => {
  const date = new Date(value)
  if (zone === "browser") return utcToLocal(date.getTime())
  const day = format(date, "yyyy-MM-dd")
  if (edge === "from") return `${day} 00:00:00`
  // The interval includes its upper bound. Like Yesterday, a completed UTC
  // day ends one microsecond before the next midnight.
  return day === new Date().toISOString().slice(0, 10)
    ? "now"
    : `${day} 23:59:59.999999`
}

type Props = DateRange & {
  zone?: RangeZone
  min?: Date
  max: Date
  name: string
  label: string
  placeholder: string
}

export const DateBoundField = ({
  min,
  max,
  name,
  label,
  placeholder,
  dateFrom,
  dateTo,
  zone = "browser",
}: Props) => {
  const { setValue, trigger, formState } = useFormContext()
  const { isSubmitted } = formState

  // What is wrong with one bound can depend on the other. Typing checks only the
  // field itself, and the calendar checks none.
  useEffect(() => {
    if (isSubmitted) void trigger(name)
  }, [dateFrom, dateTo, isSubmitted, name, trigger])

  const fromDate = durationTokenToDate(dateFrom, "from", zone)
  const toDate = durationTokenToDate(dateTo, "to", zone)
  const onCalendar = (date: Date) => (zone === "utc" ? utcClock(date) : date)

  return (
    <Form.Item name={name} label={label}>
      <Box gap="0.5rem" align="center">
        <Form.Input
          name={name}
          placeholder={placeholder}
          data-hook={`time-range-${name}`}
        />
        <Popover
          trigger={
            <Button
              variant="secondary"
              aria-label="Pick days in a calendar"
              data-hook={`time-range-${name}-calendar`}
            >
              {" "}
              <CalendarIcon size="18px" />{" "}
            </Button>
          }
          align="center"
        >
          <Calendar
            min={min && onCalendar(min)}
            max={onCalendar(max)}
            onChange={(values) => {
              const vals = values as string[]

              ;(["from", "to"] as const).forEach((edge, index) => {
                if (values && vals[index]) {
                  setValue(
                    edge === "from" ? "dateFrom" : "dateTo",
                    calendarBound(vals[index], edge, zone),
                  )
                }
              })
            }}
            value={
              [
                fromDate !== "Invalid date" ? new Date(fromDate) : new Date(),
                toDate !== "Invalid date" ? new Date(toDate) : new Date(),
              ].map(onCalendar) as [Date, Date]
            }
            selectRange
          />
        </Popover>
      </Box>
    </Form.Item>
  )
}
