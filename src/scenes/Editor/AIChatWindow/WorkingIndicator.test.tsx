// @vitest-environment jsdom
import React from "react"
import { act, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../test/component"
import {
  WORKING_AFTER_MS,
  WorkingIndicator,
  useQuietFor,
} from "./WorkingIndicator"

const Harness = ({
  activity,
  live,
  onQuiet,
}: {
  activity: string
  live: boolean
  onQuiet?: (quiet: boolean) => void
}) => {
  const quiet = useQuietFor(activity, live, WORKING_AFTER_MS)
  onQuiet?.(quiet)
  return quiet ? <WorkingIndicator /> : null
}

describe("Working", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("shows once a live answer has been silent for a moment, and hides when text arrives", () => {
    // Given
    const view = renderComponent(<Harness activity="10" live />)

    // When
    act(() => {
      vi.advanceTimersByTime(WORKING_AFTER_MS - 1)
    })

    // Then
    expect(screen.queryByText("Working")).toBeNull()

    // When
    act(() => {
      vi.advanceTimersByTime(1)
    })

    // Then
    expect(screen.getByText("Working")).toBeInTheDocument()

    // When text arrives, the wait starts over
    view.rerender(<Harness activity="42" live />)

    // Then
    expect(screen.queryByText("Working")).toBeNull()
    act(() => {
      vi.advanceTimersByTime(WORKING_AFTER_MS)
    })
    expect(screen.getByText("Working")).toBeInTheDocument()
  })

  it("never shows when the answer is not running", () => {
    // Given
    renderComponent(<Harness activity="10" live={false} />)

    // When
    act(() => {
      vi.advanceTimersByTime(WORKING_AFTER_MS * 5)
    })

    // Then
    expect(screen.queryByText("Working")).toBeNull()
  })

  it.each([
    {
      name: "re-enabled with unchanged activity",
      interrupt: { activity: "10", live: false },
    },
    {
      name: "activity changes and returns before the wait elapses",
      interrupt: { activity: "20", live: true },
    },
  ])("restarts the wait without flashing when $name", ({ interrupt }) => {
    // Given
    const observed: boolean[] = []
    const onQuiet = (quiet: boolean) => {
      observed.push(quiet)
    }
    const view = renderComponent(
      <Harness activity="10" live onQuiet={onQuiet} />,
    )
    act(() => {
      vi.advanceTimersByTime(WORKING_AFTER_MS)
    })
    expect(screen.getByText("Working")).toBeInTheDocument()

    // When
    view.rerender(
      <Harness
        activity={interrupt.activity}
        live={interrupt.live}
        onQuiet={onQuiet}
      />,
    )
    expect(screen.queryByText("Working")).toBeNull()
    observed.length = 0
    view.rerender(<Harness activity="10" live onQuiet={onQuiet} />)

    // Then
    expect(observed).toEqual([false])
    expect(screen.queryByText("Working")).toBeNull()

    act(() => {
      vi.advanceTimersByTime(WORKING_AFTER_MS - 1)
    })
    expect(screen.queryByText("Working")).toBeNull()

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(screen.getByText("Working")).toBeInTheDocument()
  })
})
