// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { Button } from "../../../components"
import { getHook, queryHook, renderComponent } from "../../../test/component"
import { timeRangeToDeclareEntries } from "../Notebook/variables/timeRange"
import { TimeRangePicker } from "."
import { TIME_PRESETS } from "./presets"
import { TimePresetList } from "./TimePresetList"
import type { DateRange, RangeZone } from "./utils"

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

type OnApplyArgs = [
  dateFrom: string,
  dateTo: string,
  signal: AbortSignal,
  onProgress: (message: string, committing: boolean) => void,
]

const open = async (
  zone?: RangeZone,
  applied?: DateRange,
  onClear?: () => Promise<void> | void,
) => {
  const onApply = vi.fn<OnApplyArgs, Promise<void> | void>()
  renderComponent(
    <TimeRangePicker
      presets={TIME_PRESETS}
      zone={zone}
      onApply={onApply}
      onClear={onClear}
      {...applied}
    />,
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
  const [from, to] = onApply.mock.calls[0]
  return [from, to] as [string, string]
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
    value: "'2026-09-02T23:59:59.999999Z'::timestamp",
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

it.each<[string, () => unknown]>([
  [
    "types another To",
    () => fireEvent.change(field("dateTo"), { target: { value: "now" } }),
  ],
  [
    "picks days in the calendar",
    () => pickDays("September 1, 2026", "September 2, 2026"),
  ],
])("drops the messages of a refused range when the user %s", async (_, fix) => {
  // Given a range that Apply has refused
  await open("utc")
  fireEvent.change(field("dateFrom"), { target: { value: "now-1h" } })
  fireEvent.change(field("dateTo"), { target: { value: "now-2h" } })
  fireEvent.click(getHook("time-range-apply"))
  const messages = () => screen.queryAllByText(/^(From|To) date must be/)
  await waitFor(() => expect(messages()).toHaveLength(2))

  // When
  await fix()

  // Then
  await waitFor(() => expect(messages()).toEqual([]))
})

it("ends a range picked up to today now", async () => {
  const onApply = await open("utc")
  await pickDays("September 15, 2026", "September 17, 2026")
  expect(await apply(onApply)).toEqual(["2026-09-15T00:00:00.000Z", "now"])
})

it("reaches days from years ago in the calendar of either bound", async () => {
  // Given a saved range from years ago
  const onApply = await open("utc", {
    dateFrom: "2020-03-01T00:00:00.000Z",
    dateTo: "2020-03-05T00:00:00.000Z",
  })

  // When the user goes back another month from it in To's calendar
  fireEvent.click(getHook("time-range-dateTo-calendar"))
  fireEvent.click(await screen.findByRole("button", { name: "‹" }))
  fireEvent.click(await screen.findByLabelText("February 10, 2020"))
  fireEvent.click(screen.getByLabelText("February 12, 2020"))

  // Then
  expect(await apply(onApply)).toEqual([
    "2020-02-10T00:00:00.000Z",
    "2020-02-12T23:59:59.999999Z",
  ])
})

it("takes the first quick range found on Enter, not the form around the search", async () => {
  // Given the quick ranges in a form, as in the time range of a cell
  const onSelect = vi.fn()
  const onSubmit = vi.fn()
  renderComponent(
    <form onSubmit={onSubmit}>
      <TimePresetList
        presets={TIME_PRESETS}
        selected={null}
        disabled={false}
        onSelect={onSelect}
        dataHook="preset"
      />
      <Button type="submit">Apply</Button>
    </form>,
  )
  const search = screen.getByRole("textbox", { name: "Search time presets" })

  // When
  await userEvent.type(search, "yesterday{Enter}")
  await userEvent.type(search, " without a match{Enter}")

  // Then
  expect(onSelect.mock.calls).toEqual([
    [{ dateFrom: "now-1d/d", dateTo: "now-1d/d", label: "Yesterday" }],
  ])
  expect(onSubmit).not.toHaveBeenCalled()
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

it("clears the preset search on Escape before closing the picker", async () => {
  // Given an open picker with unsaved From/To edits and a filtered preset search
  const user = userEvent.setup()
  const onApply = await open("utc")
  fireEvent.change(field("dateFrom"), { target: { value: "now-2h" } })
  fireEvent.change(field("dateTo"), { target: { value: "now" } })
  const search = screen.getByRole("textbox", { name: "Search time presets" })
  await user.type(search, "week")
  expect(screen.getAllByRole("option")).toHaveLength(4)

  // When Escape is pressed while the search input is non-empty
  await user.keyboard("{Escape}")

  // Then the search clears, focus stays in search, and the picker stays open with edits intact
  expect(search).toHaveValue("")
  expect(search).toHaveFocus()
  expect(getHook("time-range-picker")).toBeInTheDocument()
  expect(field("dateFrom")).toHaveValue("now-2h")
  expect(field("dateTo")).toHaveValue("now")
  expect(screen.getAllByRole("option")).toHaveLength(TIME_PRESETS.length)

  // When Escape is pressed again with an empty search
  await user.keyboard("{Escape}")

  // Then the picker closes without applying
  expect(
    screen.queryByRole("textbox", { name: "Search time presets" }),
  ).toBeNull()
  expect(onApply).not.toHaveBeenCalled()
})

it("closes on Escape from From input even when preset search has text", async () => {
  // Given an open picker with text in preset search and focus moved to From
  const user = userEvent.setup()
  const onApply = await open("utc")
  const search = screen.getByRole("textbox", { name: "Search time presets" })
  await user.type(search, "week")
  await user.click(field("dateFrom"))
  expect(field("dateFrom")).toHaveFocus()

  // When Escape is pressed outside the preset list
  await user.keyboard("{Escape}")

  // Then the picker closes immediately without stealing focus to preset search
  expect(
    screen.queryByRole("textbox", { name: "Search time presets" }),
  ).toBeNull()
  expect(onApply).not.toHaveBeenCalled()
})

it("constrains the status message within the action row so long errors truncate", async () => {
  // Given an open picker whose apply rejects with a long storage error
  const errorMessage =
    "The change could not be saved. Your browser storage may be full."
  const onApply = await open("utc")
  onApply.mockRejectedValueOnce(new Error(errorMessage))
  fireEvent.change(field("dateFrom"), { target: { value: "now-1h" } })
  fireEvent.change(field("dateTo"), { target: { value: "now" } })

  // When Apply fails and shows the status message
  await apply(onApply)
  const status = getHook("time-range-status")
  await waitFor(() => expect(status).toHaveTextContent(errorMessage))

  // Then both the action row and status container constrain width for ellipsis truncation
  const actionRowStyle = getComputedStyle(status.parentElement!)
  const statusStyle = getComputedStyle(status)
  expect(actionRowStyle.width).toBe("100%")
  expect(actionRowStyle.minWidth).toBe("0")
  expect(statusStyle.flexGrow).toBe("1")
  expect(statusStyle.minWidth).toBe("0")
  expect(statusStyle.overflow).toBe("hidden")
})

it("renders non-nested preset options and navigates them from search with arrow, Home, End, and Enter keys", async () => {
  // Given a searchable preset list
  const user = userEvent.setup()
  const onSelect = vi.fn()
  renderComponent(
    <TimePresetList
      presets={TIME_PRESETS}
      selected={null}
      disabled={false}
      onSelect={onSelect}
      dataHook="preset"
    />,
  )

  // Then no option nests a button element
  const options = screen.getAllByRole("option")
  expect(options).toHaveLength(TIME_PRESETS.length)
  options.forEach((option) => {
    expect(option.querySelector("button")).toBeNull()
  })

  // When navigating filtered presets from the search input with ArrowDown, ArrowUp, and Enter
  const search = screen.getByRole("textbox", { name: "Search time presets" })
  await user.type(search, "week")
  const filtered = screen.getAllByRole("option")
  expect(filtered).toHaveLength(4)
  expect(search).toHaveAttribute("aria-activedescendant", filtered[0].id)

  await user.keyboard("{ArrowDown}")
  expect(search).toHaveAttribute("aria-activedescendant", filtered[1].id)

  await user.keyboard("{ArrowDown}")
  expect(search).toHaveAttribute("aria-activedescendant", filtered[2].id)

  await user.keyboard("{ArrowUp}")
  expect(search).toHaveAttribute("aria-activedescendant", filtered[1].id)

  // Home, End, and Shift+Home/End remain available for text editing while search has text
  expect(fireEvent.keyDown(search, { key: "Home" })).toBe(true)
  expect(fireEvent.keyDown(search, { key: "End" })).toBe(true)
  expect(fireEvent.keyDown(search, { key: "Home", shiftKey: true })).toBe(true)
  expect(fireEvent.keyDown(search, { key: "End", shiftKey: true })).toBe(true)
  expect(search).toHaveAttribute("aria-activedescendant", filtered[1].id)

  await user.keyboard("{Enter}")

  // Then the highlighted preset is selected
  expect(onSelect).toHaveBeenCalledTimes(1)
  expect(onSelect).toHaveBeenCalledWith(
    TIME_PRESETS.find((preset) => preset.label === "Previous week"),
  )

  // When Escape is pressed while focus is on the listbox with a non-empty query
  const listbox = screen.getByRole("listbox", { name: "Quick ranges" })
  listbox.focus()
  expect(listbox).toHaveFocus()
  await user.keyboard("{End}")
  expect(listbox).toHaveAttribute("aria-activedescendant", filtered[3].id)
  await user.keyboard("{Home}")
  expect(listbox).toHaveAttribute("aria-activedescendant", filtered[0].id)
  await user.keyboard("{Escape}")

  // Then the search clears and restores focus to the search input
  expect(search).toHaveValue("")
  expect(search).toHaveFocus()
  expect(screen.getAllByRole("option")).toHaveLength(TIME_PRESETS.length)
})

it("keeps scroll position when clicking a scrolled preset option", () => {
  // Given a scrolled preset listbox with no active keyboard highlight
  const onSelect = vi.fn()
  renderComponent(
    <TimePresetList
      presets={TIME_PRESETS}
      selected={null}
      disabled={false}
      onSelect={onSelect}
      dataHook="preset"
    />,
  )
  const listbox = screen.getByRole("listbox", { name: "Quick ranges" })
  listbox.scrollTop = 500
  const options = screen.getAllByRole("option")
  const lastOption = options[options.length - 1]

  // When pressing mouse down and clicking the scrolled option
  const mousedownAllowed = fireEvent.mouseDown(lastOption)
  fireEvent.click(lastOption)

  // Then mousedown prevents focus-induced scroll reset and the clicked option is selected
  expect(mousedownAllowed).toBe(false)
  expect(listbox.scrollTop).toBe(500)
  expect(onSelect).toHaveBeenCalledWith(TIME_PRESETS[TIME_PRESETS.length - 1])
})

it("uses a single tab stop with arrow, Home, End, Enter, and Space navigation on a non-searchable preset list", async () => {
  // Given a short preset list without a search input surrounded by focusable controls
  const user = userEvent.setup()
  const shortPresets = TIME_PRESETS.slice(0, 4)
  const onSelect = vi.fn()
  renderComponent(
    <div>
      <Button>Before</Button>
      <TimePresetList
        presets={shortPresets}
        selected={null}
        disabled={false}
        onSelect={onSelect}
        dataHook="preset"
      />
      <Button>After</Button>
    </div>,
  )

  expect(
    screen.queryByRole("textbox", { name: "Search time presets" }),
  ).toBeNull()
  const before = screen.getByRole("button", { name: "Before" })
  const after = screen.getByRole("button", { name: "After" })
  const listbox = screen.getByRole("listbox", { name: "Quick ranges" })
  const options = screen.getAllByRole("option")

  // When tabbing into the listbox
  before.focus()
  await user.tab()
  expect(listbox).toHaveFocus()
  expect(listbox).toHaveAttribute("aria-activedescendant", options[0].id)

  // When navigating with End, ArrowUp, Space, Home, ArrowDown, and Enter
  await user.keyboard("{End}")
  expect(listbox).toHaveAttribute("aria-activedescendant", options[3].id)
  await user.keyboard("{ArrowUp}")
  expect(listbox).toHaveAttribute("aria-activedescendant", options[2].id)
  await user.keyboard(" ")
  await user.keyboard("{Home}{ArrowDown}{Enter}")

  // Then Space and Enter select the active presets
  expect(onSelect.mock.calls).toEqual([[shortPresets[2]], [shortPresets[1]]])

  // When tabbing again from the listbox
  await user.tab()

  // Then focus moves directly past the list in a single tab stop
  expect(after).toHaveFocus()
})

it("constrains picker width and allows shrinking and wrapping on narrow viewports", async () => {
  // Given an open picker with an applied range and a Clear action
  await open(
    "utc",
    {
      dateFrom: "2026-09-01T00:00:00.000Z",
      dateTo: "2026-09-05T00:00:00.000Z",
    },
    vi.fn(),
  )

  // When inspecting the root, presets pane, and footer styles
  const root = getHook("time-range-picker")
  const presets = screen
    .getByRole("listbox", { name: "Quick ranges" })
    .closest("div")?.parentElement
  const footer = getHook("time-range-clear").parentElement?.parentElement
  const rootStyle = getComputedStyle(root)
  const presetsStyle = getComputedStyle(presets!)
  const footerStyle = getComputedStyle(footer!)

  // Then root width clamps to the viewport, presets can shrink, and footer wraps
  const styledCss = Array.from(document.querySelectorAll("style[data-styled]"))
    .map((style) => style.textContent ?? "")
    .join("\n")
  expect(styledCss).toMatch(/width:\s*min\(58rem,\s*calc\(100vw - 1\.6rem\)\)/)
  expect(rootStyle.width).not.toBe("58rem")
  expect(rootStyle.maxWidth).toBe("100%")
  expect(rootStyle.overflowY).toBe("auto")
  expect(presetsStyle.minWidth).toBe("0")
  expect(footerStyle.flexWrap).toBe("wrap")
})

it("aborts an in-flight range fetch when From or To is edited and keeps committing ranges running", async () => {
  // Given an open picker whose first apply is fetching dependent options
  const onApply = await open("utc")
  let firstSignal!: AbortSignal
  let firstProgress!: (message: string, committing: boolean) => void
  let resolveFirst!: () => void
  onApply.mockImplementationOnce((_from, _to, signal, onProgress) => {
    firstSignal = signal
    firstProgress = onProgress
    return new Promise<void>((resolve) => {
      resolveFirst = resolve
    })
  })
  fireEvent.change(field("dateFrom"), { target: { value: "2026-09-01" } })
  fireEvent.change(field("dateTo"), { target: { value: "2026-09-05" } })
  await apply(onApply)
  act(() => firstProgress("Loading values for @symbol...", false))
  expect(getHook("time-range-stop")).toBeInTheDocument()
  expect(queryHook("time-range-apply")).toBeNull()

  // When the user edits From while the fetch is still running
  fireEvent.change(field("dateFrom"), { target: { value: "2026-09-02" } })

  // Then the superseded fetch aborts immediately and Apply re-enables without waiting
  expect(firstSignal.aborted).toBe(true)
  expect(queryHook("time-range-stop")).toBeNull()
  expect(getHook("time-range-apply")).toBeEnabled()
  expect(getHook("time-range-status")).toHaveTextContent("")

  // When the superseded promise settles later, the popover stays open with the draft
  await act(async () => {
    resolveFirst()
    await Promise.resolve()
  })
  expect(getHook("time-range-picker")).toBeInTheDocument()
  expect(field("dateFrom")).toHaveValue("2026-09-02")

  // When a second apply reaches the committing phase
  let secondSignal!: AbortSignal
  let secondProgress!: (message: string, committing: boolean) => void
  let resolveSecond!: () => void
  onApply.mockImplementationOnce((_from, _to, signal, onProgress) => {
    secondSignal = signal
    secondProgress = onProgress
    return new Promise<void>((resolve) => {
      resolveSecond = resolve
    })
  })
  fireEvent.click(getHook("time-range-apply"))
  await waitFor(() => expect(onApply).toHaveBeenCalledTimes(2))
  expect(onApply.mock.calls[1].slice(0, 2)).toEqual([
    "2026-09-02T00:00:00.000Z",
    "2026-09-05T00:00:00.000Z",
  ])
  act(() => secondProgress("Saving time range...", true))

  // Then Stop hides in favor of disabled Apply and editing To does not abort the commit
  expect(queryHook("time-range-stop")).toBeNull()
  expect(getHook("time-range-apply")).toBeDisabled()
  fireEvent.change(field("dateTo"), { target: { value: "2026-09-06" } })
  expect(secondSignal.aborted).toBe(false)
  await act(async () => {
    resolveSecond()
    await Promise.resolve()
  })
  expect(getHook("time-range-picker")).toBeInTheDocument()
  expect(field("dateTo")).toHaveValue("2026-09-06")
})

it("cancels an in-flight apply when Stop is clicked without closing or losing draft bounds", async () => {
  // Given an open picker with draft bounds and a slow apply in flight
  const onApply = await open("utc")
  let capturedSignal!: AbortSignal
  let rejectPending!: (reason?: unknown) => void
  onApply.mockImplementationOnce((_from, _to, signal, onProgress) => {
    capturedSignal = signal
    onProgress("Loading values for @symbol...", false)
    return new Promise<void>((_resolve, reject) => {
      rejectPending = reject
    })
  })
  fireEvent.change(field("dateFrom"), { target: { value: "2026-09-01" } })
  fireEvent.change(field("dateTo"), { target: { value: "2026-09-05" } })
  await apply(onApply)

  // When the user clicks Stop
  fireEvent.click(getHook("time-range-stop"))

  // Then the request aborts, popover stays open with draft bounds intact, and Apply re-enables
  expect(capturedSignal.aborted).toBe(true)
  expect(getHook("time-range-picker")).toBeInTheDocument()
  expect(field("dateFrom")).toHaveValue("2026-09-01")
  expect(field("dateTo")).toHaveValue("2026-09-05")
  expect(queryHook("time-range-stop")).toBeNull()
  expect(getHook("time-range-apply")).toBeEnabled()

  // When the aborted apply rejects with AbortError, no error is shown and popover stays open
  await act(async () => {
    rejectPending(new DOMException("Aborted", "AbortError"))
    await Promise.resolve()
  })
  expect(getHook("time-range-picker")).toBeInTheDocument()
  expect(getHook("time-range-status")).toHaveTextContent("")
})
