import { describe, expect, it } from "vitest"
import type { ListVariable, NotebookVariable } from "../../../../store/notebook"
import {
  heldValues,
  holdsOnly,
  withClickedValue,
  withCreatedVariables,
} from "./variableSelection"

const list = (patch: Partial<ListVariable> = {}): ListVariable => ({
  name: "symbol",
  kind: "list",
  label: "Symbol",
  source: { type: "query", query: "select distinct symbol from trades" },
  sort: "none",
  multi: false,
  includeAll: true,
  all: { mode: "list" },
  selected: "all",
  ...patch,
})
const options = [
  { value: "'BTC'", label: "Bitcoin" },
  { value: "'ETH'", label: "Ether" },
]
const [btc, eth] = options

describe("a clicked value", () => {
  it.each<[string, ListVariable["selected"], boolean]>([
    ["All", "all", false],
    ["another value", [eth], false],
    ["several values", [btc, eth], true],
  ])(
    "replaces a list's selection of %s and keeps its definition",
    (_, selected, multi) => {
      // Given a list variable whose values were loaded
      const variable = list({ selected, multi })

      // When a click picks one of them
      const next = withClickedValue(variable, "'BTC'", options)

      // Then only that value is selected, under its label
      expect(next).toEqual({ ...variable, selected: [btc] })
    },
  )

  it("selects a value the list did not load, labelled by itself", () => {
    expect(withClickedValue(list(), "'SOL'", options)).toEqual(
      list({ selected: [{ value: "'SOL'", label: "'SOL'" }] }),
    )
  })

  it.each<[string, NotebookVariable, string]>([
    ["a list", list({ selected: [btc] }), "'BTC'"],
    ["an expression", { name: "x", kind: "expression", value: "1" }, "1"],
    [
      "a text",
      { name: "x", kind: "text", value: "a", valueAuthored: true },
      "a",
    ],
  ])("leaves %s that already holds only it as it is", (_, variable, value) => {
    expect(holdsOnly(variable, value)).toBe(true)
    expect(withClickedValue(variable, value, options)).toBe(variable)
  })

  it("is not marked as written by the user", () => {
    // Given a value the user typed
    const typed: NotebookVariable = {
      name: "x",
      kind: "expression",
      value: "1",
      valueAuthored: true,
    }

    // When a click replaces it with a value from query results, then an agent
    // without Read may no longer see it
    expect(withClickedValue(typed, "2", [])).toEqual({
      name: "x",
      kind: "expression",
      value: "2",
    })
  })
})

it("holds no value for All, which is no one value", () => {
  expect(heldValues(list())).toEqual([])
  expect(heldValues(list({ selected: options }))).toEqual(["'BTC'", "'ETH'"])
})

it("declares a drawer's new variables, not those the notebook or the globals have", () => {
  const variables = [list()]
  const globals: NotebookVariable[] = [
    { name: "Venue", kind: "expression", value: "'X'" },
  ]
  expect(
    withCreatedVariables(variables, globals, [
      { name: "SYMBOL", value: "'a'" },
      { name: "venue", value: "'b'" },
      { name: "side", value: "'buy'" },
    ]),
  ).toEqual([
    ...variables,
    { name: "side", kind: "expression", value: "'buy'", valueAuthored: true },
  ])
})
