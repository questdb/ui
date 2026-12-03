// @vitest-environment jsdom
import React, { useState } from "react"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { act, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../test/component"
import rootReducer from "../../store/reducers"
import { actions } from "../../store"
import { useEscapeLayer } from "../../hooks/useEscapeLayer"
import { EscapePriority } from "../../utils/escapeKey"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"
import { ConsoleChrome, FullscreenProvider } from "./fullscreen"

// The active notebook's stored Fullscreen flag, which the fixture owns.
const workspace = vi.hoisted(() => ({
  fullscreen: false,
  setFullscreen: (_next: boolean) => undefined as void,
  leftPanelType: null as string | null,
}))
vi.mock("../../providers/EditorProvider", () => ({
  useEditor: () => ({
    activeBuffer: { id: 1 },
    buffers: [
      {
        id: 1,
        notebookViewState: { cells: [], fullscreen: workspace.fullscreen },
      },
    ],
  }),
}))
vi.mock("../../providers/LocalStorageProvider", () => ({
  useLocalStorage: () => ({
    leftPanelState: { type: workspace.leftPanelType, width: 300 },
  }),
}))
// Ending Fullscreen stores the flag on the notebook, as the controller does.
vi.mock("../../utils/notebooks/notebookController", () => ({
  setNotebookFullscreen: vi.fn((_bufferId: number, enabled: boolean) => {
    workspace.setFullscreen(enabled)
    return Promise.resolve()
  }),
}))
vi.mock("../../modules/ConsoleEventTracker", () => ({ trackEvent: vi.fn() }))

// Stand-ins for the layers around Fullscreen, at their real priorities.
const EscapeLayer = ({
  label,
  priority,
}: {
  label: string
  priority: number
}) => {
  const [active, setActive] = useState(true)
  useEscapeLayer(active, {
    priority,
    onEscape: () => {
      setActive(false)
      return true
    },
  })
  return <span data-active={active}>{label}</span>
}

const Fixture = ({ layers = false }: { layers?: boolean }) => {
  const [fullscreen, setFullscreen] = useState(true)
  workspace.fullscreen = fullscreen
  workspace.setFullscreen = setFullscreen
  return (
    <FullscreenProvider>
      <ConsoleChrome>
        <span>Console chrome</span>
      </ConsoleChrome>
      {layers && (
        <>
          <EscapeLayer
            label="Focused cell"
            priority={EscapePriority.notebookCell}
          />
          <EscapeLayer label="Side panel" priority={EscapePriority.sidePanel} />
        </>
      )}
    </FullscreenProvider>
  )
}

const mount = (layers = false) => {
  const store = createStore(rootReducer)
  const view = renderComponent(
    <Provider store={store}>
      <Fixture layers={layers} />
    </Provider>,
  )
  return { store, view }
}

const chromeHidden = () =>
  screen.getByText("Console chrome").parentElement?.hasAttribute("hidden")
const layerActive = (label: string) =>
  screen.getByText(label).getAttribute("data-active") === "true"
const fullscreenEvents = () =>
  vi
    .mocked(trackEvent)
    .mock.calls.filter(
      ([event]) => event === ConsoleEvent.NOTEBOOK_FULLSCREEN_CHANGE,
    )

beforeEach(() => {
  vi.clearAllMocks()
  workspace.leftPanelType = null
})

describe("notebook Fullscreen", () => {
  it("hides the console chrome until Escape ends it", async () => {
    // Given a notebook in Fullscreen
    mount()
    expect(chromeHidden()).toBe(true)

    // When the user presses Escape
    await userEvent.keyboard("{Escape}")

    // Then Fullscreen ends and the console chrome is back
    expect(chromeHidden()).toBe(false)
    expect(fullscreenEvents()).toEqual([
      [
        ConsoleEvent.NOTEBOOK_FULLSCREEN_CHANGE,
        { notebookId: 1, fullscreen: false, trigger: "escape" },
      ],
    ])
  })

  it("ends after a focused cell and before a side panel on Escape", async () => {
    // Given a focused cell and a side panel around a notebook in Fullscreen
    mount(true)

    // When the user presses Escape
    await userEvent.keyboard("{Escape}")

    // Then only the cell lets go
    expect(layerActive("Focused cell")).toBe(false)
    expect(chromeHidden()).toBe(true)
    expect(layerActive("Side panel")).toBe(true)

    // When the user presses Escape again
    await userEvent.keyboard("{Escape}")

    // Then Fullscreen ends, and the side panel stays
    expect(chromeHidden()).toBe(false)
    expect(layerActive("Side panel")).toBe(true)

    // When the user presses Escape a third time
    await userEvent.keyboard("{Escape}")

    // Then the side panel closes
    expect(layerActive("Side panel")).toBe(false)
  })

  it("ends when a docked panel opens", () => {
    // Given a notebook in Fullscreen
    const { store } = mount()

    // When the AI chat opens beside it
    act(() => {
      store.dispatch(actions.console.pushSidebarHistory({ type: "aiChat" }))
    })

    // Then Fullscreen ends and the console chrome is back
    expect(chromeHidden()).toBe(false)
    expect(fullscreenEvents()).toEqual([
      [
        ConsoleEvent.NOTEBOOK_FULLSCREEN_CHANGE,
        { notebookId: 1, fullscreen: false, trigger: "panel" },
      ],
    ])
  })
})
