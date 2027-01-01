import { describe, expect, it } from "vitest"
import type { NotebookVariable } from "../../../../store/notebook"
import { queryPrecheck, variablePrecheck } from "./queryChecks"
import { createListVariable } from "./variableDrafts"

const context = { declaredAbove: ["exchange"], hasTimeRange: true }

describe("queryPrecheck", () => {
  it("accepts a single SELECT that references declared and time variables", () => {
    expect(
      queryPrecheck(
        "SELECT symbol FROM t WHERE exchange IN @exchange AND ts IN @timeFilter",
        context,
      ),
    ).toBeNull()
  })

  it("rejects an empty query and an undeclared reference", () => {
    expect(queryPrecheck("  ", context)).toContain("Write the query")
    expect(
      queryPrecheck("SELECT x FROM t WHERE x = @missing", context),
    ).toContain("@missing is not declared")
  })

  it("says a variable defined above has no value rather than calling it undeclared", () => {
    expect(
      queryPrecheck("SELECT x FROM t WHERE s IN @sym", {
        declaredAbove: [],
        definedAbove: ["sym"],
        hasTimeRange: true,
      }),
    ).toBe("@sym has no value yet. Give it a value first.")
  })

  it("asks for a time range when a time variable is used without one", () => {
    expect(
      queryPrecheck("SELECT x FROM t WHERE ts IN @timeFilter", {
        declaredAbove: [],
        hasTimeRange: false,
      }),
    ).toBe("Set a time range first.")
  })
})

describe("variablePrecheck", () => {
  it("checks retained picks separately from the option query's local names", () => {
    // Given
    const list: NotebookVariable = {
      ...createListVariable("venues"),
      source: {
        type: "query",
        query: "DECLARE @retained := 'NYSE' SELECT @retained",
      },
      selected: [{ value: "@retained", label: "LSE" }],
    }

    // When
    const problem = variablePrecheck(list, {
      ...context,
      definedAbove: ["retained"],
    })

    // Then
    expect(problem).toEqual({
      message: "@retained has no value yet. Give it a value first.",
      waits: true,
    })
  })

  it("rejects an expression that references a variable declared below it", () => {
    // Given
    const variable: NotebookVariable = {
      name: "pair",
      kind: "expression",
      value: "@base || '-' || @quote",
    }

    // When / Then
    expect(
      variablePrecheck(variable, {
        declaredAbove: ["base"],
        hasTimeRange: false,
      }),
    ).toEqual({
      message: expect.stringContaining("@quote is not declared") as string,
      waits: false,
    })
    expect(
      variablePrecheck(variable, {
        declaredAbove: ["base", "quote"],
        hasTimeRange: false,
      }),
    ).toBeNull()
  })
})
