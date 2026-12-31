import "../../../src/test/stubBrowserGlobals"
import { Dexie } from "dexie"
import { variableOptionsContext } from "../../../src/scenes/Editor/Notebook/variables/options/fetchVariableOptions"
import { timeRangeToDeclareEntries } from "../../../src/scenes/Editor/Notebook/variables/timeRange"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  clearStatementClassCache,
  type RunCellGate,
} from "../../../src/utils/tools/permissions"
import { appendCellToNotebook } from "../../../src/utils/notebooks/appendCellToNotebook"

import {
  __resetNotebookDexieControllerForTests,
  createDexieNotebookController,
  type NotebookController,
} from "../../../src/utils/notebooks/notebookController/notebookController"
import {
  addCellTransition,
  applyNotebookStateTransition,
  deleteCellTransition,
  duplicateCellTransition,
  moveCellDownTransition,
  moveCellUpTransition,
  setCellMaximizedTransition,
  setCellDimensionsTransition,
  setCellModeTransition,
  setLayoutModeTransition,
  updateCellTransition,
  type ApplyNotebookStateRequest,
} from "../../../src/utils/notebooks/notebookController"
import {
  generateId,
  UNVERIFIED_RUN_NOTE,
} from "../../../src/scenes/Editor/Notebook/notebookUtils"
import { MAX_ACTIVE_STATEMENT_REQUESTS } from "../../../src/utils/questdb/requestLimiter"
import { cancelHeadlessBufferRuns } from "../../../src/utils/notebooks/notebookHeadlessRun"
import type { DexieControllerDeps } from "../../../src/utils/notebooks/notebookHeadlessRun"
import {
  claimLive,
  claimMounting,
  releaseLive,
  releaseMounting,
} from "../../../src/utils/notebooks/notebookController/bufferOwnership"
import {
  beginNotebookMount,
  cancelNotebookMount,
  releaseArchivedBuffer,
  withBoundNotebookReadOnly,
} from "../../../src/utils/notebooks/notebookController"
import {
  __resetNotebookBufferQueuesForTests,
  enqueueBufferTask,
} from "../../../src/utils/notebooks/notebookBufferQueue"
import {
  __resetAgentActivityForTests,
  onAgentEdit,
} from "../../../src/utils/notebooks/agentActivity"
import { authSessionState } from "../../../src/modules/OAuth2/authSessionState"
import { SESSION_ENDED_MESSAGE } from "../../../src/modules/OAuth2/session"
import type { CellResultStatusReader } from "../../../src/scenes/Editor/Notebook/cellSizing"
import type { AgentEdit } from "../../../src/utils/notebooks/agentActivity"
import { NotebookToolError } from "../../../src/utils/notebooks/notebookToolError"
import {
  commitView,
  partsOf,
} from "../../../src/utils/notebooks/notebookDexieView"
import { db } from "../../../src/store/db"
import { bufferStore } from "../../../src/store/buffers"
import {
  loadCellSnapshot,
  pruneToRecentNotebooks,
  saveCellSnapshot,
} from "../../../src/store/notebookResults"
import {
  GLOBAL_OPTIONS_OWNER,
  loadStoredOptions,
  notebookOptionsOwner,
  saveStoredOptions,
} from "../../../src/store/notebookOptions"
import { replaceNotebookGlobals } from "../../../src/store/notebookGlobals"
import type { PreparedNotebookVariables } from "../../../src/utils/notebooks/notebookVariableOptions"
import { expressions } from "../../../src/test/variables"
import type { Client } from "../../../src/utils/questdb/client"
import {
  MAX_NOTEBOOK_CELLS,
  type AutoRefresh,
  type CellMode,
  type CellType,
  type NotebookCell,
  type NotebookViewState,
} from "../../../src/store/notebook"

const BUFFER_ID = 7

const cell = (
  id: string,
  value = "",
  overrides: Partial<NotebookCell> = {},
): NotebookCell => ({ id, position: 0, value, ...overrides })

const seedNotebook = (
  view: NotebookViewState,
  opts: { archived?: boolean } = {},
) =>
  db.buffers.put({
    id: BUFFER_ID,
    label: "nb",
    value: "",
    position: 0,
    ...(opts.archived ? { archived: true } : {}),
    notebookViewState: view,
  })

// Other stored notebooks: the recency prune keeps results of stored tabs only.
const seedOtherNotebooks = (ids: number[]) =>
  db.buffers.bulkPut(
    ids.map((id) => ({
      id,
      label: `nb ${id}`,
      value: "",
      position: id,
      notebookViewState: { cells: [cell("a", "SELECT 1")] },
    })),
  )

const persistedView = async (): Promise<NotebookViewState> => {
  const buffer = await db.buffers.get(BUFFER_ID)
  if (!buffer?.notebookViewState) throw new Error("no persisted view")
  return buffer.notebookViewState
}

// Responder-style quest stub: each queryRaw call resolves through `respond`,
// so tests control per-query outcomes and timing.
type PendingQuery = {
  sql: string
  variables?: string
  resolve: (result: unknown) => void
}

const makeQuest = (opts: { validate?: (sql: string) => unknown } = {}) => {
  const pending: PendingQuery[] = []
  const quest = {
    queryRaw: (sql: string, options?: { variables?: string }) => {
      let resolve!: (result: unknown) => void
      const promise = new Promise((res) => {
        resolve = res
      })
      pending.push({ sql, variables: options?.variables, resolve })
      return { promise, queryId: `q-${pending.length}` }
    },
    ...(opts.validate
      ? { validateQuery: (sql: string) => Promise.resolve(opts.validate!(sql)) }
      : {}),
    abort: vi.fn(),
  } as unknown as Client
  const respondNext = (result: unknown) => {
    const next = pending.shift()
    if (!next) throw new Error("no pending query")
    next.resolve(result)
  }
  return { quest, pending, respondNext }
}

const dqlResult = {
  type: "dql" as const,
  columns: [],
  dataset: [],
  count: 1,
}
const errorResult = { type: "error", error: "boom" }

// Rebuilds the ergonomic named-method API over the collapsed controller
// (mutate/readView/runCell) so these behavior tests stay focused on effects,
// not the transition-plumbing each op now goes through.
const withOps = (ctrl: NotebookController) => ({
  ...ctrl,
  addCell: (value: string, afterCellId?: string, type?: CellType) =>
    ctrl.mutate((p) =>
      addCellTransition(p, BUFFER_ID, {
        id: generateId(),
        value,
        afterCellId,
        type,
      }),
    ),
  updateCell: (
    cellId: string,
    updates: { value?: string; name?: string; autoRefresh?: AutoRefresh },
  ) => ctrl.mutate((p) => updateCellTransition(p, BUFFER_ID, cellId, updates)),
  deleteCell: (cellId: string) =>
    ctrl.mutate((p) => deleteCellTransition(p, BUFFER_ID, cellId)),
  moveCellUp: (cellId: string) =>
    ctrl.mutate((p) => moveCellUpTransition(p, BUFFER_ID, cellId)),
  moveCellDown: (cellId: string) =>
    ctrl.mutate((p) => moveCellDownTransition(p, BUFFER_ID, cellId)),
  duplicateCell: (cellId: string) =>
    ctrl.mutate((p) =>
      duplicateCellTransition(p, BUFFER_ID, cellId, generateId()),
    ),
  setLayoutMode: (mode: "list" | "grid") =>
    ctrl.mutate((p) => setLayoutModeTransition(p, mode)),
  setCellMode: (cellId: string, mode: CellMode) =>
    ctrl.mutate((p) => setCellModeTransition(p, BUFFER_ID, cellId, mode)),
  setCellMaximized: (cellId: string | null) =>
    ctrl.mutate((p) => setCellMaximizedTransition(p, BUFFER_ID, cellId)),
  applyNotebookState: (request: ApplyNotebookStateRequest) =>
    ctrl.mutate((p) => applyNotebookStateTransition(p, request, unrequested)),
})

const unrequested: CellResultStatusReader = () => "unrequested"

const makeController = (
  overrides: Partial<DexieControllerDeps> = {},
  quest?: Client,
  signal?: AbortSignal,
) =>
  withOps(
    createDexieNotebookController(
      BUFFER_ID,
      {
        isBufferClaimed: () => false,
        getQuest: () => quest,
        getBufferSeq: () => 0,
        readView: () =>
          withBoundNotebookReadOnly(BUFFER_ID, (view) => Promise.resolve(view)),
        ...overrides,
      },
      signal,
    ),
  )

beforeEach(async () => {
  __resetNotebookBufferQueuesForTests()
  __resetNotebookDexieControllerForTests()
  __resetAgentActivityForTests()
  clearStatementClassCache()
  await db.buffers.clear()
  await db.notebook_results.clear()
  await db.notebook_options.clear()
  await db.notebook_globals.clear()
})

describe("createDexieNotebookController — structural edits", () => {
  it("does not commit a mutation cancelled while waiting in the queue", async () => {
    // Given a passive update waiting behind another task for the same notebook
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const blocker = enqueueBufferTask(BUFFER_ID, () => gate)
    const abort = new AbortController()
    const controller = makeController({}, undefined, abort.signal)
    const seen: AgentEdit[] = []
    onAgentEdit((event) => seen.push(event))
    const update = controller.updateCell("a", { value: "SELECT 2" })

    // When the operation is cancelled before it reaches the front
    abort.abort()
    release()
    await blocker

    // Then no write or agent activity is produced
    await expect(update).rejects.toMatchObject({ name: "AbortError" })
    expect((await persistedView()).cells[0].value).toBe("SELECT 1")
    expect(seen).toEqual([])
  })

  it("addCell persists the new cell after the anchor", async () => {
    // Given a persisted notebook with one cell
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const controller = makeController()
    // When the agent adds a cell after it
    const id = await controller.addCell("SELECT 2", "a")
    // Then the durable buffer holds both, in order
    const view = await persistedView()
    expect(view.cells.map((c) => c.id)).toEqual(["a", id])
    expect(view.cells[1].value).toBe("SELECT 2")
  })

  it("addCell in grid mode seeds a layout entry below existing cells", async () => {
    // Given a grid notebook with an existing layout entry
    await seedNotebook({
      cells: [cell("a")],
      settings: {
        layoutMode: "grid",
        layout: [{ i: "a", x: 0, y: 0, w: 12, h: 4 }],
      },
    })
    const controller = makeController()
    // When a cell is added
    const id = await controller.addCell("SELECT 2")
    // Then it lands below the lowest entry with the h=1 sentinel
    const view = await persistedView()
    expect(view.settings?.layout).toContainEqual({
      i: id,
      x: 0,
      y: 4,
      w: 12,
      h: 1,
    })
  })

  it("addCell enforces the cell cap inside the queued transition", async () => {
    // Given a notebook already at the cap
    await seedNotebook({
      cells: Array.from({ length: MAX_NOTEBOOK_CELLS }, (_, i) =>
        cell(`c${i}`),
      ),
    })
    const controller = makeController()
    // When another cell is added
    // Then the op is rejected and nothing is persisted
    await expect(controller.addCell("SELECT 1")).rejects.toMatchObject({
      code: "cell_limit",
    })
    expect((await persistedView()).cells).toHaveLength(MAX_NOTEBOOK_CELLS)
  })

  it("updateCell patches only the target cell", async () => {
    // Given two persisted cells
    await seedNotebook({ cells: [cell("a", "old"), cell("b", "keep")] })
    const controller = makeController()
    // When one is updated
    await controller.updateCell("a", { value: "new", name: "Renamed" })
    // Then only that cell changed
    const view = await persistedView()
    expect(view.cells[0]).toMatchObject({ value: "new", name: "Renamed" })
    expect(view.cells[1].value).toBe("keep")
  })

  it("updateCell deletes a snapshot when none of its statements match", async () => {
    // Given a two-statement cell with a snapshot for both statements
    await seedNotebook({
      cells: [cell("a", "select 1; select 2", { lastRunStatus: "success" })],
    })
    await saveCellSnapshot({
      bufferId: BUFFER_ID,
      cellId: "a",
      results: [
        { ...dqlResult, query: "select 1" },
        { ...dqlResult, query: "select 2" },
      ],
      savedAt: 1,
    })
    const controller = makeController()

    // When the cell is rewritten so neither statement survives
    await controller.updateCell("a", { value: "select 12; select 3" })

    // Then the snapshot is deleted
    expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeUndefined()
  })

  it("updateCell keeps a snapshot with a normalized statement match", async () => {
    // Given a cell with a snapshot for its single statement
    await seedNotebook({
      cells: [
        cell("a", "select * from trades where sym = 'A'", {
          lastRunStatus: "success",
        }),
      ],
    })
    await saveCellSnapshot({
      bufferId: BUFFER_ID,
      cellId: "a",
      results: [
        {
          ...dqlResult,
          query: "select * from trades where sym = 'A'",
        },
      ],
      savedAt: 1,
    })
    const controller = makeController()

    // When the statement gains surrounding whitespace and a second one is appended
    await controller.updateCell("a", {
      value: "  select * from trades where sym = 'A' ;\nselect 3",
    })

    // Then the snapshot survives
    expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeDefined()
  })

  it("updateCell deletes a matching snapshot that contains only placeholders", async () => {
    // Given a cell whose snapshot holds only a running placeholder
    await seedNotebook({
      cells: [cell("a", "select 1", { lastRunStatus: "success" })],
    })
    await saveCellSnapshot({
      bufferId: BUFFER_ID,
      cellId: "a",
      results: [{ type: "running", query: "select 1" }],
      savedAt: 1,
    })
    const controller = makeController()

    // When the statement is reformatted without changing its meaning
    await controller.updateCell("a", { value: "SELECT\n  1" })

    // Then the placeholder-only snapshot is deleted
    expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeUndefined()
  })

  it("apply deletes a snapshot when none of its statements match", async () => {
    // Given a cell with a snapshot for its statement
    await seedNotebook({
      cells: [cell("a", "select 1", { lastRunStatus: "success" })],
    })
    await saveCellSnapshot({
      bufferId: BUFFER_ID,
      cellId: "a",
      results: [{ ...dqlResult, query: "select 1" }],
      savedAt: 1,
    })
    const controller = makeController()

    // When an apply rewrites the statement
    await controller.applyNotebookState({
      cells: [{ id: "a", value: "select 2" }],
    })

    // Then the snapshot is deleted
    expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeUndefined()
  })

  it("apply reports a snapshot result its rewrite cleared", async () => {
    // Given a passive cell whose result lives only in its snapshot
    await seedNotebook({
      cells: [cell("a", "select 1", { lastRunStatus: "success" })],
    })
    await saveCellSnapshot({
      bufferId: BUFFER_ID,
      cellId: "a",
      results: [{ ...dqlResult, query: "select 1" }],
      savedAt: 1,
    })
    const controller = makeController()

    // When an apply rewrites its only statement
    const out = await controller.applyNotebookState({
      cells: [{ id: "a", value: "select 2" }],
    })

    // Then the cell is reported as cleared
    expect(out.resultsCleared).toEqual(["a"])
  })

  it("apply does not report a snapshot result that keeps a statement", async () => {
    // Given a passive cell whose snapshot holds two statements
    await seedNotebook({
      cells: [cell("a", "select 1; select 2", { lastRunStatus: "success" })],
    })
    await saveCellSnapshot({
      bufferId: BUFFER_ID,
      cellId: "a",
      results: [
        { ...dqlResult, query: "select 1" },
        { ...dqlResult, query: "select 2" },
      ],
      savedAt: 1,
    })
    const controller = makeController()

    // When an apply rewrites only the second statement
    const out = await controller.applyNotebookState({
      cells: [{ id: "a", value: "select 1; select 3" }],
    })

    // Then the cell keeps its snapshot and is not reported
    expect(out.resultsCleared).toEqual([])
    expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeDefined()
  })

  it("apply keeps a legacy snapshot whose query holds the raw cell text", async () => {
    // Given a passive cell whose legacy snapshot stored the whole cell text, comment included
    await seedNotebook({
      cells: [cell("a", "-- note\nselect 1", { lastRunStatus: "success" })],
    })
    await saveCellSnapshot({
      bufferId: BUFFER_ID,
      cellId: "a",
      results: [{ ...dqlResult, query: "-- note\nselect 1" }],
      savedAt: 1,
    })
    const controller = makeController()

    // When an apply edits only the comment
    const out = await controller.applyNotebookState({
      cells: [{ id: "a", value: "-- note2\nselect 1" }],
    })

    // Then the snapshot survives for hydration and is not reported
    expect(out.resultsCleared).toEqual([])
    expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeDefined()
  })

  it("updateCell rejects an unknown cell with a typed error", async () => {
    // Given a notebook without cell "ghost"
    await seedNotebook({ cells: [cell("a")] })
    const controller = makeController()
    // When it is updated, then the typed error surfaces
    await expect(
      controller.updateCell("ghost", { value: "x" }),
    ).rejects.toMatchObject({ code: "unknown_cell" })
  })

  it("deleteCell removes the cell, clears stale focus/maximize, and drops its snapshot", async () => {
    // Given a notebook where the doomed cell is focused, maximized, and has a snapshot
    await seedNotebook({
      cells: [cell("a"), cell("b")],
      focusedCellId: "a",
      maximizedCellId: "a",
    })
    await saveCellSnapshot({
      bufferId: BUFFER_ID,
      cellId: "a",
      results: [],
      savedAt: 1,
    })
    const controller = makeController()
    // When the agent deletes it
    await controller.deleteCell("a")
    // Then the persisted view and the snapshot store no longer reference it
    const view = await persistedView()
    expect(view.cells.map((c) => c.id)).toEqual(["b"])
    expect(view.focusedCellId).toBeUndefined()
    expect(view.maximizedCellId).toBeUndefined()
    expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeUndefined()
  })

  it("view editor deletes a marker-less cell snapshot", async () => {
    // Given a result-only cell with a snapshot but no run marker
    await seedNotebook({
      cells: [cell("a", "SELECT 1", { paneView: "result" })],
    })
    await saveCellSnapshot({
      bufferId: BUFFER_ID,
      cellId: "a",
      results: [],
      savedAt: 1,
    })
    const controller = makeController()

    // When an agent asks for the editor-only view
    await controller.mutate((parts) =>
      setCellDimensionsTransition(parts, BUFFER_ID, "a", {
        view: "editor",
      }),
    )

    // Then the snapshot is deleted
    await vi.waitFor(async () => {
      expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeUndefined()
    })
  })

  it("apply editor-only deletes a marker-less cell snapshot", async () => {
    // Given a result-only cell with a snapshot but no run marker
    await seedNotebook({
      cells: [cell("a", "SELECT 1", { paneView: "result" })],
    })
    await saveCellSnapshot({
      bufferId: BUFFER_ID,
      cellId: "a",
      results: [],
      savedAt: 1,
    })
    const controller = makeController()

    // When an apply requests the editor-only view
    await controller.applyNotebookState({
      cells: [{ id: "a", preserveValue: true, view: "editor" }],
    })

    // Then the snapshot is deleted
    await vi.waitFor(async () => {
      expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeUndefined()
    })
  })

  it("moveCellUp / moveCellDown swap positions durably", async () => {
    // Given two cells
    await seedNotebook({ cells: [cell("a"), cell("b")] })
    const controller = makeController()
    // When they are moved, then each order lands in the durable buffer
    await controller.moveCellDown("a")
    expect((await persistedView()).cells.map((c) => c.id)).toEqual(["b", "a"])
    await controller.moveCellUp("a")
    expect((await persistedView()).cells.map((c) => c.id)).toEqual(["a", "b"])
  })

  it("duplicateCell copies the value, drops the result, and copies the grid slot", async () => {
    // Given a grid notebook whose source cell has a position
    await seedNotebook({
      cells: [cell("a", "SELECT 1", { lastRunStatus: "success" })],
      settings: {
        layoutMode: "grid",
        layout: [{ i: "a", x: 3, y: 2, w: 6, h: 4 }],
      },
    })
    const controller = makeController()
    // When it is duplicated
    const newId = await controller.duplicateCell("a")
    // Then the copy carries value + run status (never the result) and the slot
    const view = await persistedView()
    const copy = view.cells.find((c) => c.id === newId)
    expect(copy).toMatchObject({ value: "SELECT 1", lastRunStatus: "success" })
    expect(copy?.result).toBeUndefined()
    expect(view.settings?.layout).toContainEqual({
      i: newId,
      x: 3,
      y: 2,
      w: 6,
      h: 4,
    })
  })
})

describe("createDexieNotebookController — settings & layout", () => {
  it("setLayoutMode persists a settings patch", async () => {
    // Given a persisted notebook
    await seedNotebook({ cells: [cell("a")] })
    const controller = makeController()
    // When a settings-level op runs, then the patch lands durably
    await controller.setLayoutMode("grid")
    const view = await persistedView()
    expect(view.settings?.layoutMode).toBe("grid")
  })

  it("setCellMode draw seeds the chart bottom height and preserves preference", async () => {
    // Given a run cell whose user prefers the result-only view
    await seedNotebook({
      cells: [cell("a", "SELECT 1", { paneView: "result" })],
    })
    const controller = makeController()

    // When the cell switches to draw
    await controller.setCellMode("a", "draw")

    // Then the chart height is seeded and the pane preference is not rewritten
    const view = await persistedView()
    expect(view.cells[0]).toMatchObject({
      mode: "draw",
      bottomHeight: 350,
      paneView: "result",
    })
  })

  it("setCellMaximized validates the target and persists it", async () => {
    // Given one cell; when maximize is set/cleared/mistargeted, then each
    // outcome is persisted or rejected accordingly
    await seedNotebook({ cells: [cell("a")] })
    const controller = makeController()
    await controller.setCellMaximized("a")
    expect((await persistedView()).maximizedCellId).toBe("a")
    await controller.setCellMaximized(null)
    expect((await persistedView()).maximizedCellId).toBeUndefined()
    await expect(controller.setCellMaximized("ghost")).rejects.toMatchObject({
      code: "unknown_cell",
    })
  })
})

describe("createDexieNotebookController — applyNotebookState", () => {
  it("applies the full request and reports the diff", async () => {
    // Given a one-cell notebook; when a grid-mode full-state apply lands,
    // then cells, mode, and layout persist and the diff names the addition
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const controller = makeController()
    const out = await controller.applyNotebookState({
      layoutMode: "grid",
      cells: [{ id: "a", preserveValue: true }, { value: "SELECT 2" }],
    })
    expect(out.applied.added).toHaveLength(1)
    const view = await persistedView()
    expect(view.cells).toHaveLength(2)
    expect(view.settings?.layoutMode).toBe("grid")
    expect(view.settings?.layout).toHaveLength(2)
  })

  it("clears a focusedCellId whose cell the apply dropped", async () => {
    // Given the focused cell is about to be replaced wholesale
    await seedNotebook({
      cells: [cell("a", "SELECT 1")],
      focusedCellId: "a",
    })
    const controller = makeController()
    // When a full-state apply drops it
    await controller.applyNotebookState({ cells: [{ value: "SELECT 2" }] })
    // Then no ghost focus target survives for the next mount's scroll
    expect((await persistedView()).focusedCellId).toBeUndefined()
  })

  it("is all-or-nothing: a validation failure persists nothing", async () => {
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const controller = makeController()
    // preserve_value for a cell id that does not exist → buildAppliedCells throws
    await expect(
      controller.applyNotebookState({
        cells: [{ id: "ghost", preserveValue: true }],
      }),
    ).rejects.toThrow()
    const view = await persistedView()
    expect(view.cells.map((c) => c.id)).toEqual(["a"])
  })
})

describe("createDexieNotebookController — lifecycle & concurrency", () => {
  it("surfaces deleted / archived / non-notebook buffers as typed errors", async () => {
    const controller = makeController()
    await expect(controller.setLayoutMode("list")).rejects.toMatchObject({
      code: "deleted",
    })
    await seedNotebook({ cells: [] }, { archived: true })
    await expect(controller.setLayoutMode("list")).rejects.toMatchObject({
      code: "archived",
    })
    await db.buffers.put({
      id: BUFFER_ID,
      label: "sql",
      value: "",
      position: 0,
    })
    await expect(controller.setLayoutMode("list")).rejects.toMatchObject({
      code: "not_a_notebook",
    })
  })

  type Edit = (
    controller: ReturnType<typeof makeController>,
  ) => Promise<unknown>
  const EDITS: Record<string, Edit> = {
    updateCell: (controller) =>
      controller.updateCell("a", { value: "SELECT 2" }),
    addCell: (controller) => controller.addCell("SELECT 3", "a"),
    "applyNotebookState with new variables": (controller) =>
      controller.applyNotebookState({
        variables: [{ name: "sym", kind: "expression", value: "'AAPL'" }],
        cells: [{ id: "a", value: "SELECT @sym" }],
      }),
  }
  // Closing or deleting a tab does not wait in the notebook's edit queue.
  const ROW_CHANGES = {
    archived: () => {
      const { getById } = bufferStore
      return vi.spyOn(bufferStore, "getById").mockImplementationOnce((id) =>
        getById(id).then(async (buffer) => {
          await db.buffers.update(id, { archived: true })
          return buffer
        }),
      )
    },
    deleted: () => vi.spyOn(bufferStore, "update").mockResolvedValue(0),
  }

  it.each(
    (["archived", "deleted"] as const).flatMap((code) =>
      Object.entries(EDITS).map(([name, edit]) => ({ code, name, edit })),
    ),
  )(
    "reports the notebook $code when that happens between the read and write of $name",
    async ({ code, edit }) => {
      // Given a notebook whose row changes underneath the queued transition
      await seedNotebook({ cells: [cell("a", "SELECT 1")] })
      const before = await persistedView()
      const controller = makeController()
      const spy = ROW_CHANGES[code]()
      try {
        // When the edit commits against that row
        // Then it is refused with what happened, and the notebook is unchanged
        await expect(edit(controller)).rejects.toMatchObject({ code })
      } finally {
        spy.mockRestore()
      }
      expect(await persistedView()).toEqual(before)
    },
  )

  it("concurrent mutations serialize — no lost update", async () => {
    // Given a one-cell notebook
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const controller = makeController()
    // When two mutations are fired without awaiting in between
    const [idB, idC] = await Promise.all([
      controller.addCell("SELECT 2"),
      controller.addCell("SELECT 3"),
    ])
    // Then both writes landed
    const view = await persistedView()
    expect(view.cells.map((c) => c.id)).toEqual(["a", idB, idC])
  })

  it("emits one agent-edit event per mutation, naming the touched cell", async () => {
    await seedNotebook({ cells: [cell("a")] })
    const seen: AgentEdit[] = []
    onAgentEdit((e) => seen.push(e))
    const controller = makeController()
    const id = await controller.addCell("SELECT 2")
    await controller.updateCell("a", { value: "SELECT 9" })
    await controller.deleteCell(id)
    expect(seen).toEqual([
      { bufferId: BUFFER_ID, cellId: id },
      { bufferId: BUFFER_ID, cellId: "a" },
      { bufferId: BUFFER_ID },
    ])
  })

  it("does not emit an agent-edit event when the mutation fails", async () => {
    await seedNotebook({ cells: [cell("a")] })
    const seen: AgentEdit[] = []
    onAgentEdit((e) => seen.push(e))
    const controller = makeController()
    await expect(
      controller.updateCell("ghost", { value: "x" }),
    ).rejects.toBeInstanceOf(NotebookToolError)
    expect(seen).toEqual([])
  })

  it("rejects a mutation when the buffer is claimed, instead of writing behind the mount seed", async () => {
    // Given a notebook whose provider is mounting (the user just opened it)
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const controller = makeController({ isBufferClaimed: () => true })
    // When the agent's queued edit would land after the seed read
    // Then it is refused with a retryable typed error and nothing changed
    await expect(
      controller.updateCell("a", { value: "SELECT 2" }),
    ).rejects.toMatchObject({ code: "mounted_mid_edit" })
    expect((await persistedView()).cells[0].value).toBe("SELECT 1")
  })

  it("rejects deleteCell when the buffer is claimed, keeping the cell and its snapshot", async () => {
    // Given a mounting notebook whose cell has a persisted snapshot
    await seedNotebook({ cells: [cell("a"), cell("b")] })
    await saveCellSnapshot({
      bufferId: BUFFER_ID,
      cellId: "a",
      results: [],
      savedAt: 1,
    })
    const controller = makeController({ isBufferClaimed: () => true })
    // When the agent's delete would land after the seed read
    await expect(controller.deleteCell("a")).rejects.toMatchObject({
      code: "mounted_mid_edit",
    })
    // Then the cell and its snapshot survive
    expect((await persistedView()).cells.map((c) => c.id)).toEqual(["a", "b"])
    expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeDefined()
  })

  it("refuses to delete the only cell inside the queued task, keeping its snapshot", async () => {
    // Given a single-cell notebook (a concurrent delete already removed the
    // sibling that the caller's guard read still saw)
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    await saveCellSnapshot({
      bufferId: BUFFER_ID,
      cellId: "a",
      results: [],
      savedAt: 1,
    })
    const controller = makeController()
    // When the delete lands
    await expect(controller.deleteCell("a")).rejects.toMatchObject({
      code: "last_cell",
    })
    // Then the cell stays and its persisted results were not wiped
    expect((await persistedView()).cells.map((c) => c.id)).toEqual(["a"])
    expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeDefined()
  })
})

describe("createDexieNotebookController — runCell", () => {
  it("persists the run result, lastRunStatus, and the result snapshot", async () => {
    // Given a background notebook with one SQL cell
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const { quest, respondNext } = makeQuest()
    const controller = makeController({}, quest)
    // When the agent runs it and the query succeeds
    const pending = controller.runCell("a")
    await vi.waitFor(() => respondNext(dqlResult))
    const summary = await pending
    // Then the agent sees success and the durable state reflects the run
    expect(summary).toMatchObject({ success: true, queryCount: 1 })
    const view = await persistedView()
    expect(view.cells[0].lastRunStatus).toBe("success")
    expect(view.cells[0].result).toBeUndefined()
    const snapshot = await loadCellSnapshot(BUFFER_ID, "a")
    expect(snapshot?.results?.[0]).toMatchObject({ type: "dql" })
  })

  it("falls back to a sequential stop-on-error script when classification is unavailable", async () => {
    // The mock quest has no validateQuery — an unknown class never selects
    // the parallel strategy.
    await seedNotebook({ cells: [cell("a", "SELECT 1; SELECT 2; SELECT 3")] })
    const { quest, respondNext } = makeQuest()
    const controller = makeController({}, quest)
    const pending = controller.runCell("a")
    await vi.waitFor(() => respondNext(dqlResult))
    await vi.waitFor(() => respondNext(errorResult))
    const summary = await pending
    expect(summary.success).toBe(false)
    expect(summary.results).toEqual(["success", "ERROR: boom", "cancelled"])
  })

  const dqlValidation = {
    query: "q",
    columns: [{ name: "x", type: "INT" }],
    timestamp: 0,
  }

  it.each([
    ["an agent's auto-run", { kind: "autoRun" } as const, 1],
    [
      "the console's own dashboard run",
      { kind: "autoRun", initiator: "user" } as const,
      0,
    ],
  ])(
    "reports %s as an agent change only when the agent started it",
    async (_, gate, agentEdits) => {
      await seedNotebook({ cells: [cell("a", "SELECT 1")] })
      const { quest, respondNext } = makeQuest({
        validate: () => dqlValidation,
      })
      const controller = makeController({}, quest)
      const seen: AgentEdit[] = []
      onAgentEdit((e) => seen.push(e))

      const run = controller.runCell("a", undefined, undefined, gate)
      await vi.waitFor(() => respondNext(dqlResult))

      expect((await run).success).toBe(true)
      expect((await persistedView()).cells[0].lastRunStatus).toBe("success")
      expect(seen).toHaveLength(agentEdits)
    },
  )

  it("runs a non-write multi-statement cell in parallel — one failure skips nothing", async () => {
    // Given a classified all-DQL script
    await seedNotebook({ cells: [cell("a", "SELECT 1; SELECT 2; SELECT 3")] })
    const { quest, pending, respondNext } = makeQuest({
      validate: () => dqlValidation,
    })
    const controller = makeController({}, quest)

    // When it runs, every statement launches together
    const run = controller.runCell("a")
    await vi.waitFor(() => {
      if (pending.length < 3) throw new Error("not all launched")
    })

    // And the middle one fails while its siblings succeed
    respondNext(dqlResult)
    respondNext(errorResult)
    respondNext(dqlResult)
    const summary = await run

    // Then the failure skips nothing — no cancelled remainder
    expect(summary.success).toBe(false)
    expect(summary.results).toEqual(["success", "ERROR: boom", "success"])
  })

  it("skips an invalid statement with its validation error and runs its siblings", async () => {
    // Given a script whose second statement fails validation
    await seedNotebook({ cells: [cell("a", "SELECT 1; SELECT bad_col")] })
    const { quest, pending, respondNext } = makeQuest({
      validate: (sql) =>
        sql.includes("bad_col")
          ? { query: sql, position: 0, error: "column not found" }
          : dqlValidation,
    })
    const controller = makeController({}, quest)

    // When it runs
    const run = controller.runCell("a")
    await vi.waitFor(() => {
      if (pending.length < 1) throw new Error("sibling not launched")
    })
    respondNext(dqlResult)
    const summary = await run

    // Then the invalid statement never executed; its slot carries the error
    expect(summary.results).toEqual(["success", "ERROR: column not found"])
    expect(pending).toHaveLength(0)
  })

  it("autoRun gate skips a write cell at the barrier", async () => {
    // Given an auto-run of a DML cell
    await seedNotebook({ cells: [cell("a", "INSERT INTO t VALUES (1)")] })
    const { quest, pending } = makeQuest({
      validate: () => ({ queryType: "INSERT" }),
    })
    const controller = makeController({}, quest)

    // When the gated run reaches the barrier
    const summary = await controller.runCell("a", undefined, undefined, {
      kind: "autoRun",
    })

    // Then it skips without executing anything
    expect(summary.skipped).toMatch(/AUTO_RUN_SKIPPED/)
    expect(pending).toHaveLength(0)
  })

  it("a skipped newer claim does not supersede an in-flight run", async () => {
    // Given an explicit write that has passed its barrier and reached the server
    await seedNotebook({ cells: [cell("a", "INSERT INTO t VALUES (1)")] })
    const {
      quest,
      pending: inFlight,
      respondNext,
    } = makeQuest({
      validate: () => ({ queryType: "INSERT" }),
    })
    const controller = makeController({}, quest)
    const explicit = controller.runCell("a", undefined, undefined, {
      kind: "explicit",
      permissions: { grantSchemaAccess: true, read: true, write: true },
    })
    await vi.waitFor(() => {
      if (inFlight.length !== 1) throw new Error("write not in flight")
    })

    // When a newer auto-run claims the same cell and its barrier skips the write
    const autoRun = await controller.runCell("a", undefined, undefined, {
      kind: "autoRun",
    })

    // Then the skipped claim never launches and the write keeps its authority
    expect(autoRun.skipped).toMatch(/AUTO_RUN_SKIPPED/)
    expect(inFlight).toHaveLength(1)

    respondNext({ type: "dml" })
    expect(await explicit).toMatchObject({ success: true, queryCount: 1 })
    expect((await persistedView()).cells[0].lastRunStatus).toBe("success")
  })

  it("explicit gate denies a write without the write permission at the barrier", async () => {
    await seedNotebook({ cells: [cell("a", "INSERT INTO t VALUES (1)")] })
    const { quest, pending } = makeQuest({
      validate: () => ({ queryType: "INSERT" }),
    })
    const controller = makeController({}, quest)

    const summary = await controller.runCell(
      "a",
      undefined,
      "INSERT INTO t VALUES (1)",
      {
        kind: "explicit",
        permissions: { grantSchemaAccess: true, read: true, write: false },
      },
    )

    expect(summary.denied).toMatch(/'write' permission/)
    expect(pending).toHaveLength(0)
  })

  it("explicit gate without write fails closed when classification is unreachable", async () => {
    await seedNotebook({ cells: [cell("a", "SELECT 42 FROM never_cached")] })
    const { quest, pending } = makeQuest({
      validate: () => {
        throw new Error("network down")
      },
    })
    const controller = makeController({}, quest)

    const summary = await controller.runCell(
      "a",
      undefined,
      "SELECT 42 FROM never_cached",
      {
        kind: "explicit",
        permissions: { grantSchemaAccess: true, read: true, write: false },
      },
    )

    expect(summary.denied).toMatch(/could not classify/)
    expect(pending).toHaveLength(0)
  })

  it("records a NOTICE result as a DQL with the notice attached", async () => {
    // Given a background run whose statement returns a notice + result set
    await seedNotebook({ cells: [cell("a", "ALTER TABLE t CONVERT")] })
    const { quest, respondNext } = makeQuest()
    const controller = makeController({}, quest)
    const pending = controller.runCell("a")
    // When the server responds with a notice-carrying payload
    await vi.waitFor(() =>
      respondNext({
        type: "notice",
        notice: "partition converted",
        columns: [{ name: "x", type: "INT" }],
        dataset: [[1]],
        count: 1,
      }),
    )
    const summary = await pending
    // Then the run succeeds, the agent sees the notice, and the persisted
    // snapshot keeps the rows + notice for the next mount
    expect(summary.success).toBe(true)
    expect(summary.results).toEqual(["success (NOTICE: partition converted)"])
    expect((await persistedView()).cells[0].lastRunStatus).toBe("success")
    const snapshot = await loadCellSnapshot(BUFFER_ID, "a")
    expect(snapshot?.results?.[0]).toMatchObject({
      type: "dql",
      notice: "partition converted",
    })
  })

  it("never executes a markdown cell", async () => {
    await seedNotebook({
      cells: [cell("a", "# prose", { type: "markdown" })],
    })
    const { quest, pending } = makeQuest()
    const controller = makeController({}, quest)
    const summary = await controller.runCell("a")
    expect(summary).toEqual({ success: false, queryCount: 0, results: [] })
    expect(pending).toHaveLength(0)
  })

  it("throws workspace_unavailable when the agent runtime is not registered", async () => {
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const controller = makeController({ getQuest: () => undefined })
    await expect(controller.runCell("a")).rejects.toMatchObject({
      code: "workspace_unavailable",
    })
  })

  it("parallel runs on different cells both record their results", async () => {
    // Given two SQL cells
    await seedNotebook({
      cells: [cell("a", "SELECT 1"), cell("b", "SELECT 2")],
    })
    const { quest, pending, respondNext } = makeQuest()
    const controller = makeController({}, quest)
    // When both run concurrently (the queue is released during execution)
    const runA = controller.runCell("a")
    const runB = controller.runCell("b")
    await vi.waitFor(() => {
      if (pending.length < 2) throw new Error("not both in flight")
    })
    respondNext(dqlResult)
    respondNext(dqlResult)
    const [summaryA, summaryB] = await Promise.all([runA, runB])
    // Then neither commit erased the other
    expect(summaryA.success).toBe(true)
    expect(summaryB.success).toBe(true)
    const view = await persistedView()
    expect(view.cells.map((c) => c.lastRunStatus)).toEqual([
      "success",
      "success",
    ])
  })

  it("drops the write and reports unverified when the buffer is claimed mid-run", async () => {
    // Given a run in flight on a background notebook
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const { quest, respondNext } = makeQuest()
    let claimed = false
    const controller = makeController({ isBufferClaimed: () => claimed }, quest)
    const pending = controller.runCell("a")
    // When the user opens the tab before the query completes
    claimed = true
    await vi.waitFor(() => respondNext(dqlResult))
    const summary = await pending
    // Then the result is reported unverified and neither the buffer nor the
    // snapshot store was touched
    expect(summary.unverified).toBe(true)
    expect(summary.note).toMatch(/opened this notebook/)
    expect(summary.interruption).toBe("mounted")
    expect((await persistedView()).cells[0].lastRunStatus).toBeUndefined()
    expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeUndefined()
  })

  it("drops the result and reports unverified when the user changed the notebook mid-run", async () => {
    // Given a run in flight on a background notebook
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const { quest, pending: inFlight, respondNext } = makeQuest()
    let seq = 0
    const controller = makeController({ getBufferSeq: () => seq }, quest)
    const run = controller.runCell("a")
    await vi.waitFor(() => {
      if (inFlight.length === 0) throw new Error("not in flight")
    })
    // When the user visits the notebook and edits it while the query runs
    seq = 1
    respondNext(dqlResult)
    const summary = await run
    // Then the stale result is reported unverified and nothing was recorded
    expect(summary.unverified).toBe(true)
    expect(summary.note).toMatch(/changed this notebook/)
    expect(summary.interruption).toBe("user_changed")
    expect((await persistedView()).cells[0].lastRunStatus).toBeUndefined()
    expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeUndefined()
  })

  // What a statement in flight settles with once logout ended the session.
  const sessionEnded = {
    type: "error",
    error: SESSION_ENDED_MESSAGE,
    sessionEnded: true,
  }
  const INTERRUPTED =
    "Interrupted when your previous session ended. The query may have executed; verify its outcome before running it again."
  const NOT_EXECUTED =
    "Not executed: your previous session ended without running this query."

  it("records a statement that the end of the session interrupted as unverified", async () => {
    // Given a write in flight on a background notebook with a recorded run
    await seedNotebook({
      cells: [
        cell("a", "INSERT INTO t VALUES (1)", { lastRunStatus: "success" }),
      ],
    })
    const { quest, pending: inFlight, respondNext } = makeQuest()
    const controller = makeController({}, quest)
    const run = controller.runCell("a")
    await vi.waitFor(() => {
      if (inFlight.length === 0) throw new Error("not in flight")
    })

    // When logout ends the session and the aborted request settles
    authSessionState.endSession()
    respondNext(sessionEnded)
    const summary = await run

    // Then the run replaces the previous one on record, and its outcome is
    // unverified: the write may have committed
    expect(summary).toMatchObject({
      success: false,
      results: [`ERROR: ${INTERRUPTED}`],
      unverified: true,
      note: UNVERIFIED_RUN_NOTE,
    })
    expect((await persistedView()).cells[0]).toMatchObject({
      lastRunStatus: "error",
      lastRunError: INTERRUPTED,
    })
    expect((await loadCellSnapshot(BUFFER_ID, "a"))?.results).toEqual([
      expect.objectContaining({
        type: "error",
        error: INTERRUPTED,
        sessionEnded: true,
      }),
    ])
  })

  it("records the statements that committed before the session ended", async () => {
    // Given a write script on a background notebook with a recorded run,
    // whose first write commits
    await seedNotebook({
      cells: [
        cell("a", "INSERT INTO t VALUES (1); INSERT INTO t VALUES (2)", {
          lastRunStatus: "success",
        }),
      ],
    })
    const { quest, pending: inFlight, respondNext } = makeQuest()
    const controller = makeController({}, quest)
    const run = controller.runCell("a")
    await vi.waitFor(() => respondNext({ type: "dml" }))
    await vi.waitFor(() => {
      if (inFlight.length === 0) throw new Error("second not in flight")
    })

    // When logout ends the session while the second write runs
    authSessionState.endSession()
    respondNext(sessionEnded)
    const summary = await run

    // Then the committed write is on record, so it isn't repeated, and the
    // interrupted one is unverified
    expect(summary).toMatchObject({
      results: ["success", `ERROR: ${INTERRUPTED}`],
      unverified: true,
    })
    expect((await persistedView()).cells[0].lastRunStatus).toBe("error")
    expect((await loadCellSnapshot(BUFFER_ID, "a"))?.results).toEqual([
      expect.objectContaining({
        type: "dml",
        query: "INSERT INTO t VALUES (1)",
      }),
      expect.objectContaining({
        type: "error",
        query: "INSERT INTO t VALUES (2)",
        sessionEnded: true,
      }),
    ])
  })

  it("sends no statement of a run after its session ended", async () => {
    // Given a write script whose first write is in flight
    await seedNotebook({
      cells: [
        cell(
          "a",
          "INSERT INTO t VALUES (1); INSERT INTO t VALUES (2); INSERT INTO t VALUES (3)",
        ),
      ],
    })
    const { quest, pending: inFlight, respondNext } = makeQuest()
    const controller = makeController({}, quest)
    const run = controller.runCell("a")
    await vi.waitFor(() => {
      if (inFlight.length === 0) throw new Error("not in flight")
    })

    // When the first write commits, but the session ends before the next one
    // is sent
    respondNext({ type: "dml" })
    authSessionState.endSession()
    const summary = await run

    // Then the next one is never sent, and is recorded as not executed
    expect(inFlight).toHaveLength(0)
    expect(summary.results).toEqual([
      "success",
      `ERROR: ${NOT_EXECUTED}`,
      "cancelled",
    ])
    expect(summary.unverified).toBeUndefined()
    expect((await persistedView()).cells[0]).toMatchObject({
      lastRunStatus: "error",
      lastRunError: NOT_EXECUTED,
    })
  })

  it.each([
    {
      run: "an agent's gated read",
      statements: ["SELECT 1"],
      gate: {
        kind: "explicit" as const,
        permissions: { grantSchemaAccess: true, read: true, write: false },
      },
    },
    {
      run: "a read-only script with more statements than can run at once",
      statements: Array.from(
        { length: MAX_ACTIVE_STATEMENT_REQUESTS + 1 },
        (_, index) => `SELECT ${index}`,
      ),
      gate: undefined,
    },
  ])(
    "keeps the previous run and its rows when the session ends during $run",
    async ({ statements, gate }) => {
      // Given a read-only run on a cell whose previous run is on record
      await seedNotebook({
        cells: [cell("a", statements.join("; "), { lastRunStatus: "success" })],
      })
      const previousRows = [{ ...dqlResult, query: "SELECT 0" }]
      await saveCellSnapshot({
        bufferId: BUFFER_ID,
        cellId: "a",
        results: previousRows,
        savedAt: 1,
      })
      const { quest, pending: inFlight } = makeQuest({
        validate: () => dqlValidation,
      })
      const controller = makeController({}, quest)
      const run = controller.runCell("a", undefined, undefined, gate)
      const running = Math.min(statements.length, MAX_ACTIVE_STATEMENT_REQUESTS)
      await vi.waitFor(() => {
        if (inFlight.length < running) throw new Error("not all running")
      })

      // When logout ends the session, and the reads it aborted settle
      authSessionState.endSession()
      inFlight.splice(0).forEach(({ resolve }) => resolve(sessionEnded))
      const summary = await run

      // Then a statement waiting for a request slot is never sent, and the
      // interrupted reads don't replace the previous run or its rows
      expect(inFlight).toHaveLength(0)
      expect(summary).toMatchObject({
        success: false,
        unverified: true,
        cancelled: "cancelled",
      })
      expect(summary.note).toMatch(/not recorded/)
      expect((await persistedView()).cells[0].lastRunStatus).toBe("success")
      expect((await loadCellSnapshot(BUFFER_ID, "a"))?.results).toEqual(
        previousRows,
      )
    },
  )

  it("cancels a run that has not launched when the session ends", async () => {
    // Given an auto-run held at validation, on a cell with a recorded run
    await seedNotebook({
      cells: [cell("a", "SELECT 1", { lastRunStatus: "success" })],
    })
    let resolveValidation!: (value: unknown) => void
    const validation = new Promise((resolve) => {
      resolveValidation = resolve
    })
    let validationStarted = false
    const { quest, pending: inFlight } = makeQuest({
      validate: () => {
        validationStarted = true
        return validation
      },
    })
    const controller = makeController({}, quest)
    const run = controller.runCell("a", undefined, undefined, {
      kind: "autoRun",
    })
    await vi.waitFor(() => {
      if (!validationStarted) throw new Error("validation not in flight")
    })

    // When logout ends the session, and validation then settles
    authSessionState.endSession()
    resolveValidation(dqlValidation)
    const summary = await run

    // Then the run never launches, and the previous run stays on record
    expect(summary).toMatchObject({
      success: false,
      queryCount: 0,
      results: [],
      cancelled: "cancelled",
    })
    expect(summary.note).toMatch(/Run NOT started/)
    expect(inFlight).toHaveLength(0)
    expect((await persistedView()).cells[0].lastRunStatus).toBe("success")
  })

  it("executes nothing of a run whose session ended before it was claimed", async () => {
    // Given a run waiting behind another task for the same notebook
    await seedNotebook({
      cells: [cell("a", "SELECT 1", { lastRunStatus: "success" })],
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const blocker = enqueueBufferTask(BUFFER_ID, () => gate)
    const { quest, pending: inFlight } = makeQuest()
    const controller = makeController({}, quest)
    const run = controller.runCell("a")

    // When logout ends the session before the run reads the cell
    authSessionState.endSession()
    release()
    await blocker
    const summary = await run

    // Then the run is cancelled before it sends anything
    expect(summary).toMatchObject({ cancelled: "cancelled", results: [] })
    expect(inFlight).toHaveLength(0)
    expect((await persistedView()).cells[0].lastRunStatus).toBe("success")
  })

  it("a superseded run never records its stale result over the newer run's", async () => {
    // Given a slow run on a cell
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const { quest, pending: inFlight } = makeQuest()
    const controller = makeController({}, quest)
    const first = controller.runCell("a")
    await vi.waitFor(() => {
      if (inFlight.length === 0) throw new Error("first not in flight")
    })
    // When a newer run of the same cell starts and finishes first
    const second = controller.runCell("a")
    await vi.waitFor(() => {
      if (inFlight.length < 2) throw new Error("second not in flight")
    })
    inFlight[1].resolve(dqlResult)
    const summarySecond = await second
    expect(summarySecond.success).toBe(true)
    // And the older run finishes last
    inFlight[0].resolve(errorResult)
    const summaryFirst = await first
    // Then the stale result is discarded and the newer run's stays recorded
    expect(summaryFirst.unverified).toBe(true)
    expect(summaryFirst.note).toMatch(/newer run/)
    expect((await persistedView()).cells[0].lastRunStatus).toBe("success")
  })

  it("a newer invocation supersedes an older run still awaiting validation", async () => {
    // Given two auto-runs of the same cell, both held at validation
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const validations: Array<{ resolve: (value: unknown) => void }> = []
    const {
      quest,
      pending: inFlight,
      respondNext,
    } = makeQuest({
      validate: () =>
        new Promise((resolve) => {
          validations.push({ resolve })
        }),
    })
    const controller = makeController({}, quest)

    const first = controller.runCell("a", undefined, undefined, {
      kind: "autoRun",
    })
    await vi.waitFor(() => {
      if (validations.length < 1)
        throw new Error("first validation not started")
    })

    const second = controller.runCell("a", undefined, undefined, {
      kind: "autoRun",
    })
    await vi.waitFor(() => {
      if (validations.length < 2)
        throw new Error("second validation not started")
    })

    // When the newer invocation validates and launches before the older validation settles
    validations[1].resolve(dqlValidation)
    await vi.waitFor(() => {
      if (inFlight.length !== 1) throw new Error("newer run not launched")
    })
    validations[0].resolve(dqlValidation)

    // Then the older run is superseded without launching and the newer one records its result
    expect(await first).toMatchObject({
      success: false,
      queryCount: 0,
      results: [],
      cancelled: "superseded",
    })
    expect(inFlight).toHaveLength(1)

    respondNext(dqlResult)
    expect(await second).toMatchObject({ success: true, queryCount: 1 })
    expect((await persistedView()).cells[0].lastRunStatus).toBe("success")
  })

  it("view editor invalidates a headless run before it can restore a result", async () => {
    // Given a headless run whose query is in flight
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const { quest, pending: inFlight, respondNext } = makeQuest()
    const controller = makeController({}, quest)
    const run = controller.runCell("a")
    await vi.waitFor(() => {
      if (inFlight.length === 0) throw new Error("run not in flight")
    })

    // When an agent asks for the editor-only view and the query then settles
    await controller.mutate((parts) =>
      setCellDimensionsTransition(parts, BUFFER_ID, "a", {
        view: "editor",
      }),
    )
    respondNext(dqlResult)
    const summary = await run

    // Then the run is unverified and nothing is recorded or snapshotted
    expect(summary.unverified).toBe(true)
    expect(summary.note).toMatch(/result was cleared/)
    expect((await persistedView()).cells[0].lastRunStatus).toBeUndefined()
    expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeUndefined()
  })

  it("view editor prevents a headless run from launching after validation", async () => {
    // Given an auto-run held at validation
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    let resolveValidation!: (value: unknown) => void
    const validation = new Promise((resolve) => {
      resolveValidation = resolve
    })
    let validationStarted = false
    const { quest, pending: inFlight } = makeQuest({
      validate: () => {
        validationStarted = true
        return validation
      },
    })
    const controller = makeController({}, quest)
    const run = controller.runCell("a", undefined, undefined, {
      kind: "autoRun",
    })
    await vi.waitFor(() => {
      if (!validationStarted) throw new Error("validation not in flight")
    })

    // When an agent asks for the editor-only view and validation then settles
    await controller.mutate((parts) =>
      setCellDimensionsTransition(parts, BUFFER_ID, "a", {
        view: "editor",
      }),
    )
    resolveValidation(dqlValidation)
    const summary = await run

    // Then the run never launches and nothing is recorded or snapshotted
    expect(summary).toMatchObject({
      success: false,
      queryCount: 0,
      results: [],
      cancelled: "result_cleared",
    })
    expect(summary.note).toMatch(/Run NOT started/)
    expect(inFlight).toHaveLength(0)
    expect((await persistedView()).cells[0].lastRunStatus).toBeUndefined()
    expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeUndefined()
  })

  it("set_cell_mode draw during a headless run reports the mode change", async () => {
    // Given a headless run whose query is in flight
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const { quest, pending: inFlight, respondNext } = makeQuest()
    const controller = makeController({}, quest)
    const run = controller.runCell("a")
    await vi.waitFor(() => {
      if (inFlight.length === 0) throw new Error("run not in flight")
    })

    // When an agent switches the cell to draw mode before the run settles
    await controller.mutate((parts) =>
      setCellModeTransition(parts, BUFFER_ID, "a", "draw"),
    )
    respondNext(dqlResult)
    const summary = await run

    // Then the run reports the mode change, not a cleared result
    expect(summary.unverified).toBe(true)
    expect(summary.cancelled).toBe("mode_changed")
    expect(summary.note).toMatch(/switched to chart mode/)
    expect(summary.note).not.toMatch(/result was cleared/)
  })

  it("archiving the notebook stops a headless run before it launches", async () => {
    // Given a headless run that is still validating
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    let resolveValidation!: (value: unknown) => void
    const validation = new Promise((resolve) => {
      resolveValidation = resolve
    })
    let validationStarted = false
    const { quest, pending: inFlight } = makeQuest({
      validate: () => {
        validationStarted = true
        return validation
      },
    })
    const controller = makeController({}, quest)
    const run = controller.runCell("a", undefined, undefined, {
      kind: "autoRun",
    })
    await vi.waitFor(() => {
      if (!validationStarted) throw new Error("validation not in flight")
    })

    // When the notebook is archived while validation is pending
    releaseArchivedBuffer(BUFFER_ID)
    resolveValidation(dqlValidation)
    const summary = await run

    // Then no SQL reaches the server and the run says why it stopped
    expect(inFlight).toHaveLength(0)
    expect(summary).toMatchObject({
      success: false,
      queryCount: 0,
      results: [],
      cancelled: "notebook_archived",
    })
    expect(summary.note).toMatch(/Run NOT started/)
  })

  it("a stale validation barrier cannot unregister its replacement", async () => {
    // Given an auto-run held at validation and then cleared by view editor
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const validations: Array<{ resolve: (value: unknown) => void }> = []
    const {
      quest,
      pending: inFlight,
      respondNext,
    } = makeQuest({
      validate: () =>
        new Promise((resolve) => {
          validations.push({ resolve })
        }),
    })
    const controller = makeController({}, quest)

    const firstRun = controller.runCell("a", undefined, undefined, {
      kind: "autoRun",
    })
    await vi.waitFor(() => {
      if (validations.length < 1)
        throw new Error("first validation not started")
    })
    await controller.mutate((parts) =>
      setCellDimensionsTransition(parts, BUFFER_ID, "a", {
        view: "editor",
      }),
    )

    // When a second auto-run registers its barrier, the stale first barrier settles,
    // and view editor is requested again before the second validation settles
    const secondRun = controller.runCell("a", undefined, undefined, {
      kind: "autoRun",
    })
    await vi.waitFor(() => {
      if (validations.length < 2)
        throw new Error("second validation not started")
    })
    validations[0].resolve(dqlValidation)
    expect(await firstRun).toMatchObject({
      success: false,
      queryCount: 0,
      results: [],
      cancelled: "result_cleared",
    })

    await controller.mutate((parts) =>
      setCellDimensionsTransition(parts, BUFFER_ID, "a", {
        view: "editor",
      }),
    )
    validations[1].resolve(dqlValidation)

    let secondSettled = false
    void secondRun.finally(() => {
      secondSettled = true
    })
    await vi.waitFor(() => {
      if (!secondSettled && inFlight.length === 0) {
        throw new Error("second run still awaiting validation")
      }
    })
    if (inFlight.length > 0) respondNext(dqlResult)

    // Then the second run is still cleared by its own barrier and nothing is recorded
    expect(await secondRun).toMatchObject({
      success: false,
      queryCount: 0,
      results: [],
      cancelled: "result_cleared",
    })
    expect(inFlight).toHaveLength(0)
    expect((await persistedView()).cells[0].lastRunStatus).toBeUndefined()
    expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeUndefined()
  })

  it("apply editor-only invalidates a headless run before it can restore a result", async () => {
    // Given a headless run whose query is in flight
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const { quest, pending: inFlight, respondNext } = makeQuest()
    const controller = makeController({}, quest)
    const run = controller.runCell("a")
    await vi.waitFor(() => {
      if (inFlight.length === 0) throw new Error("run not in flight")
    })

    // When an apply requests the editor-only view and the query then settles
    await controller.applyNotebookState({
      cells: [{ id: "a", preserveValue: true, view: "editor" }],
    })
    respondNext(dqlResult)
    const summary = await run

    // Then the run is unverified and nothing is recorded or snapshotted
    expect(summary.unverified).toBe(true)
    expect(summary.note).toMatch(/result was cleared/)
    expect((await persistedView()).cells[0].lastRunStatus).toBeUndefined()
    expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeUndefined()
  })

  it("apply deletion prevents a headless run from launching after validation", async () => {
    // Given an auto-run of cell "a" held at validation
    await seedNotebook({
      cells: [cell("a", "SELECT 1"), cell("b", "SELECT 2")],
    })
    let resolveValidation!: (value: unknown) => void
    const validation = new Promise((resolve) => {
      resolveValidation = resolve
    })
    let validationStarted = false
    const { quest, pending: inFlight } = makeQuest({
      validate: () => {
        validationStarted = true
        return validation
      },
    })
    const controller = makeController({}, quest)
    const run = controller.runCell("a", undefined, undefined, {
      kind: "autoRun",
    })
    await vi.waitFor(() => {
      if (!validationStarted) throw new Error("validation not in flight")
    })

    // When an apply drops cell "a" and validation then settles
    await controller.applyNotebookState({
      cells: [{ id: "b", preserveValue: true }],
    })
    resolveValidation(dqlValidation)
    const summary = await run

    // Then the run never launches and only "b" remains
    expect(summary).toMatchObject({
      success: false,
      queryCount: 0,
      results: [],
      cancelled: "cell_deleted",
    })
    expect(summary.note).toMatch(/Run NOT started/)
    expect(inFlight).toHaveLength(0)
    expect((await persistedView()).cells.map(({ id }) => id)).toEqual(["b"])
  })

  it("a superseded script never starts its remaining statements", async () => {
    // Given a slow write script whose first statement is already in flight
    await seedNotebook({
      cells: [cell("a", "INSERT INTO t VALUES (1); INSERT INTO t VALUES (2)")],
    })
    const { quest, pending: inFlight } = makeQuest()
    const controller = makeController({}, quest)
    const first = controller.runCell("a")
    await vi.waitFor(() => {
      if (inFlight.length !== 1) throw new Error("first not in flight")
    })

    // When a newer run supersedes it and finishes on its first statement
    const second = controller.runCell("a")
    await vi.waitFor(() => {
      if (inFlight.length !== 2) throw new Error("second not in flight")
    })
    inFlight[1].resolve(errorResult)
    await second

    // And the older in-flight write then reports its real completion
    inFlight[0].resolve({ type: "dml" })
    const firstSummary = await first

    // Then the older run is still reported as superseded, but its second write
    // was never dispatched and therefore cannot land as an untracked side effect
    expect(firstSummary.unverified).toBe(true)
    expect(firstSummary.note).toMatch(/newer run/)
    expect(inFlight).toHaveLength(2)
    expect(inFlight.map(({ sql }) => sql)).toEqual([
      "INSERT INTO t VALUES (1)",
      "INSERT INTO t VALUES (1)",
    ])
  })

  it("a run whose cell was deleted mid-flight records nothing and says so", async () => {
    // Given a run whose query is in flight
    await seedNotebook({ cells: [cell("a", "SELECT 1"), cell("b")] })
    const { quest, respondNext, pending: queries } = makeQuest()
    const controller = makeController({}, quest)
    const pending = controller.runCell("a")

    // When the cell is deleted while the query is in flight, before the commit,
    // since the queue is not held during execution
    await vi.waitFor(() => expect(queries).toHaveLength(1))
    await controller.deleteCell("a")
    expect(quest.abort).toHaveBeenCalledWith("q-1")
    respondNext(dqlResult)
    const summary = await pending

    // Then the run is unverified, names the deletion and leaves no snapshot
    expect(summary.unverified).toBe(true)
    expect(summary.cancelled).toBe("cell_deleted")
    expect(summary.note).toMatch(/cell was deleted/)
    expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeUndefined()
  })

  it("an abort that races completion records the statement's real outcome (live parity)", async () => {
    // Given a run already in flight when the abort lands
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const { quest, pending: inFlight, respondNext } = makeQuest()
    const abort = new AbortController()
    const controller = makeController({}, quest)
    const pending = controller.runCell("a", abort.signal)
    await vi.waitFor(() => {
      if (inFlight.length === 0) throw new Error("not in flight")
    })
    // When the abort fires but the statement still settles (it may have
    // committed server-side)
    abort.abort()
    respondNext(errorResult)
    const summary = await pending
    // Then the awaited outcome is recorded — never falsified to "cancelled",
    // which would push the agent into re-running a committed write
    expect(summary.success).toBe(false)
    expect(summary.results).toEqual(["ERROR: boom"])
    expect((await persistedView()).cells[0].lastRunStatus).toBe("error")
    expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeDefined()
  })

  it("statements not yet started when the abort lands are cancelled", async () => {
    // Given a three-statement script whose first statement is in flight
    await seedNotebook({ cells: [cell("a", "SELECT 1; SELECT 2; SELECT 3")] })
    const { quest, pending: inFlight, respondNext } = makeQuest()
    const abort = new AbortController()
    const controller = makeController({}, quest)
    const pending = controller.runCell("a", abort.signal)
    await vi.waitFor(() => {
      if (inFlight.length === 0) throw new Error("not in flight")
    })
    // When the abort lands and the in-flight statement then succeeds
    abort.abort()
    respondNext(dqlResult)
    const summary = await pending
    // Then the completed statement keeps its real result and the remainder is
    // cancelled without ever executing
    expect(summary.results).toEqual(["success", "cancelled", "cancelled"])
    expect(inFlight).toHaveLength(0)
  })

  it("drops the result when a concurrent agent edit rewrote the cell's SQL mid-run", async () => {
    // Given a run in flight on a background notebook
    await seedNotebook({ cells: [cell("a", "INSERT INTO t VALUES (1)")] })
    const { quest, pending: inFlight, respondNext } = makeQuest()
    const controller = makeController({}, quest)
    const run = controller.runCell("a")
    await vi.waitFor(() => {
      if (inFlight.length === 0) throw new Error("not in flight")
    })
    // When another agent call rewrites the cell before the run commits
    await controller.updateCell("a", { value: "SELECT 1" })
    respondNext(dqlResult)
    const summary = await run
    // Then the stale result is not attributed to SQL that never produced it
    expect(summary.unverified).toBe(true)
    expect(summary.interruption).toBe("cell_changed")
    expect(summary.note).toMatch(/SQL was changed/)
    const view = await persistedView()
    expect(view.cells[0].value).toBe("SELECT 1")
    expect(view.cells[0].lastRunStatus).toBeUndefined()
    expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeUndefined()
  })

  it("refuses before executing when the checked SQL no longer matches the cell", async () => {
    // Given a cell rewritten after the permission gate read its SQL
    await seedNotebook({ cells: [cell("a", "SELECT 2")] })
    const { quest, pending: inFlight } = makeQuest()
    const controller = makeController({}, quest)
    // When the run is asked to execute the previously checked (now stale) SQL
    const summary = await controller.runCell("a", undefined, "SELECT 1")
    // Then nothing executes — no statement's side effects can land — and the run
    // is refused as safe to retry with the fresh value
    expect(inFlight).toHaveLength(0)
    expect(summary.unverified).toBe(true)
    expect(summary.interruption).toBe("cell_changed")
    expect(summary.results).toEqual([])
    expect(summary.note).toMatch(/Run NOT started/)
    expect((await persistedView()).cells[0].lastRunStatus).toBeUndefined()
    expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeUndefined()
  })

  it("drops the result when a direct mount session opened and closed mid-run", async () => {
    // Given a run in flight on a background notebook
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const { quest, pending: inFlight, respondNext } = makeQuest()
    const controller = makeController({}, quest)
    const run = controller.runCell("a")
    await vi.waitFor(() => {
      if (inFlight.length === 0) throw new Error("not in flight")
    })
    // When a live session claims the buffer directly (registerController with no
    // beginNotebookMount) and releases it before commit, the bumped mount epoch
    // must still invalidate this straddling run.
    claimLive(BUFFER_ID)
    releaseLive(BUFFER_ID)
    respondNext(dqlResult)
    const summary = await run
    // Then whatever the live session recorded wins over the stale result
    expect(summary.unverified).toBe(true)
    expect(summary.note).toMatch(/opened this notebook/)
    expect((await persistedView()).cells[0].lastRunStatus).toBeUndefined()
    expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeUndefined()
  })

  it("keeps the mount epoch across archive so a run can't commit after restore", async () => {
    // Given a background notebook opened once (epoch bumped) with a run started
    // against it
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    claimLive(BUFFER_ID)
    releaseLive(BUFFER_ID)
    const { quest, pending: inFlight, respondNext } = makeQuest()
    const controller = makeController({}, quest)
    const run = controller.runCell("a")
    await vi.waitFor(() => {
      if (inFlight.length === 0) throw new Error("not in flight")
    })
    // When the user archives the tab mid-run and later restores + reopens it.
    // Archive must NOT reset the epoch to zero — a restore would then climb back
    // to the run's captured value and let the stale result overwrite the notebook.
    releaseArchivedBuffer(BUFFER_ID)
    claimMounting(BUFFER_ID, "user")
    releaseMounting(BUFFER_ID)
    respondNext(dqlResult)
    const summary = await run
    // Then the restored session's higher epoch still invalidates the stale run
    expect(summary.unverified).toBe(true)
    expect(summary.note).toMatch(/opened this notebook/)
    expect((await persistedView()).cells[0].lastRunStatus).toBeUndefined()
    expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeUndefined()
  })

  it("releases the snapshot pin when a pending mount is archived", async () => {
    // Given a notebook whose seed read is still queued behind a blocker, so the
    // mount holds its snapshot pin but has not yet handed off to a provider
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    await saveCellSnapshot({
      bufferId: BUFFER_ID,
      cellId: "a",
      results: [],
      savedAt: 100,
    })
    let releaseSeed!: () => void
    const seedGate = new Promise<void>((resolve) => {
      releaseSeed = resolve
    })
    const blocker = enqueueBufferTask(BUFFER_ID, () => seedGate)
    const mount = beginNotebookMount(BUFFER_ID)

    // When the tab is archived mid-read and the passive-effect cleanup then runs
    // after the archive has already dropped the mounting claim
    releaseArchivedBuffer(BUFFER_ID)
    cancelNotebookMount(BUFFER_ID)
    releaseSeed()
    await blocker
    await mount

    // Then the archived buffer is no longer pinned and prunes like any passive
    // notebook once newer ones exceed the budget
    await seedOtherNotebooks([2, 3])
    await saveCellSnapshot({
      bufferId: 2,
      cellId: "a",
      results: [],
      savedAt: 200,
    })
    await saveCellSnapshot({
      bufferId: 3,
      cellId: "a",
      results: [],
      savedAt: 300,
    })
    await pruneToRecentNotebooks(2)
    expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeUndefined()
  })

  it("names the removed notebook, not a newer run, when deleted mid-run", async () => {
    // Given a run in flight
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const { quest, pending: inFlight, respondNext } = makeQuest()
    const controller = makeController({}, quest)
    const run = controller.runCell("a")
    await vi.waitFor(() => {
      if (inFlight.length === 0) throw new Error("not in flight")
    })
    // When the notebook is deleted (deleteBuffer clears run bookkeeping too)
    await db.buffers.delete(BUFFER_ID)
    cancelHeadlessBufferRuns(BUFFER_ID, "notebook_deleted")
    respondNext(dqlResult)
    const summary = await run
    // Then the note names the real reason
    expect(summary.unverified).toBe(true)
    expect(summary.cancelled).toBe("notebook_deleted")
    expect(summary.note).toMatch(/notebook was deleted/)
  })

  it("reports an archived notebook distinctly from a deleted one mid-run", async () => {
    // Given a background run already in flight
    await seedNotebook({ cells: [cell("a", "INSERT INTO t VALUES (1)")] })
    const { quest, pending: inFlight, respondNext } = makeQuest()
    const controller = makeController({}, quest)
    const run = controller.runCell("a")
    await vi.waitFor(() => {
      if (inFlight.length === 0) throw new Error("not in flight")
    })

    // When the user archives the notebook before the run can record its result
    await bufferStore.update(BUFFER_ID, { archived: true })
    respondNext({ type: "dml" })
    const summary = await run

    // Then the message tells the agent how to recover the archived notebook and
    // retains the warning that the write may already have committed server-side
    expect(summary.unverified).toBe(true)
    expect(summary.cancelled).toBe("notebook_archived")
    expect(summary.note).toMatch(/notebook was archived/)
    expect(summary.note).toMatch(/Restore it/)
    expect(summary.note).not.toMatch(/notebook was deleted/)
    expect((await db.buffers.get(BUFFER_ID))?.archived).toBe(true)
    expect((await persistedView()).cells[0].lastRunStatus).toBeUndefined()
    expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeUndefined()
  })

  it("reports the notebook gone when the buffer row vanishes between read and write", async () => {
    // Given a run whose commit-time update hits a deleted row
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const { quest, respondNext } = makeQuest()
    const controller = makeController({}, quest)
    const updateSpy = vi.spyOn(bufferStore, "update").mockResolvedValueOnce(0)
    try {
      const run = controller.runCell("a")
      await vi.waitFor(() => respondNext(dqlResult))
      const summary = await run
      // Then no phantom success is reported and no orphan snapshot is written
      expect(summary.unverified).toBe(true)
      expect(summary.cancelled).toBe("notebook_deleted")
      expect(summary.note).toMatch(/notebook was deleted/)
      expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeUndefined()
    } finally {
      updateSpy.mockRestore()
    }
  })

  it("reports unverified storage-full when the commit write throws", async () => {
    // Given a run whose commit-time row update rejects (e.g. quota exceeded)
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const { quest, respondNext } = makeQuest()
    const controller = makeController({}, quest)
    const updateSpy = vi
      .spyOn(bufferStore, "update")
      .mockRejectedValueOnce(new Dexie.QuotaExceededError())
    try {
      const run = controller.runCell("a")
      await vi.waitFor(() => respondNext(dqlResult))
      const summary = await run
      // Then the run is reported unverified with the storage-full note
      expect(summary.unverified).toBe(true)
      expect(summary.storageFull).toBe(true)
      expect(summary.note).toMatch(/local storage limit/)
      expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeUndefined()
    } finally {
      updateSpy.mockRestore()
    }
  })

  it("records the run and warns (no re-run) when only the result snapshot cannot be saved", async () => {
    // Given a run that commits the stripped view but whose result-rows snapshot
    // write fails — the run status is durably recorded, only the offline result
    // grid copy is lost, so it must be reported as a success, not "not recorded"
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const { quest, respondNext } = makeQuest()
    const controller = makeController({}, quest)
    const seen: AgentEdit[] = []
    onAgentEdit((e) => seen.push(e))
    const putSpy = vi
      .spyOn(db.notebook_results, "put")
      .mockRejectedValueOnce(new Error("QuotaExceededError"))
    try {
      const run = controller.runCell("a")
      await vi.waitFor(() => respondNext(dqlResult))
      const summary = await run
      // Then the run is reported as a recorded success with a soft note that
      // does not push the agent to re-run, and the durable change is notified
      expect(summary.success).toBe(true)
      expect(summary.unverified).toBeFalsy()
      expect(summary.note).toMatch(/No re-run is needed/)
      expect(seen).toEqual([{ bufferId: BUFFER_ID, cellId: "a" }])
      // The result-rows snapshot itself was not saved
      expect(await loadCellSnapshot(BUFFER_ID, "a")).toBeUndefined()
    } finally {
      putSpy.mockRestore()
    }
  })
})

// A background notebook takes the same writes from the agent and from the
// console acting for the user. Only the agent's are announced as agent
// changes: the console's are the user's own.
describe("createDexieNotebookController — agent-change announcements", () => {
  const dqlValidation = {
    query: "q",
    columns: [{ name: "x", type: "INT" }],
    timestamp: 0,
  }

  type BackgroundWrite = {
    write: string
    by: "the agent" | "the console"
    // Makes the write on the notebook, whose cell "a" reads "SELECT 1", and
    // resolves the id of the cell it changed.
    make: (
      controller: ReturnType<typeof makeController>,
      answerQuery: () => void,
    ) => Promise<string>
  }

  const autoRun =
    (gate: RunCellGate): BackgroundWrite["make"] =>
    async (controller, answerQuery) => {
      const run = controller.runCell("a", undefined, undefined, gate)
      await vi.waitFor(answerQuery)
      expect(await run).toMatchObject({ success: true })
      return "a"
    }

  const BACKGROUND_WRITES: BackgroundWrite[] = [
    {
      write: "an added cell",
      by: "the agent",
      make: (controller) => controller.addCell("SELECT 2"),
    },
    {
      // The Schema "Query" and a query sent to a notebook tab
      write: "an added cell",
      by: "the console",
      make: () => appendCellToNotebook(BUFFER_ID, "SELECT 2"),
    },
    {
      write: "an automatic run",
      by: "the agent",
      make: autoRun({ kind: "autoRun" }),
    },
    {
      // Example dashboards, table notebooks and imported tabs
      write: "an automatic run",
      by: "the console",
      make: autoRun({ kind: "autoRun", initiator: "user" }),
    },
  ]

  const announcesOnlyTheAgent = async ({ by, make }: BackgroundWrite) => {
    // Given a background notebook with one read-only cell
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const { quest, respondNext } = makeQuest({
      validate: () => dqlValidation,
    })
    const controller = makeController({}, quest)
    const seen: AgentEdit[] = []
    onAgentEdit((edit) => seen.push(edit))

    // When the write is made and committed
    const cellId = await make(controller, () => respondNext(dqlResult))

    // Then it is announced as an agent change only when the agent made it
    expect((await persistedView()).cells.map((c) => c.id)).toContain(cellId)
    expect(seen).toEqual(
      by === "the agent" ? [{ bufferId: BUFFER_ID, cellId }] : [],
    )
  }

  it.each(BACKGROUND_WRITES)(
    "announces $write by $by only when the agent made it",
    announcesOnlyTheAgent,
  )
})

describe("commitView — archived / deleted guard", () => {
  it("commits into a live notebook", async () => {
    // Given a live notebook
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })

    // When a passive edit commits its view
    const outcome = await commitView(
      BUFFER_ID,
      partsOf({ cells: [cell("a", "SELECT 2")] }),
    )

    // Then the write lands
    expect(outcome).toBe("committed")
    expect((await persistedView()).cells[0].value).toBe("SELECT 2")
  })

  it("refuses the commit and leaves the row untouched when the buffer was archived after the read", async () => {
    // Given a view read while the notebook was still live
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const parts = partsOf({ cells: [cell("a", "SELECT 2")] })

    // When the user archives it before this commit lands
    await bufferStore.update(BUFFER_ID, { archived: true })
    const outcome = await commitView(BUFFER_ID, parts)

    // Then the hidden edit is rejected atomically and the view is unchanged
    expect(outcome).toBe("archived")
    expect((await persistedView()).cells[0].value).toBe("SELECT 1")
  })

  it("reports the notebook deleted when the row is gone", async () => {
    // Given no such buffer
    // When / Then
    expect(
      await commitView(BUFFER_ID, partsOf({ cells: [cell("a", "SELECT 1")] })),
    ).toBe("deleted")
  })
})

describe("createDexieNotebookController — archived guard", () => {
  it("rejects a structural edit on an archived notebook without writing or notifying", async () => {
    // Given an archived notebook
    await seedNotebook({ cells: [cell("a", "SELECT 1")] }, { archived: true })
    const controller = makeController()
    const seen: AgentEdit[] = []
    onAgentEdit((event) => seen.push(event))

    // When the agent tries to edit it
    const update = controller.updateCell("a", { value: "SELECT 2" })

    // Then it is refused as archived, and nothing is written or announced
    await expect(update).rejects.toMatchObject({ code: "archived" })
    expect((await persistedView()).cells[0].value).toBe("SELECT 1")
    expect(seen).toEqual([])
  })
})

describe("createDexieNotebookController — field preservation", () => {
  const chartFor = (xColumn: string) => ({ xColumn, queries: [] })

  it("a headless run commit keeps the run cell's rich state and never touches siblings or settings", async () => {
    // Given a background notebook whose run cell "a" carries auto-refresh, a
    // chart config, and pane preference, a sibling "b" with its own chart, and
    // notebook-level variables + grid layout
    await seedNotebook({
      cells: [
        cell("a", "SELECT 1", {
          autoRefresh: "5s",
          chartConfig: chartFor("ts"),
          paneView: "result",
        }),
        cell("b", "SELECT 2", { position: 1, chartConfig: chartFor("sym") }),
      ],
      settings: {
        layoutMode: "grid",
        layout: [
          { i: "a", x: 0, y: 0, w: 12, h: 4 },
          { i: "b", x: 0, y: 4, w: 12, h: 4 },
        ],
        variables: [{ name: "sym", kind: "expression", value: "'AAPL'" }],
      },
    })
    const { quest, respondNext } = makeQuest()
    const controller = makeController({}, quest)
    // When the agent runs "a" to a successful commit
    const pending = controller.runCell("a")
    await vi.waitFor(() => respondNext(dqlResult))
    const summary = await pending
    // Then the run succeeds
    expect(summary).toMatchObject({ success: true })
    const view = await persistedView()
    const a = view.cells.find((c) => c.id === "a")
    const b = view.cells.find((c) => c.id === "b")
    // And "a" keeps every field the commit had no business dropping
    expect(a).toMatchObject({
      autoRefresh: "5s",
      chartConfig: chartFor("ts"),
      paneView: "result",
      lastRunStatus: "success",
    })
    // And the untouched sibling and notebook settings survive intact
    expect(b).toMatchObject({ value: "SELECT 2", chartConfig: chartFor("sym") })
    expect(b?.lastRunStatus).toBeUndefined()
    expect(view.settings?.variables).toEqual([
      { name: "sym", kind: "expression", value: "'AAPL'" },
    ])
    expect(view.settings?.layout).toEqual([
      { i: "a", x: 0, y: 0, w: 12, h: 4 },
      { i: "b", x: 0, y: 4, w: 12, h: 4 },
    ])
  })

  it("updateCell patches its target without dropping a sibling's chart or the notebook variables", async () => {
    // Given a notebook where the sibling and settings carry state the patch
    // has no reason to touch
    await seedNotebook({
      cells: [
        cell("a", "old"),
        cell("b", "keep", { position: 1, chartConfig: chartFor("sym") }),
      ],
      settings: {
        variables: [{ name: "sym", kind: "expression", value: "'AAPL'" }],
      },
    })
    const controller = makeController()
    // When cell "a" is updated
    await controller.updateCell("a", { value: "new" })
    // Then only "a" changed; the sibling's chart and the variables survive
    const view = await persistedView()
    expect(view.cells.find((c) => c.id === "a")?.value).toBe("new")
    expect(view.cells.find((c) => c.id === "b")?.chartConfig).toEqual(
      chartFor("sym"),
    )
    expect(view.settings?.variables).toEqual([
      { name: "sym", kind: "expression", value: "'AAPL'" },
    ])
  })
})

describe("createDexieNotebookController — persisted snapshot cap", () => {
  it("a headless run commit evicts results beyond the 10 most recent notebooks", async () => {
    // Given 11 other notebooks already holding persisted results
    const others = Array.from({ length: 11 }, (_, index) => 101 + index)
    await seedOtherNotebooks(others)
    for (const bufferId of others) {
      await saveCellSnapshot({
        bufferId,
        cellId: "c",
        results: [],
        savedAt: bufferId,
      })
    }
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const { quest, respondNext } = makeQuest()
    const controller = makeController({}, quest)

    // When a headless run commits this notebook's snapshot
    const pending = controller.runCell("a")
    await vi.waitFor(() => respondNext(dqlResult))
    await pending

    // Then only the 10 most recent notebooks keep results — this one included,
    // the oldest evicted
    await vi.waitFor(async () => {
      const rows = await db.notebook_results.toArray()
      const notebooks = new Set(rows.map((r) => r.bufferId))
      expect(notebooks.size).toBe(10)
      expect(notebooks.has(BUFFER_ID)).toBe(true)
      expect(notebooks.has(101)).toBe(false)
      expect(notebooks.has(102)).toBe(false)
    })
  })
})

describe("createDexieNotebookController — query-list variable values", () => {
  const symbolValidation = {
    query: "q",
    columns: [{ name: "symbol", type: "SYMBOL" }],
    timestamp: 0,
  }
  const pairList = {
    name: "pair",
    kind: "list" as const,
    source: {
      type: "query" as const,
      query: "SELECT DISTINCT symbol FROM fx_trades",
    },
    sort: "none" as const,
    multi: true,
    includeAll: true,
    all: { mode: "list" as const },
    selected: "all" as const,
  }
  const pairRows = {
    type: "dql",
    columns: [{ name: "symbol", type: "SYMBOL" }],
    dataset: [["EURUSD"], ["GBPUSD"]],
    count: 2,
  }

  it("declares a query list from its stored values without fetching", async () => {
    // Given a notebook whose list already has stored values
    await seedNotebook({
      cells: [cell("a", "SELECT * FROM fx_trades WHERE symbol IN @pair")],
      settings: { variables: [pairList] },
    })
    await saveStoredOptions({
      owner: notebookOptionsOwner(BUFFER_ID),
      name: "pair",
      options: [
        { value: "'EURUSD'", label: "EURUSD" },
        { value: "'GBPUSD'", label: "GBPUSD" },
      ],
      fetchedAt: 1,
      context: variableOptionsContext(pairList, []),
    })
    const { quest, pending, respondNext } = makeQuest({
      validate: () => symbolValidation,
    })
    const controller = makeController({}, quest)

    // When the agent runs the cell
    const run = controller.runCell("a")
    await vi.waitFor(() => respondNext(dqlResult))
    const summary = await run

    // Then the only query is the cell, with the stored literals declared
    expect(summary.success).toBe(true)
    expect(pending).toHaveLength(0)
  })

  it("fetches a list without stored values, saves them, then runs the cell", async () => {
    // Given a notebook whose list was never fetched
    await seedNotebook({
      cells: [cell("a", "SELECT * FROM fx_trades WHERE symbol IN @pair")],
      settings: { variables: [pairList] },
    })
    const sent: string[] = []
    const { quest, respondNext } = makeQuest({
      validate: () => symbolValidation,
    })
    const original = quest.queryRaw.bind(quest)
    quest.queryRaw = ((sql: string, options: { variables?: string }) => {
      sent.push(
        options.variables ? `DECLARE ${options.variables}\n${sql}` : sql,
      )
      return original(sql, options as never)
    }) as unknown as Client["queryRaw"]
    const controller = makeController({}, quest)

    // When the agent runs the cell
    const run = controller.runCell("a")
    await vi.waitFor(() => respondNext(pairRows))
    await vi.waitFor(() => respondNext(dqlResult))
    const summary = await run

    // Then the option query ran first, the row was saved, and the cell saw the values
    expect(summary.success).toBe(true)
    expect(sent[0]).toBe("SELECT DISTINCT symbol FROM fx_trades")
    expect(sent[1]).toContain("@pair := ('EURUSD', 'GBPUSD')")
    const rows = await loadStoredOptions(notebookOptionsOwner(BUFFER_ID))
    expect(rows.map((r) => r.options.map((o) => o.value))).toEqual([
      ["'EURUSD'", "'GBPUSD'"],
    ])
  })

  it.each([
    {
      sql: "SELECT @pair",
      optionQueries: [pairList.source.query],
      response: { type: "error", error: "undeclared variable: @pair" },
      success: false,
    },
    {
      sql: "DECLARE @pair := 'EURUSD' SELECT @pair",
      optionQueries: [],
      response: dqlResult,
      success: true,
    },
  ])(
    "lets QuestDB evaluate $sql and fetches the failing list only for an external reference",
    async ({ sql, optionQueries, response, success }) => {
      // Given a list whose query fails
      await seedNotebook({
        cells: [cell("a", sql)],
        settings: { variables: [pairList] },
      })
      const { quest, pending, respondNext } = makeQuest({
        validate: () => symbolValidation,
      })
      const controller = makeController({}, quest)

      // When the agent runs the cell
      const run = controller.runCell("a")
      for (const query of [...optionQueries, sql]) {
        await vi.waitFor(() => expect(pending[0]?.sql).toBe(query))
        expect(pending[0].variables).toBeUndefined()
        respondNext(
          query === pairList.source.query
            ? { type: "error", error: "table does not exist" }
            : response,
        )
      }

      // Then the cell result comes from QuestDB in both cases
      const summary = await run
      expect(summary.success).toBe(success)
      if (!success)
        expect(summary.results).toEqual(["ERROR: undeclared variable: @pair"])
      expect(pending).toHaveLength(0)
      expect(await loadStoredOptions(notebookOptionsOwner(BUFFER_ID))).toEqual(
        [],
      )
    },
  )

  it("cancels a run whose cell is deleted while its list values load", async () => {
    // Given a list that was never fetched, so the run fetches it first
    await seedNotebook({
      cells: [
        cell("a", "SELECT * FROM fx_trades WHERE symbol IN @pair"),
        cell("b"),
      ],
      settings: { variables: [pairList] },
    })
    const { quest, pending, respondNext } = makeQuest({
      validate: () => symbolValidation,
    })
    const controller = makeController({}, quest)
    const run = controller.runCell("a")
    await vi.waitFor(() =>
      expect(pending[0]?.sql).toBe("SELECT DISTINCT symbol FROM fx_trades"),
    )

    // When the cell is deleted while the option query is in flight
    await controller.deleteCell("a")
    respondNext(pairRows)
    const summary = await run

    // Then the run never launches and the cell's query is never sent
    expect(summary).toMatchObject({
      success: false,
      queryCount: 0,
      results: [],
      cancelled: "cell_deleted",
    })
    expect(pending).toHaveLength(0)
  })

  it("declares the cell's own time range and shift for an agent run", async () => {
    // Given a notebook on the last hour and a cell overriding it to the last 15 minutes, one day back
    await seedNotebook({
      cells: [
        cell("a", "SELECT @timeFrom", {
          timeRange: { from: "now-15m", to: "now" },
          timeShift: "-1d",
        }),
      ],
      settings: { timeRange: { from: "now-1h", to: "now" } },
    })
    const { quest, pending, respondNext } = makeQuest({
      validate: () => symbolValidation,
    })
    const controller = makeController({}, quest)

    // When the agent runs the cell
    const run = controller.runCell("a")
    await vi.waitFor(() =>
      expect(pending[0]?.sql).toContain("SELECT @timeFrom"),
    )
    const sent = pending[0].variables ?? ""
    respondNext(dqlResult)

    // Then the DECLARE block carries the cell range, shifted once
    expect(sent).toContain("@timeTo := dateadd('d', -1, now())")
    expect(sent).toContain("@timeFrom := dateadd('m', -15, @timeTo)")
    expect(sent).not.toContain("dateadd('h', -1")
    expect((await run).success).toBe(true)
  })

  it("runs a cell on a view with the values in storage, without loading a list", async () => {
    // Given a cell that names no variable, an expression, a global list with
    // stored values, and three lists set to All: one never loaded, one with
    // stored values, and one stored for another query
    const sql = "SELECT * FROM symbol_trades"
    const listNamed = (name: string) => ({ ...pairList, name })
    const stored = (owner: string, name: string, context: string) => ({
      owner,
      name,
      options: [{ value: `'${name}'`, label: name }],
      fetchedAt: 1,
      context,
    })
    const context = variableOptionsContext(pairList, [])
    const owner = notebookOptionsOwner(BUFFER_ID)
    const rows = [
      stored(owner, "loaded", context),
      stored(owner, "redefined", "another query"),
    ]
    await db.notebook_options.bulkPut([
      ...rows,
      stored(GLOBAL_OPTIONS_OWNER, "venue", context),
    ])
    await db.notebook_globals.put({
      id: "globals",
      variables: [listNamed("venue")],
      revision: 1,
    })
    await seedNotebook({
      cells: [cell("a", sql)],
      settings: {
        variables: [
          pairList,
          listNamed("loaded"),
          listNamed("redefined"),
          { name: "p", kind: "expression", value: "@venue" },
        ],
      },
    })
    const { quest, pending, respondNext } = makeQuest({
      validate: () => symbolValidation,
    })
    const controller = makeController({}, quest)

    // When the agent runs the cell
    const run = controller.runCell("a")
    await vi.waitFor(() => expect(pending).not.toHaveLength(0))

    // Then the only query is the cell's, with the values a view can use, and
    // storage is as it was
    expect(pending.map(({ sql, variables }) => ({ sql, variables }))).toEqual([
      {
        sql,
        variables: "@venue := 'venue'\n, @loaded := 'loaded'\n, @p := @venue",
      },
    ])
    respondNext(dqlResult)
    expect((await run).success).toBe(true)
    expect(pending).toHaveLength(0)
    expect(await loadStoredOptions(owner)).toEqual(rows)
  })

  it("keeps the notebook free while an edit loads its lists, again after a global changed", async () => {
    // Given an edit that adds a cell, and a list that was never fetched
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const { quest, pending, respondNext } = makeQuest({
      validate: () => symbolValidation,
    })
    const controller = makeController({}, quest)
    const inUse: PreparedNotebookVariables[] = []
    const edit = controller.mutate(
      (parts) =>
        applyNotebookStateTransition(
          parts,
          {
            variables: [pairList],
            cells: [
              ...parts.cells.map(({ id }) => ({ id, preserveValue: true })),
              { value: "SELECT @pair" },
            ],
          },
          unrequested,
        ),
      { onStored: (values) => inUse.push(values) },
    )

    for (const value of ["SELECT 2", "SELECT 3"]) {
      // When the user opens the notebook and leaves it again, another edit
      // lands and a global changes, all before the server answers
      await vi.waitFor(() => expect(pending).toHaveLength(1))
      let opened: unknown
      void beginNotebookMount(BUFFER_ID).then((view) => {
        opened = view
      })
      await vi.waitFor(() => expect(opened).toBeDefined())
      cancelNotebookMount(BUFFER_ID)
      await controller.addCell(value)
      if (value === "SELECT 2")
        await replaceNotebookGlobals(expressions({ venue: "'X'" }))
      respondNext(pairRows)
    }

    // Then the edit is made once, on what is stored by then
    const { added } = (await edit).applied
    const { cells } = await persistedView()
    expect(cells.map(({ value }) => value)).toEqual([
      "SELECT 1",
      "SELECT 2",
      "SELECT 3",
      "SELECT @pair",
    ])
    expect(added).toEqual([cells[3].id])
    expect(pending).toHaveLength(0)

    // And the caller gets the values read with the new global, and only those
    expect(inUse).toHaveLength(1)
    expect(inUse[0].global.settings.variables).toEqual(
      expressions({ venue: "'X'" }),
    )
    expect(inUse[0].notebook.options.pair.options).toHaveLength(2)
  })

  it("drops the stored values of a list the apply redefined", async () => {
    // Given a stored list
    await seedNotebook({
      cells: [cell("a", "SELECT 1")],
      settings: { variables: [pairList] },
    })
    await saveStoredOptions({
      owner: notebookOptionsOwner(BUFFER_ID),
      name: "pair",
      options: [{ value: "'USDJPY'", label: "USDJPY" }],
      fetchedAt: 1,
    })
    const controller = makeController()

    // When the agent rewrites its query
    await controller.applyNotebookState({
      variables: [
        {
          ...pairList,
          source: { type: "query", query: "SELECT symbol FROM trades" },
        },
      ],
      cells: [{ id: "a", preserveValue: true }],
    })

    // Then the stale values are gone
    await vi.waitFor(async () => {
      expect(await loadStoredOptions(notebookOptionsOwner(BUFFER_ID))).toEqual(
        [],
      )
    })
  })

  it("leaves notebook_options untouched on a cell-only apply_notebook_state edit", async () => {
    // Given a global time-range query list cached for an open notebook's range and a closed notebook with a different range
    const openRange = { from: "now-1h", to: "now" }
    const closedRange = { from: "now-7d", to: "now" }
    const globalSym = {
      ...pairList,
      name: "sym",
      source: {
        type: "query" as const,
        query: "SELECT DISTINCT symbol FROM fx_trades WHERE ts IN @timeFilter",
      },
    }
    const openRow = {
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
    await saveStoredOptions(openRow)
    await seedNotebook({
      cells: [cell("m", "Notes", { type: "markdown" })],
      settings: { timeRange: closedRange },
    })
    const sentQueries: string[] = []
    const quest = {
      validateQuery: () => Promise.resolve(symbolValidation),
      queryRaw: (sql: string) => {
        sentQueries.push(sql)
        return {
          queryId: `q-${sentQueries.length}`,
          promise: Promise.resolve({
            type: "dql",
            columns: [{ name: "symbol", type: "SYMBOL" }],
            dataset: [["CLOSED"]],
            count: 1,
          }),
        }
      },
      abort: vi.fn(),
    } as unknown as Client
    const bulkDeleteSpy = vi.spyOn(db.notebook_options, "bulkDelete")
    const bulkPutSpy = vi.spyOn(db.notebook_options, "bulkPut")
    const controller = makeController({}, quest)

    try {
      // When apply_notebook_state edits only the markdown cell without changing variables or timeRange
      await controller.applyNotebookState({
        cells: [{ id: "m", type: "markdown", value: "Updated notes" }],
      })
      const closedPrepared: PreparedNotebookVariables = {
        global: {
          settings: { variables: [globalSym], timeRange: closedRange },
          options: {
            sym: {
              options: [{ value: "'CLOSED'", label: "CLOSED" }],
              columns: ["symbol"],
              truncated: false,
              warnings: [],
              fetchedAt: 200,
              context: variableOptionsContext(
                globalSym,
                timeRangeToDeclareEntries(closedRange),
              ),
            },
          },
          errors: {},
          stale: [],
          waiting: [],
          entries: [],
          report: [],
        },
        notebook: {
          settings: { timeRange: closedRange },
          options: {},
          errors: {},
          stale: [],
          waiting: [],
          entries: [],
          report: [],
        },
      }
      await controller.mutateWithResultStatus((parts, resultStatusOf) => ({
        ...applyNotebookStateTransition(
          parts,
          { cells: [{ id: "m", type: "markdown", value: "Updated again" }] },
          resultStatusOf,
        ),
        preparedVariables: closedPrepared,
      }))

      // Then the cell is saved without touching notebook_options or clobbering the global time-range cache
      expect((await persistedView()).cells[0].value).toBe("Updated again")
      expect(sentQueries).toHaveLength(0)
      expect(bulkDeleteSpy).not.toHaveBeenCalled()
      expect(bulkPutSpy).not.toHaveBeenCalled()
      expect(await loadStoredOptions(GLOBAL_OPTIONS_OWNER)).toEqual([openRow])
    } finally {
      bulkDeleteSpy.mockRestore()
      bulkPutSpy.mockRestore()
    }
  })
})

describe("createDexieNotebookController — result snapshot index", () => {
  it("a status-free mutation never reads the result snapshot index", async () => {
    // Given a background notebook and a spy on the index read
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const where = vi.spyOn(db.notebook_results, "where")
    const controller = makeController()

    // When routine mutations run
    await controller.updateCell("a", { name: "renamed" })
    await controller.updateCell("a", { value: "SELECT 2" })
    await controller.mutate((p) => setLayoutModeTransition(p, "grid"))

    // Then the index was never enumerated
    expect(where).not.toHaveBeenCalled()
    where.mockRestore()
  })

  it("a failing result snapshot index does not block a status-free mutation", async () => {
    // Given the optional index rejects every read
    await seedNotebook({ cells: [cell("a", "SELECT 1")] })
    const where = vi
      .spyOn(db.notebook_results, "where")
      .mockImplementation(() => {
        throw new Error("index down")
      })
    const controller = makeController()

    // When an unrelated edit runs
    await controller.updateCell("a", { name: "renamed" })

    // Then the edit is durable
    expect((await persistedView()).cells[0].name).toBe("renamed")
    where.mockRestore()
  })

  it("a failing result snapshot index degrades a dimensions mutation instead of failing it", async () => {
    // Given a run-marked cell and an index that rejects every read
    await seedNotebook({
      cells: [cell("a", "SELECT 1", { lastRunStatus: "success" })],
    })
    const where = vi
      .spyOn(db.notebook_results, "where")
      .mockImplementation(() => {
        throw new Error("index down")
      })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const controller = makeController()

    // When a pane-sizing mutation asks for the cell's result status
    const out = await controller.mutateWithResultStatus(
      (parts, resultStatusOf) =>
        setCellDimensionsTransition(parts, BUFFER_ID, "a", {
          resultHeight: 200,
          resultStatus: resultStatusOf("a"),
        }),
    )

    // Then it commits with the stored arrangement and logs the degraded read
    expect(out.view).toBe("editor_result")
    expect((await persistedView()).cells[0].bottomHeight).toBe(200)
    expect(warn).toHaveBeenCalledOnce()
    where.mockRestore()
    warn.mockRestore()
  })
})
