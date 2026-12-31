import "../../test/stubBrowserGlobals"
import { beforeEach, describe, expect, it } from "vitest"
import { db } from "../../store/db"
import type { ListVariable, NotebookVariable } from "../../store/notebook"
import {
  getNotebookGlobals,
  replaceNotebookGlobals,
} from "../../store/notebookGlobals"
import { toolInputViolations } from "../../test/toolSchema"
import type { ModelToolsClient } from "../ai/aiAssistant"
import {
  __resetNotebookAIBridgeForTests,
  registerNotebookAgentDeps,
} from "../notebooks/notebookAIBridge"
import type { Client } from "../questdb/client"
import { dispatchTool } from "./dispatch"
import { DEFAULT_GRANTED } from "./permissions"
import { readVariableWrites, storedVariableToWire } from "./variablesWire"

describe("readVariableWrites", () => {
  it("requires a single explicit pick when leaving multi-value mode with two picks", () => {
    // Given
    const picks = [
      { value: "1", label: "One" },
      { value: "2", label: "Two" },
    ]
    const saved: NotebookVariable = {
      name: "venue",
      kind: "list",
      source: { type: "custom", entries: "1 as One, 2 as Two" },
      multi: true,
      includeAll: false,
      all: { mode: "list" },
      sort: "none",
      selected: picks,
      valueAuthored: true,
    }

    // When
    const write = (selected: typeof picks | null) =>
      readVariableWrites([{ name: "venue", multi: false, selected }], [saved])

    // Then
    const message =
      "cannot have multiple picks when multi is false; send a single option in selected"
    expect(() => write(null)).toThrow(message)
    expect(() => write(picks)).toThrow(message)
    expect(() => write([picks[0]])).not.toThrow()
  })

  it("serializes expression variables with label: null", () => {
    // Given an expression variable, even if an unnormalized record carries a label
    const variable: NotebookVariable = {
      name: "venue",
      kind: "expression",
      label: "Hidden",
      description: "Exchange",
      value: "'LSE'",
      valueAuthored: true,
    }

    // When serialized for read tools
    const wire = storedVariableToWire(variable)

    // Then label is always null while description stays intact
    expect(wire.label).toBeNull()
    expect(wire.description).toBe("Exchange")
  })
})

describe("readVariableWrites, a kept value", () => {
  const saved: NotebookVariable = {
    name: "venue",
    label: "Trading venue",
    description: "Exchange code, quoted",
    kind: "text",
    value: "'LSE'",
    valueAuthored: true,
  }
  const keep = {
    name: "venue",
    kind: null,
    label: null,
    description: null,
    value: null,
  }

  it("keeps the label and description of a variable written with nulls", () => {
    expect(readVariableWrites([keep], [saved]).variables).toEqual([saved])
  })

  it("does not show a hidden value to a client that names the stored mark", () => {
    // Given a value that came from a click. An agent without Read sees null.
    const { valueAuthored: _mark, ...hidden } = saved

    // When a client keeps it and sends the mark under its stored name
    const { variables } = readVariableWrites(
      [{ ...keep, valueAuthored: true, authored: true }],
      [hidden],
    )

    // Then it stays hidden
    expect(variables).toEqual([hidden])
  })

  it("clears a label or description written as an empty string", () => {
    // Given a saved text variable with label and description
    const { label: _label, description: _description, ...cleared } = saved

    // When an agent clears both with empty strings
    const { variables } = readVariableWrites(
      [{ ...keep, label: "", description: "" }],
      [saved],
    )

    // Then both optional keys are omitted rather than stored as undefined
    expect(variables).toStrictEqual([cleared])
  })
})

describe("a variable write through both apply tools", () => {
  const LSE = { value: "'LSE'", label: "LSE" }
  const NYSE = { value: "'NYSE'", label: "NYSE" }
  const entries = "'LSE' as LSE, 'NYSE' as NYSE"
  const customAll: ListVariable = {
    name: "venue",
    kind: "list",
    source: { type: "custom", entries },
    sort: "none",
    multi: true,
    includeAll: true,
    all: { mode: "custom", value: "'.*'" },
    selected: "all",
  }
  const picked: ListVariable = {
    ...customAll,
    includeAll: false,
    all: { mode: "list" },
    selected: [LSE, NYSE],
    valueAuthored: true,
  }
  const { valueAuthored: _authored, ...hiddenPicked } = picked
  const expression: NotebookVariable = {
    name: "venue",
    kind: "expression",
    value: "'LSE'",
  }
  const source = {
    type: "custom",
    query: null,
    label_column: null,
    entries,
    regex: null,
  }

  const validateSql = (query: string) =>
    Promise.resolve({ query, columns: [], timestamp: -1 })
  const surfaces = {
    apply_notebook_state: {
      seed: (variables: NotebookVariable[]) =>
        db.buffers.put({
          id: 1,
          label: "Notebook",
          position: 0,
          value: "",
          notebookViewState: {
            cells: [{ id: "c", position: 0, type: "markdown", value: "Notes" }],
            settings: { variables },
          },
        }),
      input: (variables: unknown[]) => ({
        buffer_id: 1,
        variables,
        cells: [{ id: "c", preserve_value: true }],
      }),
      stored: async () =>
        (await db.buffers.get(1))?.notebookViewState?.settings?.variables,
    },
    apply_global_variables: {
      seed: (variables: NotebookVariable[]) =>
        replaceNotebookGlobals(variables),
      input: (variables: unknown[]) => ({
        variables,
        expected_revision: 1,
        time_range: null,
      }),
      stored: async () => (await getNotebookGlobals())?.variables,
    },
  }

  beforeEach(async () => {
    __resetNotebookAIBridgeForTests()
    await db.buffers.clear()
    await db.notebook_globals.clear()
    await db.notebook_options.clear()
    registerNotebookAgentDeps({
      getQuest: () => ({ validateQuery: validateSql }) as unknown as Client,
    })
  })

  const queryList: ListVariable = {
    ...picked,
    source: { type: "query", query: "SELECT venue FROM t", regex: "^'L" },
  }
  const querySource = (fields: Record<string, unknown>) => ({
    ...source,
    type: "query",
    query: "SELECT venue FROM t",
    entries: null,
    ...fields,
  })

  // A string is the reason of a refusal, which keeps the saved variable.
  // Anything else is the variable stored.
  const cases: {
    title: string
    saved: NotebookVariable
    write: Record<string, unknown>
    outcome: string | NotebookVariable
  }[] = [
    {
      title: "a custom All without its value",
      saved: customAll,
      write: { all: { mode: "custom", value: null } },
      outcome:
        'has all.mode "custom" without a value; send the custom value in all.value, or all: null to keep the saved one',
    },
    {
      title: "an option-list All with a value",
      saved: customAll,
      write: { all: { mode: "list", value: "'.*'" } },
      outcome:
        'has an all.value, which all.mode "list" does not use; send all.value: null, or all.mode "custom" to use it',
    },
    {
      title: "All selected with Include All off",
      saved: customAll,
      write: { include_all: false, selected: "all" },
      outcome:
        'has a selected it cannot store; send "all" only with include_all: true, else the picked options as [{"value", "label"}], or [] for none',
    },
    {
      title: "a value next to the selection",
      saved: picked,
      write: { value: "'LSE'", selected: [NYSE] },
      outcome:
        "has both a value and selected; send the picks in selected, and value: null",
    },
    {
      title: "a regex for custom entries",
      saved: customAll,
      write: { source: { ...source, regex: "^'L" } },
      outcome:
        "has source.regex, which a list with a custom source does not store; send it as null",
    },
    {
      title: "two kept picks with multi off",
      saved: picked,
      write: { multi: false },
      outcome:
        "cannot have multiple picks when multi is false; send a single option in selected",
    },
    ...(
      [
        ["one hidden pick", [LSE]],
        ["two hidden picks", [LSE, NYSE]],
      ] as const
    ).map(([label, selected]) => ({
      title: `${label} kept with multi off`,
      saved: { ...hiddenPicked, selected: [...selected] },
      write: { multi: false },
      outcome:
        'cannot keep a hidden selection when multi is false; send a single option in selected, "all" with include_all: true, or [] for none',
    })),
    {
      title: "hidden picks cleared when turning multi off",
      saved: hiddenPicked,
      write: { multi: false, selected: [] },
      outcome: { ...hiddenPicked, multi: false, selected: [] },
    },
    {
      title: "a null All",
      saved: customAll,
      write: { all: null, sort: "alphaAsc" },
      outcome: { ...customAll, sort: "alphaAsc" },
    },
    {
      title: "a new custom All",
      saved: customAll,
      write: { all: { mode: "custom", value: "'%'" } },
      outcome: { ...customAll, all: { mode: "custom", value: "'%'" } },
    },
    {
      title: "a custom All list as it was read",
      saved: customAll,
      write: storedVariableToWire(customAll),
      outcome: customAll,
    },
    {
      title: "a list with picks as it was read",
      saved: picked,
      write: storedVariableToWire(picked),
      outcome: picked,
    },
    {
      title: "Include All off with All kept",
      saved: customAll,
      write: { include_all: false },
      outcome: { ...customAll, includeAll: false, selected: [] },
    },
    {
      title: "an expression turned into a list",
      saved: expression,
      write: { kind: "list", source, include_all: true, selected: "all" },
      outcome: { ...customAll, multi: false, all: { mode: "list" } },
    },
    ...["", "  "].map((value) => ({
      title: `the blank value "${value}" for a Fixed variable`,
      saved: expression,
      write: { value },
      outcome: "Variable venue: Give the variable a value.",
    })),
    {
      title: "a blank value for a new Fixed variable",
      saved: { ...expression, kind: "text" },
      write: { kind: "expression", value: "" },
      outcome: "Variable venue: Give the variable a value.",
    },
    {
      title: "a null value for a blank Fixed variable",
      saved: { ...expression, value: "" },
      write: { value: null, description: "Venue" },
      outcome: { ...expression, value: "", description: "Venue" },
    },
    {
      title: "a blank value for a Textbox",
      saved: { ...expression, kind: "text" },
      write: { value: "" },
      outcome: { ...expression, kind: "text", value: "" },
    },
    {
      title: "a list without a query",
      saved: queryList,
      write: { source: querySource({ query: " " }) },
      outcome: "Variable venue: Write the query that fetches the values.",
    },
    {
      title: "a list with a broken regex",
      saved: queryList,
      write: { source: querySource({ regex: "(" }) },
      outcome: "Variable venue: The regex does not compile.",
    },
    {
      title: "a new query and an empty regex for a list with a label column",
      saved: {
        ...queryList,
        source: {
          type: "query",
          query: "q",
          labelColumn: "name",
          regex: "^'L",
        },
      },
      write: { source: querySource({ regex: "" }) },
      outcome: {
        ...queryList,
        source: {
          type: "query",
          query: "SELECT venue FROM t",
          labelColumn: "name",
        },
      },
    },
    {
      title: "a list without entries",
      saved: customAll,
      write: { source: { ...source, entries: "" } },
      outcome: "Variable venue: Add at least one value.",
    },
    {
      title: "a new label for a list with a broken regex",
      saved: {
        ...queryList,
        source: { type: "query", query: "q", regex: "(" },
      },
      write: { label: "Venue" },
      outcome: {
        ...queryList,
        source: { type: "query", query: "q", regex: "(" },
        label: "Venue",
      },
    },
    {
      title: "a source for a Fixed variable",
      saved: expression,
      write: { source, selected: "all" },
      outcome:
        'has source, which only a list stores; send kind: "list" to make it one, or null for every field of a list',
    },
    {
      title: "a label for a Fixed variable",
      saved: expression,
      write: { label: "Venue" },
      outcome:
        'has label, which expression (Fixed) variables do not store; send label: null, or use kind: "text" or "list"',
    },
    {
      title: "a label for a new variable defaulting to Fixed",
      saved: expression,
      write: { name: "fresh", kind: null, label: "Venue", value: "'LSE'" },
      outcome:
        'has label, which expression (Fixed) variables do not store; send label: null, or use kind: "text" or "list"',
    },
    {
      title: "a label when converting a Textbox to a Fixed variable",
      saved: { ...expression, kind: "text", label: "Venue" },
      write: { kind: "expression", value: "'LSE'", label: "Venue" },
      outcome:
        'has label, which expression (Fixed) variables do not store; send label: null, or use kind: "text" or "list"',
    },
    {
      title: "a labeled Textbox turned into a Fixed variable with a null label",
      saved: { ...expression, kind: "text", label: "Venue" },
      write: { kind: "expression", value: "'LSE'", label: null },
      outcome: expression,
    },
    {
      title:
        "a labeled Textbox turned into a Fixed variable with an empty label",
      saved: { ...expression, kind: "text", label: "Venue" },
      write: { kind: "expression", value: "'LSE'", label: "" },
      outcome: expression,
    },
    {
      title: "a labeled list turned into a Fixed variable with a null label",
      saved: { ...customAll, label: "Venue" },
      write: { kind: "expression", value: "'LSE'", label: null },
      outcome: expression,
    },
    {
      title: "a Textbox with the fields of a list as they mean nothing",
      saved: expression,
      write: {
        kind: "text",
        value: "'NYSE'",
        sort: "none",
        multi: false,
        include_all: false,
        all: { mode: "list", value: null },
        selected: [],
      },
      outcome: { ...expression, kind: "text", value: "'NYSE'" },
    },
    {
      title: "a pick with a comma for a list without entries",
      saved: { ...picked, source: { type: "custom", entries: "" } },
      write: { selected: [{ value: "1, 2", label: null }] },
      outcome: "Variable venue shape check failed.",
    },
    {
      title: "a custom All for a list with a pick that has a comma",
      saved: { ...picked, selected: [{ value: "1, 2", label: "Both" }] },
      write: { include_all: true, all: { mode: "custom", value: "'%'" } },
      outcome: {
        ...picked,
        includeAll: true,
        all: { mode: "custom", value: "'%'" },
        selected: [{ value: "1, 2", label: "Both" }],
      },
    },
    {
      title: "a shape-invalid custom All when another option is selected",
      saved: { ...picked, includeAll: true, selected: [LSE] },
      write: { all: { mode: "custom", value: "1, 2" } },
      outcome: "Variable venue shape check failed.",
    },
    {
      title: "a blank custom All when another option is selected",
      saved: { ...picked, includeAll: true, selected: [LSE] },
      write: { all: { mode: "custom", value: "   " } },
      outcome: 'Variable venue: Give "All" a value.',
    },
    {
      title: "entries that a kept All cannot join",
      saved: { ...customAll, all: { mode: "list" } },
      write: { source: { ...source, entries: "1, 2)" } },
      outcome: "Variable venue shape check failed.",
    },
    {
      title: "a hidden Fixed variable converted to a Textbox with null value",
      saved: expression,
      write: { kind: "text", value: null, authored: null },
      outcome: { ...expression, kind: "text" },
    },
    {
      title:
        "a hidden labeled Textbox converted to a Fixed variable with null value",
      saved: { ...expression, kind: "text", label: "Venue" },
      write: { kind: "expression", label: null, value: null, authored: null },
      outcome: expression,
    },
    {
      title:
        "an authored Fixed variable converted to a Textbox echoing value with authored: null",
      saved: { ...expression, valueAuthored: true },
      write: { kind: "text", value: "'LSE'", authored: null },
      outcome: { ...expression, kind: "text", valueAuthored: true },
    },
    {
      title:
        "an authored labeled Textbox converted to a Fixed variable echoing value with authored omitted",
      saved: {
        ...expression,
        kind: "text",
        label: "Venue",
        valueAuthored: true,
      },
      write: { kind: "expression", label: null, value: "'LSE'" },
      outcome: { ...expression, valueAuthored: true },
    },
    {
      title:
        "an authored Fixed variable converted to a Textbox with null value",
      saved: { ...expression, valueAuthored: true },
      write: { kind: "text", value: null, authored: null },
      outcome: { ...expression, kind: "text", valueAuthored: true },
    },
    {
      title:
        "an authored labeled Textbox converted to a Fixed variable with null value and empty label",
      saved: {
        ...expression,
        kind: "text",
        label: "Venue",
        valueAuthored: true,
      },
      write: { kind: "expression", label: "", value: null, authored: null },
      outcome: { ...expression, valueAuthored: true },
    },
    {
      title:
        "an authored blank Textbox converted to a Fixed variable with null value",
      saved: { ...expression, kind: "text", value: "", valueAuthored: true },
      write: { kind: "expression", value: null },
      outcome: "Variable venue: Give the variable a value.",
    },
    {
      title:
        "an authored blank Textbox converted to a Fixed variable echoing empty value",
      saved: { ...expression, kind: "text", value: "", valueAuthored: true },
      write: { kind: "expression", value: "" },
      outcome: "Variable venue: Give the variable a value.",
    },
    {
      title:
        "a hidden blank Textbox converted to a Fixed variable with null value",
      saved: { ...expression, kind: "text", value: "" },
      write: { kind: "expression", value: null },
      outcome: { ...expression, kind: "expression", value: "" },
    },
    {
      title: "a list converted to a Textbox with null value",
      saved: customAll,
      write: { kind: "text", value: null },
      outcome: "must have a string value: there is no current value to keep",
    },
  ]

  it.each(
    Object.entries(surfaces).flatMap(([tool, surface]) =>
      cases.flatMap((testCase) =>
        [true, false].map((read) => ({ tool, surface, read, ...testCase })),
      ),
    ),
  )("$tool: $title (Read: $read)", async (testCase) => {
    const { tool, surface, read, saved, write, outcome } = testCase
    // Given a saved variable and a write that fits the published schema
    await surface.seed([saved])
    const input = surface.input([{ name: saved.name, ...write }])
    expect(
      toolInputViolations(tool, input).filter((violation) =>
        violation.startsWith("/variables"),
      ),
    ).toEqual([])

    // When an agent applies it
    const result = await dispatchTool(
      tool,
      input,
      {} as ModelToolsClient,
      () => undefined,
      { ...DEFAULT_GRANTED, read },
      validateSql,
    )

    // Then the variable holds what was sent, or the call says what to send instead
    const refused = typeof outcome === "string"
    expect(result.is_error === true, result.content).toBe(refused)
    if (refused) {
      const { message } = JSON.parse(result.content) as { message: string }
      expect(message).toContain(
        outcome.startsWith("Variable ") ? outcome : `variables[0] ${outcome}.`,
      )
    }
    const stored = await surface.stored()
    const expected = refused ? saved : outcome
    expect(stored).toEqual([expected])
    if (!refused && stored?.[0]) {
      if (expected.label === undefined) expect("label" in stored[0]).toBe(false)
      if (expected.description === undefined)
        expect("description" in stored[0]).toBe(false)
    }
  })

  it.each(
    Object.entries(surfaces).flatMap(([tool, surface]) =>
      [
        {
          kind: "expression",
          write: { name: "v", kind: "expression", value: "@timeFrom" },
        },
        {
          kind: "text",
          write: { name: "v", kind: "text", value: "@timeTo" },
        },
        {
          kind: "custom list",
          write: {
            name: "v",
            kind: "list",
            source: { ...source, entries: "@timeFilter" },
            include_all: true,
            selected: "all",
          },
        },
        {
          kind: "query list",
          write: {
            name: "v",
            kind: "list",
            source: querySource({
              query: "SELECT 1 WHERE ts IN @timeFilter",
            }),
            include_all: true,
            selected: "all",
          },
        },
      ].map((testCase) => ({ tool, surface, ...testCase })),
    ),
  )(
    "$tool reports uniform time-range error for $kind without a time range",
    async ({ tool, surface, write }) => {
      // Given a notebook or global store without a time range
      await surface.seed([])
      const input = { ...surface.input([write]), time_range: null }

      // When an agent applies a variable referencing a time range token
      const result = await dispatchTool(
        tool,
        input,
        {} as ModelToolsClient,
        () => undefined,
        { ...DEFAULT_GRANTED, read: true },
        validateSql,
      )

      // Then variable_values uses the agent-facing time range message without UI toolbar wording
      expect(result.is_error, result.content).toBeFalsy()
      expect(
        (JSON.parse(result.content) as { variable_values: unknown[] })
          .variable_values,
      ).toEqual([{ name: "v", error: "Set a time range first." }])
    },
  )

  it("reports a list in variables_not_validated under read:false when only custom All changes", async () => {
    // Given a custom list with a single pick and Read turned off
    const savedList: ListVariable = {
      ...picked,
      includeAll: true,
      selected: [LSE],
    }
    await surfaces.apply_notebook_state.seed([savedList])

    // When an agent updates only all.value while LSE stays selected
    const result = await dispatchTool(
      "apply_notebook_state",
      surfaces.apply_notebook_state.input([
        { name: "venue", all: { mode: "custom", value: "'*'" } },
      ]),
      {} as ModelToolsClient,
      () => undefined,
      { ...DEFAULT_GRANTED, read: false },
      validateSql,
    )

    // Then the list is reported as not validated
    expect(result.is_error, result.content).toBeFalsy()
    expect(
      (JSON.parse(result.content) as { variables_not_validated?: string[] })
        .variables_not_validated,
    ).toEqual(["venue"])
  })

  it("rejects apply_notebook_state when a concurrent global deletion invalidates a newly given variable", async () => {
    // Given a closed notebook and global @g := 1
    await replaceNotebookGlobals([
      { name: "g", kind: "expression", value: "1" },
    ])
    await surfaces.apply_notebook_state.seed([])
    let deletedGlobal = false
    const racingValidate = async (query: string) => {
      if (!deletedGlobal && query.includes("@x")) {
        deletedGlobal = true
        await replaceNotebookGlobals([])
      }
      return { query, columns: [], timestamp: -1 }
    }
    registerNotebookAgentDeps({
      getQuest: () => ({ validateQuery: racingValidate }) as unknown as Client,
    })

    // When apply_notebook_state defines @x := @g + 1 while @g is deleted mid-validation
    const result = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        variables: [{ name: "x", kind: "expression", value: "@g + 1" }],
        cells: [{ id: "c", type: "markdown", value: "Changed" }],
      },
      {} as ModelToolsClient,
      () => undefined,
      { ...DEFAULT_GRANTED, read: true },
      racingValidate,
    )

    // Then re-prepare catches the undeclared @g and commits neither @x nor the cell edit
    expect(result.is_error).toBe(true)
    const payload = JSON.parse(result.content) as {
      error_code: string
      message: string
    }
    expect(payload.error_code).toBe("validation")
    expect(payload.message).toContain("@g")
    const buffer = await db.buffers.get(1)
    expect(buffer?.notebookViewState?.settings?.variables).toEqual([])
    expect(buffer?.notebookViewState?.cells[0].value).toBe("Notes")
  })
})
