import { describe, expect, it } from "vitest"
import type {
  NotebookCell,
  NotebookVariable,
  NotebookViewState,
} from "../../../../store/notebook"
import { inlineReferencedGlobals, referencedGlobals } from "./inlineGlobals"

const cell = (value: string): NotebookCell => ({
  id: value,
  position: 0,
  value,
})

const text = (name: string, value: string): NotebookVariable => ({
  name,
  kind: "text",
  value,
})

const queryList = (name: string, query: string): NotebookVariable => ({
  name,
  kind: "list",
  source: { type: "query", query },
  sort: "none",
  multi: false,
  includeAll: true,
  all: { mode: "list" },
  selected: "all",
})

const view = (
  cells: NotebookCell[],
  variables: NotebookVariable[] = [],
): NotebookViewState => ({ cells, settings: { variables } })

describe("referencedGlobals", () => {
  it("keeps the globals that cells or local queries reference, in global order", () => {
    // Given
    const globals = [
      text("venue", "'LSE'"),
      text("pair", "'EURUSD'"),
      text("side", "'BUY'"),
    ]
    const notebook = view(
      [cell("SELECT * FROM t WHERE side = @side")],
      [queryList("pairs", "SELECT p FROM t WHERE venue = @venue")],
    )

    // When
    const included = referencedGlobals(notebook, globals)

    // Then
    expect(included.map((v) => v.name)).toEqual(["venue", "side"])
  })

  it("follows a global query that depends on an earlier global", () => {
    // Given
    const globals = [
      text("venue", "'LSE'"),
      queryList("pairs", "SELECT p FROM t WHERE venue = @venue"),
    ]
    const notebook = view([cell("SELECT * FROM t WHERE p IN @pairs")])

    // When
    const included = referencedGlobals(notebook, globals)

    // Then
    expect(included.map((v) => v.name)).toEqual(["venue", "pairs"])
  })

  it.each([
    {
      what: "reads its own variable of the name",
      sql: "SELECT @venue",
      own: [text("Venue", "'NYSE'")],
      wanted: [],
    },
    {
      what: "reads its own variable, not what the hidden one reads",
      sql: "SELECT @pairs",
      own: [text("pairs", "'EURUSD'")],
      wanted: [],
    },
    {
      what: "has a definition above its own variable that reads the name",
      sql: "SELECT @venue",
      own: [text("market", "concat(@venue, '-A')"), text("venue", "'NYSE'")],
      wanted: ["venue"],
    },
    {
      what: "has a variable that reads the global it hides",
      sql: "SELECT @venue",
      own: [text("venue", "concat(@venue, '-A')")],
      wanted: ["venue"],
    },
  ])("means what a run means when a notebook $what", (testCase) => {
    // Given
    const globals = [
      text("venue", "'LSE'"),
      queryList("pairs", "SELECT p FROM t WHERE venue = @venue"),
    ]
    const notebook = view([cell(testCase.sql)], testCase.own)

    // When
    const included = referencedGlobals(notebook, globals)

    // Then
    expect(included.map(({ name }) => name)).toEqual(testCase.wanted)
  })
})

describe("inlineReferencedGlobals", () => {
  it("keeps the referenced globals apart from the notebook variables", () => {
    // Given
    const globals = [text("venue", "'LSE'")]
    const notebook = view(
      [cell("SELECT @venue, @side")],
      [text("side", "'BUY'")],
    )

    // When
    const inlined = inlineReferencedGlobals(notebook, globals)

    // Then
    expect(inlined.settings?.globals?.map((v) => v.name)).toEqual(["venue"])
    expect(inlined.settings?.variables?.map((v) => v.name)).toEqual(["side"])
  })

  it("returns the same view when nothing is referenced", () => {
    // Given
    const notebook = view([cell("SELECT 1")])

    // Then
    expect(inlineReferencedGlobals(notebook, [text("venue", "'LSE'")])).toBe(
      notebook,
    )
  })
})
