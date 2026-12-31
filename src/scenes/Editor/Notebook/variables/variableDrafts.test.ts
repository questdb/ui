import { describe, expect, it } from "vitest"
import type { ListVariable, NotebookVariable } from "../../../../store/notebook"
import { withVariableType } from "./editor/variableTypes"
import {
  createListVariable,
  createVariable,
  draftProblem,
  draftsFromVariables,
  importDeclaredValues,
  isWaitingListSelection,
  newDraftKey,
  orderDraftsByScope,
  reloadGlobalDrafts,
  SELECT_VALUE_MESSAGE,
  variablesFromDrafts,
  withFormChange,
  type VariableDraft,
} from "./variableDrafts"

const draftsOf = (...variables: NotebookVariable[]) =>
  draftsFromVariables(variables, "notebook")

describe("draftProblem", () => {
  it("flags names that are empty, invalid, reserved or repeated", () => {
    // Given
    const drafts = draftsOf(
      createVariable("text", ""),
      createVariable("text", "1x"),
      createVariable("text", "timeFilter"),
      createVariable("text", "dup"),
      createVariable("text", "dup"),
    )

    // When
    const problems = drafts.map((_, i) => draftProblem(drafts, i))

    // Then
    expect(problems).toEqual([
      "emptyName",
      "invalidName",
      "reservedName",
      null,
      "duplicateName",
    ])
  })

  it.each([
    ["global", "notebook"],
    ["notebook", "global"],
    ["global", "global"],
    ["notebook", "notebook"],
  ] as const)(
    "rejects duplicate names across %s and %s scopes, ignoring case",
    (first, second) => {
      // Given
      const drafts = [
        ...draftsFromVariables([createVariable("text", "sym")], first),
        ...draftsFromVariables([createVariable("text", "SYM")], second),
      ]

      // When
      const problems = drafts.map((_, i) => draftProblem(drafts, i))

      // Then
      expect(problems).toEqual([null, "duplicateName"])
    },
  )

  const text = (name: string) => createVariable("text", name)
  it.each<[string, VariableDraft[], (string | null)[]]>([
    [
      "that a shared variable has",
      [
        ...draftsFromVariables([text("sym")], "global"),
        ...draftsOf(text("SYM")),
      ],
      [null, null],
    ],
    ["that is reserved", draftsOf(text("timeFrom")), [null]],
    ["twice", draftsOf(text("sym"), text("SYM")), [null, "duplicateName"]],
    [
      "twice, if it is reserved",
      draftsOf(text("timeFrom"), text("timeFrom")),
      [null, "duplicateName"],
    ],
    [
      "for all notebooks",
      draftsFromVariables([text("sym"), text("SYM"), text("timeTo")], "global"),
      [null, "duplicateName", "reservedName"],
    ],
    [
      "without a value",
      draftsOf(createVariable("expression", "timeTo")),
      ["emptyValue"],
    ],
  ])("judges a name that the notebook came with, %s", (_, drafts, expected) => {
    // Given names that a new variable could not have
    const kept = [text("sym"), text("timeFrom"), text("timeTo")]

    // When
    const problems = drafts.map((_, i) => draftProblem(drafts, i, kept))

    // Then one variable of the notebook keeps each
    expect(problems).toEqual(expected)
  })

  it("flags an expression with no value and a text value that breaks the DECLARE shape", () => {
    // Given
    const empty = createVariable("expression", "a")
    const broken: NotebookVariable = {
      name: "b",
      kind: "text",
      value: "1, 2",
    }
    const drafts = draftsOf(empty, broken)

    // Then
    expect(draftProblem(drafts, 0)).toBe("emptyValue")
    expect(draftProblem(drafts, 1)).toBe("invalidShape")
  })

  it("flags a query list without a query and a custom list without values", () => {
    // Given
    const emptyQuery = createVariable("list", "q")
    const emptyValues: NotebookVariable = {
      ...createListVariable("c"),
      source: { type: "custom", entries: " " },
    }
    const drafts = draftsOf(emptyQuery, emptyValues)

    // Then
    expect(draftProblem(drafts, 0)).toBe("emptyQuery")
    expect(draftProblem(drafts, 1)).toBe("emptyValues")
  })

  it("flags a list regex that does not compile", () => {
    // Given
    const list: NotebookVariable = {
      name: "symbols",
      kind: "list",
      source: {
        type: "query",
        query: "SELECT s FROM t",
        regex: "(",
      },
      sort: "none",
      multi: false,
      includeAll: true,
      all: { mode: "list" },
      selected: "all",
    }

    // Then
    expect(draftProblem(draftsOf(list), 0)).toBe("invalidRegex")
  })

  it.each<[string, Partial<ListVariable>, string | null]>([
    [
      "unselected entry when nothing is selected",
      {
        source: { type: "custom", entries: "'EURUSD', New York" },
        includeAll: false,
        selected: [],
      },
      "invalidShape",
    ],
    [
      "unselected entry when custom All is selected",
      {
        source: { type: "custom", entries: "'EURUSD', New York" },
        all: { mode: "custom", value: "'*'" },
        selected: "all",
      },
      "invalidShape",
    ],
    [
      "unselected entry when a valid subset is selected",
      {
        source: { type: "custom", entries: "'EURUSD', New York" },
        selected: [{ value: "'EURUSD'", label: "'EURUSD'" }],
      },
      "invalidShape",
    ],
    [
      "comma-only custom entries",
      {
        source: { type: "custom", entries: " , , " },
        includeAll: false,
        selected: [],
      },
      "emptyValues",
    ],
    [
      "custom entries referencing another variable",
      {
        source: { type: "custom", entries: "'EURUSD', @other" },
        includeAll: false,
        selected: [],
      },
      null,
    ],
    [
      "blank custom All value when another option is selected",
      {
        source: { type: "custom", entries: "'EURUSD', 'GBPUSD'" },
        includeAll: true,
        all: { mode: "custom", value: "   " },
        selected: [{ value: "'EURUSD'", label: "'EURUSD'" }],
      },
      "emptyAllValue",
    ],
    [
      "shape-invalid custom All value on a custom list when another option is selected",
      {
        source: { type: "custom", entries: "'EURUSD', 'GBPUSD'" },
        includeAll: true,
        all: { mode: "custom", value: "1, 2" },
        selected: [{ value: "'EURUSD'", label: "'EURUSD'" }],
      },
      "invalidAllShape",
    ],
    [
      "shape-invalid custom All value on a query list when another option is selected",
      {
        source: { type: "query", query: "SELECT symbol FROM trades" },
        includeAll: true,
        all: { mode: "custom", value: "1, 2" },
        selected: [{ value: "'EURUSD'", label: "EURUSD" }],
      },
      "invalidAllShape",
    ],
    [
      "blank custom All value when Include All is disabled",
      {
        source: { type: "custom", entries: "'EURUSD', 'GBPUSD'" },
        includeAll: false,
        all: { mode: "custom", value: "" },
        selected: [{ value: "'EURUSD'", label: "'EURUSD'" }],
      },
      null,
    ],
  ])("validates custom list entries for %s", (_, patch, expected) => {
    // Given
    const list: ListVariable = { ...createListVariable("city"), ...patch }

    // When
    const problem = draftProblem(draftsOf(list), 0)

    // Then
    expect(problem).toBe(expected)
  })
})

describe("withFormChange", () => {
  it("drops removed malformed custom picks when Values changes and restores them if put back", () => {
    // Given
    const malformed = { value: "New York", label: "New York" }
    const saved: ListVariable = {
      ...createListVariable("city"),
      source: { type: "custom", entries: "'EURUSD', New York" },
      includeAll: false,
      selected: [malformed],
    }
    const [draft] = draftsOf(saved)

    // When
    const fixed = withFormChange(draft, {
      ...saved,
      source: { type: "custom", entries: "'EURUSD', 'New York'" },
    })
    const reverted = withFormChange(fixed, saved)

    // Then
    expect(fixed.variable.kind === "list" && fixed.variable.selected).toEqual(
      [],
    )
    expect(draftProblem([fixed], 0)).toBeNull()
    expect(
      reverted.variable.kind === "list" && reverted.variable.selected,
    ).toEqual([malformed])
  })

  it("preserves out-of-list selections on unrelated edits and non-removing Values edits", () => {
    // Given
    const clicked = { value: "'SOL'", label: "SOL" }
    const listed = { value: "'ETH'", label: "ETH" }
    const saved: ListVariable = {
      ...createListVariable("symbol"),
      source: { type: "custom", entries: "'BTC', 'ETH'" },
      multi: true,
      includeAll: true,
      selected: [clicked, listed],
    }
    const [draft] = draftsOf(saved)

    // When
    const relabeled = withFormChange(draft, { ...saved, label: "Asset" })
    const expanded = withFormChange(draft, {
      ...saved,
      source: { type: "custom", entries: "'BTC', 'ETH', 'ADA'" },
    })
    const trimmed = withFormChange(draft, {
      ...saved,
      source: { type: "custom", entries: "'BTC'" },
    })

    // Then
    expect(
      relabeled.variable.kind === "list" && relabeled.variable.selected,
    ).toEqual([clicked, listed])
    expect(
      expanded.variable.kind === "list" && expanded.variable.selected,
    ).toEqual([clicked, listed])
    expect(
      trimmed.variable.kind === "list" && trimmed.variable.selected,
    ).toEqual([clicked])
  })
})

describe("orderDraftsByScope", () => {
  it("puts global drafts first and keeps the order inside each scope", () => {
    // Given
    const [a, b] = draftsFromVariables(
      [createVariable("text", "a"), createVariable("text", "b")],
      "notebook",
    )
    const [g] = draftsFromVariables([createVariable("text", "g")], "global")

    // When
    const ordered = orderDraftsByScope([a, g, b])

    // Then
    expect(ordered.map((d) => d.variable.name)).toEqual(["g", "a", "b"])
  })
})

describe("the mark of what the user wrote", () => {
  // A click stores a value from query results without the mark.
  const clicked: NotebookVariable = {
    name: "desk",
    kind: "expression",
    value: "'fx'",
  }
  const written: NotebookVariable = { ...clicked, valueAuthored: true }
  const picked: NotebookVariable = {
    ...createListVariable("desk"),
    multi: true,
    selected: [
      { value: "'eq'", label: "eq" },
      { value: "'fx'", label: "fx" },
    ],
  }

  type Edit = (drafts: VariableDraft[]) => VariableDraft[]
  const change =
    (edit: (variable: NotebookVariable) => NotebookVariable): Edit =>
    (drafts) =>
      drafts.map((draft) => ({ ...draft, variable: edit(draft.variable) }))
  const type = (value: string) =>
    change((variable) =>
      variable.kind === "list" ? variable : { ...variable, value },
    )
  const ofType = (kind: Parameters<typeof withVariableType>[1]) =>
    change((variable) => withVariableType(variable, kind))
  const rename = (name: string) => change((variable) => ({ ...variable, name }))
  const share: Edit = (drafts) =>
    drafts.map((draft) => ({ ...draft, scope: "global" }))
  const remove: Edit = () => []
  const add =
    (variable: NotebookVariable): Edit =>
    (drafts) => [...drafts, { key: newDraftKey(), variable, scope: "notebook" }]
  const importValue =
    (value: string): Edit =>
    (drafts) =>
      importDeclaredValues(drafts, [{ name: "desk", value }], []).drafts

  it.each<[string, NotebookVariable, Edit[], NotebookVariable[]]>([
    ["is typed", clicked, [type("'eq'")], [{ ...written, value: "'eq'" }]],
    ["is put back", clicked, [type("'f"), type("'fx'")], [clicked]],
    [
      "is put back, and was written before",
      written,
      [type("'f"), type("'fx'")],
      [written],
    ],
    [
      "is put back under another name, for all notebooks",
      clicked,
      [type("'f"), rename("d"), share, type("'fx'")],
      [{ ...clicked, name: "d" }],
    ],
    [
      "is put back in a Textbox",
      clicked,
      [ofType("text"), type("'f"), type("'fx'")],
      [{ ...clicked, kind: "text" }],
    ],
    [
      "is typed again after a list took its place",
      clicked,
      [ofType("custom"), ofType("fixed"), type("'fx'")],
      [clicked],
    ],
    [
      "is the one that was picked from the list before",
      picked,
      [ofType("fixed"), type("'fx'")],
      [clicked],
    ],
    ["is deleted and added again", clicked, [remove, add(clicked)], [clicked]],
    [
      "is deleted and imported",
      clicked,
      [remove, importValue("'fx'")],
      [clicked],
    ],
    [
      "is put back by an import",
      clicked,
      [type("'eq'"), importValue("'fx'")],
      [clicked],
    ],
    [
      "is imported",
      clicked,
      [importValue("'eq'")],
      [{ ...written, value: "'eq'" }],
    ],
    [
      "is given to a new variable",
      clicked,
      [add({ ...clicked, name: "team" })],
      [clicked, { ...written, name: "team" }],
    ],
  ])("of a value that %s", (_, saved, edits, expected) => {
    // Given the draft of a saved variable
    const drafts = draftsOf(saved)

    // When the user edits it
    const edited = edits.reduce((current, edit) => edit(current), drafts)

    // Then only a value that was not saved gets the mark, which lets an agent
    // without Read see it
    expect(variablesFromDrafts(edited, [saved])).toEqual(expected)
  })
})

describe("reloadGlobalDrafts", () => {
  it("preserves new global drafts, demoting only name collisions with reloaded globals", () => {
    // Given baseline global @g1, baseline local @loc promoted to global, and two new global drafts
    const g1 = { name: "g1", kind: "expression", value: "1" } as const
    const loc = { name: "loc", kind: "expression", value: "2" } as const
    const [g1Draft] = draftsFromVariables([g1], "global")
    const [locDraft] = draftsFromVariables([loc], "notebook")
    const newUnique: VariableDraft = {
      key: newDraftKey(),
      variable: { name: "fresh", kind: "expression", value: "10" },
      scope: "global",
    }
    const newColliding: VariableDraft = {
      key: newDraftKey(),
      variable: { name: "taken", kind: "expression", value: "20" },
      scope: "global",
    }
    const freshGlobals: NotebookVariable[] = [
      { ...g1, value: "99" },
      { name: "TAKEN", kind: "expression", value: "5" },
    ]

    // When reloading globals
    const reloaded = reloadGlobalDrafts(
      [
        { ...g1Draft, variable: { ...g1, value: "edited" } },
        { ...locDraft, scope: "global" },
        newUnique,
        newColliding,
      ],
      [g1],
      [loc],
      freshGlobals,
    )

    // Then reloaded globals replace baseline globals, promoted local and colliding new draft demote,
    // and non-colliding new global stays in global scope
    expect(
      reloaded.map(({ scope, variable: { name } }) => `${scope}:${name}`),
    ).toEqual([
      "global:g1",
      "global:TAKEN",
      "notebook:loc",
      "global:fresh",
      "notebook:taken",
    ])
  })
})

describe("isWaitingListSelection", () => {
  it("matches only unselected list variables waiting with the selection prompt", () => {
    // Given an unselected list, a selected list, and an expression
    const unselected: ListVariable = {
      ...createListVariable("venue"),
      includeAll: false,
      selected: [],
    }
    const selected: ListVariable = {
      ...createListVariable("venue"),
      includeAll: false,
      selected: [{ value: "'LSE'", label: "LSE" }],
    }
    const expr = createVariable("expression", "venue")

    // Then only the waiting unselected list matches
    expect(
      isWaitingListSelection(unselected, SELECT_VALUE_MESSAGE, ["venue"]),
    ).toBe(true)
    expect(
      isWaitingListSelection(unselected, "Set a time range first.", ["venue"]),
    ).toBe(false)
    expect(isWaitingListSelection(unselected, SELECT_VALUE_MESSAGE, [])).toBe(
      false,
    )
    expect(
      isWaitingListSelection(selected, SELECT_VALUE_MESSAGE, ["venue"]),
    ).toBe(false)
    expect(isWaitingListSelection(expr, SELECT_VALUE_MESSAGE, ["venue"])).toBe(
      false,
    )
  })
})
