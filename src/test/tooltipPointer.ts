import { act, fireEvent } from "@testing-library/react"
import { vi } from "vitest"

// jsdom has no PointerEvent, so fireEvent would send pointer events without
// coordinates, and Radix reads where the pointer left a tooltip's trigger.
class MousePointerEvent extends MouseEvent {
  readonly pointerType: string

  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init)
    this.pointerType = init.pointerType ?? "mouse"
  }
}

export const stubPointerEvent = () =>
  vi.stubGlobal("PointerEvent", MousePointerEvent)

// The mouse leaves a tooltip's trigger and lands on an element inside the
// tooltip, e.g. its copy button. jsdom has no layout, so every point is 0, 0.
export const movePointerFromTriggerOnto = (trigger: Element, target: Element) =>
  act(() => {
    fireEvent.pointerLeave(trigger, { clientX: 0, clientY: 0 })
    fireEvent.pointerMove(target, { clientX: 0, clientY: 0 })
  })
