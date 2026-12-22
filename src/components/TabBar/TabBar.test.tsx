// @vitest-environment jsdom
import React, { useState } from "react"
import { act, fireEvent } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../test/component"
import { TabBar } from "./TabBar"
import { Button } from "../Button"
import { Tooltip } from "../Tooltip"

// jsdom has no layout: every tab gets the minimum width, so slot i starts
// at i * 150px.
const TAB_WIDTH = 150
const slotCenter = (index: number) => index * TAB_WIDTH + TAB_WIDTH / 2

const pointer = (type: string, clientX: number, button = 0) => {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button,
    clientX,
  })
  Object.defineProperty(event, "pointerId", { value: 1 })
  return event
}

const onTabReorder = vi.fn()
const onTabActive = vi.fn()
let closeFirstTab: () => void = () => undefined

const Bar = () => {
  const [ids, setIds] = useState(["1", "2", "3", "4"])
  closeFirstTab = () => setIds((current) => current.slice(1))
  return (
    <TabBar
      tabs={ids.map((id) => ({ id, title: `Tab ${id}`, active: id === "3" }))}
      onTabActive={onTabActive}
      onTabClose={() => undefined}
      onTabRename={() => undefined}
      onNewTab={() => undefined}
      onTabReorder={onTabReorder}
    />
  )
}

const displayedIds = (container: HTMLElement) =>
  Array.from(container.querySelectorAll(".chrome-tab")).map((tab) =>
    tab.getAttribute("data-tab-id"),
  )

const pressOnTab = (
  container: HTMLElement,
  id: string,
  clientX: number,
  button = 0,
) => {
  const handle = container.querySelector(
    `.chrome-tab[data-tab-id="${id}"] .chrome-tab-drag-handle`,
  ) as HTMLElement
  act(() => {
    handle.dispatchEvent(pointer("pointerdown", clientX, button))
  })
}

const movePointer = (clientX: number) =>
  act(() => {
    document.dispatchEvent(pointer("pointermove", clientX))
  })

const releasePointer = (clientX: number) =>
  act(() => {
    document.dispatchEvent(pointer("pointerup", clientX))
  })

const translateX = (element: HTMLElement) =>
  Number(/translate3d\((-?[\d.]+)px/.exec(element.style.transform)?.[1] ?? 0)

// Places each tab, and the glass, where its inline transform puts it, the
// way the browser lays them out; the bar itself starts at 0.
const layOutFromTransforms = () =>
  vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      const tab = this.closest<HTMLElement>(".chrome-tab")
      const glass = this.classList.contains("chrome-tabs-selection-glass")
      const left = tab ? translateX(tab) : glass ? translateX(this) : 0
      const width = tab ? TAB_WIDTH : parseFloat(this.style.width) || 0
      return new DOMRect(left, 0, width, 40)
    })

beforeEach(() => {
  onTabReorder.mockReset()
  onTabActive.mockReset()
  vi.stubGlobal("requestAnimationFrame", () => 1)
  vi.stubGlobal("cancelAnimationFrame", () => undefined)
})

describe("TabBar drag", () => {
  it("moves the dragged tab to the drop slot", () => {
    // Given four tabs
    const { container } = renderComponent(<Bar />)

    // When tab 3 is dragged onto the first slot
    pressOnTab(container, "3", slotCenter(2))
    movePointer(slotCenter(2) - 10)
    movePointer(slotCenter(0))
    releasePointer(slotCenter(0))

    // Then tab 3 is reordered there and shown first
    expect(onTabReorder).toHaveBeenCalledWith("3", 2, 0)
    expect(displayedIds(container)).toEqual(["3", "1", "2", "4"])
  })

  it("cancels the drag when a tab before the dragged one goes away", () => {
    // Given tab 3 is being dragged
    const { container } = renderComponent(<Bar />)
    pressOnTab(container, "3", slotCenter(2))
    movePointer(slotCenter(2) - 10)

    // When tab 1 is closed meanwhile (e.g. by an agent) and the pointer is
    // released on the first slot
    act(() => closeFirstTab())
    movePointer(slotCenter(0))
    releasePointer(slotCenter(0))

    // Then nothing is reordered and the bar shows the remaining tabs as given
    expect(onTabReorder).not.toHaveBeenCalled()
    expect(displayedIds(container)).toEqual(["2", "3", "4"])
    expect(container.querySelector(".chrome-tab-is-dragging")).toBeNull()
  })

  // React 19 renders a state update from a pointermove later, after the
  // listener has measured the active tab for the glass.
  it("keeps the selection glass on the dragged active tab when the pointer stops", () => {
    // Given four tabs with tab 3 active
    layOutFromTransforms()
    const { container } = renderComponent(<Bar />)

    // When tab 3 is dragged and the pointer stops over the second slot
    pressOnTab(container, "3", slotCenter(2))
    movePointer(slotCenter(2) - 10)
    movePointer(slotCenter(1))

    // Then tab 3 is centred under the pointer, and the glass sits on it
    const dragged = container.querySelector(
      '.chrome-tab[data-tab-id="3"]',
    ) as HTMLElement
    const glass = container.querySelector(
      ".chrome-tabs-selection-glass",
    ) as HTMLElement
    expect(dragged.style.transform).toBe(
      `translate3d(${slotCenter(1) - TAB_WIDTH / 2}px, 0, 0)`,
    )
    expect(glass.style.transform).toBe(dragged.style.transform)
  })
})

describe("TabBar activation", () => {
  it("activates a tab on a primary-button press", () => {
    // Given four tabs with tab 3 active
    const { container } = renderComponent(<Bar />)

    // When the user presses tab 1 with the primary button
    pressOnTab(container, "1", slotCenter(0))
    releasePointer(slotCenter(0))

    // Then tab 1 is activated
    expect(onTabActive).toHaveBeenCalledWith("1")
  })

  it.each([
    ["middle", 1],
    ["right", 2],
  ])("leaves the active tab alone on a %s click", (_name, button) => {
    // Given four tabs with tab 3 active
    const { container } = renderComponent(<Bar />)

    // When the user presses tab 1 with a non-primary button
    pressOnTab(container, "1", slotCenter(0), button)
    releasePointer(slotCenter(0))

    // Then no tab is activated
    expect(onTabActive).not.toHaveBeenCalled()
  })
})

describe("TabBar rename", () => {
  const renameInput = (container: HTMLElement, id: string) =>
    container.querySelector(
      `.chrome-tab[data-tab-id="${id}"] .chrome-tab-rename`,
    ) as HTMLInputElement

  const expectWholeTitleSelected = (input: HTMLInputElement) => {
    expect(document.activeElement).toBe(input)
    expect(input.selectionStart).toBe(0)
    expect(input.selectionEnd).toBe(input.value.length)
  }

  // Animation frames never run here (see beforeEach), as on a machine that
  // has not painted yet when the user starts typing.
  it("selects the title as soon as a double-click starts renaming", () => {
    // Given a tab bar
    const { container } = renderComponent(<Bar />)

    // When the user double-clicks a tab
    fireEvent.doubleClick(
      container.querySelector(
        '.chrome-tab[data-tab-id="2"] .chrome-tab-drag-handle',
      ) as HTMLElement,
    )

    // Then its whole title is selected, so typing replaces it
    const input = renameInput(container, "2")
    expect(input.value).toBe("Tab 2")
    expectWholeTitleSelected(input)
  })

  it("selects the title as soon as the edit button starts renaming", () => {
    // Given a tab bar
    const { container } = renderComponent(<Bar />)

    // When the user clicks a tab's edit button
    fireEvent.click(
      container.querySelector(
        '.chrome-tab[data-tab-id="3"] .chrome-tab-edit',
      ) as HTMLElement,
    )

    // Then its whole title is selected
    expectWholeTitleSelected(renameInput(container, "3"))
  })
})

it("lets a Radix overlay close before cancelling the tab rename", () => {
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

  const { container } = renderComponent(
    <>
      <Bar />
      <TooltipWithOpenState />
    </>,
  )
  const tab = container.querySelector('.chrome-tab[data-tab-id="2"]')!
  const input = tab.querySelector<HTMLInputElement>(".chrome-tab-rename")!
  fireEvent.doubleClick(tab.querySelector(".chrome-tab-drag-handle")!)
  fireEvent.change(input, { target: { value: "Draft tab name" } })
  expect(document.activeElement).toBe(input)

  fireEvent.keyDown(input, { key: "Escape" })

  expect(onOpenChange).toHaveBeenCalledWith(false)
  expect(tab).toHaveAttribute("is-renaming")
  expect(input.value).toBe("Draft tab name")

  fireEvent.keyDown(input, { key: "Escape" })
  expect(tab).not.toHaveAttribute("is-renaming")
})
