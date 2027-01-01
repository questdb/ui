// @vitest-environment jsdom
import React from "react"
import { fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { expect, it, vi } from "vitest"
import { TooltipProvider } from "../Tooltip"
import { getHook, renderComponent } from "../../test/component"
import { FooterMessage } from "."

const stubOverflow = (widths: { scroll: number; client: number }) => {
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(
    () => widths.scroll,
  )
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(
    () => widths.client,
  )
}

it("re-measures truncation on message change and opens a keyboard tooltip only when truncated", async () => {
  // Given a footer message that starts short and fits within its container
  const user = userEvent.setup()
  const widths = { scroll: 80, client: 200 }
  stubOverflow(widths)
  const { rerender } = renderComponent(
    <TooltipProvider delayDuration={0}>
      <FooterMessage message="Short status" color="contentSecondary" />
    </TooltipProvider>,
  )
  const messageEl = () => getHook("variables-footer-message")

  // Then it has no title or keyboard tab stop while untruncated
  expect(messageEl()).not.toHaveAttribute("title")
  expect(messageEl()).not.toHaveAttribute("tabindex")

  // When the message updates to a long error that overflows its container
  const longError =
    "Global variables changed elsewhere. Reload globals to review and apply again."
  widths.scroll = 420
  rerender(
    <TooltipProvider delayDuration={0}>
      <FooterMessage message={longError} color="statusDanger" />
    </TooltipProvider>,
  )

  // Then it sets title and becomes keyboard focusable without needing pointer hover
  expect(messageEl()).toHaveAttribute("title", longError)
  expect(messageEl()).toHaveAttribute("tabindex", "0")

  // When focused via keyboard, the tooltip shows the full message
  await user.tab()
  expect(messageEl()).toHaveFocus()
  await waitFor(() => expect(getHook("tooltip")).toHaveTextContent(longError))

  // When blurred, the tooltip closes
  await user.tab()
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull())

  // When the message becomes short again, title and tabIndex clear
  widths.scroll = 60
  rerender(
    <TooltipProvider delayDuration={0}>
      <FooterMessage message="Saved" color="contentSecondary" />
    </TooltipProvider>,
  )
  expect(messageEl()).not.toHaveAttribute("title")
  expect(messageEl()).not.toHaveAttribute("tabindex")
})

it("reveals the tooltip while hovered on live truncation, without popping open after pointer leaves", async () => {
  // Given a short untruncated message inside a zero-delay tooltip provider
  const widths = { scroll: 60, client: 200 }
  stubOverflow(widths)
  const { rerender } = renderComponent(
    <TooltipProvider delayDuration={0}>
      <FooterMessage message="Loading..." color="contentSecondary" />
    </TooltipProvider>,
  )
  const messageEl = () => getHook("variables-footer-message")

  // When the pointer hovers and then leaves while untruncated
  fireEvent.pointerEnter(messageEl())
  fireEvent.pointerMove(messageEl(), { pointerType: "mouse" })
  expect(screen.queryByRole("tooltip")).toBeNull()
  fireEvent.pointerLeave(messageEl())

  // And the message later becomes truncated while not hovered
  const firstError = "The change could not be saved because storage is full."
  widths.scroll = 360
  rerender(
    <TooltipProvider delayDuration={0}>
      <FooterMessage message={firstError} color="statusDanger" />
    </TooltipProvider>,
  )

  // Then the tooltip stays closed instead of popping open spontaneously
  expect(screen.queryByRole("tooltip")).toBeNull()

  // When the pointer hovers a short message and it transitions to a truncated error while hovered
  widths.scroll = 60
  rerender(
    <TooltipProvider delayDuration={0}>
      <FooterMessage message="Applying..." color="contentSecondary" />
    </TooltipProvider>,
  )
  fireEvent.pointerEnter(messageEl())
  fireEvent.pointerMove(messageEl(), { pointerType: "mouse" })
  expect(screen.queryByRole("tooltip")).toBeNull()

  const secondError =
    "Could not load values for @symbol because table is missing."
  widths.scroll = 380
  rerender(
    <TooltipProvider delayDuration={0}>
      <FooterMessage message={secondError} color="statusDanger" />
    </TooltipProvider>,
  )

  // Then the tooltip opens immediately with the truncated error
  await waitFor(() => expect(getHook("tooltip")).toHaveTextContent(secondError))
})
