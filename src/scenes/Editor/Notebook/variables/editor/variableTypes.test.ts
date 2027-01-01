import { expect, it } from "vitest"
import type {
  ListVariable,
  NotebookVariable,
} from "../../../../../store/notebook"
import {
  createListVariable,
  draftsFromVariables,
  variablesFromDrafts,
} from "../variableDrafts"
import { withListSource, withVariableType } from "./variableTypes"

const symbol: NotebookVariable = {
  name: "symbol",
  label: "Pair",
  description: undefined,
  kind: "expression",
  value: "'BTC'",
  valueAuthored: true,
}

it("keeps the value between Fixed and Textbox, which both insert it as written", () => {
  const text = withVariableType(symbol, "text")
  expect(text).toEqual({ ...symbol, kind: "text" })
  expect(withVariableType(text, "fixed")).toEqual(symbol)
})

it("starts a picker without one", () => {
  expect(withVariableType(symbol, "custom")).toMatchObject({
    name: "symbol",
    label: "Pair",
    kind: "list",
    source: { type: "query", query: "" },
  })
})

const picked: Partial<ListVariable> = {
  selected: [{ value: "'BTC'", label: "BTC" }],
}
it.each<[string, Partial<ListVariable>]>([
  ["", {}],
  [" with a pick", picked],
  [" with a pick of an agent", { ...picked, valueAuthored: true }],
])("keeps a list%s over a look at another source or type", (_, patch) => {
  // Given a saved list with a query
  const list: ListVariable = {
    ...createListVariable("symbol"),
    source: { type: "query", query: "SELECT s FROM t", regex: "^B" },
    multi: true,
    ...patch,
  }
  const [draft] = draftsFromVariables([list], "notebook")
  const stored = (variable: NotebookVariable) =>
    variablesFromDrafts([{ ...draft, variable }], [list])

  // When the user looks at the custom values, or at Fixed
  const custom = withListSource(list, "custom")
  const fixed = withVariableType(list, "fixed")

  // Then the look would be stored without the query, and the way back has it
  expect(stored(custom)).toEqual([
    { ...list, source: { type: "custom", entries: "" } },
  ])
  expect(stored(withListSource(custom, "query"))).toEqual([list])
  expect(stored(fixed)).toEqual([
    { name: "symbol", kind: "expression", value: "", valueAuthored: true },
  ])
  expect(stored(withVariableType(fixed, "custom"))).toEqual([list])
})
