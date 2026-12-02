// @vitest-environment jsdom
import "../../../src/test/stubBrowserGlobals"
import { readdirSync, readFileSync } from "node:fs"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  createNotebookOpeners,
  runCellsAutomatically,
  runNotebookAutomatically,
} from "../../../src/providers/EditorProvider/notebookOpeners"
import type { EditorContext } from "../../../src/providers/EditorProvider"
import { __resetNotebookAIBridgeForTests } from "../../../src/utils/notebooks/notebookAIBridge"
import {
  __resetAgentActivityForTests,
  onAgentEdit,
  type AgentEdit,
} from "../../../src/utils/notebooks/agentActivity"
import * as notebookControllers from "../../../src/utils/notebooks/notebookController"
import {
  __resetNotebookControllerForTests,
  __resetNotebookDexieControllerForTests,
} from "../../../src/utils/notebooks/notebookController"
import {
  __resetNotebookBufferQueuesForTests,
  enqueueBufferTask,
} from "../../../src/utils/notebooks/notebookBufferQueue"
import { clearStatementClassCache } from "../../../src/utils/tools/permissions"
import { db } from "../../../src/store/db"
import type { Buffer } from "../../../src/store/buffers"
import { MAX_NOTEBOOK_CELLS } from "../../../src/store/notebook"
import { loadCellSnapshot } from "../../../src/store/notebookResults"
import { openMonitoringDashboard } from "../../../src/utils/monitoring/openDashboard"
import {
  BUFFER_ID,
  dqlResult,
  holdQueries,
  mountNotebook,
  persistedCells,
  seedNotebook,
  sqlCell,
  USER_AUTO_RUN,
} from "./support/autoRunHarness"

const toastError = vi.hoisted(() => vi.fn())
vi.mock("../../../src/components/Toast", () => ({
  toast: { error: toastError, success: vi.fn(), info: vi.fn() },
}))

// The example file's download and parsing; the runs after it are under test.
vi.mock("../../../src/utils/examples/exampleDashboards", () => ({
  fetchExampleDashboard: () =>
    Promise.resolve({
      label: "Trades",
      notebookViewState: {
        cells: [{ id: "g1", position: 0, value: "SELECT x FROM trades" }],
      },
    }),
}))

// The monitoring dashboard's template; the runs after it are under test.
const DASHBOARD_QUERY = "SELECT count() FROM wal_tables() WHERE name='trades'"
vi.mock("../../../src/utils/monitoring/dashboard", () => ({
  buildMonitoringDashboard: () => ({
    cells: [{ id: "health", position: 0, value: DASHBOARD_QUERY }],
  }),
}))

const TABLE_QUERY = "SELECT * FROM trades ORDER BY ts DESC"
const EXAMPLE_QUERY = "SELECT x FROM trades"
const SENT_QUERY = "SELECT count() FROM trades"
const FULL_NOTEBOOK_ID = 6

// Writes a tab the console adds, as the notebook BUFFER_ID.
const addTab = async (tab: Partial<Buffer> = {}): Promise<Buffer> => {
  const buffer: Buffer = {
    label: "Notebook",
    value: "",
    position: 1,
    ...tab,
    id: BUFFER_ID,
  }
  await db.buffers.put(buffer)
  return buffer
}

// The console's notebook openers over the stored tabs, with another tab in
// front. Activating a notebook mounts nothing here: the user's moves below
// open it, as React's deferred mount does in the console.
const consoleOpeners = ({
  onActivate = () => undefined,
}: { onActivate?: () => void } = {}) =>
  createNotebookOpeners({
    buffers: [],
    temporaryBufferId: null,
    getTabsDisabled: () => false,
    activeBufferRef: {
      current: { id: 1, label: "SQL", value: "select 1", position: 0 },
    },
    addBuffer: (tab) => addTab(tab),
    addOrReuseBuffer: async (tab) => ({
      buffer: await addTab(tab),
      count: 2,
      reused: false,
    }),
    setActiveBuffer: () => {
      onActivate()
      return Promise.resolve(true)
    },
    exampleRequests: new Map(),
    lastExampleRequestRef: { current: null },
    tableNotebookRequests: new Map(),
    setOpeningExampleIds: () => undefined,
  })

const openTradesTable = (openers = consoleOpeners()) =>
  openers.openTableNotebook({ name: "trades", designatedTimestamp: "ts" })

// Every way the console runs or edits notebook cells by itself: its notebook
// openers, the startup example (and example links), the tab import and the
// monitoring dashboard. A new opener does not compile until it has a row.
type ConsoleNotebookEntry =
  | keyof ReturnType<typeof createNotebookOpeners>
  | "runNotebookAutomatically"
  | Extract<keyof EditorContext, "runImportedNotebookCells">
  | "openMonitoringDashboard"

type ConsoleEntryRow = {
  // "run": the entry point runs the cell holding `sql` in notebook
  // BUFFER_ID. "edit": it adds a cell holding `sql` there and runs nothing.
  kind: "run" | "edit"
  entry: string
  sql: string
  start: () => Promise<void>
}

const CONSOLE_ENTRY_POINTS = {
  openTableNotebook: [
    {
      kind: "run",
      entry: 'Schema "Query" adding its cell to the same-named notebook',
      sql: TABLE_QUERY,
      start: async () => {
        await seedNotebook([sqlCell("analysis", "select 99", 0)], "trades")
        await openTradesTable()
      },
    },
    {
      kind: "run",
      entry: 'Schema "Query" creating the table notebook',
      sql: TABLE_QUERY,
      start: () => openTradesTable(),
    },
    {
      kind: "run",
      entry: 'Schema "Query" creating a notebook as the same-named one is full',
      sql: TABLE_QUERY,
      start: async () => {
        await db.buffers.put({
          id: FULL_NOTEBOOK_ID,
          label: "trades",
          value: "",
          position: 0,
          notebookViewState: {
            cells: Array.from({ length: MAX_NOTEBOOK_CELLS }, (_, index) =>
              sqlCell(`c${index}`, `select ${index}`, index),
            ),
          },
        })
        await openTradesTable()
      },
    },
  ],
  openExampleDashboard: [
    {
      kind: "run",
      entry: "an example opened from the Tabs panel",
      sql: EXAMPLE_QUERY,
      start: () =>
        consoleOpeners().openExampleDashboard({
          id: "trades",
          title: "Trades",
          path: "trades.json",
        }),
    },
  ],
  runNotebookAutomatically: [
    {
      kind: "run",
      entry: "the startup example or an example link",
      sql: EXAMPLE_QUERY,
      start: async () => {
        await seedNotebook([sqlCell("g1", EXAMPLE_QUERY, 0)])
        await runNotebookAutomatically(BUFFER_ID)
      },
    },
  ],
  runImportedNotebookCells: [
    {
      kind: "run",
      entry: "an imported tab",
      sql: EXAMPLE_QUERY,
      start: async () => {
        await seedNotebook([sqlCell("g1", EXAMPLE_QUERY, 0)])
        await runCellsAutomatically(BUFFER_ID, ["g1"])
      },
    },
  ],
  openMonitoringDashboard: [
    {
      kind: "run",
      entry: "a monitoring dashboard created from the table details",
      sql: DASHBOARD_QUERY,
      start: async () => {
        await openMonitoringDashboard(
          {
            target: { kind: "table", name: "trades" },
            telemetryEnabled: false,
          },
          async (tab) => ({
            buffer: await addTab(tab),
            count: 2,
            reused: false,
          }),
        )
      },
    },
  ],
  appendNotebookCell: [
    {
      kind: "edit",
      entry: "a query sent to a notebook tab",
      sql: SENT_QUERY,
      start: async () => {
        await seedNotebook([sqlCell("analysis", "select 99", 0)])
        await consoleOpeners().appendNotebookCell(BUFFER_ID, SENT_QUERY)
      },
    },
  ],
  openNotebookWithCell: [
    {
      kind: "edit",
      entry: "a query sent to a new notebook",
      sql: SENT_QUERY,
      start: () => consoleOpeners().openNotebookWithCell(SENT_QUERY),
    },
  ],
} satisfies Record<ConsoleNotebookEntry, ConsoleEntryRow[]>

const entryRows = Object.values(CONSOLE_ENTRY_POINTS).flat()
const runEntries = entryRows.filter((row) => row.kind === "run")
const editEntries = entryRows.filter((row) => row.kind === "edit")

type OpenNotebook = Awaited<ReturnType<typeof mountNotebook>>

// Notebooks the user opens in a case, left before the next one.
const openNotebooks: OpenNotebook[] = []
const openNotebook = async (...args: Parameters<typeof mountNotebook>) => {
  const notebook = await mountNotebook(...args)
  openNotebooks.push(notebook)
  return notebook
}

type MoveContext = {
  cellId: string
  sql: string
  pending: ReturnType<typeof holdQueries>
}

// What the user does once the console's run of the cell has its query on the
// server, in the background, and the result the cell must end with: the
// query's rows, or the cancellation of the user's Stop. Resolves the notebook
// if it is left open.
const USER_MOVES: Array<{
  move: string
  ends: "with its rows" | "cancelled by the user"
  make: (context: MoveContext) => Promise<OpenNotebook | undefined>
}> = [
  {
    move: "stays on another tab",
    ends: "with its rows",
    make: ({ pending }) => {
      pending[0].resolve(dqlResult)
      return Promise.resolve(undefined)
    },
  },
  {
    move: "opens the notebook",
    ends: "with its rows",
    make: async ({ pending, sql }) => {
      const notebook = await openNotebook()
      pending[0].resolve(dqlResult)
      await vi.waitFor(() =>
        expect(notebook.executeSingle).toHaveBeenCalledTimes(1),
      )
      notebook.answer(0, sql)
      return notebook
    },
  },
  {
    move: "opens the notebook and leaves it",
    ends: "with its rows",
    make: async ({ pending }) => {
      const notebook = await openNotebook()
      notebook.leave()
      pending[0].resolve(dqlResult)
      await vi.waitFor(() => expect(pending).toHaveLength(2))
      pending[1].resolve(dqlResult)
      return undefined
    },
  },
  {
    // The open notebook sends the query again, already checked by the
    // background run, and the user stops it.
    move: "opens the notebook and presses the cell's Stop",
    ends: "cancelled by the user",
    make: async ({ pending, cellId }) => {
      const notebook = await openNotebook()
      pending[0].resolve(dqlResult)
      await vi.waitFor(() =>
        expect(notebook.executeSingle).toHaveBeenCalledTimes(1),
      )
      notebook.stop(cellId)
      return notebook
    },
  },
]

// Counts the calls into a notebook controller still in flight, so a case can
// wait for the runs an entry point starts without awaiting them.
const trackControllerCalls = () => {
  const { withBoundNotebook } = notebookControllers
  let inFlight = 0
  vi.spyOn(notebookControllers, "withBoundNotebook").mockImplementation(
    (bufferId, call, signal) => {
      inFlight += 1
      return withBoundNotebook(bufferId, call, signal).finally(() => {
        inFlight -= 1
      })
    },
  )
  return {
    settled: async () => {
      await vi.waitFor(() => expect(inFlight).toBe(0))
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(inFlight).toBe(0)
    },
  }
}

const recordAgentEdits = () => {
  const edits: AgentEdit[] = []
  onAgentEdit((edit) => edits.push(edit))
  return edits
}

const cellHolding = async (sql: string) => {
  const cell = (await persistedCells()).find((c) => c.value === sql)
  if (!cell) throw new Error(`No cell holds ${sql}`)
  return cell
}

beforeEach(async () => {
  __resetNotebookControllerForTests()
  __resetNotebookAIBridgeForTests()
  __resetNotebookBufferQueuesForTests()
  __resetNotebookDexieControllerForTests()
  __resetAgentActivityForTests()
  clearStatementClassCache()
  toastError.mockReset()
  vi.spyOn(console, "error").mockImplementation(() => undefined)
  await db.buffers.clear()
  await db.notebook_results.clear()
})

afterEach(() => {
  for (const notebook of openNotebooks.splice(0)) notebook.leave()
  vi.restoreAllMocks()
})

type RunCase = ConsoleEntryRow & (typeof USER_MOVES)[number]

const runsAsTheConsole = async ({ start, sql, make, ends }: RunCase) => {
  // Given the console starting the entry point's run, its query held by the
  // server while the notebook is not open
  const pending = holdQueries()
  const agentEdits = recordAgentEdits()
  const controllerCalls = trackControllerCalls()
  const started = start()
  await vi.waitFor(() => expect(pending).toHaveLength(1))
  expect(pending[0].sql).toBe(sql)
  const { id: cellId } = await cellHolding(sql)

  // When the user makes the move, and every query returns
  const notebook = await make({ cellId, sql, pending })
  await started
  await controllerCalls.settled()

  // Then the cell keeps that result, saved, so no cell is reported as not
  // run; every run the open notebook got was the console's automatic run,
  // which never asks; and nothing is announced as the agent's
  const result =
    ends === "with its rows"
      ? { type: "dql", query: sql }
      : { type: "error", query: sql, error: "Cancelled by user" }
  await vi.waitFor(async () =>
    expect(await loadCellSnapshot(BUFFER_ID, cellId)).toMatchObject({
      results: [result],
    }),
  )
  expect(toastError).not.toHaveBeenCalled()
  for (const run of notebook?.controllerRuns ?? []) {
    expect(run).toEqual({ cellId, gate: USER_AUTO_RUN })
  }
  expect(agentEdits).toEqual([])
}

const runCases = runEntries.flatMap((row) =>
  USER_MOVES.map((move): [string, RunCase] => [
    `${row.entry}: a user who ${move.move} finds the cell ${move.ends}, unasked, with no agent change announced`,
    { ...row, ...move },
  ]),
)

describe("the console's own runs of notebook cells", () => {
  it.each(runCases)("%s", (_name, row) => runsAsTheConsole(row))

  it('does not announce a Schema "Query" run as an agent change when its notebook opened before the run read the cell and was left mid-run', async () => {
    // Given the user's notebook named after the table, without the table's
    // query, and IndexedDB slow to serve the notebook's next read
    await seedNotebook([sqlCell("analysis", "select 99", 0)], "trades")
    const pending = holdQueries()
    const agentEdits = recordAgentEdits()
    let serveRead!: () => void
    const slowRead = new Promise<void>((resolve) => {
      serveRead = resolve
    })
    let activated = false
    const openers = consoleOpeners({
      onActivate: () => {
        activated = true
        void enqueueBufferTask(BUFFER_ID, () => slowRead)
      },
    })

    // When the schema's Query brings the notebook to the front, the notebook
    // mounts before the run reads its cell, and the user switches to another
    // tab before the query returns
    const opened = openTradesTable(openers)
    await vi.waitFor(() => expect(activated).toBe(true))
    const mounting = openNotebook()
    serveRead()
    const notebook = await mounting
    await vi.waitFor(() => expect(pending).toHaveLength(1))
    notebook.leave()
    pending[0].resolve(dqlResult)
    await opened

    // Then the cell keeps its result and nothing is announced as the agent's
    const { id: cellId } = await cellHolding(TABLE_QUERY)
    expect(await loadCellSnapshot(BUFFER_ID, cellId)).toMatchObject({
      results: [{ type: "dql", query: TABLE_QUERY }],
    })
    expect(toastError).not.toHaveBeenCalled()
    expect(agentEdits).toEqual([])
  })
})

describe("the console's own edits of notebooks", () => {
  it.each(editEntries.map((row) => [row.entry, row] as const))(
    "%s adds the cell without running it or announcing an agent change",
    async (_entry, { start, sql }) => {
      // Given a server that would hold any query sent
      const pending = holdQueries()
      const agentEdits = recordAgentEdits()

      // When the console adds the cell to the notebook in the background
      await start()

      // Then the notebook holds the cell, nothing ran, and nothing is
      // announced as the agent's
      expect((await cellHolding(sql)).lastRunStatus).toBeUndefined()
      expect(pending).toEqual([])
      expect(agentEdits).toEqual([])
    },
  )
})

// Modules outside the controller subsystem that reach a notebook through
// withBoundNotebook. The agent's tools are announced as the agent's; console
// code runs a cell only through runConsoleCells (the user auto-run gate and
// its retry, behind runCellsAutomatically's report), which runs them through
// runCellsAfterApply, and edits a notebook only through appendCellToNotebook
// (initiator "user"). A new console module that reaches a controller, or
// runs cells through runCellsAfterApply, fails here until it is listed and
// routed through those doors.
const AGENT_TOOL_MODULES = [
  "src/utils/tools/",
  "src/utils/mcp/",
  "src/scenes/Editor/Notebook/NotebookWorkspaceBridge.tsx",
]
const CONTROLLER_SUBSYSTEM = "src/utils/notebooks/notebookController/"
const CONSOLE_CONTROLLER_CALLS: Record<
  string,
  { runCell: number; mutate: number }
> = {
  // runNotebookAutomatically reads the notebook's cells; it runs nothing
  // itself.
  "src/providers/EditorProvider/notebookOpeners.ts": { runCell: 0, mutate: 0 },
  // The shared run step, the agent's apply_notebook_state and runConsoleCells.
  "src/utils/notebooks/runCellsAfterApply.ts": { runCell: 1, mutate: 0 },
  "src/utils/notebooks/appendCellToNotebook.ts": { runCell: 0, mutate: 1 },
}
const CONSOLE_RUN_STEP_CALLERS = ["src/utils/notebooks/runConsoleCells.ts"]

// Every source module of the console, outside the agent's tools and the
// controller subsystem.
const consoleModules = () =>
  readdirSync("src", { encoding: "utf8", recursive: true })
    .map((path) => `src/${path}`)
    .filter(
      (path) =>
        /\.tsx?$/.test(path) &&
        !/\.test\.tsx?$/.test(path) &&
        !path.startsWith(CONTROLLER_SUBSYSTEM) &&
        !AGENT_TOOL_MODULES.some((agent) => path.startsWith(agent)),
    )

describe("console calls into notebook controllers", () => {
  it("runs cells only through runCellsAfterApply and edits only through appendCellToNotebook", () => {
    // Given every source module of the console
    const modules = consoleModules()

    // When the ones reaching a notebook controller are listed
    const controllerCalls = Object.fromEntries(
      modules.flatMap((path) => {
        const source = readFileSync(path, "utf8")
        if (!/\bwithBoundNotebook\(/.test(source)) return []
        return [
          [
            path,
            {
              runCell: source.match(/\.runCell\(/g)?.length ?? 0,
              mutate:
                source.match(/\.mutate(WithResultStatus)?\(/g)?.length ?? 0,
            },
          ],
        ]
      }),
    )

    // Then they are exactly the console's doors, each called once
    expect(controllerCalls).toEqual(CONSOLE_CONTROLLER_CALLS)
  })

  it("runs cells through runCellsAfterApply only from runConsoleCells", () => {
    // Given every source module of the console
    const modules = consoleModules()

    // When the ones calling the shared run step are listed
    const callers = modules.filter((path) =>
      /\brunCellsAfterApply\(/.test(readFileSync(path, "utf8")),
    )

    // Then only runConsoleCells runs cells, with the user's gate and retry
    expect(callers).toEqual(CONSOLE_RUN_STEP_CALLERS)
  })
})
