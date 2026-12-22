// @vitest-environment jsdom
import React from "react"
import { describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import type { SingleQueryResult } from "../../../../store/notebook"
import { TabBar } from "./TabBar"
import type { StatementSlotView } from "./statementSlotView"

vi.mock("../../../../modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const rows: SingleQueryResult = {
  type: "dql",
  query: "select 1",
  columns: [{ name: "x", type: "INT" }],
  dataset: [[1]],
  count: 1,
}

const slotOf = (over: Partial<StatementSlotView>): StatementSlotView => ({
  key: "select 1",
  sql: "select 1",
  refreshing: null,
  result: null,
  timings: undefined,
  ...over,
})

describe("TabBar slot icon", () => {
  // Polls keep a settled tab's icon; only a tab with nothing settled to show
  // spins during a background round.
  it.each([
    { name: "idle, no result", slot: slotOf({}), hook: "result-tab-not-run" },
    {
      name: "background round, no result",
      slot: slotOf({ refreshing: "background" }),
      hook: "result-tab-loading",
    },
    {
      name: "manual round, no result",
      slot: slotOf({ refreshing: "manual" }),
      hook: "result-tab-loading",
    },
    {
      name: "background round, rows",
      slot: slotOf({ refreshing: "background", result: rows }),
      hook: "result-tab-success",
    },
    {
      name: "manual round, rows",
      slot: slotOf({ refreshing: "manual", result: rows }),
      hook: "result-tab-loading",
    },
    {
      name: "background round, last round failed",
      slot: slotOf({ refreshing: "background", refreshError: "boom" }),
      hook: "result-tab-refresh-error",
    },
  ])("$name shows $hook", ({ slot, hook }) => {
    const { container } = renderComponent(
      <TabBar
        cellId="c1"
        slots={[slot, slotOf({ key: "select 2", sql: "select 2" })]}
        activeSlotIndex={0}
      />,
    )
    const firstTab = container.querySelectorAll('[role="tab"]')[0]
    expect(firstTab.querySelector(`[data-hook="${hook}"]`)).not.toBeNull()
  })
})
