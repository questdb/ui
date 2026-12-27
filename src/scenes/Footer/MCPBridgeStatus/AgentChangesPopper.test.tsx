// @vitest-environment jsdom
import React from "react"
import { act } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { getHook, renderComponent } from "../../../test/component"
import { AgentChangesPopper } from "./AgentChangesPopper"

const heightForIndicator = () =>
  document.documentElement.style.getPropertyValue("--agent-changes-height")

it("tells the status indicator above it how much room it takes, while it shows", () => {
  // Given
  let resized = () => {}
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(notify: () => void) {
        resized = notify
      }
      observe() {}
      disconnect() {}
    },
  )
  const popper = (open: boolean) => (
    <AgentChangesPopper
      open={open}
      anchorEl={document.body}
      messagePrefix="New changes from Cursor in"
      label="Trades"
      onView={vi.fn()}
      onDismiss={vi.fn()}
      onAutoHidePausedChange={vi.fn()}
    />
  )
  const { rerender } = renderComponent(popper(true))
  const container = getHook("agent-changes-popper").parentElement!
  Object.defineProperty(container, "offsetHeight", { value: 64 })

  // When
  act(() => resized())

  // Then
  expect(heightForIndicator()).toBe("64px")
  rerender(popper(false))
  expect(heightForIndicator()).toBe("")
  vi.unstubAllGlobals()
})
