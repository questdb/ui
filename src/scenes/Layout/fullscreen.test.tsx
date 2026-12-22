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
import { Button } from "../../components/Button"
import { LocalStorageProvider } from "../../providers/LocalStorageProvider"
import { LeftPanelType } from "../../providers/LocalStorageProvider/types"
import { SearchProvider, useSearch } from "../../providers/SearchProvider"
import { SearchPanel } from "../Search/SearchPanel"
import { StoreKey } from "../../utils/localStorage/types"
import { ConsoleChrome, FullscreenProvider } from "./fullscreen"

// The active notebook's stored Fullscreen flag, which the fixture owns.
const workspace = vi.hoisted(() => ({
  fullscreen: false,
  setFullscreen: (_next: boolean) => undefined as void,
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

const SearchPane = () => {
  const { isSearchPanelOpen, searchPanelRef } = useSearch()
  return (
    <ConsoleChrome>
      <SearchPanel open={isSearchPanelOpen} ref={searchPanelRef} />
    </ConsoleChrome>
  )
}

const SearchAction = () => {
  const { setSearchPanelOpen } = useSearch()
  return <Button onClick={() => setSearchPanelOpen(true)}>Show Search</Button>
}

const Fixture = ({
  layers = false,
  startInFullscreen = true,
  children,
}: React.PropsWithChildren<{
  layers?: boolean
  startInFullscreen?: boolean
}>) => {
  const [fullscreen, setFullscreen] = useState(startInFullscreen)
  workspace.fullscreen = fullscreen
  workspace.setFullscreen = setFullscreen
  return (
    <FullscreenProvider>
      <ConsoleChrome>
        <span>Console chrome</span>
        {!startInFullscreen && (
          <Button onClick={() => setFullscreen(true)}>Fullscreen</Button>
        )}
      </ConsoleChrome>
      {children}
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

const mount = (props?: React.ComponentProps<typeof Fixture>) => {
  const store = createStore(rootReducer)
  const view = renderComponent(
    <Provider store={store}>
      <LocalStorageProvider>
        <Fixture {...props} />
      </LocalStorageProvider>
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
    mount({ layers: true })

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

  it.each([...Object.values(LeftPanelType), null])(
    "reveals Search with one shortcut when the selected panel is %s",
    async (type) => {
      // Given the selected panel stays saved and hidden on entering Fullscreen
      const width = 420
      const selectedPanel = JSON.stringify({ type, width })
      localStorage.setItem(StoreKey.LEFT_PANEL_STATE, selectedPanel)
      mount({
        startInFullscreen: false,
        children: (
          <SearchProvider>
            <SearchPane />
          </SearchProvider>
        ),
      })
      await userEvent.click(screen.getByRole("button", { name: "Fullscreen" }))
      expect(chromeHidden()).toBe(true)
      expect(localStorage.getItem(StoreKey.LEFT_PANEL_STATE)).toBe(
        selectedPanel,
      )
      expect(
        screen.queryByRole("textbox", { name: "Search in tabs" }),
      ).not.toBeInTheDocument()

      // When the user invokes the Search shortcut
      await userEvent.keyboard("{Control>}{Shift>}F{/Shift}{/Control}")

      // Then Fullscreen ends once and Search is visible, including when
      // it was already the selected panel.
      expect(
        screen.getByRole("textbox", { name: "Search in tabs" }),
      ).toBeVisible()
      expect(localStorage.getItem(StoreKey.LEFT_PANEL_STATE)).toBe(
        JSON.stringify({ type: LeftPanelType.SEARCH, width }),
      )
      expect(fullscreenEvents()).toEqual([
        [
          ConsoleEvent.NOTEBOOK_FULLSCREEN_CHANGE,
          { notebookId: 1, fullscreen: false, trigger: "panel" },
        ],
      ])
    },
  )

  it.each(["Escape", "Show Search"])(
    "reveals retained Search without moving focus on %s",
    async (action) => {
      // Given Search was already selected when Fullscreen started.
      localStorage.setItem(
        StoreKey.LEFT_PANEL_STATE,
        JSON.stringify({ type: LeftPanelType.SEARCH, width: 420 }),
      )
      mount({
        children: (
          <SearchProvider>
            <SearchAction />
            <SearchPane />
          </SearchProvider>
        ),
      })
      expect(chromeHidden()).toBe(true)
      const button = screen.getByRole("button", { name: "Show Search" })
      button.focus()

      // When the user exits via Escape, not via a Search shortcut.
      // A separate Search action can also reveal the retained panel.
      if (action === "Escape") await userEvent.keyboard("{Escape}")
      else await userEvent.click(button)

      // Then Search is visible but did not steal focus.
      expect(
        screen.getByRole("textbox", { name: "Search in tabs" }),
      ).toBeVisible()
      expect(button).toHaveFocus()
    },
  )

  it("focuses Search on opening it in normal console mode", async () => {
    // Given a normal console with no panel selected.
    localStorage.setItem(
      StoreKey.LEFT_PANEL_STATE,
      JSON.stringify({ type: null, width: 420 }),
    )
    mount({
      startInFullscreen: false,
      children: (
        <SearchProvider>
          <SearchAction />
          <SearchPane />
        </SearchProvider>
      ),
    })

    // When the user opens Search without the shortcut.
    await userEvent.click(screen.getByRole("button", { name: "Show Search" }))

    // Then opening still focuses the input.
    expect(
      screen.getByRole("textbox", { name: "Search in tabs" }),
    ).toHaveFocus()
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
