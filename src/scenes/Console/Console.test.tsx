// @vitest-environment jsdom
import React from "react"
import { readdirSync, readFileSync } from "node:fs"
import { act, fireEvent, screen } from "@testing-library/react"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../test/component"
import rootReducer from "../../store/reducers"
import { ScreenSizeProvider } from "../../hooks"
import {
  LocalStorageProvider,
  useLocalStorage,
} from "../../providers/LocalStorageProvider"
import { SearchProvider, useSearch } from "../../providers/SearchProvider"
import { LeftPanelType } from "../../providers/LocalStorageProvider/types"

type Panel = LeftPanelType | null
type ConsoleKind = "regular" | "showcase"

const mocks = vi.hoisted(() => ({
  settings: { consoleConfig: {} as { exampleDashboards?: unknown[] } },
  // The open prop each left panel received last
  open: {} as Record<string, boolean>,
}))

vi.mock("../../providers", async (actual) => ({
  ...(await actual<object>()),
  useSettings: () => mocks.settings,
}))
vi.mock("../../modules/ConsoleEventTracker", () => ({ trackEvent: vi.fn() }))
vi.mock("../Editor", () => ({ default: () => null }))
vi.mock("../Result", () => ({ default: () => null }))
vi.mock("./import", () => ({ Import: () => null }))
vi.mock("../../components/AIStatusIndicator", () => ({
  AIStatusIndicator: () => null,
}))
vi.mock("../Schema", () => ({
  default: ({ open }: { open: boolean }) => {
    mocks.open[LeftPanelType.DATASOURCES] = open
    return null
  },
}))
vi.mock("../TabsPanel", () => ({
  TabsPanel: ({ open }: { open: boolean }) => {
    mocks.open[LeftPanelType.TABS] = open
    return null
  },
}))
vi.mock("../Search", async () => {
  const { forwardRef } = await import("react")
  return {
    SearchPanel: forwardRef<unknown, { open: boolean }>(({ open }, _ref) => {
      mocks.open[LeftPanelType.SEARCH] = open
      return null
    }),
  }
})

import Console from "./index"

const STORE_KEY = "left.panel.state"
const WIDE = 1440
const NARROW = 1000
const consoleConfigs: Record<ConsoleKind, typeof mocks.settings.consoleConfig> =
  {
    regular: { exampleDashboards: [] },
    showcase: {
      exampleDashboards: [{ id: "ex1", title: "Example One", path: "/x" }],
    },
  }
const consoleKinds = Object.keys(consoleConfigs) as ConsoleKind[]

// The panel shown when nothing usable is stored: the user rule's showcase
// default (1) and the regular console's Data sources.
const defaultPanel: Record<ConsoleKind, Panel> = {
  regular: LeftPanelType.DATASOURCES,
  showcase: LeftPanelType.TABS,
}

// Every sidebar button that changes the left panel, by its accessible name
// in each state.
const buttonNames: Record<LeftPanelType, { show: string; hide: string }> = {
  [LeftPanelType.DATASOURCES]: {
    show: "Show data sources",
    hide: "Hide data sources",
  },
  [LeftPanelType.TABS]: { show: "Show tabs", hide: "Hide tabs" },
  [LeftPanelType.SEARCH]: {
    show: "Search in tabs",
    hide: "Hide search in tabs",
  },
}
const panels = Object.values(LeftPanelType)

let api: ReturnType<typeof useLocalStorage> & ReturnType<typeof useSearch>
const Probe = () => {
  api = { ...useLocalStorage(), ...useSearch() }
  return null
}

const setWindowWidth = (width: number) =>
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  })

const renderConsole = (consoleKind: ConsoleKind) => {
  mocks.settings.consoleConfig = consoleConfigs[consoleKind]
  return renderComponent(
    <ScreenSizeProvider>
      <Provider store={createStore(rootReducer)}>
        <LocalStorageProvider>
          <SearchProvider>
            <Probe />
            <Console />
          </SearchProvider>
        </LocalStorageProvider>
      </Provider>
    </ScreenSizeProvider>,
  )
}

const reload = (
  result: ReturnType<typeof renderConsole>,
  consoleKind: ConsoleKind,
) => {
  result.unmount()
  mocks.open = {}
  return renderConsole(consoleKind)
}

// The panel on screen, checked against both the panels' open props and the
// sidebar buttons, which must agree.
const shownPanel = (): Panel => {
  const open = panels.filter((panel) => mocks.open[panel])
  expect(open.length).toBeLessThanOrEqual(1)
  const shown = open[0] ?? null
  panels.forEach((panel) => {
    const { show, hide } = buttonNames[panel]
    expect(
      screen.getByRole("button", { name: panel === shown ? hide : show }),
    ).toBeInTheDocument()
  })
  return shown
}

const stored = () => localStorage.getItem(STORE_KEY)
const store = (type: Panel, width = 420) =>
  localStorage.setItem(STORE_KEY, JSON.stringify({ type, width }))

const click = (name: string) => () =>
  fireEvent.click(screen.getByRole("button", { name }))

beforeEach(() => {
  setWindowWidth(WIDE)
  mocks.open = {}
})

afterEach(() => {
  setWindowWidth(1024)
})

describe("Console left panel", () => {
  // Every user path that changes the left panel from the console itself.
  const userPaths: Array<{
    path: string
    from: Panel
    act: () => void
    to: Panel
  }> = [
    ...panels.flatMap((panel) => [
      {
        path: buttonNames[panel].show,
        from: panels.find((other) => other !== panel) ?? null,
        act: click(buttonNames[panel].show),
        to: panel,
      },
      {
        path: buttonNames[panel].hide,
        from: panel,
        act: click(buttonNames[panel].hide),
        to: null,
      },
    ]),
    {
      path: "Ctrl+Shift+F",
      from: null,
      act: () =>
        fireEvent.keyDown(document, {
          key: "F",
          ctrlKey: true,
          shiftKey: true,
        }),
      to: LeftPanelType.SEARCH,
    },
  ]

  it.each(
    consoleKinds.flatMap((consoleKind) =>
      userPaths.map((userPath) => ({ consoleKind, ...userPath })),
    ),
  )(
    "$consoleKind console: $path stores the choice and a reload keeps it",
    ({ consoleKind, from, act: userAction, to }) => {
      // Given the user's stored choice
      store(from)
      const first = renderConsole(consoleKind)
      expect(shownPanel()).toBe(from)

      // When the user takes the path
      userAction()

      // Then the panel changes and the choice is stored with the width
      expect(shownPanel()).toBe(to)
      expect(JSON.parse(stored()!)).toEqual({ type: to, width: 420 })

      // When the page reloads
      reload(first, consoleKind)

      // Then the stored choice wins over every default
      expect(shownPanel()).toBe(to)
    },
  )

  // What a browser can hold under the key, the panel each one shows on a
  // wide window, and the panel width it gives. A stored choice wins on a
  // showcase too; anything unusable is no choice.
  const storedValues: Array<{
    value: string | null
    shown: Record<ConsoleKind, Panel>
    width: number
  }> = [
    { value: null, shown: defaultPanel, width: 350 },
    ...[...panels, null].map((type) => ({
      // Earlier builds wrote Data sources, Search and hidden like this
      value: JSON.stringify({ type, width: 420 }),
      shown: { regular: type, showcase: type },
      width: 420,
    })),
    {
      value: '{"type":"tabs"}',
      shown: { regular: LeftPanelType.TABS, showcase: LeftPanelType.TABS },
      width: 350,
    },
    ...[
      "not json",
      "null",
      "[]",
      "42",
      '{"type":"history","width":420}',
      '{"width":420}',
    ].map((value) => ({ value, shown: defaultPanel, width: 350 })),
  ]

  it.each(
    consoleKinds.flatMap((consoleKind) =>
      storedValues.map(({ value, shown }) => ({
        consoleKind,
        value,
        shown: shown[consoleKind],
      })),
    ),
  )(
    "$consoleKind console with $value stored shows $shown and stores nothing new",
    ({ consoleKind, value, shown }) => {
      // Given what an earlier visit or build left
      if (value !== null) localStorage.setItem(STORE_KEY, value)

      // When the console loads
      renderConsole(consoleKind)

      // Then it shows the stored choice or the default, and an automatic
      // default is not stored as the user's choice
      expect(shownPanel()).toBe(shown)
      expect(stored()).toBe(value)
    },
  )

  it.each(consoleKinds)(
    "%s console: a malformed value gives way to the user's next choice",
    (consoleKind) => {
      // Given an unusable stored value
      localStorage.setItem(STORE_KEY, "null")
      const first = renderConsole(consoleKind)

      // When the user shows Search and the page reloads
      click("Search in tabs")()
      reload(first, consoleKind)

      // Then Search is stored and shown
      expect(JSON.parse(stored()!)).toEqual({
        type: LeftPanelType.SEARCH,
        width: 350,
      })
      expect(shownPanel()).toBe(LeftPanelType.SEARCH)
    },
  )

  // A narrow window (1024px or less) hides the panel, at load or when the
  // window narrows, and stores that as the user's choice "no panel", like a
  // manual close. So a stored choice gives way to "no panel", and a showcase
  // never shows its Tabs default afterwards.
  it.each(
    consoleKinds.flatMap((consoleKind) =>
      storedValues.map(({ value, width }) => ({ consoleKind, value, width })),
    ),
  )(
    "$consoleKind console loaded on a narrow window with $value stored hides the panel and stores no panel",
    ({ consoleKind, value, width }) => {
      // Given what an earlier visit or build left, and a narrow window
      if (value !== null) localStorage.setItem(STORE_KEY, value)
      setWindowWidth(NARROW)

      // When the console loads
      const first = renderConsole(consoleKind)

      // Then no panel is shown, and that is stored as the user's choice
      expect(shownPanel()).toBeNull()
      expect(JSON.parse(stored()!)).toEqual({ type: null, width })

      // When the page reloads on a wide window
      setWindowWidth(WIDE)
      reload(first, consoleKind)

      // Then the stored "no panel" wins over the earlier choice and every
      // default
      expect(shownPanel()).toBeNull()
    },
  )

  it.each(
    consoleKinds.flatMap((consoleKind) =>
      storedValues.map(({ value, shown, width }) => ({
        consoleKind,
        value,
        shown: shown[consoleKind],
        width,
      })),
    ),
  )(
    "$consoleKind console with $value stored hides $shown when the window narrows and stores no panel",
    ({ consoleKind, value, shown, width }) => {
      // Given what an earlier visit or build left, shown on a wide window
      if (value !== null) localStorage.setItem(STORE_KEY, value)
      const first = renderConsole(consoleKind)
      expect(shownPanel()).toBe(shown)

      // When the window narrows
      setWindowWidth(NARROW)
      act(() => {
        window.dispatchEvent(new Event("resize"))
      })

      // Then the panel hides, and that is stored as the user's choice
      expect(shownPanel()).toBeNull()
      expect(JSON.parse(stored()!)).toEqual({ type: null, width })

      // When the page reloads on a wide window
      setWindowWidth(WIDE)
      reload(first, consoleKind)

      // Then the stored "no panel" wins over the earlier choice and every
      // default
      expect(shownPanel()).toBeNull()
    },
  )

  it.each(consoleKinds)(
    "%s console: the user's choice on a narrow window replaces the stored no panel",
    (consoleKind) => {
      // Given the user chose Tabs on a wide window, and the window narrowed
      store(LeftPanelType.TABS)
      renderConsole(consoleKind)
      setWindowWidth(NARROW)
      act(() => {
        window.dispatchEvent(new Event("resize"))
      })
      expect(shownPanel()).toBeNull()
      expect(JSON.parse(stored()!)).toEqual({ type: null, width: 420 })

      // When the user shows Data sources on the narrow window
      click("Show data sources")()

      // Then that is the new stored choice
      expect(shownPanel()).toBe(LeftPanelType.DATASOURCES)
      expect(JSON.parse(stored()!)).toEqual({
        type: LeftPanelType.DATASOURCES,
        width: 420,
      })
    },
  )
})

describe("left panel state API", () => {
  // Each way code changes the left panel, by whether it is the user's choice
  // (stored) or the showcase default (this page only).
  const changes: Array<{
    change: string
    from: Panel
    run: () => void
    to: Panel
    stores: boolean
  }> = [
    ...[...panels, null].map((type) => ({
      change: `updateLeftPanelState(${type})`,
      from: LeftPanelType.DATASOURCES,
      run: () => api.updateLeftPanelState({ type, width: 420 }),
      to: type,
      stores: true,
    })),
    ...[...panels, null].map((type) => ({
      change: `applyDefaultLeftPanelState(${type})`,
      from: LeftPanelType.DATASOURCES,
      run: () => api.applyDefaultLeftPanelState({ type, width: 420 }),
      to: type,
      stores: false,
    })),
    {
      change: "setSearchPanelOpen(true)",
      from: LeftPanelType.TABS,
      run: () => api.setSearchPanelOpen(true),
      to: LeftPanelType.SEARCH,
      stores: true,
    },
    {
      change: "setSearchPanelOpen(false)",
      from: LeftPanelType.SEARCH,
      run: () => api.setSearchPanelOpen(false),
      to: null,
      stores: true,
    },
    {
      change: "toggleSearchPanel() from Search",
      from: LeftPanelType.SEARCH,
      run: () => api.toggleSearchPanel(),
      to: null,
      stores: true,
    },
    {
      change: "toggleSearchPanel() from Tabs",
      from: LeftPanelType.TABS,
      run: () => api.toggleSearchPanel(),
      to: LeftPanelType.SEARCH,
      stores: true,
    },
  ]

  it.each(changes)(
    "$change shows $to and stores it: $stores",
    ({ from, run, to, stores }) => {
      // Given the user's stored choice
      store(from)
      renderConsole("regular")

      // When the code changes the panel
      act(run)

      // Then the panel changes, and only a user choice is stored
      expect(shownPanel()).toBe(to)
      expect(JSON.parse(stored()!)).toEqual({
        type: stores ? to : from,
        width: 420,
      })
    },
  )

  it("toggles Search from the panel on screen, not from storage", () => {
    // Given Data sources on screen, and Search stored by another console
    // window sharing the browser's storage
    store(LeftPanelType.DATASOURCES)
    renderConsole("regular")
    store(LeftPanelType.SEARCH)
    expect(shownPanel()).toBe(LeftPanelType.DATASOURCES)

    // When Search is toggled
    act(() => api.toggleSearchPanel())

    // Then it opens, because it was not on screen
    expect(shownPanel()).toBe(LeftPanelType.SEARCH)
  })

  // Every call site that changes the left panel, by file and API. The API
  // decides whether the change is stored:
  // - updateLeftPanelState, setSearchPanelOpen: the user's choice, stored,
  //   and the narrow-window hide, stored like a manual close;
  // - applyDefaultLeftPanelState: the showcase default, this page only.
  // A new call site fails here until it is listed under the API that matches
  // its kind, and covered above.
  const LEFT_PANEL_CALLS: Record<string, Record<string, number>> = {
    "src/scenes/Console/index.tsx": {
      // Data sources show and hide, Tabs toggle, splitter drag (width),
      // narrow-window hide
      updateLeftPanelState: 5,
      // Showcase default (1)
      applyDefaultLeftPanelState: 1,
      // Search button
      setSearchPanelOpen: 1,
    },
    // Escape in the empty Schema filter hides the panel
    "src/scenes/Schema/Toolbar/toolbar.tsx": { updateLeftPanelState: 1 },
    // Escape in the empty Search input hides the panel
    "src/scenes/Search/SearchPanel.tsx": { setSearchPanelOpen: 1 },
    "src/providers/SearchProvider/index.tsx": {
      // setSearchPanelOpen's show and hide
      updateLeftPanelState: 2,
      // Ctrl+Shift+F, toggleSearchPanel
      setSearchPanelOpen: 2,
    },
  }
  const LEFT_PANEL_API =
    /\b(updateLeftPanelState|applyDefaultLeftPanelState|setSearchPanelOpen)\(/g

  it("lists every call site that changes the left panel", () => {
    // Given every source module of the console
    const modules = readdirSync("src", { encoding: "utf8", recursive: true })
      .map((path) => `src/${path}`)
      .filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path))

    // When the calls into the left panel state are counted
    const calls = Object.fromEntries(
      modules.flatMap((path) => {
        const matches = [...readFileSync(path, "utf8").matchAll(LEFT_PANEL_API)]
        if (matches.length === 0) return []
        const counts: Record<string, number> = {}
        matches.forEach(([, name]) => {
          counts[name] = (counts[name] ?? 0) + 1
        })
        return [[path, counts]]
      }),
    )
    const readers = modules.filter((path) =>
      readFileSync(path, "utf8").includes("StoreKey.LEFT_PANEL_STATE"),
    )

    // Then they are exactly the cataloged ones, and only the provider and
    // its parser touch the stored value
    expect(calls).toEqual(LEFT_PANEL_CALLS)
    expect(readers.sort()).toEqual([
      "src/providers/LocalStorageProvider/index.tsx",
      "src/providers/LocalStorageProvider/utils.ts",
    ])
  })
})
