// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest"
import { scrollIntoViewWithin } from "./scrollIntoViewWithin"

afterEach(() => {
  document.body.innerHTML = ""
  Reflect.deleteProperty(Element.prototype, "scrollIntoView")
})

const box = (parent: Element, overflow: string) => {
  const element = document.createElement("div")
  // jsdom does not expand the shorthand into the longhands it computes
  element.style.overflowX = overflow
  element.style.overflowY = overflow
  parent.appendChild(element)
  return element
}

it("scrolls the target into view, but puts back the boxes the user cannot scroll", () => {
  // Given a transcript in a user-scrollable pane, inside a layout that clips
  const layout = box(document.body, "hidden")
  const pane = box(layout, "auto")
  const clipped = box(pane, "hidden")
  const transcript = box(clipped, "auto")
  const end = box(transcript, "visible")
  // jsdom has no layout: scroll every ancestor the way a browser would when
  // something around the transcript overflows
  const ancestors = [transcript, clipped, pane, layout, document.body]
  const scrollIntoView = vi.fn(() => {
    for (const ancestor of ancestors) {
      ancestor.scrollTop += 120
      ancestor.scrollLeft += 30
    }
  })
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: scrollIntoView,
  })

  // When
  scrollIntoViewWithin(end, transcript, { behavior: "smooth" })

  // Then the browser call is unchanged and the user-scrollable boxes keep its scroll
  expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth" })
  expect(scrollIntoView.mock.instances).toEqual([end])
  expect([transcript.scrollTop, pane.scrollTop]).toEqual([120, 120])
  expect([transcript.scrollLeft, pane.scrollLeft]).toEqual([30, 30])
  // But the clipping boxes around the transcript stay where they were
  expect([
    clipped.scrollTop,
    layout.scrollTop,
    document.body.scrollTop,
  ]).toEqual([0, 0, 0])
  expect([clipped.scrollLeft, layout.scrollLeft]).toEqual([0, 0])
})

it("keeps a box's scrollable axis when only the other one is hidden", () => {
  const strip = box(document.body, "hidden")
  strip.style.overflowX = "auto"
  const transcript = box(strip, "auto")
  const end = box(transcript, "visible")
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: () => {
      strip.scrollTop = 50
      strip.scrollLeft = 70
    },
  })

  scrollIntoViewWithin(end, transcript)

  expect([strip.scrollTop, strip.scrollLeft]).toEqual([0, 70])
})
