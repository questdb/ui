// @vitest-environment jsdom
import { Provider } from "react-redux"
import { createStore } from "redux"
import { rootReducer } from "../../../../store"
import React from "react"
import { act, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import type {
  NotebookCell,
  SingleQueryResult,
} from "../../../../store/notebook"
import {
  NotebookProvider,
  useNotebookActions,
  type NotebookActions,
} from "../NotebookProvider"
import {
  useNotebookState,
  type NotebookState,
} from "../../../../test/notebookState"
import { __resetNotebookUndoHistoryForTests } from "../undo/notebookUndoHistory"
import { dispatchTool } from "../../../../utils/tools/dispatch"
import {
  clearStatementClassCache,
  type Permissions,
} from "../../../../utils/tools/permissions"
import { questClient } from "../../../../utils/questdb/queryClient"
import type { ValidateQueryResult } from "../../../../utils/questdb/types"
import { useCellEditActions } from "./useCellEditActions"
import { buildCellClipboardPayload } from "./cellClipboardPayload"
import { cellsToPaste } from "./copiedCellsStore"

const toast = vi.hoisted(() => ({
  success: vi.fn(() => "toast"),
  warning: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  dismiss: vi.fn(),
}))
vi.mock("../../../../components/Toast", () => ({ toast }))

// The real provider, store and execution, with storage and the server
// stubbed.
vi.mock("../../../../store/notebookResults", () => ({
  loadSnapshotCellIds: () => Promise.resolve([]),
  deleteCellSnapshot: () => Promise.resolve(),
  loadCellSnapshot: () => Promise.resolve(undefined),
  copyNotebookSnapshots: () => Promise.resolve(0),
  pinNotebookSnapshots: vi.fn(),
  pruneToRecentNotebooks: () => Promise.resolve(),
  saveCellSnapshot: () => Promise.resolve(true),
}))
vi.mock("../useNotebookPersistence", () => ({
  useNotebookPersistence: () => ({
    persistCells: () => Promise.resolve(),
    persistImmediately: () => Promise.resolve(),
    persistDebounced: () => undefined,
    setVariableSettingsReader: () => undefined,
  }),
}))

const BUFFER_ID = 71

const PERMISSION_LEVELS: Permissions[] = [
  { grantSchemaAccess: true, read: false, write: false },
  { grantSchemaAccess: true, read: true, write: false },
  { grantSchemaAccess: true, read: true, write: true },
]

const probe: {
  cells?: NotebookCell[]
  runningCellIds?: NotebookState["runningCellIds"]
  actions?: NotebookActions
  edits?: ReturnType<typeof useCellEditActions>
} = {}

const Probe = () => {
  probe.actions = useNotebookActions()
  probe.edits = useCellEditActions()
  const { cells, runningCellIds } = useNotebookState()
  probe.cells = cells
  probe.runningCellIds = runningCellIds
  return null
}

const mountNotebook = () =>
  renderComponent(
    <Provider store={createStore(rootReducer)}>
      <NotebookProvider
        bufferId={BUFFER_ID}
        initialState={{
          cells: [{ id: "a", position: 0, value: "SELECT 'a'" }],
          settings: { variables: [] },
        }}
      >
        <Probe />
      </NotebookProvider>
    </Provider>,
  )

const readByAgent = async (
  tool: "get_cell" | "list_cells",
  cellId: string,
  permissions: Permissions,
) => {
  const response = await dispatchTool(
    tool,
    { buffer_id: BUFFER_ID, cell_id: cellId },
    {} as Parameters<typeof dispatchTool>[2],
    () => undefined,
    permissions,
    () => Promise.resolve({ query: "", columns: [], timestamp: 0 }),
  )
  const content = JSON.parse(response.content) as
    | { last_run_status: string; last_run_error_summary?: string }
    | { cells: { id: string; last_run_status: string }[] }
  return "cells" in content
    ? content.cells.find((cell) => cell.id === cellId)
    : content
}

const rowsOf = (query: string): SingleQueryResult => ({
  type: "dql",
  query,
  columns: [],
  dataset: [],
  count: 0,
})

const resultOf = (result: SingleQueryResult): NotebookCell["result"] => ({
  results: [result],
  activeResultIndex: 0,
  timestamp: 1,
})

// A source cell whose last run of its SQL ended with the given result.
const ranCell = (
  value: string,
  result: SingleQueryResult,
  lastRunStatus: NotebookCell["lastRunStatus"],
  lastRunError?: string,
): NotebookCell => ({
  id: "source",
  position: 0,
  value,
  lastRunStatus,
  ...(lastRunError ? { lastRunError } : {}),
  result: resultOf(result),
})

// What the server's validation says of a read, and of a write.
const READ: ValidateQueryResult = { query: "", columns: [], timestamp: 0 }
const WRITE: ValidateQueryResult = { queryType: "CREATE TABLE" }

beforeEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
  clearStatementClassCache()
  __resetNotebookUndoHistoryForTests()
})

describe("a pasted cell, as the agent reads it", () => {
  it.each([
    {
      pastedCell: "uses a variable this notebook does not declare",
      source: ranCell(
        "SELECT * FROM trades WHERE symbol = @sym",
        rowsOf("SELECT * FROM trades WHERE symbol = @sym"),
        "success",
      ),
      validate: () => Promise.resolve(READ),
      notRun: () =>
        expect(toast.warning).toHaveBeenCalledWith(
          expect.stringContaining("@sym"),
          expect.anything(),
        ),
    },
    {
      pastedCell: "holds DDL, which the paste does not run",
      source: ranCell(
        "CREATE TABLE pasted_t (x INT)",
        { type: "ddl", query: "CREATE TABLE pasted_t (x INT)" },
        "success",
      ),
      validate: () => Promise.resolve(WRITE),
      notRun: () =>
        expect(toast.info).toHaveBeenCalledWith(
          "The pasted cell has DDL/DML statements, so it was not run.",
          expect.anything(),
        ),
    },
    {
      pastedCell: "could not be checked before its run",
      source: ranCell("SELECT 1", rowsOf("SELECT 1"), "success"),
      validate: () => Promise.reject(new Error("network down")),
      notRun: () =>
        expect(toast.warning).toHaveBeenCalledWith(
          "The pasted cell could not be checked, so it was not run.",
          expect.anything(),
        ),
    },
    {
      pastedCell: "failed in its source notebook",
      source: ranCell(
        "SELECT * FROM missing_table",
        {
          type: "error",
          query: "SELECT * FROM missing_table",
          error: "table does not exist",
        },
        "error",
        "table does not exist",
      ),
      validate: () => Promise.resolve(READ),
      notRun: () => undefined,
    },
  ])(
    "reports no run for a pasted cell that $pastedCell",
    async ({ source, validate, notRun }) => {
      // Given a notebook, and a copy of a cell that ran in another notebook
      vi.spyOn(questClient, "validateQuery").mockImplementation(validate)
      const queryRaw = vi.spyOn(questClient, "queryRaw")
      mountNotebook()
      const copied = buildCellClipboardPayload([source], {})

      // When the user pastes it, and the paste does not run it
      act(() => probe.edits?.pasteCells(copied, "a", "shortcut"))
      await waitFor(notRun)
      const pasted = probe.cells?.find((cell) => cell.id !== "a")

      // Then the agent reads that the pasted cell has not run, at every
      // permission level
      expect(queryRaw).not.toHaveBeenCalled()
      for (const permissions of PERMISSION_LEVELS) {
        for (const tool of ["get_cell", "list_cells"] as const) {
          const read = await readByAgent(tool, pasted?.id ?? "", permissions)
          if (permissions.read)
            expect(read).toMatchObject({ last_run_status: "none" })
          else expect(read).not.toHaveProperty("last_run_status")
          expect(read).not.toHaveProperty("last_run_error_summary")
        }
      }
    },
  )

  it("reports the outcome of the paste's own run", async () => {
    // Given a copy of a cell whose last run succeeded with its SQL
    vi.spyOn(questClient, "validateQuery").mockResolvedValue(READ)
    const queryRaw = vi.spyOn(questClient, "queryRaw").mockImplementation(((
      query: string,
    ) => ({
      promise: Promise.resolve({
        type: "dql",
        query,
        columns: [{ name: "x", type: "INT" }],
        dataset: [[1]],
        count: 1,
        timestamp: 0,
      }),
      queryId: 1,
    })) as unknown as typeof questClient.queryRaw)
    mountNotebook()
    const copied = buildCellClipboardPayload(
      [ranCell("SELECT 1 AS x", rowsOf("SELECT 1 AS x"), "success")],
      {},
    )

    // When the user pastes it in this notebook
    act(() => probe.edits?.pasteCells(copied, "a", "shortcut"))
    const pasted = probe.cells?.find((cell) => cell.id !== "a")

    // Then the paste runs its SQL, and the agent reads that run's outcome
    await waitFor(() =>
      expect(
        probe.cells?.find((cell) => cell.id === pasted?.id)?.lastRunStatus,
      ).toBe("success"),
    )
    expect(queryRaw.mock.calls.map(([query]) => query)).toEqual([
      "SELECT 1 AS x",
    ])
    await expect(
      readByAgent("get_cell", pasted?.id ?? "", PERMISSION_LEVELS[0]),
    ).resolves.not.toHaveProperty("last_run_status")
    await expect(
      readByAgent("get_cell", pasted?.id ?? "", PERMISSION_LEVELS[1]),
    ).resolves.toMatchObject({ last_run_status: "success" })
  })
})

// A server that holds every query until the test answers it with rows, or
// with an error when given one. It answers a stopped query with an error, as
// QuestDB does.
const server = {
  sent: [] as string[],
  held: new Map<number, (error?: string) => void>(),
}

const holdQueries = () => {
  server.sent = []
  server.held.clear()
  let nextQueryId = 1
  vi.spyOn(questClient, "validateQuery").mockResolvedValue(READ)
  vi.spyOn(questClient, "queryRaw").mockImplementation(((sql: string) => {
    const queryId = nextQueryId++
    server.sent.push(sql)
    const promise = new Promise((resolve, reject) =>
      server.held.set(queryId, (error) =>
        error === undefined
          ? resolve({
              type: "dql",
              query: sql,
              columns: [{ name: "x", type: "INT" }],
              dataset: [[1]],
              count: 1,
              timestamp: 0,
            })
          : reject({ type: "error", query: sql, error, position: 0 }),
      ),
    )
    return { promise, queryId }
  }) as unknown as typeof questClient.queryRaw)
  vi.spyOn(questClient, "abort").mockImplementation((queryId) => {
    if (queryId === undefined) return
    server.held.get(queryId)?.("Cancelled by user")
    server.held.delete(queryId)
  })
}

const answerHeldQueries = (error?: string) => {
  server.held.forEach((answer) => answer(error))
  server.held.clear()
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}

const waitUntilNoCellRuns = () =>
  waitFor(() => expect(probe.runningCellIds?.size).toBe(0))

// What the user does to the source cell, in order: edit its SQL, run it,
// copy it, stop its run, or let the server answer its run with rows or an
// error.
type SourceStep = { edit: string } | "run" | "copy" | "stop" | "rows" | "error"

const takeSourceStep = async (step: SourceStep) => {
  if (typeof step === "object") {
    act(() => probe.actions?.updateCell("source", { value: step.edit }))
  } else if (step === "copy") {
    act(() => probe.edits?.copyCell("source", "shortcut"))
  } else if (step === "run") {
    await act(async () => {
      void probe.actions?.runCell("source")
      await flushMicrotasks()
    })
    await waitFor(() => expect(server.held.size).toBeGreaterThan(0))
  } else {
    await act(async () => {
      if (step === "stop") probe.actions?.cancelCell("source")
      else
        answerHeldQueries(step === "rows" ? undefined : "table does not exist")
      await flushMicrotasks()
    })
    await waitUntilNoCellRuns()
  }
}

const mountSource = (source: NotebookCell) =>
  renderComponent(
    <Provider store={createStore(rootReducer)}>
      <NotebookProvider
        bufferId={BUFFER_ID}
        initialState={{ cells: [source], settings: { variables: [] } }}
      >
        <Probe />
      </NotebookProvider>
    </Provider>,
  )

const SELECT_1_RAN: NotebookCell = {
  id: "source",
  position: 0,
  value: "SELECT 1",
  lastRunStatus: "success",
  result: resultOf(rowsOf("SELECT 1")),
}

type CopyFlow = {
  source: string
  cell: NotebookCell
  steps: SourceStep[]
  pasteSends: string[]
}

// A source cell copied in each run state, and what its paste sends: only SQL
// the source had finished running successfully when it was copied.
const COPY_FLOWS: CopyFlow[] = [
  {
    source: "had never run",
    cell: { id: "source", position: 0, value: "SELECT 1" },
    steps: ["copy"],
    pasteSends: [],
  },
  {
    source: "had run its SQL",
    cell: SELECT_1_RAN,
    steps: ["copy"],
    pasteSends: ["SELECT 1"],
  },
  {
    source: "was edited since its run",
    cell: SELECT_1_RAN,
    steps: [{ edit: "SELECT 2" }, "copy"],
    pasteSends: [],
  },
  {
    source: "had run its edited SQL",
    cell: SELECT_1_RAN,
    steps: [{ edit: "SELECT 2" }, "run", "rows", "copy"],
    pasteSends: ["SELECT 2"],
  },
  {
    source: "was stopped running edited SQL",
    cell: SELECT_1_RAN,
    steps: [{ edit: "SELECT 2" }, "run", "stop", "copy"],
    pasteSends: [],
  },
  {
    source: "had failed running edited SQL",
    cell: SELECT_1_RAN,
    steps: [{ edit: "SELECT * FROM missing_table" }, "run", "error", "copy"],
    pasteSends: [],
  },
  {
    source: "had its rows not loaded yet",
    cell: {
      id: "source",
      position: 0,
      value: "SELECT 1",
      lastRunStatus: "success",
    },
    steps: ["copy"],
    pasteSends: [],
  },
  // Copied while its run is in flight, then stopped or ended.
  {
    source: "ran edited SQL the user then stopped",
    cell: SELECT_1_RAN,
    steps: [{ edit: "SELECT 2" }, "run", "copy", "stop"],
    pasteSends: [],
  },
  {
    source: "ran edited SQL that then returned rows",
    cell: SELECT_1_RAN,
    steps: [{ edit: "SELECT 2" }, "run", "copy", "rows"],
    pasteSends: [],
  },
  {
    source: "reran its SQL the user then stopped",
    cell: SELECT_1_RAN,
    steps: ["run", "copy", "stop"],
    pasteSends: [],
  },
  {
    source: "ran an edited script the user stopped",
    cell: SELECT_1_RAN,
    steps: [{ edit: "SELECT 2;\nSELECT 3;" }, "run", "copy", "stop"],
    pasteSends: [],
  },
]

const pasteSendsOnlySqlItsSourceRan = async ({
  cell,
  steps,
  pasteSends,
}: CopyFlow) => {
  // Given a cell the user copied in that run state, with its run since
  // stopped or ended
  holdQueries()
  Object.defineProperty(document, "execCommand", {
    value: vi.fn(() => true),
    configurable: true,
  })
  mountSource(cell)
  for (const step of steps) await takeSourceStep(step)
  const copied = cellsToPaste()
  expect(copied).not.toBeNull()

  // When the user pastes the copy below it, and the server answers the
  // paste's run, if any
  const sentBefore = server.sent.length
  await act(async () => {
    if (copied) probe.edits?.pasteCells(copied, "source", "shortcut")
    await flushMicrotasks()
  })
  await waitFor(() =>
    expect(server.sent.length).toBeGreaterThanOrEqual(
      sentBefore + pasteSends.length,
    ),
  )
  await act(async () => {
    answerHeldQueries()
    await flushMicrotasks()
  })
  await waitUntilNoCellRuns()

  // Then the paste sends only SQL the source had run successfully, and the
  // agent reads the pasted cell's own run, at every permission level
  expect(server.sent.slice(sentBefore)).toEqual(pasteSends)
  const pasted = probe.cells?.find((c) => c.id !== "source")
  for (const permissions of PERMISSION_LEVELS) {
    for (const tool of ["get_cell", "list_cells"] as const) {
      const read = await readByAgent(tool, pasted?.id ?? "", permissions)
      if (permissions.read)
        expect(read).toMatchObject({
          last_run_status: pasteSends.length > 0 ? "success" : "none",
        })
      else expect(read).not.toHaveProperty("last_run_status")
    }
  }
}

describe("a cell copied in each run state, then pasted", () => {
  it.each(COPY_FLOWS)(
    "pastes a cell copied when it $source, sending only SQL that had run",
    pasteSendsOnlySqlItsSourceRan,
  )
})
