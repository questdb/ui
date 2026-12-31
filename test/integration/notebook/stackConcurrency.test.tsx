// @vitest-environment jsdom
import "fake-indexeddb/auto"
import Dexie from "dexie"
import React from "react"
import { act, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderWithRedux } from "../../../src/test/renderWithRedux"
import { expressions } from "../../../src/test/variables"
import { db } from "../../../src/store/db"
import type { Buffer } from "../../../src/store/buffers"
import type {
  NotebookCell,
  NotebookSettings,
} from "../../../src/store/notebook"
import { Client } from "../../../src/utils/questdb/client"
import { QueryExecutionManager } from "../../../src/utils/questdb"
import {
  Type,
  type ValidateQueryResult,
} from "../../../src/utils/questdb/types"
import { QuestContext } from "../../../src/providers/QuestProvider"
import {
  NotebookProvider,
  useNotebookActions,
  type NotebookActions,
} from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import {
  GlobalVariablesProvider,
  useGlobalVariablesActions,
  type GlobalVariablesActions,
} from "../../../src/scenes/Editor/Notebook/variables/globals/GlobalVariablesProvider"
import { createModelToolsClient } from "../../../src/utils/ai/aiAssistant"
import { buildNotebookFreshness } from "../../../src/utils/ai/executeAIFlow"
import { dispatchMCPTool } from "../../../src/utils/mcp/dispatchMCPTool"
import { dispatchTool } from "../../../src/utils/tools/dispatch"
import type { Permissions } from "../../../src/utils/tools/permissions"
import { clearStatementClassCache } from "../../../src/utils/tools/permissions"
import {
  __resetNotebookAIBridgeForTests,
  getBufferActionSeq,
  registerNotebookAgentDeps,
} from "../../../src/utils/notebooks/notebookAIBridge"
import { __resetNotebookBufferQueuesForTests } from "../../../src/utils/notebooks/notebookBufferQueue"
import {
  __resetNotebookControllerForTests,
  getController,
  updateCellTransition,
  withBoundNotebookReadOnly,
} from "../../../src/utils/notebooks/notebookController"
import { createDexieNotebookController } from "../../../src/utils/notebooks/notebookController/notebookController"
import {
  __resetAgentActivityForTests,
  onAgentEdit,
  setAgentEditAuthor,
  type AgentEdit,
} from "../../../src/utils/notebooks/agentActivity"
import {
  createNotebookFreshness,
  MCP_TERMINAL_WRITER,
} from "../../../src/utils/notebooks/notebookFreshness"
import { seedNotebookBuffer } from "./support/seedNotebookBuffer"

vi.mock("../../../src/providers/EditorProvider", () => ({
  useEditor: () => ({
    updateBuffer: (id: number, patch: Partial<Buffer>) =>
      db.buffers.update(id, patch).then(() => undefined),
    takeNotebookBatch: () => undefined,
    setTabsDisabled: () => undefined,
    notebookBatchQueued: 0,
  }),
}))
vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const ALL_GRANTED: Permissions = {
  grantSchemaAccess: true,
  read: true,
  write: true,
}

const noopStatus = () => undefined

const DQL_VALID: ValidateQueryResult = {
  query: "",
  columns: [],
  timestamp: -1,
}

const dqlValidator = (): Promise<ValidateQueryResult> =>
  Promise.resolve(DQL_VALID)

const createGate = () => {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

const createStubQuest = (): Client => {
  const quest = new Client()
  quest.validateQuery = vi.fn(() =>
    Promise.resolve(DQL_VALID),
  ) as Client["validateQuery"]
  return quest
}

let liveActions: NotebookActions | null = null
let globalActions: GlobalVariablesActions | null = null

const CaptureActions = () => {
  liveActions = useNotebookActions()
  globalActions = useGlobalVariablesActions()
  return null
}

const mountLiveNotebook = async (
  bufferId: number,
  cells: NotebookCell[],
  settings: NotebookSettings = {},
  quest: Client = createStubQuest(),
) => {
  const initialState = { cells, settings }
  await seedNotebookBuffer(bufferId, initialState)
  const rendered = renderWithRedux(
    <QuestContext.Provider
      value={{
        quest,
        questExecution: new QueryExecutionManager(),
        buildVersion: { type: "oss", version: "" },
        commitHash: "",
      }}
    >
      <GlobalVariablesProvider>
        <NotebookProvider bufferId={bufferId} initialState={initialState}>
          <CaptureActions />
        </NotebookProvider>
      </GlobalVariablesProvider>
    </QuestContext.Provider>,
  )
  await waitFor(() => {
    expect(getController(bufferId)?.kind).toBe("live")
    expect(liveActions).not.toBeNull()
    expect(globalActions).not.toBeNull()
  })
  // Flush Dexie useLiveQuery initial hydration before returning to avoid act warnings.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return { rendered, quest }
}

describe("stack concurrency regressions", () => {
  beforeEach(async () => {
    __resetNotebookAIBridgeForTests()
    __resetNotebookControllerForTests()
    __resetNotebookBufferQueuesForTests()
    __resetAgentActivityForTests()
    clearStatementClassCache()
    liveActions = null
    globalActions = null
    await Promise.all([
      db.buffers.clear(),
      db.notebook_globals.clear(),
      db.notebook_options.clear(),
      db.notebook_results.clear(),
    ])
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("rejects a delayed apply_notebook_state when another chat edits mid-validation even after an intervening read", async () => {
    // Given — a background notebook read by Chat A and Chat B
    const bufferId = 7101
    await seedNotebookBuffer(bufferId, {
      cells: [{ id: "c1", position: 0, value: "SELECT 1" }],
    })
    const quest = createStubQuest()
    registerNotebookAgentDeps({ getQuest: () => quest })
    const client = createModelToolsClient(quest)
    const convA = createNotebookFreshness(undefined, "conv-a")
    const convB = createNotebookFreshness(undefined, "conv-b")

    await dispatchTool(
      "get_notebook_state",
      { buffer_id: bufferId },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: convA },
      "conv-a",
    )
    await dispatchTool(
      "get_notebook_state",
      { buffer_id: bufferId },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: convB },
      "conv-b",
    )

    // When — Chat A starts apply_notebook_state and pauses during SQL validation
    const validationEntered = createGate()
    const releaseValidation = createGate()
    const pausedValidateSql = async (): Promise<ValidateQueryResult> => {
      validationEntered.release()
      await releaseValidation.promise
      return DQL_VALID
    }
    const pendingApplyA = dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: bufferId,
        cells: [
          {
            id: "c1",
            value: "SELECT 10",
            mode: "draw",
          },
        ],
      },
      client,
      noopStatus,
      ALL_GRANTED,
      pausedValidateSql,
      undefined,
      { notebookFreshness: convA },
      "conv-a",
    )
    await validationEntered.promise

    // While Chat A is paused, Chat B adds a cell and Chat A runs an intervening read
    const addedByB = await dispatchTool(
      "add_cell",
      {
        buffer_id: bufferId,
        sql: "SELECT 20 -- from B",
        run: false,
      },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: convB },
      "conv-b",
    )
    expect(addedByB.is_error).not.toBe(true)
    expect(convA.assertFresh(bufferId)).toBe("not_fetched")

    const interveningReadA = await dispatchTool(
      "get_notebook_state",
      { buffer_id: bufferId },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: convA },
      "conv-a",
    )
    expect(interveningReadA.is_error).not.toBe(true)
    expect(convA.assertFresh(bufferId)).toBe("fresh")

    // Now release Chat A's original delayed apply_notebook_state
    releaseValidation.release()
    const staleResult = await pendingApplyA

    // Then — Chat A's stale apply rejects without blaming the user, and Chat B's cell survives
    expect(staleResult.is_error).toBe(true)
    const parsed = JSON.parse(staleResult.content) as {
      error_code: string
      message: string
    }
    expect(parsed.error_code).toBe("stale")
    expect(parsed.message).toMatch(/^STATE_STALE:/)
    expect(parsed.message).not.toContain("The user changed")
    const stored = await db.buffers.get(bufferId)
    expect(stored?.notebookViewState?.cells.map((c) => c.value)).toEqual([
      "SELECT 1",
      "SELECT 20 -- from B",
    ])
  })

  it("handles live persist_failed invalidation, no-op preservation, and single-fire onMutated", async () => {
    // Given — a live mounted notebook read by Chat A and Chat B
    const bufferId = 7102
    const range = { from: "now-1h", to: "now" }
    const { rendered, quest } = await mountLiveNotebook(bufferId, [
      { id: "c1", position: 0, value: "SELECT 1", timeRange: range },
    ])
    try {
      const client = createModelToolsClient(quest)
      const convA = createNotebookFreshness(undefined, "conv-a")
      const convB = createNotebookFreshness(undefined, "conv-b")
      const refreshBoth = async () => {
        for (const [freshness, id] of [
          [convA, "conv-a"],
          [convB, "conv-b"],
        ] as const) {
          const res = await dispatchTool(
            "get_notebook_state",
            { buffer_id: bufferId },
            client,
            noopStatus,
            ALL_GRANTED,
            dqlValidator,
            undefined,
            { notebookFreshness: freshness },
            id,
          )
          expect(res.is_error).not.toBe(true)
        }
      }
      await refreshBoth()

      // When — Chat B runs a no-op set_cell_time_range (M5)
      const noOp = await act(() =>
        dispatchTool(
          "set_cell_time_range",
          { buffer_id: bufferId, cell_id: "c1", time_range: range },
          client,
          noopStatus,
          ALL_GRANTED,
          dqlValidator,
          undefined,
          { notebookFreshness: convB },
          "conv-b",
        ),
      )

      // Then — no-op succeeds without invalidating Chat A
      expect(noOp.is_error).not.toBe(true)
      expect(convA.assertFresh(bufferId)).toBe("fresh")

      // When — Chat B performs a normal live mutation and we observe onMutated count
      const ctrl = getController(bufferId)!
      const onMutated = vi.fn()
      await act(() =>
        ctrl.mutate(
          (parts) =>
            updateCellTransition(parts, bufferId, "c1", {
              value: "SELECT 2",
            }),
          { onMutated },
        ),
      )

      // Then — normal commit fires onMutated exactly once
      expect(onMutated).toHaveBeenCalledTimes(1)

      // When — storage fails with QuotaExceededError during a live agent edit (H2)
      await refreshBoth()
      const quotaSpy = vi
        .spyOn(db.buffers, "update")
        .mockRejectedValueOnce(new Dexie.QuotaExceededError("Storage full"))
      const failedPersist = await act(() =>
        dispatchTool(
          "update_cell",
          { buffer_id: bufferId, cell_id: "c1", value: "SELECT 3" },
          client,
          noopStatus,
          ALL_GRANTED,
          dqlValidator,
          undefined,
          { notebookFreshness: convB },
          "conv-b",
        ),
      )
      quotaSpy.mockRestore()

      // Then — persist_failed is returned, the live in-memory edit is visible, and Chat A is invalidated
      expect(failedPersist.is_error).toBe(true)
      expect(JSON.parse(failedPersist.content)).toMatchObject({
        error_code: "persist_failed",
      })
      expect((await ctrl.readView()).cells[0].value).toBe("SELECT 3")
      expect(convA.assertFresh(bufferId)).toBe("not_fetched")
      expect(convB.assertFresh(bufferId)).toBe("fresh")
    } finally {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
        rendered.unmount()
      })
    }
  })

  it("invalidates other chats on apply_global_variables and marks reads stale on user global edit", async () => {
    // Given — a live mounted notebook read by Chat A and Chat B
    const bufferId = 7103
    const { rendered, quest } = await mountLiveNotebook(bufferId, [
      { id: "c1", position: 0, value: "SELECT 1" },
    ])
    try {
      registerNotebookAgentDeps({ getQuest: () => quest })
      const client = createModelToolsClient(quest)
      const convA = createNotebookFreshness(undefined, "conv-a")
      const convB = createNotebookFreshness(undefined, "conv-b")

      const readState = (
        freshness: ReturnType<typeof createNotebookFreshness>,
        convId: string,
      ) =>
        dispatchTool(
          "get_notebook_state",
          { buffer_id: bufferId },
          client,
          noopStatus,
          ALL_GRANTED,
          dqlValidator,
          undefined,
          { notebookFreshness: freshness },
          convId,
        )

      await readState(convA, "conv-a")
      await readState(convB, "conv-b")
      expect(convA.assertFresh(bufferId)).toBe("fresh")
      expect(convB.assertFresh(bufferId)).toBe("fresh")

      // When — Chat B updates global variables via apply_global_variables
      const globalsBefore = await dispatchTool(
        "get_global_variables",
        {},
        client,
        noopStatus,
        ALL_GRANTED,
        dqlValidator,
        undefined,
        { notebookFreshness: convB },
        "conv-b",
      )
      const { revision } = JSON.parse(globalsBefore.content) as {
        revision: number
      }
      const appliedGlobals = await act(() =>
        dispatchTool(
          "apply_global_variables",
          {
            expected_revision: revision,
            variables: [{ name: "env", value: "'prod'" }],
          },
          client,
          noopStatus,
          ALL_GRANTED,
          dqlValidator,
          undefined,
          { notebookFreshness: convB },
          "conv-b",
        ),
      )

      // Then — Chat A's notebook freshness becomes not_fetched while writing Chat B stays fresh
      expect(appliedGlobals.is_error).not.toBe(true)
      expect(convA.assertFresh(bufferId)).toBe("not_fetched")
      expect(convB.assertFresh(bufferId)).toBe("fresh")

      // When — Chat A re-reads, and then the user edits global variables through the UI action
      await readState(convA, "conv-a")
      expect(convA.assertFresh(bufferId)).toBe("fresh")
      const applyController = new AbortController()
      const userOutcome = await act(() =>
        liveActions!.applyVariables(
          [],
          expressions({ env: "'staging'" }),
          applyController.signal,
          () => undefined,
        ),
      )

      // Then — user global edit marks both chats stale (preserving user-edit stale semantics)
      expect(userOutcome).toEqual({ kind: "stored" })
      expect(convA.assertFresh(bufferId)).toBe("stale")
      expect(convB.assertFresh(bufferId)).toBe("stale")
    } finally {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
        rendered.unmount()
      })
    }
  })

  it("attributes real Dexie background emitAgentEdit author from controller or mutate signal", async () => {
    // Given — an unmounted background notebook in Dexie
    const bufferId = 7104
    await seedNotebookBuffer(bufferId, {
      cells: [{ id: "c1", position: 0, value: "SELECT 1" }],
    })
    const quest = createStubQuest()
    registerNotebookAgentDeps({ getQuest: () => quest })
    const client = createModelToolsClient(quest)
    const edits: AgentEdit[] = []
    const off = onAgentEdit((edit) => edits.push(edit))

    try {
      // When — a background edit runs through dispatchTool with an authored signal
      const dispatchController = new AbortController()
      setAgentEditAuthor(dispatchController.signal, "Claude Code")
      const updated = await dispatchTool(
        "update_cell",
        { buffer_id: bufferId, cell_id: "c1", value: "SELECT 2" },
        client,
        noopStatus,
        ALL_GRANTED,
        dqlValidator,
        dispatchController.signal,
      )
      expect(updated.is_error).not.toBe(true)

      // And — a background edit runs through createDexieNotebookController with author on mutateSignal
      const mutateController = new AbortController()
      setAgentEditAuthor(mutateController.signal, "Codex")
      const dexieController = createDexieNotebookController(bufferId, {
        getQuest: () => quest,
        isBufferClaimed: () => false,
        getBufferSeq: () => getBufferActionSeq(bufferId),
        readView: () =>
          withBoundNotebookReadOnly(bufferId, (view) => Promise.resolve(view)),
      })
      await dexieController.mutate(
        (parts) =>
          updateCellTransition(parts, bufferId, "c1", { value: "SELECT 3" }),
        { signal: mutateController.signal },
      )

      // Then — both background mutations attribute the expected author cleanly
      expect(edits).toEqual([
        { bufferId, cellId: "c1", author: "Claude Code" },
        { bufferId, cellId: "c1", author: "Codex" },
      ])
    } finally {
      off()
    }
  })

  it("forwards AbortSignal to quest.validateQuery for injected validateSql and validate_query", async () => {
    // Given — a notebook with a draw cell and a QuestDB client whose validateQuery honors AbortSignal
    const bufferId = 7105
    await seedNotebookBuffer(bufferId, {
      cells: [{ id: "c1", position: 0, value: "SELECT 1", mode: "draw" }],
    })
    const receivedSignals: Array<AbortSignal | undefined> = []
    const quest = new Client()
    quest.validateQuery = vi.fn(
      (_sql: string, signal?: AbortSignal) =>
        new Promise<ValidateQueryResult>((_resolve, reject) => {
          receivedSignals.push(signal)
          const fail = () => reject(new DOMException("Aborted", "AbortError"))
          if (signal?.aborted) {
            fail()
            return
          }
          signal?.addEventListener("abort", fail, { once: true })
        }),
    ) as Client["validateQuery"]
    const client = createModelToolsClient(quest)

    // When — aborting during update_cell (injected validateSql)
    const updateAbort = new AbortController()
    const updatePending = dispatchTool(
      "update_cell",
      { buffer_id: bufferId, cell_id: "c1", value: "SELECT 2" },
      client,
      noopStatus,
      ALL_GRANTED,
      client.validateSqlRaw,
      updateAbort.signal,
    )
    await waitFor(() => expect(receivedSignals).toHaveLength(1))
    expect(receivedSignals[0]).toBe(updateAbort.signal)
    updateAbort.abort()
    await updatePending

    // And — aborting during apply_notebook_state (injected validateSql)
    const applyAbort = new AbortController()
    const applyPending = dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: bufferId,
        cells: [{ id: "c1", value: "SELECT 3", mode: "draw" }],
      },
      client,
      noopStatus,
      ALL_GRANTED,
      client.validateSqlRaw,
      applyAbort.signal,
    )
    await waitFor(() => expect(receivedSignals).toHaveLength(2))
    expect(receivedSignals[1]).toBe(applyAbort.signal)
    applyAbort.abort()
    await applyPending

    // And — aborting during direct validate_query
    const validateAbort = new AbortController()
    const validatePending = dispatchTool(
      "validate_query",
      { query: "SELECT 4" },
      client,
      noopStatus,
      ALL_GRANTED,
      client.validateSqlRaw,
      validateAbort.signal,
    )
    await waitFor(() => expect(receivedSignals).toHaveLength(3))
    expect(receivedSignals[2]).toBe(validateAbort.signal)
    validateAbort.abort()
    await validatePending

    // Then — every validation received the aborted signal and the notebook remained unchanged
    expect(receivedSignals.every((signal) => signal?.aborted === true)).toBe(
      true,
    )
    const stored = await db.buffers.get(bufferId)
    expect(stored?.notebookViewState?.cells[0].value).toBe("SELECT 1")
  })

  it("isolates Terminal MCP and API AI Assistant across global and per-buffer mutations", async () => {
    // Given — a notebook with a cell and global @sym, accessed by both Terminal MCP and an API turn
    const bufferId = 7106
    await seedNotebookBuffer(bufferId, {
      cells: [{ id: "c1", position: 0, value: "SELECT @sym" }],
    })
    const quest = createStubQuest()
    registerNotebookAgentDeps({ getQuest: () => quest })
    const client = createModelToolsClient(quest)
    const mcpFreshness = createNotebookFreshness(undefined, MCP_TERMINAL_WRITER)
    const mcpCtx = {
      modelToolsClient: client,
      freshness: mcpFreshness,
      permissions: {
        get: () => ALL_GRANTED,
        consumeDirty: () => false,
      },
      validateSql: dqlValidator,
      metaToolContext: {
        getActiveBufferId: () => bufferId,
        getWorkspace: () => null,
        getDigest: () => null,
        runQuery: null,
      },
    }

    // Seed global @sym via API turn
    const seedGlobals = await dispatchTool(
      "apply_global_variables",
      {
        expected_revision: 0,
        variables: [{ name: "sym", kind: "text", value: "'BTC'" }],
      },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: buildNotebookFreshness(null) },
    )
    expect(seedGlobals.is_error).not.toBe(true)
    const seedRev = (JSON.parse(seedGlobals.content) as { revision: number })
      .revision

    // Terminal MCP reads the notebook
    const mcpRead = await dispatchMCPTool(
      {
        v: "0.6.0",
        type: "tool_call",
        requestId: "read-1",
        name: "get_notebook_state",
        arguments: { buffer_id: bufferId },
        deadlineMs: null,
      },
      mcpCtx,
    )
    expect(mcpRead.isError).toBe(false)
    expect(mcpFreshness.assertFresh(bufferId)).toBe("fresh")

    // When — an API AI Assistant turn reads the notebook and updates global @sym
    const apiTurn1 = buildNotebookFreshness(null)
    const apiRead1 = await dispatchTool(
      "get_notebook_state",
      { buffer_id: bufferId },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: apiTurn1 },
    )
    expect(apiRead1.is_error).not.toBe(true)
    const apiGlobalEdit = await dispatchTool(
      "apply_global_variables",
      {
        expected_revision: seedRev,
        variables: [{ name: "sym", kind: "text", value: "'ETH'" }],
      },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: apiTurn1 },
    )
    expect(apiGlobalEdit.is_error).not.toBe(true)
    expect(apiTurn1.assertFresh(bufferId)).toBe("fresh")

    // Then — Terminal MCP must re-read before mutating the notebook
    const mcpStaleUpdate = await dispatchMCPTool(
      {
        v: "0.6.0",
        type: "tool_call",
        requestId: "upd-1",
        name: "update_cell",
        arguments: {
          buffer_id: bufferId,
          cell_id: "c1",
          value: "SELECT @sym AS btc",
        },
        deadlineMs: null,
      },
      mcpCtx,
    )
    expect(mcpStaleUpdate.isError).toBe(true)
    expect(mcpStaleUpdate.content[0]).toMatchObject({ type: "text" })
    expect(
      mcpStaleUpdate.content[0].type === "text"
        ? mcpStaleUpdate.content[0].text
        : "",
    ).toContain("STATE_NOT_FETCHED")

    // When — both Terminal MCP and a new API turn read the notebook, and API edits cell c1
    const mcpRead2 = await dispatchMCPTool(
      {
        v: "0.6.0",
        type: "tool_call",
        requestId: "read-2",
        name: "get_notebook_state",
        arguments: { buffer_id: bufferId },
        deadlineMs: null,
      },
      mcpCtx,
    )
    expect(mcpRead2.isError).toBe(false)
    const apiTurn2 = buildNotebookFreshness(null)
    await dispatchTool(
      "get_notebook_state",
      { buffer_id: bufferId },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: apiTurn2 },
    )
    const apiCellEdit = await dispatchTool(
      "update_cell",
      { buffer_id: bufferId, cell_id: "c1", value: "SELECT 'from_api'" },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: apiTurn2 },
    )
    expect(apiCellEdit.is_error).not.toBe(true)
    expect(apiTurn2.assertFresh(bufferId)).toBe("fresh")
    expect(apiTurn1.assertFresh(bufferId)).toBe("not_fetched")

    // Then — Terminal MCP cannot overwrite the API edit without re-reading
    const mcpOverwrite = await dispatchMCPTool(
      {
        v: "0.6.0",
        type: "tool_call",
        requestId: "upd-2",
        name: "update_cell",
        arguments: {
          buffer_id: bufferId,
          cell_id: "c1",
          value: "SELECT 'from_mcp'",
        },
        deadlineMs: null,
      },
      mcpCtx,
    )
    expect(mcpOverwrite.isError).toBe(true)
    expect(mcpOverwrite.content[0]).toMatchObject({ type: "text" })
    expect(
      mcpOverwrite.content[0].type === "text"
        ? mcpOverwrite.content[0].text
        : "",
    ).toContain("STATE_NOT_FETCHED")
    const stored = await db.buffers.get(bufferId)
    expect(stored?.notebookViewState?.cells[0].value).toBe("SELECT 'from_api'")

    // When — Terminal MCP re-reads and commits its own edit
    for (const [name, args] of [
      ["get_notebook_state", { buffer_id: bufferId }],
      [
        "update_cell",
        { buffer_id: bufferId, cell_id: "c1", value: "SELECT 'from_mcp'" },
      ],
    ] as const) {
      const result = await dispatchMCPTool(
        {
          v: "0.6.0",
          type: "tool_call",
          requestId: `${name}-3`,
          name,
          arguments: args,
          deadlineMs: null,
        },
        mcpCtx,
      )
      expect(result.isError).toBe(false)
    }

    // Then — Terminal MCP keeps its own baseline after editing
    expect(mcpFreshness.assertFresh(bufferId)).toBe("fresh")
  })

  it("invalidates another writer on committed run_cell but not on blank or interrupted runs", async () => {
    // Given — a background notebook with a blank cell and a runnable cell
    const bufferId = 7107
    await seedNotebookBuffer(bufferId, {
      cells: [
        { id: "blank", position: 0, value: "" },
        { id: "sql", position: 1, value: "SELECT 1 AS x" },
      ],
    })
    let holdSelect = false
    const selectStarted = createGate()
    const selectRelease = createGate()
    const quest = createStubQuest()
    quest.queryRaw = vi.fn((sql: string) => ({
      queryId: "q1",
      promise: (async () => {
        if (holdSelect) {
          selectStarted.release()
          await selectRelease.promise
        }
        return {
          type: Type.DQL,
          query: sql,
          columns: [{ name: "x", type: "INT" }],
          dataset: [[1]],
          data: [{ x: 1 }],
          count: 1,
          timings: { fetch: 1, execute: 1, count: 1, compiler: 1 },
        }
      })(),
    })) as unknown as Client["queryRaw"]
    registerNotebookAgentDeps({ getQuest: () => quest })
    const client = createModelToolsClient(quest)
    const mcpFreshness = createNotebookFreshness(undefined, MCP_TERMINAL_WRITER)
    const mcpCtx = {
      modelToolsClient: client,
      freshness: mcpFreshness,
      permissions: {
        get: () => ALL_GRANTED,
        consumeDirty: () => false,
      },
      validateSql: dqlValidator,
      metaToolContext: {
        getActiveBufferId: () => bufferId,
        getWorkspace: () => null,
        getDigest: () => null,
        runQuery: null,
      },
    }

    // Both Terminal MCP and API turn read the notebook
    await dispatchMCPTool(
      {
        v: "0.6.0",
        type: "tool_call",
        requestId: "r-init",
        name: "get_notebook_state",
        arguments: { buffer_id: bufferId },
        deadlineMs: null,
      },
      mcpCtx,
    )
    const apiTurn = buildNotebookFreshness(null)
    await dispatchTool(
      "get_notebook_state",
      { buffer_id: bufferId },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: apiTurn },
    )

    // When — API runs the blank cell (nothing executes or commits)
    const blankRun = await dispatchTool(
      "run_cell",
      { buffer_id: bufferId, cell_id: "blank" },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: apiTurn },
    )
    expect(blankRun.is_error).not.toBe(true)

    // Then — Terminal MCP stays fresh and edits the blank cell on the first try
    expect(mcpFreshness.assertFresh(bufferId)).toBe("fresh")
    const mcpFillBlank = await dispatchMCPTool(
      {
        v: "0.6.0",
        type: "tool_call",
        requestId: "u-blank",
        name: "update_cell",
        arguments: { buffer_id: bufferId, cell_id: "blank", value: "SELECT 1" },
        deadlineMs: null,
      },
      mcpCtx,
    )
    expect(mcpFillBlank.isError).toBe(false)

    // When — API starts running cell `sql` while Terminal MCP edits `sql` mid-run
    const apiTurn2 = buildNotebookFreshness(null)
    await dispatchTool(
      "get_notebook_state",
      { buffer_id: bufferId },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: apiTurn2 },
    )
    holdSelect = true
    const interruptedRunPromise = dispatchTool(
      "run_cell",
      { buffer_id: bufferId, cell_id: "sql" },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: apiTurn2 },
    )
    await selectStarted.promise
    const mcpEditMidRun = await dispatchMCPTool(
      {
        v: "0.6.0",
        type: "tool_call",
        requestId: "u-mid",
        name: "update_cell",
        arguments: {
          buffer_id: bufferId,
          cell_id: "sql",
          value: "SELECT 2 AS x",
        },
        deadlineMs: null,
      },
      mcpCtx,
    )
    expect(mcpEditMidRun.isError).toBe(false)
    selectRelease.release()
    const interruptedRun = await interruptedRunPromise
    expect(JSON.parse(interruptedRun.content)).toMatchObject({
      interruption: "cell_changed",
    })

    // Then — the discarded run did not invalidate Terminal MCP
    expect(mcpFreshness.assertFresh(bufferId)).toBe("fresh")
    const mcpFollowUp = await dispatchMCPTool(
      {
        v: "0.6.0",
        type: "tool_call",
        requestId: "u-after",
        name: "update_cell",
        arguments: {
          buffer_id: bufferId,
          cell_id: "sql",
          value: "SELECT 3 AS x",
        },
        deadlineMs: null,
      },
      mcpCtx,
    )
    expect(mcpFollowUp.isError).toBe(false)

    // When — API reads and commits an actual run of cell `sql`
    holdSelect = false
    const apiTurn3 = buildNotebookFreshness(null)
    await dispatchTool(
      "get_notebook_state",
      { buffer_id: bufferId },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: apiTurn3 },
    )
    const committedRun = await dispatchTool(
      "run_cell",
      { buffer_id: bufferId, cell_id: "sql" },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: apiTurn3 },
    )
    expect(JSON.parse(committedRun.content)).toMatchObject({
      success: true,
      queryCount: 1,
    })

    // Then — the committed run invalidates Terminal MCP
    expect(mcpFreshness.assertFresh(bufferId)).toBe("not_fetched")
  })

  it("captures pre-await generation for create_notebook and duplicate_notebook so mid-call global edits invalidate creation baselines", async () => {
    // Given — an API turn whose create_notebook and duplicate_notebook await while another writer updates globals
    const createStarted = createGate()
    const createRelease = createGate()
    const duplicateStarted = createGate()
    const duplicateRelease = createGate()
    const quest = createStubQuest()
    registerNotebookAgentDeps({ getQuest: () => quest })
    const client = {
      ...createModelToolsClient(quest),
      createNotebook: async () => {
        createStarted.release()
        await createRelease.promise
        return { bufferId: 7108, label: "Created" }
      },
      duplicateNotebook: async () => {
        duplicateStarted.release()
        await duplicateRelease.promise
        return { bufferId: 7109, label: "Copy" }
      },
    }
    const apiTurn = buildNotebookFreshness(null)

    // When — create_notebook pauses and another writer mutates globals mid-call
    const createPromise = dispatchTool(
      "create_notebook",
      { label: "Created" },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: apiTurn },
    )
    await createStarted.promise
    const globalEdit1 = await dispatchTool(
      "apply_global_variables",
      {
        expected_revision: 0,
        variables: [{ name: "env", kind: "text", value: "'prod'" }],
      },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: buildNotebookFreshness(null) },
    )
    expect(globalEdit1.is_error).not.toBe(true)
    const rev1 = (JSON.parse(globalEdit1.content) as { revision: number })
      .revision
    createRelease.release()
    const createOut = await createPromise
    expect(createOut.is_error).not.toBe(true)

    // Then — the created notebook is not seeded as fresh because globals changed during creation
    expect(apiTurn.assertFresh(7108)).toBe("not_fetched")

    // When — duplicate_notebook pauses and another writer mutates globals mid-call
    const sourceId = 7110
    await seedNotebookBuffer(sourceId, {
      cells: [{ id: "c1", position: 0, value: "SELECT 1" }],
    })
    await dispatchTool(
      "get_notebook_state",
      { buffer_id: sourceId },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: apiTurn },
    )
    const duplicatePromise = dispatchTool(
      "duplicate_notebook",
      { buffer_id: sourceId },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: apiTurn },
    )
    await duplicateStarted.promise
    const globalEdit2 = await dispatchTool(
      "apply_global_variables",
      {
        expected_revision: rev1,
        variables: [{ name: "env", kind: "text", value: "'stage'" }],
      },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: buildNotebookFreshness(null) },
    )
    expect(globalEdit2.is_error).not.toBe(true)
    duplicateRelease.release()
    const duplicateOut = await duplicatePromise
    expect(duplicateOut.is_error).not.toBe(true)

    // Then — the duplicated notebook is also not seeded as fresh
    expect(apiTurn.assertFresh(7109)).toBe("not_fetched")
  })

  it("invalidates other writers on headless run_cell before persistCellSnapshot resolves and on live committed or superseded-committed runs", async () => {
    // Given — an unmounted background notebook read by two writers, with db.notebook_results.put paused
    const headlessId = 7111
    await seedNotebookBuffer(headlessId, {
      cells: [{ id: "c1", position: 0, value: "SELECT 1 AS x" }],
    })
    const quest = createStubQuest()
    quest.queryRaw = vi.fn((sql: string) => ({
      queryId: "q-headless",
      promise: Promise.resolve({
        type: Type.DQL,
        query: sql,
        columns: [{ name: "x", type: "INT" }],
        dataset: [[1]],
        data: [{ x: 1 }],
        count: 1,
        timings: { fetch: 1, execute: 1, count: 1, compiler: 1 },
      }),
    })) as unknown as Client["queryRaw"]
    registerNotebookAgentDeps({ getQuest: () => quest })
    const client = createModelToolsClient(quest)
    const writerA = createNotebookFreshness(undefined, "conv-a")
    const writerB = createNotebookFreshness(undefined, "conv-b")
    for (const [freshness, id] of [
      [writerA, "conv-a"],
      [writerB, "conv-b"],
    ] as const) {
      await dispatchTool(
        "get_notebook_state",
        { buffer_id: headlessId },
        client,
        noopStatus,
        ALL_GRANTED,
        dqlValidator,
        undefined,
        { notebookFreshness: freshness },
        id,
      )
    }

    const putStarted = createGate()
    const putRelease = createGate()
    const origPut = db.notebook_results.put.bind(db.notebook_results)
    const putSpy = vi
      .spyOn(db.notebook_results, "put")
      .mockImplementation((item, key) => {
        putStarted.release()
        return putRelease.promise.then(() =>
          origPut(item, key),
        ) as unknown as ReturnType<typeof db.notebook_results.put>
      })

    // When — writerA runs the cell and pauses inside persistCellSnapshot
    const pendingRun = dispatchTool(
      "run_cell",
      { buffer_id: headlessId, cell_id: "c1" },
      client,
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: writerA },
      "conv-a",
    )
    await putStarted.promise

    // Then — writerB is already invalidated before snapshot persistence finishes
    expect(writerB.assertFresh(headlessId)).toBe("not_fetched")
    expect(writerA.assertFresh(headlessId)).toBe("fresh")
    putRelease.release()
    const headlessResult = await pendingRun
    putSpy.mockRestore()
    expect(headlessResult.is_error).not.toBe(true)

    // Given — a live mounted notebook with a blank cell, a SELECT cell, and a write cell
    const liveId = 7112
    const writeStarted = createGate()
    const writeRelease = createGate()
    let holdWrite = false
    const liveQuest = createStubQuest()
    liveQuest.validateQuery = vi.fn((sql: string) =>
      Promise.resolve(
        sql.trim().toUpperCase().startsWith("INSERT")
          ? { queryType: "INSERT" }
          : { query: sql, columns: [], timestamp: -1 },
      ),
    ) as Client["validateQuery"]
    liveQuest.queryRaw = vi.fn((sql: string) => {
      if (holdWrite && sql.trim().toUpperCase().startsWith("INSERT")) {
        return {
          queryId: "q-write",
          promise: (async () => {
            writeStarted.release()
            await writeRelease.promise
            return {
              type: Type.ERROR,
              query: sql,
              error: "Cancelled by user",
              position: -1,
            }
          })(),
        }
      }
      return {
        queryId: "q-live",
        promise: Promise.resolve({
          type: Type.DQL,
          query: sql,
          columns: [{ name: "x", type: "INT" }],
          dataset: [[1]],
          data: [{ x: 1 }],
          count: 1,
          timings: { fetch: 1, execute: 1, count: 1, compiler: 1 },
        }),
      }
    }) as unknown as Client["queryRaw"]
    liveQuest.abort = vi.fn(() => {
      writeRelease.release()
    }) as unknown as Client["abort"]

    const { rendered } = await mountLiveNotebook(
      liveId,
      [
        { id: "blank", position: 0, value: "" },
        { id: "dql", position: 1, value: "SELECT 1 AS x" },
        { id: "write", position: 2, value: "INSERT INTO t VALUES (1)" },
      ],
      {},
      liveQuest,
    )
    try {
      const liveClient = createModelToolsClient(liveQuest)
      const liveA = createNotebookFreshness(undefined, "live-a")
      const liveB = createNotebookFreshness(undefined, "live-b")
      const liveC = createNotebookFreshness(undefined, "live-c")
      const readAll = async () => {
        for (const [freshness, id] of [
          [liveA, "live-a"],
          [liveB, "live-b"],
          [liveC, "live-c"],
        ] as const) {
          await dispatchTool(
            "get_notebook_state",
            { buffer_id: liveId },
            liveClient,
            noopStatus,
            ALL_GRANTED,
            liveClient.validateSqlRaw,
            undefined,
            { notebookFreshness: freshness },
            id,
          )
        }
      }
      await readAll()

      // When — liveA runs the blank cell on the open notebook
      await act(() =>
        dispatchTool(
          "run_cell",
          { buffer_id: liveId, cell_id: "blank" },
          liveClient,
          noopStatus,
          ALL_GRANTED,
          liveClient.validateSqlRaw,
          undefined,
          { notebookFreshness: liveA },
          "live-a",
        ),
      )

      // Then — blank live run does not invalidate liveB
      expect(liveB.assertFresh(liveId)).toBe("fresh")

      // When — liveA runs the SELECT cell on the open notebook
      await act(() =>
        dispatchTool(
          "run_cell",
          { buffer_id: liveId, cell_id: "dql" },
          liveClient,
          noopStatus,
          ALL_GRANTED,
          liveClient.validateSqlRaw,
          undefined,
          { notebookFreshness: liveA },
          "live-a",
        ),
      )

      // Then — committed live run invalidates liveB while keeping liveA fresh
      expect(liveB.assertFresh(liveId)).toBe("not_fetched")
      expect(liveA.assertFresh(liveId)).toBe("fresh")

      // When — liveA starts an INSERT run and liveB (without write permission) aborts it via a denied run_cell
      await readAll()
      expect(liveC.assertFresh(liveId)).toBe("fresh")
      holdWrite = true
      await act(async () => {
        const writeRunPromise = dispatchTool(
          "run_cell",
          { buffer_id: liveId, cell_id: "write" },
          liveClient,
          noopStatus,
          ALL_GRANTED,
          liveClient.validateSqlRaw,
          new AbortController().signal,
          { notebookFreshness: liveA },
          "live-a",
        )
        await writeStarted.promise
        const deniedRun = await dispatchTool(
          "run_cell",
          { buffer_id: liveId, cell_id: "write" },
          liveClient,
          noopStatus,
          { grantSchemaAccess: true, read: true, write: false },
          liveClient.validateSqlRaw,
          new AbortController().signal,
          { notebookFreshness: liveB },
          "live-b",
        )
        expect(deniedRun.is_error).toBe(true)
        const stoppedRun = await writeRunPromise
        expect(JSON.parse(stoppedRun.content)).toMatchObject({
          cancelled: "superseded",
          unverified: true,
        })
      })

      // Then — liveA's recorded stopped result still invalidates observer liveC
      expect(liveC.assertFresh(liveId)).toBe("not_fetched")
    } finally {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
        rendered.unmount()
      })
    }
  })

  it("refuses run_cell when another writer's edit lands while the call reads the notebook", async () => {
    // Given — a background notebook read by two writers
    const bufferId = 7113
    await seedNotebookBuffer(bufferId, {
      cells: [
        { id: "c1", position: 0, value: "SELECT 1 AS x" },
        { id: "c2", position: 1, value: "SELECT 2 AS y" },
      ],
    })
    const quest = createStubQuest()
    const queryRaw = vi.fn()
    quest.queryRaw = queryRaw
    registerNotebookAgentDeps({ getQuest: () => quest })
    const client = createModelToolsClient(quest)
    const callAs = (writer: string) => {
      const notebookFreshness = createNotebookFreshness(undefined, writer)
      return (tool: string, args: Record<string, unknown>) =>
        dispatchTool(
          tool,
          { buffer_id: bufferId, ...args },
          client,
          noopStatus,
          ALL_GRANTED,
          dqlValidator,
          undefined,
          { notebookFreshness },
          writer,
        )
    }
    const writerA = callAs("conv-a")
    const writerB = callAs("conv-b")
    await writerA("get_notebook_state", {})
    await writerB("get_notebook_state", {})

    // When — writerA runs a cell while writerB's edit is queued ahead of its read
    const [edit, run] = await Promise.all([
      writerB("delete_cell", { cell_id: "c2" }),
      writerA("run_cell", { cell_id: "c1" }),
    ])

    // Then — the edit is kept, no SQL is sent, and writerA must read again
    expect(edit.is_error).not.toBe(true)
    expect(run.is_error).toBe(true)
    expect(JSON.parse(run.content)).toMatchObject({ error_code: "stale" })
    expect(queryRaw).not.toHaveBeenCalled()
  })
})
