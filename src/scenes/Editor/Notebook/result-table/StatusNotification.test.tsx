// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import type { SingleQueryResult } from "../../../../store/notebook"
import {
  BACKGROUND_STOP_DELAY_MS,
  BACKGROUND_STOP_MIN_VISIBLE_MS,
  StatusNotification,
} from "./StatusNotification"
import type { StatementSlotView } from "./statementSlotView"

vi.mock("../../../../modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

it("shows the latest refresh duration instead of the retained row frame's duration", () => {
  const old = {
    compiler: 0,
    authentication: 0,
    count: 0,
    execute: 7e9,
    fetch: 8e9,
  }
  const slot: StatementSlotView = {
    key: "select 1",
    sql: "select 1",
    refreshing: null,
    fetchedAt: 1000,
    timings: old,
    result: {
      type: "dql",
      query: "select 1",
      columns: [{ name: "x", type: "INT" }],
      dataset: [[1]],
      count: 1,
      timings: old,
    },
  }
  const { container, rerender } = renderComponent(
    <StatusNotification slot={slot} />,
  )
  expect(container.textContent).toContain("8s")
  rerender(
    <StatusNotification
      slot={{
        ...slot,
        fetchedAt: 2000,
        timings: { ...old, execute: 4e8, fetch: 5e8 },
      }}
    />,
  )
  expect(container.textContent).toContain("500ms")
  expect(container.textContent).not.toContain("8s")
  rerender(
    <StatusNotification
      slot={{ ...slot, fetchedAt: 3000, timings: undefined }}
    />,
  )
  expect(container.textContent).not.toContain("8s")
  expect(container.textContent).toContain("OK")
})

it.each([
  {
    reason: "user",
    text: "Cancelled by user",
    live: "Query cancelled by user",
  },
  {
    reason: "deadline",
    text: "The agent's tool call timed out",
    live: "Query cancelled: The agent's tool call timed out",
  },
  {
    reason: "priorFailure",
    text: "Skipped: a previous query failed",
    live: "Query skipped: a previous query failed",
  },
] as const)(
  "says why a statement did not run (reason: $reason)",
  ({ reason, text, live }) => {
    // When
    renderComponent(
      <StatusNotification
        slot={{
          key: "select 1",
          sql: "select 1",
          refreshing: null,
          timings: undefined,
          result: { type: "cancelled", query: "select 1", reason },
        }}
      />,
    )

    // Then
    expect(screen.getByText(text)).toBeInTheDocument()
    expect(screen.getByRole("alert")).toHaveTextContent(live)
  },
)

describe("StatusNotification during a refresh round", () => {
  const rowsResult: SingleQueryResult = {
    type: "dql",
    query: "select 1",
    columns: [{ name: "x", type: "INT" }],
    dataset: [[1]],
    count: 1,
  }
  const timings = {
    compiler: 0,
    authentication: 0,
    count: 0,
    execute: 1e6,
    fetch: 1e6,
  }
  const slotOf = (over: Partial<StatementSlotView>): StatementSlotView => ({
    key: "select 1",
    sql: "select 1",
    refreshing: null,
    result: null,
    timings: undefined,
    ...over,
  })
  const stopButtons = (container: HTMLElement) =>
    container.querySelectorAll('button[aria-label="Stop"]')

  beforeEach(() => {
    vi.useFakeTimers()
  })

  // A slot with no result has nothing to keep on screen: any round fetching
  // it shows a waiting state with Stop at once. A slot with a steady line
  // keeps it; only a round that outlasts the delay adds Stop beside it.
  it.each([
    {
      name: "a background round over a slot with no result",
      slot: slotOf({ refreshing: "background" }),
      text: "Refreshing...",
      live: "Refreshing query",
      hook: "loading-notification",
      stopAtOnce: true,
    },
    {
      name: "a manual round over a slot with no result",
      slot: slotOf({ refreshing: "manual" }),
      text: "Refreshing...",
      live: "Refreshing query",
      hook: "loading-notification",
      stopAtOnce: true,
    },
    {
      name: "a background round over a slot with rows",
      slot: slotOf({
        refreshing: "background",
        result: rowsResult,
        fetchedAt: 1000,
        timings,
      }),
      text: "1 row",
      live: "Query succeeded: 1 rows",
      hook: "success-notification",
      stopAtOnce: false,
    },
    {
      name: "a background round over a slot whose last round failed",
      slot: slotOf({ refreshing: "background", refreshError: "boom" }),
      text: "Refresh failed: boom",
      live: "Refresh failed: boom",
      hook: "error-notification",
      stopAtOnce: false,
    },
  ])(
    "$name shows a stoppable status",
    ({ slot, text, live, hook, stopAtOnce }) => {
      const onCancelQuery = vi.fn()
      const { container } = renderComponent(
        <StatusNotification slot={slot} onCancelQuery={onCancelQuery} />,
      )
      expect(container.querySelector(`[data-hook="${hook}"]`)).not.toBeNull()
      expect(container.textContent).toContain(text)
      expect(container.textContent).not.toContain("Not run")
      expect(
        screen.getByRole(hook === "error-notification" ? "alert" : "status"),
      ).toHaveTextContent(live)
      expect(stopButtons(container)).toHaveLength(stopAtOnce ? 1 : 0)

      act(() => {
        vi.advanceTimersByTime(BACKGROUND_STOP_DELAY_MS)
      })
      expect(container.querySelector(`[data-hook="${hook}"]`)).not.toBeNull()
      expect(container.textContent).toContain(text)
      expect(stopButtons(container)).toHaveLength(1)
      fireEvent.click(stopButtons(container)[0])
      expect(onCancelQuery).toHaveBeenCalledWith("select 1")
    },
  )

  it.each([
    { name: "an idle slot with no result", slot: slotOf({}), text: "Not run" },
    {
      name: "an idle slot with rows",
      slot: slotOf({ result: rowsResult, fetchedAt: 1000, timings }),
      text: "1 row",
    },
  ])("$name offers no Stop", ({ slot, text }) => {
    const { container } = renderComponent(
      <StatusNotification slot={slot} onCancelQuery={vi.fn()} />,
    )
    act(() => {
      vi.advanceTimersByTime(BACKGROUND_STOP_DELAY_MS)
    })
    expect(container.textContent).toContain(text)
    expect(stopButtons(container)).toHaveLength(0)
  })

  it("drops a slow background round's Stop once the round ends", () => {
    const slot = slotOf({
      refreshing: "background",
      result: rowsResult,
      fetchedAt: 1000,
      timings,
    })
    const { container, rerender } = renderComponent(
      <StatusNotification slot={slot} onCancelQuery={vi.fn()} />,
    )
    act(() => {
      vi.advanceTimersByTime(BACKGROUND_STOP_DELAY_MS)
    })
    expect(stopButtons(container)).toHaveLength(1)
    rerender(
      <StatusNotification
        slot={{ ...slot, refreshing: null }}
        onCancelQuery={vi.fn()}
      />,
    )
    act(() => {
      vi.advanceTimersByTime(BACKGROUND_STOP_MIN_VISIBLE_MS)
    })
    expect(stopButtons(container)).toHaveLength(0)
    expect(
      container.querySelector('[data-hook="success-notification"]'),
    ).not.toBeNull()
  })

  it("shows a replaced error result directly without a Refresh failed prefix while keeping it for rows", () => {
    // Given an error slot whose refreshError matches its replaced error result
    const errorSlot = slotOf({
      result: {
        type: "error",
        query: "select @derivedFilter",
        error: "tried to use undeclared variable `@derivedFilter`",
      },
      refreshError: "tried to use undeclared variable `@derivedFilter`",
    })
    const rowsWithErrorSlot = slotOf({
      result: rowsResult,
      refreshError: "tried to use undeclared variable `@derivedFilter`",
    })

    // When both render
    const { container, rerender } = renderComponent(
      <StatusNotification slot={errorSlot} />,
    )

    // Then the error slot displays the error message directly
    expect(container.textContent).toContain(
      "tried to use undeclared variable `@derivedFilter`",
    )
    expect(container.textContent).not.toContain("Refresh failed:")
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Query failed: tried to use undeclared variable `@derivedFilter`",
    )

    // And a slot with retained DQL rows keeps the Refresh failed prefix
    rerender(<StatusNotification slot={rowsWithErrorSlot} />)
    expect(container.textContent).toContain(
      "Refresh failed: tried to use undeclared variable `@derivedFilter`",
    )
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Refresh failed: tried to use undeclared variable `@derivedFilter`",
    )
  })
})
