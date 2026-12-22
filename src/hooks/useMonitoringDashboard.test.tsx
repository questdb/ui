// @vitest-environment jsdom
import React from "react"
import { denyReasonFailClosedClassify } from "../utils/tools/permissions"
import {
  act,
  fireEvent,
  render,
  within,
  type RenderResult,
} from "@testing-library/react"
import { renderComponent } from "../test/component"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { trackEvent } from "../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../modules/ConsoleEventTracker/events"
import { useMonitoringDashboard } from "./useMonitoringDashboard"
import { NotebookToolError } from "../utils/notebooks/notebookToolError"
import type { Buffer } from "../store/buffers"
import type {
  MonitoringOpenResult,
  MonitoringRequest,
} from "../utils/monitoring/openDashboard"

const mocks = vi.hoisted(() => ({
  editor: {
    addOrReuseBuffer: vi.fn(),
    setActiveBuffer: vi.fn(),
    // The script lock as the last render saw it, and as it is now.
    tabsDisabled: false,
    getTabsDisabled: () => mocks.editor.tabsDisabled,
    getActiveBufferId: () => mocks.activeBufferId,
  },
  // The tab on screen.
  activeBufferId: 5 as number | undefined,
  // A single editor query in flight (redux `running`), not a script.
  editorQueryRunning: false,
  openDashboard: vi.fn(),
  getById: vi.fn(),
  error: vi.fn(),
  info: vi.fn<[content: unknown, options?: unknown], void>(),
}))
vi.mock("../providers/EditorProvider", () => ({
  useEditor: () => mocks.editor,
}))
vi.mock("./useEditorBusy", () => ({
  useEditorBusy: () => () =>
    mocks.editor.tabsDisabled || mocks.editorQueryRunning,
}))
vi.mock("../utils/monitoring/openDashboard", () => ({
  openMonitoringDashboard: mocks.openDashboard,
}))
vi.mock("../store/buffers", () => ({
  bufferStore: {
    getById: mocks.getById,
  },
}))
vi.mock("../modules/ConsoleEventTracker", () => ({ trackEvent: vi.fn() }))
vi.mock("../components/Toast", () => ({
  toast: { error: mocks.error, info: mocks.info },
}))

const READY_TOAST = "Monitoring dashboard for trades is ready. [View]"

const request: MonitoringRequest = {
  target: { kind: "table", name: "trades" },
  telemetryEnabled: true,
}
const buffer: Buffer = {
  id: 1,
  label: "trades · monitoring",
  value: "",
  position: 0,
  notebookViewState: {
    cells: [{ id: "health", position: 0, value: "select 1" }],
  },
}
const deferred = <T,>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

let renderer: RenderResult | undefined
const mount = () => {
  let hook!: ReturnType<typeof useMonitoringDashboard>
  const Harness = () => {
    hook = useMonitoringDashboard()
    return null
  }
  act(() => {
    renderer = render(<Harness />)
  })
  return () => hook
}

// Matches the canActivate check a switch is given.
const ANY_FUNCTION: unknown = expect.any(Function)

// The info toasts shown, as the user reads them: a toast with an action
// lists it in brackets.
const infoToasts = () =>
  mocks.info.mock.calls.map(([content]) => {
    if (typeof content === "string") return content
    const { container, unmount } = renderComponent(
      content as React.ReactElement,
    )
    const actions = within(container).queryAllByRole("button")
    const text = actions.reduce(
      (rest, action) => rest.replace(action.textContent ?? "", ""),
      container.textContent ?? "",
    )
    unmount()
    return actions.length > 0
      ? `${text} [${actions.map((action) => action.textContent).join(", ")}]`
      : text
  })

// The dashboards brought to the front, as their open events record them.
const openEvents = () =>
  vi
    .mocked(trackEvent)
    .mock.calls.filter(
      ([name]) => name === ConsoleEvent.MONITORING_DASHBOARD_OPEN,
    ).length

// Like the real opener: reports a creation before it creates.
const opens =
  (outcome: MonitoringOpenResult["outcome"]) =>
  (_request: unknown, _addBuffer: unknown, onProgress?: () => void) => {
    if (outcome === "created") onProgress?.()
    return Promise.resolve<MonitoringOpenResult>({ buffer, outcome })
  }

beforeEach(() => {
  vi.resetAllMocks()
  mocks.activeBufferId = 5
  mocks.editor.tabsDisabled = false
  mocks.editorQueryRunning = false
  mocks.getById.mockResolvedValue(buffer)
  mocks.editor.setActiveBuffer.mockResolvedValue(true)
  mocks.openDashboard
    .mockImplementation(opens("reused"))
    .mockImplementationOnce(opens("created"))
})
afterEach(() => {
  act(() => renderer?.unmount())
})

describe("monitoring dashboard opening lock", () => {
  it("ignores repeated clicks until the dashboard is activated, then unlocks", async () => {
    const activation = deferred<boolean>()
    mocks.editor.setActiveBuffer.mockReturnValueOnce(activation.promise)
    const hook = mount()
    let initial!: Promise<void>
    await act(async () => {
      initial = hook().open(request, () => true)
      await hook().open(request, () => true)
    })
    expect(hook().busy).toBe(true)
    expect(mocks.openDashboard).toHaveBeenCalledTimes(1)

    await act(async () => {
      activation.resolve(true)
      await initial
    })
    expect(openEvents()).toBe(1)
    expect(hook().busy).toBe(false)

    await act(async () => {
      await hook().open(request, () => true)
    })
    expect(openEvents()).toBe(2)
    expect(mocks.openDashboard).toHaveBeenCalledTimes(2)
  })

  // The drawer's action unmounts when the drawer switches to Details and
  // back, and the one shown again must still see the open in progress.
  it("keeps an open in progress across a remount of the action", async () => {
    const activation = deferred<boolean>()
    mocks.editor.setActiveBuffer.mockReturnValueOnce(activation.promise)
    const first = mount()
    let initial!: Promise<void>
    act(() => {
      initial = first().open(request, () => true)
    })
    act(() => renderer?.unmount())
    const second = mount()
    expect(second().inFlightTarget).toEqual(request.target)
    expect(second().busy).toBe(true)
    await act(async () => {
      await second().open(request, () => true)
    })
    expect(mocks.openDashboard).toHaveBeenCalledTimes(1)

    await act(async () => {
      activation.resolve(true)
      await initial
    })
    expect(second().inFlightTarget).toBeUndefined()
    expect(second().busy).toBe(false)
    expect(mocks.editor.setActiveBuffer).toHaveBeenCalledTimes(1)
  })

  it("does not unlock a later opening when an earlier one finishes", async () => {
    const activation = deferred<boolean>()
    mocks.editor.setActiveBuffer.mockReturnValueOnce(activation.promise)
    const hook = mount()
    let initial!: Promise<void>
    act(() => {
      initial = hook().open(request, () => true)
    })
    expect(hook().busy).toBe(true)
    await act(async () => {
      activation.resolve(true)
      await initial
    })
    const reopening = deferred<MonitoringOpenResult>()
    mocks.openDashboard.mockImplementationOnce(
      (_request: unknown, _addBuffer: unknown, onProgress?: () => void) => {
        onProgress?.()
        return reopening.promise
      },
    )
    let next!: Promise<void>
    act(() => {
      next = hook().open(request, () => true)
    })
    expect(hook().busy).toBe(true)
    await act(async () => {
      reopening.resolve({ buffer, outcome: "created" })
      await next
    })
    expect(hook().busy).toBe(false)
  })

  it("never shows progress for an open dashboard, but still ignores repeated clicks", async () => {
    mocks.openDashboard.mockReset().mockImplementation(opens("reused"))
    const activation = deferred<boolean>()
    mocks.editor.setActiveBuffer.mockReturnValueOnce(activation.promise)
    const hook = mount()
    let initial!: Promise<void>
    await act(async () => {
      initial = hook().open(request, () => true)
      await hook().open(request, () => true)
    })
    expect(hook().busy).toBe(false)
    expect(mocks.openDashboard).toHaveBeenCalledTimes(1)

    await act(async () => {
      activation.resolve(true)
      await initial
    })
    expect(hook().busy).toBe(false)
    expect(openEvents()).toBe(1)
  })
})

describe("monitoring telemetry", () => {
  it("joins successful creation and opening by notebook ID", async () => {
    const hook = mount()
    await act(async () => {
      await hook().open(request, () => true)
    })
    expect(trackEvent).toHaveBeenCalledWith(ConsoleEvent.NOTEBOOK_CREATE, {
      source: "table_monitoring",
      notebookId: buffer.id,
    })
    expect(trackEvent).toHaveBeenCalledWith(
      ConsoleEvent.MONITORING_DASHBOARD_OPEN,
      {
        notebookId: buffer.id,
        kind: "table",
        outcome: "created",
        history: true,
      },
    )
    expect(trackEvent).not.toHaveBeenCalledWith(
      ConsoleEvent.NOTEBOOK_TAB_OPEN,
      expect.anything(),
    )
  })

  it("reports the first runs that did not fill their cells, not interrupted ones", async () => {
    const summary = { success: false, queryCount: 1, results: [] }
    mocks.openDashboard.mockReset().mockResolvedValue({
      buffer,
      outcome: "created",
      runs: [
        { cellId: "ok", summary: { ...summary, success: true } },
        {
          cellId: "private",
          summary: {
            ...summary,
            denied: "no access",
            deniedCode: "permission",
          },
        },
        {
          cellId: "offline",
          summary: {
            ...summary,
            denied: denyReasonFailClosedClassify("execution", "network down"),
            deniedCode: "classify_failed",
          },
        },
        { cellId: "broken", summary },
        // The user opened the tab or the session ended mid-run.
        { cellId: "opened", summary: { ...summary, unverified: true } },
        { cellId: "stopped", summary: { ...summary, cancelled: "cancelled" } },
        {
          cellId: "full",
          error: new DOMException("quota", "QuotaExceededError"),
        },
        // The query ran, but the browser's storage could not hold its result.
        {
          cellId: "unsaved",
          summary: {
            ...summary,
            success: true,
            unverified: true,
            storageFull: true,
            note: "storage full",
          },
        },
        // The user closed the dashboard before or during a run.
        { cellId: "closed", error: new NotebookToolError("deleted", "gone") },
        {
          cellId: "archived",
          error: new NotebookToolError("archived", "archived"),
        },
      ],
    } satisfies MonitoringOpenResult)
    const hook = mount()
    await act(async () => {
      await hook().open(request, () => true)
    })
    const failed = vi
      .mocked(trackEvent)
      .mock.calls.filter(
        ([name]) => name === ConsoleEvent.MONITORING_DASHBOARD_FAILED,
      )
      .map(([, props]) => props)
    expect(failed).toEqual(
      [
        ["private", "permission_denied"],
        // A validate outage, labelled like the charts' initial failure.
        ["offline", "validation_failed"],
        ["broken", "query_error"],
        ["full", "storage_quota"],
        ["unsaved", "storage_quota"],
      ].map(([cellId, reason]) => ({
        notebookId: buffer.id,
        kind: "table",
        stage: "initial_query",
        reason,
        cellId,
        mode: "grid",
      })),
    )
    expect(mocks.error.mock.calls).toEqual([
      [
        "5 monitoring cells could not run. Review the affected cells in the notebook for any errors. For cells that could not be validated, check your connection to QuestDB, then use Edit → Run cell in the notebook to retry.",
      ],
    ])
    expect(mocks.editor.setActiveBuffer).toHaveBeenCalledTimes(1)
  })

  it.each([
    {
      label: "one SQL error",
      summaries: [
        { success: false, queryCount: 1, results: ["ERROR: SQL error"] },
      ],
      toast:
        "1 monitoring cell could not run. Review the affected cell in the notebook for any errors.",
    },
    {
      label: "a skipped write",
      summaries: [
        { success: false, queryCount: 0, results: [], skipped: "write" },
      ],
      toast:
        "1 monitoring cell could not run. Review the affected cell in the notebook for any errors.",
    },
    {
      label: "two validation failures",
      summaries: Array.from({ length: 2 }, () => ({
        success: false,
        queryCount: 0,
        results: [],
        denied: denyReasonFailClosedClassify("execution", "network down"),
        deniedCode: "classify_failed" as const,
      })),
      toast:
        "2 monitoring cells could not run. Check your connection to QuestDB, then use Edit → Run cell in the notebook to retry.",
    },
  ])(
    "reports $label without assuming the cell has an error",
    async ({ summaries, toast }) => {
      // Given a dashboard whose initial runs failed
      mocks.openDashboard.mockReset().mockResolvedValue({
        buffer,
        outcome: "created",
        runs: summaries.map((summary, i) => ({ cellId: `cell-${i}`, summary })),
      } satisfies MonitoringOpenResult)
      const hook = mount()

      // When the user creates it
      await act(async () => {
        await hook().open(request, () => true)
      })

      // Then the count and next step are given in a single toast
      expect(mocks.error.mock.calls).toEqual([[toast]])
    },
  )

  it("reports a dashboard closed during its first runs once, without a toast", async () => {
    mocks.openDashboard.mockReset().mockResolvedValue({
      buffer,
      outcome: "created",
      runs: [
        { cellId: "health", error: new NotebookToolError("deleted", "gone") },
      ],
    } satisfies MonitoringOpenResult)
    mocks.getById.mockResolvedValue(undefined)
    const hook = mount()
    await act(async () => {
      await hook().open(request, () => true)
    })
    const failed = vi
      .mocked(trackEvent)
      .mock.calls.filter(
        ([name]) => name === ConsoleEvent.MONITORING_DASHBOARD_FAILED,
      )
      .map(([, props]) => props)
    expect(failed).toEqual([
      {
        notebookId: buffer.id,
        kind: "table",
        stage: "activate",
        reason: "deleted",
      },
    ])
    expect(mocks.error).not.toHaveBeenCalled()
    expect(mocks.editor.setActiveBuffer).not.toHaveBeenCalled()
  })

  it("records a tab-limit failure even when creation returns without throwing", async () => {
    mocks.openDashboard.mockReset().mockResolvedValue(undefined)
    const hook = mount()
    await act(async () => {
      await hook().open(request, () => true)
    })
    expect(trackEvent).toHaveBeenCalledWith(
      ConsoleEvent.MONITORING_DASHBOARD_FAILED,
      expect.objectContaining({
        stage: "create_or_reuse",
        reason: "tab_limit",
      }),
    )
    expect(trackEvent).not.toHaveBeenCalledWith(
      ConsoleEvent.MONITORING_DASHBOARD_OPEN,
      expect.anything(),
    )
  })

  it("separates activation failure from successful creation", async () => {
    mocks.editor.setActiveBuffer.mockRejectedValue(
      new DOMException("sensitive detail", "QuotaExceededError"),
    )
    const hook = mount()
    await act(async () => {
      await hook().open(request, () => true)
    })
    expect(trackEvent).toHaveBeenCalledWith(
      ConsoleEvent.MONITORING_DASHBOARD_FAILED,
      {
        notebookId: buffer.id,
        kind: "table",
        stage: "activate",
        reason: "storage_quota",
      },
    )
    expect(trackEvent).not.toHaveBeenCalledWith(
      ConsoleEvent.MONITORING_DASHBOARD_OPEN,
      expect.anything(),
    )
  })

  it("does not count a changed drawer target as an opened dashboard", async () => {
    const hook = mount()
    await act(async () => {
      await hook().open(request, () => false)
    })
    expect(trackEvent).toHaveBeenCalledWith(
      ConsoleEvent.MONITORING_DASHBOARD_FAILED,
      expect.objectContaining({ reason: "target_changed" }),
    )
    expect(trackEvent).not.toHaveBeenCalledWith(
      ConsoleEvent.MONITORING_DASHBOARD_OPEN,
      expect.anything(),
    )
    expect(mocks.editor.setActiveBuffer).not.toHaveBeenCalled()
  })

  it.each([
    ["a script", () => (mocks.editor.tabsDisabled = true)],
    ["a single query", () => (mocks.editorQueryRunning = true)],
  ])(
    "leaves the dashboard in the tab bar when %s started during its first runs",
    async (_label, startEditorWork) => {
      const opening = deferred<MonitoringOpenResult>()
      mocks.openDashboard.mockReset()
      mocks.openDashboard.mockReturnValueOnce(opening.promise)
      let hook!: ReturnType<typeof useMonitoringDashboard>
      const Harness = () => {
        hook = useMonitoringDashboard()
        return null
      }
      act(() => {
        renderer = render(<Harness />)
      })
      let pending!: Promise<void>
      act(() => {
        pending = hook.open(request, () => true)
      })
      // The user starts editor work while the first runs are in flight:
      // activating the dashboard would unmount the editor and abort it.
      startEditorWork()
      try {
        act(() => renderer?.rerender(<Harness />))
        await act(async () => {
          opening.resolve({ buffer, outcome: "created" })
          await pending
        })
        expect(mocks.editor.setActiveBuffer).not.toHaveBeenCalled()
        expect(openEvents()).toBe(0)
        // One ready toast whatever the cause; telemetry keeps the cause.
        expect(infoToasts()).toEqual([READY_TOAST])
        expect(trackEvent).toHaveBeenCalledWith(
          ConsoleEvent.MONITORING_DASHBOARD_FAILED,
          expect.objectContaining({
            stage: "activate",
            reason: "editor_running",
          }),
        )
        expect(hook.busy).toBe(false)
      } finally {
        mocks.editor.tabsDisabled = false
        mocks.editorQueryRunning = false
      }
    },
  )
})

describe("monitoring dashboard activation after its first runs", () => {
  // Where the user is when the first runs end, and whether the dashboard then
  // comes to the front: only over the tab that was on screen at the click.
  const MOVES: Array<{
    move: string
    whileRunning: () => void
    atActivation?: () => void
    activated: boolean
  }> = [
    {
      move: "stays on the tab",
      whileRunning: () => undefined,
      activated: true,
    },
    {
      move: "moves to another tab",
      whileRunning: () => (mocks.activeBufferId = 9),
      activated: false,
    },
    {
      move: "moves to another tab and back",
      whileRunning: () => {
        mocks.activeBufferId = 9
        mocks.activeBufferId = 5
      },
      activated: true,
    },
    {
      // The tab is in the tab bar while its first runs are in flight.
      move: "opens the dashboard's tab",
      whileRunning: () => (mocks.activeBufferId = buffer.id),
      activated: true,
    },
    {
      // A switch that lands while the activation waits its turn.
      move: "moves to another tab as the dashboard is about to open",
      whileRunning: () => undefined,
      atActivation: () => (mocks.activeBufferId = 9),
      activated: false,
    },
  ]

  it.each(MOVES)(
    "a user who $move gets the dashboard in front: $activated",
    async ({ whileRunning, atActivation, activated }) => {
      // Given a dashboard whose first runs are in flight
      const opening = deferred<MonitoringOpenResult>()
      mocks.openDashboard.mockReset().mockReturnValueOnce(opening.promise)
      mocks.editor.setActiveBuffer.mockImplementation(
        (_buffer: Buffer, options: { canActivate: () => boolean }) => {
          atActivation?.()
          return Promise.resolve(options.canActivate())
        },
      )
      const hook = mount()
      let pending!: Promise<void>
      act(() => {
        pending = hook().open(request, () => true)
      })

      // When the user moves, and the first runs end
      whileRunning()
      await act(async () => {
        opening.resolve({ buffer, outcome: "created" })
        await pending
      })

      // Then the dashboard comes to the front only over the tab on screen
      // at the click; otherwise it stays in the tab bar, and the user is told
      expect(openEvents()).toBe(activated ? 1 : 0)
      if (activated) {
        expect(mocks.info).not.toHaveBeenCalled()
      } else {
        expect(infoToasts()).toEqual([READY_TOAST])
        expect(trackEvent).toHaveBeenCalledWith(
          ConsoleEvent.MONITORING_DASHBOARD_FAILED,
          {
            notebookId: buffer.id,
            kind: "table",
            stage: "activate",
            reason: "tab_changed",
          },
        )
      }
      expect(hook().busy).toBe(false)
    },
  )

  it.each([
    ["a script has locked the tabs", () => (mocks.editor.tabsDisabled = true)],
    ["a single query has started", () => (mocks.editorQueryRunning = true)],
  ])("ignores a click once %s, before it renders", async (_label, start) => {
    // Given editor work that has just started, not yet rendered
    const hook = mount()
    start()
    try {
      // When the user clicks
      await act(async () => {
        await hook().open(request, () => true)
      })

      // Then no dashboard is created or opened
      expect(mocks.openDashboard).not.toHaveBeenCalled()
      expect(mocks.editor.setActiveBuffer).not.toHaveBeenCalled()
    } finally {
      mocks.editor.tabsDisabled = false
      mocks.editorQueryRunning = false
    }
  })
})

describe("ready dashboard toast", () => {
  // Why the dashboard stayed in the background during its first runs.
  const CAUSES = [
    { cause: "moved to another tab", leave: () => (mocks.activeBufferId = 9) },
    { cause: "ran a query", leave: () => (mocks.editorQueryRunning = true) },
    { cause: "closed table details", leave: () => {}, closesDrawer: true },
  ]
  // What View finds when the user clicks it, and what it does: what a click
  // on the tab in the tab bar does.
  it.each([
    { state: "is already active", activeId: buffer.id, stored: buffer },
    { state: "was deleted", activeId: 5, stored: undefined },
    {
      state: "was archived",
      activeId: 5,
      stored: { ...buffer, archived: true },
    },
  ])(
    "does not announce a dashboard that $state after the drawer closes",
    async ({ activeId, stored }) => {
      // Given a dashboard whose first runs have not finished yet
      const opening = deferred<MonitoringOpenResult>()
      mocks.openDashboard.mockReset().mockReturnValueOnce(opening.promise)
      const hook = mount()
      let drawerOpen = true
      let pending!: Promise<void>
      act(() => {
        pending = hook().open(request, () => drawerOpen)
      })

      // When the drawer closes and the opening finishes
      drawerOpen = false
      mocks.activeBufferId = activeId
      mocks.getById.mockResolvedValue(stored)
      await act(async () => {
        opening.resolve({ buffer, outcome: "created" })
        await pending
      })

      // Then there is no redundant or unusable View action
      expect(mocks.info).not.toHaveBeenCalled()
      expect(mocks.editor.setActiveBuffer).not.toHaveBeenCalled()
    },
  )

  const VIEWS = [
    {
      view: "an open dashboard",
      stored: buffer,
      locked: false,
      switched: true,
      notice: [],
    },
    {
      view: "an open dashboard while a script locks the tabs",
      stored: buffer,
      locked: true,
      switched: false,
      notice: ["A script is running. Open the tab once it finishes."],
    },
    {
      view: "a dashboard the user closed",
      stored: { ...buffer, archived: true, archivedAt: 1 },
      locked: false,
      switched: false,
      notice: [],
    },
    {
      view: "a deleted dashboard",
      stored: undefined,
      locked: false,
      switched: false,
      notice: [],
    },
  ]

  it.each(
    CAUSES.flatMap((cause) => VIEWS.map((view) => ({ ...cause, ...view }))),
  )(
    "View on $view after the user $cause switches: $switched",
    async ({ leave, closesDrawer, stored, locked, switched, notice }) => {
      // Given a dashboard left in the background, with its ready toast
      const opening = deferred<MonitoringOpenResult>()
      mocks.openDashboard.mockReset().mockReturnValueOnce(opening.promise)
      const hook = mount()
      let pending!: Promise<void>
      let drawerOpen = true
      act(() => {
        pending = hook().open(request, () => drawerOpen)
      })
      leave()
      if (closesDrawer) drawerOpen = false
      await act(async () => {
        opening.resolve({ buffer, outcome: "created" })
        await pending
      })
      mocks.editorQueryRunning = false
      expect(mocks.editor.setActiveBuffer).not.toHaveBeenCalledWith(
        buffer,
        expect.anything(),
      )
      expect(infoToasts()).toEqual([READY_TOAST])
      const [[toastContent]] = mocks.info.mock.calls
      mocks.info.mockClear()
      mocks.editor.setActiveBuffer.mockReset().mockResolvedValue(true)
      mocks.getById.mockReset().mockResolvedValue(stored)
      mocks.editor.tabsDisabled = locked

      // When the user clicks View
      const { getByRole } = renderComponent(toastContent as React.ReactElement)
      await act(async () => {
        fireEvent.click(getByRole("button", { name: "View" }))
        await Promise.resolve()
      })

      // Then the dashboard's tab is selected as the tab bar selects it: only
      // an open dashboard, and only while no script locks the tabs
      expect(mocks.getById).toHaveBeenCalledWith(buffer.id)
      expect(mocks.editor.setActiveBuffer.mock.calls).toEqual(
        switched ? [[stored, { canActivate: ANY_FUNCTION }]] : [],
      )
      expect(mocks.info.mock.calls.map(([text]) => text)).toEqual(notice)
    },
  )
})
