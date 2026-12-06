// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest"
import type { NotebookCell } from "../../../store/notebook"
import { serializeCell } from "../../../utils/ai/notebookSnapshot"
import {
  clearRenderReport,
  DRAWN_NEEDS_READ,
  setRenderReport,
} from "./renderReports"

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

  it("withholds what was drawn, not the problems, from a reader not allowed results", () => {
    // Given a gauge that drew a result value, with a problem about its columns
    const problems = [
      {
        message: 'column "v" is not in the result',
        severity: "error" as const,
      },
    ]
    setRenderReport(BUFFER_ID, cell.id, {
      kind: "visual",
      status: "drawn",
      drawn,
      problems: problems.map((problem) => ({ ...problem, structural: true })),
    })

    // When an agent without the 'read' permission reads the cell
    const report = getCell(cell, false)

    // Then it sees the problems and why `drawn` is withheld, not the value
    expect(report).toMatchObject({
      kind: "visual",
      status: "drawn",
      drawn_withheld: DRAWN_NEEDS_READ,
      problems,
    })
    expect(report).not.toHaveProperty("drawn")
    expect(JSON.stringify(report)).not.toContain("987654")
  })

  it("keeps diagnostic classification internal when sharing an authored setting error", () => {
    // Given a configuration-only report before any result has been loaded
    const problem = {
      severity: "error" as const,
      message: "Choose a value column.",
    }
    setRenderReport(BUFFER_ID, cell.id, {
      kind: "visual",
      status: "refused",
      drawn: {},
      problems: [{ ...problem, structural: true }],
    })
    // When the cell's configuration is inspected at either permission level
    for (const canRead of [true, false]) {
      // Then the caller receives only the wire fields
      expect(getCell(cell, canRead)?.problems).toEqual([problem])
    }
  })

  it("returns only the authored portion of a mixed diagnostic without read access", () => {
    // Given an example with only fixed text and no results
    const structural = "Choose a column."
    const message = `${structural} Additional explanation.`
    setRenderReport(BUFFER_ID, cell.id, {
      kind: "visual",
      status: "refused",
      drawn: {},
      problems: [{ message, structural, severity: "error" }],
    })
    // When inspecting the same diagnostic at either permission level
    // Then each receives exactly the permitted text.
    expect(getCell(cell, false)?.problems).toEqual([
      { message: structural, severity: "error" },
    ])
    expect(getCell(cell, true)?.problems).toEqual([
      { message, severity: "error" },
    ])
  })

  it.each(["chart", "custom", "visual"] as const)(
    "requires read by default for an unclassified %s diagnostic",
    (kind) => {
      // Given a new diagnostic containing only placeholder text, with no result
      setRenderReport(BUFFER_ID, cell.id, {
        kind,
        status: "refused",
        drawn: {},
        problems: [
          {
            severity: "warning",
            message: "Drawing details.",
            path: "placeholder",
          },
        ],
      })
      // When a caller inspects configuration metadata
      const problems = getCell(cell, false)?.problems
      // Then only the severity and the access requirement are public
      expect(problems).toEqual([
        {
          severity: "warning",
          message: "Read permission is required for this drawing detail.",
        },
      ])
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

      // Then both learn the option was applied and how each statement settled,
      // and only the reader allowed results learns how many rows each returned
      expect(withRead).toMatchObject({
        option_applied: true,
        statements: facts.statements,
      })
      expect(withoutRead).toMatchObject({
        option_applied: true,
        statements: [
          { statement: 0, status: "ok" },
          { statement: 1, status: "error" },
          { statement: 2, status: "empty" },
        ],
      })
      expect(JSON.stringify(withoutRead?.statements)).not.toContain("rows")
      // And neither gets drawn details, nor a note that they are withheld
      for (const report of [withRead, withoutRead]) {
        expect(report).not.toHaveProperty("drawn")
        expect(report).not.toHaveProperty("drawn_withheld")
      }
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
          references: undefined,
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
      // And, at either access level, has no drawn details
      for (const waiting of [report, getCell(customCell, false)]) {
        expect(waiting).toMatchObject({ status: "waiting" })
        expect(waiting).not.toHaveProperty("drawn")
        expect(waiting).not.toHaveProperty("drawn_withheld")
      }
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
      expect(withoutRead).toMatchObject({ drawn_withheld: DRAWN_NEEDS_READ })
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
    expect(getCell(cell, false)?.problems).toEqual([
      {
        message: "Read permission is required for this drawing detail.",
        severity: "error",
      },
    ])
  })

  it("has no report for a cell that has not drawn", () => {
    // Given a draw cell and a SQL cell that have not drawn since the page loaded
    // When an agent reads them, with or without 'read'
    // Then neither carries a report
    const sqlCell: NotebookCell = { ...cell, mode: undefined }
    for (const target of [cell, sqlCell])
      for (const canRead of [true, false])
        expect(getCell(target, canRead)).toBeUndefined()
  })
})
