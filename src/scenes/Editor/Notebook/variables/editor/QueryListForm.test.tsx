// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, screen } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { renderComponent } from "../../../../../test/component"
import { questClient } from "../../../../../utils/questdb/queryClient"
import {
  variableOptionsContext,
  type QueryListVariable,
} from "../options/fetchVariableOptions"
import { createListVariable } from "../variableDrafts"
import { QueryListForm } from "./QueryListForm"

const city: QueryListVariable = {
  ...createListVariable("city"),
  source: { type: "query", query: "SELECT @capital AS city" },
}
const entries = [
  { name: "place", value: "'Paris'" },
  { name: "capital", value: "@place" },
]
const columns = [{ name: "city", type: "STRING" }]
const form = (
  props: Partial<React.ComponentProps<typeof QueryListForm>> = {},
) => (
  <QueryListForm
    variable={city}
    entriesAbove={entries}
    declaredAbove={entries.map(({ name }) => name)}
    hasTimeRange={false}
    problem={null}
    savedOptions={undefined}
    onChange={vi.fn()}
    {...props}
  />
)
const edited = {
  ...city,
  source: { ...city.source, query: "SELECT 'Rome' AS city" },
}
const run = () =>
  act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Run query" }))
    await Promise.resolve()
  })
const normalize = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })

it.each([
  ["Paris", { type: "dql", columns, dataset: [["Paris"]], count: 1 }],
  ["City query failed", { type: "error", error: "City query failed" }],
] as const)(
  "scopes pending and settled previews (%s) to SQL and its bindings",
  async (message, response) => {
    // Given an in-flight preview whose server can still answer after cancellation
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const pending = Promise.withResolvers<typeof response>()
    vi.spyOn(questClient, "validateQuery").mockResolvedValue({
      query: city.source.query,
      columns,
      timestamp: -1,
    })
    const read = vi.spyOn(questClient, "queryRaw").mockImplementation((() => ({
      promise: pending.promise,
      queryId: "preview",
    })) as unknown as typeof questClient.queryRaw)
    const abort = vi
      .spyOn(questClient, "abort")
      .mockImplementation(() => undefined)
    const { rerender } = renderComponent(form())
    await run()
    expect(read).toHaveBeenCalledTimes(1)

    // When the SQL changes before the response arrives
    rerender(form({ variable: edited }))
    expect(screen.getByRole("button", { name: "Run query" })).toBeEnabled()
    await act(async () => {
      pending.resolve(response)
      await pending.promise
    })
    await normalize()

    // Then the old result cannot appear under the new SQL
    expect(screen.queryByText(message)).toBeNull()
    expect(abort).toHaveBeenCalledWith("preview")
    rerender(form())
    expect(screen.queryByText(message)).toBeNull()
    await run()
    await normalize()
    expect(screen.getByText(message)).toBeVisible()

    // And only edits affecting the query invalidate the completed preview
    rerender(
      form({
        variable: { ...city, label: "Destination" },
        entriesAbove: [...entries, { name: "other", value: "1" }],
      }),
    )
    expect(screen.getByText(message)).toBeVisible()
    rerender(
      form({ entriesAbove: [{ name: "place", value: "'Oslo'" }, entries[1]] }),
    )
    expect(screen.queryByText(message)).toBeNull()
    expect(read).toHaveBeenCalledTimes(2)
  },
)

it("does not fall back to saved options for a different query", () => {
  // Given cached options for the saved SQL and its dependencies
  const savedOptions = {
    status: "ready" as const,
    options: [{ value: "'Paris'", label: "Paris" }],
    columns: ["city"],
    truncated: false,
    warnings: [],
    context: variableOptionsContext(city, entries),
  }
  const { rerender } = renderComponent(form({ savedOptions }))
  expect(screen.getByText("Paris")).toBeVisible()
  rerender(form({ variable: { ...city, sort: "alphaAsc" }, savedOptions }))
  expect(screen.getByText("Label column")).toBeVisible()

  // When the user revises the SQL without running it
  rerender(form({ variable: edited, savedOptions }))

  // Then neither the saved options nor the old result columns are offered
  expect(screen.queryByText("Paris")).toBeNull()
  expect(screen.queryByText("1 value")).toBeNull()
  expect(screen.queryByText("Label column")).toBeNull()
})
