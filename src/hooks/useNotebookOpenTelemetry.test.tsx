// @vitest-environment jsdom
import React from "react"
import { act, render, type RenderResult } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { useNotebookOpenTelemetry } from "./useNotebookOpenTelemetry"
import { trackEvent } from "../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../modules/ConsoleEventTracker/events"

vi.mock("../modules/ConsoleEventTracker", () => ({ trackEvent: vi.fn() }))
const View = ({ id, ready }: { id: number; ready: boolean }) => {
  useNotebookOpenTelemetry(id, ready)
  return null
}

describe("notebook open telemetry", () => {
  it("counts loaded activations and returns, excluding loading, previews and rerenders", () => {
    vi.clearAllMocks()
    const renderer = render(<View id={1} ready={false} />)
    act(() => renderer.rerender(<View id={1} ready={false} />))
    expect(trackEvent).not.toHaveBeenCalled()
    act(() => renderer.rerender(<View id={1} ready />))
    act(() => renderer.rerender(<View id={1} ready />))
    expect(trackEvent).toHaveBeenCalledTimes(1)
    expect(trackEvent).toHaveBeenCalledWith(ConsoleEvent.NOTEBOOK_TAB_OPEN, {
      notebookId: 1,
      trigger: "activation",
    })
    act(() => renderer.rerender(<View id={2} ready />))
    act(() => renderer.rerender(<View id={1} ready />))
    expect(trackEvent).toHaveBeenCalledTimes(3)
    act(() => renderer.unmount())
    // A new page mount counts even when the last active notebook was restored.
    const reloaded = render(<View id={1} ready />)
    act(() => reloaded.rerender(<View id={1} ready />))
    expect(trackEvent).toHaveBeenCalledTimes(4)
    act(() => reloaded.unmount())
  })
  it("counts a return to the browser tab without requiring a notebook remount", () => {
    vi.clearAllMocks()
    // The page's visibility, read through document.hidden.
    Object.defineProperty(document, "hidden", {
      configurable: true,
      writable: true,
      value: true,
    })
    const page = document as Document & { hidden: boolean }
    let renderer: RenderResult | undefined
    try {
      act(() => {
        renderer = render(<View id={3} ready />)
      })
      expect(trackEvent).not.toHaveBeenCalled()
      act(() => {
        page.hidden = false
        page.dispatchEvent(new Event("visibilitychange"))
      })
      expect(trackEvent).toHaveBeenCalledWith(ConsoleEvent.NOTEBOOK_TAB_OPEN, {
        notebookId: 3,
        trigger: "visibility",
      })
      // Duplicate visible notifications are not new visits.
      act(() => {
        page.dispatchEvent(new Event("visibilitychange"))
      })
      expect(trackEvent).toHaveBeenCalledTimes(1)
      act(() => {
        page.hidden = true
        page.dispatchEvent(new Event("visibilitychange"))
      })
      act(() => {
        page.hidden = false
        page.dispatchEvent(new Event("visibilitychange"))
      })
      expect(trackEvent).toHaveBeenCalledTimes(2)
    } finally {
      act(() => renderer?.unmount())
      Reflect.deleteProperty(document, "hidden")
    }
  })
})
