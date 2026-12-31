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
import type { ValidateQueryResult } from "../../../src/utils/questdb/types"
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

  it("rejects a delayed apply_notebook_state when another chat edits mid-validation even after an intervening read (H1)", async () => {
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

  it("handles live persist_failed invalidation, no-op preservation, and single-fire onMutated (H2 + M5)", async () => {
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
      rendered.unmount()
    }
  })

  it("invalidates other chats on apply_global_variables and marks reads stale on user global edit (H4)", async () => {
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
      rendered.unmount()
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

  it("forwards AbortSignal to quest.validateQuery for injected validateSql and validate_query (3.6)", async () => {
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

  it("isolates Terminal MCP and API AI Assistant across global and per-buffer mutations (D2 + A1)", async () => {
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

    // When — an API AI Assistant turn updates global @sym
    const apiTurn1 = buildNotebookFreshness(null)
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
    await dispatchMCPTool(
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
  })
})
