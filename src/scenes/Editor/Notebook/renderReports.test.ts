// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { READ_DETAILS_WITHHELD } from "../../../utils/tools/agentReadPolicy"
import { CHART_TYPES, VISUAL_TYPES } from "./CellChart/chartTypes"
import type { NotebookCell } from "../../../store/notebook"
import { serializeCell } from "../../../utils/ai/notebookSnapshot"
import { clearRenderReport, setRenderReport } from "./renderReports"
import type { DrawStatus } from "./drawOutcome"

const BUFFER_ID = 7

const cell: NotebookCell = {
  id: "c1",
  position: 0,
  value: "SELECT salary FROM payroll LIMIT 1",
  mode: "draw",
}

const getCell = (target: NotebookCell, canReadResults: boolean) =>
  serializeCell(
    [target],
    target.id,
    BUFFER_ID,
    false,
    undefined,
    "loaded",
    canReadResults,
  ).render_report

afterEach(() => clearRenderReport(BUFFER_ID, cell.id))

describe("render report on the agent wire", () => {
  const drawn = { type: "gauge", value: 987654.321, min: 0, max: 1e6 }

  it("gives a reader allowed results the whole report", () => {
    // Given a gauge that drew a result value
    setRenderReport(BUFFER_ID, cell.id, {
      kind: "visual",
      status: "drawn",
      drawn,
      problems: [],
    })

    // When an agent with the 'read' permission reads the cell
    const report = getCell(cell, true)

    // Then it sees what was drawn, values included
    expect(report).toMatchObject({
      kind: "visual",
      status: "drawn",
      drawn,
      problems: [],
    })
  })

  it("explains a stale chart report and keeps its age across reads", () => {
    vi.useFakeTimers()
    try {
      // Given a chart that last drew for different inputs
      setRenderReport(BUFFER_ID, cell.id, {
        kind: "chart",
        status: "drawn",
        visualSource: {
          statements: [{ sql: "SELECT 1", binding: "" }],
          formats: undefined,
        },
        drawn: { points: 1 },
        problems: [],
      })
      vi.advanceTimersByTime(10_000)

      // When the agent reads the invalidated report without a new draw
      const first = getCell(cell, true)
      vi.advanceTimersByTime(3_000)
      const later = getCell(cell, true)

      // Then the status explains how to request a new draw and ages normally
      expect(first).toMatchObject({ status: "waiting", seconds_ago: 0 })
      expect(first?.problems[0]?.message).toContain("set_cell_maximized")
      expect(later).toEqual({ ...first, seconds_ago: 3 })
      expect(getCell(cell, false)).not.toHaveProperty("status")
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ...CHART_TYPES.map((type) => ({ type, kind: "chart" as const })),
    ...VISUAL_TYPES.map((type) => ({ type, kind: "visual" as const })),
    { type: "custom", kind: "custom" as const },
  ])(
    "projects $type from the stored configuration alone without Read",
    ({ type, kind }) => {
      // Given the same configured cell with or without a current drawing
      const target: NotebookCell = {
        ...cell,
        chartConfig: {
          xColumn: null,
          queries: [],
          ...(kind === "visual" && {
            visual: { type },
          }),
          ...(kind === "custom" && { custom: { option: {} } }),
        },
      }
      const before = getCell(target, false)
      const states = [
        "waiting",
        "blocked",
        "cancelled",
        "failed",
        "empty",
        "refused",
        "drawn",
      ] as const satisfies readonly DrawStatus[]

      // When the configured chart reaches each state with a renderer report.
      for (const status of states) {
        setRenderReport(BUFFER_ID, cell.id, {
          kind,
          status,
          drawn: status === "drawn" ? drawn : {},
          problems: [
            { severity: "warning", message: "Example runtime notice" },
            {
              severity: "error",
              message: "Example runtime diagnostic",
              structural: true,
            },
          ],
        })
        // Then only an agent with Read can observe which state was reached.
        expect(getCell(target, false), status).toEqual(before)
      }
      expect(before).toEqual({
        kind,
        read_withheld: READ_DETAILS_WITHHELD,
        problems: [],
      })
      expect(getCell(target, true)?.status).toBe("drawn")
    },
  )

  describe("a custom chart", () => {
    const customCell: NotebookCell = {
      ...cell,
      chartConfig: { xColumn: null, queries: [], custom: { option: {} } },
    }
    const facts = {
      optionApplied: true,
      statements: [
        { statement: 0, status: "ok" as const, rows: 3 },
        { statement: 1, status: "error" as const },
        { statement: 2, status: "empty" as const, rows: 0 },
      ],
    }

    it("reports whether its option was applied and each statement's outcome, rows only with read", () => {
      // Given a custom chart whose option ECharts applied over three statements
      setRenderReport(BUFFER_ID, cell.id, {
        kind: "custom",
        status: "drawn",
        drawn: {},
        problems: [],
        custom: facts,
      })

      // When agents with and without the 'read' permission read the cell
      const withRead = getCell(customCell, true)
      const withoutRead = getCell(customCell, false)

      expect(withRead).toMatchObject({
        option_applied: true,
        statements: facts.statements,
      })
      expect(withRead).not.toHaveProperty("drawn")
      expect(withoutRead).toEqual({
        kind: "custom",
        read_withheld: READ_DETAILS_WITHHELD,
        problems: [],
      })
    })

    it("keeps status as the pane's status, apart from the applied option", () => {
      // Given a pane that shows the chart while ECharts has not applied the
      // option for the current inputs yet
      setRenderReport(BUFFER_ID, cell.id, {
        kind: "custom",
        status: "drawn",
        drawn: {},
        problems: [],
        custom: { optionApplied: false, statements: [] },
      })

      // When an agent reads the cell
      // Then status describes the pane and option_applied the renderer
      expect(getCell(customCell, true)).toMatchObject({
        status: "drawn",
        option_applied: false,
      })
    })

    it("does not claim an applied option for a report of other inputs", () => {
      // Given an applied custom option reported for SQL the cell no longer holds
      setRenderReport(BUFFER_ID, cell.id, {
        kind: "custom",
        visualSource: {
          statements: [{ sql: "SELECT 1", binding: "" }],
          formats: undefined,
          chartConfig: customCell.chartConfig,
        },
        status: "drawn",
        drawn: {},
        problems: [],
        custom: facts,
      })

      // When an agent reads the cell
      const report = getCell(customCell, true)

      // Then the report waits for a draw of the current inputs
      expect(report).toMatchObject({ status: "waiting", option_applied: false })
      expect(report).not.toHaveProperty("statements")
      expect(report).not.toHaveProperty("drawn")
      expect(getCell(customCell, false)).not.toHaveProperty("status")
    })

    it("is the only kind that reports an applied option, and the only one without drawn details", () => {
      // Given a preset chart's report
      setRenderReport(BUFFER_ID, cell.id, {
        kind: "chart",
        status: "drawn",
        drawn: { series: 1 },
        problems: [],
      })

      // When agents with and without the 'read' permission read the cell
      const withRead = getCell(cell, true)
      const withoutRead = getCell(cell, false)

      // Then neither gets option_applied, and drawn details follow read access
      expect(withRead).not.toHaveProperty("option_applied")
      expect(withoutRead).not.toHaveProperty("option_applied")
      expect(withRead).toMatchObject({ drawn: { series: 1 } })
      expect(withRead).not.toHaveProperty("drawn_withheld")
      expect(withoutRead).toMatchObject({
        read_withheld: READ_DETAILS_WITHHELD,
      })
      expect(withoutRead).not.toHaveProperty("drawn")
    })
  })

  it("shares a diagnostic that names a result value only as its configuration message", () => {
    // Given a diagnostic whose pane message names a value read from the rows
    const wireMessage =
      "A column reference filled from query results is missing."
    setRenderReport(BUFFER_ID, cell.id, {
      kind: "custom",
      status: "refused",
      drawn: {},
      problems: [
        {
          path: "series[0].dataset",
          message: 'Column "987654" is not in dataset "q0".',
          wireMessage,
          severity: "error",
        },
      ],
    })

    // When agents with and without the 'read' permission read the cell
    // Then neither receives the value: one gets the configuration message
    expect(getCell(cell, true)?.problems).toEqual([
      { path: "series[0].dataset", message: wireMessage, severity: "error" },
    ])
    expect(getCell(cell, false)?.problems).toEqual([])
  })

  it("retains authored missing-dataset diagnostics without any renderer", () => {
    const customCell: NotebookCell = {
      ...cell,
      chartConfig: {
        xColumn: null,
        queries: [],
        custom: { option: { series: [{ type: "bar", datasetId: "missing" }] } },
      },
    }
    expect(getCell(customCell, false)?.problems).toEqual([
      {
        path: "series[0].dataset",
        message:
          'Dataset "missing" was not found. Choose an existing dataset or restore its query.',
        severity: "error",
      },
    ])
  })

  it("reports configured draw mode before any frame only when Read is off", () => {
    const sqlCell: NotebookCell = { ...cell, mode: undefined }
    expect(getCell(cell, true)).toBeUndefined()
    expect(getCell(cell, false)?.read_withheld).toBe(READ_DETAILS_WITHHELD)
    expect(getCell(sqlCell, false)).toBeUndefined()
  })
})
