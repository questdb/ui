// @vitest-environment jsdom
import React from "react"
import { fireEvent, screen } from "@testing-library/react"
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
  useNotebookActions: () => ({ getVariables: () => variables.current }),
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
      data={resultOf("select 1")}
      gridRef={{ current: null }}
      isFrozen={false}
      hasSelection={false}
      {...props}
    />,
  )

const downloadAsCsv = async (query: string) => {
  renderBar({ data: resultOf(query) })
  await userEvent.click(screen.getByRole("button", { name: "Download result" }))
  await userEvent.click(
    await screen.findByRole("menuitem", { name: "Download as CSV" }),
  )
  return new URL(document.querySelector("iframe")!.src)
}

describe("ResultActionsBar download", () => {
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

describe("result actions bar live badge", () => {
  it("shows no badge without a live mode", () => {
    // Given / When
    renderBar()

    // Then
    expect(screen.queryByRole("button", { name: /^Live updates/ })).toBeNull()
  })

  it("names the mode and opens the grid settings", () => {
    // Given
    const onOpenLiveUpdates = vi.fn()
    renderBar({ gridMode: "stream", onOpenLiveUpdates })

    // When
    const badge = screen.getByRole("button", {
      name: "Live updates: New rows flash. Open grid settings",
    })
    fireEvent.click(badge)

    // Then
    expect(badge).toHaveTextContent("New rows flash")
    expect(onOpenLiveUpdates).toHaveBeenCalledOnce()
  })

  it("says when the mode cannot match rows", () => {
    // Given / When
    renderBar({ gridMode: "stable", liveInactive: true })

    // Then
    const badge = screen.getByRole("button", {
      name: "Live updates: Waiting for match columns. Open grid settings",
    })
    expect(badge).toBeVisible()
    expect(badge).toHaveTextContent(/^Waiting for match columns$/)
  })
})
