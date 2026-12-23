// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { getHook, renderComponent } from "../../../test/component"
import { timeRangeToDeclareEntries } from "../Notebook/variables/timeRange"
import { TimeRangePicker } from "."
import { TIME_PRESETS } from "./presets"
import type { RangeZone } from "./utils"

beforeEach(() => {
  process.env.TZ = "Europe/Istanbul"
  // 17 September, 14:30 in Istanbul
  vi.useFakeTimers({
    toFake: ["Date"],
    now: new Date("2026-09-17T11:30:00.500Z"),
  })
})
afterEach(() => {
  vi.useRealTimers()
})

const open = async (zone?: RangeZone) => {
  const onApply = vi.fn<[string, string]>()
  renderComponent(
    <TimeRangePicker presets={TIME_PRESETS} zone={zone} onApply={onApply} />,
  )
  fireEvent.click(screen.getByRole("button", { name: "Time range" }))
  await waitFor(() => getHook("time-range-picker"))
  return onApply
}
const field = (name: string) =>
  getHook(`time-range-${name}`) as HTMLInputElement
const pickDays = async (from: string, to: string) => {
  fireEvent.click(getHook("time-range-dateFrom-calendar"))
  fireEvent.click(await screen.findByLabelText(from))
  fireEvent.click(screen.getByLabelText(to))
}
const apply = async (onApply: Awaited<ReturnType<typeof open>>) => {
  await act(async () => {
    fireEvent.click(getHook("time-range-apply"))
    await Promise.resolve()
  })
  await waitFor(() => expect(onApply).toHaveBeenCalled())
  return onApply.mock.calls[0].slice(0, 2)
}

it("includes the last microsecond of a completed UTC day in the calendar range", async () => {
  // Given
  const onApply = await open("utc")

  // When
  await pickDays("September 1, 2026", "September 2, 2026")

  // Then
  expect(field("dateFrom")).toHaveValue("2026-09-01 00:00:00")
  expect(field("dateTo")).toHaveValue("2026-09-02 23:59:59.999999")
  const [from, to] = await apply(onApply)
  expect(from).toBe("2026-09-01T00:00:00.000Z")
  expect(to).toBe("2026-09-02T23:59:59.999999Z")
  expect(timeRangeToDeclareEntries({ from, to })).toContainEqual({
    name: "timeTo",
    value: "'2026-09-02T23:59:59.999999Z'",
  })
})

it("keeps edits made while the previous range was being applied", async () => {
  // Given
  const onApply = await open("utc")
  let finish!: () => void
  const pending = new Promise<void>((resolve) => {
    finish = resolve
  })
  onApply.mockReturnValueOnce(pending)
  const changeFrom = (value: string) =>
    fireEvent.change(field("dateFrom"), { target: { value } })
  changeFrom("2026-09-01")
  fireEvent.change(field("dateTo"), { target: { value: "2026-09-05" } })
  await apply(onApply)

  // When
  changeFrom("2026-09-02")
  await act(async () => {
    finish()
    await pending
  })

  // Then
  expect(field("dateFrom")).toHaveValue("2026-09-02")
  fireEvent.click(getHook("time-range-apply"))
  await waitFor(() => expect(onApply).toHaveBeenCalledTimes(2))
  expect(onApply.mock.calls[1][0]).toBe("2026-09-02T00:00:00.000Z")
})

it("ends a range picked up to today now", async () => {
  const onApply = await open("utc")
  await pickDays("September 15, 2026", "September 17, 2026")
  expect(await apply(onApply)).toEqual(["2026-09-15T00:00:00.000Z", "now"])
})

it("says which zone it uses", async () => {
  await open("utc")
  expect(getHook("time-range-zone")).toHaveTextContent("Times are in UTC")
})

it("keeps the browser's zone where nothing else is asked for", async () => {
  const onApply = await open()
  expect(getHook("time-range-zone")).toHaveTextContent("GMT+03:00")
  fireEvent.change(field("dateFrom"), { target: { value: "2026-09-01 00:00" } })
  fireEvent.change(field("dateTo"), { target: { value: "2026-09-02 00:00" } })
  expect(await apply(onApply)).toEqual([
    "2026-09-01T00:00:00+03:00",
    "2026-09-02T00:00:00+03:00",
  ])
})
