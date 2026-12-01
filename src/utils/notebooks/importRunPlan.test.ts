import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  cellsShowingResults,
  heldCellsNote,
  IMPORT_CHECK_MAX_IN_FLIGHT,
  IMPORT_CHECK_TIMEOUT_MS,
  importHoldNote,
  importRunNote,
  planImportedNotebookRuns,
  planImportRuns,
  type ImportRunPlan,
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
const validation = (sql: string): ValidateQueryResult =>
  /^\s*select/i.test(sql)
    ? ({ queryType: "SELECT", columns: [] } as unknown as ValidateQueryResult)
    : ({ queryType: "INSERT" } as unknown as ValidateQueryResult)
const validate = (sql: string): Promise<ValidateQueryResult> =>
  Promise.resolve(validation(sql))

type HeldRequest = {
  sql: string
  signal?: AbortSignal
  settled: boolean
  answer: () => void
  fail: () => void
}

// /sql/validate held until the test answers or fails each request. An
// aborted request fails, as a fetch does.
const heldServer = () => {
  const requests: HeldRequest[] = []
  const validate = (sql: string, signal?: AbortSignal) =>
    new Promise<ValidateQueryResult>((resolve, reject) => {
      const request: HeldRequest = {
        sql,
        signal,
        settled: false,
        answer: () => {
          request.settled = true
          resolve(validation(sql))
        },
        fail: () => {
          request.settled = true
          reject(new Error("offline"))
        },
      }
      requests.push(request)
      signal?.addEventListener("abort", () => {
        request.settled = true
        reject(signal.reason)
      })
    })
  const inFlight = () => requests.filter((request) => !request.settled)
  return { validate, requests, inFlight }
}

// An imported notebook whose cells were all showing a result.
const importedNotebook = (bufferId: number, cells: NotebookCell[]) => ({
  bufferId,
  view: { cells },
  candidateIds: cells.map(({ id }) => id),
})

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

describe("the import's check of the cells", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("checks the cells of every imported notebook at once, a bounded number of requests at a time", async () => {
    // Given two imported notebooks, each with more cells that were showing a
    // result than requests are sent at once
    const server = heldServer()
    const notebooks = [1, 2].map((bufferId) =>
      importedNotebook(
        bufferId,
        Array.from({ length: IMPORT_CHECK_MAX_IN_FLIGHT + 1 }, (_, index) =>
          cell(`${bufferId}-${index}`, `select ${bufferId * 100 + index};`),
        ),
      ),
    )
    const total = 2 * (IMPORT_CHECK_MAX_IN_FLIGHT + 1)

    // When the import plans them, and the server answers the latest request
    // first, one at a time
    const planning = planImportedNotebookRuns(notebooks, () => server.validate)

    // Then more than one request is sent at once, and never more than the
    // bound: each answer lets the next cell's request go
    expect(IMPORT_CHECK_MAX_IN_FLIGHT).toBeGreaterThan(1)
    for (let answered = 0; answered < total; answered++) {
      await vi.waitFor(() =>
        expect(server.inFlight()).toHaveLength(
          Math.min(IMPORT_CHECK_MAX_IN_FLIGHT, total - answered),
        ),
      )
      server.inFlight()[server.inFlight().length - 1].answer()
    }

    // And every cell was checked once, and the plan keeps the cells' order
    expect(server.requests).toHaveLength(total)
    expect(await planning).toEqual({
      requests: notebooks.map(({ bufferId, candidateIds }) => ({
        bufferId,
        cellIds: candidateIds,
      })),
      held: 0,
      unchecked: 0,
    })
  })

  it("gives each request its deadline from when it is sent, then aborts it and counts its cell as not checked", async () => {
    // Given a server that never answers, and one cell more than requests
    // are sent at once
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const server = heldServer()
    const cells = Array.from(
      { length: IMPORT_CHECK_MAX_IN_FLIGHT + 1 },
      (_, index) => cell(`c${index}`, `select ${index};`),
    )

    // When the import plans the notebook
    let plan: unknown
    void planImportedNotebookRuns(
      [importedNotebook(1, cells)],
      () => server.validate,
    ).then((planned) => {
      plan = planned
    })

    // Then the first requests are sent; just before their deadline none is
    // aborted and the last cell still waits
    await vi.advanceTimersByTimeAsync(0)
    expect(server.requests).toHaveLength(IMPORT_CHECK_MAX_IN_FLIGHT)
    await vi.advanceTimersByTimeAsync(IMPORT_CHECK_TIMEOUT_MS - 1)
    expect(server.requests.map(({ signal }) => signal?.aborted)).toEqual(
      Array<boolean>(IMPORT_CHECK_MAX_IN_FLIGHT).fill(false),
    )

    // And at their deadline they are aborted, which lets the last cell's
    // request go with a deadline of its own
    await vi.advanceTimersByTimeAsync(1)
    expect(server.requests.map(({ signal }) => signal?.aborted)).toEqual([
      ...Array<boolean>(IMPORT_CHECK_MAX_IN_FLIGHT).fill(true),
      false,
    ])
    expect(plan).toBeUndefined()

    // And once that one passes too, no cell could be checked
    await vi.advanceTimersByTimeAsync(IMPORT_CHECK_TIMEOUT_MS - 1)
    expect(server.requests[IMPORT_CHECK_MAX_IN_FLIGHT].signal?.aborted).toBe(
      false,
    )
    await vi.advanceTimersByTimeAsync(1)
    expect(server.requests[IMPORT_CHECK_MAX_IN_FLIGHT].signal?.aborted).toBe(
      true,
    )
    expect(plan).toEqual({
      requests: [],
      held: 0,
      unchecked: IMPORT_CHECK_MAX_IN_FLIGHT + 1,
    })
  })

  // Every way the check can leave a cell, and what the user is told about
  // it. A new kind of plan fails to compile until it has its rows here.
  const CHECK_OUTCOMES = {
    run: [
      {
        cause: "the server says it only reads",
        sql: "select 1;",
        respond: (request: HeldRequest) => request.answer(),
        note: "1 cell that was showing a result will run when you open its notebook.",
      },
    ],
    held: [
      {
        cause: "the server says it writes",
        sql: "insert into t values (1);",
        respond: (request: HeldRequest) => request.answer(),
        note: "1 cell containing DDL/DML was not run automatically.",
      },
    ],
    unchecked: [
      {
        cause: "the request fails",
        sql: "select 1;",
        respond: (request: HeldRequest) => request.fail(),
        note: "1 cell could not be checked for DDL/DML and was not run automatically.",
      },
      {
        cause: "the server does not answer before the deadline",
        sql: "select 1;",
        respond: () => undefined,
        note: "1 cell could not be checked for DDL/DML and was not run automatically.",
      },
    ],
  } satisfies Record<
    keyof ImportRunPlan,
    Array<{
      cause: string
      sql: string
      respond: (request: HeldRequest) => void
      note: string
    }>
  >

  const checkOutcomeCases = Object.entries(CHECK_OUTCOMES).flatMap(
    ([outcome, rows]) => rows.map((row) => ({ outcome, ...row })),
  )

  it.each(checkOutcomeCases)(
    "plans a cell as $outcome when $cause, and the note says so",
    async ({ outcome, sql, respond, note }) => {
      // Given an imported notebook with one cell that was showing a result
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      const server = heldServer()
      const planning = planImportedNotebookRuns(
        [importedNotebook(1, [cell("c", sql)])],
        () => server.validate,
      )

      // When the server responds so to its check, and the deadline passes
      await vi.advanceTimersByTimeAsync(0)
      respond(server.requests[0])
      await vi.advanceTimersByTimeAsync(IMPORT_CHECK_TIMEOUT_MS)
      const plan = await planning

      // Then the cell is planned so, and the note on it says so
      expect(plan).toEqual({
        requests: outcome === "run" ? [{ bufferId: 1, cellIds: ["c"] }] : [],
        held: outcome === "held" ? 1 : 0,
        unchecked: outcome === "unchecked" ? 1 : 0,
      })
      expect(importRunNote({ ...plan, requestsSaved: true })).toBe(note)
    },
  )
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
