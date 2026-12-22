// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, screen, within } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../test/component"
import {
  movePointerFromTriggerOnto,
  stubPointerEvent,
} from "../../test/tooltipPointer"
import { Button } from "../Button"
import { Tooltip } from "."

// Radix also renders the content in a visually hidden copy for screen
// readers; the first one is the tooltip the pointer can reach.
const shownTooltip = () =>
  document.querySelector<HTMLElement>('[data-hook="tooltip"]')

const tooltipButton = () =>
  within(shownTooltip() as HTMLElement).getByRole("button", {
    name: "Copy value",
  })

const renderWithCopyButton = (
  props: Partial<React.ComponentProps<typeof Tooltip>>,
) => {
  const onCopy = vi.fn()
  renderComponent(
    <Tooltip
      {...props}
      content={
        <Button type="button" onClick={onCopy}>
          Copy value
        </Button>
      }
    >
      <Button type="button">Value</Button>
    </Tooltip>,
  )
  return { trigger: screen.getByRole("button", { name: "Value" }), onCopy }
}

const hover = async (trigger: HTMLElement) => {
  fireEvent.pointerMove(trigger)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  stubPointerEvent()
})

describe("Tooltip", () => {
  it("closes when the pointer leaves its trigger, also toward the tooltip", async () => {
    // Given a tooltip with a button, shown on hover
    const { trigger } = renderWithCopyButton({})
    await hover(trigger)
    expect(shownTooltip()).toHaveTextContent("Copy value")

    // When the pointer leaves the trigger and moves onto the tooltip
    movePointerFromTriggerOnto(trigger, tooltipButton())

    // Then the tooltip is closed
    expect(shownTooltip()).not.toBeInTheDocument()
  })

  it("with hoverableContent, stays open on the tooltip and its button can be clicked", async () => {
    // Given a tooltip with hoverable content and a button, shown on hover
    const { trigger, onCopy } = renderWithCopyButton({
      hoverableContent: true,
    })
    await hover(trigger)

    // When the pointer leaves the trigger, moves onto the tooltip's button
    // and clicks it
    movePointerFromTriggerOnto(trigger, tooltipButton())
    fireEvent.click(tooltipButton())

    // Then the tooltip stays open and the button ran
    expect(shownTooltip()).toHaveTextContent("Copy value")
    expect(onCopy).toHaveBeenCalledTimes(1)
  })
})
