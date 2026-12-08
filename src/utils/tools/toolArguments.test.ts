import { describe, expect, it } from "vitest"
import { toolArgumentsError } from "./toolArguments"

const problemOf = (tool: string, args: unknown) => {
  const error = toolArgumentsError(tool, args)
  return error && { code: error.code, message: error.message }
}

describe("toolArgumentsError", () => {
  it.each<[string, string, unknown]>([
    ["a tab rename", "rename_tab", { buffer_id: 12, label: "Sales" }],
    ["a nullable argument left out", "create_notebook", {}],
    [
      "nested nullable fields left out",
      "set_cell_chart_config",
      {
        buffer_id: 1,
        cell_id: "c",
        queries: [{ type: "line", y_columns: ["a"] }],
      },
    ],
    [
      "an argument the tool does not declare",
      "archive_tab",
      { buffer_id: 1, reason: "tidy up" },
    ],
    ["no arguments for a tool without parameters", "get_tables", undefined],
    ["null arguments for a tool without parameters", "get_tables", null],
    [
      "an interval in the declared pattern",
      "set_cell_autorefresh",
      { buffer_id: 1, cell_id: "c", value: "250ms" },
    ],
    [
      "a height at the declared maximum",
      "set_cell_dimensions",
      {
        buffer_id: 1,
        cell_id: "c",
        editor_height: 2400,
        result_height: "auto",
        view: null,
      },
    ],
  ])("accepts %s", (_case, tool, args) => {
    // Given arguments that fit the tool's declared schema
    // When they are checked
    const problem = problemOf(tool, args)

    // Then the call goes through
    expect(problem).toBeNull()
  })

  it.each<[string, string, unknown, string]>([
    [
      "a missing label",
      "rename_tab",
      { buffer_id: 12 },
      "label is required: a string of 1 to 100 characters.",
    ],
    [
      "a label that is not a string",
      "rename_tab",
      { buffer_id: 12, label: 5 },
      "label must be a string of 1 to 100 characters; got 5.",
    ],
    [
      "a missing buffer_id on the retired delete_notebook",
      "delete_notebook",
      {},
      "buffer_id is required: a number.",
    ],
    [
      "a buffer_id sent as a string",
      "archive_tab",
      { buffer_id: "1" },
      'buffer_id must be a number; got "1".',
    ],
    [
      "a value outside the enum",
      "set_layout_mode",
      { buffer_id: 1, mode: "tiles" },
      'mode must be one of "list", "grid"; got "tiles".',
    ],
    [
      "a limit above the maximum",
      "run_query",
      { sql: "SELECT 1", limit: 20000 },
      "limit must be an integer from 1 to 10000 or null; got 20000.",
    ],
    [
      "a fractional integer",
      "set_cell_layout",
      { buffer_id: 1, cell_id: "c", x: 0, y: 1.5, w: 6 },
      "y must be an integer of at least 0; got 1.5.",
    ],
    [
      "a height no branch of its anyOf takes",
      "set_cell_dimensions",
      {
        buffer_id: 1,
        cell_id: "c",
        editor_height: 30,
        result_height: null,
        view: null,
      },
      'editor_height must be a number from 56 to 2400 or one of "auto" or null; got 30.',
    ],
    [
      "an interval off the declared pattern",
      "set_notebook_autorefresh",
      { buffer_id: 1, value: "5h" },
      'value must be a boolean or a string matching ^[1-9][0-9]*(ms|s|m)$; got "5h".',
    ],
    [
      "a null cell in apply_notebook_state",
      "apply_notebook_state",
      { buffer_id: 1, cells: [null] },
      "cells[0] must be an object; got null.",
    ],
    [
      "a nested grid position past its maximum",
      "apply_notebook_state",
      {
        buffer_id: 1,
        cells: [{ value: "SELECT 1", grid: { x: 12, y: 0, w: 1 } }],
      },
      "cells[0].grid.x must be an integer from 0 to 11; got 12.",
    ],
    [
      "a non-boolean meta tool flag",
      "get_workspace_state",
      { include_user_events: "yes" },
      'include_user_events must be a boolean; got "yes".',
    ],
    [
      "arguments that are not an object",
      "get_tables",
      [],
      "arguments must be an object of the tool's parameters; got an array.",
    ],
  ])("refuses %s, naming the argument", (_case, tool, args, message) => {
    // Given arguments the tool's declared schema refuses
    // When they are checked
    const problem = problemOf(tool, args)

    // Then the call is refused as a validation error naming the argument and
    // what it takes
    expect(problem).toEqual({ code: "validation", message })
  })

  it("leaves a tool the catalog does not know to the dispatcher", () => {
    // Given a tool name no catalog entry has
    // When its arguments are checked
    const problem = problemOf("drop_everything", { buffer_id: "x" })

    // Then there is nothing to check them against
    expect(problem).toBeNull()
  })
})
