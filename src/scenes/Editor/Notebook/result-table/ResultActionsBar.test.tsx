// @vitest-environment jsdom
import React from "react"
import { screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import type { DqlQueryResult } from "../../../../store/notebook"
import { ResultActionsBar } from "./ResultActionsBar"

vi.mock("../../../../modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const variables = vi.hoisted(() => {
  // jsdom has no canvas: the grid measures text without it
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
  return { current: [] as Array<{ name: string; value: string }> }
})

vi.mock("../NotebookProvider", () => ({
  useNotebookActions: () => ({
    getCellDeclareEntries: () => variables.current,
  }),
  // The bar reports its actions in this notebook's telemetry.
  useNotebookBufferId: () => 1,
}))

const resultOf = (query: string): DqlQueryResult => ({
  type: "dql",
  query,
  columns: [{ name: "sym", type: "SYMBOL" }],
  dataset: [["BTC-USD"]],
  count: 1,
})

const renderBar = (
  props: Partial<React.ComponentProps<typeof ResultActionsBar>> = {},
) =>
  renderComponent(
    <ResultActionsBar
      cellId="result"
      data={resultOf("select 1")}
      gridRef={{ current: null }}
      isFrozen={false}
      hasSelection={false}
      {...props}
    />,
  )

const downloadAsCsv = async (query: string, effectiveQuery?: string) => {
  renderBar({ data: { ...resultOf(query), effectiveQuery } })
  await userEvent.click(screen.getByRole("button", { name: "Download result" }))
  await userEvent.click(
    await screen.findByRole("menuitem", { name: "Download as CSV" }),
  )
  return new URL(Array.from(document.querySelectorAll("iframe")).at(-1)!.src)
}

describe("ResultActionsBar download", () => {
  it("uses the displayed result's bindings even before list options reload", async () => {
    // Given a restored result whose query list is still loading
    variables.current = []
    const query = "select x from long_sequence(3) where x in @n"

    // When
    const url = await downloadAsCsv(query, `DECLARE @n := (1, 2)\n${query}`)

    // Then
    expect(url.searchParams.get("query")).toBe(query)
    expect(url.searchParams.get("variables")).toBe("@n := (1, 2)")
  })

  it("exports a cell result with the notebook variables it reads", async () => {
    // Given a notebook with a variable, and a cell result that reads it
    variables.current = [{ name: "sym", value: "'BTC-USD'" }]
    const query = "select @sym sym"

    // When the result is downloaded as CSV
    const url = await downloadAsCsv(query)

    // Then the export runs the statement as written, with the variables beside it
    expect(url.searchParams.get("query")).toBe(query)
    expect(url.searchParams.get("variables")).toBe("@sym := 'BTC-USD'")
  })
})
