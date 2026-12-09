// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest"
import { markCellActionStart, userMovedOnSince } from "./cellActionStart"

// A cell with an editor and a menu button, and the open menu labelled by that
// button, as Radix renders a dropdown menu.
const mountPage = () => {
  document.body.innerHTML = `
    <div data-cell-id="b" tabindex="-1">
      <textarea aria-label="Editor b"></textarea>
      <button id="menu-button-b">More actions b</button>
    </div>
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
    menu: find('[role="menu"]'),
    menuItem: find('[role="menuitem"]'),
  }
}

type Page = ReturnType<typeof mountPage>

const press = (target: Element, init: KeyboardEventInit) =>
  target.dispatchEvent(
    new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
  )

const pointerPress = (target: Element) =>
  target.dispatchEvent(new Event("pointerdown", { bubbles: true }))

afterEach(() => {
  document.body.innerHTML = ""
})

describe("userMovedOnSince", () => {
  const CASES: [string, boolean, (page: Page) => void, (page: Page) => void][] =
    [
      [
        "nothing, focus on the cell",
        false,
        (page) => page.cell.focus(),
        () => undefined,
      ],
      [
        "the key press that started the action",
        false,
        (page) => {
          page.cell.focus()
          press(page.cell, { key: "d", ctrlKey: true })
        },
        () => undefined,
      ],
      [
        "a closed menu giving focus back to its button",
        false,
        (page) => page.menuItem.focus(),
        (page) => {
          page.menu.remove()
          page.menuButton.focus()
        },
      ],
      [
        "a menu closed before the action started giving focus back to its button",
        false,
        (page) => {
          page.menuItem.focus()
          page.menu.remove()
        },
        (page) => page.menuButton.focus(),
      ],
      [
        "focus falling to the page body with its removed cell",
        false,
        (page) => page.cell.focus(),
        (page) => page.cell.remove(),
      ],
      [
        "a modifier pressed alone, the start of the next shortcut",
        false,
        (page) => page.cell.focus(),
        (page) => press(page.cell, { key: "Meta", metaKey: true }),
      ],
      [
        "the held key of the action repeating",
        false,
        (page) => page.cell.focus(),
        (page) => press(page.cell, { key: "d", ctrlKey: true, repeat: true }),
      ],
      [
        "a pointer press into an editor",
        true,
        (page) => page.cell.focus(),
        (page) => {
          pointerPress(page.editor)
          page.editor.focus()
        },
      ],
      [
        "a pointer press that leaves focus on the cell",
        true,
        (page) => page.cell.focus(),
        (page) => pointerPress(page.cell),
      ],
      [
        "a key press that moves focus",
        true,
        (page) => page.cell.focus(),
        (page) => {
          press(page.cell, { key: "Tab" })
          page.editor.focus()
        },
      ],
      [
        "a newer action, focus where it was",
        true,
        (page) => page.cell.focus(),
        () => void markCellActionStart(),
      ],
    ]

  it.each(CASES)("after %s, says moved on: %s", (_, movedOn, start, then) => {
    // Given an action started from there
    const page = mountPage()
    start(page)
    const actionStart = markCellActionStart()

    // When that happens before it is done
    then(page)

    // Then the user has moved on only by their own press or a newer action
    expect(userMovedOnSince(actionStart)).toBe(movedOn)
  })
})
