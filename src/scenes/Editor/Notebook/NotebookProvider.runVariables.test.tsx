// @vitest-environment jsdom
import "fake-indexeddb/auto"
import { db } from "../../../store/db"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { rootReducer } from "../../../store"
import React from "react"
import { act, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../test/component"
import type {
  CellResult,
  NotebookCell,
  NotebookVariable,
  NotebookViewState,
} from "../../../store/notebook"
import { questClient } from "../../../utils/questdb/queryClient"
import { MAX_ACTIVE_STATEMENT_REQUESTS } from "../../../utils/questdb/requestLimiter"
import type { NotebookBatch } from "../../../utils/notebooks/notebookTransfer"
import { dispatchTool } from "../../../utils/tools/dispatch"
import { clearStatementClassCache } from "../../../utils/tools/permissions"
import type { CellRefreshEngine } from "./cellRefresh/cellRefreshEngine"
import { useCellRefresh } from "./cellRefresh/CellRefreshContext"
import { statementKeysFor } from "./statementIdentity"
import { createListVariable } from "./variables/variableDrafts"
import type { StoreDocumentOptions } from "./useNotebookPersistence"
import {
  NotebookProvider,
  useNotebookActions,
  type NotebookActions,
} from "./NotebookProvider"

const { editor } = vi.hoisted(() => {
  const editor = {
    batch: undefined as NotebookBatch | undefined,
    updateBuffer: () => Promise.resolve(),
    takeNotebookBatch: () => {
      const { batch } = editor
      editor.batch = undefined
      return batch
    },
    notebookBatchQueued: 0,
    setTabsDisabled: () => undefined,
  }
  return { editor }
})
vi.mock("../../../providers/EditorProvider", () => ({
  useEditor: () => ({ ...editor }),
}))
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
    setVariableSettingsReader: () => undefined,
    storeDocument: (
      build: () => NotebookViewState,
      { onAccepted }: StoreDocumentOptions,
    ) => {
      build()
      onAccepted?.()
      return Promise.resolve({ kind: "stored" })
    },
  }),
}))

const BUFFER_ID = 9071

const probe: {
  actions?: NotebookActions
  engine?: CellRefreshEngine | null
  render?: () => void
} = {}

const Probe = () => {
  probe.actions = useNotebookActions()
  probe.engine = useCellRefresh()
  return null
}

// A server that holds every query until the test answers it. It keeps the
// `variables` parameter each query was sent with.
const server = {
  sent: [] as Array<string | undefined>,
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
  vi.spyOn(questClient, "queryRaw").mockImplementation(((
    sql: string,
    options?: { variables?: string },
  ) => {
    server.sent.push(options?.variables)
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

// The value of @sym in the variables a query was sent with.
const sentSym = (variables: string | undefined) =>
  /@sym := ('[A-Z]')/.exec(variables ?? "")?.[1] ?? null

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

type Run = {
  name: string
  statements: string[]
  // What the cell holds besides its SQL: a refresh re-runs a shown result.
  cell?: Partial<NotebookCell>
  // Each statement is a cell of its own.
  isBatch?: true
  // Statements sent before the first answer; the rest are sent after it.
  sentAtOnce: number
  // What the console reads again by itself shows the present values. What the
  // user or an agent runs is sent the values it was started with.
  isRefresh?: true
  start: () => unknown
}

// The first statement of each names a list, which a run can have to wait for.
const byList = "SELECT @sym AS s0 FROM t WHERE x IN @list"
const write = "INSERT INTO t SELECT @sym FROM u WHERE x IN @list"
const writeScript = [byList, "INSERT INTO t VALUES (1)", "SELECT @sym AS s2"]
const pastLimiter = [byList, ...selects(MAX_ACTIVE_STATEMENT_REQUESTS)]

const agentRunsCell = () =>
  dispatchTool(
    "run_cell",
    { buffer_id: BUFFER_ID, cell_id: "c" },
    {} as Parameters<typeof dispatchTool>[2],
    () => undefined,
    { grantSchemaAccess: true, read: true, write: true },
    () => Promise.resolve({ query: "", columns: [], timestamp: 0 }),
  )

// Every way the notebook runs statements. A cell with a write sends its
// statements one at a time; a read-only cell and a refresh send at most
// MAX_ACTIVE_STATEMENT_REQUESTS at once.
const runs: Run[] = [
  {
    name: "a cell run of one write",
    statements: [write],
    sentAtOnce: 1,
    start: () => probe.actions?.runCell("c"),
  },
  {
    name: "a cell run with a write statement",
    statements: writeScript,
    sentAtOnce: 1,
    start: () => probe.actions?.runCell("c"),
  },
  {
    name: "an agent run with a write statement",
    statements: writeScript,
    sentAtOnce: 1,
    start: agentRunsCell,
  },
  {
    name: "a read-only cell run past the limiter",
    statements: pastLimiter,
    sentAtOnce: MAX_ACTIVE_STATEMENT_REQUESTS,
    start: () => probe.actions?.runCell("c"),
  },
  {
    name: "a run of all cells",
    statements: writeScript,
    isBatch: true,
    sentAtOnce: 1,
    start: () => {
      editor.batch = {
        cells: writeScript.map((sql, i) => ({ id: `c${i}`, sql })),
        stopAfterFailure: true,
      }
      editor.notebookBatchQueued++
      probe.render?.()
    },
  },
  {
    name: "a run of one result again",
    statements: [byList],
    cell: { result: lastResultOf([byList]) },
    sentAtOnce: 1,
    start: () => probe.actions?.reRunResultAt("c", 0),
  },
  {
    name: "a grid refresh past the limiter",
    statements: pastLimiter,
    cell: { result: lastResultOf(pastLimiter) },
    sentAtOnce: MAX_ACTIVE_STATEMENT_REQUESTS,
    isRefresh: true,
    start: () => probe.engine?.refresh("c"),
  },
  {
    name: "a chart refresh past the limiter",
    statements: pastLimiter,
    cell: { mode: "draw" },
    sentAtOnce: MAX_ACTIVE_STATEMENT_REQUESTS,
    isRefresh: true,
    start: () => probe.engine?.refresh("c"),
  },
]

const listOf = (name: string): NotebookVariable => ({
  ...createListVariable(name),
  source: { type: "query", query: "SELECT x FROM symbols" },
})
const symIs = (value: string): NotebookVariable => ({
  name: "sym",
  kind: "expression",
  value,
})

const mountCell = async (
  statements: string[],
  { cell, isBatch }: Pick<Run, "cell" | "isBatch"> = {},
  variables: NotebookVariable[] = [symIs("'A'")],
) => {
  const initialState = {
    cells: isBatch
      ? statements.map((value, position) => ({
          id: `c${position}`,
          position,
          value,
        }))
      : [
          {
            id: "c",
            position: 0,
            value: statements.map((sql) => `${sql};`).join("\n"),
            ...cell,
          },
        ],
    settings: { variables },
  }
  // A variable change is written to the stored notebook before it applies.
  await db.buffers.put({
    id: BUFFER_ID,
    label: "Notebook",
    position: 0,
    value: "",
    notebookViewState: initialState,
  })
  const store = createStore(rootReducer)
  const notebook = () => (
    <Provider store={store}>
      <NotebookProvider bufferId={BUFFER_ID} initialState={initialState}>
        <Probe />
      </NotebookProvider>
    </Provider>
  )
  const { rerender } = renderComponent(notebook())
  probe.render = () => rerender(notebook())
}

const applySym = (value: string) => {
  void probe.actions?.updateVariable("sym", () => symIs(value))
}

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
  it("holds a stopped grid refresh at the binding captured after its list loaded", async () => {
    // Given a grid with previous rows and a refresh waiting for All to load
    const statements = selects(1)
    const result = lastResultOf(statements)
    Object.assign(result.results[0], {
      effectiveQuery: `DECLARE @sym := 0\n${statements[0]}`,
      dataset: [[0]],
    })
    await mountCell(statements, { cell: { result, autoRefresh: false } }, [
      listOf("sym"),
    ])
    await waitFor(() => expect(server.held).toHaveLength(1))
    const engine = probe.engine!
    act(() => {
      engine.setVisible("c", true)
      probe.actions!.refreshAllCells()
    })
    expect(engine.isRefreshing("c")).toBe(true)
    await answerHeldQueries()
    await waitFor(() => expect(server.sent).toEqual([undefined, "@sym := 1"]))

    // When Stop aborts the read and even a late answer arrives
    act(() => engine.cancelSlot("c", statementKeysFor(statements)[0]))
    await answerHeldQueries()

    // Then the grid keeps its old rows until an explicit refresh
    expect(questClient.abort).toHaveBeenCalledWith(2)
    expect(server.sent).toEqual([undefined, "@sym := 1"])
    expect(engine.isRefreshing("c")).toBe(false)
    expect(probe.actions!.getCellsSnapshot()[0].result).toEqual(result)
    act(() => {
      probe.actions!.refreshAllCells()
    })
    await waitFor(() =>
      expect(server.sent).toEqual([undefined, "@sym := 1", "@sym := 1"]),
    )
    await answerHeldQueries()
    expect(
      probe.actions!.getCellsSnapshot()[0].result?.results[0],
    ).toMatchObject({ dataset: [[1]] })
  })

  it.each(
    runs.flatMap((run) =>
      ["while it waits for a list", "once it has sent a statement"].map(
        (moment) => [run.name, moment, run] as const,
      ),
    ),
  )(
    "%s keeps its values when another one is picked %s",
    async (_, moment, { statements, isRefresh, sentAtOnce, start, ...run }) => {
      // Given @sym = 'A', a list that loads, and a run
      const waits = moment === "while it waits for a list"
      await mountCell(statements, run, [symIs("'A'"), listOf("list")])
      await waitFor(() => expect(server.held).toHaveLength(1))
      if (!waits) await answerHeldQueries()
      server.sent = []
      await act(async () => {
        void start()
        await flushMicrotasks()
      })
      await waitFor(() =>
        expect(server.sent).toHaveLength(waits ? 0 : sentAtOnce),
      )

      // When the user picks @sym = 'B' before the rest is sent
      act(() => applySym("'B'"))
      while (server.sent.length < statements.length) {
        await waitFor(() => expect(server.held).not.toHaveLength(0))
        await answerHeldQueries()
      }
      await answerHeldQueries()

      // Then every statement of the run, the write too, is sent with the value
      // from its start. A refresh that waited has not started before the pick.
      const value = isRefresh && waits ? "'B'" : "'A'"
      expect(server.sent.map(sentSym)).toEqual(statements.map(() => value))
    },
  )

  it.each([
    ["a user's run", () => probe.actions?.runCell("c")],
    ["an agent's run", agentRunsCell],
  ])(
    "sends %s started in the event that applied the variables with them",
    async (_, start) => {
      // Given a cell that reads @sym, with @sym = 'A'
      await mountCell(["SELECT @sym AS s1"])

      // When one event applies @sym = 'B' and runs the cell, before a render
      let ended = false
      await act(async () => {
        applySym("'B'")
        void start()?.then(() => (ended = true))
        await flushMicrotasks()
      })
      await finishRun(() => ended)

      // Then the statement is sent with the value just applied
      expect(server.sent.map(sentSym)).toEqual(["'B'"])
    },
  )

  it("explains errors naming an unselected list variable on both cell run and refresh", async () => {
    // Given a notebook with an unselected custom list @symbol and a server returning Invalid column
    const sql = "SELECT * FROM trades WHERE symbol = @symbol"
    const unselected: NotebookVariable = {
      ...createListVariable("symbol"),
      source: { type: "custom", entries: "'BTC', 'ETH'" },
      includeAll: false,
      selected: [],
    }
    vi.spyOn(questClient, "validateQuery").mockResolvedValue({
      query: sql,
      error: "Invalid column: @symbol",
      position: 36,
    })
    vi.spyOn(questClient, "queryRaw").mockImplementation(((query: string) => ({
      queryId: 1,
      promise: Promise.resolve({
        type: "error",
        query,
        error: "Invalid column: @symbol",
        position: 36,
      }),
    })) as unknown as typeof questClient.queryRaw)
    await mountCell([sql], {}, [unselected])

    // When the user runs the cell (error surfaced by barrier validation)
    await act(async () => {
      await probe.actions?.runCell("c")
    })

    // Then the cell error directs the user to pick a value in the variables bar
    const expected =
      "Invalid column: @symbol. Pick a value for @symbol in the variables bar."
    expect(
      probe.actions?.getCellsSnapshot()[0].result?.results[0],
    ).toMatchObject({ type: "error", error: expected })

    // And when a refresh executes the statement directly and the server returns the error
    vi.spyOn(questClient, "validateQuery").mockResolvedValue({
      query: sql,
      columns: [],
      timestamp: 0,
    })
    act(() => {
      probe.engine?.setVisible("c", true)
      void probe.engine?.refresh("c")
    })
    await waitFor(() =>
      expect(
        probe.actions?.getCellsSnapshot()[0].result?.results[0],
      ).toMatchObject({ type: "error", error: expected }),
    )
  })
})
