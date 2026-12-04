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
