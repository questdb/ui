// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest"
import { act } from "@testing-library/react"
import type { useMonitoringDashboard } from "../../../hooks/useMonitoringDashboard"
import type { MonitoringTarget } from "../../../utils/monitoring/types"
import { actions, selectors } from "../../../store"
import { RunningType } from "../../../store/Query/types"
import { StoreKey } from "../../../utils/localStorage/types"
import { LeftPanelType } from "../../../providers/LocalStorageProvider/types"
import {
  catalog,
  click,
  hook,
  mountDrawer,
  queryHook,
} from "./test/drawerHarness"

const opener = vi.hoisted(() => ({
  open: vi.fn<
    Parameters<ReturnType<typeof useMonitoringDashboard>["open"]>,
    Promise<void>
  >(),
  busy: false,
  inFlightTarget: undefined as MonitoringTarget | undefined,
}))
vi.mock("../../../hooks/useMonitoringDashboard", () => ({
  useMonitoringDashboard: () => opener,
}))

describe("drawer monitoring dashboard action", () => {
  // Opening a dashboard leaves the left panel as the user set it: only the
  // user, or a narrow window, hides it.
  it.each(["table", "matview"] as const)(
    "opens the selected %s, keeping the left panel and the drawer open",
    async (kind) => {
      // Given the drawer of a %s next to the Data sources panel
      const server = catalog()
      if (kind === "matview") {
        Object.assign(server.matViews[0], {
          refresh_type: "timer",
          timer_interval: 1,
          timer_interval_unit: "HOUR",
        })
      }
      opener.open.mockClear().mockResolvedValue()
      const panel = { type: LeftPanelType.DATASOURCES, width: 420 }
      localStorage.setItem(StoreKey.LEFT_PANEL_STATE, JSON.stringify(panel))
      const name = kind === "table" ? "trades" : "trades_mv"
      const store = await mountDrawer(name, kind)
      expect(hook("monitoring-dashboard")).toBeVisible()
      expect(hook("monitoring-dashboard")).toHaveTextContent(
        "Create monitoring dashboard",
      )

      // When the user creates its dashboard and it opens
      await click("monitoring-dashboard")
      await act(() => opener.open.mock.results[0].value as Promise<void>)

      // Then the open asks for that target only, and the drawer and the
      // stored left panel stay as they were
      expect(opener.open).toHaveBeenCalledTimes(1)
      const [request, isCurrent, ...rest] = opener.open.mock.calls[0]
      expect(rest).toEqual([])
      expect(request.target).toMatchObject({ kind, name })
      if (kind === "matview")
        expect(request.refreshSchedule).toMatchObject({
          refresh_type: "timer",
          timer_interval: 1,
          timer_interval_unit: "HOUR",
        })
      expect(isCurrent()).toBe(true)
      expect(selectors.console.getActiveSidebar(store.getState())?.type).toBe(
        "tableDetails",
      )
      expect(
        JSON.parse(localStorage.getItem(StoreKey.LEFT_PANEL_STATE)!),
      ).toEqual(panel)
    },
  )

  // The startup telemetry config read runs once. If it failed, the setting is
  // unknown: the dashboard says so instead of taking it for disabled.
  it("passes an unknown telemetry setting when the config was never read", async () => {
    const server = catalog()
    opener.open.mockClear()
    const store = await mountDrawer("trades_mv", "matview")
    expect(selectors.telemetry.getConfig(store.getState())).toBeUndefined()
    await click("monitoring-dashboard")
    expect(
      server.requests.some(({ query }) => query.startsWith("telemetry_config")),
    ).toBe(false)
    const [request] = opener.open.mock.calls[0]
    expect(request).toMatchObject({
      telemetryEnabled: false,
      telemetryUnknown: true,
    })
  })

  it("uses a loaded telemetry config without reading it again", async () => {
    const server = catalog()
    opener.open.mockClear()
    const store = await mountDrawer("trades_mv", "matview")
    act(() => {
      store.dispatch(
        actions.telemetry.setConfig({
          id: "0x1",
          enabled: true,
        } as never),
      )
    })
    await click("monitoring-dashboard")
    expect(
      server.requests.some(({ query }) => query.startsWith("telemetry_config")),
    ).toBe(false)
    const [request] = opener.open.mock.calls[0]
    expect(request).toMatchObject({
      telemetryEnabled: true,
      telemetryUnknown: false,
      target: { kind: "matview", name: "trades_mv" },
    })
  })

  it("does not advertise a dashboard for a non-WAL table", async () => {
    // Its history would come from WAL telemetry, which it has none of.
    const server = catalog()
    server.tables[0].walEnabled = false
    await mountDrawer("trades", "table")
    expect(queryHook("monitoring-dashboard")).not.toBeInTheDocument()
  })

  it.each(["view", "liveview"] as const)(
    "does not advertise an unsupported %s dashboard",
    async (kind) => {
      catalog()
      await mountDrawer(kind === "view" ? "trades_view" : "trades_lv", kind)
      expect(queryHook("monitoring-dashboard")).not.toBeInTheDocument()
    },
  )

  // Both locks keep the button focusable (aria-disabled): an opening keeps
  // the focus of the user who pressed it, and a busy editor's reason is read
  // from the button's tooltip.
  it.each([
    { state: "a dashboard is opening", busy: true, running: RunningType.NONE },
    {
      state: "the editor runs a query",
      busy: false,
      running: RunningType.QUERY,
    },
  ])("locks the action while $state", async ({ busy, running }) => {
    catalog()
    opener.open.mockClear()
    opener.busy = busy
    opener.inFlightTarget = busy ? { kind: "table", name: "trades" } : undefined
    try {
      const store = await mountDrawer()
      act(() => {
        store.dispatch(actions.query.toggleRunning(running))
      })
      expect(hook("monitoring-dashboard")).not.toBeDisabled()
      expect(hook("monitoring-dashboard")).toHaveAttribute(
        "aria-disabled",
        "true",
      )
      expect(hook("monitoring-dashboard")).toHaveAttribute(
        "aria-busy",
        String(busy),
      )
      // Only an opening dashboard shows progress.
      expect(queryHook("monitoring-dashboard-progress") !== null).toBe(busy)
      await click("monitoring-dashboard")
      expect(opener.open).not.toHaveBeenCalled()
    } finally {
      opener.busy = false
      opener.inFlightTarget = undefined
    }
  })

  it.each([false, true])(
    "disables another table's action without showing progress (creation started: %s)",
    async (busy) => {
      // Given an open for trades while the user is on another table
      catalog()
      opener.open.mockClear()
      opener.inFlightTarget = { kind: "table", name: "trades" }
      opener.busy = busy
      try {
        await mountDrawer("other", "table")

        // When the user sees and clicks the other table's action
        await click("monitoring-dashboard")

        // Then the action is disabled and never shows the first table's spinner
        expect(hook("monitoring-dashboard")).toBeDisabled()
        expect(hook("monitoring-dashboard")).toHaveAttribute(
          "aria-busy",
          "false",
        )
        expect(
          queryHook("monitoring-dashboard-progress"),
        ).not.toBeInTheDocument()
        expect(opener.open).not.toHaveBeenCalled()
      } finally {
        opener.busy = false
        opener.inFlightTarget = undefined
      }
    },
  )

  it("does not close a different target opened while a dashboard was being prepared", async () => {
    catalog()
    opener.open.mockClear()
    const store = await mountDrawer()
    await click("monitoring-dashboard")
    const [, isCurrent] = opener.open.mock.calls[0]
    act(() => {
      store.dispatch(
        actions.console.pushSidebarHistory({
          type: "tableDetails",
          payload: { tableName: "other", kind: "table" },
        }),
      )
    })
    expect(isCurrent()).toBe(false)
  })
})
