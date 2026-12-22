import { describe, expect, it } from "vitest"
import {
  TABS_PANEL_FOLDERS,
  changeFolder,
  isFolderExpanded,
  parseStoredFolders,
  type FolderState,
  type TabsPanelFolder,
} from "./folders"

// Each folder's state with nothing changed: every folder is expanded, except
// that a showcase console without a stored folder state folds the tab groups.
const defaults: Record<
  TabsPanelFolder,
  { regular: boolean; showcase: boolean; showcaseStored: boolean }
> = {
  "tabs-panel-examples": {
    regular: true,
    showcase: true,
    showcaseStored: true,
  },
  "tabs-panel-group-notebook": {
    regular: true,
    showcase: false,
    showcaseStored: true,
  },
  "tabs-panel-group-sql": {
    regular: true,
    showcase: false,
    showcaseStored: true,
  },
  "tabs-panel-group-metrics": {
    regular: true,
    showcase: false,
    showcaseStored: true,
  },
  "tabs-panel-open": { regular: true, showcase: true, showcaseStored: true },
  "tabs-panel-closed": { regular: true, showcase: true, showcaseStored: true },
}

const fresh: FolderState = { expanded: {}, stored: false }
const storedEmpty: FolderState = { expanded: {}, stored: true }

describe("Tabs panel folders", () => {
  it("catalogs every folder with its defaults", () => {
    // Given the folder catalog
    // Then this test lists the defaults of exactly those folders
    expect([...TABS_PANEL_FOLDERS].sort()).toEqual(Object.keys(defaults).sort())
  })

  it.each(TABS_PANEL_FOLDERS)("starts %s in its default state", (folder) => {
    // Given no folder state set
    // When resolving the folder on each console
    // Then it has its cataloged default
    expect({
      regular: isFolderExpanded(fresh, folder, false),
      showcase: isFolderExpanded(fresh, folder, true),
      showcaseStored: isFolderExpanded(storedEmpty, folder, true),
    }).toEqual(defaults[folder])
  })

  it.each(TABS_PANEL_FOLDERS)(
    "stores every folder as shown when the user changes %s",
    (folder) => {
      // Given a showcase console with no folder state
      // When the user toggles the folder
      const next = changeFolder(
        fresh,
        folder,
        !defaults[folder].showcase,
        "user",
        true,
      )

      // Then every folder is stored as shown, the toggled one changed
      expect(next).toEqual({
        stored: true,
        expanded: Object.fromEntries(
          TABS_PANEL_FOLDERS.map((each) => [
            each,
            each === folder
              ? !defaults[each].showcase
              : defaults[each].showcase,
          ]),
        ),
      })
    },
  )

  it("does not store a folder opened for the active tab before a user change", () => {
    // Given a showcase console with no folder state
    // When the panel opens Editors for the active tab
    const next = changeFolder(
      fresh,
      "tabs-panel-group-sql",
      true,
      "activeTab",
      true,
    )

    // Then Editors is open for this page only
    expect(next).toEqual({
      stored: false,
      expanded: { "tabs-panel-group-sql": true },
    })
    expect(isFolderExpanded(next, "tabs-panel-group-notebook", true)).toBe(
      false,
    )
  })

  it("stores a folder opened for the active tab after a user change", () => {
    // Given the user collapsed the examples on a showcase console
    const collapsed = changeFolder(
      fresh,
      "tabs-panel-examples",
      false,
      "user",
      true,
    )

    // When the panel opens Notebooks for the active tab
    const next = changeFolder(
      collapsed,
      "tabs-panel-group-notebook",
      true,
      "activeTab",
      true,
    )

    // Then the change is stored with every other folder as shown
    expect(next).toEqual({
      stored: true,
      expanded: {
        "tabs-panel-examples": false,
        "tabs-panel-group-notebook": true,
        "tabs-panel-group-sql": false,
        "tabs-panel-group-metrics": false,
        "tabs-panel-open": true,
        "tabs-panel-closed": true,
      },
    })
  })

  it.each(["user", "activeTab"] as const)(
    "keeps the state when a %s change matches it",
    (cause) => {
      // Given a folder already expanded by default
      // When it is set expanded again
      // Then the state object is unchanged, so nothing renders or is stored
      expect(changeFolder(fresh, "tabs-panel-open", true, cause, true)).toBe(
        fresh,
      )
    },
  )
})

describe("parseStoredFolders", () => {
  it("reads a stored folder state", () => {
    // Given a complete stored state
    const stored = {
      "tabs-panel-examples": false,
      "tabs-panel-group-notebook": true,
      "tabs-panel-group-sql": false,
      "tabs-panel-group-metrics": true,
      "tabs-panel-open": false,
      "tabs-panel-closed": true,
    }

    // When parsing it
    // Then every folder is read
    expect(parseStoredFolders(JSON.stringify(stored))).toEqual(stored)
  })

  it("keeps only the usable entries of a partial state", () => {
    // Given a state with unknown folders and non-boolean values
    // When parsing it
    // Then only the cataloged folders with a boolean remain
    expect(
      parseStoredFolders(
        JSON.stringify({
          "tabs-panel-group-sql": false,
          "tabs-panel-open": "false",
          "tabs-panel-group-dashboards": true,
        }),
      ),
    ).toEqual({ "tabs-panel-group-sql": false })
  })

  it.each([
    "",
    "not json",
    "null",
    "[]",
    '[["tabs-panel-group-sql",false]]',
    "42",
    "true",
    '"tabs-panel-group-sql"',
    "{}",
    '{"tabs-panel-group-sql":1}',
    '{"no-such-folder":false}',
  ])("reads %s as no folder state", (value) => {
    // Given nothing stored, or a value without one usable folder
    // When parsing it
    // Then there is no folder state, so the defaults apply
    expect(parseStoredFolders(value)).toBeNull()
  })
})
