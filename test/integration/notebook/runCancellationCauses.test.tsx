import { textOf } from "../../../src/utils/mcp/types"
// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { findHook, renderComponent } from "../../../src/test/component"
import {
  EditorProvider,
  useEditor,
  type EditorContext,
} from "../../../src/providers/EditorProvider"
import { SettingContext } from "../../../src/providers/SettingsProvider/context"
import type { ConsoleConfig } from "../../../src/providers/SettingsProvider/types"
import { runCellsAutomatically } from "../../../src/providers/EditorProvider/notebookOpeners"
import { useCellRefresh } from "../../../src/scenes/Editor/Notebook/cellRefresh/CellRefreshContext"
import { useCellVirtualizationEngine } from "../../../src/scenes/Editor/Notebook/cellVirtualization/CellVirtualizationContext"
import { Cell } from "../../../src/scenes/Editor/Notebook/cells/Cell"
import { MaximizedNotebookBatchControls } from "../../../src/scenes/Editor/Notebook/NotebookToolbar"
import { useNotebookCellsState } from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import { NotebookWorkspaceBridge } from "../../../src/scenes/Editor/Notebook/NotebookWorkspaceBridge"
import { statementKeysFor } from "../../../src/scenes/Editor/Notebook/statementIdentity"
import { createListVariable } from "../../../src/scenes/Editor/Notebook/variables/variableDrafts"
import type { RunCancellation } from "../../../src/scenes/Editor/Notebook/runCancellation"
import { authSessionState } from "../../../src/modules/OAuth2/authSessionState"
import {
  bufferStore,
  makeBuffer,
  type Buffer,
} from "../../../src/store/buffers"
import { db } from "../../../src/store/db"
import type { NotebookCell } from "../../../src/store/notebook"
import { StoreKey } from "../../../src/utils/localStorage/types"
import { createModelToolsClient } from "../../../src/utils/ai/aiAssistant"
import { emitAgentEdit } from "../../../src/utils/notebooks/agentActivity"
import {
  useAgentChanges,
  type AgentChanges,
} from "../../../src/scenes/Footer/MCPBridgeStatus/useAgentChanges"
import { loadCellSnapshot } from "../../../src/store/notebookResults"
import {
  __resetNotebookAIBridgeForTests,
  requireWorkspace,
  type NotebookWorkspaceController,
} from "../../../src/utils/notebooks/notebookAIBridge"
import { __resetNotebookBufferQueuesForTests } from "../../../src/utils/notebooks/notebookBufferQueue"
import {
  __resetNotebookControllerForTests,
  __resetNotebookDexieControllerForTests,
  getController,
  type RunCellSummary,
} from "../../../src/utils/notebooks/notebookController"
import type { Client } from "../../../src/utils/questdb/client"
import { questExecution } from "../../../src/utils/questdb/queryExecution"
import { dispatchTool } from "../../../src/utils/tools/dispatch"
import { TOOL_DEADLINE_REASON } from "../../../src/utils/tools/toolStatus"
import { dispatchMCPTool } from "../../../src/utils/mcp/dispatchMCPTool"
import { EXPECTED_MCP_VERSION } from "../../../src/utils/mcp/protocolVersion"
import { createNotebookFreshness } from "../../../src/utils/notebooks/notebookFreshness"
import {
  clearStatementClassCache,
  type Permissions,
} from "../../../src/utils/tools/permissions"
import {
  holdServer,
  OpenNotebook,
  openNotebookActions,
  ServerConnection,
  type HeldServer,
} from "./support/openNotebook"

vi.mock("@monaco-editor/react", () => ({
  loader: { init: () => new Promise(() => undefined), config: () => undefined },
  Editor: () => null,
}))
vi.mock(
  "../../../src/scenes/Editor/Monaco/questdb-sql/useSchemaCompletionProvider",
  () => ({ useSchemaCompletionProvider: () => undefined }),
)
vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(() => Promise.resolve()),
}))
const toastError = vi.hoisted(() => vi.fn())
vi.mock("../../../src/components/Toast", () => ({
  toast: { error: toastError, success: vi.fn(), info: vi.fn() },
}))

// How an agent's run of a cell of the open notebook ends when the run is
// stopped from outside, for every way the console stops it, before and after
// the cell's SQL is sent. The agent reads the cause from the run's result.

const SQL = "SELECT x FROM trades"
const example = { id: "trades", title: "Trades", path: "t.json" }

// What the agent is told of each cause, worded independently of the console:
// each cause has its own words, and a result names exactly one.
const CAUSE_WORDS: Record<RunCancellation, RegExp> = {
  result_cleared: /result (view )?was cleared/,
  mode_changed: /switched to chart mode/,
  cell_deleted: /the cell was deleted/,
  notebook_archived: /the notebook was archived/,
  notebook_deleted: /the notebook was deleted/,
  notebook_left: /the user left the notebook/,
  agent_switched: /the agent switched to another tab/,
  superseded: /a newer run of this cell started/,
  script_running: /a script the user started/,
  cancelled: /was cancelled/,
}
const causesNamedBy = (note: string) =>
  Object.entries(CAUSE_WORDS)
    .filter(([, words]) => words.test(note))
    .map(([cause]) => cause)

const allGranted: Permissions = {
  grantSchemaAccess: true,
  read: true,
  write: true,
}
const callTool = (
  tool: string,
  args: Record<string, unknown>,
  signal = new AbortController().signal,
) =>
  dispatchTool(
    tool,
    args,
    createModelToolsClient({} as Client),
    () => undefined,
    allGranted,
    () => Promise.resolve({ query: "", columns: [], timestamp: 0 }),
    signal,
  )
// The same tool from an MCP client, through the bridge's dispatch. A tool
// that changes a notebook is refused until the client has read it: `freshness`
// is the client's record of its reads.
const callMcpTool = (
  tool: string,
  args: Record<string, unknown>,
  freshness = createNotebookFreshness(),
) =>
  dispatchMCPTool(
    {
      v: EXPECTED_MCP_VERSION,
      type: "tool_call",
      requestId: `r-${tool}`,
      name: tool,
      arguments: args,
      deadlineMs: 15_000,
    },
    {
      modelToolsClient: createModelToolsClient({} as Client),
      freshness,
      metaToolContext: {
        getActiveBufferId: () => null,
        getWorkspace: () => null,
        getDigest: () => null,
      },
      permissions: { get: () => allGranted, consumeDirty: () => false },
      validateSql: () =>
        Promise.resolve({ query: "", columns: [], timestamp: 0 }),
      signal: new AbortController().signal,
    },
  )
const resultOf = async (call: ReturnType<typeof callTool>) => {
  const { content, is_error } = await call
  expect(is_error, content).toBeUndefined()
  return JSON.parse(content) as Record<string, unknown>
}

let editor: EditorContext
const Probe = () => {
  editor = useEditor()
  return <div data-hook="editor-ready">{editor.activeBuffer.label}</div>
}

// The footer's notice of the agent's changes, whose View the user clicks.
let agentChanges: AgentChanges
const AgentChangesProbe = () => {
  agentChanges = useAgentChanges()
  return null
}
// The agent changes a notebook's cell, and the footer lists the change for
// the user to View.
const showAgentChange = async (bufferId: number, cellId: string) => {
  act(() => emitAgentEdit({ bufferId, cellId }))
  await waitFor(() => expect(agentChanges.hasUnseen).toBe(true))
}

type Tabs = { sql: number; notebook: number; other: number; closed: number }

// An SQL tab, the open notebook (active) holding one cell, another notebook
// and a closed tab.
const seedTabs = async (notebook: Partial<Buffer> = {}): Promise<Tabs> => {
  await db.buffers.clear()
  const sql = await db.buffers.add(
    makeBuffer({ label: "A", value: "select 1", position: 0 }),
  )
  const notebookId = await db.buffers.add(
    makeBuffer({
      label: "Trades",
      position: 1,
      notebookViewState: { cells: [{ id: "c1", position: 0, value: SQL }] },
      ...notebook,
    }),
  )
  const other = await db.buffers.add(
    makeBuffer({
      label: "Other",
      position: 2,
      notebookViewState: { cells: [{ id: "o1", position: 0, value: SQL }] },
    }),
  )
  const closed = await db.buffers.add(
    makeBuffer({
      label: "Old",
      value: "select 2",
      position: -1,
      archived: true,
      archivedAt: 1,
    }),
  )
  await bufferStore.setActiveId(notebookId)
  return { sql, notebook: notebookId, other, closed }
}

const openConsole = async (
  server: HeldServer,
  tabs: Tabs,
  cells?: React.ReactNode,
) => {
  const consoleConfig: ConsoleConfig = { exampleDashboards: [example] }
  localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
  const view = renderComponent(
    <SettingContext.Provider
      value={{
        settings: {},
        preferences: {},
        consoleConfig,
        warnings: [],
        refreshSettingsAndPreferences: () =>
          Promise.resolve({ settings: {}, preferences: {} }),
      }}
    >
      <ServerConnection quest={server.quest}>
        <EditorProvider>
          <NotebookWorkspaceBridge />
          <OpenNotebook>{cells}</OpenNotebook>
          <Probe />
          <AgentChangesProbe />
        </EditorProvider>
      </ServerConnection>
    </SettingContext.Provider>,
  )
  await findHook("editor-ready")
  await waitFor(() => expect(getController(tabs.notebook)).toBeDefined())
  return view
}

// When the run is stopped: while the server checks the cell's SQL, or while
// the server runs it.
const PHASES = [
  {
    phase: "before its SQL is sent",
    reach: (server: HeldServer) =>
      waitFor(() => expect(server.validations).toHaveLength(1)),
    notStarted: true,
  },
  {
    phase: "while its SQL runs",
    reach: async (server: HeldServer) => {
      await waitFor(() => expect(server.validations).toHaveLength(1))
      act(() => server.answerValidations())
      await waitFor(() => expect(server.queries).toHaveLength(1))
    },
    notStarted: false,
  },
] as const

// Where a stop leaves the notebook's tab.
type Fate = "deleted" | "closed" | "open"
const fateOf = (row: Buffer | undefined): Fate =>
  row === undefined ? "deleted" : row.archived ? "closed" : "open"

// Every way the console stops a run of the open notebook's cell from outside
// the run. `cancelled` is the cause the agent must be told; `fate` is where
// the stop leaves the tab. `prepare` is what must render before `end`: it
// runs outside end's act, which holds React's renders.
const STOPS: Array<{
  stop: string
  notebook?: Partial<Buffer>
  prepare?: (tabs: Tabs) => Promise<void>
  end: (tabs: Tabs) => Promise<unknown> | void
  cancelled: RunCancellation | undefined
  fate: Fate
}> = [
  {
    stop: "the user deletes the notebook in the Tabs panel",
    end: (tabs) => editor.deleteBuffer(tabs.notebook, { focus: false }),
    cancelled: "notebook_deleted",
    fate: "deleted",
  },
  {
    stop: "the user closes an unedited example with its X",
    notebook: { templateId: example.id },
    end: (tabs) => editor.closeBuffer(tabs.notebook),
    cancelled: "notebook_deleted",
    fate: "deleted",
  },
  {
    stop: "the user closes the notebook with its X",
    end: (tabs) => editor.closeBuffer(tabs.notebook),
    cancelled: "notebook_archived",
    fate: "closed",
  },
  {
    stop: "the user closes the notebook in the Tabs panel",
    end: (tabs) => editor.closeBuffer(tabs.notebook, { focus: false }),
    cancelled: "notebook_archived",
    fate: "closed",
  },
  {
    stop: "the agent deletes the notebook with delete_tab",
    end: (tabs) => callTool("delete_tab", { buffer_id: tabs.notebook }),
    cancelled: "notebook_deleted",
    fate: "deleted",
  },
  {
    stop: "the agent closes the notebook with archive_tab",
    end: (tabs) => callTool("archive_tab", { buffer_id: tabs.notebook }),
    cancelled: "notebook_archived",
    fate: "closed",
  },
  {
    stop: "the user activates another tab",
    end: async (tabs) =>
      editor.setActiveBuffer((await bufferStore.getById(tabs.sql)) as Buffer),
    cancelled: "notebook_left",
    fate: "open",
  },
  {
    stop: "the agent activates another tab at the user's request",
    end: (tabs) => callTool("activate_tab", { buffer_id: tabs.sql }),
    cancelled: "agent_switched",
    fate: "open",
  },
  {
    stop: "the agent opens another notebook at the user's request",
    end: (tabs) =>
      callTool("activate_notebook", {
        buffer_id: tabs.other,
        cell_to_focus: "o1",
      }),
    cancelled: "agent_switched",
    fate: "open",
  },
  {
    stop: "an MCP client activates another tab",
    end: (tabs) => callMcpTool("activate_tab", { buffer_id: tabs.sql }),
    cancelled: "agent_switched",
    fate: "open",
  },
  {
    stop: "an MCP client opens another notebook",
    end: (tabs) =>
      callMcpTool("activate_notebook", {
        buffer_id: tabs.other,
        cell_to_focus: "o1",
      }),
    cancelled: "agent_switched",
    fate: "open",
  },
  {
    // The same workspace operation as activate_notebook, started by the user.
    stop: "the user views the agent's change to another notebook",
    prepare: (tabs) => showAgentChange(tabs.other, "o1"),
    end: () => agentChanges.view(),
    cancelled: "notebook_left",
    fate: "open",
  },
  {
    stop: "the user previews a closed tab",
    end: (tabs) => editor.previewBuffer(tabs.closed),
    cancelled: "notebook_left",
    fate: "open",
  },
  {
    stop: "the session ends",
    end: () => authSessionState.endSession(),
    cancelled: "cancelled",
    fate: "open",
  },
  {
    stop: "the agent runs the cell again",
    end: (tabs) => {
      void callTool("run_cell", { buffer_id: tabs.notebook, cell_id: "c1" })
    },
    cancelled: "superseded",
    fate: "open",
  },
]

beforeEach(async () => {
  __resetNotebookControllerForTests()
  __resetNotebookAIBridgeForTests()
  __resetNotebookBufferQueuesForTests()
  __resetNotebookDexieControllerForTests()
  clearStatementClassCache()
  toastError.mockReset()
  vi.stubGlobal(
    "matchMedia",
    () =>
      ({
        matches: false,
        addListener: () => undefined,
        removeListener: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList,
  )
  await db.open()
  await db.notebook_results.clear()
})

describe("an agent's run of the open notebook's cell, stopped from outside", () => {
  describe.each(PHASES)("$phase", ({ reach, notStarted }) => {
    it.each(STOPS)(
      "names the cause when $stop",
      async ({ notebook, prepare, end, cancelled, fate }) => {
        // Given the agent runs the open notebook's cell
        const tabs = await seedTabs(notebook)
        const server = holdServer()
        const { unmount } = await openConsole(server, tabs)
        const run = resultOf(
          callTool("run_cell", { buffer_id: tabs.notebook, cell_id: "c1" }),
        )
        await reach(server)

        // When the run is stopped this way
        await prepare?.(tabs)
        await act(async () => {
          await end(tabs)
        })

        // Then the tab is where the stop leaves it, and the run's result names
        // that cause, and only that one
        expect(fateOf(await db.buffers.get(tabs.notebook))).toBe(fate)
        const result = await run
        expect(result).toMatchObject({
          success: false,
          cancelled,
          ...(notStarted
            ? { queryCount: 0, results: [] }
            : { queryCount: 0, unverified: true }),
        })
        expect(result.note).toMatch(notStarted ? /^Run NOT started/ : /^Run/)
        expect(causesNamedBy(result.note as string)).toEqual([cancelled])
        unmount()
      },
    )

    it("claims no cause the user did not give when the user stops the cell", async () => {
      // Given the agent runs the open notebook's cell
      const tabs = await seedTabs()
      const server = holdServer()
      const { unmount } = await openConsole(server, tabs)
      const run = resultOf(
        callTool("run_cell", { buffer_id: tabs.notebook, cell_id: "c1" }),
      )
      await reach(server)

      // When the user presses the cell's Stop
      act(() => openNotebookActions.current?.cancelCell("c1"))

      // Then a run stopped before its SQL was sent is reported cancelled, and
      // one stopped while its SQL ran records the stopped statement; neither
      // says the notebook was left, deleted or closed
      const result = await run
      expect(result.cancelled).toBe(notStarted ? "cancelled" : undefined)
      const note = typeof result.note === "string" ? result.note : ""
      expect(causesNamedBy(note)).toEqual(notStarted ? ["cancelled"] : [])
      unmount()
    })
  })
})

describe("what a cell and the agent's next read of it say of a stopped run", () => {
  const TIMED_OUT = "The agent's tool call timed out"
  const CANCELLED = "Cancelled by user"
  const stops = [
    {
      stop: "the deadline of the agent's call",
      end: (call: AbortController) => call.abort(TOOL_DEADLINE_REASON),
      error: TIMED_OUT,
      reason: "deadline",
    },
    {
      stop: "the user's Stop in the chat",
      end: (call: AbortController) => call.abort(),
      error: CANCELLED,
      reason: "user",
    },
  ]
  const WRITE = "INSERT INTO trades VALUES (1)"
  const cells = [
    { cell: "one query", sql: SQL, sent: 1, results: ["error"] },
    {
      cell: "two queries",
      sql: `${SQL};\n${SQL} LIMIT 1`,
      sent: 2,
      results: ["error", "error"],
    },
    {
      cell: "a script that writes",
      sql: `${WRITE};\n${SQL}`,
      sent: 1,
      results: ["error", "cancelled"],
    },
  ]
  const notebooks = [
    { place: "the open notebook", idOf: (tabs: Tabs) => tabs.notebook },
    { place: "a background notebook", idOf: (tabs: Tabs) => tabs.other },
  ]
  const cases = notebooks.flatMap((notebook) =>
    cells.flatMap((cell) =>
      stops.map((stop) => ({ ...notebook, ...cell, ...stop })),
    ),
  )

  it.each(cases)(
    "names $stop, for $cell in $place",
    async ({ idOf, sql, sent, results, end, error, reason }) => {
      // Given the server runs a cell for the agent
      const tabs = await seedTabs()
      const bufferId = idOf(tabs)
      await db.buffers.update(bufferId, {
        notebookViewState: { cells: [{ id: "run", position: 0, value: sql }] },
      })
      const server = holdServer()
      server.quest.validateQuery = (query) =>
        Promise.resolve(
          query === WRITE
            ? { queryType: "INSERT" }
            : { query, columns: [], timestamp: 0 },
        )
      const { unmount } = await openConsole(server, tabs)
      const call = new AbortController()
      const run = callTool(
        "run_cell",
        { buffer_id: bufferId, cell_id: "run" },
        call.signal,
      )
      await waitFor(() => expect(server.queries).toHaveLength(sent))

      // When its run is stopped
      await act(async () => {
        end(call)
        await run
      })

      // Then the cell's result says what stopped each statement
      const saved = await waitFor(async () => {
        const snapshot = await loadCellSnapshot(bufferId, "run")
        expect(snapshot?.results).toHaveLength(results.length)
        return snapshot?.results
      })
      expect(saved).toMatchObject(
        results.map((type) => ({
          type,
          ...(type === "error" ? { error } : { reason }),
        })),
      )

      // And so does the agent's next read of the notebook
      const state = await callTool("get_notebook_state", {
        buffer_id: bufferId,
      })
      expect(state.content).toContain(`"last_run_error_summary":"${error}"`)
      expect(state.content.includes(CANCELLED)).toBe(error === CANCELLED)
      unmount()
    },
  )
})

// A notebook whose cell uses the values of a list.
const list = "SELECT x FROM symbols"
const cell = "SELECT @sym AS chosen"
const seedListTabs = (patch: Partial<NotebookCell> = {}) =>
  seedTabs({
    notebookViewState: {
      cells: [{ id: "c1", position: 0, value: cell, ...patch }],
      settings: {
        variables: [
          {
            ...createListVariable("sym"),
            source: { type: "query", query: list },
          },
        ],
      },
    },
  })

describe("an agent retrying a failed list before the first cell run", () => {
  const retryList = async () => {
    const tabs = await seedListTabs()
    const server = holdServer()
    server.answerValidations()
    const { unmount } = await openConsole(server, tabs)
    const actions = openNotebookActions.current!
    const controller = getController(tabs.notebook)!
    // Keep a usable value from the first load when the second fails.
    const answerList = async (index: number, error?: string) => {
      await waitFor(() =>
        expect(server.queries).toEqual(Array(index + 1).fill(list)),
      )
      await act(async () => {
        server.completeQuery(index, error)
        await controller.waitForVariableOptions()
      })
    }
    await answerList(0)
    act(() => actions.refreshVariableOptions("sym"))
    await answerList(1, "table is busy")
    expect(actions.getDeclareEntries()).toEqual([{ name: "sym", value: "1" }])
    const agent = new AbortController()
    const args = { buffer_id: tabs.notebook, cell_id: "c1" }
    const run = resultOf(callTool("run_cell", args, agent.signal))
    await waitFor(() => expect(server.queries).toEqual([list, list, list]))
    return { actions, agent, answerList, args, run, server, tabs, unmount }
  }

  it("interrupts the live run on departure and only runs a new background request", async () => {
    // Given a retry in the open notebook
    const { args, run, server, tabs, unmount } = await retryList()

    // When the user leaves before it answers
    await act(async () => {
      await editor.setActiveBuffer(
        (await bufferStore.getById(tabs.sql)) as Buffer,
      )
    })

    // Then no cell SQL is sent, and no result is claimed or stored
    expect(server.queries).toEqual([list, list, list])
    expect(await run).toMatchObject({
      success: false,
      cancelled: "notebook_left",
      queryCount: 0,
      results: [],
    })
    expect(await loadCellSnapshot(tabs.notebook, "c1")).toBeUndefined()

    // A new run deliberately requested in the background records both rows and status.
    const background = resultOf(callTool("run_cell", args))
    await waitFor(() =>
      expect(server.queries).toEqual([list, list, list, list]),
    )
    server.completeQuery(3)
    await waitFor(() =>
      expect(server.queries).toEqual([list, list, list, list, cell]),
    )
    await act(async () => {
      server.completeQuery(4)
      expect(await background).toMatchObject({ success: true, queryCount: 1 })
    })
    expect(
      (await db.buffers.get(tabs.notebook))?.notebookViewState?.cells[0]
        .lastRunStatus,
    ).toBe("success")
    expect(await loadCellSnapshot(tabs.notebook, "c1")).toMatchObject({
      results: [{ query: cell, dataset: [[1]] }],
    })
    unmount()
  })

  it("can be stopped while waiting for the list", async () => {
    // Given the agent is waiting for the list, not yet validating cell SQL
    const { actions, answerList, run, server, unmount } = await retryList()

    // When the user stops it
    await act(async () => {
      actions.cancelCell("c1")
      expect(await run).toMatchObject({
        success: false,
        cancelled: "cancelled",
        queryCount: 0,
      })
    })

    // Then even a later answer to the shared list cannot launch the cell
    await answerList(2)
    expect(server.queries).toEqual([list, list, list])
    unmount()
  })

  it("does not submit the agent's old SQL if the cell changes during retry", async () => {
    // Given a failed list retry for the cell's original SQL
    const { actions, answerList, run, server, unmount } = await retryList()

    // When the user edits the cell before the list settles
    act(() => actions.updateCell("c1", { value: "SELECT 2" }))
    await answerList(2)

    // Then neither validation nor execution submits the stale statement
    expect(server.validations).not.toContain(cell)
    expect(server.queries).toEqual([list, list, list])
    expect(await run).toMatchObject({
      success: false,
      interruption: "cell_changed",
      queryCount: 0,
    })
    unmount()
  })

  it("leaves a confirmed manual run alone when the older request aborts", async () => {
    // Given a new manual run requested while the agent waits
    const { actions, agent, answerList, run, server, unmount } =
      await retryList()
    let manual!: ReturnType<typeof actions.runCell>
    act(() => {
      manual = actions.runCell("c1")
    })

    // When the user confirms replacing the agent, then cancels the agent request
    expect(questExecution.isDialogOpen()).toBe(true)
    await act(() => questExecution.confirmPending())
    act(() => agent.abort())
    await answerList(2)

    // Then only the manual run executes and publishes the result
    expect(await run).toMatchObject({
      success: false,
      cancelled: "superseded",
      queryCount: 0,
    })
    await waitFor(() =>
      expect(server.queries).toEqual([list, list, list, cell]),
    )
    await act(async () => {
      server.completeQuery(3)
      expect((await manual).ok).toBe(true)
    })
    expect(actions.getCellsSnapshot()[0].lastRunStatus).toBe("success")
    unmount()
  })
})

// The open notebook's first cell as the notebook shows it in Edit, and the
// controls of Run all above it.
let scrollToFirstCell: () => void
const FirstCell = () => {
  const { cells, runningCellIds } = useNotebookCellsState()
  const refresh = useCellRefresh()!
  const bands = useCellVirtualizationEngine()!
  scrollToFirstCell = () => {
    refresh.setVisible(cells[0].id, true)
    bands.reportMountBand(cells[0].id, true, 0)
    bands.reportRetainBand(cells[0].id, true)
  }
  return (
    <>
      <MaximizedNotebookBatchControls />
      <Cell
        cell={cells[0]}
        index={0}
        totalCells={cells.length}
        autoRefreshDefault={false}
        isFocused={false}
        isMaximized={false}
        isRunning={runningCellIds.has(cells[0].id)}
      />
    </>
  )
}

// A run locks its cell, whoever started it. The cell then offers one Stop, also
// before a statement is sent, which ends the run.
describe("a run that waits for a list", () => {
  const press = (name: string) =>
    fireEvent.click(screen.getByRole("button", { name }))
  const byAgent = (tabs: Tabs) =>
    callTool("run_cell", { buffer_id: tabs.notebook, cell_id: "c1" })
  const RUNS: {
    who: string
    cell?: Partial<NotebookCell>
    hasRows?: boolean
    start: (tabs: Tabs) => unknown
    stop?: string
  }[] = [
    { who: "the user's first run", start: () => press("Run cell") },
    {
      who: "the user's run of a cell with rows",
      hasRows: true,
      start: () => openNotebookActions.current!.runCellFromEdit("c1"),
    },
    { who: "the user's Draw", start: () => press("Draw") },
    { who: "an agent's first run", start: byAgent },
    {
      who: "an agent's first run, of a write",
      cell: { value: "INSERT INTO t SELECT @sym" },
      start: byAgent,
    },
    {
      who: "an agent's run of a cell with rows",
      hasRows: true,
      start: byAgent,
    },
    {
      who: "an agent's run of a chart",
      cell: { mode: "draw" },
      start: byAgent,
    },
    {
      who: "the run that a paste starts",
      start: () =>
        openNotebookActions.current!.runCell("c1", undefined, undefined, true, {
          kind: "autoRun",
          initiator: "user",
        }),
    },
    {
      who: "Run all",
      start: async (tabs) =>
        editor.setActiveBuffer(
          (await bufferStore.getById(tabs.notebook)) as Buffer,
          {
            notebookBatch: {
              cells: [{ id: "c1", sql: cell }],
              stopAfterFailure: true,
            },
          },
        ),
    },
    {
      who: "a chart that draws itself",
      cell: { mode: "draw" },
      start: () => undefined,
      stop: "Stop chart loading",
    },
  ]
  it.each(RUNS)(
    "can be stopped where it is: $who",
    async ({ cell: patch, hasRows, start, stop = "Stop run" }) => {
      // Given a cell, and a list it uses that loads
      vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
      const tabs = await seedListTabs(patch)
      const server = holdServer()
      server.answerValidations()
      const { unmount } = await openConsole(server, tabs, <FirstCell />)
      const actions = openNotebookActions.current!
      const controller = getController(tabs.notebook)!
      const sent = [list]
      await waitFor(() => expect(server.queries).toEqual(sent))
      const answer = (index: number) =>
        act(async () => {
          server.completeQuery(index)
          await controller.waitForVariableOptions()
        })
      if (hasRows) {
        await answer(0)
        act(() => void actions.runCell("c1"))
        await waitFor(() => expect(server.queries).toEqual([list, cell]))
        await answer(1)
        act(() => actions.refreshVariableOptions("sym"))
        sent.push(cell, list)
        await waitFor(() => expect(server.queries).toEqual(sent))
      }
      const { result } = actions.getCellsSnapshot()[0]
      act(() => scrollToFirstCell())

      // When it is run, and the user presses Stop
      act(() => void start(tabs))
      const button = await screen.findByRole("button", { name: stop })
      await act(async () => {
        fireEvent.click(button)
        await Promise.resolve()
      })

      // Then the cell is free again, and nothing is sent when the list answers
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: stop })).toBeNull(),
      )
      await answer(sent.length - 1)
      expect(server.queries).toEqual(sent)
      expect(actions.getCellsSnapshot()[0].result).toBe(result)
      for (const name of ["Run cell", "Draw", "View table", "View chart"])
        for (const control of screen.queryAllByRole("button", { name }))
          expect(control).toHaveAttribute("aria-disabled", "false")
      unmount()
    },
  )

  it("shows no Stop for a wait that is over in a moment", async () => {
    // Given a cell with an agent's run that waits
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
    const tabs = await seedListTabs()
    const server = holdServer()
    server.answerValidations()
    const { unmount } = await openConsole(server, tabs, <FirstCell />)
    await waitFor(() => expect(server.queries).toEqual([list]))

    // When the run starts
    act(() => void byAgent(tabs))
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Run cell" })).toHaveAttribute(
        "aria-disabled",
        "true",
      ),
    )

    // Then
    expect(screen.queryByRole("button", { name: "Stop run" })).toBeNull()
    unmount()
  })
})

// After a page load the console has not checked any statement, and it cannot
// check one before its list has loaded.
describe("Refresh of a table right after a page load", () => {
  const reads = ["SELECT @sym AS a", "SELECT @sym AS b"]
  const withWrite = ["SELECT @sym AS a", "INSERT INTO t SELECT @sym"]
  const open = async (tabs: Tabs, failsChecks = false) => {
    const server = holdServer()
    server.quest.validateQuery = (query) =>
      failsChecks && query !== list
        ? Promise.reject(new TypeError("Failed to fetch"))
        : Promise.resolve(
            query.startsWith("INSERT")
              ? { query, queryType: "INSERT" }
              : { query, columns: [], timestamp: -1 },
          )
    const { unmount } = await openConsole(server, tabs, <FirstCell />)
    act(() => scrollToFirstCell())
    const answer = async (...queries: string[]) => {
      for (const sql of queries) {
        await waitFor(() => expect(server.queries).toContain(sql))
        await act(async () => {
          server.completeQuery(server.queries.lastIndexOf(sql))
          await Promise.resolve()
        })
      }
    }
    return { server, answer, unmount }
  }

  it.each([
    { what: "reads its statements in place", statements: reads, sent: reads },
    {
      what: "sends nothing if one of them writes",
      statements: withWrite,
      sent: [],
      says: "This cell contains DDL/DML, auto-refresh is disabled",
    },
    {
      what: "sends nothing if they cannot be checked",
      statements: reads,
      failsChecks: true,
      sent: [],
      says: "Refresh failed: Failed to fetch",
    },
  ])("$what", async ({ statements, failsChecks, sent, says = "" }) => {
    // Given a cell with rows that shows its second result
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
    const tabs = await seedListTabs({ value: statements.join("; ") })
    const shown = () =>
      openNotebookActions.current!.getCellsSnapshot()[0].result
    const before = await open(tabs)
    await before.answer(list)
    act(() => void openNotebookActions.current!.runCell("c1"))
    await before.answer(...statements)
    const [, second] = statementKeysFor(statements)
    act(() => openNotebookActions.current!.setActiveStatement("c1", second))
    await waitFor(async () =>
      expect(await loadCellSnapshot(tabs.notebook, "c1")).toMatchObject({
        activeResultIndex: 1,
      }),
    )
    before.unmount()
    clearStatementClassCache()

    // When the user presses Refresh before the list has loaded
    const { server, answer, unmount } = await open(tabs, failsChecks)
    fireEvent.click(await screen.findByRole("button", { name: "Refresh" }))
    const rows = shown()
    await answer(list, ...sent)

    // Then the rows stay until the new ones are there, in the same tab. The
    // button stays busy for at least a second.
    await waitFor(
      () =>
        expect(screen.getByRole("button", { name: "Refresh" })).toHaveAttribute(
          "aria-busy",
          "false",
        ),
      { timeout: 3000 },
    )
    expect(server.queries).toEqual([list, ...sent])
    expect(rows?.results).toHaveLength(2)
    expect(shown()?.timestamp).toBe(rows?.timestamp)
    expect(shown()?.activeResultIndex).toBe(1)
    expect(document.body.innerHTML).toContain(says)
    unmount()
  })
})

describe("the agent's workspace operations", () => {
  // Each operation, by the stops above it performs on the open notebook; an
  // operation that leaves the open notebook mounted performs none. A new
  // operation fails to compile here until it is classified.
  const STOPS_BY_OPERATION: Record<
    keyof NotebookWorkspaceController,
    string[]
  > = {
    createNotebook: [],
    duplicateNotebook: [],
    restoreTab: [],
    renameTab: [],
    archiveTab: ["the agent closes the notebook with archive_tab"],
    deleteTab: ["the agent deletes the notebook with delete_tab"],
    activateTab: [
      "the agent activates another tab at the user's request",
      "an MCP client activates another tab",
    ],
    activateNotebook: [
      "the agent opens another notebook at the user's request",
      "an MCP client opens another notebook",
      "the user views the agent's change to another notebook",
    ],
  }

  it("are each covered by the stops of an open notebook's runs", async () => {
    // Given the mounted workspace
    const tabs = await seedTabs()
    const { unmount } = await openConsole(holdServer(), tabs)

    // When its operations are listed
    const operations = Object.keys(requireWorkspace()).sort()

    // Then each one is classified, and each stop it performs is in the table
    expect(operations).toEqual(Object.keys(STOPS_BY_OPERATION).sort())
    const stops = new Set(STOPS.map(({ stop }) => stop))
    for (const stop of Object.values(STOPS_BY_OPERATION).flat()) {
      expect(stops, stop).toContain(stop)
    }
    unmount()
  })
})

// The tab removals, each with the cause its runs report.
const REMOVALS = STOPS.filter(
  ({ cancelled }) =>
    cancelled === "notebook_deleted" || cancelled === "notebook_archived",
)

describe("every agent tool that runs a cell, when the open notebook is removed", () => {
  // The agent tools that run a cell of the notebook, and where each puts the
  // run's outcome in its result.
  const RUNNING_TOOLS = [
    {
      tool: "run_cell",
      call: (tabs: Tabs) =>
        callTool("run_cell", { buffer_id: tabs.notebook, cell_id: "c1" }),
      outcome: (result: Record<string, unknown>) => result,
    },
    {
      tool: "add_cell with run",
      call: (tabs: Tabs) =>
        callTool("add_cell", { buffer_id: tabs.notebook, sql: SQL, run: true }),
      outcome: (result: Record<string, unknown>) => result,
    },
    {
      tool: "apply_notebook_state",
      call: (tabs: Tabs) =>
        callTool("apply_notebook_state", {
          buffer_id: tabs.notebook,
          cells: [{ id: "c1", value: SQL, mode: "run" }],
        }),
      outcome: (result: Record<string, unknown>) =>
        (result.runs as Array<Record<string, unknown>>)[0],
    },
  ]
  const cases = RUNNING_TOOLS.flatMap((tool) =>
    REMOVALS.map((removal) => ({ ...tool, ...removal })),
  )

  // The cause each removal reports, by where it left the tab. A tool that
  // edits an example makes it the user's copy, which its X then closes into
  // the history instead of deleting.
  const causeOfRemoval: Record<Exclude<Fate, "open">, RunCancellation> = {
    deleted: "notebook_deleted",
    closed: "notebook_archived",
  }

  it.each(cases)(
    "$tool names the removal when $stop",
    async ({ call, outcome, notebook, prepare, end }) => {
      // Given the agent's tool runs a cell of the open notebook
      const tabs = await seedTabs(notebook)
      const server = holdServer()
      const { unmount } = await openConsole(server, tabs)
      const result = resultOf(call(tabs))
      await waitFor(() => expect(server.validations).toHaveLength(1))

      // When the notebook's tab is removed
      await prepare?.(tabs)
      await act(async () => {
        await end(tabs)
      })

      // Then the tool's result names the removal, and only that cause
      const fate = fateOf(await db.buffers.get(tabs.notebook))
      expect(fate).not.toBe("open")
      const cancelled = causeOfRemoval[fate as Exclude<Fate, "open">]
      const run = outcome(await result)
      expect(run.cancelled).toBe(cancelled)
      expect(causesNamedBy(run.note as string)).toEqual([cancelled])
      unmount()
    },
  )
})

describe("the console's automatic run of the open notebook's cell", () => {
  it.each(REMOVALS)(
    "leaves the cell without a retry or a warning when $stop",
    async ({ notebook, prepare, end }) => {
      // Given the console runs the open notebook's cell by itself (an example
      // or a table notebook just opened)
      const tabs = await seedTabs(notebook)
      const server = holdServer()
      const { unmount } = await openConsole(server, tabs)
      let autoRun = Promise.resolve()
      act(() => {
        autoRun = runCellsAutomatically(tabs.notebook, ["c1"])
      })
      await waitFor(() => expect(server.validations).toHaveLength(1))

      // When the notebook's tab is removed while its SQL is checked
      await prepare?.(tabs)
      await act(async () => {
        await end(tabs)
      })
      await act(() => autoRun)

      // Then the cell is not run again anywhere, and the user is not told it
      // could not be run
      expect(server.validations).toHaveLength(1)
      expect(server.queries).toEqual([])
      expect(toastError).not.toHaveBeenCalled()
      unmount()
    },
  )
})

describe("the console's automatic run of the open notebook's cell, when the agent switches tabs", () => {
  it.each(PHASES)(
    "runs the cell once more in the background when the switch lands $phase",
    async ({ reach }) => {
      // Given the console runs the open notebook's cell by itself
      const tabs = await seedTabs()
      const server = holdServer()
      const { unmount } = await openConsole(server, tabs)
      let autoRun = Promise.resolve()
      act(() => {
        autoRun = runCellsAutomatically(tabs.notebook, ["c1"])
      })
      await reach(server)
      const sentBefore = server.queries.length

      // When the agent switches to another tab, and the server answers
      // everything the cell sends from then on
      await act(async () => {
        await callTool("activate_tab", { buffer_id: tabs.sql })
      })
      act(() => server.answerValidations())
      await waitFor(() => expect(server.queries).toHaveLength(sentBefore + 1))
      act(() => server.completeQuery(sentBefore))
      await act(() => autoRun)

      // Then the cell was sent once more, its result saved in the
      // background, and the user is not told it could not be run
      expect(server.queries).toEqual(Array(sentBefore + 1).fill(SQL))
      expect(await loadCellSnapshot(tabs.notebook, "c1")).toMatchObject({
        results: [{ type: "dql", query: SQL }],
      })
      expect(toastError).not.toHaveBeenCalled()
      unmount()
    },
  )
})

describe("a notebook an agent switched away from", () => {
  it("reports its runs as left, not switched, when the user returns and leaves it", async () => {
    // Given a notebook the agent switched away from, then the user opened
    // again
    const tabs = await seedTabs()
    const server = holdServer()
    const { unmount } = await openConsole(server, tabs)
    await act(async () => {
      await callTool("activate_tab", { buffer_id: tabs.sql })
    })
    await waitFor(() => expect(getController(tabs.notebook)).toBeUndefined())
    await act(async () => {
      await editor.setActiveBuffer(
        (await bufferStore.getById(tabs.notebook)) as Buffer,
      )
    })
    await waitFor(() => expect(getController(tabs.notebook)).toBeDefined())
    const run = resultOf(
      callTool("run_cell", { buffer_id: tabs.notebook, cell_id: "c1" }),
    )
    await waitFor(() => expect(server.validations).toHaveLength(1))

    // When the user activates another tab
    await act(async () => {
      await editor.setActiveBuffer(
        (await bufferStore.getById(tabs.sql)) as Buffer,
      )
    })

    // Then the run says the user left the notebook
    const result = await run
    expect(result.cancelled).toBe("notebook_left")
    expect(causesNamedBy(result.note as string)).toEqual(["notebook_left"])
    unmount()
  })
})

describe("a closed notebook the user reopens", () => {
  it("reports its runs as left, not closed, when the user leaves it again", async () => {
    // Given a notebook the user closed and reopened from the history, which
    // makes it the open tab again
    const tabs = await seedTabs()
    const server = holdServer()
    const { unmount } = await openConsole(server, tabs)
    await act(() => editor.closeBuffer(tabs.notebook))
    expect(getController(tabs.notebook)).toBeUndefined()
    await act(() => editor.restoreBuffer(tabs.notebook))
    await waitFor(() => expect(getController(tabs.notebook)).toBeDefined())
    const run = resultOf(
      callTool("run_cell", { buffer_id: tabs.notebook, cell_id: "c1" }),
    )
    await waitFor(() => expect(server.validations).toHaveLength(1))

    // When the user activates another tab
    await act(async () => {
      await editor.setActiveBuffer(
        (await bufferStore.getById(tabs.sql)) as Buffer,
      )
    })

    // Then the run says the user left the notebook, not that it was closed
    const result = await run
    expect(result.cancelled).toBe("notebook_left")
    expect(causesNamedBy(result.note as string)).toEqual(["notebook_left"])
    unmount()
  })
})

// What the agent is told when the notebook of its background run is opened
// while the run is in flight, worded independently of the console: the
// user's opening and the agent's own activation each have their words, and a
// result names exactly one.
type Opening = Extract<
  NonNullable<RunCellSummary["interruption"]>,
  "mounted" | "agent_opened"
>
const OPENING_WORDS: Record<Opening, RegExp> = {
  mounted: /the user opened this notebook/,
  agent_opened: /the agent opened this notebook/,
}
const openingsNamedBy = (note: string) =>
  Object.entries(OPENING_WORDS)
    .filter(([, words]) => words.test(note))
    .map(([opening]) => opening)

const succeeded = async (
  call: Promise<{ content: string; is_error?: boolean }>,
) => {
  const { content, is_error } = await call
  expect(is_error, content).toBeUndefined()
}
const mcpSucceeded = async (call: ReturnType<typeof callMcpTool>) => {
  const { content, isError } = await call
  expect(isError, textOf(content[0])).toBe(false)
}

// Every way the background notebook (Other) comes on screen while a run of
// its cell is in flight, and the interruption its run reports: the agent's
// own activate_tab or activate_notebook, and the next tab the console opens
// after the agent's archive_tab or delete_tab of the tab on screen, from the
// AI chat or an MCP client, are the agent's openings; any other is the
// user's. `notebook` places the open notebook right after
// Other, so that removing it brings Other on screen.
const OPENINGS: Array<{
  opening: string
  notebook?: Partial<Buffer>
  // What must render before `open`, as for STOPS.
  prepare?: (tabs: Tabs) => Promise<void>
  open: (tabs: Tabs) => Promise<void>
  interruption: Opening
}> = [
  {
    opening: "the user activates the notebook",
    open: async (tabs) => {
      await editor.setActiveBuffer(
        (await bufferStore.getById(tabs.other)) as Buffer,
      )
    },
    interruption: "mounted",
  },
  {
    opening: "the user views the agent's change to the notebook",
    prepare: (tabs) => showAgentChange(tabs.other, "o1"),
    open: () => agentChanges.view(),
    interruption: "mounted",
  },
  {
    opening: "the agent activates the notebook with activate_tab",
    open: (tabs) =>
      succeeded(callTool("activate_tab", { buffer_id: tabs.other })),
    interruption: "agent_opened",
  },
  {
    opening: "the agent opens the notebook with activate_notebook",
    open: (tabs) =>
      succeeded(
        callTool("activate_notebook", {
          buffer_id: tabs.other,
          cell_to_focus: "o1",
        }),
      ),
    interruption: "agent_opened",
  },
  {
    opening: "an MCP client activates the notebook",
    open: (tabs) =>
      mcpSucceeded(callMcpTool("activate_tab", { buffer_id: tabs.other })),
    interruption: "agent_opened",
  },
  {
    opening: "an MCP client opens the notebook",
    open: (tabs) =>
      mcpSucceeded(
        callMcpTool("activate_notebook", {
          buffer_id: tabs.other,
          cell_to_focus: "o1",
        }),
      ),
    interruption: "agent_opened",
  },
  {
    opening: "the user closes the tab on screen",
    notebook: { position: 3 },
    open: (tabs) => editor.closeBuffer(tabs.notebook),
    interruption: "mounted",
  },
  {
    opening: "the agent closes the tab on screen with archive_tab",
    notebook: { position: 3 },
    open: (tabs) =>
      succeeded(callTool("archive_tab", { buffer_id: tabs.notebook })),
    interruption: "agent_opened",
  },
  {
    opening: "an MCP client deletes the tab on screen with delete_tab",
    notebook: { position: 3 },
    open: (tabs) =>
      mcpSucceeded(callMcpTool("delete_tab", { buffer_id: tabs.notebook })),
    interruption: "agent_opened",
  },
]

describe("the openings of a notebook", () => {
  // Each workspace operation, by the openings above it performs on a
  // background notebook. A new operation fails to compile here until it is
  // classified. The tab removals open the next tab only when they remove the
  // tab on screen.
  const OPENINGS_BY_OPERATION: Record<
    keyof NotebookWorkspaceController,
    string[]
  > = {
    createNotebook: [],
    duplicateNotebook: [],
    restoreTab: [],
    renameTab: [],
    archiveTab: ["the agent closes the tab on screen with archive_tab"],
    deleteTab: ["an MCP client deletes the tab on screen with delete_tab"],
    activateTab: [
      "the agent activates the notebook with activate_tab",
      "an MCP client activates the notebook",
    ],
    activateNotebook: [
      "the agent opens the notebook with activate_notebook",
      "an MCP client opens the notebook",
      "the user views the agent's change to the notebook",
    ],
  }

  it("cover every workspace operation", async () => {
    // Given the mounted workspace
    const tabs = await seedTabs()
    const { unmount } = await openConsole(holdServer(), tabs)

    // When its operations are listed
    const operations = Object.keys(requireWorkspace()).sort()

    // Then each one is classified, and each opening it performs is listed
    expect(operations).toEqual(Object.keys(OPENINGS_BY_OPERATION).sort())
    const openings = new Set(OPENINGS.map(({ opening }) => opening))
    for (const opening of Object.values(OPENINGS_BY_OPERATION).flat()) {
      expect(openings, opening).toContain(opening)
    }
    unmount()
  })
})

describe("an agent's run of a background notebook's cell, when the notebook is opened", () => {
  // Every agent tool that runs a cell, and where it puts the run's outcome.
  // `typed`: the outcome carries the typed interruption besides the note.
  const BACKGROUND_RUNS: Array<{
    tool: string
    call: (tabs: Tabs) => Promise<Record<string, unknown>>
    outcome: (result: Record<string, unknown>) => Record<string, unknown>
    typed: boolean
  }> = [
    {
      tool: "run_cell",
      call: (tabs) =>
        resultOf(
          callTool("run_cell", { buffer_id: tabs.other, cell_id: "o1" }),
        ),
      outcome: (result) => result,
      typed: true,
    },
    {
      tool: "run_cell from an MCP client",
      call: async (tabs) => {
        const freshness = createNotebookFreshness()
        await mcpSucceeded(
          callMcpTool(
            "get_notebook_state",
            { buffer_id: tabs.other },
            freshness,
          ),
        )
        const { content, isError } = await callMcpTool(
          "run_cell",
          { buffer_id: tabs.other, cell_id: "o1" },
          freshness,
        )
        expect(isError, textOf(content[0])).toBe(false)
        return JSON.parse(textOf(content[0])) as Record<string, unknown>
      },
      outcome: (result) => result,
      typed: true,
    },
    {
      tool: "add_cell with run",
      call: (tabs) =>
        resultOf(
          callTool("add_cell", { buffer_id: tabs.other, sql: SQL, run: true }),
        ),
      outcome: (result) => result,
      typed: false,
    },
    {
      tool: "apply_notebook_state",
      call: (tabs) =>
        resultOf(
          callTool("apply_notebook_state", {
            buffer_id: tabs.other,
            cells: [{ id: "o1", value: SQL, mode: "run" }],
          }),
        ),
      outcome: (result) => (result.runs as Array<Record<string, unknown>>)[0],
      typed: false,
    },
  ]

  // Every tool with every opening while the cell's SQL runs, and run_cell
  // with every opening in both phases: the background run reports the opening
  // the same way in either phase, and each tool passes it on the same way.
  const [beforeSent, whileRunning] = PHASES
  const cases = [
    ...BACKGROUND_RUNS.flatMap((run) =>
      OPENINGS.map((opening) => ({ ...whileRunning, ...run, ...opening })),
    ),
    ...OPENINGS.map((opening) => ({
      ...beforeSent,
      ...BACKGROUND_RUNS[0],
      ...opening,
    })),
  ]

  it.each(cases)(
    "$tool names who opened it when $opening $phase",
    async ({
      call,
      outcome,
      reach,
      notebook,
      prepare,
      open,
      interruption,
      typed,
    }) => {
      // Given the agent's tool runs a cell of the background notebook
      const tabs = await seedTabs(notebook)
      const server = holdServer()
      const { unmount } = await openConsole(server, tabs)
      const result = call(tabs)
      await reach(server)

      // When the notebook is opened this way, and the server answers
      // everything the cell sends
      await prepare?.(tabs)
      await act(async () => {
        await open(tabs)
      })
      await waitFor(() => expect(getController(tabs.other)).toBeDefined())
      act(() => server.answerValidations())
      await waitFor(() => expect(server.queries).toHaveLength(1))
      act(() => server.completeQuery(0))

      // Then the run's result is not recorded, and says who opened the
      // notebook, and only that
      const ran = outcome(await result)
      expect(ran).toMatchObject({
        unverified: true,
        ...(typed ? { interruption } : {}),
      })
      expect(openingsNamedBy(ran.note as string)).toEqual([interruption])
      expect(causesNamedBy(ran.note as string)).toEqual([])
      unmount()
    },
  )
})

describe("the AI preview tab, closed by the user", () => {
  it("names the user as the opener of the notebook it returns to", async () => {
    // Given the AI preview tab shown over the open notebook, and the agent's
    // run of the notebook's cell in flight in the background
    const tabs = await seedTabs()
    const server = holdServer()
    const { unmount } = await openConsole(server, tabs)
    await act(() =>
      editor.showPreviewBuffer({
        type: "diff",
        original: SQL,
        modified: "SELECT 1",
      }),
    )
    await waitFor(() => expect(getController(tabs.notebook)).toBeUndefined())
    const result = resultOf(
      callTool("run_cell", { buffer_id: tabs.notebook, cell_id: "c1" }),
    )
    await PHASES[1].reach(server)

    // When the user closes the preview (its Accept, Reject or X), which brings
    // the notebook back, and the server answers the cell's SQL
    await act(() => editor.closePreviewBuffer())
    await waitFor(() => expect(getController(tabs.notebook)).toBeDefined())
    act(() => server.completeQuery(0))

    // Then the run's result is not recorded, and says the user opened the
    // notebook: the preview's close is the user's, not an agent's tab tool
    const ran = await result
    expect(ran).toMatchObject({ unverified: true, interruption: "mounted" })
    expect(openingsNamedBy(ran.note as string)).toEqual(["mounted"])
    unmount()
  })
})

describe("the console's automatic run of a background notebook's cell, when the notebook is opened", () => {
  it.each(OPENINGS)(
    "runs the cell once more in the open notebook when $opening",
    async ({ notebook, prepare, open }) => {
      // Given the console runs a background notebook's cell by itself (an
      // example opened behind the tab running a script)
      const tabs = await seedTabs(notebook)
      const server = holdServer()
      const { unmount } = await openConsole(server, tabs)
      let autoRun = Promise.resolve()
      act(() => {
        autoRun = runCellsAutomatically(tabs.other, ["o1"])
      })
      await waitFor(() => expect(server.validations).toHaveLength(1))
      act(() => server.answerValidations())
      await waitFor(() => expect(server.queries).toHaveLength(1))

      // When the notebook is opened this way while its SQL runs, and the
      // server answers everything the cell sends from then on
      await prepare?.(tabs)
      await act(async () => {
        await open(tabs)
      })
      await waitFor(() => expect(getController(tabs.other)).toBeDefined())
      act(() => server.completeQuery(0))
      await waitFor(() => expect(server.queries).toHaveLength(2))
      act(() => server.completeQuery(1))
      await act(() => autoRun)

      // Then the cell was sent once more, by the open notebook, and the user
      // is not told it could not be run
      expect(server.queries).toEqual([SQL, SQL])
      expect(toastError).not.toHaveBeenCalled()
      unmount()
    },
  )
})

describe("every agent tool that runs a cell, when a script the user started owns the cell", () => {
  // The agent tools that run an existing cell, and where each puts the run's
  // outcome in its result. add_cell with run runs the cell it adds, which no
  // script owns.
  const RUNNING_TOOLS = [
    {
      tool: "run_cell",
      call: (tabs: Tabs) =>
        resultOf(
          callTool("run_cell", { buffer_id: tabs.notebook, cell_id: "c1" }),
        ),
      outcome: (result: Record<string, unknown>) => result,
    },
    {
      tool: "run_cell from an MCP client",
      call: async (tabs: Tabs) => {
        const freshness = createNotebookFreshness()
        await mcpSucceeded(
          callMcpTool(
            "get_notebook_state",
            { buffer_id: tabs.notebook },
            freshness,
          ),
        )
        const { content, isError } = await callMcpTool(
          "run_cell",
          { buffer_id: tabs.notebook, cell_id: "c1" },
          freshness,
        )
        expect(isError, textOf(content[0])).toBe(false)
        return JSON.parse(textOf(content[0])) as Record<string, unknown>
      },
      outcome: (result: Record<string, unknown>) => result,
    },
    {
      tool: "apply_notebook_state",
      call: (tabs: Tabs) =>
        resultOf(
          callTool("apply_notebook_state", {
            buffer_id: tabs.notebook,
            cells: [{ id: "c1", value: SQL, mode: "run" }],
          }),
        ),
      outcome: (result: Record<string, unknown>) =>
        (result.runs as Array<Record<string, unknown>>)[0],
    },
  ]

  it.each(RUNNING_TOOLS)(
    "$tool says the script owns the cell and runs nothing",
    async ({ call, outcome }) => {
      // Given the user's script running the open notebook's cell (a
      // multi-statement run or a shared link, run as the notebook's batch)
      const tabs = await seedTabs()
      const server = holdServer()
      const { unmount } = await openConsole(server, tabs)
      await act(async () => {
        await editor.setActiveBuffer(
          (await bufferStore.getById(tabs.sql)) as Buffer,
        )
      })
      await act(async () => {
        await editor.setActiveBuffer(
          (await bufferStore.getById(tabs.notebook)) as Buffer,
          {
            notebookBatch: {
              cells: [{ id: "c1", sql: SQL }],
              stopAfterFailure: false,
            },
          },
        )
      })
      act(() => server.answerValidations())
      await waitFor(() => expect(server.queries).toEqual([SQL]))

      // When the agent's tool runs the cell
      const run = outcome(await call(tabs))

      // Then nothing more is sent, the script's run goes on, and the agent is
      // told the script owns the cell, and only that
      expect(run).toMatchObject({
        success: false,
        cancelled: "script_running",
        queryCount: 0,
        results: [],
      })
      expect(run.note).toMatch(/^Run NOT started/)
      expect(causesNamedBy(run.note as string)).toEqual(["script_running"])
      expect(server.queries).toEqual([SQL])
      expect(vi.mocked(server.quest.abort)).not.toHaveBeenCalled()
      unmount()
    },
  )
})

describe("the user's script handed to a notebook as its batch", () => {
  // A transferred notebook's tab can be opened before the transfer activates
  // it; the batch then reaches the notebook already on screen.
  it.each([
    { from: "from another tab", startOn: (tabs: Tabs) => tabs.sql },
    {
      from: "to the notebook already on screen",
      startOn: (tabs: Tabs) => tabs.notebook,
    },
  ])("runs its queries once when activated $from", async ({ startOn }) => {
    // Given the console on the SQL tab or on the notebook
    const tabs = await seedTabs()
    const server = holdServer()
    const { unmount } = await openConsole(server, tabs)
    await act(async () => {
      await editor.setActiveBuffer(
        (await bufferStore.getById(startOn(tabs))) as Buffer,
      )
    })

    // When the notebook is activated with the batch
    let activated: boolean | undefined
    await act(async () => {
      activated = await editor.setActiveBuffer(
        (await bufferStore.getById(tabs.notebook)) as Buffer,
        {
          notebookBatch: {
            cells: [{ id: "c1", sql: SQL }],
            stopAfterFailure: false,
          },
        },
      )
    })
    act(() => server.answerValidations())

    // Then the notebook runs the batch's query once, and the batch's script
    // lock holds the tabs until the query ends
    expect(activated).toBe(true)
    await waitFor(() => expect(server.queries).toEqual([SQL]))
    expect(editor.getTabsDisabled()).toBe(true)
    act(() => server.completeQuery(0))
    await waitFor(() => expect(editor.getTabsDisabled()).toBe(false))
    expect(server.queries).toEqual([SQL])
    unmount()
  })

  it("refuses a second batch for the notebook on screen while its batch runs", async () => {
    // Given the open notebook running its batch's query
    const tabs = await seedTabs()
    const server = holdServer()
    const { unmount } = await openConsole(server, tabs)
    const batch = {
      cells: [{ id: "c1", sql: SQL }],
      stopAfterFailure: false,
    }
    await act(async () => {
      await editor.setActiveBuffer(
        (await bufferStore.getById(tabs.notebook)) as Buffer,
        { notebookBatch: batch },
      )
    })
    act(() => server.answerValidations())
    await waitFor(() => expect(server.queries).toEqual([SQL]))

    // When the notebook is activated with another batch
    let activated: boolean | undefined
    await act(async () => {
      activated = await editor.setActiveBuffer(
        (await bufferStore.getById(tabs.notebook)) as Buffer,
        { notebookBatch: batch },
      )
    })

    // Then the activation is refused, and the running batch goes on alone
    // and still holds the tabs
    expect(activated).toBe(false)
    expect(vi.mocked(server.quest.abort)).not.toHaveBeenCalled()
    expect(editor.getTabsDisabled()).toBe(true)
    act(() => server.completeQuery(0))
    await waitFor(() => expect(editor.getTabsDisabled()).toBe(false))
    expect(server.queries).toEqual([SQL])
    unmount()
  })
})
