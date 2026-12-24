// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, waitFor } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import type { NotebookCell } from "../../../../store/notebook"
import {
  instanceIn,
  resultOf,
  sqlOf,
  stubChartLayout,
  type Statement,
} from "./chartTestHarness"
import { DrawCanvas } from "./index"

vi.mock("../NotebookProvider", () => ({
  useNotebookBufferId: () => 7301,
  useNotebookMode: () => "edit",
  useNotebookSettings: () => ({}),
  useNotebookActions: () => ({
    setVariableValues: () => undefined,
    updateSettings: () => undefined,
    getVariables: () => [],
    declareVariables: () => undefined,
    getCellDeclareEntries: () => [],
  }),
}))
vi.mock("../../../../modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const depth: Statement = {
  query: "select price, bid, ask from depth",
  columns: ["price", "bid", "ask"].map((name) => ({ name, type: "DOUBLE" })),
  rows: [
    [100, 1234567.12345, null],
    [101, 30, null],
    [102, 10, null],
    [103, null, 40],
    [104, null, 70],
  ],
}

it("shows only the values of the result over a step line", async () => {
  // Given bids that end at 102 and asks that end at 104, which both hold
  // their last level for one more step
  stubChartLayout()
  const cell = {
    id: "a",
    position: 0,
    value: sqlOf([depth]),
    mode: "draw",
    result: resultOf([depth]),
    chartConfig: {
      xColumn: "price",
      queries: [{ type: "stepLine", yColumns: ["bid", "ask"] }],
    },
  } as NotebookCell
  const { container } = renderComponent(
    <DrawCanvas
      cell={cell}
      isFocused={false}
      refreshIntervalMs={undefined}
      onSettingsChange={() => undefined}
      onRetryUnmountWhileFocused={() => undefined}
    />,
  )
  const chart = await waitFor(() => {
    const instance = instanceIn(container)
    if (!instance?.getOption()?.series) throw new Error("not drawn yet")
    return instance
  })
  const tooltipAt = (price: number) => {
    const canvas = chart.getDom().querySelector("canvas")!
    const x = chart.convertToPixel({ xAxisIndex: 0 }, price) as unknown
    act(() => {
      fireEvent(
        canvas,
        new MouseEvent("mousemove", {
          bubbles: true,
          clientX: Math.round(x as number),
          clientY: 200,
        }),
      )
      chart.getZr().flush()
    })
    return document.querySelector(".qdb-chart-tooltip")?.textContent ?? ""
  }

  // Then a row's price lists that row, in full
  expect(tooltipAt(100)).toMatch(/^100.*bid.*1,234,567\.12345.*ask/)
  expect(tooltipAt(102)).toMatch(/^102.*bid.*10.*ask/)
  // And where the bids are held, the row has none
  expect(tooltipAt(103)).toMatch(/^103.*bid.*—.*ask.*40$/)
  expect(tooltipAt(103)).not.toContain("10.")
  // And past the last row there is nothing to list
  expect(tooltipAt(105)).toBe("")
})
