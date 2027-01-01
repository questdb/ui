import { expressions } from "../../../src/test/variables"
import { withClickedValue } from "../../../src/scenes/Editor/Notebook/variables/variableSelection"
import { READ_DETAILS_WITHHELD } from "../../../src/utils/tools/agentReadPolicy"
import "../../../src/test/stubBrowserGlobals"
import type { Permissions } from "../../../src/utils/tools/permissions"
import { beforeEach, describe, it, expect, vi } from "vitest"
import Ajv, { type AnySchema } from "ajv"
import { dispatchTool } from "../../../src/utils/tools/dispatch"
import { bridgeTools } from "../../../src/utils/tools/tools"
import { AIOperationStatus } from "../../../src/providers/AIStatusProvider"
import {
  createModelToolsClient,
  type ModelToolsClient,
  type StatusCallback,
} from "../../../src/utils/ai/aiAssistant"
import {
  __resetNotebookAIBridgeForTests,
  emitUserAction,
  getBufferActionSeq,
  registerWorkspace,
  signalUserEdit,
  registerNotebookAgentDeps,
} from "../../../src/utils/notebooks/notebookAIBridge"
import { onAgentEdit } from "../../../src/utils/notebooks/agentActivity"
import {
  __resetNotebookUndoHistoryForTests,
  peekUndoEntry,
  recordUndoEntry,
} from "../../../src/scenes/Editor/Notebook/undo/notebookUndoHistory"
import { NotebookToolError } from "../../../src/utils/notebooks/notebookToolError"
import {
  __resetNotebookControllerForTests,
  registerController,
  unregisterController,
  type NotebookController,
  type RunCellSummary,
} from "../../../src/utils/notebooks/notebookController"
import { seedNotebookBuffer } from "./support/seedNotebookBuffer"
import type { ViewParts } from "../../../src/utils/notebooks/notebookDexieView"
import type {
  ListVariable,
  NotebookCell,
  NotebookSettings,
  NotebookVariable,
  SingleQueryResult,
} from "../../../src/store/notebook"
import { db } from "../../../src/store/db"
import {
  GLOBAL_OPTIONS_OWNER,
  loadStoredOptions,
  notebookOptionsOwner,
  saveStoredOptions,
} from "../../../src/store/notebookOptions"
import { variableOptionsContext } from "../../../src/scenes/Editor/Notebook/variables/options/fetchVariableOptions"
import { timeRangeToDeclareEntries } from "../../../src/scenes/Editor/Notebook/variables/timeRange"
import {
  getNotebookGlobals,
  replaceNotebookGlobals,
} from "../../../src/store/notebookGlobals"
import { toolInputViolations } from "../../../src/test/toolSchema"
import {
  aiTools,
  mcpTools,
  requiresFreshNotebookRead,
} from "../../../src/utils/tools/tools"
import {
  loadCellSnapshot,
  loadSnapshotCellIds,
  saveCellSnapshot,
} from "../../../src/store/notebookResults"
import { __resetNotebookBufferQueuesForTests } from "../../../src/utils/notebooks/notebookBufferQueue"
import {
  checkStatementsForAutoRun,
  checkStatementsForExecution,
  classifyStatements,
  clearStatementClassCache,
  type RunCellGate,
} from "../../../src/utils/tools/permissions"
import { Client } from "../../../src/utils/questdb/client"
import type { VariableValuesEntry } from "../../../src/scenes/Editor/Notebook/variables/options/fetchVariableOptions"
import type { ValidateQueryResult } from "../../../src/utils/questdb/types"
import { dispatchMCPTool } from "../../../src/utils/mcp/dispatchMCPTool"
import { textOf } from "../../../src/utils/mcp/types"
import { EXPECTED_MCP_VERSION } from "../../../src/utils/mcp/protocolVersion"
import type { ToolExecutionContext } from "../../../src/utils/ai/shared"
import {
  createNotebookFreshness,
  NotebookStateChangedError,
  type NotebookFreshness,
} from "../../../src/utils/notebooks/notebookFreshness"
import { computeAgentCellGridH } from "../../../src/scenes/Editor/Notebook/cellSizing"
import { trackEvent } from "../../../src/modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../src/modules/ConsoleEventTracker/events"

vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const cell = (
  id: string,
  value = "SELECT 1",
  overrides: Partial<NotebookCell> = {},
): NotebookCell => ({ id, position: 0, value, ...overrides })

// Mounts a live controller for `bufferId` so dispatch routes mutations/reads to
// this in-memory state — the agent-facing behaviour under test — while letting a
// test control runCell's summary directly. Returns the live parts so a test can
// assert the committed effect and whether a gate blocked the write.
const mountLive = (
  bufferId: number,
  cells: NotebookCell[] = [],
  opts: {
    settings?: NotebookSettings
    maximizedCellId?: string | null
    runCell?: (
      cellId: string,
      signal?: AbortSignal,
      sql?: string,
    ) => Promise<RunCellSummary>
    // When set, the harness runner honors the gate contract the real runner
    // implements: classify the checked SQL, deny/skip on the barrier.
    validate?: (sql: string) => Promise<ValidateQueryResult>
    // Fires on each readView — lets a test simulate a user edit racing a read.
    onRead?: () => void
    variableValues?: VariableValuesEntry[]
    readVariableValues?: NotebookController["readVariableValues"]
    // Fires when duplicate_cell flushes live chart snapshots.
    onFlush?: () => void
    // Fires as a change is stored. The open notebook refuses one here by what it
    // throws.
    onStore?: () => void
  } = {},
) => {
  const state: { parts: ViewParts } = {
    parts: {
      cells,
      settings: opts.settings ?? {},
      maximizedCellId: opts.maximizedCellId ?? null,
      focusedCellId: null,
      notebookMode: "edit",
      fullscreen: false,
    },
  }
  const inner =
    opts.runCell ??
    (() =>
      Promise.resolve({ success: true, queryCount: 1, results: ["success"] }))
  const runCell = async (
    cellId: string,
    signal?: AbortSignal,
    sql?: string,
    gate?: RunCellGate,
  ): Promise<RunCellSummary> => {
    if (gate !== undefined && sql !== undefined && opts.validate) {
      const stmts = await classifyStatements(sql, opts.validate)
      if (gate.kind === "explicit") {
        const decision = checkStatementsForExecution(stmts, gate.permissions)
        if (!decision.granted) {
          return {
            success: false,
            queryCount: 0,
            results: [],
            denied: decision.reason,
          }
        }
      } else {
        const decision = checkStatementsForAutoRun(stmts)
        if (decision.action === "skip") {
          return {
            success: false,
            queryCount: 0,
            results: [],
            skipped: decision.reason,
          }
        }
      }
    }
    return inner(cellId, signal, sql)
  }
  const controller: NotebookController = {
    bufferId,
    kind: "live",
    waitForVariableOptions: vi.fn(() =>
      Promise.resolve(opts.variableValues ?? []),
    ),
    readVariableValues: opts.readVariableValues,
    mutate: (transition) => {
      try {
        opts.onStore?.()
        const out = transition(state.parts)
        state.parts = out.parts
        return Promise.resolve(out.result)
      } catch (error) {
        return Promise.reject(error)
      }
    },
    mutateWithResultStatus: (transition) =>
      controller.mutate((parts) => transition(parts, () => "unrequested")),
    readView: () => {
      opts.onRead?.()
      return Promise.resolve({
        cells: state.parts.cells,
        settings: state.parts.settings,
        maximizedCellId: state.parts.maximizedCellId ?? undefined,
      })
    },
    runCell: vi.fn(runCell),
    flushChartSnapshots: () => {
      opts.onFlush?.()
      return Promise.resolve()
    },
  }
  registerController(controller)
  return {
    state,
    runCell: controller.runCell,
    waitForVariableOptions: controller.waitForVariableOptions,
  }
}

const cellIds = (state: { parts: ViewParts }): string[] =>
  state.parts.cells.map((c) => c.id)

const cellById = (state: { parts: ViewParts }, id: string) =>
  state.parts.cells.find((c) => c.id === id)

const okRun = () =>
  Promise.resolve({
    success: true,
    queryCount: 1,
    results: ["success"] as Array<"success">,
  })

const makeClient = (
  overrides: Partial<ModelToolsClient> = {},
): ModelToolsClient => ({
  validateQuery: () => Promise.resolve({ valid: true }),
  validateSqlRaw: () =>
    Promise.resolve({ query: "", columns: [], timestamp: 0 }),
  runQueryRaw: () =>
    Promise.resolve({
      type: "dql" as const,
      columns: [],
      dataset: [],
      count: 0,
    }),
  createNotebook: vi.fn(() =>
    Promise.resolve({ bufferId: 1, label: "Notebook 1", activated: true }),
  ),
  duplicateNotebook: vi.fn(() =>
    Promise.resolve({
      bufferId: 2,
      label: "Notebook 1 (copy)",
      activated: true,
    }),
  ),
  archiveTab: vi.fn(() => Promise.resolve()),
  restoreTab: vi.fn(() => Promise.resolve()),
  activateTab: vi.fn(() => Promise.resolve()),
  renameTab: vi.fn(() => Promise.resolve()),
  deleteTab: vi.fn(() => Promise.resolve()),
  activateNotebook: vi.fn(() => Promise.resolve(true)),
  ...overrides,
})

const noopStatus: StatusCallback = () => undefined

// Every agent surface supplies permissions and a validator; tests that do not
// exercise gating use the widest grant and a validator that classifies as DQL.
const ALL_GRANTED: Permissions = {
  grantSchemaAccess: true,
  read: true,
  write: true,
}
const dqlValidator = () =>
  Promise.resolve({ query: "", columns: [], timestamp: 0 })

// The recovery the agent gets for error_code archived: a closed tab of any
// kind is reopened with restore_tab, or by the user when the agent lacks it.
const CLOSED_TAB_HINT =
  "The tab is closed. Ask the user whether to reopen it; if they agree, call restore_tab if you have it (otherwise ask them to reopen it from the Tabs panel), then retry."

// A default live controller for buffer 1 with an empty notebook, so reads
// (readBasics / cellValueOf) in gate-rejection and no-op tests have a bound
// notebook to consult. Tests needing specific cells or a runCell re-mount.
let live: ReturnType<typeof mountLive>
beforeEach(async () => {
  __resetNotebookControllerForTests()
  __resetNotebookAIBridgeForTests()
  __resetNotebookBufferQueuesForTests()
  __resetNotebookUndoHistoryForTests()
  clearStatementClassCache()
  await db.buffers.clear()
  await db.notebook_results.clear()
  await db.notebook_globals.clear()
  await db.notebook_options.clear()
  // A backing Dexie row so buildSnapshot (get_notebook_state) can read meta.
  await db.buffers.put({
    id: 1,
    label: "nb-1",
    value: "",
    position: 0,
    notebookViewState: { cells: [] },
  })
  live = mountLive(1)
})

describe("dispatchTool — notebook tools (happy path)", () => {
  it("get_notebook_state preserves comparison operators in previews", async () => {
    // Given a cell whose SQL contains comparison operators
    const value =
      "SELECT * FROM fx_trades WHERE price < 1 AND quantity > 2 AND symbol <> 'A&B'"
    live = mountLive(1, [cell("c", value)])

    // When the agent reads the notebook state
    const res = await dispatchTool(
      "get_notebook_state",
      { buffer_id: 1 },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the preview keeps the operators verbatim
    expect(res.is_error).toBeUndefined()
    const parsed = JSON.parse(res.content) as {
      cells: Array<{ preview: string }>
    }
    expect(parsed.cells[0].preview).toBe(value)
  })

  it("create_notebook forwards label and returns the new buffer id", async () => {
    // Given a workspace client
    const client = makeClient()
    // When the agent creates a labelled notebook
    const res = await dispatchTool(
      "create_notebook",
      { label: "My notebook" },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the label is forwarded and the new buffer is described
    expect(client.createNotebook).toHaveBeenCalledWith("My notebook", undefined)
    expect(res.is_error).toBeUndefined()
    const parsed = JSON.parse(res.content) as {
      bufferId: number
      label: string
      hint?: string
    }
    expect(parsed.bufferId).toBe(1)
    expect(parsed.label).toBe("Notebook 1")
    // Always created in the background now → the agent is told not to switch.
    expect(parsed.hint).toMatch(/background/i)
  })

  it("add_cell without run appends the cell and returns its id", async () => {
    // Given an empty live notebook
    const { state } = mountLive(1)
    // When the agent adds a cell without running it
    const res = await dispatchTool(
      "add_cell",
      { buffer_id: 1, sql: "SELECT 1" },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the cell is appended and its id returned
    const parsed = JSON.parse(res.content) as { cellId: string }
    expect(typeof parsed.cellId).toBe("string")
    expect(cellById(state, parsed.cellId)?.value).toBe("SELECT 1")
  })

  it("duplicate_cell copies the source snapshot under the new cell id", async () => {
    // Given a run cell whose result is stored outside the notebook state
    const results: SingleQueryResult[] = [
      {
        type: "dql",
        query: "SELECT 1",
        columns: [],
        dataset: [],
        count: 0,
      },
    ]
    await saveCellSnapshot({
      bufferId: 1,
      cellId: "source",
      results,
      savedAt: 100,
      activeResultIndex: 0,
    })
    const { state } = mountLive(1, [
      cell("source", "SELECT 1", { lastRunStatus: "success" }),
    ])

    // When the agent duplicates the cell
    const response = await dispatchTool(
      "duplicate_cell",
      { buffer_id: 1, cell_id: "source" },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    const { cellId } = JSON.parse(response.content) as { cellId: string }

    // Then the new cell gets an independent snapshot under its fresh id,
    // stamped with a fresh savedAt so recency pruning treats the copy as current
    expect(cellIds(state)).toEqual(["source", cellId])
    const copied = await loadCellSnapshot(1, cellId)
    const { savedAt, ...restOfCopied } = copied!
    expect(restOfCopied).toEqual({
      bufferId: 1,
      cellId,
      results,
      activeResultIndex: 0,
    })
    expect(savedAt).toBeGreaterThan(100)

    // And the source snapshot is left untouched
    expect(await loadCellSnapshot(1, "source")).toEqual({
      bufferId: 1,
      cellId: "source",
      results,
      savedAt: 100,
      activeResultIndex: 0,
    })
  })

  it("duplicate_cell removes its copied snapshot when the notebook changes during the read", async () => {
    // Given a source snapshot and a user edit racing the agent's notebook read
    await saveCellSnapshot({
      bufferId: 1,
      cellId: "source",
      results: [
        {
          type: "dql",
          query: "SELECT 1",
          columns: [],
          dataset: [],
          count: 0,
        },
      ],
      savedAt: 100,
    })
    const { state } = mountLive(
      1,
      [cell("source", "SELECT 1", { lastRunStatus: "success" })],
      { onRead: () => signalUserEdit(1) },
    )

    // When the agent tries to duplicate the stale read
    const response = await dispatchTool(
      "duplicate_cell",
      { buffer_id: 1, cell_id: "source" },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then neither a cell nor an orphan snapshot is left behind
    expect(response.is_error).toBe(true)
    expect(cellIds(state)).toEqual(["source"])
    expect(await loadSnapshotCellIds(1)).toEqual(["source"])
  })

  it("duplicate_cell drops a copied snapshot when refresh changes the live source", async () => {
    // Given a source cell whose flush-time refresh changes its run status
    await saveCellSnapshot({
      bufferId: 1,
      cellId: "source",
      results: [
        {
          type: "dql",
          query: "SELECT 1",
          columns: [],
          dataset: [[1]],
          count: 1,
        },
      ],
      savedAt: 100,
    })
    const { state } = mountLive(
      1,
      [cell("source", "SELECT 1", { lastRunStatus: "success" })],
      {
        onFlush: () => {
          state.parts = {
            ...state.parts,
            cells: state.parts.cells.map((current) =>
              current.id === "source"
                ? { ...current, lastRunStatus: "error", lastRunError: "new" }
                : current,
            ),
          }
        },
      },
    )

    // When the agent duplicates the cell
    const response = await dispatchTool(
      "duplicate_cell",
      { buffer_id: 1, cell_id: "source" },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    const { cellId } = JSON.parse(response.content) as { cellId: string }

    // Then the copy carries the refreshed status and no stale snapshot
    expect(cellById(state, cellId)).toMatchObject({
      lastRunStatus: "error",
      lastRunError: "new",
    })
    expect(await loadCellSnapshot(1, cellId)).toBeUndefined()
  })

  it("add_cell with run:true chains runCell and reports per-query status", async () => {
    // Given a runner that reports mixed per-query outcomes
    const { runCell } = mountLive(1, [], {
      runCell: () =>
        Promise.resolve({
          success: false,
          queryCount: 3,
          results: ["success", "ERROR: boom", "cancelled"],
        }),
    })
    const status = vi.fn(noopStatus)
    // When the agent adds a cell and runs it
    const res = await dispatchTool(
      "add_cell",
      { buffer_id: 1, sql: "SELECT 1; SELECT bad; SELECT 2", run: true },
      makeClient(),
      status,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the run is auto-run gated and every query status is reported
    expect(status).toHaveBeenLastCalledWith(
      AIOperationStatus.RunningCell,
      expect.objectContaining({ failed: "ERROR: boom" }),
    )
    expect(runCell).toHaveBeenCalledWith(
      expect.any(String),
      undefined,
      expect.any(String),
      { kind: "autoRun" },
    )
    expect(JSON.parse(res.content)).toMatchObject({
      ran: false,
      queryCount: 3,
      results: ["success", "ERROR: boom", "cancelled"],
    })
  })

  const NOT_CLASSIFIED = "VALIDATION_UNAVAILABLE: could not classify SQL."
  const NO_AUTO_WRITE = "Not run: write statements are never run automatically."
  const runSummaries: Record<string, RunCellSummary> = {
    ok: { success: true, queryCount: 1, results: ["success"] },
    error: { success: false, queryCount: 1, results: ["ERROR: boom"] },
    write: { success: false, queryCount: 0, results: [], skipped: "INSERT" },
    // Only a comment: the runner finds no query in it.
    comment: { success: false, queryCount: 0, results: [] },
    unclassified: {
      success: false,
      queryCount: 0,
      results: [],
      denied: NOT_CLASSIFIED,
      deniedCode: "classify_failed",
    },
  }

  it.each<{
    tool: "run_cell" | "add_cell" | "apply_notebook_state"
    cells: string[]
    canRead?: boolean
    outcome: Record<string, unknown>
  }>([
    {
      tool: "run_cell",
      cells: ["unclassified"],
      outcome: { failed: NOT_CLASSIFIED },
    },
    {
      tool: "run_cell",
      cells: ["markdown"],
      outcome: { cancelled: "Not run: Markdown cells are not executable." },
    },
    { tool: "run_cell", cells: ["comment"], outcome: { ended: true } },
    {
      tool: "add_cell",
      cells: ["write"],
      outcome: { cancelled: NO_AUTO_WRITE },
    },
    {
      tool: "add_cell",
      cells: ["unclassified"],
      canRead: false,
      outcome: {
        failed:
          "QuestDB validation request failed. Check the connection and retry.",
      },
    },
    {
      tool: "apply_notebook_state",
      cells: ["write", "markdown"],
      outcome: { cancelled: NO_AUTO_WRITE },
    },
    {
      tool: "apply_notebook_state",
      cells: ["ok", "write", "write"],
      outcome: { cancelled: `2 of 3 cells: ${NO_AUTO_WRITE}` },
    },
    {
      tool: "apply_notebook_state",
      cells: ["comment", "ok", "ok"],
      outcome: { ended: true },
    },
    {
      tool: "apply_notebook_state",
      cells: ["comment", "ok", "error"],
      outcome: { failed: "1 of 2 cells: ERROR: boom" },
    },
    {
      tool: "apply_notebook_state",
      cells: ["write", "error", "unclassified", "ok"],
      outcome: {
        failed: [
          "1 of 4 cells: ERROR: boom",
          `1 of 4 cells: ${NOT_CLASSIFIED}`,
          `1 of 4 cells: ${NO_AUTO_WRITE}`,
        ].join("\n"),
      },
    },
    {
      tool: "apply_notebook_state",
      cells: ["error"],
      canRead: false,
      outcome: { failed: "Cell execution failed." },
    },
  ])(
    "$tool ends the step of its runs with why a cell did not run: $cells",
    async ({ tool, cells, canRead = true, outcome }) => {
      // Given cells whose runs end this way
      const texts = cells.map((kind, index) => `${kind} ${index}`)
      mountLive(
        1,
        texts.map((text, index) =>
          cell(`c${index}`, text, {
            type: cells[index] === "markdown" ? "markdown" : "sql",
          }),
        ),
        {
          runCell: (_id, _signal, sql) =>
            Promise.resolve(runSummaries[sql?.split(" ")[0] ?? ""]),
        },
      )
      const status = vi.fn(noopStatus)

      // When
      await dispatchTool(
        tool,
        {
          buffer_id: 1,
          ...(tool === "run_cell" && { cell_id: "c0" }),
          ...(tool === "add_cell" && { sql: texts[0], run: true }),
          ...(tool === "apply_notebook_state" && {
            cells: texts.map((value, index) => ({ id: `c${index}`, value })),
          }),
        },
        makeClient(),
        status,
        { ...ALL_GRANTED, read: canRead },
        dqlValidator,
      )

      // Then
      const [type, args] = status.mock.calls.at(-1)!
      expect(type).toBe(AIOperationStatus.RunningCell)
      const { callId: _callId, cellId: _cellId, ...ending } = args!
      expect(ending).toEqual(outcome)
    },
  )

  it("apply_notebook_state shows no run when it runs no cell", async () => {
    mountLive(1, [cell("c", "Note", { type: "markdown" })])
    const status = vi.fn(noopStatus)

    await dispatchTool(
      "apply_notebook_state",
      { buffer_id: 1, cells: [{ id: "c", value: "Note" }] },
      makeClient(),
      status,
      ALL_GRANTED,
      dqlValidator,
    )

    expect(new Set(status.mock.calls.map(([type]) => type))).toEqual(
      new Set([AIOperationStatus.BuildingNotebook]),
    )
  })

  it("update_cell writes only the value and answers with an explicit success", async () => {
    // Given a named cell
    const { state } = mountLive(1, [cell("c", "SELECT 1", { name: "keep" })])
    // When the agent updates its value
    const res = await dispatchTool(
      "update_cell",
      { buffer_id: 1, cell_id: "c", value: "SELECT 2" },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then only the value changes
    expect(cellById(state, "c")?.value).toBe("SELECT 2")
    expect(cellById(state, "c")?.name).toBe("keep")
    expect(res.is_error).toBeUndefined()
    expect(JSON.parse(res.content)).toEqual({ ok: true })
  })

  it("run_cell serialises the explicit per-query shape and never leaks data keys", async () => {
    // Given a cell whose first run succeeds
    mountLive(1, [cell("c")], {
      runCell: (_id, _signal, sql) =>
        sql === "SELECT 1"
          ? okRun()
          : Promise.resolve({
              success: false,
              queryCount: 1,
              results: ["ERROR: syntax"],
            }),
    })
    const status = vi.fn(noopStatus)
    const run = () =>
      dispatchTool(
        "run_cell",
        { buffer_id: 1, cell_id: "c" },
        makeClient(),
        status,
        ALL_GRANTED,
        dqlValidator,
      )
    expect(JSON.parse((await run()).content)).toEqual(await okRun())

    // When the agent edits the cell and the rerun fails
    await dispatchTool(
      "update_cell",
      { buffer_id: 1, cell_id: "c", value: "SELECT FROM" },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    const res = await run()

    // Then each invocation has its own start and single outcome
    const first = status.mock.calls[0][1]?.callId
    const second = status.mock.calls[2][1]?.callId
    expect(first).not.toBe(second)
    expect(status.mock.calls.map(([, args]) => args)).toEqual([
      { cellId: "c", callId: first },
      { cellId: "c", callId: first, ended: true },
      { cellId: "c", callId: second },
      { cellId: "c", callId: second, failed: "ERROR: syntax" },
    ])
    expect(res.is_error).not.toBe(true)
    const parsed = JSON.parse(res.content) as Record<string, unknown>
    expect(parsed).toEqual({
      success: false,
      queryCount: 1,
      results: ["ERROR: syntax"],
    })
    // No QuestDB result-row leak keys under any circumstance. `queryCount`
    // (capital C) is intentional — won't match a case-sensitive `count` regex.
    expect(res.content).not.toMatch(/columns|dataset|count|rows/)
  })

  it.each([
    { outcome: "skipped" },
    { outcome: "denied", message: "Read permission" },
    { outcome: "denied", code: "permission", message: "'write' permission" },
    {
      outcome: "denied",
      code: "classify_failed",
      message: "QuestDB validation request failed",
    },
  ] as const)(
    "reports the $outcome outcome ($code) without Read",
    async ({ outcome, ...denial }) => {
      // Given a runner that stops before executing the cell
      const detail = "Internal classification detail"
      mountLive(1, [cell("c")], {
        runCell: () =>
          Promise.resolve({
            success: false,
            queryCount: 0,
            results: [],
            [outcome]: detail,
            ...("code" in denial && { deniedCode: denial.code }),
          }),
      })
      const call = (tool: string, input: Record<string, unknown>) =>
        dispatchTool(
          tool,
          { buffer_id: 1, ...input },
          makeClient(),
          noopStatus,
          { grantSchemaAccess: true, read: false, write: false },
          dqlValidator,
        )

      // When each execution entry point projects the result for the agent
      const added = await call("add_cell", { sql: "SELECT 2", run: true })
      const applied = await call("apply_notebook_state", {
        cells: [{ id: "c", value: "SELECT 1", mode: "run" }],
      })

      // Then the state of execution is visible but the diagnostic is withheld
      expect(added.content).not.toContain(detail)
      expect(applied.content).not.toContain(detail)
      const addRun = JSON.parse(added.content) as Record<string, unknown>
      const {
        runs: [applyRun],
      } = JSON.parse(applied.content) as {
        runs: Record<string, unknown>[]
      }
      expect(addRun.ran).toBe(false)
      if (outcome === "skipped") {
        expect(addRun.skipped).toBe(true)
        expect(applyRun.skipped).toBe(true)
      } else if ("message" in denial) {
        const explicit = await call("run_cell", { cell_id: "c" })
        expect(explicit.is_error).toBe(true)
        expect(explicit.content).toContain(denial.message)
        expect(explicit.content).not.toContain(detail)
        expect(addRun.error).toContain(denial.message)
        expect(applyRun.success).toBe(false)
        expect(applyRun.error).toContain(denial.message)
      }
    },
  )

  // A superseded/backgrounded run yields unverified+note; the agent must see it
  // on ALL run-bearing tools (not just run_cell) or it re-runs a committed write.
  it("propagates unverified/note from runCell to run_cell, add_cell{run}, and apply runs", async () => {
    // Given a runner whose outcome is unverified
    mountLive(1, [cell("c")], {
      runCell: () =>
        Promise.resolve({
          success: false,
          queryCount: 1,
          results: ["pending"],
          unverified: true,
          note: "Run outcome unverified.",
        }),
    })

    // When the agent uses run_cell
    const runCellRes = await dispatchTool(
      "run_cell",
      { buffer_id: 1, cell_id: "c" },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the note reaches it
    const p1 = JSON.parse(runCellRes.content) as Record<string, unknown>
    expect(p1.unverified).toBe(true)
    expect(typeof p1.note).toBe("string")

    // When the agent uses add_cell with run
    const addRes = await dispatchTool(
      "add_cell",
      { buffer_id: 1, sql: "INSERT INTO t VALUES(1)", run: true },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the note reaches it
    const p2 = JSON.parse(addRes.content) as Record<string, unknown>
    expect(p2.unverified).toBe(true)
    expect(typeof p2.note).toBe("string")

    // When the agent applies a run-mode cell
    const applyRes = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        cells: [{ id: null, value: "INSERT INTO t VALUES(1)", mode: "run" }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the note reaches its runs entry
    const p3 = JSON.parse(applyRes.content) as {
      runs: Array<Record<string, unknown>>
    }
    expect(p3.runs[0].unverified).toBe(true)
    expect(typeof p3.runs[0].note).toBe("string")
  })

  it("set_cell_chart_config applies only fields the AI supplied (patch semantics)", async () => {
    // Given a plain SQL cell
    const { state } = mountLive(1, [cell("c", "SELECT 1")])
    // When the agent supplies a partial chart config
    await dispatchTool(
      "set_cell_chart_config",
      {
        buffer_id: 1,
        cell_id: "c",
        x_column: "ts",
        queries: [
          {
            type: "line",
            y_columns: ["price", "volume"],
            partition_by_column: "symbol",
          },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then only the supplied fields land in camelCase
    expect(cellById(state, "c")?.chartConfig).toMatchObject({
      xColumn: "ts",
      queries: [
        {
          type: "line",
          yColumns: ["price", "volume"],
          partitionByColumn: "symbol",
        },
      ],
    })
  })

  it.each([
    ["keeps the volume pane a client does not know and leaves out", {}, "v"],
    [
      "keeps omitted volume when the client reorders the same OHLC mappings",
      { ohlc: { close: "c", high: "h", low: "l", open: "o" } },
      "v",
    ],
    [
      "does not carry omitted volume to different OHLC roles",
      { ohlc: { open: "c", high: "h", low: "l", close: "o" } },
      undefined,
    ],
    ["removes the volume pane written as null", { volume: null }, undefined],
  ])("set_cell_chart_config %s", async (_, edit, expected) => {
    // Given a candlestick chart with a volume pane
    const ohlc = { open: "o", high: "h", low: "l", close: "c" }
    const { state } = mountLive(1, [
      {
        ...cell("c", "SELECT * FROM candles"),
        chartConfig: {
          xColumn: "ts",
          queries: [{ type: "candlestick", yColumns: [], ohlc, volume: "v" }],
        },
      },
    ])
    // When the agent renames the series
    const result = await dispatchTool(
      "set_cell_chart_config",
      {
        buffer_id: 1,
        cell_id: "c",
        queries: [
          {
            type: "candlestick",
            y_columns: [],
            ohlc,
            name: "Price",
            ...edit,
          },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then
    expect(result.is_error).toBeUndefined()
    const [query] = cellById(state, "c")?.chartConfig?.queries ?? []
    expect(query?.name).toBe("Price")
    expect(query?.volume).toBe(expected)
  })

  it("set_cell_chart_config rejects when the user edits during its cell read", async () => {
    // Given a chart update that must read the current statement count
    const { state } = mountLive(1, [cell("c", "SELECT 1")])
    const pending = dispatchTool(
      "set_cell_chart_config",
      {
        buffer_id: 1,
        cell_id: "c",
        queries: [{ type: "line", y_columns: ["price"] }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // When the user edits before the transition commits
    signalUserEdit(1)
    const result = await pending

    // Then the stale chart update is rejected without changing the cell
    expect(result.is_error).toBe(true)
    expect(JSON.parse(result.content)).toMatchObject({ error_code: "stale" })
    expect(cellById(state, "c")?.chartConfig).toBeUndefined()
  })

  it("set_cell_autorefresh maps a fixed interval token to the cell (5s)", async () => {
    // Given a cell without an override
    const { state } = mountLive(1, [cell("c")])
    // When the agent sets a 5s interval
    await dispatchTool(
      "set_cell_autorefresh",
      { buffer_id: 1, cell_id: "c", value: "5s" },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the cell stores the token
    expect(cellById(state, "c")?.autoRefresh).toBe("5s")
  })

  it("set_cell_autorefresh maps true to adaptive (2.0.0-compatible)", async () => {
    // Given a cell without an override
    const { state } = mountLive(1, [cell("c")])
    // When the agent passes true
    await dispatchTool(
      "set_cell_autorefresh",
      { buffer_id: 1, cell_id: "c", value: true },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the cell stores adaptive
    expect(cellById(state, "c")?.autoRefresh).toBe(true)
  })

  it("set_cell_autorefresh maps false to disabled (2.0.0-compatible)", async () => {
    // Given a cell on a fixed interval
    const { state } = mountLive(1, [
      cell("c", "SELECT 1", { autoRefresh: "5s" }),
    ])
    // When the agent passes false
    await dispatchTool(
      "set_cell_autorefresh",
      { buffer_id: 1, cell_id: "c", value: false },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the cell stores disabled
    expect(cellById(state, "c")?.autoRefresh).toBe(false)
  })

  it("set_cell_autorefresh rejects an interval outside 50ms to 60m", async () => {
    // Given a cell without an override
    const { state } = mountLive(1, [cell("c")])
    // When the agent sends an interval below 50ms
    const res = await dispatchTool(
      "set_cell_autorefresh",
      { buffer_id: 1, cell_id: "c", value: "10ms" },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the tool errors and the cell is untouched
    expect(res.is_error).toBe(true)
    expect(cellById(state, "c")?.autoRefresh).toBeUndefined()
  })

  it("set_cell_autorefresh with null DELETES the override key so the cell inherits", async () => {
    // Given a cell carrying a stored override
    const { state } = mountLive(1, [
      cell("c", "SELECT 1", { autoRefresh: "5s" }),
    ])
    // When the agent clears it
    await dispatchTool(
      "set_cell_autorefresh",
      { buffer_id: 1, cell_id: "c", value: null },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then no key remains — a spread patch would have kept it
    const updated = cellById(state, "c")
    expect(updated && "autoRefresh" in updated).toBe(false)
  })

  it("set_notebook_autorefresh stores the notebook default in settings", async () => {
    // Given a notebook without a default
    const { state } = mountLive(1, [cell("c")])
    // When the agent sets the notebook default
    await dispatchTool(
      "set_notebook_autorefresh",
      { buffer_id: 1, value: "30s" },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then settings store it
    expect(state.parts.settings.autoRefreshDefault).toBe("30s")
  })

  it("set_notebook_autorefresh accepts Off (false) as a value", async () => {
    // Given a notebook without a default
    const { state } = mountLive(1, [cell("c")])
    // When the agent sets the default to Off
    await dispatchTool(
      "set_notebook_autorefresh",
      { buffer_id: 1, value: false },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then false survives as a value
    expect(state.parts.settings.autoRefreshDefault).toBe(false)
  })

  it("set_notebook_autorefresh with reset_cell_overrides clears every per-cell override atomically", async () => {
    // Given a dashboard where every cell carries its own interval
    const { state } = mountLive(1, [
      cell("grid1", "SELECT 1", { autoRefresh: "5s" }),
      cell("grid2", "SELECT 2", { autoRefresh: false }),
      cell("chart1", "SELECT 3", { autoRefresh: true, mode: "draw" }),
      cell("plain", "SELECT 4"),
    ])
    // When the agent sets a notebook default and asks for the reset
    await dispatchTool(
      "set_notebook_autorefresh",
      { buffer_id: 1, value: "30s", reset_cell_overrides: true },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the default is stored and no override key survives —
    // every cell now inherits 30s
    expect(state.parts.settings.autoRefreshDefault).toBe("30s")
    for (const id of ["grid1", "grid2", "chart1", "plain"]) {
      const updated = cellById(state, id)
      expect(updated && "autoRefresh" in updated).toBe(false)
    }
  })

  it("set_notebook_autorefresh without reset_cell_overrides keeps per-cell overrides winning", async () => {
    // Given a cell pinned to its own interval
    const { state } = mountLive(1, [
      cell("c", "SELECT 1", { autoRefresh: "5s" }),
    ])
    // When the agent sets only the notebook default
    await dispatchTool(
      "set_notebook_autorefresh",
      { buffer_id: 1, value: "30s", reset_cell_overrides: null },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the override stays and still wins over the new default
    expect(state.parts.settings.autoRefreshDefault).toBe("30s")
    expect(cellById(state, "c")?.autoRefresh).toBe("5s")
  })

  it("set_notebook_autorefresh rejects an interval outside 50ms to 60m", async () => {
    // Given a notebook without a default
    const { state } = mountLive(1, [cell("c")])
    // When the agent sends an interval below 50ms
    const res = await dispatchTool(
      "set_notebook_autorefresh",
      { buffer_id: 1, value: "10ms" },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the tool errors and settings are untouched
    expect(res.is_error).toBe(true)
    expect(state.parts.settings.autoRefreshDefault).toBeUndefined()
  })

  it("set_cell_mode draw never writes auto_refresh — the chart inherits", async () => {
    // Given a run cell in a notebook with no auto-refresh default
    const { state } = mountLive(1, [cell("c", "SELECT 1")])

    // When the agent switches it to draw mode
    await dispatchTool(
      "set_cell_mode",
      { buffer_id: 1, cell_id: "c", mode: "draw" },
      makeClient(),
      noopStatus,
      { grantSchemaAccess: true, read: true, write: false },
      vi.fn().mockResolvedValue({
        query: "SELECT 1",
        columns: [{ name: "1", type: "INT" }],
        timestamp: 0,
      }),
    )

    // Then the chart stores no per-cell value
    expect(cellById(state, "c")?.mode).toBe("draw")
    expect(cellById(state, "c")?.autoRefresh).toBeUndefined()
  })

  it("set_cell_dimensions maps strict null/auto values to semantic pane state", async () => {
    // Given a draw cell with resized panes
    const { state } = mountLive(1, [
      cell("c", "SELECT 1", {
        mode: "draw",
        topHeight: 200,
        topResized: true,
        bottomHeight: 350,
        paneView: "result",
      }),
    ])

    // When the agent sets an auto editor height and a fixed result height
    const res = await dispatchTool(
      "set_cell_dimensions",
      {
        buffer_id: 1,
        cell_id: "c",
        editor_height: "auto",
        result_height: 300,
        view: null,
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the pane state reflects what each value means
    expect(res.is_error).toBeUndefined()
    expect(JSON.parse(res.content)).toEqual({ view: "result", mode: "draw" })
    expect(cellById(state, "c")).toMatchObject({
      topHeight: 72,
      topResized: false,
      bottomHeight: 300,
      bottomResized: true,
      paneView: "result",
    })
  })

  it("set_cell_dimensions reports the cell view", async () => {
    // Given a draw cell
    const { state } = mountLive(1, [cell("c", "SELECT 1", { mode: "draw" })])
    // When the agent sets the view
    const res = await dispatchTool(
      "set_cell_dimensions",
      {
        buffer_id: 1,
        cell_id: "c",
        editor_height: null,
        result_height: null,
        view: "editor_result",
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the response and the cell carry the new view
    expect(JSON.parse(res.content)).toEqual({
      view: "editor_result",
      mode: "draw",
    })
    expect(cellById(state, "c")?.paneView).toBe("editor_result")
  })

  it("set_cell_dimensions rejects malformed height strings at runtime", async () => {
    // Given a plain SQL cell
    const { state } = mountLive(1, [cell("c", "SELECT 1")])
    // When the agent sends a malformed editor height
    const res = await dispatchTool(
      "set_cell_dimensions",
      {
        buffer_id: 1,
        cell_id: "c",
        editor_height: "bogus",
        result_height: null,
        view: null,
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the tool errors with what editor_height accepts, and the cell is
    // untouched
    expect(res.is_error).toBe(true)
    expect(JSON.parse(res.content)).toMatchObject({
      error_code: "validation",
      message:
        'VALIDATION_ERROR: editor_height must be a number from 56 to 2400 or one of "auto" or null; got "bogus".',
    })
    expect(cellById(state, "c")?.topHeight).toBeUndefined()
  })

  it("set_cell_layout returns the stored view with the new position", async () => {
    // Given a grid notebook with a laid-out draw cell
    const { state } = mountLive(
      1,
      [
        cell("c", "SELECT 1", {
          mode: "draw",
          paneView: "editor_result",
        }),
      ],
      {
        settings: {
          layoutMode: "grid",
          layout: [{ i: "c", x: 0, y: 0, w: 6, h: 10 }],
        },
      },
    )
    // When the agent narrows the cell
    const res = await dispatchTool(
      "set_cell_layout",
      { buffer_id: 1, cell_id: "c", x: 0, y: 0, w: 4 },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the response carries the new grid and the stored view
    expect(JSON.parse(res.content)).toEqual({
      grid: { x: 0, y: 0, w: 4 },
      view: "editor_result",
      mode: "draw",
    })
    expect(state.parts.settings.layout?.[0].w).toBe(4)
  })

  it.each([false, true])(
    "without Read layout writes return the same configuration whether a result is present (%s)",
    async (hasResult) => {
      // Given a grid cell with an explicitly configured result view
      const { state } = mountLive(
        1,
        [
          cell("c", "SELECT 1", {
            paneView: "result",
            ...(hasResult && { lastRunStatus: "success" as const }),
          }),
        ],
        {
          settings: {
            layoutMode: "grid",
            layout: [{ i: "c", x: 0, y: 0, w: 6, h: 10 }],
          },
        },
      )
      const permissions = { ...ALL_GRANTED, read: false }
      const call = (tool: string, input: Record<string, unknown>) =>
        dispatchTool(
          tool,
          { buffer_id: 1, cell_id: "c", ...input },
          makeClient(),
          noopStatus,
          permissions,
          dqlValidator,
        )

      // When the agent moves and resizes the cell, then switches to the editor
      const moved = await call("set_cell_layout", { x: 0, y: 0, w: 4 })
      const resized = await call("set_cell_dimensions", {
        editor_height: 160,
        result_height: null,
        view: null,
      })
      const cleared = await call("set_cell_dimensions", {
        editor_height: null,
        result_height: null,
        view: "editor",
      })

      // Then the writes succeed and the responses reveal only configuration
      expect(JSON.parse(moved.content)).toEqual({
        grid: { x: 0, y: 0, w: 4 },
        read_withheld: READ_DETAILS_WITHHELD,
      })
      expect(JSON.parse(resized.content)).toEqual({
        view: "result",
        mode: "run",
        read_withheld: READ_DETAILS_WITHHELD,
      })
      expect(JSON.parse(cleared.content)).toEqual({
        view: "editor",
        mode: null,
        read_withheld: READ_DETAILS_WITHHELD,
      })
      expect(state.parts.settings.layout?.[0].w).toBe(4)
      expect(cellById(state, "c")?.topHeight).toBe(160)
    },
  )

  it("apply_notebook_state never synthesizes auto_refresh for draw cells", async () => {
    // Given a notebook with no auto-refresh default
    const { state } = mountLive(1, [cell("a", "SELECT 1")])

    // When an apply composes a chart without a per-cell auto_refresh
    await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        cells: [
          { id: "a", preserve_value: true },
          {
            value: "SELECT ts, price FROM trades",
            mode: "draw",
            chart_config: {
              x_column: "ts",
              queries: [{ type: "line", y_columns: ["price"] }],
            },
          },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then no cell stores a per-cell value — both inherit
    const chart = state.parts.cells.find((c) => c.mode === "draw")
    expect(chart?.autoRefresh).toBeUndefined()
    expect(cellById(state, "a")?.autoRefresh).toBeUndefined()
  })

  it("apply_notebook_state stores auto_refresh_default alongside cells", async () => {
    // Given a notebook with no auto-refresh default
    const { state } = mountLive(1, [cell("a", "SELECT 1")])

    // When the apply carries auto_refresh_default alongside a draw cell
    await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        auto_refresh_default: "30s",
        cells: [
          { id: "a", preserve_value: true },
          {
            value: "SELECT ts, price FROM trades",
            mode: "draw",
            chart_config: {
              x_column: "ts",
              queries: [{ type: "line", y_columns: ["price"] }],
            },
          },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the default lands and the chart inherits it
    const chart = state.parts.cells.find((c) => c.mode === "draw")
    expect(chart?.autoRefresh).toBeUndefined()
    expect(state.parts.settings.autoRefreshDefault).toBe("30s")
  })

  it("set_cell_highlight_config stores one config for the cell", async () => {
    // Given a run cell with two statements
    const { state } = mountLive(1, [cell("c", "SELECT 1; SELECT 2")])

    // When the cell gets an up/down pair
    const result = await dispatchTool(
      "set_cell_highlight_config",
      {
        buffer_id: 1,
        cell_id: "c",
        highlight_config: {
          identity_columns: ["symbol"],
          rules: [
            { kind: "previous", column: "price", op: "gt", color: "green" },
            { kind: "previous", column: "price", op: "lt", color: "red" },
          ],
        },
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the cell carries the rules, typed and with ids, and the answer says so
    expect(result.is_error).toBeFalsy()
    expect(JSON.parse(result.content)).toEqual({ ok: true })
    const config = cellById(state, "c")?.highlightConfig
    expect(config).toMatchObject({
      identityColumns: ["symbol"],
      rules: [
        {
          kind: "previous",
          condition: { op: "gt" },
          color: "dataPositive",
          display: "temporary",
        },
        { kind: "previous", condition: { op: "lt" }, color: "dataNegative" },
      ],
    })
    expect(config?.rules[0].id).toBeTruthy()
  })

  it("set_cell_highlight_config saves a regex literal as plain RE2 and tells the agent", async () => {
    // Given a run cell
    const { state } = mountLive(1, [cell("c", "SELECT sym FROM t")])

    // When a matches rule arrives written like a JavaScript regex literal
    const result = await dispatchTool(
      "set_cell_highlight_config",
      {
        buffer_id: 1,
        cell_id: "c",
        highlight_config: {
          identity_columns: [],
          rules: [
            { kind: "value", column: "sym", op: "matches", text: "/eur/i" },
          ],
        },
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the rule is saved as typed, and the result notes how it reads
    expect(result.is_error).toBeFalsy()
    expect(cellById(state, "c")?.highlightConfig?.rules[0]).toMatchObject({
      condition: { op: "matches", pattern: "/eur/i" },
    })
    const { notes } = JSON.parse(result.content) as { notes: string[] }
    const [note] = notes
    expect(note).toContain("plain RE2")
    expect(note).toContain("(?i)eur")
  })

  it("set_cell_highlight_config clears with null and accepts an empty identity", async () => {
    // Given a cell with a value rule and no identity
    const { state } = mountLive(1, [cell("c", "SELECT 1")])
    await dispatchTool(
      "set_cell_highlight_config",
      {
        buffer_id: 1,
        cell_id: "c",
        highlight_config: {
          identity_columns: [],
          rules: [{ kind: "value", column: "v", op: "gt", value: 10 }],
        },
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    expect(cellById(state, "c")?.highlightConfig).toBeDefined()

    // When cleared with null, then the field is gone
    await dispatchTool(
      "set_cell_highlight_config",
      { buffer_id: 1, cell_id: "c", highlight_config: null },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    expect(cellById(state, "c")?.highlightConfig).toBeUndefined()
  })

  it("set_cell_highlight_config rejects an invalid rule without touching the cell", async () => {
    // Given a cell and a rule with a bad color
    const { state } = mountLive(1, [cell("c", "SELECT 1")])

    // When dispatched
    const result = await dispatchTool(
      "set_cell_highlight_config",
      {
        buffer_id: 1,
        cell_id: "c",
        highlight_config: {
          identity_columns: ["k"],
          rules: [
            { kind: "previous", column: "v", op: "gt", color: "hotpink" },
          ],
        },
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then it is a validation error and the cell has no rules
    expect(result.is_error).toBe(true)
    expect(JSON.parse(result.content)).toMatchObject({
      error_code: "validation",
    })
    expect(cellById(state, "c")?.highlightConfig).toBeUndefined()
  })

  it("set_cell_highlight_config rejects a condition that does not fit a column the cell has shown", async () => {
    // Given a cell whose result shows a SYMBOL column
    const { state } = mountLive(1, [
      cell("c", "SELECT sym FROM t", {
        result: {
          results: [
            {
              type: "dql",
              query: "SELECT sym FROM t",
              columns: [{ name: "sym", type: "SYMBOL" }],
              dataset: [],
              count: 0,
            },
          ],
          activeResultIndex: 0,
          timestamp: 0,
        },
      }),
    ])

    // When a numeric comparison is sent for that column
    const result = await dispatchTool(
      "set_cell_highlight_config",
      {
        buffer_id: 1,
        cell_id: "c",
        highlight_config: {
          identity_columns: ["sym"],
          rules: [{ kind: "value", column: "sym", op: "gt", value: "abc" }],
        },
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then it is a validation error that names the column type, and the cell has no rules
    expect(result.is_error).toBe(true)
    expect(JSON.parse(result.content)).toMatchObject({
      error_code: "validation",
    })
    expect(result.content).toContain("Not for a text column")
    expect(cellById(state, "c")?.highlightConfig).toBeUndefined()
  })

  it("set_cell_highlight_config checks a released cell against the columns its snapshot shows", async () => {
    // Given a cell whose result was released, with a snapshot that shows a DOUBLE column
    await saveCellSnapshot({
      bufferId: 1,
      cellId: "c",
      results: [
        {
          type: "dql",
          query: "SELECT price FROM t",
          columns: [{ name: "price", type: "DOUBLE" }],
          dataset: [],
          count: 0,
        },
      ],
      savedAt: 100,
      activeResultIndex: 0,
    })
    const { state } = mountLive(1, [
      cell("c", "SELECT price FROM t", { lastRunStatus: "success" }),
    ])

    // When a text condition is sent for that column
    const result = await dispatchTool(
      "set_cell_highlight_config",
      {
        buffer_id: 1,
        cell_id: "c",
        highlight_config: {
          identity_columns: [],
          rules: [
            { kind: "value", column: "price", op: "contains", text: "1" },
          ],
        },
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then it is rejected as it would be for the cell in memory
    expect(result.is_error).toBe(true)
    expect(result.content).toContain("Not for a numeric column")
    expect(cellById(state, "c")?.highlightConfig).toBeUndefined()
  })

  it("apply_notebook_state checks a released cell against its snapshot only while its SQL still matches", async () => {
    // Given two released cells with the same snapshot of a SYMBOL column, one since edited
    const snapshotOf = (cellId: string) =>
      saveCellSnapshot({
        bufferId: 1,
        cellId,
        results: [
          {
            type: "dql",
            query: "SELECT sym AS price FROM t",
            columns: [{ name: "price", type: "SYMBOL" }],
            dataset: [],
            count: 0,
          },
        ],
        savedAt: 100,
        activeResultIndex: 0,
      })
    await snapshotOf("kept")
    await snapshotOf("edited")
    const { state } = mountLive(1, [
      cell("kept", "SELECT sym AS price FROM t"),
      cell("edited", "SELECT 7 AS price"),
    ])
    const numericRule = {
      identity_columns: [],
      rules: [{ kind: "value", column: "price", op: "gt", value: 5 }],
    }

    // When a numeric rule is sent for each cell with its SQL kept
    const kept = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        cells: [
          { id: "kept", preserve_value: true, highlight_config: numericRule },
          { id: "edited", preserve_value: true },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    const edited = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        cells: [
          { id: "kept", preserve_value: true },
          { id: "edited", preserve_value: true, highlight_config: numericRule },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the matching snapshot rejects the rule, and the stale one does not apply
    expect(kept.is_error).toBe(true)
    expect(kept.content).toContain("Not for a text column")
    expect(edited.is_error).toBeFalsy()
    expect(cellById(state, "edited")?.highlightConfig?.rules).toHaveLength(1)
  })

  it("apply_notebook_state checks rules loosely for a cell whose SQL it rewrites", async () => {
    // Given two cells whose shown results have a SYMBOL column named price
    const shown = {
      results: [
        {
          type: "dql" as const,
          query: "SELECT sym AS price FROM t",
          columns: [{ name: "price", type: "SYMBOL" }],
          dataset: [],
          count: 0,
        },
      ],
      activeResultIndex: 0,
      timestamp: 0,
    }
    const { state } = mountLive(1, [
      cell("c", "SELECT sym AS price FROM t", { result: shown }),
      cell("d", "SELECT sym AS price FROM t", { result: shown }),
    ])
    const numericRule = {
      identity_columns: ["price"],
      rules: [{ kind: "value", column: "price", op: "gt", value: 5 }],
    }

    // When a numeric rule comes with new SQL for one cell, and with the SQL kept for the other
    const rewritten = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        cells: [
          {
            id: "c",
            value: "SELECT 7 AS price",
            highlight_config: numericRule,
          },
          { id: "d", preserve_value: true },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    const kept = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        cells: [
          { id: "c", preserve_value: true },
          { id: "d", preserve_value: true, highlight_config: numericRule },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the rewritten cell takes the rule, and the kept one is checked against its shown column
    expect(rewritten.is_error).toBeFalsy()
    expect(cellById(state, "c")?.highlightConfig?.rules).toHaveLength(1)
    expect(kept.is_error).toBe(true)
    expect(kept.content).toContain("Not for a text column")
    expect(cellById(state, "d")?.highlightConfig).toBeUndefined()
  })

  it("apply_notebook_state sets highlight_config and clears when omitted", async () => {
    // Given a notebook with one cell
    const { state } = mountLive(1, [cell("a", "SELECT 1")])

    // When an apply sends a gradient-filled between rule
    await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        cells: [
          {
            id: "a",
            value: "SELECT 1; SELECT 2",
            highlight_config: {
              identity_columns: ["k"],
              rules: [
                {
                  kind: "value",
                  column: null,
                  op: "between",
                  value: 0,
                  to: 100,
                  fill: "gradient",
                },
              ],
            },
          },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the cell holds the rule
    expect(cellById(state, "a")?.highlightConfig?.rules[0]).toMatchObject({
      kind: "value",
      target: { kind: "allNumeric" },
      condition: {
        op: "between",
        from: 0,
        to: 100,
        fill: { kind: "gradient", highColor: "dataPositive" },
      },
    })

    // When the next apply omits highlight_config, then the rules are cleared
    await dispatchTool(
      "apply_notebook_state",
      { buffer_id: 1, cells: [{ id: "a", preserve_value: true }] },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    expect(cellById(state, "a")?.highlightConfig).toBeUndefined()
  })

  it("apply_notebook_state rejects an invalid highlight_config and leaves the cell untouched", async () => {
    // Given a one-statement cell
    const { state } = mountLive(1, [cell("a", "SELECT 1")])

    // When a rule with an unknown op is sent
    const result = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        cells: [
          {
            id: "a",
            value: "SELECT 1",
            highlight_config: {
              identity_columns: ["k"],
              rules: [{ kind: "value", column: "v", op: "changed" }],
            },
          },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the apply fails and the cell is untouched
    expect(result.is_error).toBe(true)
    expect(result.content).toContain("highlight_config")
    expect(cellById(state, "a")?.highlightConfig).toBeUndefined()
  })

  it("apply preserves supplied highlights while discarding results and reports regex notes", async () => {
    const { state, runCell } = mountLive(1, [
      cell("a", "SELECT sym FROM t", {
        result: {
          results: [
            {
              type: "dql",
              query: "SELECT sym FROM t",
              columns: [{ name: "sym", type: "SYMBOL" }],
              dataset: [["eur"]],
              count: 1,
            },
          ],
          activeResultIndex: 0,
          timestamp: 1,
        },
      }),
    ])
    const result = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        cells: [
          {
            id: "a",
            preserve_value: true,
            view: "editor",
            highlight_config: {
              identity_columns: [],
              rules: [
                { kind: "value", column: "sym", op: "matches", text: "/eur/i" },
              ],
            },
          },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    expect(result.is_error).toBeFalsy()
    expect(JSON.parse(result.content)).toMatchObject({
      results_cleared: ["a"],
      notes: [expect.stringContaining("cells[0].highlight_config")],
    })
    expect(cellById(state, "a")?.result).toBeUndefined()
    expect(cellById(state, "a")?.highlightConfig?.rules).toHaveLength(1)
    expect(runCell).not.toHaveBeenCalled()
  })

  it.each(["set_cell_highlight_config", "apply_notebook_state"])(
    "%s rejects highlight rules on markdown without mutating it",
    async (tool) => {
      const { state } = mountLive(1, [
        cell("m", "# Notes", { type: "markdown" }),
      ])
      const before = state.parts
      const highlight_config = { identity_columns: [], rules: [] }
      const input =
        tool === "set_cell_highlight_config"
          ? { buffer_id: 1, cell_id: "m", highlight_config }
          : {
              buffer_id: 1,
              cells: [{ id: "m", preserve_value: true, highlight_config }],
            }
      const result = await dispatchTool(
        tool,
        input,
        makeClient(),
        noopStatus,
        ALL_GRANTED,
        dqlValidator,
      )
      expect(result.is_error).toBe(true)
      expect(JSON.parse(result.content)).toMatchObject({
        error_code: "validation",
      })
      expect(state.parts).toBe(before)
    },
  )

  it("set_cell_name sets the cell name", async () => {
    // Given an unnamed cell
    const { state } = mountLive(1, [cell("c")])
    // When the agent names it
    await dispatchTool(
      "set_cell_name",
      { buffer_id: 1, cell_id: "c", name: "BTC price" },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the name is stored
    expect(cellById(state, "c")?.name).toBe("BTC price")
  })

  it("set_cell_name clears the name when passed null", async () => {
    // Given a named cell
    const { state } = mountLive(1, [cell("c", "SELECT 1", { name: "old" })])
    // When the agent passes null
    await dispatchTool(
      "set_cell_name",
      { buffer_id: 1, cell_id: "c", name: null },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the name is cleared
    expect(cellById(state, "c")?.name).toBeUndefined()
  })

  it("set_cell_name rejects a name over the length limit", async () => {
    // Given a named cell
    const { state } = mountLive(1, [cell("c", "SELECT 1", { name: "orig" })])
    // When the agent sends an over-long name
    const res = await dispatchTool(
      "set_cell_name",
      { buffer_id: 1, cell_id: "c", name: "a".repeat(101) },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the tool errors and the old name stays
    expect(res.is_error).toBe(true)
    expect(cellById(state, "c")?.name).toBe("orig")
  })

  it("set_cell_time_range sets the range, the shift and the header flag", async () => {
    // Given
    const { state } = mountLive(1, [cell("c")])

    // When
    await dispatchTool(
      "set_cell_time_range",
      {
        buffer_id: 1,
        cell_id: "c",
        time_range: { from: "now-15m", to: "now" },
        time_shift: "-1d",
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then
    expect(cellById(state, "c")).toMatchObject({
      timeRange: { from: "now-15m", to: "now" },
      timeShift: "-1d",
    })
  })

  it("set_cell_time_range accepts Grafana calendar-aligned bounds and rejects an unknown suffix", async () => {
    // Given
    const { state } = mountLive(1, [cell("c")])

    // When
    const ok = await dispatchTool(
      "set_cell_time_range",
      {
        buffer_id: 1,
        cell_id: "c",
        time_range: { from: "now-1M/M", to: "now-1M/M" },
        time_shift: null,
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    const bad = await dispatchTool(
      "set_cell_time_range",
      {
        buffer_id: 1,
        cell_id: "c",
        time_range: { from: "now/x", to: "now" },
        time_shift: null,
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then
    expect(ok.is_error).toBeUndefined()
    expect(bad.is_error).toBe(true)
    expect(cellById(state, "c")?.timeRange).toEqual({
      from: "now-1M/M",
      to: "now-1M/M",
    })
  })

  it("set_cell_time_range clears every field with nulls", async () => {
    // Given
    const { state } = mountLive(1, [
      cell("c", "SELECT 1", {
        timeRange: { from: "now-15m", to: "now" },
        timeShift: "-1d",
      }),
    ])

    // When
    await dispatchTool(
      "set_cell_time_range",
      {
        buffer_id: 1,
        cell_id: "c",
        time_range: null,
        time_shift: null,
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then
    const after = cellById(state, "c")
    expect(after?.timeRange).toBeUndefined()
    expect(after?.timeShift).toBeUndefined()
  })

  it("set_cell_time_range rejects a shift without a sign and a bad range", async () => {
    // Given
    const { state } = mountLive(1, [cell("c")])

    // When
    const badShift = await dispatchTool(
      "set_cell_time_range",
      {
        buffer_id: 1,
        cell_id: "c",
        time_range: null,
        time_shift: "1d",
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    const badRange = await dispatchTool(
      "set_cell_time_range",
      {
        buffer_id: 1,
        cell_id: "c",
        time_range: { from: "yesterday", to: "now" },
        time_shift: null,
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then
    expect(badShift.is_error).toBe(true)
    expect(badShift.content).toContain("time_shift")
    expect(badRange.is_error).toBe(true)
    expect(badRange.content).toContain("time_range")
    expect(cellById(state, "c")?.timeShift).toBeUndefined()
  })

  it("set_cell_time_range rejects a markdown cell", async () => {
    // Given
    const { state } = mountLive(1, [cell("c", "# note", { type: "markdown" })])

    // When
    const res = await dispatchTool(
      "set_cell_time_range",
      {
        buffer_id: 1,
        cell_id: "c",
        time_range: { from: "now-15m", to: "now" },
        time_shift: null,
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then
    expect(res.is_error).toBe(true)
    expect(res.content).toContain("markdown")
    expect(cellById(state, "c")?.timeRange).toBeUndefined()
  })

  it("set_cell_time_range is a no-op when the time range and shift are unchanged", async () => {
    // Given a closed notebook with a cell time override and a recorded user undo entry
    const bufferId = 2
    await seedNotebookBuffer(bufferId, {
      cells: [
        cell("c", "SELECT 1", {
          timeRange: { from: "now-15m", to: "now" },
          timeShift: "-1d",
        }),
      ],
    })
    recordUndoEntry(bufferId, {
      change: "remove",
      placements: [{ cell: cell("deleted"), index: 1, afterCellId: "c" }],
    })
    const undoBefore = peekUndoEntry(bufferId)
    const updateSpy = vi.spyOn(db.buffers, "update")
    const agentEditSpy = vi.fn()
    const unsubscribe = onAgentEdit(agentEditSpy)

    try {
      // When set_cell_time_range sends the exact same range and shift
      const res = await dispatchTool(
        "set_cell_time_range",
        {
          buffer_id: bufferId,
          cell_id: "c",
          time_range: { from: "now-15m", to: "now" },
          time_shift: "-1d",
        },
        makeClient(),
        noopStatus,
        ALL_GRANTED,
        dqlValidator,
      )

      // Then it succeeds without writing db.buffers, clearing undo history, or emitting agent edits
      expect(res.is_error).toBeUndefined()
      expect(updateSpy).not.toHaveBeenCalled()
      expect(peekUndoEntry(bufferId)).toBe(undoBefore)
      expect(agentEditSpy).not.toHaveBeenCalled()

      // And an unknown cell still fails with unknown_cell
      const missing = await dispatchTool(
        "set_cell_time_range",
        {
          buffer_id: bufferId,
          cell_id: "missing",
          time_range: null,
          time_shift: null,
        },
        makeClient(),
        noopStatus,
        ALL_GRANTED,
        dqlValidator,
      )
      expect(missing.is_error).toBe(true)
      expect(JSON.parse(missing.content)).toMatchObject({
        error_code: "unknown_cell",
      })
    } finally {
      unsubscribe()
      updateSpy.mockRestore()
    }
  })

  it("apply_notebook_state keeps a cell's time fields when omitted, clears them with null and sets them when given", async () => {
    // Given a cell with an override
    const { state } = mountLive(1, [
      cell("c", "SELECT 1", {
        timeRange: { from: "now-15m", to: "now" },
        timeShift: "-1d",
      }),
    ])

    // When the agent re-applies the cell without the fields
    await dispatchTool(
      "apply_notebook_state",
      { buffer_id: 1, cells: [{ id: "c", preserve_value: true }] },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then they stay: a client that does not know them cannot send them back
    expect(cellById(state, "c")).toMatchObject({
      timeRange: { from: "now-15m", to: "now" },
      timeShift: "-1d",
    })

    // When the agent clears them
    await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        cells: [
          {
            id: "c",
            preserve_value: true,
            time_range: null,
            time_shift: null,
          },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then they are gone
    expect(cellById(state, "c")?.timeRange).toBeUndefined()
    expect(cellById(state, "c")?.timeShift).toBeUndefined()

    // When the agent applies them again
    await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        cells: [
          {
            id: "c",
            preserve_value: true,
            time_range: { from: "now-1h", to: "now" },
            time_shift: "+2h",
          },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then they are set
    expect(cellById(state, "c")).toMatchObject({
      timeRange: { from: "now-1h", to: "now" },
      timeShift: "+2h",
    })
  })

  it.each([
    { time_range: { from: "now-1h", to: "now" } },
    { time_shift: "-1d" },
  ])(
    "rejects %o atomically when preserving a markdown cell's type",
    async (time) => {
      // Given
      const { state } = mountLive(1, [
        cell("c", "SELECT 1"),
        cell("m", "# Notes", { type: "markdown" }),
      ])

      // When
      const result = await dispatchTool(
        "apply_notebook_state",
        {
          buffer_id: 1,
          cells: [
            { id: "c", value: "SELECT 2" },
            { id: "m", preserve_value: true, type: null, ...time },
          ],
        },
        makeClient(),
        noopStatus,
        ALL_GRANTED,
        dqlValidator,
      )

      // Then
      expect(result.is_error).toBe(true)
      expect(result.content).toContain("markdown")
      expect(cellById(state, "c")?.value).toBe("SELECT 1")
    },
  )

  it("apply_notebook_state rejects time fields on a markdown cell and a bad shift", async () => {
    // Given
    mountLive(1, [cell("c")])

    // When
    const markdown = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        cells: [
          { id: null, value: "# note", type: "markdown", time_shift: "-1d" },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    const badShift = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        cells: [{ id: null, value: "SELECT 1", time_shift: "1d" }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then
    expect(markdown.is_error).toBe(true)
    expect(markdown.content).toContain("markdown")
    expect(badShift.is_error).toBe(true)
    expect(badShift.content).toContain("time_shift")
  })

  it("run_query flags a transport-dropped error as unverified, a server error as not", async () => {
    // Given a client whose query fails on transport
    const transport = makeClient({
      runQueryRaw: vi.fn(() =>
        Promise.resolve({
          type: "error" as const,
          error: "QuestDB is not reachable [504]",
        }),
      ),
    })
    // When run_query is dispatched
    const t = await dispatchTool(
      "run_query",
      { buffer_id: 1, sql: "INSERT INTO t VALUES(1)" },
      transport,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the outcome is unverified
    expect((JSON.parse(t.content) as { unverified?: boolean }).unverified).toBe(
      true,
    )

    // Given a client whose query fails on the server
    const serverErr = makeClient({
      runQueryRaw: vi.fn(() =>
        Promise.resolve({
          type: "error" as const,
          error: "table does not exist [table=t]",
        }),
      ),
    })
    // When run_query is dispatched
    const s = await dispatchTool(
      "run_query",
      { buffer_id: 1, sql: "SELECT * FROM t" },
      serverErr,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the outcome is not unverified
    expect(
      (JSON.parse(s.content) as { unverified?: boolean }).unverified,
    ).toBeUndefined()
  })

  it("run_query that throws flags a transport-dropped rejection as unverified, a server rejection as not", async () => {
    // Given runQueryRaw rejects with a transport-dropped error
    const transport = makeClient({
      runQueryRaw: vi.fn(() =>
        Promise.reject(new Error("QuestDB is not reachable [504]")),
      ),
    })
    // When run_query is dispatched
    const t = await dispatchTool(
      "run_query",
      { buffer_id: 1, sql: "INSERT INTO t VALUES(1)" },
      transport,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the failure envelope is marked unverified
    const transportPayload = JSON.parse(t.content) as {
      error?: string
      unverified?: boolean
    }
    expect(t.is_error).toBe(true)
    expect(transportPayload.error).toContain("run_query failed:")
    expect(transportPayload.unverified).toBe(true)

    // Given runQueryRaw rejects with a deterministic server error
    const serverErr = makeClient({
      runQueryRaw: vi.fn(() =>
        Promise.reject(new Error("table does not exist [table=t]")),
      ),
    })
    // When run_query is dispatched
    const s = await dispatchTool(
      "run_query",
      { buffer_id: 1, sql: "SELECT * FROM t" },
      serverErr,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the failure envelope is NOT marked unverified
    const serverPayload = JSON.parse(s.content) as {
      error?: string
      unverified?: boolean
    }
    expect(s.is_error).toBe(true)
    expect(serverPayload.error).toContain("run_query failed:")
    expect(serverPayload.unverified).toBeUndefined()
  })

  it("set_cell_chart_config with only `queries` maps the query without x/name defaults", async () => {
    // Given a plain SQL cell
    const { state } = mountLive(1, [cell("c", "SELECT 1")])
    // When the agent supplies only a query type
    await dispatchTool(
      "set_cell_chart_config",
      { buffer_id: 1, cell_id: "c", queries: [{ type: "bar" }] },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the query maps without x/name defaults
    expect(cellById(state, "c")?.chartConfig?.queries).toEqual([
      { type: "bar", yColumns: [] },
    ])
  })

  it("applies explicit ohlc for candlestick", async () => {
    // Given a plain SQL cell
    const { state } = mountLive(1, [cell("c", "SELECT 1")])
    // When the agent supplies explicit ohlc columns
    await dispatchTool(
      "set_cell_chart_config",
      {
        buffer_id: 1,
        cell_id: "c",
        x_column: "ts",
        queries: [
          {
            type: "candlestick",
            ohlc: { open: "o", high: "h", low: "l", close: "cl" },
          },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the candlestick keeps them
    expect(cellById(state, "c")?.chartConfig).toMatchObject({
      xColumn: "ts",
      queries: [
        {
          type: "candlestick",
          yColumns: [],
          ohlc: { open: "o", high: "h", low: "l", close: "cl" },
        },
      ],
    })
  })

  it("set_cell_chart_config stores left_axis and keeps it when a later call sends null", async () => {
    // Given
    const { state } = mountLive(1, [cell("c", "SELECT 1")])
    // When
    await dispatchTool(
      "set_cell_chart_config",
      {
        buffer_id: 1,
        cell_id: "c",
        x_column: "ts",
        queries: null,
        left_axis: { name: "Price", min: 0, max: 100 },
        right_axis: null,
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    await dispatchTool(
      "set_cell_chart_config",
      {
        buffer_id: 1,
        cell_id: "c",
        x_column: null,
        queries: null,
        left_axis: null,
        right_axis: { name: "RSI", min: 0, max: 100 },
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then
    expect(cellById(state, "c")?.chartConfig).toMatchObject({
      leftAxis: { name: "Price", min: 0, max: 100 },
      rightAxis: { name: "RSI", min: 0, max: 100 },
    })
  })

  it("set_cell_chart_config stores a candlestick volume column and drops it on null", async () => {
    // Given
    const { state } = mountLive(1, [cell("c", "SELECT 1")])
    const ohlc = { open: "o", high: "h", low: "l", close: "c" }
    const send = (volume: string | null) =>
      dispatchTool(
        "set_cell_chart_config",
        {
          buffer_id: 1,
          cell_id: "c",
          x_column: "ts",
          queries: [{ type: "candlestick", ohlc, volume }],
          left_axis: null,
          right_axis: null,
        },
        makeClient(),
        noopStatus,
        ALL_GRANTED,
        dqlValidator,
      )
    // When
    await send("vol")
    const stored = cellById(state, "c")?.chartConfig?.queries?.[0]
    await send(null)
    const cleared = cellById(state, "c")?.chartConfig?.queries?.[0]
    // Then
    expect(stored).toEqual({
      type: "candlestick",
      yColumns: [],
      ohlc,
      volume: "vol",
    })
    expect(cleared).toEqual({ type: "candlestick", yColumns: [], ohlc })
  })

  it("set_cell_chart_config rejects an axis whose min is not below max", async () => {
    // Given
    const { state } = mountLive(1, [cell("c", "SELECT 1")])
    // When
    const res = await dispatchTool(
      "set_cell_chart_config",
      {
        buffer_id: 1,
        cell_id: "c",
        x_column: "ts",
        queries: null,
        left_axis: { name: null, min: 100, max: 100 },
        right_axis: null,
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then
    expect(res.is_error).toBe(true)
    const parsed = JSON.parse(res.content) as {
      error_code: string
      message: string
    }
    expect(parsed.error_code).toBe("validation")
    expect(parsed.message).toContain("left_axis: Minimum")
    expect(cellById(state, "c")?.chartConfig).toBeUndefined()
  })

  it("rejects a candlestick query with no ohlc (no derive from y_columns)", async () => {
    // Given a candlestick config without ohlc
    const client = makeClient()
    // When the agent applies it
    const res = await dispatchTool(
      "set_cell_chart_config",
      {
        buffer_id: 1,
        cell_id: "c",
        x_column: "ts",
        queries: [
          { type: "candlestick", y_columns: ["open", "high", "low", "close"] },
        ],
      },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then it is rejected as a validation error
    expect(res.is_error).toBe(true)
    const parsed = JSON.parse(res.content) as { error_code: string }
    expect(parsed.error_code).toBe("validation")
  })

  it("treats null fields on set_cell_chart_config as 'omit' (not overwrite)", async () => {
    // Strict tool schemas (OpenAI Structured Outputs) require every property
    // in `required`; optional-ness is expressed via nullable types. The
    // handler must treat null as "leave the cell's current value alone".
    // Given a plain SQL cell
    const { state } = mountLive(1, [cell("c", "SELECT 1")])
    // When every optional field arrives as null
    await dispatchTool(
      "set_cell_chart_config",
      {
        buffer_id: 1,
        cell_id: "c",
        x_column: null,
        name: null,
        right_axis: null,
        queries: [
          {
            type: "line",
            y_columns: null,
            partition_by_column: null,
            axis: null,
            enabled: null,
            name: null,
            ohlc: null,
          },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the nulls are omitted, not written
    expect(cellById(state, "c")?.chartConfig?.queries).toEqual([
      { type: "line", yColumns: [] },
    ])
  })

  it("rejects a candlestick query with no ohlc (y_columns of a non-ohlc length)", async () => {
    // Given a candlestick config whose y_columns are not ohlc-shaped
    const client = makeClient()
    // When the agent applies it
    const res = await dispatchTool(
      "set_cell_chart_config",
      {
        buffer_id: 1,
        cell_id: "c",
        queries: [{ type: "candlestick", y_columns: ["a", "b"] }],
      },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then it is rejected as a validation error
    expect(res.is_error).toBe(true)
    const parsed = JSON.parse(res.content) as { error_code: string }
    expect(parsed.error_code).toBe("validation")
  })

  const twoStatementCell = () =>
    mountLive(1, [cell("c", "SELECT a FROM t; SELECT b FROM t")])

  it("rejects a non-empty queries array whose length != the cell's statement count", async () => {
    // Given a two-statement cell
    twoStatementCell()
    // When the agent sends one query config
    const res = await dispatchTool(
      "set_cell_chart_config",
      {
        buffer_id: 1,
        cell_id: "c",
        // One config for a two-statement cell — would silently drop Q2.
        queries: [{ type: "line", y_columns: ["a"] }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then it is rejected as a validation error
    expect(res.is_error).toBe(true)
    const parsed = JSON.parse(res.content) as { error_code: string }
    expect(parsed.error_code).toBe("validation")
  })

  it("applies a queries array that matches the cell's statement count", async () => {
    // Given a two-statement cell
    const { state } = twoStatementCell()
    // When the agent sends one config per statement
    await dispatchTool(
      "set_cell_chart_config",
      {
        buffer_id: 1,
        cell_id: "c",
        queries: [
          { type: "line", y_columns: ["a"] },
          { type: "bar", y_columns: ["b"] },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then both configs land
    expect(cellById(state, "c")?.chartConfig?.queries).toMatchObject([
      { type: "line", yColumns: ["a"] },
      { type: "bar", yColumns: ["b"] },
    ])
  })

  it("allows queries:[] (reset to inference) regardless of statement count", async () => {
    // Given a two-statement cell
    const { state } = twoStatementCell()
    // When the agent sends an empty queries array
    await dispatchTool(
      "set_cell_chart_config",
      { buffer_id: 1, cell_id: "c", queries: [] },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the cell resets to inference
    expect(cellById(state, "c")?.chartConfig?.queries).toEqual([])
  })

  it("preserves a null queries entry (infer this statement) instead of crashing", async () => {
    // Given a two-statement cell
    const { state } = twoStatementCell()
    // When one entry is null
    await dispatchTool(
      "set_cell_chart_config",
      {
        buffer_id: 1,
        cell_id: "c",
        // First statement left to inference (null), second configured explicitly.
        queries: [null, { type: "bar", y_columns: ["b"] }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the null entry is preserved
    expect(cellById(state, "c")?.chartConfig?.queries).toMatchObject([
      null,
      { type: "bar", yColumns: ["b"] },
    ])
  })

  it("apply_notebook_state translates snake_case wire shape to camelCase state", async () => {
    // Given a notebook with cells b and c
    const { state } = mountLive(1, [cell("b", "old"), cell("c", "old")])
    // When the agent applies a snake_case chart cell in grid layout
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: "grid",
        maximized_cell_id: null,
        cells: [
          {
            id: "b",
            name: "Trades",
            value: "SELECT 1; SELECT 2",
            mode: "draw",
            auto_refresh: "5s",
            view: "result",
            chart_config: {
              x_column: "ts",
              left_axis: { name: "Price", min: 0, max: null },
              right_axis: { name: "RSI", min: 0, max: 100 },
              queries: [
                {
                  type: "line",
                  y_columns: ["price"],
                  partition_by_column: "symbol",
                },
                {
                  type: "bar",
                  y_columns: ["rsi"],
                  axis: "right",
                  name: "RSI",
                  enabled: false,
                },
              ],
            },
            grid: { x: 0, y: 0, w: 6 },
          },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the state is camelCase and the omitted cell is deleted
    expect(res.is_error).toBeUndefined()
    // The applied cell carries every field in camelCase; c (omitted) is deleted.
    expect(cellIds(state)).toEqual(["b"])
    expect(cellById(state, "b")).toMatchObject({
      name: "Trades",
      value: "SELECT 1; SELECT 2",
      mode: "draw",
      autoRefresh: "5s",
      paneView: "result",
      chartConfig: {
        xColumn: "ts",
        leftAxis: { name: "Price", min: 0 },
        queries: [
          { type: "line", yColumns: ["price"], partitionByColumn: "symbol" },
          {
            type: "bar",
            yColumns: ["rsi"],
            axis: "right",
            name: "RSI",
            enabled: false,
          },
        ],
        rightAxis: { name: "RSI", min: 0, max: 100 },
      },
    })
    expect(state.parts.settings.layoutMode).toBe("grid")
    const parsed = JSON.parse(res.content) as {
      applied: { updated: string[]; deleted: string[] }
    }
    expect(parsed.applied.updated).toEqual(["b"])
    expect(parsed.applied.deleted).toEqual(["c"])
  })

  it("keeps the X-axis fit setting when applying a chart read from notebook state", async () => {
    // Given a numeric step-area chart with a fitted X axis.
    const { state } = mountLive(1, [
      {
        ...cell("a", "SELECT 1 AS x, 2 AS y"),
        mode: "draw",
        chartConfig: {
          xColumn: "x",
          queries: [{ type: "stepArea", yColumns: ["y"] }],
          fitXAxisToData: true,
        },
      },
    ])
    const client = makeClient()
    const call = (name: string, input: Record<string, unknown>) =>
      dispatchTool(name, input, client, noopStatus, ALL_GRANTED, dqlValidator)
    const read = await call("get_notebook_state", { buffer_id: 1 })
    expect(read.is_error).toBeUndefined()
    const chartConfigOf = (response: { content: string }) =>
      (
        JSON.parse(response.content) as {
          cells: { chart_config: Record<string, unknown> }[]
        }
      ).cells[0].chart_config
    const chartConfig = chartConfigOf(read)
    expect(chartConfig.fit_x_axis_to_data).toBe(true)

    // When the agent applies the chart it read, or omits the newer field.
    const apply = (config: unknown) =>
      call("apply_notebook_state", {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [{ id: "a", preserve_value: true, chart_config: config }],
      })

    // Both a read/write round trip and an older caller preserve the setting.
    expect((await apply(chartConfig)).is_error).toBeUndefined()
    expect(cellById(state, "a")?.chartConfig?.fitXAxisToData).toBe(true)
    const { fit_x_axis_to_data: _, ...legacyConfig } = chartConfig
    expect((await apply(legacyConfig)).is_error).toBeUndefined()
    expect(cellById(state, "a")?.chartConfig?.fitXAxisToData).toBe(true)

    // The per-cell patch can disable fit, and reads report that explicit off state.
    const patch = await call("set_cell_chart_config", {
      buffer_id: 1,
      cell_id: "a",
      fit_x_axis_to_data: false,
    })
    expect(patch.is_error).toBeUndefined()
    const readOff = await call("get_notebook_state", { buffer_id: 1 })
    expect(chartConfigOf(readOff)).toEqual({
      ...legacyConfig,
      fit_x_axis_to_data: false,
    })
    expect((await apply(chartConfig)).is_error).toBeUndefined()
    expect(
      (await apply({ ...chartConfig, fit_x_axis_to_data: false })).is_error,
    ).toBeUndefined()
    expect(cellById(state, "a")?.chartConfig?.fitXAxisToData).toBeUndefined()
  })

  it("apply_notebook_state stores auto_refresh_default, including Off; null preserves", async () => {
    // Given a notebook without a default
    const { state } = mountLive(1, [cell("a", "SELECT 1")])
    // When an apply sets the default to Off — false must survive as a value
    await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        auto_refresh_default: false,
        cells: [{ id: "a", preserve_value: true }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    expect(state.parts.settings.autoRefreshDefault).toBe(false)
    // When a later apply passes null
    await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        auto_refresh_default: null,
        cells: [{ id: "a", preserve_value: true }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the stored default survives
    expect(state.parts.settings.autoRefreshDefault).toBe(false)
  })

  it("apply_notebook_state rejects an invalid auto_refresh_default before mutating", async () => {
    // Given a notebook with one cell
    const { state } = mountLive(1, [cell("a", "SELECT 1")])
    // When the apply carries an invalid default and a new cell
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        auto_refresh_default: "10ms",
        cells: [{ value: "SELECT 2" }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the tool errors and nothing committed
    expect(res.is_error).toBe(true)
    expect((JSON.parse(res.content) as { message: string }).message).toContain(
      "auto_refresh_default",
    )
    expect(cellById(state, "a")?.value).toBe("SELECT 1")
    expect(state.parts.settings.autoRefreshDefault).toBeUndefined()
  })

  it("apply_notebook_state rejects an invalid per-cell auto_refresh instead of wiping the override", async () => {
    // Given a cell the user set to Off
    const { state } = mountLive(1, [
      cell("a", "SELECT 1", { autoRefresh: false }),
    ])
    // When the apply carries a typo for that cell's auto_refresh
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        cells: [{ id: "a", preserve_value: true, auto_refresh: "2sec" }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the typo errors instead of silently deleting the override
    expect(res.is_error).toBe(true)
    expect((JSON.parse(res.content) as { message: string }).message).toContain(
      "cells[0].auto_refresh",
    )
    expect(cellById(state, "a")?.autoRefresh).toBe(false)
  })

  it("apply_notebook_state applies ordered variables; null preserves, [] clears", async () => {
    // Given two ordered variables
    const variables = [
      { name: "x", kind: "expression", value: "10" },
      { name: "from_ts", kind: "expression", value: "dateadd('d', -7, now())" },
    ]
    // Ordered variables are written to settings.
    const a = mountLive(1)
    // When an apply sends them
    await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        variables: variables.map((v) => ({ ...v, authored: true })),
        cells: [{ value: "SELECT @x FROM trades WHERE ts > @from_ts" }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then they are written to settings
    expect(a.state.parts.settings.variables).toEqual(
      variables.map((variable) => ({ ...variable, valueAuthored: true })),
    )

    // null preserves the notebook's existing variables.
    const b = mountLive(1, [], {
      settings: {
        variables: [{ name: "keep", kind: "expression", value: "1" }],
      },
    })
    // When an apply sends null
    await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        variables: null,
        cells: [{ value: "SELECT 1" }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the existing variables survive
    expect(b.state.parts.settings.variables).toEqual([
      { name: "keep", kind: "expression", value: "1" },
    ])

    // [] clears them.
    const c = mountLive(1, [], {
      settings: {
        variables: [{ name: "gone", kind: "expression", value: "1" }],
      },
    })
    // When an apply sends an empty list
    await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        variables: [],
        cells: [{ value: "SELECT 1" }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the variables are cleared
    expect(c.state.parts.settings.variables).toEqual([])
  })

  it.each(["global", "notebook"])(
    "rejects a local name that conflicts with a %s variable without SQL validation",
    async (scope) => {
      // Given
      const first = { name: "rate", kind: "expression", value: "5" }
      if (scope === "global") {
        await db.notebook_globals.put({
          id: "globals",
          variables: [{ ...first, kind: "expression" }],
        })
      }
      const variables = [
        ...(scope === "notebook" ? [first] : []),
        { name: "RATE", kind: "expression", value: "2" },
      ]

      // When
      const result = await dispatchTool(
        "apply_notebook_state",
        { buffer_id: 1, variables, cells: [{ value: "SELECT 1" }] },
        makeClient(),
        noopStatus,
        ALL_GRANTED,
        dqlValidator,
      )

      // Then
      expect(result.is_error).toBe(true)
      expect(
        (JSON.parse(result.content) as { message: string }).message,
      ).toContain("Variable RATE: This variable is already defined.")
      expect(live.state.parts.settings.variables).toBeUndefined()
    },
  )

  it.each([
    ["get_global_variables", {}, AIOperationStatus.InspectingNotebook],
    [
      "apply_global_variables",
      { variables: [], expected_revision: 0, time_range: null },
      AIOperationStatus.UpdatingGlobalVariables,
    ],
  ])("%s is a step in the chat", async (name, input, step) => {
    const setStatus = vi.fn(noopStatus)

    // When the assistant calls it
    const res = await dispatchTool(
      name,
      input,
      makeClient(),
      setStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the steps of its answer have it
    expect(res.is_error, res.content).toBeFalsy()
    const callId = setStatus.mock.calls[0]?.[1]?.callId
    expect(callId).toEqual(expect.any(String))
    expect(setStatus.mock.calls).toEqual([
      [step, { callId }],
      [step, { callId, ended: true }],
    ])
  })

  it("apply_notebook_state rejects invalid variable names with a VALIDATION_ERROR", async () => {
    // Given a variable with an invalid name
    const client = makeClient()
    // When the agent applies it
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        variables: [{ name: "bad-name", kind: "expression", value: "1" }],
        cells: [{ value: "SELECT 1" }],
      },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then it is rejected as a validation error
    expect(res.is_error).toBe(true)
    const parsed = JSON.parse(res.content) as { error_code: string }
    expect(parsed.error_code).toBe("validation")
  })

  it("apply_notebook_state refuses a variable that fails validation", async () => {
    for (const value of ["unknown_column", "@missing", "1 / 0"]) {
      // Given a validator that rejects the variable value
      const client = makeClient()
      const validateSql = vi.fn(() =>
        Promise.resolve({
          query: "DECLARE @x := bad SELECT 1",
          position: 14,
          error: "bad variable value",
        }),
      )
      // When the agent applies it
      const res = await dispatchTool(
        "apply_notebook_state",
        {
          buffer_id: 1,
          layout_mode: null,
          maximized_cell_id: null,
          variables: [{ name: "x", value }],
          cells: [{ value: "SELECT 1" }],
        },
        client,
        noopStatus,
        ALL_GRANTED,
        validateSql,
      )
      // Then nothing is saved, and the agent learns which variable failed
      expect(res.is_error).toBe(true)
      expect(res.content).toContain("Variable x failed QuestDB validation")
      expect(live.state.parts.settings.variables).toBeUndefined()
    }
  })

  it.each([
    {
      what: "a value",
      read: true,
      value: "1",
      reason: " for variable x: Failed to fetch",
    },
    {
      what: "a long value",
      read: true,
      value: `'${"n".repeat(9_000)}'`,
      reason: " for variable x: This value is too long to send.",
    },
    {
      what: "a value",
      read: false,
      value: "1",
      reason: ". Check the connection and retry.",
    },
  ])(
    "apply_notebook_state does not call $what invalid that got no answer (Read: $read)",
    async ({ read, value, reason }) => {
      // Given a server that cannot be reached
      const validateSql = vi
        .fn()
        .mockRejectedValue(new TypeError("Failed to fetch"))

      // When the agent sets a variable
      const res = await dispatchTool(
        "apply_notebook_state",
        {
          buffer_id: 1,
          variables: [{ name: "x", value }],
          cells: [{ value: "SELECT @x" }],
        },
        makeClient(),
        noopStatus,
        { grantSchemaAccess: true, read, write: false },
        validateSql,
      )

      // Then it is told why, and nothing is saved
      expect(res.is_error).toBe(true)
      expect(JSON.parse(res.content)).toEqual({
        error_code: "validation_unavailable",
        message: `QuestDB validation request failed${reason}`,
        hint: "Check the connection to QuestDB, then retry.",
      })
      expect(live.state.parts.settings.variables).toBeUndefined()
    },
  )

  it.each(["2", "@b + 1", "@a + @missing"])(
    "prepares cold All dependencies before validating %s",
    async (value) => {
      const validateSql = vi.fn((sql: string) =>
        Promise.resolve(
          sql.includes("@missing") ||
            (sql.includes("@a +") && !sql.includes("@a := 1"))
            ? { query: sql, error: "undeclared variable", position: 0 }
            : { query: sql, columns: [], timestamp: 0 },
        ),
      )
      const queryRaw = vi.fn(() => ({
        queryId: "options",
        promise: Promise.resolve({
          type: "dql",
          columns: [{ name: "n", type: "INT" }],
          dataset: [[1]],
          count: 1,
        }),
      }))
      registerNotebookAgentDeps({
        getQuest: () =>
          ({
            validateQuery: validateSql,
            queryRaw,
            abort: () => undefined,
          }) as unknown as Client,
      })
      const res = await dispatchTool(
        "apply_notebook_state",
        {
          buffer_id: 1,
          variables: [
            {
              name: "a",
              kind: "list",
              source: { type: "query", query: "SELECT 1 AS n" },
              multi: false,
              include_all: true,
              all: { mode: "list" },
              sort: "none",
              selected: "all",
            },
            {
              name: "b",
              kind: "expression",
              value: value.includes("missing") ? value : "@a + 1",
            },
            ...(value.includes("missing")
              ? []
              : [{ name: "c", kind: "expression", value }]),
          ],
          cells: [{ value: "SELECT 42" }],
        },
        makeClient(),
        noopStatus,
        ALL_GRANTED,
        validateSql,
      )
      expect(queryRaw).toHaveBeenCalledTimes(1)
      if (value.includes("missing")) {
        expect(res.is_error).toBe(true)
        expect(res.content).toContain(
          "Variable b failed QuestDB validation: @missing is not declared above this variable. Define it first, or move it up.",
        )
        expect(live.state.parts.settings.variables).toBeUndefined()
      } else {
        expect(res.is_error).toBeFalsy()
        expect(live.state.parts.settings.variables).toHaveLength(3)
        expect(
          validateSql.mock.calls.some(([sql]) =>
            sql.includes(`@c := ${value}`),
          ),
        ).toBe(true)
      }
    },
  )

  it("apply_notebook_state records an error for a list query classified as a write", async () => {
    const client = makeClient()
    const validateSql = vi.fn((sql: string) =>
      Promise.resolve(
        sql.includes("INSERT")
          ? { query: sql, queryType: "INSERT" }
          : { query: sql, columns: [], timestamp: 0 },
      ),
    )
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        variables: [
          {
            name: "venue",
            kind: "list",
            source: { type: "query", query: "INSERT INTO t VALUES (1)" },
            multi: false,
            include_all: true,
            all: { mode: "list" },
            sort: "none",
            selected: "all",
          },
        ],
        cells: [{ value: "SELECT 1" }],
      },
      client,
      noopStatus,
      ALL_GRANTED,
      validateSql,
    )
    expect(res.is_error).toBeFalsy()
    const parsed = JSON.parse(res.content) as {
      variable_values: VariableValuesEntry[]
    }
    expect(parsed.variable_values).toEqual([
      {
        name: "venue",
        error: "The option query must be a SELECT, not INSERT.",
      },
    ])
  })

  it.each([
    "rejected replacement",
    "valid replacement",
    "preserved value",
  ] as const)(
    "applies Read-off variable validation for a %s",
    async (scenario) => {
      // Given a saved variable and a validator that returns details only readers may see
      const [saved] = expressions({ base: "42" })
      const { state } = mountLive(1, [cell("original")], {
        settings: { variables: [saved] },
      })
      const serverMessage = "Unexpected variable expression"
      const reject = scenario === "rejected replacement"
      const keep = scenario === "preserved value"
      const validateSql = vi.fn((query: string) =>
        reject
          ? Promise.resolve({ query, position: 14, error: serverMessage })
          : dqlValidator(),
      )
      const variables = [
        { name: "base", value: keep ? null : reject ? "bad_value(1)" : "10" },
        { name: "derived", value: "@base + 1" },
      ]

      // When an agent without Read applies the settings
      const result = await dispatchTool(
        "apply_notebook_state",
        {
          buffer_id: 1,
          variables,
          cells: [{ value: "SELECT @derived", view: "editor" }],
        },
        makeClient(),
        noopStatus,
        { ...ALL_GRANTED, read: false },
        validateSql,
      )

      // Then independent replacements reach validation. A failure never writes
      // or exposes the server diagnostic.
      const declarations = validateSql.mock.calls.flatMap(([sql]) =>
        sql.startsWith("DECLARE") ? [sql] : [],
      )
      if (reject) {
        expect(declarations).toEqual([
          "DECLARE\n  @base := bad_value(1)\nSELECT 1",
        ])
        expect(result.is_error).toBe(true)
        expect(result.content).not.toContain(serverMessage)
        expect(result.content).toContain(READ_DETAILS_WITHHELD)
        expect(state.parts.settings.variables).toEqual([saved])
        expect(state.parts.cells.map(({ id }) => id)).toEqual(["original"])
      } else {
        expect(declarations).toEqual(
          keep
            ? []
            : [
                "DECLARE\n  @base := 10\nSELECT 1",
                "DECLARE\n  @base := 10,\n  @derived := @base + 1\nSELECT 1",
              ],
        )
        expect(result.is_error).not.toBe(true)
        if (keep) {
          expect(JSON.parse(result.content)).toMatchObject({
            variables_not_validated: ["derived"],
          })
        } else {
          expect(JSON.parse(result.content)).not.toHaveProperty(
            "variables_not_validated",
          )
        }
        expect(state.parts.settings.variables).toEqual(
          expressions({ base: keep ? "42" : "10", derived: "@base + 1" }),
        )
      }
    },
  )

  it("rejects an invalid independent variable next to a preserved binding without Read", async () => {
    // Given an existing binding, one dependent expression and one invalid independent expression.
    const [saved] = expressions({ base: "42" })
    const { state } = mountLive(1, [cell("original")], {
      settings: { variables: [saved] },
    })
    const validateSql = vi.fn((query: string) =>
      Promise.resolve({
        query,
        position: 14,
        error: "Example variable diagnostic",
      }),
    )

    // When a Schema-only agent submits the changes.
    const result = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        variables: [
          { name: "base", value: null },
          { name: "derived", value: "@base + 1" },
          { name: "standalone", value: "unknown_measure(1)" },
        ],
        cells: [{ id: "original", preserve_value: true, view: "editor" }],
      },
      makeClient(),
      noopStatus,
      { ...ALL_GRANTED, read: false, write: false },
      validateSql,
    )

    // Then QuestDB checks only the independent expression, and nothing is saved.
    expect(validateSql.mock.calls).toEqual([
      ["DECLARE\n  @standalone := unknown_measure(1)\nSELECT 1"],
    ])
    expect(result.is_error).toBe(true)
    expect(result.content).toContain(READ_DETAILS_WITHHELD)
    expect(result.content).not.toContain("Example variable diagnostic")
    expect(state.parts.settings.variables).toEqual([saved])
  })

  it("reports every written variable with a direct or indirect dependency on a kept value", async () => {
    // Given dependent expressions and an independent chain with a quoted @name.
    const [saved] = expressions({ base: "42" })
    const { state } = mountLive(1, [cell("original")], {
      settings: { variables: [saved] },
    })
    const validateSql = vi.fn((_query: string) => dqlValidator())
    const variables = [
      { name: "base", value: null },
      { name: "derived", value: "@BASE + 1" },
      { name: "indirect", value: "@derived + 1" },
      { name: "literal", value: "'@base'" },
      { name: "copy", value: "@literal" },
    ]

    // When a Schema-only agent saves the complete variable list.
    const result = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        variables,
        cells: [{ id: "original", preserve_value: true, view: "editor" }],
      },
      makeClient(),
      noopStatus,
      { ...ALL_GRANTED, read: false, write: false },
      validateSql,
    )

    // Then only the independent prefix reaches QuestDB and the reply identifies the skipped checks.
    expect(validateSql.mock.calls).toEqual([
      ["DECLARE\n  @literal := '@base'\nSELECT 1"],
      ["DECLARE\n  @literal := '@base',\n  @copy := @literal\nSELECT 1"],
    ])
    expect(result.is_error).not.toBe(true)
    expect(JSON.parse(result.content)).toMatchObject({
      variables_not_validated: ["derived", "indirect"],
    })
    expect(state.parts.settings.variables).toEqual([
      saved,
      ...variables.slice(1).map((v) => ({ ...v, kind: "expression" })),
    ])
  })

  it("apply_notebook_state rejects multi-assignment value injection before validateSql", async () => {
    // Given a value that smuggles a second assignment
    const client = makeClient()
    const validateSql = vi.fn()
    // When the agent applies it
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        variables: [
          { name: "x", kind: "expression", value: "1, @evil := 999" },
        ],
        cells: [{ value: "SELECT 1" }],
      },
      client,
      noopStatus,
      ALL_GRANTED,
      validateSql,
    )
    // Then the shape check rejects it before any validation call
    expect(res.is_error).toBe(true)
    const parsed = JSON.parse(res.content) as {
      error_code: string
      message: string
    }
    expect(parsed.error_code).toBe("validation")
    expect(parsed.message).toContain("shape check failed")
    expect(validateSql).not.toHaveBeenCalled()
  })

  it("apply_notebook_state validates ordered variable prefixes with QuestDB", async () => {
    // Given a validator that accepts every prefix
    const client = makeClient()
    const validateSql = vi.fn((_sql: string) =>
      Promise.resolve({
        query: "SELECT 1",
        columns: [{ name: "1", type: "INT" }],
        timestamp: 0,
      }),
    )
    // When the agent applies two dependent variables
    await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        time_range: { from: "2025-01-01", to: "2025-01-02" },
        layout_mode: null,
        maximized_cell_id: null,
        variables: [
          { name: "base", kind: "expression", value: "10" },
          { name: "derived", kind: "expression", value: "@base + 1" },
        ],
        cells: [{ value: "SELECT @derived" }],
      },
      client,
      noopStatus,
      ALL_GRANTED,
      validateSql,
    )
    // Then each prefix is validated in order
    const sent = validateSql.mock.calls.map(([sql]) => sql)
    expect(sent[0]).toBe("DECLARE\n  @base := 10\nSELECT 1")
    expect(sent[1]).toMatch(
      /DECLARE\n {2}@base := 10,\n {2}@derived := @base \+ 1\nSELECT 1$/,
    )
    // The apply committed: the requested cell is now present.
    expect(live.state.parts.cells).toHaveLength(1)
  })

  it.each(["direct", "in-app"] as const)(
    "apply_notebook_state rejects and names the target after a user edit during %s validation",
    async (surface) => {
      // Given a user edit that lands while validation awaits
      const client = makeClient()
      const context =
        surface === "in-app"
          ? {
              notebookFreshness: createNotebookFreshness([
                [1, getBufferActionSeq(1)],
              ]),
            }
          : undefined
      // The user edits a cell (keystroke) while the per-variable validation awaits.
      const validateSql = vi.fn(() => {
        signalUserEdit(1)
        return Promise.resolve({
          query: "SELECT 1",
          columns: [{ name: "1", type: "INT" }],
          timestamp: 0,
        })
      })
      // When the agent applies a variable
      const res = await dispatchTool(
        "apply_notebook_state",
        {
          buffer_id: 1,
          variables: [{ name: "base", value: "10" }],
          cells: [{ value: "SELECT @base" }],
        },
        client,
        noopStatus,
        ALL_GRANTED,
        validateSql,
        undefined,
        context,
      )
      // Then the apply is rejected and tells the agent to refresh that notebook
      expect(res.is_error).toBe(true)
      const parsed = JSON.parse(res.content) as {
        error_code: string
        message: string
      }
      expect(parsed.error_code).toBe("stale")
      expect(parsed.message).toContain(
        "Call get_notebook_state for buffer_id 1 to re-sync, then retry.",
      )
      expect(parsed.message).not.toContain("get_workspace_state")
    },
  )

  it("apply_notebook_state rejects STATE_STALE on a user edit since the read baseline (in-app generation window)", async () => {
    // Given a user action after the agent's read baseline
    const client = makeClient()
    const readSeq = getBufferActionSeq(1)
    emitUserAction({ kind: "user_added_cell", bufferId: 1, cellId: "x" })
    const toolContext = {
      notebookFreshness: createNotebookFreshness([[1, readSeq]]),
    }
    // When the agent applies against that baseline
    const res = await dispatchTool(
      "apply_notebook_state",
      { buffer_id: 1, cells: [{ value: "SELECT 1" }] },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      toolContext,
    )
    // Then the apply is rejected as stale
    expect(res.is_error).toBe(true)
    const parsed = JSON.parse(res.content) as { error_code?: string }
    expect(parsed.error_code).toBe("stale")
  })

  it("apply_notebook_state reports state_applied + post_apply_aborted when the turn is cancelled after the durable commit", async () => {
    // Given a mounted notebook whose commit lands, but the turn is cancelled the
    // instant afterwards — before the post-apply read.
    const abort = new AbortController()
    const state: { parts: ViewParts } = {
      parts: {
        cells: [cell("b", "old")],
        settings: {},
        maximizedCellId: null,
        focusedCellId: null,
        notebookMode: "edit",
        fullscreen: false,
      },
    }
    const controller: NotebookController = {
      bufferId: 1,
      kind: "live",
      waitForVariableOptions: () => Promise.resolve([]),
      mutate: (transition) => {
        try {
          const out = transition(state.parts)
          state.parts = out.parts
          abort.abort()
          return Promise.resolve(out.result)
        } catch (error) {
          return Promise.reject(error)
        }
      },
      mutateWithResultStatus: (transition) =>
        controller.mutate((parts) => transition(parts, () => "unrequested")),
      readView: () =>
        Promise.resolve({
          cells: state.parts.cells,
          settings: state.parts.settings,
          maximizedCellId: state.parts.maximizedCellId ?? undefined,
        }),
      runCell: vi.fn(okRun),
    }
    registerController(controller)

    // When apply_notebook_state runs under that signal
    const res = await dispatchTool(
      "apply_notebook_state",
      { buffer_id: 1, cells: [{ id: "b", value: "SELECT 1" }] },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      abort.signal,
    )

    // Then it is not reported as a failure: the commit is acknowledged and the
    // aborted post-apply phase is flagged, so a retry is never ambiguous.
    expect(res.is_error).toBeFalsy()
    const parsed = JSON.parse(res.content) as {
      state_applied?: boolean
      post_apply_aborted?: boolean
      results_cleared?: string[]
    }
    expect(parsed.state_applied).toBe(true)
    expect(parsed.post_apply_aborted).toBe(true)
    expect(parsed.results_cleared).toEqual([])
    // The mutation really committed.
    expect(state.parts.cells[0].value).toBe("SELECT 1")
  })

  it("update_cell rejects STATE_STALE when the user edited since the read baseline", async () => {
    // Given a user edit after the agent's read baseline
    const client = makeClient()
    const readSeq = getBufferActionSeq(1)
    signalUserEdit(1)
    // When the agent updates a cell against that baseline
    const res = await dispatchTool(
      "update_cell",
      { buffer_id: 1, cell_id: "c", value: "SELECT 2" },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: createNotebookFreshness([[1, readSeq]]) },
    )
    // Then the update is rejected as stale
    expect(res.is_error).toBe(true)
    const parsed = JSON.parse(res.content) as { error_code?: string }
    expect(parsed.error_code).toBe("stale")
  })

  it("update_cell refuses a buffer with no read baseline this turn", async () => {
    // Given a flow with notebook context that never read buffer 2
    const client = makeClient()
    // When the agent edits it blind
    const res = await dispatchTool(
      "update_cell",
      { buffer_id: 2, cell_id: "c", value: "SELECT 2" },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      {
        notebookFreshness: createNotebookFreshness([
          [1, getBufferActionSeq(1)],
        ]),
      },
    )
    // Then it must read the notebook first — user edits made since the flow
    // started would otherwise be overwritten unnoticed
    expect(res.is_error).toBe(true)
    const parsed = JSON.parse(res.content) as { error_code?: string }
    expect(parsed.error_code).toBe("state_not_fetched")
  })

  it("add_cell refuses a buffer with no read baseline this turn (same gate as the MCP surface)", async () => {
    // Given a flow with notebook context that never read buffer 2
    const client = makeClient()
    // When the agent adds a cell blind
    const res = await dispatchTool(
      "add_cell",
      { buffer_id: 2, value: "SELECT 1" },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: createNotebookFreshness() },
    )
    // Then it must read the notebook first
    expect(res.is_error).toBe(true)
    const parsed = JSON.parse(res.content) as { error_code?: string }
    expect(parsed.error_code).toBe("state_not_fetched")
  })

  it("apply_notebook_state refuses a buffer with no read baseline this turn (same gate as the MCP surface)", async () => {
    // Given a flow with notebook context that never read buffer 2
    const client = makeClient()
    // When the agent overwrites the notebook blind
    const res = await dispatchTool(
      "apply_notebook_state",
      { buffer_id: 2, cells: [{ value: "SELECT 1" }] },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: createNotebookFreshness() },
    )
    // Then even a wholesale PUT must read the notebook first
    expect(res.is_error).toBe(true)
    const parsed = JSON.parse(res.content) as { error_code?: string }
    expect(parsed.error_code).toBe("state_not_fetched")
  })

  it("a context-less flow reaches a notebook write after one get_notebook_state (no deadlock)", async () => {
    // Given the tracker a context-less flow now gets from buildNotebookFreshness:
    // a real, empty freshness instance (never undefined)
    live = mountLive(1, [cell("c")])
    const client = makeClient()
    const toolContext = { notebookFreshness: createNotebookFreshness() }
    // When the agent writes blind, it is told to read the notebook first
    const blind = await dispatchTool(
      "update_cell",
      { buffer_id: 1, cell_id: "c", value: "SELECT 2" },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      toolContext,
    )
    expect(
      (JSON.parse(blind.content) as { error_code?: string }).error_code,
    ).toBe("state_not_fetched")
    // ...and after the prescribed get_notebook_state, the retry goes through:
    // the empty tracker was recordable, so the recovery actually unblocks it.
    await dispatchTool(
      "get_notebook_state",
      { buffer_id: 1 },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      toolContext,
    )
    const retry = await dispatchTool(
      "update_cell",
      { buffer_id: 1, cell_id: "c", value: "SELECT 2" },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      toolContext,
    )
    // Then the write succeeds
    expect(retry.is_error).toBeUndefined()
    expect(cellById(live.state, "c")?.value).toBe("SELECT 2")
  })

  it("create_notebook seeds the read baseline so the agent can populate the new buffer", async () => {
    // Given a flow with notebook context and a cell to edit
    live = mountLive(1, [cell("c")])
    const client = makeClient()
    const toolContext = { notebookFreshness: createNotebookFreshness() }
    // When the agent creates a notebook (client stub returns bufferId 1)
    await dispatchTool(
      "create_notebook",
      { label: "My notebook" },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      toolContext,
    )
    // Then a mutating tool on the new buffer passes the baseline gate
    const res = await dispatchTool(
      "update_cell",
      { buffer_id: 1, cell_id: "c", value: "SELECT 2" },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      toolContext,
    )
    expect(res.is_error).toBeUndefined()
    expect(cellById(live.state, "c")?.value).toBe("SELECT 2")
  })

  it.each(
    bridgeTools
      .filter((tool) => tool.createsNotebook)
      .flatMap(({ name }) =>
        ["agent", "API"].flatMap((surface) =>
          ["during", "after"].map((when) => ({ name, surface, when })),
        ),
      ),
  )(
    "$surface protects a cell saved $when $name until an explicit read",
    async ({ name, surface, when }) => {
      // Given a published tab whose creation still has to finish (chat binding
      // for a new notebook, or the workspace returning a duplicate)
      const book = { bufferId: 2, label: "Notebook" }
      await seedNotebookBuffer(2, { cells: [] })
      const keep = cell("user", "Keep me", { type: "markdown" })
      const edit = async () => {
        emitUserAction({
          kind: "user_added_cell",
          bufferId: 2,
          cellId: keep.id,
        })
        await seedNotebookBuffer(2, { cells: [keep] })
      }
      const finish = async () => {
        if (when === "during") await edit()
      }
      registerWorkspace({
        ...makeClient(),
        activateNotebook: () => Promise.resolve(true),
        createNotebook: () => Promise.resolve(book),
        duplicateNotebook: async () => {
          await finish()
          return book
        },
      })
      const client = createModelToolsClient(new Client(), [], {
        conversationId: "chat",
        bindNotebook: finish,
      })
      const freshness = createNotebookFreshness([[1, getBufferActionSeq(1)]])
      const call = async (tool: string, args: Record<string, unknown>) => {
        if (surface === "API") {
          const result = await dispatchTool(
            tool,
            args,
            client,
            noopStatus,
            ALL_GRANTED,
            dqlValidator,
            undefined,
            { notebookFreshness: freshness },
          )
          return result.content
        }
        const result = await dispatchMCPTool(
          {
            v: EXPECTED_MCP_VERSION,
            type: "tool_call",
            requestId: tool,
            name: tool,
            arguments: args,
            deadlineMs: null,
          },
          {
            modelToolsClient: client,
            freshness,
            validateSql: dqlValidator,
            permissions: { get: () => ALL_GRANTED, consumeDirty: () => false },
            metaToolContext: {
              getActiveBufferId: () => null,
              getWorkspace: () => null,
              getDigest: () => null,
            },
          },
        )
        return textOf(result.content[0])
      }

      // When the agent tries to populate the notebook without seeing the edit
      const created = await call(
        name,
        name === "create_notebook" ? { label: book.label } : { buffer_id: 1 },
      )
      expect(JSON.parse(created)).toMatchObject(book)
      if (when === "after") await edit()
      const replacement = { type: "markdown", value: "New" }
      const apply = await call("apply_notebook_state", {
        buffer_id: 2,
        cells: [replacement],
      })
      const saved = async () =>
        (await db.buffers.get(2))?.notebookViewState?.cells

      // Then the saved cell survives; a full read lets the agent edit again
      expect(apply).toContain("STATE_STALE")
      expect(await saved()).toEqual([keep])
      expect(await call("get_notebook_state", { buffer_id: 2 })).toContain(
        "Keep me",
      )
      await call("apply_notebook_state", {
        buffer_id: 2,
        cells: [{ id: keep.id, preserve_value: true }, replacement],
      })
      expect((await saved())?.map(({ value }) => value)).toEqual([
        "Keep me",
        "New",
      ])
    },
  )

  it("get_notebook_state records the PRE-read baseline: an edit during the read keeps the buffer stale", async () => {
    // Given a read that races a user edit (the snapshot may predate the edit)
    live = mountLive(1, [cell("c")], { onRead: () => signalUserEdit(1) })
    const client = makeClient()
    const toolContext = { notebookFreshness: createNotebookFreshness() }
    // When the agent reads, then edits
    await dispatchTool(
      "get_notebook_state",
      { buffer_id: 1 },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      toolContext,
    )
    const res = await dispatchTool(
      "update_cell",
      { buffer_id: 1, cell_id: "c", value: "SELECT 2" },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      toolContext,
    )
    // Then the mid-read edit still blocks the write
    expect(res.is_error).toBe(true)
    const parsed = JSON.parse(res.content) as { error_code?: string }
    expect(parsed.error_code).toBe("stale")
  })

  it("a flow without notebook context refuses blind cell edits", async () => {
    // Given a quick-action flow (tool context with no read-seq map at all)
    const client = makeClient()
    // When the model edits a notebook it never read
    const res = await dispatchTool(
      "update_cell",
      { buffer_id: 1, cell_id: "c", value: "SELECT 2" },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      {},
    )
    // Then it must read the notebook first
    expect(res.is_error).toBe(true)
    const parsed = JSON.parse(res.content) as { error_code?: string }
    expect(parsed.error_code).toBe("state_not_fetched")
  })

  it("a cell edit without a numeric buffer_id is refused outright", async () => {
    // Given a flow with notebook context
    const client = makeClient()
    // When the model omits buffer_id
    const res = await dispatchTool(
      "update_cell",
      { cell_id: "c", value: "SELECT 2" },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: createNotebookFreshness() },
    )
    // Then it is rejected before any executor runs
    expect(res.is_error).toBe(true)
    const parsed = JSON.parse(res.content) as { error_code?: string }
    expect(parsed.error_code).toBe("invalid_buffer_id")
    // And no tool is named that only an MCP client has
    const offered = aiTools.map(({ name }) => name)
    expect(
      mcpTools.filter(
        ({ name }) => !offered.includes(name) && res.content.includes(name),
      ),
    ).toEqual([])
  })

  it("apply_notebook_state rejects after a user auto-refresh/maximize/spotlight toggle (signalUserEdit) since the read baseline", async () => {
    // Given a user toggle after the agent's read baseline
    const client = makeClient()
    const readSeq = getBufferActionSeq(1)
    // handleAutoRefreshChange / handleChartMaximizedChange / the spotlight toggle
    // all call signalUserEdit(1); the agent's stale full-state apply must reject.
    signalUserEdit(1)
    // When the agent applies against that baseline
    const res = await dispatchTool(
      "apply_notebook_state",
      { buffer_id: 1, cells: [{ value: "SELECT 1" }] },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: createNotebookFreshness([[1, readSeq]]) },
    )
    // Then the apply is rejected as stale
    expect(res.is_error).toBe(true)
    const parsed = JSON.parse(res.content) as { error_code?: string }
    expect(parsed.error_code).toBe("stale")
  })

  it("update_cell rejects STATE_STALE when the user edits during validation", async () => {
    // Given a user edit racing the agent's cell read
    live = mountLive(1, [cell("c")], { onRead: () => signalUserEdit(1) })
    const client = makeClient()
    const validateSql = vi.fn(() =>
      Promise.resolve({ query: "", columns: [], timestamp: 0 }),
    )
    // When the agent updates the cell
    const res = await dispatchTool(
      "update_cell",
      { buffer_id: 1, cell_id: "c", value: "SELECT 2" },
      client,
      noopStatus,
      ALL_GRANTED,
      validateSql,
    )
    // Then the update is rejected as stale
    expect(res.is_error).toBe(true)
    const parsed = JSON.parse(res.content) as { error_code?: string }
    expect(parsed.error_code).toBe("stale")
  })

  it("apply_notebook_state rejects a candlestick query with no ohlc (never derived from y_columns)", async () => {
    // Given an empty notebook
    const { state } = mountLive(1)
    // When the apply carries a candlestick without ohlc
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [
          {
            id: null,
            value: "SELECT * FROM trades",
            mode: "draw",
            auto_refresh: null,
            view: null,
            chart_config: {
              x_column: "ts",
              name: null,
              right_axis: null,
              queries: [
                { type: "candlestick", y_columns: ["o", "h", "l", "c"] },
              ],
            },
            grid: null,
          },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the apply is rejected
    // ohlc is never fabricated from y_columns — the candlestick is rejected
    // outright, and nothing is committed.
    expect(res.is_error).toBe(true)
    expect(state.parts.cells).toHaveLength(0)
  })

  it("apply_notebook_state surfaces an invalid request as VALIDATION_ERROR", async () => {
    // A supplied id that does not exist is rejected wholesale (never created,
    // which would silently drop omitted cells).
    // Given an empty notebook
    mountLive(1)
    // When the apply references an unknown cell id
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [
          {
            id: "x",
            value: "a",
            mode: null,
            auto_refresh: null,
            view: null,
            chart_config: null,
            grid: null,
          },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then it is rejected as a validation error
    expect(res.is_error).toBe(true)
    const parsed = JSON.parse(res.content) as Record<string, unknown>
    expect(parsed.error_code).toBe("validation")
    expect(parsed.message).toMatch(/VALIDATION_ERROR/)
  })

  it("set_notebook_mode switches the notebook to Preview and reports the change once", async () => {
    // Given a notebook in Edit
    const { state } = mountLive(1, [cell("c")])
    vi.mocked(trackEvent).mockClear()

    // When the agent switches it to Preview, twice
    for (let i = 0; i < 2; i++) {
      const res = await dispatchTool(
        "set_notebook_mode",
        { buffer_id: 1, mode: "preview" },
        makeClient(),
        noopStatus,
        ALL_GRANTED,
        dqlValidator,
      )
      expect(res.is_error).toBeFalsy()
    }

    // Then the notebook is in Preview, and only the real change is reported
    expect(state.parts.notebookMode).toBe("preview")
    expect(
      vi
        .mocked(trackEvent)
        .mock.calls.filter(
          ([event]) => event === ConsoleEvent.NOTEBOOK_MODE_CHANGE,
        ),
    ).toEqual([
      [
        ConsoleEvent.NOTEBOOK_MODE_CHANGE,
        { notebookId: 1, mode: "preview", trigger: "agent" },
      ],
    ])
  })

  it.each([
    { before: "edit", after: "preview" },
    { before: "preview", after: "edit" },
  ] as const)(
    "set_notebook_mode only persists and announces a real background switch to $after",
    async ({ before, after }) => {
      // Given an unmounted notebook and an observer of background edits
      unregisterController(1)
      await db.buffers.update(1, {
        notebookViewState: {
          cells: [cell("notes", "# Notes", { type: "markdown" })],
          notebookMode: before === "preview" ? before : undefined,
        },
      })
      const client = makeClient()
      const requestMode = (mode: "edit" | "preview") =>
        dispatchTool(
          "set_notebook_mode",
          { buffer_id: 1, mode },
          client,
          noopStatus,
          ALL_GRANTED,
          dqlValidator,
        )
      const edit = vi.fn()
      const stop = onAgentEdit(edit)
      const write = vi.fn()
      db.buffers.hook("updating", write)
      vi.mocked(trackEvent).mockClear()
      try {
        // When the agent repeats the current mode, then queues two identical
        // requests for the other mode without waiting for the first to save
        const same = await requestMode(before)
        const queued = await Promise.all([
          requestMode(after),
          requestMode(after),
        ])

        // Then all requests succeed but only the real change writes and
        // informs the unread observer and mode telemetry.
        expect([same, ...queued]).toEqual([
          { content: '{"ok":true}' },
          { content: '{"ok":true}' },
          { content: '{"ok":true}' },
        ])
        expect((await db.buffers.get(1))?.notebookViewState?.notebookMode).toBe(
          after === "preview" ? "preview" : undefined,
        )
        expect(write).toHaveBeenCalledTimes(1)
        expect(edit.mock.calls).toEqual([[{ bufferId: 1 }]])
        expect(vi.mocked(trackEvent).mock.calls).toEqual([
          [
            ConsoleEvent.NOTEBOOK_MODE_CHANGE,
            { notebookId: 1, mode: after, trigger: "agent" },
          ],
        ])
      } finally {
        db.buffers.hook("updating").unsubscribe(write)
        stop()
      }
    },
  )

  it("set_notebook_mode rejects a mode other than edit or preview", async () => {
    // Given a notebook in Edit
    const { state } = mountLive(1, [cell("c")])

    // When the agent asks for an unknown mode
    const res = await dispatchTool(
      "set_notebook_mode",
      { buffer_id: 1, mode: "present" },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the call fails and the notebook stays in Edit
    expect(res.is_error).toBe(true)
    expect(JSON.parse(res.content)).toMatchObject({
      error_code: "validation",
      message:
        'VALIDATION_ERROR: mode must be one of "edit", "preview"; got "present".',
    })
    expect(state.parts.notebookMode).toBe("edit")
  })

  it("apply_notebook_state switches the mode with notebook_mode", async () => {
    // Given a notebook in Edit
    const { state } = mountLive(1, [cell("a", "SELECT 1")])
    vi.mocked(trackEvent).mockClear()

    // When the agent applies a state in Preview
    await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        notebook_mode: "preview",
        cells: [{ id: "a", preserve_value: true }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the notebook is in Preview, and the change is reported
    expect(state.parts.notebookMode).toBe("preview")
    expect(trackEvent).toHaveBeenCalledWith(ConsoleEvent.NOTEBOOK_MODE_CHANGE, {
      notebookId: 1,
      mode: "preview",
      trigger: "agent",
    })
  })

  it("set_cell_maximized allows null to clear the spotlight", async () => {
    // Given a spotlighted cell
    const { state } = mountLive(1, [cell("c")], { maximizedCellId: "c" })
    // When the agent passes null
    await dispatchTool(
      "set_cell_maximized",
      { buffer_id: 1, cell_id: null },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the spotlight is cleared
    expect(state.parts.maximizedCellId).toBe(null)
  })

  it("denies run_cell when SQL cannot be resolved for permission classification", async () => {
    // No cell "inactive" exists → its SQL cannot be resolved for the gate.
    const res = await dispatchTool(
      "run_cell",
      { buffer_id: 1, cell_id: "inactive" },
      makeClient(),
      noopStatus,
      { grantSchemaAccess: true, read: true, write: false },
      vi.fn().mockResolvedValue({ queryType: "DROP TABLE" }),
    )
    expect(res.is_error).toBe(true)
    expect(res.content).toMatch(/could not resolve SQL/)
  })

  it("set_cell_mode rejects a markdown cell without validating its prose as SQL", async () => {
    // Given a markdown cell whose source reads like a query
    const { state } = mountLive(1, [
      cell("m", "SELECT 1", { type: "markdown" }),
    ])
    const validateSql = vi.fn()
    // When the agent asks for draw mode
    const res = await dispatchTool(
      "set_cell_mode",
      { buffer_id: 1, cell_id: "m", mode: "draw" },
      makeClient(),
      noopStatus,
      { grantSchemaAccess: true, read: true, write: true },
      validateSql,
    )
    // Then the typed validation error comes back and no SQL check ran
    expect(res.is_error).toBe(true)
    expect(JSON.parse(res.content)).toMatchObject({ error_code: "validation" })
    expect(validateSql).not.toHaveBeenCalled()
    expect(cellById(state, "m")?.mode).toBeUndefined()
  })

  it("denies set_cell_mode draw when cell SQL contains DDL/DML, even with write granted", async () => {
    mountLive(1, [cell("c", "DROP TABLE victim")])
    const res = await dispatchTool(
      "set_cell_mode",
      { buffer_id: 1, cell_id: "c", mode: "draw" },
      makeClient(),
      noopStatus,
      { grantSchemaAccess: true, read: true, write: true },
      vi.fn().mockResolvedValue({ queryType: "DROP TABLE" }),
    )
    expect(res.is_error).toBe(true)
    expect(res.content).toMatch(/Cannot draw a write query/)
  })

  it("set_cell_mode rejects when the user edits during draw validation", async () => {
    // Given a draw-mode validation held in flight
    const { state } = mountLive(1, [cell("c", "SELECT 1")])
    const validationResult = {
      query: "SELECT 1",
      columns: [{ name: "1", type: "INT" }],
      timestamp: 0,
    }
    let resolveValidation!: (value: typeof validationResult) => void
    const validateSql = vi.fn(
      () =>
        new Promise<typeof validationResult>((resolve) => {
          resolveValidation = resolve
        }),
    )
    const pending = dispatchTool(
      "set_cell_mode",
      { buffer_id: 1, cell_id: "c", mode: "draw" },
      makeClient(),
      noopStatus,
      { grantSchemaAccess: true, read: true, write: true },
      validateSql,
    )
    await vi.waitFor(() => expect(validateSql).toHaveBeenCalledOnce())

    // When the user edits before validation resolves
    signalUserEdit(1)
    resolveValidation(validationResult)
    const result = await pending

    // Then the stale mode change is rejected without changing the cell
    expect(result.is_error).toBe(true)
    expect(JSON.parse(result.content)).toMatchObject({ error_code: "stale" })
    expect(cellById(state, "c")?.mode).toBeUndefined()
  })

  it("describes an unavailable validator without asking for Read", async () => {
    // Given a draw cell and an unavailable QuestDB validation endpoint
    const { state } = mountLive(1, [cell("c", "SELECT 1", { mode: "draw" })])
    const quest = new Client()
    vi.spyOn(quest, "validateQuery").mockRejectedValue(
      new TypeError("Failed to fetch"),
    )
    const client = createModelToolsClient(quest)
    const permissions = { grantSchemaAccess: true, read: false, write: false }

    // When a write checks the edited SQL and the standalone validator is called
    const update = await dispatchTool(
      "update_cell",
      { buffer_id: 1, cell_id: "c", value: "SELECT 2" },
      client,
      noopStatus,
      permissions,
      client.validateSqlRaw,
    )
    const validate = await dispatchTool(
      "validate_query",
      { query: "SELECT 2" },
      client,
      noopStatus,
      permissions,
      client.validateSqlRaw,
    )

    // Then each reply identifies the request failure and leaves the cell alone
    expect(update.is_error).toBe(true)
    expect(update.content).toContain("QuestDB validation request failed")
    expect(validate.is_error).toBe(true)
    const { error_code, message } = JSON.parse(validate.content) as {
      error_code: string
      message: string
    }
    expect(error_code).toBe("validation_unavailable")
    expect(message).toContain("QuestDB validation request failed")
    expect(cellById(state, "c")?.value).toBe("SELECT 1")
  })

  it("denies update_cell on a draw cell when new SQL contains DDL/DML, even with write granted", async () => {
    mountLive(1, [cell("c", "SELECT 1", { mode: "draw" })])
    const res = await dispatchTool(
      "update_cell",
      { buffer_id: 1, cell_id: "c", value: "DROP TABLE victim" },
      makeClient(),
      noopStatus,
      { grantSchemaAccess: true, read: true, write: true },
      vi.fn().mockResolvedValue({ queryType: "DROP TABLE" }),
    )
    expect(res.is_error).toBe(true)
    expect(res.content).toMatch(/Cannot draw a write query/)
  })

  it("denies apply_notebook_state with a draw cell containing DDL/DML, even with write granted", async () => {
    // Given an empty notebook and full write permission
    mountLive(1)
    // When the apply draws a write query
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [
          {
            id: null,
            value: "DROP TABLE victim",
            mode: "draw",
            auto_refresh: null,
            view: null,
            chart_config: { type: "line", x_column: "ts", y_columns: ["x"] },
            grid: null,
          },
        ],
      },
      makeClient(),
      noopStatus,
      { grantSchemaAccess: true, read: true, write: true },
      vi.fn().mockResolvedValue({ queryType: "DROP TABLE" }),
    )
    // Then the draw invariant denies it
    expect(res.is_error).toBe(true)
    expect(res.content).toMatch(/Cannot draw a write query/)
  })

  it("allows run_cell with SELECT when read and write are both denied", async () => {
    const { runCell } = mountLive(1, [cell("c", "SELECT 1")])
    const res = await dispatchTool(
      "run_cell",
      { buffer_id: 1, cell_id: "c" },
      makeClient(),
      noopStatus,
      { grantSchemaAccess: false, read: false, write: false },
      vi.fn().mockResolvedValue({
        query: "SELECT 1",
        columns: [{ name: "c1", type: "LONG" }],
        timestamp: -1,
      }),
    )
    expect(res.is_error).toBeFalsy()
    // The exact authorization-checked SQL is threaded to execution, with the
    // permission gate the runner's barrier enforces.
    expect(runCell).toHaveBeenCalledWith(
      "c",
      undefined,
      "SELECT 1",
      {
        kind: "explicit",
        permissions: { grantSchemaAccess: false, read: false, write: false },
      },
      expect.any(Function),
    )
  })

  it("run_cell executes the checked SQL, not a value swapped in during the validate round-trip", async () => {
    // Simulate a concurrent ungated update_cell landing while run_cell awaits
    // the /sql/validate round-trip: the live cell value flips to a write
    // between classification and execution.
    const state0: { swap?: () => void } = {}
    const validateSql = vi.fn((sql: string) => {
      state0.swap?.()
      return Promise.resolve({
        query: sql,
        columns: [{ name: "c1", type: "LONG" }],
        timestamp: -1,
      })
    })
    // A run-mode cell starts at a read query the gate will allow.
    const { state, runCell } = mountLive(1, [cell("c", "SELECT 1")], {
      validate: validateSql,
    })
    state0.swap = () => {
      state.parts = {
        ...state.parts,
        cells: [cell("c", "DROP TABLE t")],
      }
    }
    const res = await dispatchTool(
      "run_cell",
      { buffer_id: 1, cell_id: "c" },
      makeClient(),
      noopStatus,
      { grantSchemaAccess: false, read: true, write: false },
      validateSql,
    )
    expect(res.is_error).toBeFalsy()
    // The race is real: the live value did change mid-flight...
    expect(cellById(state, "c")?.value).toBe("DROP TABLE t")
    // ...but the runner was handed the checked SELECT, never the DROP — its
    // barrier classifies and executes that exact string.
    expect(runCell).toHaveBeenCalledWith(
      "c",
      undefined,
      "SELECT 1",
      {
        kind: "explicit",
        permissions: { grantSchemaAccess: false, read: true, write: false },
      },
      expect.any(Function),
    )
  })

  it("run_cell pins the SQL it read and gates the launch explicitly", async () => {
    // Given a SELECT cell
    const { runCell } = mountLive(1, [cell("c", "SELECT 1")])
    // When the agent runs it
    const res = await dispatchTool(
      "run_cell",
      { buffer_id: 1, cell_id: "c" },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the runner receives the read SQL under an explicit gate
    expect(res.is_error).toBeFalsy()
    expect(runCell).toHaveBeenCalledWith(
      "c",
      undefined,
      "SELECT 1",
      {
        kind: "explicit",
        permissions: ALL_GRANTED,
      },
      expect.any(Function),
    )
  })

  it("allows add_cell with run=true and SELECT when read and write are both denied", async () => {
    const { runCell } = mountLive(1)
    const res = await dispatchTool(
      "add_cell",
      { buffer_id: 1, sql: "SELECT 1", run: true },
      makeClient(),
      noopStatus,
      { grantSchemaAccess: false, read: false, write: false },
      vi.fn().mockResolvedValue({
        query: "SELECT 1",
        columns: [{ name: "c1", type: "LONG" }],
        timestamp: -1,
      }),
    )
    expect(res.is_error).toBeFalsy()
    expect(runCell).toHaveBeenCalledOnce()
    expect(JSON.parse(res.content)).toMatchObject({
      read_withheld: READ_DETAILS_WITHHELD,
    })
    expect(JSON.parse(res.content)).not.toHaveProperty("ran")
  })

  it("skips add_cell run when the cell contains DDL/DML — the cell is still added", async () => {
    const validate = vi.fn().mockResolvedValue({ queryType: "INSERT" })
    const { state, runCell } = mountLive(1, [], { validate })
    const res = await dispatchTool(
      "add_cell",
      { buffer_id: 1, sql: "INSERT INTO t VALUES (1)", run: true },
      makeClient(),
      noopStatus,
      { grantSchemaAccess: true, read: true, write: true },
      validate,
    )
    expect(res.is_error).toBeFalsy()
    expect(cellById(state, cellIds(state)[0])?.value).toBe(
      "INSERT INTO t VALUES (1)",
    )
    // The runner's barrier decides the skip — dispatch hands it the gate.
    expect(runCell).toHaveBeenCalledWith(
      expect.any(String),
      undefined,
      "INSERT INTO t VALUES (1)",
      { kind: "autoRun" },
    )
    const parsed = JSON.parse(res.content) as {
      cellId: string
      ran: boolean
      skipped?: boolean
      note?: string
    }
    expect(parsed).toMatchObject({
      ran: false,
      skipped: true,
    })
    expect(parsed.note).toMatch(/run_cell/)
  })

  // SAFETY PRECONDITION — "agent flows never auto-run DDL/DML". The gate is
  // threaded ONLY inside `if (perms && validateSql)`, so it protects the flow
  // because every production call site threads BOTH args (anthropicProvider,
  // openaiProvider, openaiChatCompletionsProvider, dispatchMCPTool). This pins
  // both halves so a caller that drops the gate args — or a refactor of that
  // condition — fails loudly here instead of silently auto-running a write.
  it("add_cell run:true always passes the autoRun gate, so a write is skipped", async () => {
    // Given a validator that classifies the SQL as a write
    const validate = vi.fn().mockResolvedValue({ queryType: "INSERT" })
    const gate = mountLive(1, [], { runCell: okRun, validate })
    // When the agent adds the write and asks to run it
    const gated = await dispatchTool(
      "add_cell",
      { buffer_id: 1, sql: "INSERT INTO t VALUES (1)", run: true },
      makeClient(),
      noopStatus,
      { grantSchemaAccess: true, read: true, write: true },
      validate,
    )
    // Then the runner is handed the auto-run gate and skips the write
    expect(gate.runCell).toHaveBeenCalledWith(
      expect.any(String),
      undefined,
      "INSERT INTO t VALUES (1)",
      { kind: "autoRun" },
    )
    expect(JSON.parse(gated.content)).toMatchObject({
      ran: false,
      skipped: true,
    })
  })
})

describe("dispatchTool — apply_notebook_state auto-run", () => {
  const dqlValidate = vi.fn().mockResolvedValue({
    query: "SELECT 1",
    columns: [{ name: "c1", type: "LONG" }],
    timestamp: -1,
  })

  it("runs new cells with mode='run' (explicit) after apply", async () => {
    // Given an empty notebook
    const { runCell } = mountLive(1, [], { runCell: okRun })
    // When the apply adds an explicit run-mode cell
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [{ id: null, value: "SELECT 1", mode: "run" }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the cell auto-runs and its outcome is reported
    expect(res.is_error).toBeFalsy()
    expect(runCell).toHaveBeenCalledWith(
      expect.any(String),
      undefined,
      expect.any(String),
      { kind: "autoRun" },
    )
    const parsed = JSON.parse(res.content) as {
      runs: Array<{ success: boolean; queryCount?: number; results?: string[] }>
    }
    expect(parsed.runs).toHaveLength(1)
    expect(parsed.runs[0]).toMatchObject({
      success: true,
      queryCount: 1,
      results: ["success"],
    })
  })

  it("defaults omitted mode to 'run' for new cells and runs them", async () => {
    // Given an empty notebook
    const { runCell } = mountLive(1, [], { runCell: okRun })
    // When the apply adds a cell without a mode
    await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [{ id: null, value: "SELECT 1" }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the cell auto-runs
    expect(runCell).toHaveBeenCalledWith(
      expect.any(String),
      undefined,
      expect.any(String),
      { kind: "autoRun" },
    )
  })

  it.each(["run", "draw"] as const)(
    "rejects mode='%s' with authoritative view='editor' before mutating",
    async (mode) => {
      // Given a run cell holding a result
      const originalResult = {
        results: [] as SingleQueryResult[],
        activeResultIndex: 0,
        timestamp: 1,
      }
      const { state, runCell } = mountLive(1, [
        cell("cell-1", "SELECT 1", {
          result: originalResult,
          lastRunStatus: "success",
          paneView: "result",
        }),
      ])

      // When the apply pairs an explicit mode with view='editor'
      const res = await dispatchTool(
        "apply_notebook_state",
        {
          buffer_id: 1,
          layout_mode: null,
          maximized_cell_id: null,
          cells: [
            {
              id: "cell-1",
              preserve_value: true,
              mode,
              view: "editor",
            },
          ],
        },
        makeClient(),
        noopStatus,
        ALL_GRANTED,
        dqlValidator,
      )

      // Then the request is rejected and nothing changes or runs
      expect(res.is_error).toBe(true)
      expect(JSON.parse(res.content)).toMatchObject({
        error_code: "validation",
      })
      expect(res.content).toMatch(/view.*editor.*explicit mode/)
      expect(cellById(state, "cell-1")).toMatchObject({
        result: originalResult,
        lastRunStatus: "success",
        paneView: "result",
      })
      expect(runCell).not.toHaveBeenCalled()
    },
  )

  it("lets authoritative view='editor' clear a preserved draw mode without chart config", async () => {
    // Given a draw cell with a result and a chart config
    const { state, runCell } = mountLive(
      1,
      [
        cell("cell-1", "SELECT 1", {
          mode: "draw",
          result: {
            results: [],
            activeResultIndex: 0,
            timestamp: 1,
          },
          lastRunStatus: "success",
          paneView: "result",
          chartConfig: {
            xColumn: "ts",
            queries: [{ type: "line", yColumns: ["value"] }],
          },
        }),
      ],
      { runCell: okRun },
    )

    // When the apply preserves it with view='editor' and no mode
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [
          {
            id: "cell-1",
            preserve_value: true,
            mode: null,
            view: "editor",
          },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the cell returns to run mode with its result and chart cleared
    expect(res.is_error).toBeFalsy()
    expect(JSON.parse(res.content)).toMatchObject({
      results_cleared: ["cell-1"],
      runs: [],
    })
    expect(cellById(state, "cell-1")?.mode).toBeUndefined()
    expect(cellById(state, "cell-1")?.result).toBeUndefined()
    expect(cellById(state, "cell-1")?.lastRunStatus).toBeUndefined()
    expect(cellById(state, "cell-1")?.chartConfig).toBeUndefined()
    expect(runCell).not.toHaveBeenCalled()
  })

  it("does not re-run a run-mode SQL cell whose view='editor' discarded its result", async () => {
    // Given a run-mode SQL cell that already holds a result
    const { state, runCell } = mountLive(
      1,
      [
        cell("cell-1", "SELECT 1", {
          result: { results: [], activeResultIndex: 0, timestamp: 1 },
          lastRunStatus: "success",
          paneView: "result",
        }),
      ],
      { runCell: okRun },
    )

    // When the apply preserves it with view='editor' and no mode
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [{ id: "cell-1", preserve_value: true, view: "editor" }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the discarded result is reported and the SQL is not run again
    expect(res.is_error).toBeFalsy()
    expect(JSON.parse(res.content)).toMatchObject({
      results_cleared: ["cell-1"],
      runs: [],
    })
    expect(cellById(state, "cell-1")?.result).toBeUndefined()
    expect(runCell).not.toHaveBeenCalled()
  })

  it("skips cells whose resolved mode is 'draw'", async () => {
    // Given an empty notebook
    const { runCell } = mountLive(1, [], { runCell: okRun })
    // When the apply adds a draw cell
    await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [
          {
            id: null,
            value: "SELECT 1",
            mode: "draw",
            chart_config: { type: "line", x_column: "ts", y_columns: ["c1"] },
          },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then nothing auto-runs
    expect(runCell).not.toHaveBeenCalled()
  })

  it("does not auto-run a preserved draw cell whose mode comes from the notebook", async () => {
    // Given an existing draw-mode chart cell
    const { state, runCell } = mountLive(
      1,
      [
        cell("chart-1", "SELECT 1", {
          mode: "draw",
          chartConfig: {
            xColumn: "ts",
            queries: [{ type: "line", yColumns: ["c1"] }],
          },
        }),
      ],
      { runCell: okRun },
    )
    // When the agent preserves it without restating its mode and re-sends the chart PUT
    const result = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [
          {
            id: "chart-1",
            preserve_value: true,
            chart_config: {
              x_column: "ts",
              queries: [{ type: "line", y_columns: ["c1"] }],
            },
          },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidate,
    )
    // Then the chart remains in draw mode and is never re-run as SQL
    expect(result.is_error).toBeFalsy()
    expect(cellById(state, "chart-1")?.mode).toBe("draw")
    expect(runCell).not.toHaveBeenCalled()
  })

  it("gates a draw cell's replacement SQL as DQL-only via its existing mode", async () => {
    // Given an existing draw-mode cell and a validator classifying the new SQL as a write
    const validateSql = vi.fn(() => Promise.resolve({ queryType: "insert" }))
    mountLive(1, [cell("chart-1", "SELECT 1", { mode: "draw" })])
    // When the agent writes non-DQL into the chart cell without restating its mode
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [{ id: "chart-1", value: "INSERT INTO t VALUES (1)" }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      validateSql,
    )
    // Then the draw invariant denies the whole apply before anything commits
    expect(res.is_error).toBe(true)
  })

  it("skips cells with empty SQL", async () => {
    // Given an empty notebook
    const { runCell } = mountLive(1, [], { runCell: okRun })
    // When the apply adds a blank run cell
    await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [{ id: null, value: "   ", mode: "run" }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then nothing auto-runs
    expect(runCell).not.toHaveBeenCalled()
  })

  it("skips DDL/DML run cells regardless of the write permission", async () => {
    const validate = vi.fn().mockResolvedValue({ queryType: "DROP TABLE" })
    const { runCell } = mountLive(1, [], { runCell: okRun, validate })
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [{ id: null, value: "DROP TABLE victim", mode: "run" }],
      },
      makeClient(),
      noopStatus,
      { grantSchemaAccess: true, read: true, write: false },
      validate,
    )
    expect(res.is_error).toBeFalsy()
    expect(runCell).toHaveBeenCalledWith(
      expect.any(String),
      undefined,
      "DROP TABLE victim",
      { kind: "autoRun" },
    )
    const parsed = JSON.parse(res.content) as {
      runs: Array<{
        cellId: string
        success: boolean
        skipped?: boolean
        note?: string
      }>
    }
    expect(parsed.runs).toHaveLength(1)
    expect(parsed.runs[0]).toMatchObject({ success: true, skipped: true })
    expect(parsed.runs[0].note).toMatch(/run_cell/)
  })

  it("skips DDL/DML cells regardless of run history (writes never auto-run)", async () => {
    // Given an existing write cell
    const validate = vi.fn().mockResolvedValue({ queryType: "INSERT" })
    const { runCell } = mountLive(
      1,
      [cell("ins-1", "INSERT INTO t VALUES (1)")],
      { runCell: okRun, validate },
    )
    // When the apply restates it
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [{ id: "ins-1", value: "INSERT INTO t VALUES (1)" }],
      },
      makeClient(),
      noopStatus,
      { grantSchemaAccess: true, read: true, write: true },
      validate,
    )
    // Then the runner's auto-run gate skips it
    expect(res.is_error).toBeFalsy()
    expect(runCell).toHaveBeenCalledWith(
      "ins-1",
      undefined,
      "INSERT INTO t VALUES (1)",
      { kind: "autoRun" },
    )
    const parsed = JSON.parse(res.content) as {
      runs: Array<{
        cellId: string
        success: boolean
        skipped?: boolean
        note?: string
      }>
    }
    expect(parsed.runs).toHaveLength(1)
    expect(parsed.runs[0]).toMatchObject({
      cellId: "ins-1",
      success: true,
      skipped: true,
    })
    expect(parsed.runs[0].note).toMatch(/run_cell/)
  })

  it("skips DDL/DML cells that never ran before (only run_cell executes writes)", async () => {
    // Given an existing write cell
    const validate = vi.fn().mockResolvedValue({ queryType: "INSERT" })
    const { runCell } = mountLive(
      1,
      [cell("ins-1", "INSERT INTO t VALUES (1)")],
      { runCell: okRun, validate },
    )
    // When the apply restates it and adds a second write
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [
          { id: "ins-1", value: "INSERT INTO t VALUES (1)" },
          { id: null, value: "INSERT INTO t VALUES (2)", mode: "run" },
        ],
      },
      makeClient(),
      noopStatus,
      { grantSchemaAccess: true, read: true, write: true },
      validate,
    )
    // Then both go through the auto-run gate and are skipped
    const gates = vi.mocked(runCell).mock.calls.map((call) => call[3])
    expect(gates).toEqual([{ kind: "autoRun" }, { kind: "autoRun" }])
    const parsed = JSON.parse(res.content) as {
      runs: Array<{
        cellId: string
        success: boolean
        skipped?: boolean
        note?: string
      }>
    }
    expect(parsed.runs).toHaveLength(2)
    for (const run of parsed.runs) {
      expect(run).toMatchObject({ success: true, skipped: true })
      expect(run.note).toMatch(/run_cell/)
    }
  })

  it("re-runs DQL cells that ran before (only writes are history-gated)", async () => {
    // Given an existing SELECT cell
    const { runCell } = mountLive(1, [cell("sel-1", "SELECT 1")], {
      runCell: okRun,
    })
    // When the apply restates it
    await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [{ id: "sel-1", value: "SELECT 1" }],
      },
      makeClient(),
      noopStatus,
      { grantSchemaAccess: true, read: true, write: true },
      dqlValidate,
    )
    // Then it auto-runs again
    expect(runCell).toHaveBeenCalledWith("sel-1", undefined, "SELECT 1", {
      kind: "autoRun",
    })
  })

  it("preserves existing mode when omitted (draw stays draw, run stays implicit)", async () => {
    // Given a run cell and a draw cell
    const { state, runCell } = mountLive(
      1,
      [cell("run-id", "old"), cell("draw-id", "old", { mode: "draw" })],
      { runCell: okRun },
    )
    // When the apply rewrites both without a mode
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [
          { id: "run-id", value: "SELECT 1" },
          {
            id: "draw-id",
            value: "SELECT 2",
            chart_config: {
              x_column: "ts",
              queries: [{ type: "line", y_columns: ["c1"] }],
            },
          },
        ],
      },
      makeClient(),
      noopStatus,
      { grantSchemaAccess: true, read: true, write: true },
      dqlValidate,
    )
    // Then only the run cell auto-runs and both keep their mode
    expect(res.is_error).toBeFalsy()
    expect(runCell).toHaveBeenCalledTimes(1)
    expect(runCell).toHaveBeenCalledWith("run-id", undefined, "SELECT 1", {
      kind: "autoRun",
    })
    expect(cellById(state, "run-id")?.mode).toBeUndefined()
    expect(cellById(state, "draw-id")?.mode).toBe("draw")
  })

  it("dispatches run-mode cells in parallel — total wallclock equals slowest cell, not the sum", async () => {
    // Given a runner that resolves each cell on demand
    const order: string[] = []
    const finish: Record<string, () => void> = {}
    mountLive(1, [], {
      runCell: (cellId: string) =>
        new Promise<RunCellSummary>((resolve) => {
          order.push(cellId)
          finish[cellId] = () =>
            resolve({ success: true, queryCount: 1, results: ["success"] })
        }),
    })
    // When the apply adds three run-mode cells
    const pending = dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [
          { id: null, value: "SELECT 1", mode: "run" },
          { id: null, value: "SELECT 2", mode: "run" },
          { id: null, value: "SELECT 3", mode: "run" },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Flush microtasks so dispatchTool resumes past the apply and fires every
    // runCell concurrently.
    // Then all three are in flight at once
    await vi.waitFor(() => expect(order).toHaveLength(3))
    // When they finish out of order
    // Finish out of submission order — only possible if all three are in
    // flight simultaneously.
    finish[order[2]]()
    finish[order[0]]()
    finish[order[1]]()
    // Then the runs are reported in submission order
    const res = await pending
    const parsed = JSON.parse(res.content) as {
      runs: Array<{ cellId: string; success: boolean }>
    }
    // Order in `runs` matches request/submission order, not finish order.
    expect(parsed.runs.map((r) => r.cellId)).toEqual(order)
  })

  it("reports per-cell runCell failure in the runs array with per-query results", async () => {
    // Given a runner that reports mixed per-query outcomes
    mountLive(1, [], {
      runCell: () =>
        Promise.resolve({
          success: false,
          queryCount: 3,
          results: ["success", "ERROR: boom", "cancelled"],
        }),
    })
    // When the apply adds a run-mode cell
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [
          { id: null, value: "SELECT 1; SELECT bad; SELECT 2", mode: "run" },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the runs entry carries every query status
    const parsed = JSON.parse(res.content) as {
      runs: Array<{ success: boolean; queryCount?: number; results?: string[] }>
    }
    expect(parsed.runs).toHaveLength(1)
    expect(parsed.runs[0]).toMatchObject({
      success: false,
      queryCount: 3,
      results: ["success", "ERROR: boom", "cancelled"],
    })
  })
})

// The built-in assistant and an MCP client are offered different tools, and an
// answer that names one its reader lacks sends it into a dead end.
describe("a refused write, told to who called", () => {
  const CELL = { buffer_id: 1, cell_id: "c" }
  // One call of every tool that writes to a notebook.
  const writes: Record<string, object> = {
    add_cell: { buffer_id: 1, sql: "SELECT 2" },
    apply_notebook_state: {
      buffer_id: 1,
      cells: [{ id: "c", value: "SELECT 2" }],
    },
    delete_cell: CELL,
    duplicate_cell: CELL,
    duplicate_notebook: { buffer_id: 1 },
    move_cell_down: CELL,
    move_cell_up: { ...CELL, cell_id: "d" },
    run_cell: CELL,
    set_cell_autorefresh: { ...CELL, value: "5s" },
    set_cell_chart_config: { ...CELL, horizontal: true },
    set_cell_custom_chart: { ...CELL, option_json: null },
    set_cell_dimensions: { ...CELL, editor_height: 150, result_height: 300 },
    set_cell_formats: { ...CELL, formats: [] },
    set_cell_highlight_config: { ...CELL, highlight_config: null },
    set_cell_interactions: { ...CELL, click: null },
    set_cell_layout: { ...CELL, x: 0, y: 0, w: 6 },
    set_cell_maximized: CELL,
    set_cell_mode: { ...CELL, mode: "draw" },
    set_cell_name: { ...CELL, name: "Prices" },
    set_cell_time_range: { ...CELL, time_shift: "-1d" },
    set_cell_visual: { ...CELL, visual: null },
    set_layout_mode: { buffer_id: 1, mode: "grid" },
    set_notebook_autorefresh: { buffer_id: 1, value: "5s" },
    set_notebook_chart_sync: { buffer_id: 1, crosshair: "tooltip", zoom: true },
    set_notebook_mode: { buffer_id: 1, mode: "preview" },
    update_cell: { ...CELL, value: "SELECT 2" },
  }
  // These change no cell or setting through the notebook.
  const STORE_NOTHING = ["duplicate_notebook", "run_cell"]

  type Call = (
    tool: string,
    input: object,
    notebookFreshness: NotebookFreshness,
  ) => Promise<{ refused: boolean; text: string }>
  const assistant: Call = async (tool, input, notebookFreshness) => {
    const { content, is_error } = await dispatchTool(
      tool,
      input,
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness },
    )
    return { refused: is_error === true, text: content }
  }
  const mcpClient: Call = async (tool, input, freshness) => {
    const { content, isError } = await dispatchMCPTool(
      {
        v: EXPECTED_MCP_VERSION,
        type: "tool_call",
        requestId: tool,
        name: tool,
        arguments: input as Record<string, unknown>,
        deadlineMs: 15_000,
      },
      {
        modelToolsClient: makeClient(),
        freshness,
        metaToolContext: {
          getActiveBufferId: () => 1,
          getWorkspace: () => null,
          getDigest: () => null,
        },
        permissions: { get: () => ALL_GRANTED, consumeDirty: () => false },
        validateSql: dqlValidator,
      },
    )
    return { refused: isError === true, text: textOf(content[0]) ?? "" }
  }
  const callers = [
    { caller: "the assistant", call: assistant, tools: aiTools },
    { caller: "an MCP client", call: mcpClient, tools: mcpTools },
  ]
  const known = [...new Set([...aiTools, ...mcpTools].map(({ name }) => name))]

  type Moment = {
    moment: string
    hooks?: Parameters<typeof mountLive>[2]
    before?: () => void
    // The tools it refuses, unless that is up to what each of them reads.
    refuses?: (tool: string) => boolean
  }
  const moments: Moment[] = [
    {
      moment: "the user edits before the call",
      before: () => signalUserEdit(1),
      refuses: () => true,
    },
    {
      moment: "the user edits as the call reads the notebook",
      hooks: { onRead: () => signalUserEdit(1) },
    },
    {
      moment: "the user edits as the call is stored",
      hooks: {
        onStore: () => {
          throw new NotebookStateChangedError()
        },
      },
      refuses: (tool) => !STORE_NOTHING.includes(tool),
    },
  ]

  it.each(
    callers.flatMap((caller) =>
      moments.map((moment) => ({ ...caller, ...moment })),
    ),
  )(
    "$moment: $caller hears only of tools it has",
    async ({ call, tools, hooks, before, refuses }) => {
      const offered = tools.map(({ name }) => name)
      const writing = offered.filter(requiresFreshNotebookRead)
      expect(Object.keys(writes)).toEqual([...writing].sort())
      const refused: string[] = []
      const wrong: string[] = []
      for (const tool of writing) {
        // Given a notebook the caller has read
        mountLive(1, [cell("c"), cell("d")], hooks)
        const freshness = createNotebookFreshness([[1, getBufferActionSeq(1)]])
        before?.()

        // When it writes
        const answer = await call(tool, writes[tool], freshness)

        // Then a refusal says what to read again, with a tool that it has
        if (answer.refused) refused.push(tool)
        const named = known.filter((name) =>
          new RegExp(`\\b${name}\\b(?! if you have it)`).test(answer.text),
        )
        for (const name of named)
          if (!offered.includes(name)) wrong.push(`${tool} names ${name}`)
        if (answer.refused && !/Call get_\w+/.test(answer.text))
          wrong.push(`${tool}: ${answer.text}`)
      }
      expect(wrong).toEqual([])
      expect(refused).not.toEqual([])
      if (refuses) expect(refused).toEqual(writing.filter(refuses))
    },
  )
})

describe("dispatchTool — NotebookToolError envelope", () => {
  it("archived → { error_code: 'archived', hint, message }", async () => {
    // Given a runner that throws archived
    mountLive(1, [cell("c")], {
      runCell: () =>
        Promise.reject(
          new NotebookToolError("archived", 'Notebook "x" is archived.'),
        ),
    })
    // When the agent runs the cell
    const res = await dispatchTool(
      "run_cell",
      { buffer_id: 1, cell_id: "c" },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the typed envelope carries the code and a hint
    expect(res.is_error).toBe(true)
    const parsed = JSON.parse(res.content) as Record<string, unknown>
    expect(parsed.error_code).toBe("archived")
    expect(parsed.hint).toBe(CLOSED_TAB_HINT)
  })

  it("deleted → error_code 'deleted'", async () => {
    // Given a runner that throws deleted
    mountLive(1, [cell("c")], {
      runCell: () => Promise.reject(new NotebookToolError("deleted", "gone")),
    })
    // When the agent runs the cell
    const res = await dispatchTool(
      "run_cell",
      { buffer_id: 1, cell_id: "c" },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the envelope carries the deleted code
    expect(res.is_error).toBe(true)
    expect(
      (JSON.parse(res.content) as Record<string, unknown>).error_code,
    ).toBe("deleted")
  })

  it("unknown_cell → error_code 'unknown_cell' with resync hint", async () => {
    // Deleting a cell that doesn't exist throws unknown_cell from the transition.
    // Given a notebook without the target cell
    mountLive(1, [cell("keep")])
    // When the agent deletes it
    const res = await dispatchTool(
      "delete_cell",
      { buffer_id: 1, cell_id: "abc123" },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the envelope carries unknown_cell and a resync hint
    expect(res.is_error).toBe(true)
    const parsed = JSON.parse(res.content) as Record<string, unknown>
    expect(parsed.error_code).toBe("unknown_cell")
    expect(parsed.hint).toMatch(/list_cells/)
  })
})

describe("dispatchTool — non-NotebookToolError falls through to default handler", () => {
  it("is captured as a generic tool execution error", async () => {
    // Given a runner that throws a plain error
    mountLive(1, [cell("c")], {
      runCell: () => Promise.reject(new Error("network boom")),
    })
    // When the agent runs the cell
    const res = await dispatchTool(
      "run_cell",
      { buffer_id: 1, cell_id: "c" },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the default handler reports the message
    expect(res.is_error).toBe(true)
    expect(res.content).toMatch(/network boom/)
  })
})

describe("dispatchTool — run_query replay guard (sqlWriteExecuted)", () => {
  const runQuery = async (
    sql: string,
    rawType: "dql" | "dml" | "ddl",
  ): Promise<ToolExecutionContext> => {
    const client = makeClient({
      runQueryRaw: vi.fn(() =>
        rawType === "dql"
          ? Promise.resolve({
              type: "dql" as const,
              columns: [],
              dataset: [],
              count: 0,
            })
          : Promise.resolve({ type: rawType }),
      ),
    })
    const toolContext: ToolExecutionContext = {}
    await dispatchTool(
      "run_query",
      { sql },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      toolContext,
    )
    return toolContext
  }

  it("flags sqlWriteExecuted when a DML statement executes", async () => {
    const ctx = await runQuery("INSERT INTO t VALUES (1)", "dml")
    expect(ctx.sqlWriteExecuted).toBe(true)
  })

  it("flags sqlWriteExecuted when a DDL statement executes", async () => {
    const ctx = await runQuery("DROP TABLE t", "ddl")
    expect(ctx.sqlWriteExecuted).toBe(true)
  })

  it("does not flag sqlWriteExecuted for a read-only (DQL) query", async () => {
    const ctx = await runQuery("SELECT 1", "dql")
    expect(ctx.sqlWriteExecuted).toBeUndefined()
  })
})

// Data-leak regression — guards the no-data-fields invariant when notebook
// tools are routed through the MCP path (browser ← bridge ← agent). The
// MCP adapter (`dispatchMCPTool`) wraps `dispatchTool`'s output verbatim, so
// the invariant is structural; this test locks it in case anyone ever
// inlines a richer payload there.
describe("dispatchMCPTool — data-leak invariant", () => {
  const callOf = (name: string, args: Record<string, unknown> = {}) => ({
    v: EXPECTED_MCP_VERSION,
    type: "tool_call" as const,
    requestId: "r-" + name,
    name,
    arguments: args,
    deadlineMs: 60_000,
  })

  const ctxFor = (client: ModelToolsClient) => ({
    modelToolsClient: client,
    // Always fresh: the recorded read seq tracks the live seq for every buffer.
    freshness: {
      getReadSeq: (bufferId: number) => getBufferActionSeq(bufferId),
      recordRead: () => undefined,
      assertFresh: () => "fresh" as const,
      generation: () => 0,
      reset: () => undefined,
    },
    permissions: { get: () => ALL_GRANTED, consumeDirty: () => false },
    validateSql: dqlValidator,
    metaToolContext: {
      getActiveBufferId: () => 1,
      getWorkspace: () => null,
      getDigest: () => null,
      runQuery: null,
    },
  })

  it("run_cell happy-path response carries no data field keys", async () => {
    mountLive(1, [cell("c")], { runCell: okRun })
    const result = await dispatchMCPTool(
      callOf("run_cell", { buffer_id: 1, cell_id: "c" }),
      ctxFor(makeClient()),
    )
    const wireText = JSON.stringify(result)
    expect(wireText).not.toMatch(/columns|dataset|count|rows/)
  })

  it("run_cell error-path response carries no data field keys", async () => {
    mountLive(1, [cell("c")], {
      runCell: () =>
        Promise.resolve({
          success: false,
          queryCount: 1,
          results: ["ERROR: syntax near (1)"],
        }),
    })
    const result = await dispatchMCPTool(
      callOf("run_cell", { buffer_id: 1, cell_id: "c" }),
      ctxFor(makeClient()),
    )
    const wireText = JSON.stringify(result)
    expect(wireText).toMatch(/syntax/)
    expect(wireText).not.toMatch(/columns|dataset|count|rows/)
  })

  it("add_cell with run:true similarly never leaks data fields", async () => {
    mountLive(1, [], { runCell: okRun })
    const result = await dispatchMCPTool(
      callOf("add_cell", { buffer_id: 1, sql: "select 1", run: true }),
      ctxFor(makeClient()),
    )
    expect(JSON.stringify(result)).not.toMatch(/columns|dataset|count|rows/)
  })
})

describe("dispatchTool — get_cell content cap switch", () => {
  const bigValue = "x".repeat(5000)

  it("returns the full value when get_full_content: true", async () => {
    // Given a cell over the content cap
    mountLive(1, [cell("c", bigValue)])
    // When the agent asks for the full content
    const res = await dispatchTool(
      "get_cell",
      { buffer_id: 1, cell_id: "c", get_full_content: true },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the whole value comes back untruncated
    const parsed = JSON.parse(res.content) as {
      value: string
      truncated?: boolean
    }
    expect(parsed.value).toBe(bigValue)
    expect(parsed.truncated).toBeUndefined()
  })

  it("applies the cap when get_full_content is omitted or null", async () => {
    // Given a cell over the content cap
    mountLive(1, [cell("c", bigValue)])
    for (const input of [
      { buffer_id: 1, cell_id: "c" },
      { buffer_id: 1, cell_id: "c", get_full_content: null },
    ]) {
      // When the agent reads it without the switch
      const res = await dispatchTool(
        "get_cell",
        input,
        makeClient(),
        noopStatus,
        ALL_GRANTED,
        dqlValidator,
      )
      // Then the value is capped and flagged
      const parsed = JSON.parse(res.content) as {
        value: string
        truncated?: boolean
        full_length?: number
      }
      expect(parsed.value).toHaveLength(4096)
      expect(parsed.truncated).toBe(true)
      expect(parsed.full_length).toBe(5000)
    }
  })

  it("reports passive result view only while its snapshot key exists", async () => {
    // Given a passive notebook whose cell ran but holds no snapshot
    unregisterController(1)
    await db.buffers.update(1, {
      notebookViewState: {
        cells: [
          cell("c", "SELECT 1", {
            lastRunStatus: "success",
            paneView: "result",
          }),
        ],
      },
    })

    const readView = async () => {
      const response = await dispatchTool(
        "get_cell",
        { buffer_id: 1, cell_id: "c" },
        makeClient(),
        noopStatus,
        ALL_GRANTED,
        dqlValidator,
      )
      return (JSON.parse(response.content) as { view: string }).view
    }

    // When the agent reads the cell before and after its snapshot is saved
    const withoutSnapshot = await readView()
    await saveCellSnapshot({
      bufferId: 1,
      cellId: "c",
      results: [],
      savedAt: 1,
    })
    const withSnapshot = await readView()

    // Then the view follows the snapshot key
    expect(withoutSnapshot).toBe("editor")
    expect(withSnapshot).toBe("result")
  })

  it("uses missing snapshot status for passive layout and dimension mutations", async () => {
    // Given a passive notebook whose cell ran but holds no snapshot
    unregisterController(1)
    const persistedCell = cell("c", "SELECT 1", {
      lastRunStatus: "success",
      paneView: "result",
    })
    await db.buffers.update(1, {
      notebookViewState: {
        cells: [persistedCell],
        settings: {
          layoutMode: "grid",
          layout: [{ i: "c", x: 0, y: 0, w: 6, h: 99 }],
        },
      },
    })

    // When the agent moves the cell
    const layout = await dispatchTool(
      "set_cell_layout",
      { buffer_id: 1, cell_id: "c", x: 0, y: 0, w: 4 },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the view reads editor and the row height follows the missing status
    expect(JSON.parse(layout.content)).toEqual({
      grid: { x: 0, y: 0, w: 4 },
      view: "editor",
      mode: null,
    })
    expect(
      (await db.buffers.get(1))?.notebookViewState?.settings?.layout?.[0],
    ).toEqual({
      i: "c",
      x: 0,
      y: 0,
      w: 4,
      h: computeAgentCellGridH(persistedCell, false),
    })

    // When the agent sets its dimensions
    const dimensions = await dispatchTool(
      "set_cell_dimensions",
      {
        buffer_id: 1,
        cell_id: "c",
        editor_height: null,
        result_height: null,
        view: null,
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the view still reads editor
    expect(JSON.parse(dimensions.content)).toEqual({
      view: "editor",
      mode: null,
    })
  })
})

describe("dispatchTool — apply_notebook_state dimensions", () => {
  it("rejects a malformed editor_height string at runtime", async () => {
    // Given a notebook with one cell
    const { state } = mountLive(1, [cell("a", "SELECT 1")])
    // When the apply carries a malformed editor height
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [{ id: "a", value: "SELECT 1", editor_height: "bogus" }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the tool errors with what the cell's editor_height accepts, and the
    // cell is untouched
    expect(res.is_error).toBe(true)
    expect(JSON.parse(res.content)).toMatchObject({
      error_code: "validation",
      message:
        'VALIDATION_ERROR: cells[0].editor_height must be a number from 56 to 2400 or one of "auto" or null; got "bogus".',
    })
    expect(cellById(state, "a")?.topHeight).toBeUndefined()
  })
})

describe("dispatchTool — apply_notebook_state preserve_value", () => {
  it("rejects a cell providing both value and preserve_value", async () => {
    // Given a cell entry with both value and preserve_value
    const client = makeClient()
    // When the agent applies it
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [{ id: "a", value: "SELECT 1", preserve_value: true }],
      },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then it is rejected
    expect(res.is_error).toBe(true)
    expect(res.content).toMatch(/exactly one/)
  })

  it("rejects a cell providing neither value nor preserve_value", async () => {
    // Given a cell entry with neither value nor preserve_value
    const client = makeClient()
    // When the agent applies it
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [{ id: "a" }],
      },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then it is rejected
    expect(res.is_error).toBe(true)
    expect(res.content).toMatch(/has no value/)
  })

  it("rejects preserve_value without an existing cell id", async () => {
    // Given a preserve_value entry without an id
    const client = makeClient()
    // When the agent applies it
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [{ preserve_value: true }],
      },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then it is rejected
    expect(res.is_error).toBe(true)
    expect(res.content).toMatch(/without an existing cell id/)
  })

  it("preserves a cell's existing value with preserve_value:true", async () => {
    // Given a cell with a value
    const { state } = mountLive(1, [cell("a", "keepme")])
    // When the apply preserves it
    await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [{ id: "a", preserve_value: true }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then the value is unchanged
    expect(cellById(state, "a")?.value).toBe("keepme")
  })

  it("auto-run skips a preserved write cell, gating on its live SQL", async () => {
    // Given an existing write cell
    const validate = vi.fn().mockResolvedValue({ queryType: "INSERT" })
    const { runCell } = mountLive(
      1,
      [cell("ins-1", "INSERT INTO t VALUES (1)")],
      { runCell: okRun, validate },
    )
    // When the apply preserves it
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [{ id: "ins-1", preserve_value: true }],
      },
      makeClient(),
      noopStatus,
      { grantSchemaAccess: true, read: true, write: true },
      validate,
    )
    // Then the runner gates its live SQL and skips it
    expect(res.is_error).toBeFalsy()
    expect(runCell).toHaveBeenCalledWith(
      "ins-1",
      undefined,
      "INSERT INTO t VALUES (1)",
      { kind: "autoRun" },
    )
    const parsed = JSON.parse(res.content) as {
      runs: Array<{ cellId: string; skipped?: boolean }>
    }
    expect(parsed.runs[0]).toMatchObject({ cellId: "ins-1", skipped: true })
  })

  it("auto-run executes a preserved DQL cell with its live SQL", async () => {
    // Given an existing SELECT cell
    const { runCell } = mountLive(1, [cell("sel-1", "SELECT 1")], {
      runCell: okRun,
    })
    // When the apply preserves it
    await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        cells: [{ id: "sel-1", preserve_value: true }],
      },
      makeClient(),
      noopStatus,
      { grantSchemaAccess: true, read: true, write: true },
      vi.fn().mockResolvedValue({
        query: "SELECT 1",
        columns: [{ name: "1", type: "INT" }],
        timestamp: -1,
      }),
    )
    // Then it auto-runs with its live SQL
    expect(runCell).toHaveBeenCalledWith("sel-1", undefined, "SELECT 1", {
      kind: "autoRun",
    })
  })
})

describe("dispatchTool — query-list variable values", () => {
  const pairList = {
    name: "pair",
    kind: "list",
    source: {
      type: "query",
      query: "SELECT DISTINCT symbol FROM fx_trades",
    },
    sort: "none",
    multi: true,
    includeAll: true,
    all: { mode: "list" },
    selected: "all",
  } satisfies NotebookVariable
  it("apply_notebook_state refuses a selection sent as plain text, and keeps the saved one", async () => {
    // Given a list with one value picked
    const saved = {
      ...pairList,
      selected: [{ value: "'EURUSD'", label: "EURUSD" }],
    } satisfies NotebookVariable
    const { state } = mountLive(1, [cell("c", "SELECT @pair")], {
      settings: { variables: [saved] },
    })

    // When an agent picks another as text, not as an option
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        variables: [{ name: "pair", selected: "'GBPUSD'" }],
        cells: [{ id: "c", preserve_value: true }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then it is told how to send it, and the list is not set to All
    expect(res.is_error).toBe(true)
    expect(res.content).toContain("selected")
    expect(state.parts.settings.variables).toEqual([saved])
  })

  it("apply_notebook_state keeps a variable named before the time range took its name, until there is one", async () => {
    // Given a notebook with such a variable, read by an agent
    const { state } = mountLive(1, [cell("c", "SELECT @timeFrom")], {
      settings: { variables: expressions({ timeFrom: "now()" }) },
    })
    const apply = (time_range: object | null) =>
      dispatchTool(
        "apply_notebook_state",
        {
          buffer_id: 1,
          time_range,
          variables: [{ name: "timeFrom", kind: "expression", value: null }],
          cells: [{ id: "c", preserve_value: true }],
        },
        makeClient(),
        noopStatus,
        ALL_GRANTED,
        dqlValidator,
      )

    // When the agent sends it back unchanged, then it stays
    expect((await apply(null)).is_error).toBeFalsy()
    expect(state.parts.settings.variables).toEqual(
      expressions({ timeFrom: "now()" }),
    )

    // And with a time range, which declares the name, it is refused
    const refused = await apply({ from: "now-1h", to: "now" })
    expect(refused.is_error).toBe(true)
    expect(refused.content).toContain("reserved for the notebook time range")
  })

  it("apply_notebook_state strips extra keys from settings.timeRange so get_notebook_state stays clean", async () => {
    // Given a mounted notebook and an apply call with an extra key on time_range
    const { state } = mountLive(1, [cell("c", "SELECT 1")])

    // When apply_notebook_state writes the time range and get_notebook_state reads it back
    const applied = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        time_range: { from: "now-1h", to: "now", extraField: "foo" },
        cells: [{ id: "c", preserve_value: true }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    const read = await dispatchTool(
      "get_notebook_state",
      { buffer_id: 1 },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then both committed settings and the tool snapshot keep only from and to
    expect(applied.is_error).toBeFalsy()
    expect(state.parts.settings.timeRange).toStrictEqual({
      from: "now-1h",
      to: "now",
    })
    const snapshot = JSON.parse(read.content) as {
      time_range?: Record<string, unknown>
    }
    expect(snapshot.time_range).toStrictEqual({ from: "now-1h", to: "now" })
  })

  it("apply_notebook_state reports a list whose query returns no rows on that list, not on its dependent", async () => {
    // Given a mounted notebook and a server where the list query returns no rows
    mountLive(1, [])
    registerNotebookAgentDeps({
      getQuest: () =>
        ({
          validateQuery: (query: string) =>
            Promise.resolve({ query, columns: [], timestamp: -1 }),
          queryRaw: () => ({
            queryId: "q",
            promise: Promise.resolve({
              type: "dql",
              columns: [{ name: "symbol", type: "SYMBOL" }],
              dataset: [],
              count: 0,
            }),
          }),
          abort: () => undefined,
        }) as unknown as Client,
    })

    // When the agent defines the list and a list that depends on it
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        variables: [
          { ...pairList, name: "sym" },
          {
            ...pairList,
            name: "ecn",
            source: {
              type: "query",
              query: "SELECT DISTINCT ecn FROM fx_trades WHERE symbol IN @sym",
            },
          },
        ],
        cells: [{ value: "SELECT 1" }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the empty list carries the explanation and the dependent names it
    const parsed = JSON.parse(res.content) as {
      variable_values: VariableValuesEntry[]
    }
    expect(parsed.variable_values).toEqual([
      {
        name: "sym",
        count: 0,
        fetched_at: expect.any(Number) as number,
        error:
          "The query returned no values. Cells that use @sym fail until it has values.",
      },
      { name: "ecn", error: "Cannot validate because @sym failed." },
    ])
  })

  const answerListQueries = () => {
    const validateQuery = vi.fn((query: string) =>
      Promise.resolve({ query, columns: [], timestamp: -1 }),
    )
    const queryRaw = vi.fn((_sql: string) => ({
      queryId: "q",
      promise: Promise.resolve({
        type: "dql",
        columns: [{ name: "symbol", type: "SYMBOL" }],
        dataset: [["A"], ["B"], ["C"]],
        count: 3,
      }),
    }))
    registerNotebookAgentDeps({
      getQuest: () =>
        ({
          validateQuery,
          queryRaw,
          abort: () => undefined,
        }) as unknown as Client,
    })
    return { validateQuery, queryRaw }
  }

  it("apply_notebook_state reuses a picked list's options and refreshes its dependent", async () => {
    // Given two cached lists in a background notebook
    unregisterController(1)
    await seedNotebookBuffer(1, {
      cells: [cell("c", "Notes", { type: "markdown" })],
    })
    const { validateQuery, queryRaw } = answerListQueries()
    const query = "SELECT DISTINCT venue FROM fx_trades WHERE symbol IN @pair"
    const dependent = {
      ...pairList,
      name: "venue",
      source: { type: "query", query },
    }
    const apply = (selected: ListVariable["selected"]) =>
      dispatchTool(
        "apply_notebook_state",
        {
          buffer_id: 1,
          variables: [{ ...pairList, selected }, dependent],
          cells: [{ id: "c", preserve_value: true }],
        },
        makeClient(),
        noopStatus,
        ALL_GRANTED,
        dqlValidator,
      )
    expect((await apply("all")).is_error).toBeFalsy()
    validateQuery.mockClear()
    queryRaw.mockClear()

    // When only the selection changes
    const result = await apply([{ value: "'B'", label: "B" }])

    // Then only the dependent's source is validated and fetched
    expect(result.is_error, result.content).toBeFalsy()
    expect(validateQuery.mock.calls.map(([sql]) => sql)).toEqual([query])
    expect(queryRaw.mock.calls).toEqual([
      [query, expect.objectContaining({ variables: "@pair := 'B'" })],
    ])
  })

  it("apply_notebook_state fetches the values of the changed lists once and reports them", async () => {
    // Given a mounted notebook and a server that answers list queries
    mountLive(1, [])
    const { queryRaw } = answerListQueries()

    // When the agent defines a query list
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        layout_mode: null,
        maximized_cell_id: null,
        variables: [pairList],
        cells: [{ value: "SELECT 1" }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then preparation supplies the values without a second refresh after commit.
    expect(queryRaw).toHaveBeenCalledTimes(1)
    const parsed = JSON.parse(res.content) as {
      applied: unknown
      results_cleared: string[]
      variable_values: VariableValuesEntry[]
      runs: unknown[]
    }
    expect(parsed.variable_values).toMatchObject([{ name: "pair", count: 3 }])
    expect("fetched_at" in parsed.variable_values[0]).toBe(true)
    expect(Object.keys(parsed)).toEqual([
      "applied",
      "results_cleared",
      "variable_values",
      "runs",
    ])
  })

  it("apply_notebook_state reports the lists it could not fetch when the agent runtime is not ready", async () => {
    // Given a closed notebook, a list without stored values and no agent client
    unregisterController(1)
    await seedNotebookBuffer(1, {
      cells: [cell("c", "Notes", { type: "markdown" })],
      settings: { variables: [pairList] },
    })

    // When the agent applies a state that keeps the list
    const res = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        variables: null,
        cells: [{ id: "c", preserve_value: true }],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the agent learns the fetch could not run
    expect(res.is_error, res.content).toBeFalsy()
    const parsed = JSON.parse(res.content) as {
      variable_values: VariableValuesEntry[]
    }
    expect(parsed.variable_values).toEqual([
      { name: "pair", error: "Notebook agent runtime is not ready yet." },
    ])
  })

  it.each([
    { read: true, lists: [pairList] },
    { read: false, lists: [pairList] },
    { read: false, lists: [] },
  ])(
    "activate_notebook waits for the notebook's mount, and with Read for its values and reports them (read $read, $lists.length lists)",
    async ({ read, lists }) => {
      // Given a notebook, mostly with a list that keeps its values from before
      // a refresh that failed, which mounts after the tab switch
      const settings = {
        variables: [...lists, ...expressions({ a: "@nowhere" })],
      }
      const failed = [
        { name: "pair", error: "no such table" },
        { name: "a", error: "@nowhere is not declared above this variable." },
      ]
      unregisterController(1)
      await seedNotebookBuffer(1, { cells: [], settings })
      const client = makeClient()
      let nb: ReturnType<typeof mountLive> | undefined
      client.activateNotebook = () => {
        setTimeout(() => {
          nb = mountLive(1, [], {
            settings,
            variableValues: failed,
            readVariableValues: () => ({
              options: [{ value: "'EURUSD'", label: "EURUSD" }],
              fetchedAt: 1_700_000_000_000,
              stale: true,
              error: "no such table",
            }),
          })
        }, 20)
        return Promise.resolve(true)
      }

      // When the agent activates it
      const res = await dispatchTool(
        "activate_notebook",
        { buffer_id: 1 },
        client,
        noopStatus,
        { ...ALL_GRANTED, read },
        dqlValidator,
      )

      // Then it answers once the notebook is there, with the list as
      // get_notebook_state has it, and what else failed. Without Read it has
      // neither, and does not wait for them
      expect(nb).toBeDefined()
      expect(JSON.parse(res.content)).toEqual({
        activated: true,
        buffer_id: 1,
        ...(read && {
          variable_values: [
            {
              name: "pair",
              count: 1,
              fetched_at: 1_700_000_000_000,
              last_refresh_error: "no such table",
            },
            failed[1],
          ],
        }),
      })
      expect(nb?.waitForVariableOptions).toHaveBeenCalledTimes(read ? 1 : 0)
    },
  )
})

describe("dispatchTool — variables read back unchanged", () => {
  const locals: NotebookVariable[] = [
    {
      name: "from_ts",
      kind: "expression",
      description: "Window start",
      value: "dateadd('d', -7, now())",
    },
    { name: "venue", kind: "text", label: "Venue", value: "'LSE'" },
    {
      name: "pair",
      kind: "list",
      label: "Pair",
      source: {
        type: "query",
        query: "SELECT DISTINCT symbol, name FROM fx_trades",
        labelColumn: "name",
        regex: "^EUR",
      },
      sort: "alphaAsc",
      multi: true,
      includeAll: true,
      all: { mode: "custom", value: "'%'" },
      selected: [{ value: "'EURUSD'", label: "Euro" }],
    },
    {
      name: "side",
      kind: "list",
      source: { type: "custom", entries: "'buy' as Buy, 'sell' as Sell" },
      sort: "none",
      multi: false,
      includeAll: false,
      all: { mode: "list" },
      selected: [{ value: "'buy'", label: "Buy" }],
    },
  ]
  const globals: NotebookVariable[] = [
    withClickedValue(
      { name: "ticker", kind: "text", value: "'AAPL'", valueAuthored: true },
      "'MSFT'",
      [],
    ),
    { name: "g_limit", kind: "expression", value: "100" },
    {
      name: "g_venue",
      kind: "list",
      source: {
        type: "query",
        query: "SELECT DISTINCT venue FROM fx_trades",
      },
      sort: "none",
      multi: true,
      includeAll: true,
      all: { mode: "list" },
      selected: "all",
    },
  ]

  const readState = async () => {
    const res = await dispatchTool(
      "get_notebook_state",
      { buffer_id: 1 },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )
    expect(res.is_error).toBeUndefined()
    return JSON.parse(res.content) as {
      variables: unknown[]
      global_variables: unknown[]
    }
  }

  beforeEach(() => {
    registerNotebookAgentDeps({
      getQuest: () =>
        ({
          validateQuery: (query: string) =>
            Promise.resolve({ query, columns: [], timestamp: -1 }),
          queryRaw: () => ({
            queryId: "q",
            promise: Promise.resolve({
              type: "dql",
              columns: [
                { name: "symbol", type: "SYMBOL" },
                { name: "name", type: "STRING" },
              ],
              dataset: [["EURUSD", "Euro"]],
              count: 1,
            }),
          }),
          abort: () => undefined,
        }) as unknown as Client,
    })
  })

  it.each(
    Object.entries({ ai: aiTools, mcp: mcpTools }).flatMap(([surface, tools]) =>
      tools
        .filter(({ inputSchema }) => "variables" in inputSchema.properties)
        .map(({ name, inputSchema }) => ({
          surface,
          name,
          schema: inputSchema.properties.variables as AnySchema,
        })),
    ),
  )("$surface $name reuses lists and globals", async ({ schema }) => {
    // Given picked and All lists with both kinds of source and a clicked global
    const lists = [...locals, ...globals]
      .filter((v) => v.kind === "list")
      .map((v) => ({ ...v, name: `local_${v.name}` }))
    const authored = {
      ...lists[0],
      name: "preset",
      valueAuthored: true as const,
    }
    await replaceNotebookGlobals(globals)
    mountLive(1, [cell("a")], {
      settings: { variables: [...lists, authored] },
    })
    const validate = new Ajv({ strict: true, allowUnionTypes: true }).compile(
      schema,
    )

    // When the client copies the returned variables without edits
    const { variables, global_variables } = await readState()

    // Then the lists and globals fit the published write schema
    expect(validate(variables), JSON.stringify(validate.errors)).toBe(true)
    expect(validate(global_variables), JSON.stringify(validate.errors)).toBe(
      true,
    )
    expect(global_variables[0]).toMatchObject({
      name: "ticker",
      value: null,
      authored: null,
    })
    expect(variables).toMatchObject([
      ...lists.map(() => ({ authored: null })),
      { authored: true },
    ])
  })

  it("apply_notebook_state accepts the variables get_notebook_state returns", async () => {
    // Given a notebook with every variable kind and source, fully configured
    const nb = mountLive(1, [cell("a", "SELECT 1")], {
      settings: { variables: locals },
    })
    const { variables } = await readState()

    // When the agent sends the variables back exactly as it read them
    const input = {
      buffer_id: 1,
      layout_mode: null,
      auto_refresh_default: null,
      maximized_cell_id: null,
      time_range: null,
      variables,
      cells: [
        {
          id: "a",
          name: null,
          value: null,
          preserve_value: true,
          type: null,
          mode: null,
          auto_refresh: null,
          time_range: null,
          time_shift: null,
          editor_height: null,
          result_height: null,
          view: null,
          chart_config: null,
          grid: null,
          highlight_config: null,
          formats: null,
          interactions: null,
        },
      ],
      notebook_mode: null,
      chart_sync: null,
    }
    const violations = toolInputViolations("apply_notebook_state", input)
    const res = await dispatchTool(
      "apply_notebook_state",
      input,
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the tool schema accepts them and the stored variables are unchanged
    expect(violations).toEqual([])
    expect(res.is_error).toBeUndefined()
    expect(nb.state.parts.settings.variables).toEqual(locals)
  })

  // QuestDB refuses a statement that reads a variable it does not declare.
  const refuseUndeclared = (query: string) => {
    const declared = new Set<string>()
    for (const [, name, assigned] of query.matchAll(/@(\w+)(\s*:=)?/g)) {
      if (assigned) declared.add(name)
      else if (!declared.has(name))
        return Promise.resolve({
          query,
          position: 0,
          error: `undeclared variable @${name}`,
        })
    }
    return Promise.resolve({ query, columns: [], timestamp: -1 })
  }
  const fixed = (name: string, value: string): NotebookVariable => ({
    name,
    kind: "expression",
    value,
    valueAuthored: true,
  })
  const typed = (name: string, value: string): NotebookVariable => ({
    name,
    kind: "text",
    value,
    valueAuthored: true,
  })
  const picker = (fields: Partial<ListVariable>): ListVariable => ({
    name: "rate",
    kind: "list",
    source: { type: "custom", entries: "1, 2" },
    sort: "none",
    multi: true,
    includeAll: true,
    all: { mode: "list" },
    selected: "all",
    ...fields,
  })
  const adjusted = fixed("adjusted", "@rate + 1")
  const queryOf = (query: string, regex?: string): ListVariable =>
    picker({ source: { type: "query", query, regex } })
  // The states of a saved variable without a value now, with one that reads it,
  // and the shared variables.
  const unready: [string, NotebookVariable[], NotebookVariable[]?][] = [
    ["a cleared Textbox", [typed("rate", ""), adjusted]],
    [
      "a Textbox nobody typed in",
      [{ name: "rate", kind: "text", value: "" }, adjusted],
    ],
    ["a blank Fixed variable", [fixed("rate", ""), adjusted]],
    [
      "a hidden blank Fixed variable",
      [{ name: "rate", kind: "expression", value: "" }, adjusted],
    ],
    ["a cleared time range", [fixed("since", "@timeFrom")]],
    [
      "a chain that waits",
      [typed("rate", ""), adjusted, fixed("doubled", "@adjusted * 2")],
    ],
    [
      "a chain that waits for a time range",
      [fixed("since", "@timeFrom"), fixed("day", "date_trunc('day', @since)")],
    ],
    ["a list with nothing selected", [picker({ selected: [] }), adjusted]],
    ["a list whose query fails", [queryOf("SELECT @gone"), adjusted]],
    ["a list without a query", [queryOf(""), adjusted]],
    ["a list with a broken regex", [queryOf("SELECT 1", "("), adjusted]],
    [
      "a list without entries",
      [picker({ source: { type: "custom", entries: "" } }), adjusted],
    ],
    [
      "a list with a blank custom All",
      [picker({ all: { mode: "custom", value: "" } }), adjusted],
    ],
    ["a blank shared Textbox", [adjusted], [typed("rate", "")]],
    [
      "a shared chain that waits",
      [fixed("doubled", "@adjusted * 2")],
      [typed("rate", ""), adjusted],
    ],
    [
      "a shared one that an imported one hides",
      [typed("rate", ""), adjusted],
      [fixed("rate", "2")],
    ],
  ]

  it.each(
    unready.flatMap(([state, variables, shared]) =>
      [true, false].flatMap((read) => [
        { state, tool: "apply_notebook_state", read, variables, shared },
        {
          state,
          tool: "apply_global_variables",
          read,
          variables: shared ? variables : [],
          shared: shared ?? variables,
        },
      ]),
    ),
  )(
    "$tool takes back $state (Read: $read)",
    async ({ tool, read, variables, shared = [] }) => {
      // Given variables that are saved and cannot be used yet
      const settings = { variables }
      const { state } = mountLive(1, [cell("a", "SELECT 1")], { settings })
      await db.buffers.update(1, { notebookViewState: { cells: [], settings } })
      await replaceNotebookGlobals(shared)
      const quest = { validateQuery: refuseUndeclared, abort: () => undefined }
      registerNotebookAgentDeps({ getQuest: () => quest as unknown as Client })
      const invoke = async (name: string, input: object) => {
        const result = await dispatchTool(
          name,
          input,
          makeClient(),
          noopStatus,
          { ...ALL_GRANTED, read },
          refuseUndeclared,
        )
        expect(result.is_error, result.content).toBeFalsy()
        return JSON.parse(result.content) as {
          revision: number
          variables: unknown[]
        }
      }

      // When an agent sends them back as it read them, in the notebook with
      // new SQL for its cell
      if (tool === "apply_notebook_state") {
        const wire = await invoke("get_notebook_state", { buffer_id: 1 })
        await invoke(tool, {
          buffer_id: 1,
          variables: wire.variables,
          cells: [{ id: "a", value: "SELECT 2" }],
        })
        expect(cellById(state, "a")?.value).toBe("SELECT 2")
      } else {
        const wire = await invoke("get_global_variables", {})
        await invoke(tool, {
          variables: wire.variables,
          expected_revision: wire.revision,
          time_range: null,
        })
      }

      // Then the call succeeds and they stay as they were
      expect(state.parts.settings.variables).toEqual(variables)
      expect((await getNotebookGlobals())?.variables).toEqual(shared)
    },
  )

  it.each(
    [true, false].flatMap((read) => [
      { read, value: "@rate + @missing" },
      { read, value: "@adjusted + @missing" },
    ]),
  )(
    "apply_notebook_state refuses $value although it also waits (Read: $read)",
    async ({ read, value }) => {
      // Given a blank Textbox and an expression that waits for it
      const saved = [typed("rate", ""), adjusted]
      const { state } = mountLive(1, [cell("a", "SELECT 1")], {
        settings: { variables: saved },
      })

      // When an agent adds one that also reads a name nothing defines
      const result = await dispatchTool(
        "apply_notebook_state",
        {
          buffer_id: 1,
          variables: [
            ...saved.map(({ name }) => ({ name })),
            { name: "wrong", value },
          ],
          cells: [{ id: "a", value: "SELECT 2" }],
        },
        makeClient(),
        noopStatus,
        { ...ALL_GRANTED, read },
        refuseUndeclared,
      )

      // Then the answer names both, and nothing is saved
      expect(result.is_error).toBe(true)
      expect(result.content).toContain(
        "Variable wrong failed QuestDB validation: @missing is not declared above this variable.",
      )
      expect(state.parts.settings.variables).toEqual(saved)
      expect(cellById(state, "a")?.value).toBe("SELECT 1")
    },
  )

  it.each([
    {
      scenario: "self-references a valid global",
      shared: [fixed("g", "'BTC'")],
      saved: [fixed("g", "'ETH'")],
      writes: [{ name: "g", value: "unknown_fn(@g)" }],
      outage: false,
      errorCode: "validation",
    },
    {
      scenario: "self-references a valid global during an HTTP 503 outage",
      shared: [fixed("g", "'BTC'")],
      saved: [fixed("g", "'ETH'")],
      writes: [{ name: "g", value: "unknown_fn(@g)" }],
      outage: true,
      errorCode: "validation_unavailable",
    },
    {
      scenario: "reads a valid global above a waiting shadowing local",
      shared: [fixed("g", "'BTC'")],
      saved: [picker({ name: "g", selected: [] })],
      writes: [{ name: "a", value: "unknown_fn(@g)" }, { name: "g" }],
      outage: false,
      errorCode: "validation",
    },
    {
      scenario: "reads a valid shadowing local below a failing global",
      shared: [
        picker({ name: "G", source: { type: "query", query: "SELECT @gone" } }),
      ],
      saved: [fixed("g", "'BTC'")],
      writes: [{ name: "g" }, { name: "a", value: "unknown_fn(@G)" }],
      outage: false,
      errorCode: "validation",
    },
    {
      scenario:
        "reads a valid shadowing local below a failing global during an HTTP 503 outage",
      shared: [
        picker({ name: "G", source: { type: "query", query: "SELECT @gone" } }),
      ],
      saved: [fixed("g", "'BTC'")],
      writes: [{ name: "g" }, { name: "a", value: "unknown_fn(@G)" }],
      outage: true,
      errorCode: "validation_unavailable",
    },
    {
      scenario: "reads @timeFrom below a kept legacy timeFrom variable",
      shared: [],
      saved: [fixed("timeFrom", "'legacy'")],
      timeRange: { from: "now-1h", to: "now" },
      writes: [
        { name: "timeFrom" },
        { name: "a", value: "unknown_fn(@timeFrom)" },
      ],
      outage: false,
      errorCode: "validation",
    },
  ])(
    "apply_notebook_state rejects an invalid given variable that $scenario",
    async ({ shared, saved, timeRange, writes, outage, errorCode }) => {
      // Given a notebook with shadowing or range-replaced local variables
      const settings: NotebookSettings = {
        variables: saved,
        ...(timeRange && { timeRange }),
      }
      const { state } = mountLive(1, [cell("c1", "SELECT 1")], { settings })
      await db.buffers.update(1, { notebookViewState: { cells: [], settings } })
      await replaceNotebookGlobals(shared)
      const validateSql = (query: string) => {
        if (query.includes("unknown_fn")) {
          return outage
            ? Promise.reject({ status: 503, statusText: "" })
            : Promise.resolve({
                query,
                position: 0,
                error: "unknown function name: unknown_fn",
              })
        }
        return refuseUndeclared(query)
      }

      // When an agent with Read submits a failing or unvalidated variable
      const result = await dispatchTool(
        "apply_notebook_state",
        {
          buffer_id: 1,
          variables: writes,
          cells: [{ id: "c1", value: "SELECT 2" }],
        },
        makeClient(),
        noopStatus,
        ALL_GRANTED,
        validateSql,
      )

      // Then apply_notebook_state rejects atomically without mutating state
      expect(result.is_error).toBe(true)
      expect(JSON.parse(result.content)).toMatchObject({
        error_code: errorCode,
      })
      expect(state.parts.settings.variables).toEqual(saved)
      expect(cellById(state, "c1")?.value).toBe("SELECT 1")
    },
  )

  it("apply_global_variables accepts the global_variables get_notebook_state returns", async () => {
    // Given workspace globals with a clicked textbox, an expression and a query list
    await replaceNotebookGlobals(globals)
    mountLive(1, [cell("a", "SELECT 1")])
    const { global_variables } = await readState()
    const { revision, variables } = JSON.parse(
      (
        await dispatchTool(
          "get_global_variables",
          {},
          makeClient(),
          noopStatus,
          ALL_GRANTED,
          dqlValidator,
        )
      ).content,
    ) as { revision: number; variables: unknown[] }
    expect(variables).toEqual(global_variables)

    // When the agent sends the globals back exactly as it read them
    const input = {
      variables: global_variables,
      expected_revision: revision,
      time_range: null,
    }
    const violations = toolInputViolations("apply_global_variables", input)
    const res = await dispatchTool(
      "apply_global_variables",
      input,
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the tool schema accepts them and the stored globals are unchanged
    expect(violations).toEqual([])
    expect(res.is_error).toBeUndefined()
    expect((await getNotebookGlobals())?.variables).toEqual(globals)
  })

  it.each([
    {
      title: "concurrent global addition clears a stale undeclared error",
      beforeGlobals: [] as NotebookVariable[],
      afterGlobals: [
        { name: "g", kind: "expression", value: "1", valueAuthored: true },
      ] as NotebookVariable[],
      expectedVariableValues: undefined,
    },
    {
      title: "concurrent global deletion reports the newly undeclared global",
      beforeGlobals: [
        { name: "g", kind: "expression", value: "1", valueAuthored: true },
      ] as NotebookVariable[],
      afterGlobals: [] as NotebookVariable[],
      expectedVariableValues: [
        {
          name: "venue",
          error:
            "@g is not declared above this variable. Define it first, or move it up.",
        },
      ],
    },
  ])(
    "apply_notebook_state under read:false recomputes variable_values after commit when $title",
    async ({ beforeGlobals, afterGlobals, expectedVariableValues }) => {
      // Given a closed notebook and initial globals
      const bufferId = 2
      await seedNotebookBuffer(bufferId, {
        cells: [cell("m", "Notes", { type: "markdown" })],
      })
      await replaceNotebookGlobals(beforeGlobals)
      const quest = {
        validateQuery: refuseUndeclared,
        queryRaw: () => ({
          queryId: 1,
          promise: Promise.resolve({
            type: "dql",
            columns: [{ name: "v", type: "INT" }],
            dataset: [[1]],
            count: 1,
          }),
        }),
        abort: () => undefined,
      }
      registerNotebookAgentDeps({ getQuest: () => quest as unknown as Client })
      let mutatedGlobals = false
      const racingValidate = async (query: string) => {
        if (!mutatedGlobals && query.includes("@x")) {
          mutatedGlobals = true
          await replaceNotebookGlobals(afterGlobals)
        }
        return refuseUndeclared(query)
      }

      // When apply_notebook_state adds @x and query list @venue reading @g under read:false
      const result = await dispatchTool(
        "apply_notebook_state",
        {
          buffer_id: bufferId,
          variables: [
            { name: "x", kind: "expression", value: "1" },
            {
              name: "venue",
              kind: "list",
              source: {
                type: "query",
                query: "SELECT v FROM t WHERE x = @g",
              },
              include_all: true,
              selected: "all",
            },
          ],
          cells: [{ id: "m", preserve_value: true }],
        },
        makeClient(),
        noopStatus,
        { ...ALL_GRANTED, read: false },
        racingValidate,
      )

      // Then variable_values reflects the post-commit globals
      expect(result.is_error, result.content).toBeUndefined()
      const payload = JSON.parse(result.content) as {
        variable_values?: Array<{ name: string; error: string }>
      }
      expect(payload.variable_values).toEqual(expectedVariableValues)
    },
  )

  it("cell-only apply_notebook_state on a closed notebook persists freshly fetched local list options without touching global options", async () => {
    // Given a closed notebook with local query list @pair (stale) and a global time-range list cached for another notebook
    const bufferId = 2
    const openRange = { from: "now-1h", to: "now" }
    const closedRange = { from: "now-7d", to: "now" }
    const globalSym = {
      name: "sym",
      kind: "list" as const,
      source: {
        type: "query" as const,
        query: "SELECT DISTINCT symbol FROM fx_trades WHERE ts IN @timeFilter",
      },
      sort: "none" as const,
      multi: false,
      includeAll: true,
      all: { mode: "list" as const },
      selected: "all" as const,
    }
    const localPair = {
      name: "pair",
      kind: "list" as const,
      source: {
        type: "query" as const,
        query: "SELECT DISTINCT symbol FROM fx_pairs",
      },
      sort: "none" as const,
      multi: false,
      includeAll: true,
      all: { mode: "list" as const },
      selected: "all" as const,
    }
    const openGlobalRow = {
      owner: GLOBAL_OPTIONS_OWNER,
      name: "sym",
      options: [{ value: "'OPEN'", label: "OPEN" }],
      fetchedAt: 100,
      context: variableOptionsContext(
        globalSym,
        timeRangeToDeclareEntries(openRange),
      ),
    }
    await replaceNotebookGlobals([globalSym])
    await saveStoredOptions(openGlobalRow)
    await seedNotebookBuffer(bufferId, {
      cells: [cell("v", "SELECT * FROM fx_view")],
      settings: { timeRange: closedRange, variables: [localPair] },
    })
    await saveStoredOptions({
      owner: notebookOptionsOwner(bufferId),
      name: "pair",
      options: [{ value: "'OLD'", label: "OLD" }],
      fetchedAt: 100,
      stale: true,
      context: variableOptionsContext(localPair, []),
    })
    const viewCalls: Array<string | undefined> = []
    let pairFetches = 0
    const quest = {
      validateQuery: (query: string) =>
        Promise.resolve({ query, columns: [], timestamp: -1 }),
      queryRaw: (sql: string, options?: { variables?: string }) => {
        if (sql.includes("fx_pairs")) {
          pairFetches += 1
          return {
            queryId: `pair-${pairFetches}`,
            promise: Promise.resolve({
              type: "dql",
              columns: [{ name: "symbol", type: "SYMBOL" }],
              dataset: [["EURUSD"], ["GBPUSD"]],
              count: 2,
            }),
          }
        }
        if (sql.includes("fx_view")) {
          viewCalls.push(options?.variables)
        }
        return {
          queryId: "q",
          promise: Promise.resolve({
            type: "dql",
            columns: [{ name: "symbol", type: "SYMBOL" }],
            dataset: [["CLOSED"]],
            count: 1,
          }),
        }
      },
      abort: () => undefined,
    }
    registerNotebookAgentDeps({ getQuest: () => quest as unknown as Client })

    // When a cell-only apply_notebook_state updates the view cell on the closed notebook
    const applied = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: bufferId,
        cells: [
          { id: "v", value: "SELECT * FROM fx_view LIMIT 5", mode: "run" },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      (query) => Promise.resolve({ query, columns: [], timestamp: -1 }),
    )
    const state = await dispatchTool(
      "get_notebook_state",
      { buffer_id: bufferId },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      (query) => Promise.resolve({ query, columns: [], timestamp: -1 }),
    )

    // Then fresh local @pair options persist, get_notebook_state matches apply_notebook_state,
    // the parameterized view cell runs with fresh @pair, and global options stay untouched
    expect(applied.is_error, applied.content).toBeUndefined()
    expect(state.is_error, state.content).toBeUndefined()
    const statePayload = JSON.parse(state.content) as {
      variable_values?: Array<{
        name: string
        count?: number
        last_refresh_error?: string
      }>
    }
    expect(statePayload.variable_values).toContainEqual(
      expect.objectContaining({ name: "pair", count: 2 }),
    )
    expect(
      statePayload.variable_values?.find((v) => v.name === "pair")
        ?.last_refresh_error,
    ).toBeUndefined()
    expect(viewCalls).toHaveLength(1)
    expect(viewCalls[0]).toContain("@pair := ('EURUSD', 'GBPUSD')")
    expect(pairFetches).toBe(1)
    expect(await loadStoredOptions(GLOBAL_OPTIONS_OWNER)).toEqual([
      openGlobalRow,
    ])
  })
})

describe("dispatchTool — tab management", () => {
  it("archive_tab routes to the workspace without a notebook read", async () => {
    // Given a workspace client and no prior get_notebook_state call
    const client = makeClient()

    // When the agent closes a tab
    const res = await dispatchTool(
      "archive_tab",
      { buffer_id: 7 },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the tab is archived and no freshness gate blocks it
    expect(res.is_error).toBeUndefined()
    expect(client.archiveTab).toHaveBeenCalledWith(7)
  })

  it("restore_tab routes to the workspace", async () => {
    // Given a workspace client
    const client = makeClient()

    // When the agent reopens a closed tab
    const res = await dispatchTool(
      "restore_tab",
      { buffer_id: 7 },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the tab is restored
    expect(res.is_error).toBeUndefined()
    expect(client.restoreTab).toHaveBeenCalledWith(7)
  })

  it("activate_tab routes to the workspace", async () => {
    // Given a workspace client
    const client = makeClient()

    // When the agent switches to a tab
    const res = await dispatchTool(
      "activate_tab",
      { buffer_id: 7 },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the tab is activated
    expect(res.is_error).toBeUndefined()
    expect(client.activateTab).toHaveBeenCalledWith(7)
  })

  it("rename_tab routes to the workspace and echoes the trimmed label", async () => {
    // Given a workspace client
    const client = makeClient()

    // When the agent renames a tab
    const res = await dispatchTool(
      "rename_tab",
      { buffer_id: 7, label: "  Trades  " },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the workspace receives the label and the result echoes it trimmed
    expect(res.is_error).toBeUndefined()
    expect(client.renameTab).toHaveBeenCalledWith(7, "  Trades  ")
    expect(JSON.parse(res.content)).toEqual({ buffer_id: 7, label: "Trades" })
  })

  it("delete_tab routes to the workspace", async () => {
    // Given a workspace client
    const client = makeClient()

    // When the agent deletes a tab
    const res = await dispatchTool(
      "delete_tab",
      { buffer_id: 7 },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the tab is deleted
    expect(res.is_error).toBeUndefined()
    expect(client.deleteTab).toHaveBeenCalledWith(7)
  })

  it.each([
    ["archive_tab", { buffer_id: 7 }, "archiveTab"],
    ["restore_tab", { buffer_id: 7 }, "restoreTab"],
    ["activate_tab", { buffer_id: 7 }, "activateTab"],
    ["rename_tab", { buffer_id: 7, label: "Trades" }, "renameTab"],
    ["delete_tab", { buffer_id: 7 }, "deleteTab"],
    [
      "activate_notebook",
      { buffer_id: 7, cell_to_focus: null },
      "activateNotebook",
    ],
  ] as const)(
    "%s marks the turn replay-unsafe without requiring a notebook read",
    async (toolName, input, method) => {
      // Given an AI flow context that has never read buffer 7
      const client = makeClient()
      const toolContext: ToolExecutionContext = {
        notebookFreshness: createNotebookFreshness(),
      }

      // When the agent runs a tab-management tool
      const res = await dispatchTool(
        toolName,
        input,
        client,
        noopStatus,
        ALL_GRANTED,
        dqlValidator,
        undefined,
        toolContext,
      )

      // Then the freshness gate does not block it
      expect(res.is_error).toBeUndefined()
      expect(client[method]).toHaveBeenCalled()
      // And a retryable provider error can no longer replay the turn
      expect(toolContext.notebookMutated).toBe(true)
    },
  )

  it("activate_tab on a closed tab points the agent to restore_tab", async () => {
    // Given a workspace whose tab 7 is closed
    const client = makeClient({
      activateTab: vi.fn(() =>
        Promise.reject(
          new NotebookToolError(
            "archived",
            "Tab 7 is closed. Call restore_tab first.",
          ),
        ),
      ),
    })

    // When the agent tries to switch to it
    const res = await dispatchTool(
      "activate_tab",
      { buffer_id: 7 },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the message and the hint both lead to reopening the tab
    expect(res.is_error).toBe(true)
    expect(JSON.parse(res.content)).toEqual({
      error_code: "archived",
      message: "Tab 7 is closed. Call restore_tab first.",
      hint: CLOSED_TAB_HINT,
    })
  })

  it("a notebook tool on a closed notebook points the agent to restore_tab", async () => {
    // Given notebook 1 is closed and no longer mounted
    __resetNotebookControllerForTests()
    await db.buffers.update(1, { archived: true })

    // When the agent lists its cells
    const res = await dispatchTool(
      "list_cells",
      { buffer_id: 1 },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the hint leads to reopening the tab
    expect(res.is_error).toBe(true)
    expect(JSON.parse(res.content)).toEqual({
      error_code: "archived",
      message: 'Notebook "nb-1" is archived.',
      hint: CLOSED_TAB_HINT,
    })
  })

  it("surfaces the last_tab guard as a tool error", async () => {
    // Given a workspace that refuses to close the only open tab
    const client = makeClient({
      archiveTab: vi.fn(() =>
        Promise.reject(
          new NotebookToolError("last_tab", "Cannot close the only open tab."),
        ),
      ),
    })

    // When the agent tries to close it
    const res = await dispatchTool(
      "archive_tab",
      { buffer_id: 1 },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the error code reaches the agent
    expect(res.is_error).toBe(true)
    const parsed = JSON.parse(res.content) as { error_code: string }
    expect(parsed.error_code).toBe("last_tab")
  })
})
