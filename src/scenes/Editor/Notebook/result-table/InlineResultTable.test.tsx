// @vitest-environment jsdom
import React from "react"
import { screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import type { DqlQueryResult } from "../../../../store/notebook"
import { InlineResultTable } from "./InlineResultTable"
import { ResultTrendProvider } from "./ResultTrendContext"
import { createResultTrendStore } from "./resultTrendStore"
import { createResultGridViewportStore } from "./resultGridViewportStore"
import { buildStatementSlotViews } from "./statementSlotView"
import { deriveStatementFrame } from "../statementIdentity"
import { CLOSE_RESULTS_RESERVED_WIDTH } from "./styles"

const notebook = vi.hoisted(() => ({
  mode: "edit" as "edit" | "preview",
}))

vi.mock("../NotebookProvider", () => ({
  useNotebookBufferId: () => 1,
  useNotebookActions: () => ({
    getVariables: () => [],
    setCellSettings: vi.fn(),
    setVariableValues: vi.fn(),
    updateSettings: vi.fn(),
  }),
  useNotebookMode: () => notebook.mode,
  useNotebookSettings: () => ({}),
}))

vi.hoisted(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: () => null,
  })
})

beforeEach(() => {
  notebook.mode = "edit"
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800)
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600)
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 800, 600),
  )
})

const columns = [
  { name: "symbol", type: "SYMBOL" },
  { name: "price", type: "DOUBLE" },
]

const dqlResult: DqlQueryResult = {
  type: "dql",
  query: "select symbol, price from trades",
  columns,
  dataset: [["BTC-USD", 64000]],
  count: 1,
}

const renderTable = () => {
  const frame = deriveStatementFrame([dqlResult.query], {
    results: [dqlResult],
    activeResultIndex: 0,
    timestamp: 1,
  })!
  const slots = buildStatementSlotViews(frame, undefined)
  const noop = () => undefined
  return renderComponent(
    <ResultTrendProvider value={createResultTrendStore()}>
      <InlineResultTable
        slots={slots}
        activeSlotIndex={0}
        runToken={1}
        isFocused={false}
        onTabChange={noop}
        onCancelQuery={noop}
        bufferId={1}
        cellId="cell-1"
        isRunning={false}
        onYieldFocus={noop}
        viewportStore={createResultGridViewportStore()}
        highlightConfig={undefined}
        cellColumns={columns}
        refreshIntervalMs={undefined}
      />
    </ResultTrendProvider>,
  )
}

describe("InlineResultTable close-results padding", () => {
  it("does not reserve Close results padding on the result grid in preview mode", () => {
    notebook.mode = "preview"
    renderTable()

    const grid = screen.getByRole("grid")
    expect(getComputedStyle(grid).paddingRight).not.toBe(
      CLOSE_RESULTS_RESERVED_WIDTH,
    )
    expect(getComputedStyle(grid).paddingRight).toBe("")
  })

  it("reserves Close results padding on the first child in edit mode", () => {
    notebook.mode = "edit"
    const { container } = renderTable()

    const grid = screen.getByRole("grid")
    const wrapper = grid.parentElement
    expect(wrapper).not.toBeNull()
    expect(wrapper?.firstElementChild).not.toBe(grid)
    expect(
      getComputedStyle(wrapper!.firstElementChild as Element).paddingRight,
    ).toBe(CLOSE_RESULTS_RESERVED_WIDTH)
    expect(container).toContainElement(grid)
  })
})
