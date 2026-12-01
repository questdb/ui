// @vitest-environment jsdom
import React from "react"
import { act, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../test/component"
import type { CellResult, NotebookCell } from "../../../store/notebook"
import { questClient } from "../../../utils/questdb/queryClient"
import { MAX_ACTIVE_STATEMENT_REQUESTS } from "../../../utils/questdb/requestLimiter"
import { dispatchTool } from "../../../utils/tools/dispatch"
import { clearStatementClassCache } from "../../../utils/tools/permissions"
import type { CellRefreshEngine } from "./cellRefresh/cellRefreshEngine"
import { useCellRefresh } from "./cellRefresh/CellRefreshContext"
import {
  NotebookProvider,
  useNotebookActions,
  type NotebookActions,
} from "./NotebookProvider"

vi.mock("../../../components/Toast", () => ({
  toast: {
    success: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    dismiss: vi.fn(),
  },
}))
vi.mock("../../../store/notebookResults", async (importActual) => ({
  ...(await importActual<typeof import("../../../store/notebookResults")>()),
  loadSnapshotCellIds: () => Promise.resolve([]),
  loadCellSnapshot: () => Promise.resolve(undefined),
  deleteCellSnapshot: () => Promise.resolve(),
  pinNotebookSnapshots: vi.fn(() => () => undefined),
  pruneToRecentNotebooks: () => Promise.resolve(),
  saveCellSnapshot: () => Promise.resolve(true),
}))
vi.mock("./useNotebookPersistence", () => ({
  useNotebookPersistence: () => ({
    persistCells: () => Promise.resolve(),
    persistImmediately: () => Promise.resolve(),
    persistDebounced: () => undefined,
  }),
}))

const BUFFER_ID = 9071

const probe: { actions?: NotebookActions; engine?: CellRefreshEngine | null } =
  {}

const Probe = () => {
  probe.actions = useNotebookActions()
  probe.engine = useCellRefresh()
  return null
}

// A server that holds every query until the test answers it.
const server = {
  sent: [] as string[],
  held: [] as Array<() => void>,
}

const holdQueries = () => {
  server.sent = []
  server.held = []
  vi.spyOn(questClient, "validateQuery").mockImplementation(((sql: string) =>
    Promise.resolve(
      /^\s*INSERT/i.test(sql)
        ? { queryType: "INSERT" }
        : { query: sql, columns: [], timestamp: 0 },
    )) as unknown as typeof questClient.validateQuery)
  vi.spyOn(questClient, "queryRaw").mockImplementation(((sql: string) => {
    server.sent.push(sql)
    const promise = new Promise((resolve) =>
      server.held.push(() =>
        resolve({
          type: "dql",
          query: sql,
          columns: [{ name: "x", type: "INT" }],
          dataset: [[1]],
          count: 1,
          timestamp: 0,
        }),
      ),
    )
    return { promise, queryId: server.sent.length }
  }) as unknown as typeof questClient.queryRaw)
  vi.spyOn(questClient, "abort").mockImplementation(() => undefined)
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}

const answerHeldQueries = async () => {
  await act(async () => {
    server.held.splice(0).forEach((answer) => answer())
    await flushMicrotasks()
  })
}

// The value of @sym in the DECLARE block a sent query carries.
const declaredSym = (sql: string) => /@sym := ('[A-Z]')/.exec(sql)?.[1] ?? null

const selects = (count: number) =>
  Array.from({ length: count }, (_, i) => `SELECT @sym AS s${i + 1}`)

const lastResultOf = (statements: string[]): CellResult => ({
  results: statements.map((query) => ({
    type: "dql",
    query,
    columns: [{ name: "x", type: "INT" }],
    dataset: [[1]],
    count: 1,
    fetchedAt: 1,
  })),
  activeResultIndex: 0,
  timestamp: 1,
})

type MultiStatementRun = {
  name: string
  statements: string[]
  // What the cell holds besides its SQL: a refresh re-runs a shown result.
  cell: Partial<NotebookCell>
  // Statements sent when the variables change; the rest are sent after it.
  sentBeforeChange: number
  start: () => Promise<unknown> | undefined
  // Only a SELECT carries the notebook DECLARE block.
  declared: Array<string | null>
}

const writeScript = [
  "SELECT @sym AS s1",
  "INSERT INTO t VALUES (1)",
  "SELECT @sym AS s2",
]
const pastLimiter = selects(MAX_ACTIVE_STATEMENT_REQUESTS + 1)

const agentRunsCell = () =>
  dispatchTool(
    "run_cell",
    { buffer_id: BUFFER_ID, cell_id: "c" },
    {} as Parameters<typeof dispatchTool>[2],
    () => undefined,
    { grantSchemaAccess: true, read: true, write: true },
    () => Promise.resolve({ query: "", columns: [], timestamp: 0 }),
  )

// Every way the notebook runs several statements as one run. A cell with a
// write sends its statements one at a time; a read-only cell and a refresh
// send at most MAX_ACTIVE_STATEMENT_REQUESTS at once.
const multiStatementRuns: MultiStatementRun[] = [
  {
    name: "a cell run with a write statement",
    statements: writeScript,
    cell: {},
    sentBeforeChange: 1,
    start: () => probe.actions?.runCell("c"),
    declared: ["'A'", null, "'A'"],
  },
  {
    name: "an agent run with a write statement",
    statements: writeScript,
    cell: {},
    sentBeforeChange: 1,
    start: agentRunsCell,
    declared: ["'A'", null, "'A'"],
  },
  {
    name: "a read-only cell run past the limiter",
    statements: pastLimiter,
    cell: {},
    sentBeforeChange: MAX_ACTIVE_STATEMENT_REQUESTS,
    start: () => probe.actions?.runCell("c"),
    declared: pastLimiter.map(() => "'A'"),
  },
  {
    name: "a grid refresh past the limiter",
    statements: pastLimiter,
    cell: { result: lastResultOf(pastLimiter) },
    sentBeforeChange: MAX_ACTIVE_STATEMENT_REQUESTS,
    start: () => probe.engine?.refresh("c"),
    declared: pastLimiter.map(() => "'A'"),
  },
  {
    name: "a chart refresh past the limiter",
    statements: pastLimiter,
    cell: { mode: "draw" },
    sentBeforeChange: MAX_ACTIVE_STATEMENT_REQUESTS,
    start: () => probe.engine?.refresh("c"),
    declared: pastLimiter.map(() => "'A'"),
  },
]

// A notebook with @sym = 'A' and one SQL cell of the given statements.
const mountCell = (statements: string[], cell: Partial<NotebookCell> = {}) =>
  renderComponent(
    <NotebookProvider
      bufferId={BUFFER_ID}
      initialState={{
        cells: [
          {
            id: "c",
            position: 0,
            value: statements.map((sql) => `${sql};`).join("\n"),
            ...cell,
          },
        ],
        settings: { variables: [{ name: "sym", value: "'A'" }] },
      }}
    >
      <Probe />
    </NotebookProvider>,
  )

const applySym = (value: string) =>
  probe.actions?.updateSettings({ variables: [{ name: "sym", value }] })

// Answers each query the server holds until the run ends.
const finishRun = async (ended: () => boolean) => {
  while (!ended()) {
    await waitFor(() => expect(ended() || server.held.length > 0).toBe(true))
    await answerHeldQueries()
  }
}

beforeEach(() => {
  clearStatementClassCache()
  holdQueries()
})

describe("NotebookProvider run variables", () => {
  it.fails.each(multiStatementRuns)(
    "sends every statement of $name with the variables read at its start",
    async ({ statements, cell, sentBeforeChange, start, declared }) => {
      // Given a run of several statements in flight with @sym = 'A'
      mountCell(statements, cell)
      let ended = false
      await act(async () => {
        void start()?.then(() => (ended = true))
        await flushMicrotasks()
      })
      await waitFor(() => expect(server.sent).toHaveLength(sentBeforeChange))

      // When the user applies @sym = 'B' before the rest are sent
      act(() => applySym("'B'"))
      await finishRun(() => ended)

      // Then every statement of the run declared the value read at its start
      expect(server.sent.map(declaredSym)).toEqual(declared)
    },
  )

  it("sends a run started in the event that applied the variables with them", async () => {
    // Given a cell that reads @sym, with @sym = 'A'
    mountCell(["SELECT @sym AS s1"])

    // When one event applies @sym = 'B' and runs the cell, before a render
    let ended = false
    await act(async () => {
      applySym("'B'")
      void probe.actions?.runCell("c").then(() => (ended = true))
      await flushMicrotasks()
    })
    await finishRun(() => ended)

    // Then the statement declares the value just applied
    expect(server.sent.map(declaredSym)).toEqual(["'B'"])
  })
})
