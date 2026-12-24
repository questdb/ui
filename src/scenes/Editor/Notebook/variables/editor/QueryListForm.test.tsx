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
import { createListVariable, draftsFromVariables } from "../variableDrafts"
import { previewEntries } from "./draftDeclareEntries"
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
    variablesAbove={entries.map((entry) => ({ ...entry, kind: "expression" }))}
    timeRange={undefined}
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

it("drops cached All values when an earlier draft changes their inputs", () => {
  // Given a notebook list fetched with a global draft
  const saved = {
    global: {},
    notebook: {
      city: {
        status: "ready" as const,
        options: [{ value: "'Paris'", label: "Paris" }],
        columns: ["city"],
        truncated: false,
        warnings: [],
        context: variableOptionsContext(city, entries),
      },
    },
  }
  const drafts = (value: string) => [
    ...draftsFromVariables([{ kind: "text", name: "place", value }], "global"),
    ...draftsFromVariables(
      [{ kind: "expression", ...entries[1] }, city],
      "notebook",
    ),
  ]

  // When the global draft changes
  const current = previewEntries(drafts("'Paris'"), undefined, saved)
  const edited = previewEntries(drafts("'Rome'"), undefined, saved)

  // Then only the matching draft can use the cached value
  expect(current).toEqual([...entries, { name: "city", value: "'Paris'" }])
  expect(edited).toEqual([{ name: "place", value: "'Rome'" }, entries[1]])
})

it("prepares just the upstream query drafts a preview needs, in order", async () => {
  // Given a new list behind a derived expression and another unused list
  const lookup = {
    ...city,
    name: "place",
    source: { ...city.source, query: "SELECT 'Paris' AS city" },
  }
  vi.spyOn(questClient, "validateQuery").mockImplementation((query) =>
    Promise.resolve({ query, columns, timestamp: -1 }),
  )
  const read = vi.spyOn(questClient, "queryRaw").mockImplementation((() => ({
    promise: Promise.resolve({
      type: "dql",
      columns,
      dataset: [["Paris"]],
      count: 1,
    }),
    queryId: "preview",
  })) as unknown as typeof questClient.queryRaw)
  renderComponent(
    form({
      entriesAbove: [entries[1]],
      variablesAbove: [
        { ...lookup, name: "unused" },
        lookup,
        { kind: "expression", ...entries[1] },
      ],
    }),
  )

  // When
  await run()

  // Then the dependent query receives the draft values without applying them
  expect(await screen.findByText("Paris")).toBeVisible()
  expect(
    read.mock.calls.map(([sql, options]) => [sql, options?.variables]),
  ).toEqual([
    [lookup.source.query, undefined],
    [city.source.query, "@place := 'Paris'\n, @capital := @place"],
  ])
})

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
