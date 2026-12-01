import { beforeEach, describe, expect, it } from "vitest"
import {
  cellsShowingResults,
  heldCellsNote,
  importHoldNote,
  importRunNote,
  planImportedNotebookRuns,
  planImportRuns,
} from "./importRunPlan"
import { clearStatementClassCache } from "../tools/permissions"
import type {
  CellMode,
  CellType,
  NotebookCell,
  NotebookVariable,
} from "../../store/notebook"
import type { RunStatus } from "../ai/runStatus"
import type { ValidateQueryResult } from "../questdb/types"

const cell = (id: string, value: string): NotebookCell =>
  ({ id, value, position: 0 }) as NotebookCell

// A stand-in for /sql/validate: SELECTs are DQL, everything else is a write.
const validate = (sql: string): Promise<ValidateQueryResult> =>
  Promise.resolve(
    /^\s*select/i.test(sql)
      ? ({ queryType: "SELECT", columns: [] } as unknown as ValidateQueryResult)
      : ({ queryType: "INSERT" } as unknown as ValidateQueryResult),
  )

beforeEach(() => clearStatementClassCache())

describe("cellsShowingResults", () => {
  it("keeps SQL cells with a run marker and drops the rest", () => {
    expect(
      cellsShowingResults([
        { id: "ran", lastRunStatus: "success" },
        { id: "failed", lastRunStatus: "error" },
        { id: "never", lastRunStatus: "none" },
        { id: "fresh" },
        { id: "chart", mode: "draw", lastRunStatus: "success" },
        { id: "prose", type: "markdown", lastRunStatus: "success" },
        { noId: true, lastRunStatus: "success" },
        null,
      ]),
    ).toEqual(["ran", "failed"])
  })

  it("tolerates a missing or malformed cell list", () => {
    expect(cellsShowingResults(undefined)).toEqual([])
    expect(cellsShowingResults("cells")).toEqual([])
  })
})

// Every run marker, kind and mode an exported cell can carry, and whether
// the cell was showing a result the import may run again. A new member of
// any of them fails to compile until it has a row.
const RUN_STATUS_SHOWED_RESULT = {
  success: true,
  error: true,
  cancelled: true,
  running: true,
  none: false,
} satisfies Record<RunStatus, boolean>
const CELL_TYPE_RUNS = { sql: true, markdown: false } satisfies Record<
  CellType,
  boolean
>
const CELL_MODE_RUNS = { run: true, draw: false } satisfies Record<
  CellMode,
  boolean
>

const exportedCellForms = Object.entries(RUN_STATUS_SHOWED_RESULT).flatMap(
  ([status, showed]) =>
    Object.entries(CELL_TYPE_RUNS).flatMap(([type, typeRuns]) =>
      Object.entries(CELL_MODE_RUNS).map(([mode, modeRuns]) => ({
        status,
        type,
        mode,
        candidate: showed && typeRuns && modeRuns,
      })),
    ),
)

describe("cellsShowingResults over every exported cell form", () => {
  it.each(exportedCellForms)(
    "a $type cell in $mode mode with lastRunStatus $status is a candidate: $candidate",
    ({ status, type, mode, candidate }) => {
      // Given an exported cell of this form
      const raw = { id: "c", type, mode, lastRunStatus: status }

      // When the import reads which cells were showing a result
      const candidates = cellsShowingResults([raw])

      // Then only a SQL grid cell with a run marker is a candidate
      expect(candidates).toEqual(candidate ? ["c"] : [])
    },
  )
})

describe("planImportRuns", () => {
  it("runs read-only candidates and holds the ones with DDL/DML", async () => {
    const plan = await planImportRuns(
      [
        cell("a", "select 1;"),
        cell("b", "select 2; insert into t values (1);"),
        cell("c", "create table x (ts timestamp);"),
        cell("d", "select 3;"),
        cell("e", "   "),
      ],
      ["a", "b", "c", "e"],
      validate,
    )
    expect(plan).toEqual({ run: ["a"], held: ["b", "c"], unchecked: [] })
  })

  it("runs a cell whose statement validate rejects as invalid", async () => {
    // Given a DQL statement next to one the server reports as invalid
    const plan = await planImportRuns(
      [cell("a", "select 1; selec 2;")],
      ["a"],
      (sql) =>
        /^\s*selec\s/i.test(sql)
          ? Promise.resolve({
              error: "Invalid column",
              position: 0,
            } as unknown as ValidateQueryResult)
          : validate(sql),
    )
    // Then it runs, as the auto-run gate lets it: the invalid statement is
    // reported by the run, never executed
    expect(plan).toEqual({ run: ["a"], held: [], unchecked: [] })
  })

  it("holds a cell that could not be checked, apart from DDL/DML", async () => {
    // Given the validate request fails (server unreachable, 5xx, 401)
    const plan = await planImportRuns(
      [cell("a", "select 1;"), cell("b", "select 2; select 3;")],
      ["a", "b"],
      () => Promise.reject(new Error("offline")),
    )
    // Then the cells are held as unchecked, not as DDL/DML
    expect(plan).toEqual({ run: [], held: [], unchecked: ["a", "b"] })
  })
})

describe("heldCellsNote", () => {
  it("agrees in number", () => {
    expect(heldCellsNote(1)).toBe(
      "1 cell containing DDL/DML was not run automatically.",
    )
    expect(heldCellsNote(3)).toBe(
      "3 cells containing DDL/DML were not run automatically.",
    )
  })
})

describe("importHoldNote", () => {
  it("names DDL/DML and unchecked cells separately", () => {
    expect(importHoldNote({ held: 0, unchecked: 0 })).toBe("")
    expect(importHoldNote({ held: 2, unchecked: 0 })).toBe(
      "2 cells containing DDL/DML were not run automatically.",
    )
    expect(importHoldNote({ held: 0, unchecked: 1 })).toBe(
      "1 cell could not be checked for DDL/DML and was not run automatically.",
    )
    expect(importHoldNote({ held: 1, unchecked: 3 })).toBe(
      "1 cell containing DDL/DML was not run automatically. " +
        "3 cells could not be checked for DDL/DML and were not run automatically.",
    )
  })
})

describe("planImportedNotebookRuns", () => {
  it("checks each notebook with its own variables and asks for runs only where a cell runs", async () => {
    // Given two imported notebooks with their own variables, the second with
    // a write only
    const checkedWith: Array<NotebookVariable[] | undefined> = []
    const notebooks = [
      {
        bufferId: 11,
        view: {
          cells: [
            cell("a", "select 1;"),
            cell("b", "insert into t values(1);"),
          ],
          settings: { variables: [{ name: "x", value: "1" }] },
        },
        candidateIds: ["a", "b"],
      },
      {
        bufferId: 12,
        view: { cells: [cell("c", "create table t (x int);")] },
        candidateIds: ["c"],
      },
    ]

    // When the import plans them
    const plan = await planImportedNotebookRuns(notebooks, (variables) => {
      checkedWith.push(variables)
      return validate
    })

    // Then the first asks for its read-only cell, the second for nothing,
    // and both writes are held
    expect(plan).toEqual({
      requests: [{ bufferId: 11, cellIds: ["a"] }],
      held: 2,
      unchecked: 0,
    })
    expect(checkedWith).toEqual([[{ name: "x", value: "1" }], undefined])
  })
})

describe("importRunNote", () => {
  it.each([
    {
      name: "nothing to say",
      requests: [],
      requestsSaved: true,
      held: 0,
      unchecked: 0,
      note: "",
    },
    {
      name: "one cell in one notebook",
      requests: [{ bufferId: 1, cellIds: ["a"] }],
      requestsSaved: true,
      held: 0,
      unchecked: 0,
      note: "1 cell that was showing a result will run when you open its notebook.",
    },
    {
      name: "cells in one notebook",
      requests: [{ bufferId: 1, cellIds: ["a", "b", "c"] }],
      requestsSaved: true,
      held: 0,
      unchecked: 0,
      note: "3 cells that were showing a result will run when you open their notebook.",
    },
    {
      name: "cells in several notebooks, with held ones",
      requests: [
        { bufferId: 1, cellIds: ["a"] },
        { bufferId: 2, cellIds: ["b"] },
      ],
      requestsSaved: true,
      held: 1,
      unchecked: 2,
      note:
        "2 cells that were showing a result will run when you open their notebooks. " +
        "1 cell containing DDL/DML was not run automatically. " +
        "2 cells could not be checked for DDL/DML and were not run automatically.",
    },
    {
      name: "requests that could not be stored",
      requests: [{ bufferId: 1, cellIds: ["a", "b"] }],
      requestsSaved: false,
      held: 1,
      unchecked: 0,
      note:
        "2 cells that were showing a result were not run automatically. " +
        "1 cell containing DDL/DML was not run automatically.",
    },
  ])("says $name", ({ requests, requestsSaved, held, unchecked, note }) => {
    // Given the import's plan; When its note is written; Then it reads so
    expect(importRunNote({ requests, requestsSaved, held, unchecked })).toBe(
      note,
    )
  })
})
