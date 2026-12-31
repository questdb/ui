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
import {
  buildStatementSlotViews,
  type StatementSlotView,
  type SlotRefreshChannel,
} from "./statementSlotView"
import { deriveStatementFrame, statementKeysFor } from "../statementIdentity"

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

  it("lets the user stop a queued retry after a failed refresh", () => {
    // Given two refresh failures, with only the second statement being retried
    const queries = ["select 1", "select 2"]
    const [first, retry] = statementKeysFor(queries)
    const frame = deriveStatementFrame(queries, {
      results: [
        rowsResult,
        { type: "queued", query: queries[1], waitingForSlot: true },
      ],
      activeResultIndex: 1,
      timestamp: 1,
    })!
    const refresh: SlotRefreshChannel = {
      slotErrors: new Map([
        [first, "other error"],
        [retry, "query timed out"],
      ]),
      slotFetching: new Set(),
      slotRefreshTiming: new Map(),
      slotVerifiedAt: new Map(),
      slotVerifiedTimings: new Map(),
      manualGridRefresh: false,
    }
    const slots = buildStatementSlotViews(frame, refresh)
    const onCancelQuery = vi.fn()

    // When the user views the retry before a request slot is free
    const { rerender } = renderComponent(
      <StatusNotification slot={slots[1]} onCancelQuery={onCancelQuery} />,
    )

    // Then the retry can be stopped and the sibling's failure is still visible
    expect(screen.getByRole("status")).toHaveTextContent("Query queued")
    fireEvent.click(screen.getByRole("button", { name: "Stop" }))
    expect(onCancelQuery).toHaveBeenCalledWith(retry)
    expect(slots[0].refreshError).toBe("other error")

    // The prior failure must not reappear while a sibling is still running.
    frame.slots[0].result = { type: "running", query: queries[0] }
    frame.slots[1].result = {
      type: "cancelled",
      query: queries[1],
      reason: "user",
    }
    const stopped = buildStatementSlotViews(frame, refresh)
    rerender(<StatusNotification slot={stopped[1]} />)
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Query cancelled by user",
    )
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

  it("shows elapsed time and active timeout during a manual grid refresh", () => {
    // Given a manual grid refresh admitted at T0 with a 30 minute timeout
    vi.setSystemTime(10_000)
    const slot = slotOf({
      refreshing: "manual",
      refreshStartedAt: 10_000,
      refreshTimeoutMs: 1_800_000,
      result: rowsResult,
      fetchedAt: 1000,
      timings,
    })

    // When StatusNotification renders and 1 second elapses
    const { container, rerender } = renderComponent(
      <StatusNotification slot={slot} onCancelQuery={vi.fn()} />,
    )
    expect(container.textContent).toContain("Refreshing...")
    expect(container.textContent).toContain("Elapsed: <1s/30m")
    const stopButton = screen.getByRole("button", { name: "Stop" })
    const elapsed = container.querySelector('[data-hook="query-elapsed-time"]')!
    expect(
      stopButton.compareDocumentPosition(elapsed) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()

    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(container.textContent).toContain("Elapsed: 1s/30m")

    // When the refresh settles, the elapsed clock unmounts cleanly
    rerender(
      <StatusNotification
        slot={{
          ...slot,
          refreshing: null,
          refreshStartedAt: undefined,
          refreshTimeoutMs: undefined,
        }}
        onCancelQuery={vi.fn()}
      />,
    )
    expect(container.textContent).not.toContain("Elapsed:")
  })

  it("switches immediately from held Refreshing to Queued for a limiter-queued retry", () => {
    // Given a manual refresh currently showing "Refreshing..."
    const slot = slotOf({
      refreshing: "manual",
      result: rowsResult,
      fetchedAt: 1000,
      timings,
    })
    const { container, rerender } = renderComponent(
      <StatusNotification slot={slot} onCancelQuery={vi.fn()} />,
    )
    expect(container.textContent).toContain("Refreshing...")

    // When a foreground retry preempts it within the 250ms minimum display window
    act(() => {
      vi.advanceTimersByTime(50)
    })
    rerender(
      <StatusNotification
        slot={slotOf({
          refreshing: null,
          result: { type: "queued", query: "select 1", waitingForSlot: true },
        })}
        onCancelQuery={vi.fn()}
      />,
    )

    // Then Queued and its Stop action show immediately instead of held Refreshing...
    expect(container.textContent).toContain("Queued")
    expect(container.textContent).not.toContain("Refreshing...")
    expect(screen.getByRole("button", { name: "Stop" })).toBeVisible()
  })

  it("keeps elapsed time visible through the 250ms hold after a fast manual refresh", () => {
    // Given a manual refresh admitted at T0 with a 30 minute timeout
    vi.setSystemTime(10_000)
    const slot = slotOf({
      refreshing: "manual",
      refreshStartedAt: 10_000,
      refreshTimeoutMs: 1_800_000,
      result: rowsResult,
      fetchedAt: 1000,
      timings,
    })
    const { container, rerender } = renderComponent(
      <StatusNotification slot={slot} onCancelQuery={vi.fn()} />,
    )
    expect(container.textContent).toContain("Refreshing...")
    expect(container.textContent).toContain("Elapsed: <1s/30m")

    // When the refresh settles after 50ms within the minimum display window
    act(() => {
      vi.advanceTimersByTime(50)
    })
    rerender(
      <StatusNotification
        slot={{
          ...slot,
          refreshing: null,
          refreshStartedAt: undefined,
          refreshTimeoutMs: undefined,
        }}
        onCancelQuery={vi.fn()}
      />,
    )

    // Then elapsed time remains mounted beside Refreshing... until the hold expires
    expect(container.textContent).toContain("Refreshing...")
    expect(container.textContent).toContain("Elapsed: <1s/30m")

    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(container.textContent).not.toContain("Refreshing...")
    expect(container.textContent).not.toContain("Elapsed:")
    expect(container.textContent).toContain("1 row")
  })

  it("omits elapsed time when no timeout override is active", () => {
    // Given a running slot and a manual refresh slot using the server default
    vi.setSystemTime(10_000)
    const { container, rerender } = renderComponent(
      <StatusNotification
        slot={slotOf({
          result: { type: "running", query: "select 1", startedAt: 10_000 },
        })}
        onCancelQuery={vi.fn()}
      />,
    )

    // Then Running... renders without an elapsed time readout
    expect(container.textContent).toContain("Running...")
    expect(container.textContent).not.toContain("Elapsed:")

    // When rendering a manual refresh without a timeout override
    rerender(
      <StatusNotification
        slot={slotOf({
          refreshing: "manual",
          refreshStartedAt: 10_000,
          result: rowsResult,
          fetchedAt: 1000,
          timings,
        })}
        onCancelQuery={vi.fn()}
      />,
    )

    // Then Refreshing... also omits the elapsed time readout
    expect(container.textContent).toContain("Refreshing...")
    expect(container.textContent).not.toContain("Elapsed:")

    // When a timeout override is active on a running slot, Stop renders before elapsed time
    rerender(
      <StatusNotification
        slot={slotOf({
          result: {
            type: "running",
            query: "select 1",
            startedAt: 10_000,
            statementTimeoutMs: 1_800_000,
          },
        })}
        onCancelQuery={vi.fn()}
      />,
    )
    expect(container.textContent).toContain("Elapsed: <1s/30m")
    const stopButton = screen.getByRole("button", { name: "Stop" })
    const elapsed = container.querySelector('[data-hook="query-elapsed-time"]')!
    expect(
      stopButton.compareDocumentPosition(elapsed) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })
})
