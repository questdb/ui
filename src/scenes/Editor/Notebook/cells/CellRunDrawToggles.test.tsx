// @vitest-environment jsdom
import React from "react"
import { screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import { CellRunDrawToggles } from "./CellRunDrawToggles"

// Run only runs, like Draw only draws, whether or not the cell shows its
// table: the results close with their own button.

const renderToggles = ({
  runActive,
  canRun,
}: {
  runActive: boolean
  canRun: boolean
}) => {
  const onRun = vi.fn()
  const onDraw = vi.fn()
  renderComponent(
    <CellRunDrawToggles
      isCellBusy={false}
      isChartLoading={false}
      runActive={runActive}
      isDrawMode={false}
      canRun={canRun}
      autoRefreshOn
      showLabels
      onRun={onRun}
      onDraw={onDraw}
    />,
  )
  return {
    run: screen.getByRole("button", { name: "Run cell" }),
    onRun,
    onDraw,
  }
}

beforeEach(() => {
  // jsdom has no media queries and no canvas, which the toggle's segments
  // and its chart icon read.
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }))
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
})

const TABLE_STATES: [string, boolean][] = [
  ["shows its table", true],
  ["shows no table", false],
]

describe("CellRunDrawToggles Run", () => {
  it.each(TABLE_STATES)(
    "runs the cell again when it %s",
    async (_, runActive) => {
      // Given a cell with SQL to run
      const { run, onRun, onDraw } = renderToggles({ runActive, canRun: true })

      // When the user clicks Run
      await userEvent.click(run)

      // Then the cell runs once, and Run stays pressed only while the table
      // is shown
      expect(onRun).toHaveBeenCalledTimes(1)
      expect(onDraw).not.toHaveBeenCalled()
      expect(run).toHaveAttribute("aria-pressed", String(runActive))
      expect(run).toHaveAttribute("aria-disabled", "false")
    },
  )

  it.each(TABLE_STATES)(
    "is locked when the cell %s and has nothing to run",
    async (_, runActive) => {
      // Given a cell with nothing to run, e.g. only comments
      const { run, onRun, onDraw } = renderToggles({ runActive, canRun: false })

      // When the user clicks Run
      await userEvent.click(run)

      // Then Run is locked and does nothing
      expect(run).toHaveAttribute("aria-disabled", "true")
      expect(onRun).not.toHaveBeenCalled()
      expect(onDraw).not.toHaveBeenCalled()
    },
  )
})
