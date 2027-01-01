// @vitest-environment jsdom
import React from "react"
import { fireEvent, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { Button } from "../../components/Button"
import { Tooltip } from "../../components/Tooltip"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { getHook, queryHook, renderComponent } from "../../test/component"
import { resetRowActionClickGuard } from "../../utils/buffers/rowActionClickGuard"

const mocks = vi.hoisted(() => ({
  editor: {
    buffers: [
      { id: 1, label: "SQL 1", value: "", position: 0 },
      { id: 2, label: "SQL 2", value: "", position: 1 },
    ] as unknown[],
    activeBuffer: { id: 1 } as unknown,
    setActiveBuffer: vi.fn(),
    closeBuffer: vi.fn(),
    deleteBuffer: vi.fn(),
    reorderBuffer: vi.fn(),
    openExampleDashboard: vi.fn(),
    openingExampleIds: [] as string[],
  },
  useEditor: vi.fn(),
  settings: {
    consoleConfig: {
      exampleDashboards: [{ id: "ex1", title: "Example One", path: "/x" }],
    },
  },
}))

vi.mock("../../providers", async (actual) => ({
  ...(await actual<object>()),
  useEditor: mocks.useEditor,
  useSettings: () => mocks.settings,
}))
vi.mock("../../modules/ConsoleEventTracker", () => ({ trackEvent: vi.fn() }))

import { TabsPanel } from "./index"
import { TABS_PANEL_FOLDERS } from "./folders"

const sectionHeader = (hook: string) =>
  document.querySelector<HTMLElement>(`[data-hook="${hook}"][role="treeitem"]`)

const toggleSection = (hook: string) =>
  fireEvent.click(
    within(getHook(hook)).getByText(
      sectionHeader(hook)!.getAttribute("aria-label")!,
    ),
  )

const switchTo = (mode: "Groups" | "List") =>
  fireEvent.click(screen.getByRole("button", { name: mode }))

const getSort = () => screen.getByRole("button", { name: /^Sort open tabs:/ })

const openSort = () => fireEvent.keyDown(getSort(), { key: "Enter" })

const selectSort = async (label: string) => {
  openSort()
  fireEvent.click(await screen.findByRole("menuitemradio", { name: label }))
  await waitFor(() => {
    const trigger = getSort()
    expect(trigger).toHaveAccessibleName(`Sort open tabs: ${label}`)
    expect(trigger).toHaveFocus()
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
  })
}

const expectRows = (section: string, titles: string[]) => {
  const list = within(getHook(section))
  expect(list.queryAllByRole("treeitem")).toEqual(
    titles.map((title) => list.getByText(title).closest('[role="treeitem"]')),
  )
}

const originalScrollIntoView = Object.getOwnPropertyDescriptor(
  Element.prototype,
  "scrollIntoView",
)
const scrollIntoView = vi.fn()

afterEach(() => {
  if (originalScrollIntoView) {
    Object.defineProperty(
      Element.prototype,
      "scrollIntoView",
      originalScrollIntoView,
    )
  } else {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView")
  }
})

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    writable: true,
    value: scrollIntoView,
  })
  scrollIntoView.mockClear()
  mocks.editor.setActiveBuffer.mockClear()
  mocks.editor.closeBuffer.mockClear()
  mocks.editor.reorderBuffer.mockClear()
  mocks.editor.buffers = [
    { id: 1, label: "SQL 1", value: "", position: 0 },
    { id: 2, label: "SQL 2", value: "", position: 1 },
  ]
  mocks.editor.activeBuffer = { id: 1 }
  localStorage.clear()
  mocks.useEditor.mockReset()
  mocks.useEditor.mockImplementation(() => mocks.editor)
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }))
})

describe("TabsPanel", () => {
  it("does not render or read the tabs while it is closed", () => {
    // Given the panel is closed
    renderComponent(<TabsPanel open={false} />)

    // Then no row is rendered and the editor context is never read, so
    // editor changes (every keystroke) do not re-render the panel
    expect(document.querySelector('[data-hook="tabs-panel-row"]')).toBeNull()
    expect(mocks.useEditor).not.toHaveBeenCalled()
  })

  it("does not carry a collapsed section from Groups into List", () => {
    // Given the Example dashboards section is collapsed in Groups view
    renderComponent(<TabsPanel open />)
    toggleSection("tabs-panel-examples")

    // When the user switches to List view
    switchTo("List")

    // Then the Open section is expanded and lists the open tabs
    expect(
      sectionHeader("tabs-panel-open")?.getAttribute("aria-expanded"),
    ).toBe("true")
    expect(
      document.querySelector('[data-hook="tabs-panel-open"]')?.textContent,
    ).toContain("SQL 1")
  })

  it("does not carry a collapsed section from List into Groups", () => {
    // Given the Open section is collapsed in List view
    renderComponent(<TabsPanel open />)
    switchTo("List")
    toggleSection("tabs-panel-open")

    // When the user switches back to Groups view
    switchTo("Groups")

    // Then the Example dashboards section is expanded
    expect(
      sectionHeader("tabs-panel-examples")?.getAttribute("aria-expanded"),
    ).toBe("true")
  })
})

describe("TabsPanel folder expansion", () => {
  type ConsoleKind = "regular" | "showcase"
  type View = "Groups" | "List"

  const showcaseConfig = mocks.settings.consoleConfig
  const consoleConfigs = {
    regular: { exampleDashboards: [] },
    showcase: showcaseConfig,
  } satisfies Record<ConsoleKind, typeof showcaseConfig>

  // Every folder the panel shows, with whether it starts expanded. A showcase
  // console folds the tab groups to keep the eye on the examples. A folder
  // the panel shows but this catalog lacks fails the first test below.
  const folders: Record<ConsoleKind, Record<View, Record<string, boolean>>> = {
    regular: {
      Groups: {
        "tabs-panel-group-notebook": true,
        "tabs-panel-group-sql": true,
        "tabs-panel-group-metrics": true,
      },
      List: { "tabs-panel-open": true, "tabs-panel-closed": true },
    },
    showcase: {
      Groups: {
        "tabs-panel-examples": true,
        "tabs-panel-group-notebook": false,
        "tabs-panel-group-sql": false,
        "tabs-panel-group-metrics": false,
      },
      List: { "tabs-panel-open": true, "tabs-panel-closed": true },
    },
  }

  const views = (consoleKind: ConsoleKind) =>
    (Object.keys(folders[consoleKind]) as View[]).map(
      (view) => [consoleKind, view] as const,
    )

  const otherView = (view: View): View =>
    view === "Groups" ? "List" : "Groups"

  // One tab of each kind and a closed tab, so every folder is shown. The
  // active tab is the AI diff, which no folder lists, so no folder is forced
  // open by it.
  const renderPanel = (consoleKind: ConsoleKind, view: View) => {
    mocks.settings.consoleConfig = consoleConfigs[consoleKind]
    mocks.editor.buffers = [
      { id: 1, label: "SQL 1", value: "", position: 0 },
      {
        id: 2,
        label: "NB 1",
        value: "",
        position: 1,
        notebookViewState: { cells: [] },
      },
      {
        id: 3,
        label: "Metrics 1",
        value: "",
        position: 2,
        metricsViewState: { metrics: [] },
      },
      { id: 4, label: "Closed SQL", value: "", position: -1, archived: true },
      {
        id: 5,
        label: "AI diff",
        value: "",
        position: 3,
        isPreviewBuffer: true,
      },
    ]
    mocks.editor.activeBuffer = { id: 5 }
    const result = renderComponent(<TabsPanel open />)
    if (view === "List") switchTo("List")
    return result
  }

  const shownFolders = (): Record<string, boolean> =>
    Object.fromEntries(
      Array.from(
        document.querySelectorAll<HTMLElement>(
          '[role="treeitem"][aria-expanded]',
        ),
        (header): [string, boolean] => [
          header.dataset.hook ?? "",
          header.getAttribute("aria-expanded") === "true",
        ],
      ),
    )

  afterEach(() => {
    mocks.settings.consoleConfig = showcaseConfig
  })

  it("covers every folder of the panel's catalog", () => {
    // Given the folders this test expects on every console and view
    const cataloged = new Set(
      [...views("regular"), ...views("showcase")].flatMap(
        ([consoleKind, view]) => Object.keys(folders[consoleKind][view]),
      ),
    )

    // Then they are exactly the panel's folders
    expect([...cataloged].sort()).toEqual([...TABS_PANEL_FOLDERS].sort())
  })

  it.each([...views("regular"), ...views("showcase")])(
    "lists every folder a %s console shows in %s view",
    (consoleKind, view) => {
      // When the panel opens in the view
      renderPanel(consoleKind, view)

      // Then it shows exactly the cataloged folders, in their default state
      expect(shownFolders()).toEqual(folders[consoleKind][view])
    },
  )

  it.each(
    [...views("regular"), ...views("showcase")].flatMap(([consoleKind, view]) =>
      Object.keys(folders[consoleKind][view]).map(
        (folder) => [consoleKind, view, folder] as const,
      ),
    ),
  )(
    "keeps a toggled folder on a %s console in %s view: %s",
    (consoleKind, view, folder) => {
      // Given the user toggled one folder away from its default
      const { rerender } = renderPanel(consoleKind, view)
      toggleSection(folder)
      const expected = {
        ...folders[consoleKind][view],
        [folder]: !folders[consoleKind][view][folder],
      }
      expect(shownFolders()).toEqual(expected)

      // When the panel is hidden and shown again
      rerender(<TabsPanel open={false} />)
      rerender(<TabsPanel open />)

      // Then every folder is as the user left it
      expect(shownFolders()).toEqual(expected)

      // When the user switches to the other view and back
      switchTo(otherView(view))
      switchTo(view)

      // Then every folder is still as the user left it
      expect(shownFolders()).toEqual(expected)

      // When a filter hides every tab and is cleared again
      const filter = screen.getByRole("textbox", { name: "Filter tabs" })
      fireEvent.change(filter, { target: { value: "no such tab" } })
      fireEvent.change(filter, { target: { value: "" } })

      // Then every folder is still as the user left it
      expect(shownFolders()).toEqual(expected)
    },
  )

  it("opens the folder holding the active tab again when the panel is shown", () => {
    // Given the user collapsed Notebooks and Editors, which holds the active
    // tab
    const { rerender } = renderPanel("regular", "Groups")
    mocks.editor.activeBuffer = { id: 1 }
    rerender(<TabsPanel open />)
    toggleSection("tabs-panel-group-notebook")
    toggleSection("tabs-panel-group-sql")
    expect(shownFolders()).toEqual({
      "tabs-panel-group-notebook": false,
      "tabs-panel-group-sql": false,
      "tabs-panel-group-metrics": true,
    })
    scrollIntoView.mockClear()

    // When the panel is hidden and shown again
    rerender(<TabsPanel open={false} />)
    rerender(<TabsPanel open />)

    // Then Editors is open again with its active row scrolled into view,
    // and Notebooks stays collapsed
    expect(shownFolders()).toEqual({
      "tabs-panel-group-notebook": false,
      "tabs-panel-group-sql": true,
      "tabs-panel-group-metrics": true,
    })
    expect(scrollIntoView.mock.instances.at(-1)).toBe(
      document.querySelector('[data-buffer-id="1"]'),
    )
  })

  describe("across page loads", () => {
    const FOLDERS_KEY = "tabs.panel.expandedFolders"
    const storedFolders = () =>
      JSON.parse(localStorage.getItem(FOLDERS_KEY) ?? "null") as Record<
        string,
        boolean
      > | null
    const reload = (
      result: ReturnType<typeof renderPanel>,
      consoleKind: ConsoleKind,
      view: View,
    ) => {
      result.unmount()
      return renderPanel(consoleKind, view)
    }

    it.each(
      [...views("regular"), ...views("showcase")].flatMap(
        ([consoleKind, view]) =>
          Object.keys(folders[consoleKind][view]).map(
            (folder) => [consoleKind, view, folder] as const,
          ),
      ),
    )(
      "restores a folder toggled on a %s console in %s view after a reload: %s",
      (consoleKind, view, folder) => {
        // Given the user toggled one folder away from its default
        const first = renderPanel(consoleKind, view)
        toggleSection(folder)
        const expected = {
          ...folders[consoleKind][view],
          [folder]: !folders[consoleKind][view][folder],
        }

        // When the page reloads
        reload(first, consoleKind, view)

        // Then every folder is as the user left it
        expect(shownFolders()).toEqual(expected)
      },
    )

    it("folds a showcase's tab groups only until the user changes a folder", () => {
      // Given a showcase console whose active tab is an example notebook, as
      // after the first-visit auto-open, next to a notebook and an SQL tab
      mocks.settings.consoleConfig = consoleConfigs.showcase
      mocks.editor.buffers = [
        { id: 1, label: "E1", value: "", position: 0 },
        {
          id: 2,
          label: "N1",
          value: "",
          position: 1,
          notebookViewState: { cells: [] },
        },
        {
          id: 3,
          label: "Example One",
          value: "",
          position: 2,
          notebookViewState: { cells: [] },
          templateId: "ex1",
        },
      ]
      mocks.editor.activeBuffer = { id: 3 }
      const first = renderComponent(<TabsPanel open />)

      // Then the examples are expanded and the user's folders folded, and
      // nothing is stored for the folders yet
      expect(shownFolders()).toEqual({
        "tabs-panel-examples": true,
        "tabs-panel-group-notebook": false,
        "tabs-panel-group-sql": false,
      })
      expect(storedFolders()).toBeNull()

      // When the user expands Notebooks and the page reloads
      toggleSection("tabs-panel-group-notebook")
      first.unmount()
      renderComponent(<TabsPanel open />)

      // Then Notebooks is still expanded and the other folders are as the
      // user saw them
      expect(shownFolders()).toEqual({
        "tabs-panel-examples": true,
        "tabs-panel-group-notebook": true,
        "tabs-panel-group-sql": false,
      })
    })

    it.each([...views("regular"), ...views("showcase")])(
      "shows the folders an earlier visit stored on a %s console in %s view",
      (consoleKind, view) => {
        // Given an earlier visit stored a state that differs from the
        // defaults in every view of both consoles
        const stored: Record<string, boolean> = {
          "tabs-panel-examples": false,
          "tabs-panel-group-notebook": true,
          "tabs-panel-group-sql": false,
          "tabs-panel-group-metrics": true,
          "tabs-panel-open": false,
          "tabs-panel-closed": true,
        }
        localStorage.setItem(FOLDERS_KEY, JSON.stringify(stored))

        // When the panel opens
        renderPanel(consoleKind, view)

        // Then every folder is as stored, the showcase folding included
        expect(shownFolders()).toEqual(
          Object.fromEntries(
            Object.keys(folders[consoleKind][view]).map((folder) => [
              folder,
              stored[folder],
            ]),
          ),
        )
      },
    )

    it("neither counts nor overwrites the other stored Tabs panel options as folder state", async () => {
      // Given an earlier visit stored the view, the sort and Include closed
      // tabs, and no folder state
      const options = {
        "tabs.panel.viewMode": "groups",
        "tabs.panel.sortOrder": "newest",
        "tabs.panel.includeClosed": "true",
      }
      Object.entries(options).forEach(([key, value]) =>
        localStorage.setItem(key, value),
      )

      // When a showcase panel opens
      const first = renderPanel("showcase", "Groups")

      // Then the showcase folding applies
      expect(shownFolders()).toEqual(folders.showcase.Groups)

      // When the user changes only those options and reloads
      fireEvent.click(
        screen.getByRole("checkbox", { name: "Include closed tabs" }),
      )
      switchTo("List")
      await selectSort("Position")
      switchTo("Groups")
      reload(first, "showcase", "Groups")

      // Then no folder state is stored and the showcase folding still applies
      expect(storedFolders()).toBeNull()
      expect(shownFolders()).toEqual(folders.showcase.Groups)

      // When the user expands Editors
      toggleSection("tabs-panel-group-sql")

      // Then the folders are stored and the other options are untouched
      expect(storedFolders()).toMatchObject({ "tabs-panel-group-sql": true })
      expect(localStorage.getItem("tabs.panel.viewMode")).toBe("groups")
      expect(localStorage.getItem("tabs.panel.sortOrder")).toBe("tabBar")
      expect(localStorage.getItem("tabs.panel.includeClosed")).toBe("false")
    })

    it("stores a folder opened for the active tab only once the user has a folder state", () => {
      // Given a showcase panel whose active tab is in Editors
      const first = renderPanel("showcase", "Groups")
      mocks.editor.activeBuffer = { id: 1 }
      first.rerender(<TabsPanel open />)
      expect(shownFolders()["tabs-panel-group-sql"]).toBe(true)

      // When the page reloads with a tab outside every folder active
      const second = reload(first, "showcase", "Groups")

      // Then the opening was not stored: the showcase folding applies
      expect(storedFolders()).toBeNull()
      expect(shownFolders()).toEqual(folders.showcase.Groups)

      // When the user expands Notebooks, then Editors opens for the active tab
      toggleSection("tabs-panel-group-notebook")
      mocks.editor.activeBuffer = { id: 1 }
      second.rerender(<TabsPanel open />)

      // Then both are stored, with every other folder as shown
      expect(storedFolders()).toEqual({
        "tabs-panel-examples": true,
        "tabs-panel-group-notebook": true,
        "tabs-panel-group-sql": true,
        "tabs-panel-group-metrics": false,
        "tabs-panel-open": true,
        "tabs-panel-closed": true,
      })
    })

    it.each([
      "not json",
      "null",
      "[]",
      "42",
      '"tabs-panel-group-sql"',
      "{}",
      '{"tabs-panel-group-sql":"false"}',
      '{"no-such-folder":false}',
    ])("treats a malformed folder state %s as none", (value) => {
      // Given a stored folder state the panel cannot use
      localStorage.setItem(FOLDERS_KEY, value)

      // When a showcase panel opens
      renderPanel("showcase", "Groups")

      // Then the showcase folding applies, and the value is left alone
      expect(shownFolders()).toEqual(folders.showcase.Groups)
      expect(localStorage.getItem(FOLDERS_KEY)).toBe(value)

      // When the user expands Editors
      toggleSection("tabs-panel-group-sql")

      // Then a complete folder state replaces it
      expect(storedFolders()).toEqual({
        "tabs-panel-examples": true,
        "tabs-panel-group-notebook": false,
        "tabs-panel-group-sql": true,
        "tabs-panel-group-metrics": false,
        "tabs-panel-open": true,
        "tabs-panel-closed": true,
      })
    })

    it("keeps the usable folders of a partial stored state and expands the rest", () => {
      // Given a stored state with one usable folder among unusable entries
      localStorage.setItem(
        FOLDERS_KEY,
        JSON.stringify({
          "tabs-panel-group-sql": false,
          "tabs-panel-open": "no",
          "no-such-folder": true,
        }),
      )

      // When a showcase panel opens in each view
      const first = renderPanel("showcase", "Groups")

      // Then Editors is as stored and the other folders take the regular
      // default: a stored state turns the showcase folding off
      expect(shownFolders()).toEqual({
        "tabs-panel-examples": true,
        "tabs-panel-group-notebook": true,
        "tabs-panel-group-sql": false,
        "tabs-panel-group-metrics": true,
      })
      reload(first, "showcase", "List")
      expect(shownFolders()).toEqual(folders.showcase.List)
    })

    it("stores the last of two quick toggles", () => {
      // Given a regular panel
      const first = renderPanel("regular", "Groups")

      // When the user collapses and expands Notebooks again before a reload
      toggleSection("tabs-panel-group-notebook")
      toggleSection("tabs-panel-group-notebook")
      reload(first, "regular", "Groups")

      // Then Notebooks is expanded and stored so
      expect(shownFolders()).toEqual(folders.regular.Groups)
      expect(storedFolders()).toMatchObject({
        "tabs-panel-group-notebook": true,
      })
    })
  })
})

describe("TabsPanel filtering and sorting", () => {
  it("filters Groups by title and restores the folders when cleared", () => {
    mocks.editor.buffers = [
      { id: 1, label: "Alpha SQL", position: 0 },
      { id: 2, label: "Prices SQL", position: 1 },
      {
        id: 3,
        label: "Daily Alpha",
        position: 2,
        notebookViewState: { cells: [] },
      },
      { id: 4, label: "Closed Alpha", position: -1, archived: true },
    ]
    renderComponent(<TabsPanel open />)

    expect(queryHook("tabs-panel-group-metrics")).not.toBeInTheDocument()
    toggleSection("tabs-panel-group-notebook")
    expectRows("tabs-panel-group-notebook", ["Daily Alpha"])
    toggleSection("tabs-panel-group-notebook")
    expectRows("tabs-panel-group-notebook", [])
    toggleSection("tabs-panel-group-notebook")
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Include closed tabs" }),
    )

    const filter = screen.getByRole("textbox", { name: "Filter tabs" })
    fireEvent.change(filter, { target: { value: "aLPhA" } })
    expectRows("tabs-panel-group-sql", ["Alpha SQL", "Closed Alpha"])
    expectRows("tabs-panel-group-notebook", ["Daily Alpha"])
    expect(screen.getByText("No examples match")).toBeInTheDocument()

    fireEvent.change(filter, { target: { value: "no match" } })
    expect(queryHook("tabs-panel-group-sql")).not.toBeInTheDocument()
    expect(queryHook("tabs-panel-group-notebook")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Clear tab filter" }))
    expect(filter).toHaveValue("")
    expectRows("tabs-panel-group-sql", [
      "Alpha SQL",
      "Prices SQL",
      "Closed Alpha",
    ])
    expect(sectionHeader("tabs-panel-group-notebook")).toBeInTheDocument()
  })

  it("offers sorting only in List and remembers the selected view and sort", async () => {
    const first = renderComponent(<TabsPanel open />)
    expect(screen.getByRole("button", { name: "Groups" })).toHaveAttribute(
      "aria-pressed",
      "true",
    )
    expect(
      screen.queryByRole("button", { name: /^Sort open tabs:/ }),
    ).not.toBeInTheDocument()

    switchTo("List")
    expect(screen.getByRole("button", { name: "List" })).toHaveAttribute(
      "aria-pressed",
      "true",
    )
    expect(
      screen.queryByRole("checkbox", { name: "Include closed tabs" }),
    ).not.toBeInTheDocument()
    expect(getSort()).toHaveAccessibleName("Sort open tabs: Alphabetical (A-Z)")
    await selectSort("Position")
    first.unmount()

    renderComponent(<TabsPanel open />)
    expect(screen.getByRole("button", { name: "List" })).toHaveAttribute(
      "aria-pressed",
      "true",
    )
    expect(getSort()).toHaveAccessibleName("Sort open tabs: Position")

    switchTo("Groups")
    expect(
      screen.queryByRole("button", { name: /^Sort open tabs:/ }),
    ).not.toBeInTheDocument()
    expect(
      screen.getByRole("checkbox", { name: "Include closed tabs" }),
    ).toBeInTheDocument()
  })

  it("applies every sort to the filtered open tabs and keeps matching closed tabs newest first", async () => {
    mocks.editor.buffers = [
      { id: 1, label: "Trades Zulu", position: 0 },
      { id: 2, label: "Trades Alpha", position: 1 },
      { id: 3, label: "Prices", position: 2 },
      { id: 4, label: "Night trades Mike", position: 4 },
      { id: 5, label: "Trades Bravo", position: 3 },
      {
        id: 6,
        label: "Trades Report Z",
        position: -1,
        archived: true,
        archivedAt: 200,
      },
      {
        id: 7,
        label: "Trades Report A",
        position: -1,
        archived: true,
        archivedAt: 100,
      },
      {
        id: 8,
        label: "Prices archive",
        position: -1,
        archived: true,
        archivedAt: 300,
      },
    ]
    renderComponent(<TabsPanel open />)
    switchTo("List")
    const filter = screen.getByRole("textbox", { name: "Filter tabs" })
    fireEvent.change(filter, { target: { value: "TradeS" } })

    const alphabetical = [
      "Night trades Mike",
      "Trades Alpha",
      "Trades Bravo",
      "Trades Zulu",
    ]
    const sorts = [
      { label: "Alphabetical (A-Z)", expected: alphabetical },
      { label: "Alphabetical (Z-A)", expected: [...alphabetical].reverse() },
      {
        label: "Newest first",
        expected: [
          "Trades Bravo",
          "Night trades Mike",
          "Trades Alpha",
          "Trades Zulu",
        ],
      },
      {
        label: "Oldest first",
        expected: [
          "Trades Zulu",
          "Trades Alpha",
          "Night trades Mike",
          "Trades Bravo",
        ],
      },
      {
        label: "Position",
        expected: [
          "Trades Zulu",
          "Trades Alpha",
          "Trades Bravo",
          "Night trades Mike",
        ],
      },
    ]
    expectRows("tabs-panel-open", alphabetical)
    openSort()
    const options = await screen.findAllByRole("menuitemradio")
    expect(options).toHaveLength(sorts.length)
    sorts.forEach(({ label }, index) =>
      expect(options[index]).toHaveAccessibleName(label),
    )
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" })
    await waitFor(() => expect(getSort()).toHaveFocus())

    for (const { label, expected } of sorts) {
      await selectSort(label)
      expect(filter).toHaveValue("TradeS")
      expectRows("tabs-panel-open", expected)
      expectRows("tabs-panel-closed", ["Trades Report Z", "Trades Report A"])
      expect(
        screen.queryByTitle("Drag to reorder tabs"),
      ).not.toBeInTheDocument()
    }

    fireEvent.change(filter, { target: { value: "no match" } })
    expect(screen.getByText("No open tabs match")).toBeInTheDocument()
    expect(screen.getByText("No closed tabs match")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Clear tab filter" }))
    expectRows("tabs-panel-open", [
      "Trades Zulu",
      "Trades Alpha",
      "Prices",
      "Trades Bravo",
      "Night trades Mike",
    ])
    expect(screen.getAllByTitle("Drag to reorder tabs")).toHaveLength(5)

    await selectSort("Alphabetical (A-Z)")
    expect(screen.queryByTitle("Drag to reorder tabs")).not.toBeInTheDocument()
  })

  it("returns focus to the sort trigger on Escape", async () => {
    renderComponent(<TabsPanel open />)
    switchTo("List")

    const trigger = getSort()
    trigger.focus()
    openSort()
    const menu = await screen.findByRole("menu")
    fireEvent.keyDown(menu, { key: "Escape" })

    await waitFor(() => expect(trigger).toHaveFocus())
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
  })

  it("sizes the fixed-width sort trigger label at 1.2rem so default labels fit", () => {
    // Given the Tabs panel in List view with the default sort label
    renderComponent(<TabsPanel open />)
    switchTo("List")

    // When inspecting the rendered label inside the fixed-width sort trigger
    const label = within(getSort()).getByText("Alphabetical (A-Z)")

    // Then the label keeps its 1.2rem font size
    expect(window.getComputedStyle(label).fontSize).toBe("1.2rem")
  })
})

describe("TabsPanel empty messages", () => {
  type Tab = {
    id: number
    label: string
    value: string
    position: number
    archived?: boolean
    archivedAt?: number
  }

  const showcaseConfig = mocks.settings.consoleConfig
  const prices: Tab = { id: 1, label: "Prices", value: "", position: 0 }
  const revenue: Tab = {
    id: 2,
    label: "Revenue",
    value: "",
    position: -1,
    archived: true,
    archivedAt: 100,
  }
  const workspaces: Record<string, Tab[]> = {
    "an open and a closed tab": [prices, revenue],
    "only a closed tab": [revenue],
  }
  const isOpen = (tab: Tab) => tab.archived !== true

  // Every view of the panel and, for each empty message it can show, the tabs
  // that message speaks for. Groups searches the closed tabs only with
  // "Include closed tabs" ticked.
  const views: Record<
    string,
    { show: () => void; searched: Record<string, (tab: Tab) => boolean> }
  > = {
    Groups: { show: () => undefined, searched: { "open tabs": isOpen } },
    "Groups with closed tabs": {
      show: () =>
        fireEvent.click(
          screen.getByRole("checkbox", { name: "Include closed tabs" }),
        ),
      searched: { tabs: () => true },
    },
    List: {
      show: () => switchTo("List"),
      searched: {
        "open tabs": isOpen,
        "closed tabs": (tab) => !isOpen(tab),
      },
    },
  }
  const filters = ["", "pri", "rev", "no such tab"]

  // A message for each searched scope with no tab to list: "No open tabs",
  // or "No open tabs match" under a filter.
  const expectedMessages = (
    tabs: Tab[],
    searched: Record<string, (tab: Tab) => boolean>,
    filter: string,
  ) =>
    Object.entries(searched).flatMap(([scope, inScope]) =>
      tabs.some(
        (tab) => inScope(tab) && tab.label.toLowerCase().includes(filter),
      )
        ? []
        : [filter === "" ? `No ${scope}` : `No ${scope} match`],
    )

  const cases = Object.entries(views).flatMap(([view, { searched }]) =>
    Object.entries(workspaces).flatMap(([workspace, tabs]) =>
      filters.map((filter) => ({
        view,
        workspace,
        filter,
        expected: expectedMessages(tabs, searched, filter),
      })),
    ),
  )

  afterEach(() => {
    mocks.settings.consoleConfig = showcaseConfig
  })

  it.each(cases)(
    "$view, $workspace, filter $filter: names only the tabs it searched",
    ({ view, workspace, filter, expected }) => {
      // Given a console without example dashboards, where Groups shows its
      // own empty message, and the panel in the view
      mocks.settings.consoleConfig = { exampleDashboards: [] }
      mocks.editor.buffers = workspaces[workspace]
      renderComponent(<TabsPanel open />)
      views[view].show()

      // When the user filters the tabs
      if (filter !== "") {
        fireEvent.change(screen.getByRole("textbox", { name: "Filter tabs" }), {
          target: { value: filter },
        })
      }

      // Then each empty message names the tabs it searched, and no message
      // claims that no tab matches while a tab the view hides does
      expect(screen.queryAllByText(/^No /).map((el) => el.textContent)).toEqual(
        expected,
      )
    },
  )
})

describe("TabsPanel keyboard navigation", () => {
  it("moves through visible rows and section headers in Groups", () => {
    mocks.editor.buffers.push({
      id: 3,
      label: "Daily notebook",
      position: 2,
      notebookViewState: { cells: [] },
    })
    renderComponent(<TabsPanel open />)
    const examples = sectionHeader("tabs-panel-examples")!
    const notebooks = sectionHeader("tabs-panel-group-notebook")!
    const editors = sectionHeader("tabs-panel-group-sql")!
    const example = screen.getByRole("treeitem", { name: "Example One" })
    const lastRow = screen.getByRole("treeitem", { name: "SQL 2" })

    examples.focus()
    fireEvent.keyDown(examples, { key: "ArrowDown" })
    expect(example).toHaveFocus()
    fireEvent.keyDown(example, { key: "ArrowRight" })
    expect(notebooks).toHaveFocus()
    expect(notebooks).toHaveAttribute("aria-expanded", "false")
    fireEvent.keyDown(notebooks, { key: "ArrowDown" })
    expect(editors).toHaveFocus()
    fireEvent.keyDown(editors, { key: "ArrowUp" })
    expect(notebooks).toHaveFocus()

    fireEvent.keyDown(notebooks, { key: "ArrowRight" })
    expect(notebooks).toHaveAttribute("aria-expanded", "true")
    expect(notebooks).toHaveFocus()
    fireEvent.keyDown(notebooks, { key: "ArrowRight" })
    const notebook = screen.getByRole("treeitem", { name: "Daily notebook" })
    expect(notebook).toHaveFocus()
    fireEvent.keyDown(notebook, { key: "ArrowLeft" })
    expect(notebooks).toHaveFocus()
    fireEvent.keyDown(notebooks, { key: "ArrowLeft" })
    expect(notebooks).toHaveAttribute("aria-expanded", "false")
    expect(notebooks).toHaveFocus()
    fireEvent.keyDown(notebooks, { key: "ArrowLeft" })
    expect(notebooks).toHaveFocus()
    fireEvent.keyDown(notebooks, { key: "End" })
    expect(lastRow).toHaveFocus()
    expect(scrollIntoView.mock.instances.at(-1)).toBe(lastRow)
    fireEvent.keyDown(lastRow, { key: "Home" })
    expect(examples).toHaveFocus()
    expect(mocks.editor.setActiveBuffer).not.toHaveBeenCalled()
  })

  it("enters the sorted List results from the filter and opens the focused tab", async () => {
    mocks.editor.buffers.push({ id: 3, label: "Unrelated", position: 2 })
    renderComponent(<TabsPanel open />)
    switchTo("List")
    await selectSort("Alphabetical (Z-A)")

    const filter = screen.getByRole("textbox", { name: "Filter tabs" })
    filter.focus()
    fireEvent.change(filter, { target: { value: "unknown" } })
    expect(fireEvent.keyDown(filter, { key: "ArrowDown" })).toBe(true)
    expect(filter).toHaveFocus()
    fireEvent.change(filter, { target: { value: "SQL" } })
    expect(fireEvent.keyDown(filter, { key: "Home" })).toBe(true)
    expect(filter).toHaveFocus()

    fireEvent.keyDown(filter, { key: "ArrowDown" })
    const first = screen.getByRole("treeitem", { name: "SQL 2" })
    const second = screen.getByRole("treeitem", { name: "SQL 1" })
    expect(first).toHaveFocus()
    fireEvent.keyDown(first, { key: "ArrowRight" })
    expect(second).toHaveFocus()
    fireEvent.keyDown(second, { key: "ArrowLeft" })
    const open = sectionHeader("tabs-panel-open")!
    expect(open).toHaveFocus()
    fireEvent.keyDown(open, { key: "ArrowRight" })
    expect(first).toHaveFocus()
    fireEvent.keyDown(first, { key: "ArrowDown" })
    fireEvent.keyDown(second, { key: "ArrowRight" })
    const closed = sectionHeader("tabs-panel-closed")!
    expect(closed).toHaveFocus()
    fireEvent.keyDown(closed, { key: "ArrowLeft" })
    expect(closed).toHaveAttribute("aria-expanded", "true")
    expect(closed).toHaveFocus()
    fireEvent.keyDown(closed, { key: "ArrowUp" })
    expect(second).toHaveFocus()
    expect(mocks.editor.setActiveBuffer).not.toHaveBeenCalled()

    fireEvent.keyDown(second, { key: "Enter" })
    expect(mocks.editor.setActiveBuffer).toHaveBeenCalledOnce()
    expect(mocks.editor.setActiveBuffer).toHaveBeenCalledWith(
      expect.objectContaining({ id: 1 }),
    )
  })

  it.each([
    { section: "open", laterNotebook: "Open beta" },
    { section: "closed", laterNotebook: "Closed beta" },
  ])(
    "jumps from a later notebook directly to the $section heading",
    ({ section, laterNotebook }) => {
      mocks.editor.buffers = [
        {
          id: 1,
          label: "Open alpha",
          position: 0,
          notebookViewState: { cells: [] },
        },
        {
          id: 2,
          label: "Open beta",
          position: 1,
          notebookViewState: { cells: [] },
        },
        {
          id: 3,
          label: "Closed alpha",
          position: -1,
          archived: true,
          archivedAt: 200,
          notebookViewState: { cells: [] },
        },
        {
          id: 4,
          label: "Closed beta",
          position: -1,
          archived: true,
          archivedAt: 100,
          notebookViewState: { cells: [] },
        },
      ]
      renderComponent(<TabsPanel open />)
      switchTo("List")
      const notebook = screen.getByRole("treeitem", { name: laterNotebook })
      const heading = sectionHeader(`tabs-panel-${section}`)!

      notebook.focus()
      fireEvent.keyDown(notebook, { key: "ArrowLeft" })

      expect(heading).toHaveFocus()
      expect(heading).toHaveAttribute("aria-expanded", "true")
    },
  )

  it("pages to the visible edge and then advances by a viewport", () => {
    mocks.editor.buffers.push({ id: 3, label: "SQL 3", position: 2 })
    renderComponent(<TabsPanel open />)
    switchTo("List")

    const tree = screen.getByRole("tree", { name: "Tabs" })
    const open = sectionHeader("tabs-panel-open")!
    const first = screen.getByRole("treeitem", { name: "SQL 1" })
    const second = screen.getByRole("treeitem", { name: "SQL 2" })
    const third = screen.getByRole("treeitem", { name: "SQL 3" })
    const closed = sectionHeader("tabs-panel-closed")!
    const viewport = vi
      .spyOn(tree, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 150, 60))

    const surfaces = [
      open.querySelector('[data-hook="tabs-panel-section-toggle"]')!,
      first,
      second,
      third,
      closed.querySelector('[data-hook="tabs-panel-section-toggle"]')!,
    ]
    surfaces.forEach((surface, index) => {
      vi.spyOn(surface, "getBoundingClientRect").mockReturnValue(
        new DOMRect(0, index * 20, 150, 20),
      )
    })

    first.focus()
    fireEvent.keyDown(first, { key: "PageDown" })
    expect(second).toHaveFocus()
    expect(scrollIntoView).toHaveBeenLastCalledWith({
      behavior: "instant",
      block: "end",
      inline: "nearest",
    })
    fireEvent.keyDown(second, { key: "PageDown" })
    expect(closed).toHaveFocus()

    viewport.mockReturnValue(new DOMRect(0, 40, 150, 60))
    fireEvent.keyDown(closed, { key: "PageUp" })
    expect(second).toHaveFocus()
    expect(scrollIntoView).toHaveBeenLastCalledWith({
      behavior: "instant",
      block: "start",
      inline: "nearest",
    })
    fireEvent.keyDown(second, { key: "PageUp" })
    expect(open).toHaveFocus()
  })

  it("uses one Tab stop and keeps Alt+Arrow for Position reordering", async () => {
    const user = userEvent.setup()
    renderComponent(
      <>
        <TabsPanel open />
        <Button>After panel</Button>
      </>,
    )
    switchTo("List")
    await selectSort("Position")

    const first = screen.getByRole("treeitem", { name: "SQL 1" })
    const second = screen.getByRole("treeitem", { name: "SQL 2" })
    const close = within(first).getByRole("button", { name: "Close tab" })
    expect(close).toHaveAttribute("tabindex", "-1")
    await user.tab()
    expect(first).toHaveFocus()
    await user.tab()
    expect(second).toHaveFocus()
    await user.tab({ shift: true })
    expect(first).toHaveFocus()
    const open = sectionHeader("tabs-panel-open")!
    await user.tab({ shift: true })
    expect(open).toHaveFocus()
    await user.tab({ shift: true })
    expect(getSort()).toHaveFocus()
    await user.tab()
    expect(open).toHaveFocus()
    await user.tab()
    expect(first).toHaveFocus()

    fireEvent.keyDown(first, { key: "ArrowDown" })
    expect(second).toHaveFocus()
    expect(mocks.editor.reorderBuffer).not.toHaveBeenCalled()
    fireEvent.keyDown(second, { key: "ArrowUp", altKey: true })
    expect(second).toHaveFocus()
    expect(mocks.editor.reorderBuffer).toHaveBeenCalledWith(2, 0)
    fireEvent.keyDown(second, { key: "End" })
    expect(sectionHeader("tabs-panel-closed")).toHaveFocus()
    await user.tab()
    expect(screen.getByRole("button", { name: "After panel" })).toHaveFocus()
  })

  it("opens row actions with Shift+F10 and restores focus when dismissed or used", async () => {
    renderComponent(<TabsPanel open />)
    switchTo("List")
    const first = screen.getByRole("treeitem", { name: "SQL 1" })
    const next = screen.getByRole("treeitem", { name: "SQL 2" })

    first.focus()
    fireEvent.keyDown(first, { key: "F10", shiftKey: true })
    const menu = await screen.findByRole("menu", { name: "SQL 1 actions" })
    expect(
      within(menu).getByRole("menuitem", { name: "Close tab" }),
    ).toBeInTheDocument()
    expect(
      within(menu).getByRole("menuitem", { name: "Delete tab" }),
    ).toBeInTheDocument()
    fireEvent.keyDown(menu, { key: "Escape" })
    await waitFor(() => expect(first).toHaveFocus())
    expect(menu).not.toBeInTheDocument()

    fireEvent.keyDown(first, { key: "F10", shiftKey: true })
    const close = await screen.findByRole("menuitem", { name: "Close tab" })
    fireEvent.click(close)
    await waitFor(() => expect(next).toHaveFocus())
    expect(mocks.editor.closeBuffer).toHaveBeenCalledWith(1, { focus: false })
  })
})

describe("TabsPanel Delete of a tab", () => {
  beforeEach(() => {
    resetRowActionClickGuard()
    mocks.editor.deleteBuffer.mockClear()
    mocks.editor.buffers = [
      { id: 1, label: "Work SQL", value: "select 'precious'", position: 0 },
      { id: 2, label: "Other", value: "select 2", position: 1 },
      {
        id: 3,
        label: "Closed SQL",
        value: "select 3",
        position: -1,
        archived: true,
        archivedAt: 1,
      },
    ]
    mocks.editor.activeBuffer = { id: 2 }
  })

  // Every surface that runs a row action, in both views: Groups lists rows
  // with TabGroupList, List's Open section with OpenTabList.
  const chooseDelete = {
    "row button": (row: HTMLElement) => {
      fireEvent.click(within(row).getByRole("button", { name: "Delete tab" }))
      return Promise.resolve()
    },
    "row menu": async (row: HTMLElement) => {
      row.focus()
      fireEvent.keyDown(row, { key: "F10", shiftKey: true })
      fireEvent.click(
        await screen.findByRole("menuitem", { name: "Delete tab" }),
      )
    },
  }
  // The next row in the tree. List sorts Open by name (Other, Work SQL), and
  // its Closed section follows.
  const rowAfterWorkSql = { Groups: "Other", List: "Closed SQL" }
  const surfaces = (["Groups", "List"] as const).flatMap((view) =>
    (["row button", "row menu"] as const).map(
      (surface) => [surface, view] as const,
    ),
  )

  it.each(surfaces)(
    "asks before deleting an open tab from the %s in %s, and Keep leaves it",
    async (surface, view) => {
      // Given an open tab with content, beside the active tab
      renderComponent(<TabsPanel open />)
      switchTo(view)
      const row = screen.getByRole("treeitem", { name: "Work SQL" })

      // When the user chooses Delete on its row
      await chooseDelete[surface](row)

      // Then nothing is deleted yet, and a confirmation names the tab
      expect(mocks.editor.deleteBuffer).not.toHaveBeenCalled()
      const dialog = await screen.findByRole("alertdialog", {
        name: 'Delete "Work SQL"?',
      })
      expect(dialog).toHaveTextContent(
        "This deletes the tab and its content instead of keeping it with the closed tabs. This operation is irreversible.",
      )

      // When the user keeps the tab
      fireEvent.click(within(dialog).getByRole("button", { name: "Keep" }))

      // Then the tab is not deleted, and focus is back on its row
      await waitFor(() =>
        expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument(),
      )
      expect(mocks.editor.deleteBuffer).not.toHaveBeenCalled()
      await waitFor(() => expect(row).toHaveFocus())
    },
  )

  it.each(surfaces)(
    "deletes an open tab from the %s in %s once confirmed, and keeps focus in the panel",
    async (surface, view) => {
      // Given an open tab with content, beside the active tab
      renderComponent(<TabsPanel open />)
      switchTo(view)
      const row = screen.getByRole("treeitem", { name: "Work SQL" })
      const neighbour = screen.getByRole("treeitem", {
        name: rowAfterWorkSql[view],
      })

      // When the user chooses Delete on its row and confirms
      await chooseDelete[surface](row)
      const dialog = await screen.findByRole("alertdialog")
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Delete tab" }),
      )

      // Then that tab is deleted without focusing the editor, and focus
      // moves to the neighbouring row
      expect(mocks.editor.deleteBuffer).toHaveBeenCalledTimes(1)
      expect(mocks.editor.deleteBuffer).toHaveBeenCalledWith(1, {
        focus: false,
      })
      await waitFor(() =>
        expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument(),
      )
      await waitFor(() => expect(neighbour).toHaveFocus())
    },
  )

  it("deletes a closed tab at once: it is already out of the tab bar", () => {
    // Given a closed tab listed in List's Closed section
    renderComponent(<TabsPanel open />)
    switchTo("List")
    const row = screen.getByRole("treeitem", { name: "Closed SQL" })

    // When the user clicks Delete on its row
    fireEvent.click(within(row).getByRole("button", { name: "Delete tab" }))

    // Then it is deleted without a confirmation
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(mocks.editor.deleteBuffer).toHaveBeenCalledWith(3, { focus: false })
  })
})

describe("TabsPanel active tab reveal", () => {
  const expectRevealed = (section: string, rowSelector: string) => {
    expect(sectionHeader(section)).toHaveAttribute("aria-expanded", "true")
    const row = document.querySelector(rowSelector)
    expect(row).not.toBeNull()
    expect(scrollIntoView).toHaveBeenLastCalledWith({
      behavior: "instant",
      block: "nearest",
      inline: "nearest",
    })
    expect(scrollIntoView.mock.instances.at(-1)).toBe(row)
  }

  it("reveals the active row after opening its group and preserves keyboard focus", () => {
    const { rerender } = renderComponent(<TabsPanel open />)
    toggleSection("tabs-panel-group-sql")
    const filter = document.querySelector<HTMLInputElement>(
      '[data-hook="tabs-panel-filter"]',
    )!
    filter.focus()
    scrollIntoView.mockClear()
    mocks.editor.activeBuffer = { id: 2 }
    rerender(<TabsPanel open />)
    expectRevealed("tabs-panel-group-sql", '[data-buffer-id="2"]')
    expect(document.activeElement).toBe(filter)
  })

  it("does not reopen or scroll on an unrelated buffer update", () => {
    const { rerender } = renderComponent(<TabsPanel open />)
    toggleSection("tabs-panel-group-sql")
    scrollIntoView.mockClear()
    mocks.editor.buffers = [
      { id: 1, label: "Renamed", value: "select 42", position: 0 },
      { id: 2, label: "SQL 2", value: "", position: 1 },
    ]
    rerender(<TabsPanel open />)
    expect(sectionHeader("tabs-panel-group-sql")).toHaveAttribute(
      "aria-expanded",
      "false",
    )
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it("reveals an example, then its personal notebook when the link is detached", () => {
    const notebook = {
      id: 3,
      label: "Example One",
      value: "",
      position: 2,
      notebookViewState: { cells: [] },
    }
    mocks.editor.buffers.push({ ...notebook, templateId: "ex1" })
    const { rerender } = renderComponent(<TabsPanel open />)
    toggleSection("tabs-panel-examples")
    mocks.editor.activeBuffer = { id: 3 }
    rerender(<TabsPanel open />)
    expectRevealed("tabs-panel-examples", '[data-example-id="ex1"]')
    mocks.editor.buffers = [...mocks.editor.buffers.slice(0, 2), notebook]
    rerender(<TabsPanel open />)
    expectRevealed("tabs-panel-group-notebook", '[data-buffer-id="3"]')
  })

  it("expands Open and Closed in List mode when their active tab changes", () => {
    mocks.editor.buffers.push({
      id: 3,
      label: "Closed SQL",
      value: "select 3",
      position: -1,
      archived: true,
      isTemporary: true,
    })
    const { rerender } = renderComponent(<TabsPanel open />)
    switchTo("List")
    toggleSection("tabs-panel-open")
    toggleSection("tabs-panel-closed")
    mocks.editor.activeBuffer = { id: 2 }
    rerender(<TabsPanel open />)
    expectRevealed("tabs-panel-open", '[data-buffer-id="2"]')
    expect(sectionHeader("tabs-panel-closed")).toHaveAttribute(
      "aria-expanded",
      "false",
    )
    mocks.editor.activeBuffer = { id: 3 }
    rerender(<TabsPanel open />)
    expectRevealed("tabs-panel-closed", '[data-buffer-id="3"]')
  })

  it("reveals the current tab when the panel opens and the view mode changes", () => {
    const { rerender } = renderComponent(<TabsPanel open={false} />)
    mocks.editor.activeBuffer = { id: 2 }
    rerender(<TabsPanel open />)
    expectRevealed("tabs-panel-group-sql", '[data-buffer-id="2"]')
    switchTo("List")
    expectRevealed("tabs-panel-open", '[data-buffer-id="2"]')
  })

  it("respects the filter and reveals the active tab when it becomes visible", () => {
    const { rerender } = renderComponent(<TabsPanel open />)
    const filter = document.querySelector<HTMLInputElement>(
      '[data-hook="tabs-panel-filter"]',
    )!
    fireEvent.change(filter, { target: { value: "SQL 1" } })
    scrollIntoView.mockClear()
    mocks.editor.activeBuffer = { id: 2 }
    rerender(<TabsPanel open />)
    expect(filter.value).toBe("SQL 1")
    expect(scrollIntoView).not.toHaveBeenCalled()
    fireEvent.change(filter, { target: { value: "" } })
    expectRevealed("tabs-panel-group-sql", '[data-buffer-id="2"]')
  })
})

describe("Escape overlay integration", () => {
  it("lets a Radix overlay close before clearing the focused tab filter", () => {
    const onOpenChange = vi.fn()
    const TooltipWithOpenState = () => {
      const [open, setOpen] = React.useState(true)
      return (
        <Tooltip
          content="Navigation hint"
          open={open}
          onOpenChange={(next) => {
            onOpenChange(next)
            setOpen(next)
          }}
        >
          <Button>Show navigation hint</Button>
        </Tooltip>
      )
    }
    renderComponent(
      <>
        <TabsPanel open />
        <TooltipWithOpenState />
      </>,
    )
    const input = document.querySelector<HTMLInputElement>(
      '[data-hook="tabs-panel-filter"]',
    )!
    input.focus()
    fireEvent.change(input, { target: { value: "SQL 1" } })
    expect(input.value).toBe("SQL 1")

    fireEvent.keyDown(input, { key: "Escape" })

    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(input.value).toBe("SQL 1")

    fireEvent.keyDown(input, { key: "Escape" })
    expect(input.value).toBe("")
  })
})
