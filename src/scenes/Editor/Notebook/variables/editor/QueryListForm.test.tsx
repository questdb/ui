// @vitest-environment jsdom
import React, { useEffect, useRef } from "react"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type {
  CancellationToken,
  editor,
  languages,
  Position,
} from "monaco-editor"
import { expect, it, vi } from "vitest"
import type { NotebookVariable } from "../../../../../store/notebook"
import { renderComponent } from "../../../../../test/component"
import { createSchemaCompletionProvider } from "../../../Monaco/questdb-sql/createSchemaCompletionProvider"
import { resolveHeadlessDeclareEntries } from "../../../../../utils/notebooks/notebookVariableOptions"
import { questClient } from "../../../../../utils/questdb/queryClient"
import {
  variableOptionsContext,
  type QueryListVariable,
} from "../options/fetchVariableOptions"
import { prepareVariables } from "../prepareVariables"
import { createListVariable, draftsFromVariables } from "../variableDrafts"
import { previewEntries } from "./draftDeclareEntries"
import { QueryListForm } from "./QueryListForm"

const sqlEditor = vi.hoisted(() => ({
  model: null as editor.ITextModel | null,
}))

vi.mock("../../../../../utils/monacoInit", () => ({
  monacoPromise: Promise.resolve(),
  getMonacoThemeName: () => "questdb-dark",
  getMonacoThemeClassName: () => "vs-dark",
}))

vi.mock("@monaco-editor/react", () => ({
  Editor: ({
    value = "",
    onMount,
  }: {
    value?: string
    onMount?: (
      ed: editor.IStandaloneCodeEditor,
      monaco: { KeyMod: { CtrlCmd: number }; KeyCode: { Enter: number } },
    ) => void
  }) => {
    const valueRef = useRef(value)
    valueRef.current = value
    useEffect(() => {
      const model = {
        getValue: () => valueRef.current,
        getLineContent: (lineNumber: number) =>
          valueRef.current.split("\n")[lineNumber - 1] ?? "",
        getOffsetAt: (position: { lineNumber: number; column: number }) =>
          valueRef.current
            .split("\n")
            .slice(0, position.lineNumber - 1)
            .reduce((offset, line) => offset + line.length + 1, 0) +
          position.column -
          1,
        getWordUntilPosition: (position: {
          lineNumber: number
          column: number
        }) => {
          const line = valueRef.current.split("\n")[position.lineNumber - 1]
          const before = line.slice(0, position.column - 1)
          const word = /[A-Za-z0-9_]*$/.exec(before)?.[0] ?? ""
          return {
            word,
            startColumn: position.column - word.length,
            endColumn: position.column,
          }
        },
      } as unknown as editor.ITextModel
      sqlEditor.model = model
      const ed = {
        addCommand: vi.fn(),
        getModel: () => model,
        onDidChangeModel: () => ({ dispose: vi.fn() }),
      } as unknown as editor.IStandaloneCodeEditor
      onMount?.(ed, { KeyMod: { CtrlCmd: 1 }, KeyCode: { Enter: 2 } })
    }, [])
    return null
  },
}))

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

const symbols: QueryListVariable = {
  ...createListVariable("symbol"),
  source: {
    type: "query",
    query: "SELECT symbol FROM symbol_trades WHERE side = @side",
  },
}
const aboveSymbols: NotebookVariable[] = [
  { kind: "expression", name: "venue", value: "'NYSE'" },
  { ...city, name: "unloaded" },
  { kind: "expression", name: "side", value: "'buy'" },
]
const withSymbols: NotebookVariable[] = [
  ...aboveSymbols,
  symbols,
  { kind: "expression", name: "below", value: "1" },
]
const timeRange = { from: "now-1h", to: "now" }
const runClosedCell = (
  globals: NotebookVariable[],
  variables: NotebookVariable[],
) =>
  resolveHeadlessDeclareEntries({
    bufferId: 1,
    quest: questClient,
    settings: { variables, timeRange },
    globals: { variables: globals, revision: 0 },
    signal: new AbortController().signal,
    sql: "SELECT @symbol",
  })

it.each([
  {
    place: "Refresh values",
    read: () =>
      prepareVariables({
        quest: questClient,
        settings: { variables: withSymbols, timeRange },
        prefixEntries: [],
        options: {},
        errors: {},
        changed: ["symbol"],
        refresh: ["symbol"],
        signal: new AbortController().signal,
      }),
  },
  {
    place: "Run query",
    read: () => {
      renderComponent(
        form({
          variable: symbols,
          entriesAbove: previewEntries(
            draftsFromVariables(aboveSymbols, "notebook"),
            timeRange,
            { global: {}, notebook: {} },
          ),
          variablesAbove: aboveSymbols,
          timeRange,
        }),
      )
      return run()
    },
  },
  { place: "a closed notebook", read: () => runClosedCell([], withSymbols) },
  {
    place: "a closed notebook with a shared list",
    read: () =>
      runClosedCell(withSymbols, [
        { kind: "expression", name: "local", value: "1" },
      ]),
  },
])(
  "sends the query of a list the variable that only its view uses: $place",
  async ({ read }) => {
    // Given a list below @venue, which its query does not name, and below a
    // list without values, and a server that cuts the result
    const check = vi
      .spyOn(questClient, "validateQuery")
      .mockImplementation((query) =>
        Promise.resolve({ query, columns, timestamp: -1 }),
      )
    const queryRaw = vi
      .spyOn(questClient, "queryRaw")
      .mockImplementation((() => ({
        promise: Promise.resolve({
          type: "dql",
          columns: [{ name: "symbol", type: "SYMBOL" }],
          dataset: [["IBM"], ["IBM"], ["IBM"]],
          count: 4,
        }),
        queryId: "list",
      })) as unknown as typeof questClient.queryRaw)

    // When the list is read
    await read()
    await waitFor(() => expect(queryRaw).toHaveBeenCalledTimes(2))

    // Then its check, its read and the read without repeats carry @venue and
    // what the query names, and no other query is sent
    const { query } = symbols.source
    const sent = "@venue := 'NYSE'\n, @side := 'buy'"
    expect(check).toHaveBeenCalledWith(query, expect.anything(), sent)
    expect(
      queryRaw.mock.calls.map(([sql, options]) => [sql, options?.variables]),
    ).toEqual([
      [query, sent],
      [`SELECT DISTINCT "symbol" FROM (\n${query}\n) ORDER BY "symbol"`, sent],
    ])
  },
)

it("prepares just the upstream query drafts a preview needs, in order", async () => {
  // Given a new list behind a derived expression, another unused list, and a
  // variable that only a view uses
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
        { kind: "expression", name: "venue", value: "'NYSE'" },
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
    [lookup.source.query, "@venue := 'NYSE'"],
    [
      city.source.query,
      "@venue := 'NYSE'\n, @place := 'Paris'\n, @capital := @place",
    ],
  ])
})

it("runs with the picked value of a list whose own query fails, as a cell does", async () => {
  // Given that list, and another that has to be read first
  const read = {
    type: "dql" as const,
    columns,
    dataset: [["Paris"]],
    count: 1,
  }
  vi.spyOn(questClient, "validateQuery").mockImplementation((query) =>
    Promise.resolve({ query, columns, timestamp: -1 }),
  )
  const queryRaw = vi.spyOn(questClient, "queryRaw").mockImplementation(((
    query: string,
  ) => ({
    promise: Promise.resolve(
      query.includes("missing")
        ? { type: "error", error: "table missing" }
        : read,
    ),
    queryId: "preview",
  })) as unknown as typeof questClient.queryRaw)
  const listOf = (name: string, query: string) => ({
    ...city,
    name,
    source: { ...city.source, query },
  })
  const picked: NotebookVariable = {
    ...listOf("region", "SELECT r FROM missing"),
    selected: [{ value: "'EU'", label: "EU" }],
  }
  const query = "SELECT @region, @capital AS city"
  renderComponent(
    form({
      variable: { ...city, source: { ...city.source, query } },
      entriesAbove: [{ name: "region", value: "'EU'" }],
      variablesAbove: [picked, listOf("capital", "SELECT 'Paris'")],
    }),
  )

  // When
  await run()

  // Then
  expect(await screen.findByText("Paris")).toBeVisible()
  expect(screen.queryByText("table missing")).toBeNull()
  expect(queryRaw).toHaveBeenLastCalledWith(
    query,
    expect.objectContaining({
      variables: "@region := 'EU'\n, @capital := 'Paris'",
    }),
  )
})

it("does not fall back to saved options for a different query", async () => {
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
  await act(async () => {})
})

it("hides only the label column until the columns of the query are known", async () => {
  // Given a new list whose query has not run
  const settings = [
    "Regex filter",
    "Sort values",
    "Allow multiple selections",
    "Include All option",
    "All value",
  ]
  const { rerender } = renderComponent(form())

  // Then every setting that Apply would save is on the form
  for (const label of settings) expect(screen.getByText(label)).toBeVisible()
  expect(screen.queryByText("Label column")).toBeNull()

  // When its values were read, but the variable has an error
  const savedOptions = {
    status: "error" as const,
    error: "Select at least one value.",
    options: [{ value: "'Paris'", label: "Paris" }],
    columns: ["city", "country"],
    truncated: false,
    warnings: [],
    skippedNulls: 2,
    context: variableOptionsContext(city, entries),
  }
  rerender(form({ savedOptions }))

  // Then the values, what they lack and the label column are there too
  expect(screen.getByText("Paris")).toBeVisible()
  expect(screen.getByText("1 value")).toBeVisible()
  expect(screen.getByText("2 null values skipped.")).toBeVisible()
  expect(screen.getByText("Label column")).toBeVisible()
  expect(screen.getByText(/Pick a label column below/)).toBeVisible()

  // And the notice about the label column goes away once one is picked
  const labeled = {
    ...city,
    source: { ...city.source, labelColumn: "country" },
  }
  rerender(form({ variable: labeled, savedOptions }))
  expect(screen.getByText("Label column")).toBeVisible()
  expect(screen.queryByText(/Pick a label column below/)).toBeNull()
  await act(async () => {})
})

it("warns about a missing label column and lets the user switch away from it", async () => {
  // Given a list variable whose saved label column is absent from the query results
  const user = userEvent.setup()
  const onChange = vi.fn()
  const stale: QueryListVariable = {
    ...city,
    source: {
      type: "query",
      query: "SELECT id FROM items",
      labelColumn: "display_name",
    },
  }
  const oneColumn = [{ name: "id", type: "LONG" }]
  vi.spyOn(questClient, "validateQuery").mockResolvedValue({
    query: stale.source.query,
    columns: oneColumn,
    timestamp: -1,
  })
  vi.spyOn(questClient, "queryRaw").mockImplementation((() => ({
    promise: Promise.resolve({
      type: "dql",
      columns: oneColumn,
      dataset: [[1]],
      count: 1,
    }),
    queryId: "stale-label",
  })) as unknown as typeof questClient.queryRaw)
  const { rerender } = renderComponent(form({ variable: stale, onChange }))

  // When the user previews the query
  await run()

  // Then the missing label column is named in the control and in a warning notice
  const trigger = await screen.findByRole("button", {
    name: "label-column: display_name (not in results)",
  })
  expect(trigger).toBeVisible()
  expect(screen.getByRole("status")).toHaveTextContent(
    /Label column display_name is not in the query results/,
  )

  // And the user can switch to (none) to clear the stale column
  await user.click(trigger)
  expect(
    screen.getByRole("menuitemradio", {
      name: "display_name (not in results)",
    }),
  ).toHaveAttribute("aria-checked", "true")
  await user.click(screen.getByRole("menuitemradio", { name: "(none)" }))
  expect(onChange).toHaveBeenLastCalledWith({
    ...stale,
    source: { ...stale.source, labelColumn: undefined },
  })
  rerender(
    form({
      variable: {
        ...stale,
        source: { ...stale.source, labelColumn: undefined },
      },
      onChange,
    }),
  )
  expect(
    screen.getByRole("button", { name: "label-column: (none)" }),
  ).toBeVisible()
  expect(
    screen.queryByText(/Label column display_name is not in the query results/),
  ).toBeNull()
})

it("stops an in-flight preview query and ignores its late response", async () => {
  // Given a slow preview query that resolves after being stopped
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  const pending = Promise.withResolvers<{
    type: "dql"
    columns: typeof columns
    dataset: string[][]
    count: number
  }>()
  vi.spyOn(questClient, "validateQuery").mockResolvedValue({
    query: city.source.query,
    columns,
    timestamp: -1,
  })
  vi.spyOn(questClient, "queryRaw").mockImplementation((() => ({
    promise: pending.promise,
    queryId: "slow-preview",
  })) as unknown as typeof questClient.queryRaw)
  const abort = vi
    .spyOn(questClient, "abort")
    .mockImplementation(() => undefined)
  renderComponent(form())

  // When the user runs the query and clicks Stop before it settles
  await run()
  const stop = screen.getByRole("button", { name: "Stop" })
  expect(stop).toBeEnabled()
  expect(screen.queryByRole("button", { name: "Run query" })).toBeNull()
  fireEvent.click(stop)

  // Then the request is aborted, Run query returns, and a late answer is dropped
  expect(abort).toHaveBeenCalledWith("slow-preview")
  expect(screen.getByRole("button", { name: "Run query" })).toBeEnabled()
  await act(async () => {
    pending.resolve({ type: "dql", columns, dataset: [["Paris"]], count: 1 })
    await pending.promise
  })
  await normalize()
  expect(screen.queryByText("Paris")).toBeNull()
})

it("hides preview chips and reports an error when the regex filter does not compile", async () => {
  // Given a query preview with 3 fetched rows
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  vi.spyOn(questClient, "validateQuery").mockResolvedValue({
    query: city.source.query,
    columns,
    timestamp: -1,
  })
  vi.spyOn(questClient, "queryRaw").mockImplementation((() => ({
    promise: Promise.resolve({
      type: "dql",
      columns,
      dataset: [["EURUSD"], ["GBPUSD"], ["USDJPY"]],
      count: 3,
    }),
    queryId: "regex-preview",
  })) as unknown as typeof questClient.queryRaw)
  const { rerender } = renderComponent(form())
  await run()
  await normalize()
  expect(screen.getByText("3 values")).toBeVisible()
  expect(screen.getByText("EURUSD")).toBeVisible()

  // When the user types an uncompilable regex and waits past the debounce
  rerender(
    form({
      variable: { ...city, source: { ...city.source, regex: "^(EUR|GBP" } },
    }),
  )
  expect(screen.getByText("Filtering values...")).toBeVisible()
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200)
  })

  // Then unfiltered chips and count are hidden and the regex error notice renders
  expect(screen.queryByText("Filtering values...")).toBeNull()
  expect(screen.queryByText("3 values")).toBeNull()
  expect(screen.queryByText("EURUSD")).toBeNull()
  expect(screen.queryByText("GBPUSD")).toBeNull()
  expect(screen.queryByText("USDJPY")).toBeNull()
  const alert = screen.getByRole("alert")
  expect(alert).toHaveAttribute("data-hook", "variable-regex-error")
  expect(alert).toHaveTextContent("The regex does not compile.")

  // And clearing the regex restores the unfiltered preview
  rerender(form())
  await normalize()
  expect(screen.queryByRole("alert")).toBeNull()
  expect(screen.getByText("3 values")).toBeVisible()
  expect(screen.getByText("EURUSD")).toBeVisible()
})

it("registers upstream and time-range variables for @ completion and disposes on unmount", async () => {
  // Given a QueryListForm with a time range and upstream variables above it
  const query = "SELECT symbol FROM fx_trades WHERE venue = @"
  const upstream: NotebookVariable[] = [
    {
      kind: "expression",
      name: "venue",
      value: "'LSE'",
      description: "Trading venue",
    },
    { kind: "text", name: "empty", value: "" },
  ]
  const upstreamEntries = [{ name: "venue", value: "'LSE'" }]
  sqlEditor.model = null
  const { rerender, unmount } = renderComponent(
    form({
      variable: { ...city, source: { type: "query", query } },
      entriesAbove: upstreamEntries,
      variablesAbove: upstream,
      timeRange,
    }),
  )
  await waitFor(() => expect(sqlEditor.model).not.toBeNull())
  const model = sqlEditor.model!
  const provider = createSchemaCompletionProvider([], {})
  const complete = () => {
    const result = provider.provideCompletionItems(
      model,
      { lineNumber: 1, column: query.length + 1 } as Position,
      {} as languages.CompletionContext,
      {} as CancellationToken,
    ) as languages.CompletionList | null
    return (result?.suggestions ?? []).map((item) =>
      typeof item.label === "string"
        ? { label: item.label, detail: undefined, description: undefined }
        : {
            label: item.label.label,
            detail: item.label.detail?.trim(),
            description: item.label.description,
          },
    )
  }

  // When requesting @ completions inside the Query editor
  // Then time-range built-ins and upstream variables are offered
  expect(complete()).toEqual([
    { label: "@timeTo", detail: "now()", description: "Time range" },
    {
      label: "@timeFrom",
      detail: "dateadd('h', -1, @timeTo)",
      description: "Time range",
    },
    {
      label: "@timeFilter",
      detail: "interval(@timeFrom, @timeTo)",
      description: "Time range",
    },
    { label: "@venue", detail: "'LSE'", description: "Trading venue" },
    { label: "@empty", detail: "no value", description: undefined },
  ])

  // When upstream variables and time range change on rerender
  rerender(
    form({
      variable: { ...city, source: { type: "query", query } },
      entriesAbove: [{ name: "desk", value: "'FX'" }],
      variablesAbove: [{ kind: "expression", name: "desk", value: "'FX'" }],
      timeRange: undefined,
    }),
  )

  // Then completions reflect the updated upstream context without stale entries
  expect(complete()).toEqual([
    { label: "@desk", detail: "'FX'", description: undefined },
  ])

  // When the form unmounts
  unmount()

  // Then the model registration is disposed so @ returns no variable completions
  expect(complete()).toEqual([])
})

it("keeps Label column visible and clearable when the query is edited before re-running", async () => {
  // Given a saved 2-column query list with a labelColumn and matching cached options
  const user = userEvent.setup()
  const onChange = vi.fn()
  const twoColumn: QueryListVariable = {
    ...createListVariable("sym"),
    source: {
      type: "query",
      query: "SELECT sym, name FROM instruments",
      labelColumn: "name",
    },
  }
  const savedOptions = {
    status: "ready" as const,
    options: [{ value: "'AAPL'", label: "Apple" }],
    columns: ["sym", "name"],
    truncated: false,
    warnings: [],
    context: variableOptionsContext(twoColumn, []),
  }
  const { rerender } = renderComponent(
    form({
      variable: twoColumn,
      entriesAbove: [],
      variablesAbove: [],
      savedOptions,
      onChange,
    }),
  )
  await act(async () => {})
  expect(screen.getByText("Apple")).toBeVisible()
  expect(
    screen.getByRole("button", { name: "label-column: name" }),
  ).toBeVisible()

  // When the user edits the SQL to a 1-column query without re-running it
  const oneColumnQuery: QueryListVariable = {
    ...twoColumn,
    source: { ...twoColumn.source, query: "SELECT sym FROM instruments" },
  }
  rerender(
    form({
      variable: oneColumnQuery,
      entriesAbove: [],
      variablesAbove: [],
      savedOptions,
      onChange,
    }),
  )

  // Then stale preview chips disappear, no premature missing-column warning appears,
  // and Label column stays visible with (none) and the saved labelColumn
  expect(screen.queryByText("Apple")).toBeNull()
  expect(screen.queryByText(/is not in the query results/)).toBeNull()
  const trigger = screen.getByRole("button", { name: "label-column: name" })
  expect(trigger).toBeVisible()

  await user.click(trigger)
  expect(screen.getByRole("menuitemradio", { name: "(none)" })).toBeVisible()
  expect(screen.getByRole("menuitemradio", { name: "name" })).toHaveAttribute(
    "aria-checked",
    "true",
  )
  expect(screen.queryByRole("menuitemradio", { name: "sym" })).toBeNull()

  // And picking (none) clears the stale labelColumn and hides the field cleanly
  await user.click(screen.getByRole("menuitemradio", { name: "(none)" }))
  expect(onChange).toHaveBeenLastCalledWith({
    ...oneColumnQuery,
    source: { ...oneColumnQuery.source, labelColumn: undefined },
  })
  rerender(
    form({
      variable: {
        ...oneColumnQuery,
        source: { ...oneColumnQuery.source, labelColumn: undefined },
      },
      entriesAbove: [],
      variablesAbove: [],
      savedOptions,
      onChange,
    }),
  )
  expect(screen.queryByText("Label column")).toBeNull()
})
