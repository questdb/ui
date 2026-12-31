import { describe, expect, it } from "vitest"
import { buildDeclareEntries, expressions } from "../../../../test/variables"
import type { ListVariable, NotebookVariable } from "../../../../store/notebook"
import { variablesParameterFor } from "../declareUtils"
import { withCellTime } from "./cellTime"
import {
  appendDeclaration,
  listValueProblem,
  renameReference,
  variableToDeclareEntry,
  type Declaration,
} from "./declareEntries"

const customList = (overrides: Partial<ListVariable>): ListVariable => ({
  name: "symbol",
  kind: "list",
  source: { type: "custom", entries: "'EURUSD', 'GBPUSD', 'O''Hara'" },
  sort: "none",
  multi: true,
  includeAll: true,
  all: { mode: "list" },
  selected: "all",
  ...overrides,
})

const queryList = (overrides: Partial<ListVariable>): ListVariable =>
  customList({
    name: "id",
    source: { type: "query", query: "SELECT id FROM t" },
    ...overrides,
  })

const entry = (variable: NotebookVariable) =>
  variableToDeclareEntry(variable, {})

describe("variableToDeclareEntry", () => {
  it("passes an expression through and omits an empty one", () => {
    expect(
      entry({
        name: "from",
        kind: "expression",
        value: "dateadd('d', -7, now())",
      }),
    ).toEqual({ name: "from", value: "dateadd('d', -7, now())" })
    expect(entry({ name: "from", kind: "expression", value: "  " })).toBeNull()
  })

  it("inserts a text value exactly as written and omits an empty one", () => {
    expect(entry({ name: "who", kind: "text", value: "'O''Hara'" })).toEqual({
      name: "who",
      value: "'O''Hara'",
    })
    expect(entry({ name: "iv", kind: "text", value: "5m" })).toEqual({
      name: "iv",
      value: "5m",
    })
    expect(entry({ name: "iv", kind: "text", value: "  " })).toBeNull()
  })

  it("renders a single selection as a scalar", () => {
    // Given
    const variable = customList({
      selected: [{ value: "'EURUSD'", label: "EURUSD" }],
    })

    // When / Then
    expect(entry(variable)).toEqual({ name: "symbol", value: "'EURUSD'" })
  })

  it("renders several selections as a bracket list", () => {
    // Given
    const variable = customList({
      selected: [
        { value: "'EURUSD'", label: "EURUSD" },
        { value: "'O''Hara'", label: "O'Hara" },
      ],
    })

    // When / Then
    expect(entry(variable)).toEqual({
      name: "symbol",
      value: "('EURUSD', 'O''Hara')",
    })
  })

  it.each(["none", "alphaDesc"] as const)(
    "renders All as the full custom option list, in one order for the sort %s",
    (sort) => {
      const source = { type: "custom", entries: "'O''Hara', 'EURUSD'" } as const
      expect(entry(customList({ source, sort, selected: "all" }))).toEqual({
        name: "symbol",
        value: "('EURUSD', 'O''Hara')",
      })
    },
  )

  it("renders All as the custom value exactly as written", () => {
    expect(
      entry(
        customList({ selected: "all", all: { mode: "custom", value: "'.*'" } }),
      ),
    ).toEqual({ name: "symbol", value: "'.*'" })
    expect(
      entry(
        customList({ selected: "all", all: { mode: "custom", value: " " } }),
      ),
    ).toBeNull()
  })

  it("omits a list with nothing selected", () => {
    expect(entry(customList({ selected: [] }))).toBeNull()
  })

  it("omits a query list whose options are not loaded", () => {
    expect(entry(queryList({ selected: "all" }))).toBeNull()
    expect(
      entry(queryList({ name: "constructor", selected: "all" })),
    ).toBeNull()
  })

  it("renders a query list from its loaded literals exactly as fetched", () => {
    // Given
    const variable = queryList({ selected: "all" })
    const listOptions = {
      id: {
        options: [
          { value: "'EURUSD'", label: "EURUSD" },
          { value: "42", label: "42" },
        ],
      },
    }

    // When
    const declared = variableToDeclareEntry(variable, listOptions)

    // Then
    expect(declared).toEqual({ name: "id", value: "('EURUSD', 42)" })
  })
})

describe("listValueProblem", () => {
  const select = { message: "Select at least one value.", waits: true }
  const add = { message: "Add at least one value.", waits: false }
  const returnedNo = (missing: string) => ({
    message: `The query returned no ${missing}. Cells that use @id fail until it has values.`,
    waits: true,
  })
  const query = "SELECT id FROM t"
  const typed = (entries: string) => ({ type: "custom" as const, entries })

  it.each([
    [{ type: "query" as const, query }, ["42"], select, null],
    [
      { type: "query" as const, query },
      [],
      returnedNo("values"),
      returnedNo("values"),
    ],
    [
      { type: "query" as const, query, regex: "^EUR" },
      [],
      returnedNo("values that match the regex filter"),
      returnedNo("values that match the regex filter"),
    ],
    [typed("1, 2"), [], select, null],
    [typed(","), [], add, add],
  ])(
    "names what the user can do about %j with the values %j",
    (source, values, nothingSelected, all) => {
      // Given
      const options = values.map((value) => ({ value, label: value }))
      const problemWith = (selected: ListVariable["selected"]) =>
        listValueProblem(queryList({ source, selected }), { id: { options } })

      // When / Then
      expect(problemWith([])).toEqual(nothingSelected)
      expect(problemWith("all")).toEqual(all)
    },
  )
})

describe("buildDeclareEntries", () => {
  it("puts the time built-ins before user variables and skips omitted ones", () => {
    // Given
    const settings = {
      timeRange: { from: "now-1h", to: "now" },
      variables: [
        { name: "side", kind: "text" as const, value: "'BUY'" },
        customList({ selected: [] }),
      ],
    }

    // When
    const names = buildDeclareEntries(settings).map((e) => e.name)

    // Then
    expect(names).toEqual(["timeTo", "timeFrom", "timeFilter", "side"])
  })

  it("returns nothing without a time range or variables", () => {
    expect(buildDeclareEntries({})).toEqual([])
  })

  it("hides an unreferenced shadowed global and keeps the notebook declaration in displayed order", () => {
    // Given
    const globalEntries = [
      { name: "side", value: "'SELL'" },
      { name: "venue", value: "'LSE'" },
    ]
    const settings = {
      timeRange: { from: "now-1h", to: "now" },
      variables: [{ name: "side", kind: "text" as const, value: "'BUY'" }],
    }

    // When
    const entries = buildDeclareEntries(settings, {}, globalEntries)

    // Then
    expect(entries.map((e) => e.name)).toEqual([
      "timeTo",
      "timeFrom",
      "timeFilter",
      "venue",
      "side",
    ])
    expect(
      entries.filter((e) => e.name === "side").map((e) => e.value),
    ).toEqual(["'BUY'"])
  })

  it("keeps dependencies in their displayed order without moving local declarations", () => {
    // Given
    const globals = [
      { name: "a", value: "5" },
      { name: "b", value: "@a + 5" },
    ]
    const variables = [
      { name: "c", kind: "expression" as const, value: "@b + 10" },
      { name: "d", kind: "expression" as const, value: "@c + 10" },
    ]

    // When
    const entries = buildDeclareEntries({ variables }, {}, globals)

    // Then
    expect(entries).toEqual([
      { name: "a", value: "5" },
      { name: "b", value: "@a + 5" },
      { name: "c", value: "@b + 10" },
      { name: "d", value: "@c + 10" },
    ])
  })
})

describe("shadowed declarations", () => {
  const hour = { from: "now-1h", to: "now" }
  const globals = expressions({ a: "'GLOBAL'", b: "@a" })
  const globalEntries = buildDeclareEntries({ variables: globals })
  const appendLocal = (
    variable: NotebookVariable,
    sentTo: "all" | "named" | "none",
    listOptions = {},
    prefix: Declaration[] = globalEntries,
  ): Declaration[] => {
    const entries = [...prefix]
    appendDeclaration(entries, variable, listOptions, sentTo, [variable.name])
    return entries
  }

  it.each<{
    name: string
    sql: string
    entries: Declaration[]
    expected: string
  }>([
    {
      name: "cell-time-completed shadowing local in a no-range notebook",
      sql: "SELECT * FROM my_view WHERE ts IN @timeFilter",
      entries: withCellTime(
        {
          timeRange: undefined,
          globals,
          globalEntries,
          variables: expressions({ A: "@timeFrom" }),
          entries: buildDeclareEntries(
            { variables: expressions({ A: "@timeFrom" }) },
            {},
            globalEntries,
            { A: "needs time range" },
          ),
        },
        { timeRange: hour },
      ),
      expected:
        "@timeTo := now()\n, @timeFrom := dateadd('h', -1, @timeTo)\n, @timeFilter := interval(@timeFrom, @timeTo)\n, @__global_a := 'GLOBAL'\n, @b := @__global_a",
    },
    {
      name: "refused shadowing local",
      sql: "SELECT * FROM my_view",
      entries: appendLocal(
        { name: "A", kind: "expression", value: "nope(1)" },
        "named",
      ),
      expected: "@__global_a := 'GLOBAL'\n, @b := @__global_a",
    },
    {
      name: "over-budget shadowing local",
      sql: "SELECT * FROM my_view",
      entries: appendLocal(
        { name: "a", kind: "text", value: `'${"x".repeat(8500)}'` },
        "all",
      ),
      expected: "@__global_a := 'GLOBAL'\n, @b := @__global_a",
    },
    {
      name: "DECLARE OVERRIDABLE statement with valid shadowing local",
      sql: "DECLARE OVERRIDABLE @a := 'DEFAULT' SELECT @a, @b",
      entries: appendLocal(
        { name: "a", kind: "expression", value: "'LOCAL'" },
        "all",
      ),
      expected: "@__global_a := 'GLOBAL'\n, @b := @__global_a",
    },
    {
      name: "notebook-range time-dependent shadowing local on a view",
      sql: "SELECT * FROM my_view",
      entries: buildDeclareEntries(
        { timeRange: hour, variables: expressions({ a: "@timeFrom" }) },
        {},
        globalEntries,
      ),
      expected: "@__global_a := 'GLOBAL'\n, @b := @__global_a",
    },
    {
      name: "query-backed shadowing local list in a cell-range notebook",
      sql: "DECLARE OVERRIDABLE @a := 'DEFAULT' SELECT @a, @b",
      entries: withCellTime(
        {
          timeRange: undefined,
          globals,
          globalEntries,
          variables: [queryList({ name: "a", selected: "all" })],
          entries: [
            { name: "__global_a", value: "'GLOBAL'", privateInput: true },
            { name: "b", value: "@__global_a" },
            { name: "a", value: "('L1', 'L2')" },
          ],
        },
        { timeRange: hour },
      ),
      expected: "@__global_a := 'GLOBAL'\n, @b := @__global_a",
    },
    {
      name: "raw duplicate entries passed directly to variablesParameterFor",
      sql: "DECLARE OVERRIDABLE @a := 'DEFAULT' SELECT @a, @b",
      entries: [
        { name: "a", value: "'GLOBAL'" },
        { name: "b", value: "@a" },
        { name: "a", value: "'LOCAL'" },
      ],
      expected: "@__global_a := 'GLOBAL'\n, @b := @__global_a",
    },
  ])(
    "hides a shadowed global behind a private alias when local is omitted ($name)",
    ({ sql, entries, expected }) => {
      // Given a dependent global and a shadowing local that the request omits
      // When building the variables parameter for the statement
      const parameter = variablesParameterFor(sql, entries)?.text

      // Then the dependent global reads a private alias and @a is not leaked
      expect(parameter).toBe(expected)
    },
  )
})

describe("renameReference", () => {
  it.each([
    {
      case: "keeps a local declaration and its shadowed body intact",
      sql: "DECLARE @y := @x, @x := 99 SELECT @y, @x",
      expected: "DECLARE @y := @x_2, @x := 99 SELECT @y, @x",
    },
    {
      case: "renames only the outer RHS reference in a self-shadowing DECLARE",
      sql: "DECLARE @x := (@x, 'ETH') SELECT sym FROM trades WHERE sym IN @x",
      expected:
        "DECLARE @x := (@x_2, 'ETH') SELECT sym FROM trades WHERE sym IN @x",
    },
    {
      case: "skips a subquery-scoped local DECLARE",
      sql: "SELECT @x, (DECLARE @x := 1 SELECT @x) FROM t",
      expected: "SELECT @x_2, (DECLARE @x := 1 SELECT @x) FROM t",
    },
  ])("$case", ({ sql, expected }) => {
    // Given SQL with both outer and locally declared occurrences of @x
    // When outer @x is renamed to @x_2
    const renamed = renameReference(sql, "x", "x_2")

    // Then only unshadowed outer references change
    expect(renamed).toBe(expected)
  })
})
