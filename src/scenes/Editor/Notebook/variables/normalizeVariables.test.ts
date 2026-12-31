import { describe, expect, it } from "vitest"
import type {
  ExpressionVariable,
  NotebookVariable,
} from "../../../../store/notebook"
import {
  normalizeVariableList,
  normalizeVariables,
  withNormalizedVariables,
} from "./normalizeVariables"

describe("normalizeVariables", () => {
  it("reads legacy {name, value} rows as expression variables", () => {
    // Given
    const persisted = [{ name: "from", value: "dateadd('d', -7, now())" }]

    // When
    const variables = normalizeVariables(persisted)

    // Then
    expect(variables).toStrictEqual([
      {
        name: "from",
        kind: "expression",
        value: "dateadd('d', -7, now())",
      },
    ])
    expect("label" in variables[0]).toBe(false)
    expect("description" in variables[0]).toBe(false)
  })

  it("drops unused labels from expression variables and omits empty optional keys", () => {
    // Given persisted expression, text, and list variables with labels and empty optional fields
    const persisted = [
      {
        name: "fixed",
        kind: "expression",
        value: "1",
        label: "Hidden",
        description: "Constant",
      },
      {
        name: "box",
        kind: "text",
        value: "'x'",
        label: "Box",
        description: "",
      },
      {
        name: "emptyBox",
        kind: "text",
        value: "'y'",
        label: "",
      },
      {
        name: "list",
        kind: "list",
        source: { type: "custom", entries: "1" },
        label: "Choices",
      },
    ]

    // When normalizing
    const [fixed, box, emptyBox, list] = normalizeVariables(persisted)

    // Then expression drops label while keeping description, text and list keep labels, and empty keys are omitted
    expect(fixed).toStrictEqual({
      name: "fixed",
      kind: "expression",
      description: "Constant",
      value: "1",
    })
    expect("label" in fixed).toBe(false)
    expect(box).toStrictEqual({
      name: "box",
      kind: "text",
      label: "Box",
      value: "'x'",
    })
    expect("description" in box).toBe(false)
    expect(emptyBox).toStrictEqual({
      name: "emptyBox",
      kind: "text",
      value: "'y'",
    })
    expect("label" in emptyBox).toBe(false)
    expect("description" in emptyBox).toBe(false)
    expect(list.label).toBe("Choices")
    expect("description" in list).toBe(false)
  })

  it("reads the legacy name-to-value map", () => {
    // Given
    const persisted = { side: "'BUY'", limit: "10" }

    // When
    const names = normalizeVariables(persisted).map(
      (v) => `${v.name}:${v.kind}`,
    )

    // Then
    expect(names).toEqual(["side:expression", "limit:expression"])
  })

  it("fills list defaults and keeps the selection when All is allowed", () => {
    // Given
    const persisted = [
      {
        name: "symbol",
        kind: "list",
        source: { type: "custom", entries: "a, b" },
        includeAll: true,
      },
    ]

    // When
    const [variable] = normalizeVariables(persisted)

    // Then
    expect(variable).toMatchObject({
      kind: "list",
      source: { type: "custom", entries: "a, b" },
      sort: "none",
      multi: false,
      includeAll: true,
      all: { mode: "list" },
      selected: "all",
    })
  })

  it("drops an All selection when All is not allowed", () => {
    // Given
    const persisted = [
      {
        name: "symbol",
        kind: "list",
        source: { type: "query", query: "SELECT DISTINCT symbol FROM trades" },
        selected: "all",
      },
    ]

    // When
    const [variable] = normalizeVariables(persisted)

    // Then
    expect(variable).toMatchObject({
      source: { type: "query" },
      selected: [],
    })
  })

  it("drops rows with an unknown kind or a missing source", () => {
    // Given
    const persisted = [
      { name: "a", kind: "interval", value: "5m" },
      { name: "b", kind: "list" },
      { name: "c", kind: "text", value: "x" },
    ]

    // When
    const names = normalizeVariables(persisted).map((v) => v.name)

    // Then
    expect(names).toEqual(["c"])
  })
})

describe("a name that a file defines more than once", () => {
  // As in the file: "@name := value", or "@name in query" for a list.
  const read = (line: string) => {
    const [, name, kind, value] = /^@(\S+) (:=|in) ([^]*)$/.exec(line)!
    return kind === "in"
      ? { name, kind: "list", source: { type: "query", query: value } }
      : { name, kind: "expression", value }
  }
  const write = (variable: NotebookVariable) =>
    variable.kind === "list" && variable.source.type === "query"
      ? `@${variable.name} in ${variable.source.query}`
      : `@${variable.name} := ${(variable as ExpressionVariable).value}`

  it.each<{ has: string; file: string[]; unique: string[] }>([
    {
      has: "two of a name",
      file: ["@x := 1", "@y := 5", "@x := 2"],
      unique: ["@x_2 := 1", "@y := 5", "@x := 2"],
    },
    {
      has: "three of a name, with one that reads each",
      file: ["@x := 1", "@a := @x", "@x := 2", "@b := @x", "@x := 3"],
      unique: ["@x_2 := 1", "@a := @x_2", "@x_3 := 2", "@b := @x_3", "@x := 3"],
    },
    {
      has: "names that differ in case",
      file: ["@Sym := 1", "@a := @SYM + @sym", "@sym := 2", "@b := @Sym"],
      unique: [
        "@Sym_2 := 1",
        "@a := @Sym_2 + @Sym_2",
        "@sym := 2",
        "@b := @Sym",
      ],
    },
    {
      has: "one that reads the one before",
      file: ["@x := 1", "@x := @x + 1", "@x := f(@x)"],
      unique: ["@x_2 := 1", "@x_3 := @x_2 + 1", "@x := f(@x_3)"],
    },
    {
      has: "what reads a shared one above both",
      file: ["@a := @x", "@x := 1", "@x := 2", "@b := @x"],
      unique: ["@a := @x", "@x_2 := 1", "@x := 2", "@b := @x"],
    },
    {
      has: "the free names too",
      file: ["@x := 1", "@X_2 := 7", "@a := @x + @x_2", "@x := 2", "@x_3 := 8"],
      unique: [
        "@x_4 := 1",
        "@X_2 := 7",
        "@a := @x_4 + @x_2",
        "@x := 2",
        "@x_3 := 8",
      ],
    },
    {
      has: "a list between two, and one among them",
      file: [
        "@x in SELECT v FROM t",
        "@l in SELECT '@x', v FROM t -- @x\n WHERE v IN @x",
        "@x := 2",
      ],
      unique: [
        "@x_2 in SELECT v FROM t",
        "@l in SELECT '@x', v FROM t -- @x\n WHERE v IN @x_2",
        "@x := 2",
      ],
    },
    {
      has: "two names twice, one across the other",
      file: ["@x := 1", "@y := @x", "@x := @y", "@y := @x"],
      unique: ["@x_2 := 1", "@y_2 := @x_2", "@x := @y_2", "@y := @x"],
    },
    {
      has: "a local DECLARE that collides with the generated name",
      file: ["@x := 1", "@l in DECLARE @x_2 := 99 SELECT @x, @x_2", "@x := 2"],
      unique: [
        "@x_3 := 1",
        "@l in DECLARE @x_2 := 99 SELECT @x_3, @x_2",
        "@x := 2",
      ],
    },
    {
      has: "a local DECLARE that shadows the duplicated name after reading it",
      file: [
        "@x := 'BTC'",
        "@l in DECLARE @y := @x, @x := 'ETH' SELECT @y, @x",
        "@x := 'SOL'",
      ],
      unique: [
        "@x_2 := 'BTC'",
        "@l in DECLARE @y := @x_2, @x := 'ETH' SELECT @y, @x",
        "@x := 'SOL'",
      ],
    },
    {
      has: "a self-shadowing local DECLARE reading the duplicated name on its RHS",
      file: [
        "@x := 'BTC'",
        "@l in DECLARE @x := (@x, 'ETH') SELECT sym FROM trades WHERE sym IN @x",
        "@x := 'SOL'",
      ],
      unique: [
        "@x_2 := 'BTC'",
        "@l in DECLARE @x := (@x_2, 'ETH') SELECT sym FROM trades WHERE sym IN @x",
        "@x := 'SOL'",
      ],
    },
  ])("$has", ({ file, unique }) => {
    // When such a file is read, or a notebook that was stored like that
    const variables = normalizeVariables(file.map(read))
    const viewOf = (list: unknown[]) => ({
      cells: [],
      settings: { variables: list as NotebookVariable[] },
    })
    const stored = withNormalizedVariables(viewOf(file.map(read)))

    // Then the last one has the name, and each reads what it read before
    expect(variables.map(write)).toEqual(unique)
    expect(stored.settings!.variables!.map(write)).toEqual(unique)

    // And once that is stored, it stays as it is
    const view = viewOf(variables)
    expect(withNormalizedVariables(view)).toBe(view)
  })

  it("gives the free name to each choice of a list that reads it", () => {
    // Given a list between two of a name
    const choices = {
      name: "l",
      kind: "list",
      source: { type: "custom", entries: "@x as 'Low', 4" },
      multi: true,
      includeAll: true,
      all: { mode: "custom", value: "(@x, 5)" },
      selected: [{ value: "@x", label: "Low" }],
    }

    // When it is read
    const [, list] = normalizeVariables([
      { name: "x", value: "1" },
      choices,
      { name: "x", value: "2" },
    ])

    // Then its values, its All and its picks read the first one
    expect(list).toMatchObject({
      source: { entries: "@x_2 as 'Low', 4" },
      all: { value: "(@x_2, 5)" },
      selected: [{ value: "@x_2", label: "Low" }],
    })
  })
})

describe("normalizeVariableList", () => {
  it("returns the readable variables and names the dropped entries", () => {
    // When
    const result = normalizeVariableList([
      { name: "venue", kind: "text", value: "'LSE'" },
      { name: "broken", kind: "list", source: {} },
      { kind: "text", value: "x" },
    ])

    // Then
    expect(result.variables.map((v) => v.name)).toEqual(["venue"])
    expect(result.dropped).toEqual(["broken", "unnamed"])
  })
})
