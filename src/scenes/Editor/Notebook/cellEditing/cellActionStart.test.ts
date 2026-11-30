// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest"
import { markCellActionStart, userMovedOnSince } from "./cellActionStart"

// A cell with an editor and a menu button, another field, and the open menu
// labelled by that button, as Radix renders a dropdown menu.
const mountPage = () => {
  document.body.innerHTML = `
    <div data-cell-id="b" tabindex="-1">
      <textarea aria-label="Editor b"></textarea>
      <button id="menu-button-b">More actions b</button>
    </div>
    <input aria-label="Search" />
    <div role="menu" aria-labelledby="menu-button-b" tabindex="-1">
      <div role="menuitem" tabindex="-1">Duplicate</div>
    </div>
  `
  const find = (selector: string) =>
    document.querySelector<HTMLElement>(selector) as HTMLElement
  return {
    cell: find('[data-cell-id="b"]'),
    editor: find("textarea"),
    menuButton: find("#menu-button-b"),
    search: find("input"),
    menu: find('[role="menu"]'),
    menuItem: find('[role="menuitem"]'),
  }
}

type Page = ReturnType<typeof mountPage>

afterEach(() => {
  document.body.innerHTML = ""
})

describe("userMovedOnSince", () => {
  const CASES: [string, boolean, (page: Page) => void, (page: Page) => void][] =
    [
      [
        "focus that stayed on the cell",
        false,
        (page) => page.cell.focus(),
        () => undefined,
      ],
      [
        "focus that stayed on the page body",
        false,
        () => undefined,
        () => undefined,
      ],
      [
        "focus the user moved into an editor",
        true,
        (page) => page.cell.focus(),
        (page) => page.editor.focus(),
      ],
      [
        "focus the user moved out of the page body",
        true,
        () => undefined,
        (page) => page.search.focus(),
      ],
      [
        "focus that fell to the page body with its removed cell",
        false,
        (page) => page.cell.focus(),
        (page) => page.cell.remove(),
      ],
      [
        "focus the user took to the page body, the cell still there",
        true,
        (page) => page.cell.focus(),
        (page) => page.cell.blur(),
      ],
      [
        "focus a closed menu gave back to its button",
        false,
        (page) => page.menuItem.focus(),
        (page) => {
          page.menu.remove()
          page.menuButton.focus()
        },
      ],
      [
        "focus that fell to the page body with a closed menu",
        false,
        (page) => page.menu.focus(),
        (page) => page.menu.remove(),
      ],
      [
        "focus the user moved into an editor after a menu closed",
        true,
        (page) => page.menuItem.focus(),
        (page) => {
          page.menu.remove()
          page.editor.focus()
        },
      ],
      [
        "focus on a menu's button, the action not picked in its menu",
        true,
        (page) => page.cell.focus(),
        (page) => page.menuButton.focus(),
      ],
      [
        "a newer action, focus where it was",
        true,
        (page) => page.cell.focus(),
        () => void markCellActionStart(),
      ],
    ]

  it.each(CASES)("after %s, says moved on: %s", (_, movedOn, start, then) => {
    // Given an action started with focus there
    const page = mountPage()
    start(page)
    const actionStart = markCellActionStart()

    // When focus changes, or another action starts, before it is done
    then(page)

    // Then the user has moved on only by their own focus or action
    expect(userMovedOnSince(actionStart)).toBe(movedOn)
  })
})
