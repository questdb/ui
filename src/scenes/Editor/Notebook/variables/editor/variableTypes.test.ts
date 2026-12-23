import { expect, it } from "vitest"
import type { NotebookVariable } from "../../../../../store/notebook"
import { withVariableType } from "./variableTypes"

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
