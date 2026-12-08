// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, screen, within } from "@testing-library/react"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../test/component"
import rootReducer from "../store/reducers"
import { actions } from "../store"
import { RunningType } from "../store/Query/types"
import { Button, DropdownMenu } from "../components"
import { ScreenSize } from "../hooks/useScreenSize"
import { MonitoringDashboardAction } from "./Schema/TableDetailsDrawer/MonitoringDashboardAction"
import { NotebookTransferActions } from "./Result/NotebookTransferActions"
import { ChartInNotebookButton } from "./Console/ChartInNotebookButton"
import {
  NotebookFromEditorButton,
  NotebookFromEditorMenu,
} from "./Editor/Monaco/NotebookFromEditorMenu"

const mocks = vi.hoisted(() => ({
  editor: {
    // The script lock (an SQL script or a notebook batch) as the last render
    // saw it, and as it is now.
    tabsDisabled: false,
    getTabsDisabled: () => mocks.editor.tabsDisabled,
    activeBuffer: {
      id: 1,
      label: "Analysis",
      value: "select 1;\nselect 2;",
      position: 0,
    },
    editorRef: { current: null },
  },
  screenSize: 0,
  transfer: vi.fn(),
  openDashboard: vi.fn(),
  openChart: vi.fn(),
}))
vi.mock("../providers/EditorProvider", () => ({
  useEditor: () => mocks.editor,
}))
vi.mock("../hooks/useNotebookTransfer", () => ({
  useNotebookTransfer: () => ({ transfer: mocks.transfer, busy: false }),
}))
vi.mock("../hooks/useMonitoringDashboard", () => ({
  useMonitoringDashboard: () => ({ open: mocks.openDashboard, busy: false }),
}))
vi.mock("../hooks/useScreenSize", async (original) => ({
  ...(await original<typeof import("../hooks/useScreenSize")>()),
  useScreenSize: () => mocks.screenSize,
}))

const HINT = "Available when the running query finishes"
const transferRequest = {
  source: "result_grid" as const,
  queries: [{ sql: "select 1" }],
}

// The control's tooltip, or null when it has none. A tooltip opens on
// keyboard focus, as it does for a pointer hover.
const tooltipOf = (control: HTMLElement) => {
  act(() => control.focus())
  const text = screen.queryByRole("tooltip")?.textContent ?? null
  act(() => control.blur())
  return Promise.resolve(text)
}

// Every control that starts a monitoring dashboard or a result-pane notebook:
// how to render it, find it, read its reason when unavailable, and the action
// its click starts.
const CONTROLS: Array<{
  control: string
  screenSize?: ScreenSize
  element: () => React.ReactElement
  find: () => HTMLElement
  hint: (control: HTMLElement) => Promise<string | null>
  action: () => ReturnType<typeof vi.fn>
}> = [
  {
    control: "Create monitoring dashboard",
    element: () => (
      <MonitoringDashboardAction
        kind="table"
        name="trades"
        tablesUnavailable={false}
        isCurrentTarget={() => true}
      />
    ),
    find: () =>
      screen.getByRole("button", { name: /Create monitoring dashboard/ }),
    hint: tooltipOf,
    action: () => mocks.openDashboard,
  },
  ...[
    { label: "Add query to notebook", chart: false, showMonitor: false },
    { label: "Save chart to notebook", chart: true, showMonitor: false },
    { label: "Auto-refresh in a notebook", chart: false, showMonitor: true },
  ].map(({ label, chart, showMonitor }) => ({
    control: label,
    element: () => (
      <NotebookTransferActions
        request={transferRequest}
        chart={chart}
        density="full"
        showMonitor={showMonitor}
      />
    ),
    find: () => screen.getByRole("button", { name: label }),
    hint: async (control: HTMLElement) => {
      const text = await tooltipOf(control)
      // The tooltip names the action, then the reason.
      return text?.startsWith(`${label}. `)
        ? text.slice(label.length + 2)
        : text
    },
    action: () => mocks.transfer,
  })),
  {
    control: "Chart in notebook",
    element: () => (
      <ChartInNotebookButton busy={false} onOpen={mocks.openChart} />
    ),
    find: () => screen.getByRole("button", { name: "Chart in notebook" }),
    hint: async (control) => {
      const text = await tooltipOf(control)
      return text === "Chart in notebook"
        ? null
        : (text?.replace(/^Chart in notebook\. /, "") ?? null)
    },
    action: () => mocks.openChart,
  },
  {
    control: "Convert to notebook (toolbar)",
    screenSize: ScreenSize.XL,
    element: () => <NotebookFromEditorButton />,
    find: () => screen.getByRole("button", { name: "Convert to notebook" }),
    hint: (control) => Promise.resolve(control.getAttribute("title") || null),
    action: () => mocks.transfer,
  },
  {
    control: "Convert to notebook (tabs menu)",
    screenSize: ScreenSize.SM,
    element: () => (
      <DropdownMenu.Root open>
        <DropdownMenu.Trigger asChild>
          <Button>Menu</Button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Content>
          <NotebookFromEditorMenu />
        </DropdownMenu.Content>
      </DropdownMenu.Root>
    ),
    find: () => screen.getByRole("menuitem", { name: /Convert to notebook/ }),
    hint: (control) =>
      Promise.resolve(
        within(control).queryByText(HINT) ? HINT : (null as string | null),
      ),
    action: () => mocks.transfer,
  },
]

const unavailable = (control: HTMLElement) =>
  control.hasAttribute("disabled") ||
  control.getAttribute("aria-disabled") === "true"

beforeEach(() => {
  mocks.editor.tabsDisabled = false
  mocks.transfer.mockReset().mockResolvedValue(undefined)
  mocks.openDashboard.mockReset().mockResolvedValue(undefined)
  mocks.openChart.mockReset()
})

describe("controls unavailable while the editor is busy", () => {
  // What makes the editor busy, and how it ends: a script (SQL or a notebook
  // batch) holds the tab lock, or a single query, Explain or refresh runs.
  const BUSY = [
    {
      work: "a script holding the tab lock",
      running: RunningType.NONE,
      locked: true,
    },
    { work: "a single query", running: RunningType.QUERY, locked: false },
    { work: "an Explain", running: RunningType.EXPLAIN, locked: false },
    { work: "a refresh", running: RunningType.REFRESH, locked: false },
  ]

  it.each(
    CONTROLS.flatMap((control) =>
      BUSY.map((busy) => ({ ...control, ...busy })),
    ),
  )(
    "$control is disabled with a reason during $work, then enabled again",
    async ({ screenSize, element, find, hint, action, running, locked }) => {
      // Given the control, with the editor idle
      mocks.screenSize = screenSize ?? ScreenSize.XL
      const store = createStore(rootReducer)
      const tree = () => <Provider store={store}>{element()}</Provider>
      const { rerender } = renderComponent(tree())
      expect(unavailable(find())).toBe(false)
      expect(await hint(find())).toBeNull()

      // When the editor work starts
      mocks.editor.tabsDisabled = locked
      act(() => {
        store.dispatch(actions.query.toggleRunning(running))
        rerender(tree())
      })

      // Then the control is unavailable, says why, and ignores a click
      expect(unavailable(find())).toBe(true)
      expect(await hint(find())).toBe(HINT)
      fireEvent.click(find())
      expect(action()).not.toHaveBeenCalled()

      // When the work ends
      mocks.editor.tabsDisabled = false
      act(() => {
        store.dispatch(actions.query.toggleRunning(RunningType.NONE))
        rerender(tree())
      })

      // Then the control is available again, and its click acts
      expect(unavailable(find())).toBe(false)
      expect(await hint(find())).toBeNull()
      fireEvent.click(find())
      expect(action()).toHaveBeenCalledTimes(1)
    },
  )

  // A click that lands after the work started, before React renders it, is
  // checked against the live state.
  it.each(CONTROLS.filter(({ control }) => !control.startsWith("Create")))(
    "$control ignores a click once a script locked the tabs, before the render",
    ({ screenSize, element, find, action }) => {
      // Given the control rendered with the editor idle
      mocks.screenSize = screenSize ?? ScreenSize.XL
      const store = createStore(rootReducer)
      renderComponent(<Provider store={store}>{element()}</Provider>)
      const control = find()

      // When a script takes the tab lock, not yet rendered, and the user clicks
      mocks.editor.tabsDisabled = true
      fireEvent.click(control)

      // Then nothing starts
      expect(action()).not.toHaveBeenCalled()
    },
  )
})
