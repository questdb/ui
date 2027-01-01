import { expressions } from "../../../../test/variables"
import { describe, it, expect } from "vitest"
import type {
  CellResult,
  NotebookCell,
  NotebookSettings,
  SingleQueryResult,
} from "../../../../store/notebook"
import {
  buildCellClipboardPayload,
  parseCellClipboardPayload,
  serializeCellClipboardPayload,
  shouldRunAfterPaste,
} from "./cellClipboardPayload"

const sqlCell = (overrides: Partial<NotebookCell> = {}): NotebookCell => ({
  id: "source",
  position: 3,
  value: "SELECT * FROM trades",
  paneView: "editor_result",
  ...overrides,
})

const roundTrip = (cells: NotebookCell[], settings: NotebookSettings = {}) =>
  parseCellClipboardPayload(
    serializeCellClipboardPayload(buildCellClipboardPayload(cells, settings)),
  )

const resultOf = (...results: SingleQueryResult[]): CellResult => ({
  results,
  activeResultIndex: 0,
  timestamp: 1,
})

const rowsOf = (query: string): SingleQueryResult => ({
  type: "dql",
  query,
  columns: [],
  dataset: [],
  count: 0,
})

// A source cell in each state, and whether a paste of its copy runs it. The
// cell's SQL is "SELECT * FROM trades" unless the row says otherwise.
const RUN_AFTER_PASTE: [string, Partial<NotebookCell>, boolean][] = [
  [
    "a cell whose last run succeeded with its SQL",
    {
      lastRunStatus: "success",
      result: resultOf(rowsOf("SELECT * FROM trades")),
    },
    true,
  ],
  [
    "a script whose last run succeeded with its SQL",
    {
      value: "SELECT 1;\nSELECT 2;",
      lastRunStatus: "success",
      result: resultOf(rowsOf("SELECT 1"), rowsOf("SELECT 2")),
    },
    true,
  ],
  [
    "a cell whose result predates run history and matches its SQL",
    { result: resultOf(rowsOf("SELECT * FROM trades")) },
    true,
  ],
  [
    "a cell edited since its last run",
    { lastRunStatus: "success", result: resultOf(rowsOf("SELECT 1")) },
    false,
  ],
  [
    "a cell whose run the user stopped",
    {
      lastRunStatus: "cancelled",
      result: resultOf({
        type: "cancelled",
        query: "SELECT * FROM trades",
        reason: "user",
      }),
    },
    false,
  ],
  [
    "a cell whose last run failed",
    {
      lastRunStatus: "error",
      lastRunError: "table does not exist",
      result: resultOf({
        type: "error",
        query: "SELECT * FROM trades",
        error: "table does not exist",
      }),
    },
    false,
  ],
  [
    "a cell whose rows are not loaded to compare with its SQL",
    { lastRunStatus: "success" },
    false,
  ],
  ["a cell that never ran", {}, false],
  [
    "a chart, which fetches by itself",
    {
      mode: "draw",
      lastRunStatus: "success",
      result: resultOf(rowsOf("SELECT * FROM trades")),
    },
    false,
  ],
  [
    "a markdown cell",
    {
      type: "markdown",
      lastRunStatus: "success",
      result: resultOf(rowsOf("SELECT * FROM trades")),
    },
    false,
  ],
  // Copied while a run is in flight: the cell still holds the previous
  // run's stamp, of the SQL it held then, and the running and queued slots
  // hold the SQL of the run in flight, not its rows.
  [
    "a cell whose run is in flight",
    {
      lastRunStatus: "success",
      result: resultOf({ type: "running", query: "SELECT * FROM trades" }),
    },
    false,
  ],
  [
    "a script whose statements wait their turn",
    {
      value: "SELECT 1;\nSELECT 2;",
      lastRunStatus: "success",
      result: resultOf(
        { type: "running", query: "SELECT 1" },
        { type: "queued", query: "SELECT 2" },
      ),
    },
    false,
  ],
  [
    "a script whose first statement finished and the next still runs",
    {
      value: "SELECT 1;\nSELECT 2;",
      lastRunStatus: "success",
      result: resultOf(rowsOf("SELECT 1"), {
        type: "running",
        query: "SELECT 2",
      }),
    },
    false,
  ],
]

describe("cell clipboard payload", () => {
  it("carries the cell configuration, but not its rows or run history", () => {
    // Given a drawn cell with a result and run history
    const cell = sqlCell({
      name: "Trades",
      mode: "draw",
      autoRefresh: "5s",
      paneView: "result",
      chartConfig: { xColumn: "ts", queries: [{ type: "line", yColumns: [] }] },
      result: { results: [], activeResultIndex: 0, timestamp: 1 },
      lastRunStatus: "error",
      lastRunError: "boom",
    })

    // When the cell goes through the clipboard
    const payload = roundTrip([cell])

    // Then its configuration survives, but not its result or run history:
    // the pasted cell has not run in its new notebook
    const pasted = payload?.cells[0].cell
    expect(pasted).toMatchObject({
      value: "SELECT * FROM trades",
      name: "Trades",
      mode: "draw",
      autoRefresh: "5s",
      paneView: "result",
      chartConfig: { xColumn: "ts" },
    })
    expect(pasted).not.toHaveProperty("result")
    expect(pasted).not.toHaveProperty("lastRunStatus")
    expect(pasted).not.toHaveProperty("lastRunError")
  })

  it("copies a transferred chart without its wait for the transfer snapshot, in this tab and through the clipboard", () => {
    // Given a chart transferred from the editor, still waiting for its first
    // frame, fitted to its data on the x axis, with a reserved result pane
    const cell = sqlCell({
      mode: "draw",
      deferInitialDraw: true,
      reserveResultPane: true,
      chartConfig: {
        xColumn: "ts",
        queries: [{ type: "line", yColumns: ["price"] }],
        fitXAxisToData: true,
      },
    })

    // When it is copied in this tab, and through the clipboard
    const copied = buildCellClipboardPayload([cell], {}).cells[0].cell
    const received = roundTrip([cell])?.cells[0].cell

    // Then both copies draw like a new chart, and keep the chart's settings
    for (const pasted of [copied, received]) {
      expect(pasted).not.toHaveProperty("deferInitialDraw")
      expect(pasted).toMatchObject({
        mode: "draw",
        reserveResultPane: true,
        chartConfig: { fitXAxisToData: true },
      })
    }
  })

  it.each(RUN_AFTER_PASTE)(
    "runs a pasted copy of %s: %s",
    (_, overrides, expected) => {
      // Given a source cell in that state
      const cell = sqlCell(overrides)

      // When it is copied in this tab, and through the clipboard
      const copied = buildCellClipboardPayload([cell], {}).cells[0]
      const received = roundTrip([cell])?.cells[0]

      // Then both pastes run it only after a successful run of its SQL
      expect(shouldRunAfterPaste(copied)).toBe(expected)
      expect(received && shouldRunAfterPaste(received)).toBe(expected)
    },
  )

  it("takes no run history from a payload that carries one", () => {
    // Given a payload whose cell holds run history, as an earlier build
    // wrote it
    const serialized = JSON.stringify({
      format: "questdb.notebook.cells",
      version: 1,
      cells: [
        {
          cell: {
            ...sqlCell(),
            lastRunStatus: "success",
            lastRunError: "stale",
          },
        },
      ],
    })

    // When it is pasted
    const received = parseCellClipboardPayload(serialized)?.cells[0]

    // Then the cell lands without run history and is not run
    expect(received?.cell).not.toHaveProperty("lastRunStatus")
    expect(received?.cell).not.toHaveProperty("lastRunError")
    expect(received && shouldRunAfterPaste(received)).toBe(false)
  })

  it.each([
    ["a markdown cell", { type: "markdown" }],
    ["a chart", { mode: "draw" }],
  ] as const)("never runs %s a payload asks to run", (_, overrides) => {
    // Given a payload that asks to run a cell the paste must not run
    const serialized = JSON.stringify({
      format: "questdb.notebook.cells",
      version: 1,
      cells: [{ cell: sqlCell(overrides), runAfterPaste: true }],
    })

    // When it is pasted
    const received = parseCellClipboardPayload(serialized)?.cells[0]

    // Then the cell is not run
    expect(received && shouldRunAfterPaste(received)).toBe(false)
  })

  it("carries the grid width only from a grid notebook", () => {
    // Given the same layout in a grid and in a list notebook
    const layout = [{ i: "source", x: 0, y: 0, w: 6, h: 30 }]

    // When the cell goes through the clipboard from each notebook
    const fromGrid = roundTrip([sqlCell()], { layoutMode: "grid", layout })
    const fromList = roundTrip([sqlCell()], { layoutMode: "list", layout })

    // Then only the grid notebook gives a width
    expect(fromGrid?.cells[0].gridWidth).toBe(6)
    expect(fromList?.cells[0].gridWidth).toBeUndefined()
  })

  it("leaves variable definitions and values out of the clipboard", () => {
    // Given a cell that uses @to, and @to depends on @from
    const cell = sqlCell({ value: "SELECT * FROM trades WHERE ts < @to" })
    const settings: NotebookSettings = {
      variables: [
        { name: "from", kind: "expression", value: "now()" },
        { name: "unused", kind: "expression", value: "1" },
        { name: "to", kind: "expression", value: "@from + 1d" },
        { name: "top", kind: "expression", value: "10" },
      ],
    }

    // When the cell goes through the clipboard
    const payload = roundTrip([cell], settings)

    // Then only the cell travels, with its references unchanged
    expect(payload).not.toHaveProperty("variables")
    expect(payload?.cells[0].cell.value).toBe(cell.value)
    const serialized = serializeCellClipboardPayload(
      buildCellClipboardPayload([cell], settings),
    )
    expect(serialized).not.toContain("now()")
    expect(serialized).not.toContain("variables")
  })

  it("does not take variables for a markdown cell", () => {
    // Given a markdown cell that mentions a variable name
    const cell = sqlCell({ type: "markdown", value: "Uses @from" })
    const settings = { variables: expressions({ from: "now()" }) }

    // When the cell goes through the clipboard
    const payload = roundTrip([cell], settings)

    // Then no variable travels with it
    expect(payload).not.toHaveProperty("variables")
  })

  it("ignores variables in an older clipboard payload", () => {
    const serialized = serializeCellClipboardPayload(
      buildCellClipboardPayload([sqlCell()], {}),
    )
    const payload = parseCellClipboardPayload(
      JSON.stringify({
        ...JSON.parse(serialized),
        variables: [{ name: "bad", value: "(SELECT * FROM missing_table)" }],
      }),
    )
    expect(payload?.cells).toHaveLength(1)
    expect(payload).not.toHaveProperty("variables")
  })

  it.each([
    ["plain text", "SELECT 1"],
    ["an unknown format", JSON.stringify({ format: "other", version: 1 })],
    [
      "a malformed cell",
      JSON.stringify({
        format: "questdb.notebook.cells",
        version: 1,
        cells: [{ cell: { id: "a", value: 42 } }],
        variables: [],
      }),
    ],
  ])("rejects %s", (_, raw) => {
    // When foreign clipboard content is parsed
    const payload = parseCellClipboardPayload(raw)

    // Then it is not taken as cells
    expect(payload).toBeNull()
  })
})
