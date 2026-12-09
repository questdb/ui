import { describe, expect, it } from "vitest"
import {
  cancelledBeforeLaunchSummary,
  midRunCancellationNote,
  type RunCancellation,
} from "../../scenes/Editor/Notebook/runCancellation"
import { mcpNotebookTelemetry } from "./mcpNotebookTelemetry"
import type { NotebookExecutionOutcome } from "./notebookExecutionEvents"
const result = (data: unknown, isError = false) => ({
  content: [{ type: "text", text: JSON.stringify(data) }],
  isError,
})

describe("MCP notebook attribution", () => {
  it("uses the requested target, and the cell only once dispatch resolved it", () => {
    const args = { buffer_id: 12, cell_id: "custom.cell", sql: "private" }
    expect(mcpNotebookTelemetry("update_cell", args)).toEqual({
      notebookId: 12,
    })
    expect(mcpNotebookTelemetry("update_cell", args, result({}, true))).toEqual(
      { notebookId: 12 },
    )
    expect(mcpNotebookTelemetry("update_cell", args, result({}))).toEqual({
      notebookId: 12,
      cellId: "custom.cell",
    })
    expect(mcpNotebookTelemetry("update_cell", { buffer_id: "12" })).toEqual({})
    expect(mcpNotebookTelemetry("update_cell", { buffer_id: -1 })).toEqual({})
    expect(
      mcpNotebookTelemetry("run_query", {
        buffer_id: 12,
        cell_id: "ignored",
        query: "private",
      }),
    ).toEqual({})
    expect(mcpNotebookTelemetry("connected", { buffer_id: 12 })).toEqual({})
  })
  it("reads the created ID and both sides of a duplicate from the result", () => {
    expect(
      mcpNotebookTelemetry(
        "create_notebook",
        { label: "private" },
        result({ bufferId: 5, label: "private" }),
      ),
    ).toEqual({ notebookId: 5 })
    expect(
      mcpNotebookTelemetry(
        "duplicate_notebook",
        { buffer_id: 5 },
        result({ bufferId: 6 }),
      ),
    ).toEqual({ sourceNotebookId: 5, notebookId: 6 })
    expect(
      mcpNotebookTelemetry(
        "duplicate_notebook",
        { buffer_id: 5 },
        result({ bufferId: 6 }, true),
      ),
    ).toEqual({ sourceNotebookId: 5 })
    expect(
      mcpNotebookTelemetry(
        "duplicate_cell",
        { buffer_id: 5, cell_id: "old" },
        result({ cellId: "new" }),
      ),
    ).toEqual({ notebookId: 5, cellId: "old", newCellId: "new" })
  })
  it("does not mistake successful dispatch for successful SQL execution", () => {
    expect(
      mcpNotebookTelemetry(
        "run_cell",
        { buffer_id: 5, cell_id: "c" },
        result({ success: false, results: ["private SQL error"] }),
      ),
    ).toEqual({ notebookId: 5, cellId: "c", executionOutcome: "error" })
    expect(
      mcpNotebookTelemetry(
        "run_cell",
        { buffer_id: 5, cell_id: "c" },
        result({ success: true, unverified: true }),
      ),
    ).toMatchObject({ executionOutcome: "unverified" })
    expect(
      mcpNotebookTelemetry(
        "run_cell",
        { buffer_id: 5, cell_id: "c" },
        result({ ran: false, skipped: true }),
      ),
    ).toMatchObject({ executionOutcome: "skipped" })
    expect(
      mcpNotebookTelemetry(
        "add_cell",
        { buffer_id: 5, run: true },
        result({ cellId: "new", ran: true }),
      ),
    ).toEqual({ notebookId: 5, cellId: "new", executionOutcome: "success" })
  })
  it("extracts bounded per-cell run outcomes for bulk apply without exporting content", () => {
    expect(
      mcpNotebookTelemetry(
        "apply_notebook_state",
        { buffer_id: 5 },
        result({
          runs: [
            { cellId: "ok", success: true, results: ["private rows"] },
            { cellId: "failed", success: false, error: "private SQL" },
            { cellId: "skipped", success: false, skipped: true },
          ],
        }),
      ),
    ).toEqual({
      notebookId: 5,
      cellExecutions: [
        { cellId: "ok", outcome: "success" },
        { cellId: "failed", outcome: "error" },
        { cellId: "skipped", outcome: "skipped" },
      ],
    })
  })
})

describe("MCP run outcome of a cancelled run", () => {
  // The outcome of a run whose result was dropped after its SQL was sent, by
  // its cause, in NOTEBOOK_CELL_EXECUTION's words for the same live run: a
  // run something else took the cell over from (a newer run, a chart, a
  // script, the cell's or the notebook's removal or unmount) is superseded, a
  // run whose result was cleared is unverified, and only a plain cancel (the
  // tool call's abort, the session's end) is cancelled. A new cause fails to
  // compile here until it has an outcome.
  const WHILE_RUNNING = {
    superseded: "superseded",
    mode_changed: "superseded",
    cell_deleted: "superseded",
    notebook_archived: "superseded",
    notebook_deleted: "superseded",
    notebook_left: "superseded",
    agent_switched: "superseded",
    script_running: "superseded",
    result_cleared: "unverified",
    cancelled: "cancelled",
  } satisfies Record<RunCancellation, NotebookExecutionOutcome>
  const causes = Object.keys(WHILE_RUNNING) as RunCancellation[]
  const outcomeOf = (name: string, args: object, output: object) =>
    mcpNotebookTelemetry(
      name,
      { buffer_id: 5, cell_id: "c", ...args },
      result(output),
    )

  it.each(causes)(
    "reports a run cancelled (%s) before its SQL was sent as cancelled",
    (cause) => {
      // Given a run stopped for this cause before anything was executed
      const summary = cancelledBeforeLaunchSummary(cause)

      // When run_cell, add_cell with run and apply_notebook_state report it
      const outcomes = [
        outcomeOf("run_cell", {}, summary).executionOutcome,
        outcomeOf(
          "add_cell",
          { run: true },
          { cellId: "c", ran: false, ...summary },
        ).executionOutcome,
        (
          outcomeOf(
            "apply_notebook_state",
            {},
            {
              runs: [{ cellId: "c", ...summary }],
            },
          ).cellExecutions as Array<{ outcome: string }>
        )[0].outcome,
      ]

      // Then each says it was cancelled
      expect(outcomes).toEqual(["cancelled", "cancelled", "cancelled"])
    },
  )

  it.each(causes)(
    "reports a run cancelled (%s) while its SQL ran by its cause",
    (cause) => {
      // Given a run whose result was dropped for this cause after its SQL
      // was sent
      const summary = {
        success: false,
        queryCount: 0,
        results: [],
        unverified: true,
        cancelled: cause,
        note: midRunCancellationNote(cause),
      }

      // When run_cell, add_cell with run and apply_notebook_state report it
      const outcomes = [
        outcomeOf("run_cell", {}, summary).executionOutcome,
        outcomeOf(
          "add_cell",
          { run: true },
          { cellId: "c", ran: false, ...summary },
        ).executionOutcome,
        (
          outcomeOf(
            "apply_notebook_state",
            {},
            {
              runs: [{ cellId: "c", ...summary }],
            },
          ).cellExecutions as Array<{ outcome: string }>
        )[0].outcome,
      ]

      // Then each reports the cause's outcome
      expect(outcomes).toEqual(Array(3).fill(WHILE_RUNNING[cause]))
    },
  )
})
