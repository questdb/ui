import {
  untilReadyOrAborted,
  type CapturedExecution,
} from "../variables/captureExecution"
import { trackNotebookExecution } from "../../../../modules/ConsoleEventTracker/notebookExecutionEvents"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { QueryExecResult } from "../../../../hooks/useQueryExecution"
import type {
  AutoRefresh,
  CellResult,
  NotebookCell,
  SingleQueryResult,
} from "../../../../store/notebook"
import { eventBus } from "../../../../modules/EventBus"
import { EventType } from "../../../../modules/EventBus/types"
import { authSessionState } from "../../../../modules/OAuth2/authSessionState"
import {
  AuthRefreshUnavailableError,
  SESSION_ENDED_MESSAGE,
} from "../../../../modules/OAuth2/session"
import { deleteCellSnapshot } from "../../../../store/notebookResults"
import { persistCellSnapshot } from "../persistCellSnapshot"
import type { CellResultStatus } from "../resultHydration/cellResultHydration"
import {
  CellRefreshEngine,
  deriveChartLoading,
  pendingCellFetchState,
  type CellRefreshDeps,
} from "./cellRefreshEngine"
import {
  createRequestLimiter,
  MAX_ACTIVE_STATEMENT_REQUESTS,
} from "../../../../utils/questdb/requestLimiter"
import { clearStatementClassCache } from "../../../../utils/tools/permissions"
import { REQUEST_TOO_LONG } from "../../../../utils/questdb/client"
import { createTransferCells } from "../../../../utils/notebooks/notebookTransfer"
import { deriveStatementFrame, statementKeysFor } from "../statementIdentity"
import { buildStatementSlotViews } from "../result-table/statementSlotView"
import { toChartResult } from "../DrawCanvas/drawCanvasUtils"
import {
  chartZoomState,
  chartZoomed,
  clearChartZoom,
  setChartZoom,
  setChartZoomAxes,
  subscribeChartZoom,
} from "../cellVirtualization/chartZoomStore"

import { trackMonitoringChartFailure } from "../../../../utils/monitoring/telemetry"

vi.mock("../../../../utils/monitoring/telemetry", () => ({
  trackMonitoringChartFailure: vi.fn().mockResolvedValue(undefined),
}))

vi.mock(
  "../../../../modules/ConsoleEventTracker/notebookExecutionEvents",
  () => ({
    trackNotebookExecution: vi.fn(),
  }),
)

vi.mock("../persistCellSnapshot", () => ({
  persistCellSnapshot: vi.fn().mockResolvedValue(true),
}))

vi.mock("../../../../store/notebookResults", () => ({
  deleteCellSnapshot: vi.fn().mockResolvedValue(undefined),
}))

const BUFFER_ID = 1

const dqlResult = (query: string): QueryExecResult => ({
  type: "dql",
  query,
  columns: [
    { name: "x", type: "INT" },
    { name: "y", type: "INT" },
  ],
  dataset: [[1, 2]],
  count: 1,
})

const resultFetchedAt = (result: SingleQueryResult) =>
  "fetchedAt" in result ? result.fetchedAt : undefined

const dqlCellResult = (query: string, timestamp = 0): CellResult => ({
  results: [
    {
      type: "dql",
      query,
      columns: [{ name: "x", type: "INT" }],
      dataset: [[1]],
      count: 1,
      timestamp: 0,
      fetchedAt: timestamp,
    },
  ],
  activeResultIndex: 0,
  timestamp,
})

const drawCell = (
  id: string,
  value: string,
  autoRefresh: AutoRefresh,
): NotebookCell => ({
  id,
  position: 0,
  value,
  mode: "draw",
  autoRefresh,
})

const dqlValidation = { query: "q", columns: [], timestamp: 0 }

const keyOf = (sql: string) => statementKeysFor([sql])[0]

// Backs getCellResult with whatever setCellResult last wrote — the engine
// dedups against the CURRENT cell result, so a fake returning undefined would
// silently disable dedup and over-count writes. The load fakes stand in for
// the hydration engine: requestResultLoad settles "missing" synchronously by
// default; tests that model a snapshot load override it to "loading" and
// settle through settleLoad.
const makeDeps = () => {
  const cellResults = new Map<string, CellResult | undefined>()
  const loadStatuses = new Map<string, CellResultStatus>()
  const loadListeners = new Map<string, Set<() => void>>()
  const deps = {
    executeSingle: vi.fn(
      (
        sql: string,
        _signal?: AbortSignal,
        _limit?: number,
        _options?: { background?: boolean },
      ) => Promise.resolve(dqlResult(sql)),
    ),
    // Each round captures its execution here; it sends through the
    // executeSingle and validateWithGlobals the test installed.
    captureExecution: (
      cellId?: string,
      _sql?: string,
      _signal?: AbortSignal,
    ): Promise<CapturedExecution> =>
      Promise.resolve({
        executeSingle: (sql, signal, limit, options) =>
          deps.executeSingle(sql, signal, limit, options),
        validateWithGlobals: (sql, signal) =>
          deps.validateWithGlobals(sql, signal) as ReturnType<
            CapturedExecution["validateWithGlobals"]
          >,
        effectiveQueryFor: (sql) =>
          deps.statementBinding(cellId ?? "g1", sql) ?? sql,
      }),
    validateWithGlobals: vi.fn().mockResolvedValue(dqlValidation),
    setCellResult: vi.fn((cellId: string, result: CellResult | undefined) => {
      cellResults.set(cellId, result)
    }),
    getCellResult: vi.fn((cellId: string) => cellResults.get(cellId)),
    isDrawCell: vi.fn(() => true),
    isCellRunning: vi.fn(() => false),
    resultLoadStatus: vi.fn(
      (cellId: string): CellResultStatus =>
        loadStatuses.get(cellId) ?? "unrequested",
    ),
    subscribeResultLoad: vi.fn((cellId: string, listener: () => void) => {
      let set = loadListeners.get(cellId)
      if (!set) {
        set = new Set()
        loadListeners.set(cellId, set)
      }
      set.add(listener)
      return () => {
        loadListeners.get(cellId)?.delete(listener)
      }
    }),
    requestResultLoad: vi.fn((cellId: string) => {
      loadStatuses.set(cellId, "missing")
    }),
    noteResultMissing: vi.fn((cellId: string) => {
      loadStatuses.set(cellId, "missing")
    }),
    reviveResultLoad: vi.fn((cellId: string) => {
      if ((loadStatuses.get(cellId) ?? "unrequested") !== "missing") return
      loadStatuses.delete(cellId)
      deps.requestResultLoad(cellId)
    }),
    onSnapshotPersisted: vi.fn<[string, SingleQueryResult[]], void>(),
    // No variable model unless a test gives one: a result's binding is its
    // effective SQL, and a statement reads what the test selected.
    statementBinding: vi.fn<[string, string], string | undefined>(
      () => undefined,
    ),
    statementInputs: vi.fn<[string, string], string>(() => "set"),
    resultBinding: vi.fn((result: SingleQueryResult) =>
      (result.type === "dql" ||
        (result.type === "error" && !result.stoppedByUser)) &&
      result.effectiveQuery !== undefined
        ? result.effectiveQuery
        : undefined,
    ),
  }
  const beginLoadOnRequest = () => {
    deps.requestResultLoad.mockImplementation((cellId: string) => {
      loadStatuses.set(cellId, "loading")
    })
  }
  const settleLoad = (
    cellId: string,
    outcome: CellResult | "missing" | "failed",
  ) => {
    if (outcome === "missing" || outcome === "failed") {
      loadStatuses.set(cellId, outcome)
    } else {
      cellResults.set(cellId, outcome)
      loadStatuses.set(cellId, "loaded")
    }
    loadListeners.get(cellId)?.forEach((listener) => listener())
  }
  return {
    deps,
    cellResults,
    loadStatuses,
    loadListeners,
    beginLoadOnRequest,
    settleLoad,
  }
}

const flushAsync = async () => {
  await vi.advanceTimersByTimeAsync(0)
}

// The node test environment has no document; the engine only needs the
// visibility surface, so stub exactly that.
const fakeDocument = Object.assign(new EventTarget(), { hidden: false })

const setDocumentHidden = (hidden: boolean) => {
  fakeDocument.hidden = hidden
  fakeDocument.dispatchEvent(new Event("visibilitychange"))
}

describe("CellRefreshEngine", () => {
  let harness: ReturnType<typeof makeDeps>
  let deps: ReturnType<typeof makeDeps>["deps"]
  let cellResults: ReturnType<typeof makeDeps>["cellResults"]
  let engine: CellRefreshEngine

  // Entries start hidden until an observer reports them (no init-load fetch
  // burst); tests that model on-screen cells report visibility before sync.
  const syncOnScreen = (
    cells: NotebookCell[],
    autoRefreshDefault?: AutoRefresh,
  ) => {
    for (const cell of cells) engine.setVisible(cell.id, true)
    engine.sync(cells, autoRefreshDefault)
  }

  // A selection: every statement now reads `binding`. Rows that do not say
  // what they were read with count as read with the binding before.
  const selectValues = (binding: string) => {
    deps.statementBinding.mockReturnValue(binding)
    engine.variablesChanged()
  }

  beforeEach(() => {
    vi.useFakeTimers()
    clearStatementClassCache()
    fakeDocument.hidden = false
    ;(globalThis as { document?: unknown }).document = fakeDocument
    harness = makeDeps()
    deps = harness.deps
    cellResults = harness.cellResults
    // Jitter off: tests assert exact fetch timing. A per-test limiter, so a
    // fetch a test leaves hanging never holds a slot in the next test.
    engine = new CellRefreshEngine(BUFFER_ID, () => deps as CellRefreshDeps, {
      initialFetchJitterMs: 0,
      requestLimiter: createRequestLimiter(MAX_ACTIVE_STATEMENT_REQUESTS),
    })
    engine.attach()
  })

  afterEach(() => {
    engine.destroy()
    delete (globalThis as { document?: unknown }).document
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it("uses one captured variable snapshot for every statement in a refresh round", async () => {
    // Given
    const executeSingle = vi.fn((sql: string) =>
      Promise.resolve(dqlResult(sql)),
    )
    const validateWithGlobals = vi.fn().mockResolvedValue(dqlValidation)
    const captureExecution = vi
      .fn()
      .mockResolvedValue({ executeSingle, validateWithGlobals })
    Object.assign(deps, { captureExecution })
    // When
    syncOnScreen([drawCell("c1", "select @a; select @a + 1", false)])
    await flushAsync()
    // Then
    expect(captureExecution).toHaveBeenCalledTimes(1)
    expect(captureExecution).toHaveBeenCalledWith(
      "c1",
      "select @a; select @a + 1",
      expect.any(AbortSignal),
      expect.any(Function),
    )
    expect(executeSingle).toHaveBeenCalledTimes(2)
    // A refresh is a background read through the captured execution too.
    for (const call of executeSingle.mock.calls) {
      expect(call).toEqual([
        expect.any(String),
        expect.any(AbortSignal),
        10_000,
        { background: true },
      ])
    }
    expect(validateWithGlobals).toHaveBeenCalledTimes(2)
    expect(deps.executeSingle).not.toHaveBeenCalled()
    expect(deps.validateWithGlobals).not.toHaveBeenCalled()
  })

  it("settles a round stopped while its variables load instead of rejecting", async () => {
    // Given a draw cell whose variables never finish loading
    const captureExecution = vi.fn(
      (_cellId: string, _sql: string, signal: AbortSignal) =>
        new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          ),
        ),
    )
    Object.assign(deps, { captureExecution })
    syncOnScreen([drawCell("c1", "select @a", false)])
    await flushAsync()
    expect(engine.getState("c1")?.fetching).toBe(true)
    // When the user stops the fetch
    engine.cancelChartFetch("c1")
    await flushAsync()
    // Then the round is over and nothing ran
    expect(engine.getState("c1")?.fetching).toBe(false)
    expect(engine.getState("c1")?.fetchCancelled).toBe(true)
    expect(deps.executeSingle).not.toHaveBeenCalled()
  })

  it("keeps a chart stopped before the values of its variables were known", async () => {
    // Given a chart whose list is still loading: its values are not known, and
    // its round waits for them
    deps.statementBinding.mockReturnValue(undefined)
    const captureExecution = vi.fn(
      (_cellId: string, _sql: string, signal: AbortSignal) =>
        new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          ),
        ),
    )
    Object.assign(deps, { captureExecution })
    syncOnScreen([drawCell("c1", "select @a", false)])
    await flushAsync()

    // When the user stops it, and the list then loads
    engine.cancelChartFetch("c1")
    await flushAsync()
    deps.statementBinding.mockReturnValue("loaded")
    engine.variablesChanged()
    await flushAsync()

    // Then it stays stopped
    expect(captureExecution).toHaveBeenCalledTimes(1)
    expect(engine.getState("c1")?.fetchCancelled).toBe(true)

    // And a value picked after that draws it
    deps.statementBinding.mockReturnValue("picked")
    engine.variablesChanged()
    await flushAsync()
    expect(captureExecution).toHaveBeenCalledTimes(2)
  })

  it("a manual refresh stopped while its variables load resolves", async () => {
    // Given a draw cell with data whose variables never finish loading
    const captureExecution = vi.fn(
      (_cellId: string, _sql: string, signal: AbortSignal) =>
        new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          ),
        ),
    )
    Object.assign(deps, { captureExecution })
    syncOnScreen([drawCell("c1", "select @a", false)])
    await flushAsync()
    engine.cancelChartFetch("c1")
    await flushAsync()
    // When a manual refresh starts and is stopped the same way
    const refresh = engine.refresh("c1")
    await flushAsync()
    engine.cancelChartFetch("c1")
    // Then the refresh promise resolves instead of rejecting
    await expect(refresh).resolves.toBeUndefined()
  })

  it("distinguishes initial loading from manual refresh and never reports poll ticks", async () => {
    syncOnScreen([drawCell("c1", "select 1", "1s")])
    await flushAsync()
    expect(trackNotebookExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        notebookId: BUFFER_ID,
        cellId: "c1",
        mode: "chart",
        trigger: "initial_load",
        outcome: "success",
      }),
    )
    await vi.advanceTimersByTimeAsync(10_000)
    expect(trackNotebookExecution).toHaveBeenCalledTimes(1)
    await engine.refresh("c1")
    expect(trackNotebookExecution).toHaveBeenLastCalledWith(
      expect.objectContaining({
        notebookId: BUFFER_ID,
        cellId: "c1",
        trigger: "manual_refresh",
        outcome: "success",
      }),
    )
    expect(trackNotebookExecution).toHaveBeenCalledTimes(2)
  })

  it("reports refresh failure despite a previous successful frame", async () => {
    syncOnScreen([drawCell("c1", "select 1", false)])
    await flushAsync()
    deps.executeSingle.mockResolvedValue({
      ...dqlResult("select 1"),
      type: "error",
      error: "private query",
    })
    await engine.refresh("c1")
    expect(trackNotebookExecution).toHaveBeenLastCalledWith(
      expect.objectContaining({
        notebookId: BUFFER_ID,
        cellId: "c1",
        trigger: "manual_refresh",
        outcome: "error",
      }),
    )
    expect(
      JSON.stringify(vi.mocked(trackNotebookExecution).mock.calls),
    ).not.toContain("private query")
  })

  it("never reports an unexecuted refresh as success from cached rows", async () => {
    syncOnScreen([drawCell("c1", "select 1", false)])
    await flushAsync()
    deps.executeSingle.mockResolvedValue({
      ...dqlResult("select 1"),
      type: "error",
      error: "private auth failure",
      requestNotSent: true,
    })
    await engine.refresh("c1")
    expect(trackNotebookExecution).toHaveBeenLastCalledWith(
      expect.objectContaining({
        trigger: "manual_refresh",
        outcome: "unverified",
      }),
    )
  })

  // The same vocabulary as NotebookProvider.runCell: a write that is not run
  // is "skipped", SQL that could not be classified is "validation_failed".
  it("reports a blocked write as skipped", async () => {
    deps.validateWithGlobals.mockResolvedValue({ queryType: "update" })
    syncOnScreen([drawCell("c1", "update t set x = 1", false)])
    await flushAsync()
    expect(trackNotebookExecution).toHaveBeenLastCalledWith(
      expect.objectContaining({ trigger: "initial_load", outcome: "skipped" }),
    )
  })

  it("reports a classification outage as validation_failed", async () => {
    deps.validateWithGlobals.mockRejectedValue(new Error("network down"))
    syncOnScreen([drawCell("c1", "select 1", false)])
    await flushAsync()
    expect(trackNotebookExecution).toHaveBeenLastCalledWith(
      expect.objectContaining({
        trigger: "initial_load",
        outcome: "validation_failed",
      }),
    )
  })

  it("reports an initial chart failure once without flooding telemetry on polls", async () => {
    deps.executeSingle.mockResolvedValue({
      ...dqlResult("select 1"),
      type: "error",
      error: "private server error",
    })
    syncOnScreen([drawCell("c1", "select 1", "1s")])
    await flushAsync()
    expect(trackMonitoringChartFailure).toHaveBeenCalledWith(
      BUFFER_ID,
      "c1",
      "query_error",
    )
    await vi.advanceTimersByTimeAsync(10_000)
    expect(trackMonitoringChartFailure).toHaveBeenCalledTimes(1)
  })

  it("does not classify a later poll failure as an initial chart failure", async () => {
    syncOnScreen([drawCell("c1", "select 1", "1s")])
    await flushAsync()
    deps.executeSingle.mockResolvedValue({
      ...dqlResult("select 1"),
      type: "error",
      error: "private server error",
    })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(trackMonitoringChartFailure).not.toHaveBeenCalled()
  })

  it("fetches once for a draw cell with auto-refresh off", async () => {
    // Given a draw cell with auto-refresh disabled and no prior data
    const cell = drawCell("c1", "select 1", false)

    // When the engine syncs it
    syncOnScreen([cell])
    await flushAsync()

    // Then it executes the query exactly once and settles the state
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    expect(deps.executeSingle).toHaveBeenCalledWith(
      "select 1",
      expect.any(AbortSignal),
      10_000,
      { background: true },
    )
    const state = engine.getState("c1")
    expect(state?.settledKey).toBe(state?.queriesKey)

    // And no further fetches happen over time
    await vi.advanceTimersByTimeAsync(120_000)
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)
  })

  it.each(["no frame", "empty result", "stopped"] as const)(
    "settles a newly visible Draw cell after the foreground run leaves %s",
    async (outcome) => {
      // Given a cell whose first Draw fetch becomes due during a foreground run
      const cell = drawCell("c1", "select @desk", false)
      deps.statementBinding.mockReturnValue("London")
      engine.noteRunStarted(cell.id)
      syncOnScreen([cell])
      await flushAsync()
      expect(deps.executeSingle).not.toHaveBeenCalled()

      // When the foreground run releases the cell
      if (outcome === "empty result") {
        const frame = dqlCellResult(cell.value)
        cellResults.set(cell.id, {
          ...frame,
          results: [
            { ...dqlResult(cell.value), type: "dql", dataset: [], count: 0 },
          ],
        })
        engine.noteCellRan(cell.id)
      } else if (outcome === "stopped") {
        engine.noteCellStopped(cell.id, cell)
      }
      engine.noteRunFinished(cell.id, cell)
      await flushAsync()

      // Then Draw fetches its missing rows, respects Stop, or shows the empty result
      expect(deps.executeSingle).toHaveBeenCalledTimes(
        outcome === "no frame" ? 1 : 0,
      )
      const state = engine.getState(cell.id)
      if (outcome === "stopped") expect(state?.fetchCancelled).toBe(true)
      else expect(state?.settledKey).toBe(state?.queriesKey)
    },
  )

  it("waits for explicit refresh when a transferred chart has no faithful snapshot", async () => {
    const cell = {
      ...drawCell("c1", "select 1", false),
      deferInitialDraw: true,
    }
    harness.beginLoadOnRequest()
    syncOnScreen([cell])
    await flushAsync()
    const frame = dqlCellResult("select 1")
    frame.results[0] = {
      ...frame.results[0],
      truncated: true,
    } as SingleQueryResult
    harness.settleLoad("c1", frame)
    await flushAsync()
    expect(deps.executeSingle).not.toHaveBeenCalled()
    expect(engine.getState("c1")?.settledKey).toBe(
      engine.getState("c1")?.queriesKey,
    )
    await engine.refresh("c1")
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)
  })

  it("refetches a drawn transferred chart whose frame later comes back unusable", async () => {
    // Given a transferred chart that drew its faithful in-memory frame
    const cell = {
      ...drawCell("c1", "select 1", false),
      deferInitialDraw: true,
    }
    harness.beginLoadOnRequest()
    syncOnScreen([cell])
    await flushAsync()
    harness.settleLoad("c1", dqlCellResult("select 1"))
    await flushAsync()
    // and the drawn frame cleared the cell's deferral
    syncOnScreen([{ ...cell, deferInitialDraw: undefined }])
    await flushAsync()
    expect(deps.executeSingle).not.toHaveBeenCalled()

    // When the frame is released and only a truncated copy reloads
    const truncated = dqlCellResult("select 1")
    truncated.results[0] = {
      ...truncated.results[0],
      truncated: true,
    } as SingleQueryResult
    cellResults.set("c1", truncated)
    engine.setVisible("c1", false)
    engine.setVisible("c1", true)
    await flushAsync()

    // Then the chart fetches instead of settling with no data
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)
  })

  it("allows explicitly selected polling for a transferred chart", async () => {
    const cell = {
      ...drawCell("c1", "select 1", false),
      deferInitialDraw: true,
    }
    syncOnScreen([cell])
    await flushAsync()
    expect(deps.executeSingle).not.toHaveBeenCalled()
    syncOnScreen([{ ...cell, autoRefresh: "1s" }])
    await flushAsync()
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)
  })

  it("resumes normal chart execution after editing transferred SQL", async () => {
    const cell = {
      ...drawCell("c1", "select 1", false),
      deferInitialDraw: true,
    }
    syncOnScreen([cell])
    await flushAsync()
    expect(deps.executeSingle).not.toHaveBeenCalled()
    syncOnScreen([{ ...cell, value: "select 2" }])
    await vi.advanceTimersByTimeAsync(301)
    await flushAsync()
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    syncOnScreen([{ ...cell, value: "select 3" }])
    await vi.advanceTimersByTimeAsync(301)
    await flushAsync()
    expect(deps.executeSingle).toHaveBeenCalledTimes(2)
  })

  it("writes fetched results into the cell result", async () => {
    // Given a draw cell whose query succeeds
    syncOnScreen([drawCell("c1", "select 1", false)])

    // When the fetch completes
    await flushAsync()

    // Then every statement lands in cell.result so the grid shows the same data
    expect(deps.setCellResult).toHaveBeenCalledTimes(1)
    const result = cellResults.get("c1")
    expect(result?.results).toHaveLength(1)
    expect(result?.results[0]).toMatchObject({ type: "dql", query: "select 1" })
  })

  it("skips the cell write when a poll tick returns an identical frame", async () => {
    // Given a polling cell whose query returns the same rows every tick
    syncOnScreen([drawCell("c1", "select 1", "1s")])
    await flushAsync()
    expect(deps.setCellResult).toHaveBeenCalledTimes(1)

    // When several ticks pass
    await vi.advanceTimersByTimeAsync(3000)

    // Then the unchanged frames never re-write the cell
    expect(deps.executeSingle.mock.calls.length).toBeGreaterThan(1)
    expect(deps.setCellResult).toHaveBeenCalledTimes(1)
  })

  it("updates a Draw snapshot's binding when the refreshed rows are equal", async () => {
    const sql = "select abs(@x)"
    deps.executeSingle.mockResolvedValue({
      ...dqlResult(sql),
      effectiveQuery: "select abs(-1)",
    })
    syncOnScreen([drawCell("c1", sql, false)])
    await flushAsync()
    expect(cellResults.get("c1")?.results[0]).toMatchObject({
      effectiveQuery: "select abs(-1)",
    })
    deps.executeSingle.mockResolvedValue({
      ...dqlResult(sql),
      effectiveQuery: "select abs(1)",
    })
    selectValues("select abs(1)")
    await flushAsync()
    expect(cellResults.get("c1")?.results[0]).toMatchObject({
      effectiveQuery: "select abs(1)",
    })
  })

  it("re-writes an identical frame after the result was released from memory", async () => {
    // Given a polling cell that settled a frame
    syncOnScreen([drawCell("c1", "select 1", "1s")])
    await flushAsync()
    expect(deps.setCellResult).toHaveBeenCalledTimes(1)

    // When the hydration engine releases cell.result and the next tick
    // returns the same rows
    cellResults.delete("c1")
    await vi.advanceTimersByTimeAsync(1000)

    // Then the frame is written again — the chart must not stay empty
    expect(deps.setCellResult).toHaveBeenCalledTimes(2)
    expect(cellResults.get("c1")?.results).toHaveLength(1)
  })

  describe("snapshot persistence", () => {
    const incrementingResults = () => {
      let tick = 0
      return vi.fn((_sql: string) => {
        tick += 1
        return Promise.resolve<QueryExecResult>({
          type: "dql",
          query: "select 1",
          columns: [{ name: "x", type: "INT" }],
          dataset: [[tick]],
          count: 1,
        })
      })
    }

    it("persists a snapshot after a successful fetch", async () => {
      // Given a draw cell whose query returns rows
      // When it fetches
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()

      // Then the frame is persisted under the cell's id
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)
      const snapshot = vi.mocked(persistCellSnapshot).mock.calls[0][0]
      expect(snapshot).toMatchObject({ bufferId: BUFFER_ID, cellId: "c1" })
      expect(snapshot.results).toHaveLength(1)
    })

    it("persists the run token of the frame it saves", async () => {
      // Given a draw cell whose fetch settles a frame
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()

      // Then the snapshot keeps that frame's run token for rehydration
      const snapshot = vi.mocked(persistCellSnapshot).mock.calls[0][0]
      const current = cellResults.get("c1")
      expect(snapshot.results).toBe(current?.results)
      expect(typeof current?.timestamp).toBe("number")
      expect(snapshot.runToken).toBe(current?.timestamp)
    })

    it("notifies the persisted frame with the exact array held by the cell", async () => {
      // Given a draw cell whose fetch persists
      // When the save confirms
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()

      // Then onSnapshotPersisted receives the same array instance that sits in
      // cell.result, so the hydration engine can mark it releasable
      expect(deps.onSnapshotPersisted).toHaveBeenCalledTimes(1)
      const [cellId, results] = deps.onSnapshotPersisted.mock.calls[0]
      expect(cellId).toBe("c1")
      expect(results).toBe(cellResults.get("c1")?.results)
    })

    it("does not notify when the save fails", async () => {
      // Given a save that fails
      vi.mocked(persistCellSnapshot).mockResolvedValueOnce(false)

      // When the cell fetches
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()

      // Then the frame is not reported as persisted
      expect(deps.onSnapshotPersisted).not.toHaveBeenCalled()
    })

    it("re-persists an identical frame after a failed save", async () => {
      // Given a polling cell whose first save fails
      vi.mocked(persistCellSnapshot).mockResolvedValueOnce(false)
      syncOnScreen([drawCell("c1", "select 1", "1s")])
      await flushAsync()
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)

      // When later ticks return the identical frame
      await vi.advanceTimersByTimeAsync(11_000)

      // Then the frame is saved again once the throttle window reopens —
      // identical data does not excuse a failed persist
      expect(
        vi.mocked(persistCellSnapshot).mock.calls.length,
      ).toBeGreaterThanOrEqual(2)
      expect(deps.onSnapshotPersisted).toHaveBeenCalled()
    })

    it("throttles snapshot writes while the chart auto-refreshes", async () => {
      // Given an auto-refreshing cell whose data changes every tick
      deps.executeSingle = incrementingResults()

      // When it polls once per second
      syncOnScreen([drawCell("c1", "select 1", "1s")])
      await flushAsync()
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)

      // Then ticks inside the 10s throttle window don't re-persist
      await vi.advanceTimersByTimeAsync(9000)
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)

      // And the first tick past the window persists again
      await vi.advanceTimersByTimeAsync(2000)
      expect(persistCellSnapshot).toHaveBeenCalledTimes(2)
    })

    it("does not re-persist an unchanged frame", async () => {
      // Given an auto-refreshing cell whose query returns identical rows
      // When it polls well past the throttle window
      syncOnScreen([drawCell("c1", "select 1", "1s")])
      await flushAsync()
      await vi.advanceTimersByTimeAsync(30000)

      // Then only the first frame is persisted — the rest dedupe away
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)
    })

    it("persists the full frame with tabs and summary, like a run would", async () => {
      // Given a two-statement script where the second statement errors
      deps.executeSingle = vi.fn((sql: string) =>
        sql === "select 2"
          ? Promise.resolve<QueryExecResult>({
              type: "error",
              query: sql,
              columns: [],
              dataset: [],
              count: 0,
              error: "boom",
            })
          : Promise.resolve(dqlResult(sql)),
      )

      // When the chart fetches
      syncOnScreen([drawCell("c1", "select 1; select 2", false)])
      await flushAsync()

      // Then the snapshot keeps every statement — error tab included — plus
      // the script summary and tab index a run-mode save would have written,
      // so a reload in run mode restores an undegraded grid
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)
      const snapshot = vi.mocked(persistCellSnapshot).mock.calls[0][0]
      expect(snapshot.results.map((r) => r.type)).toEqual(["dql", "error"])
      expect(snapshot.activeResultIndex).toBe(0)
      expect(snapshot.script).toMatchObject({ successCount: 1, failedCount: 1 })
    })

    it("saves a throttled final frame once the window reopens, even if polling stopped", async () => {
      // Given an auto-refreshing cell whose data changes every tick
      deps.executeSingle = incrementingResults()
      syncOnScreen([drawCell("c1", "select 1", "1s")])
      await flushAsync()
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)

      // When a changed frame lands inside the throttle window and the cell
      // then scrolls out of view (polling pauses, no further ticks retry)
      await vi.advanceTimersByTimeAsync(1000)
      engine.setVisible("c1", false)
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)

      // Then the blocked frame persists when the throttle window reopens
      await vi.advanceTimersByTimeAsync(10_000)
      expect(persistCellSnapshot).toHaveBeenCalledTimes(2)
    })

    it("flushes a throttled frame to storage on demand", async () => {
      // Given a changed frame blocked by the throttle after polling paused
      deps.executeSingle = incrementingResults()
      syncOnScreen([drawCell("c1", "select 1", "1s")])
      await flushAsync()
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1000)
      engine.setVisible("c1", false)
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)

      // When a flush is requested before the throttle window reopens
      await engine.flushPendingSnapshots()

      // Then the latest frame is written now, not after the remaining window
      expect(persistCellSnapshot).toHaveBeenCalledTimes(2)
      const flushed = vi.mocked(persistCellSnapshot).mock.calls[1][0].results[0]
      if (flushed.type !== "dql") throw new Error("expected dql")
      expect(flushed.dataset).toEqual([[2]])

      // And the reopening window has nothing left to persist
      await vi.advanceTimersByTimeAsync(10_000)
      expect(persistCellSnapshot).toHaveBeenCalledTimes(2)
    })

    it("drops a pending throttled frame when the SQL changes", async () => {
      // Given an auto-refreshing cell with a changed frame blocked by the throttle
      deps.executeSingle = incrementingResults()
      syncOnScreen([drawCell("c1", "select 1", "1s")])
      await flushAsync()
      await vi.advanceTimersByTimeAsync(1000)
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)

      // When the SQL changes before the throttle window reopens
      engine.sync([drawCell("c1", "select 2", false)])
      await vi.advanceTimersByTimeAsync(301)
      await flushAsync()
      expect(persistCellSnapshot).toHaveBeenCalledTimes(2)

      // Then the old SQL's blocked frame never persists under the new SQL
      await vi.advanceTimersByTimeAsync(15_000)
      expect(persistCellSnapshot).toHaveBeenCalledTimes(2)
    })

    it("clears the persisted snapshot when a fetch yields no chartable rows", async () => {
      // Given a query that returns an empty result set
      deps.executeSingle = vi.fn((_sql: string) =>
        Promise.resolve<QueryExecResult>({
          type: "dql",
          query: "select 1",
          columns: [{ name: "x", type: "INT" }],
          dataset: [],
          count: 0,
        }),
      )

      // When the cell fetches
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()

      // Then nothing is saved and the stale snapshot is deleted
      expect(persistCellSnapshot).not.toHaveBeenCalled()
      expect(deleteCellSnapshot).toHaveBeenCalledWith(BUFFER_ID, "c1")
    })

    it("retries a failed snapshot delete on the next rowless frame", async () => {
      // Given a polling chart whose first snapshot delete will fail
      vi.mocked(deleteCellSnapshot).mockRejectedValueOnce(new Error("locked"))
      syncOnScreen([drawCell("c1", "select 1", "1s")])
      await flushAsync()
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)

      // When the query starts returning no rows
      deps.executeSingle = vi.fn((sql: string) =>
        Promise.resolve<QueryExecResult>({
          type: "dql",
          query: sql,
          columns: [{ name: "x", type: "INT" }],
          dataset: [],
          count: 0,
        }),
      )
      await vi.advanceTimersByTimeAsync(1000)
      expect(deleteCellSnapshot).toHaveBeenCalledTimes(1)

      // And the identical rowless frame arrives on the next tick
      await vi.advanceTimersByTimeAsync(1000)

      // Then the delete is retried — old rows must not survive on disk to be
      // resurrected on reload
      expect(
        vi.mocked(deleteCellSnapshot).mock.calls.length,
      ).toBeGreaterThanOrEqual(2)

      // And once a delete confirms, further rowless ticks stop re-deleting
      const settledCount = vi.mocked(deleteCellSnapshot).mock.calls.length
      await vi.advanceTimersByTimeAsync(2000)
      expect(deleteCellSnapshot).toHaveBeenCalledTimes(settledCount)
    })

    it("drops the throttle-blocked frame when the cell leaves draw mode", async () => {
      // Given a polling chart with a changed frame blocked by the throttle
      deps.executeSingle = incrementingResults()
      syncOnScreen([drawCell("c1", "select 1", "1s")])
      await flushAsync()
      await vi.advanceTimersByTimeAsync(1000)
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)

      // When the user switches the cell back to run mode
      engine.sync([{ ...drawCell("c1", "select 1", "1s"), mode: undefined }])
      await vi.advanceTimersByTimeAsync(15_000)

      // Then the blocked frame never persists — saving it would resurrect the
      // snapshot the toggle-off just deleted
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)
    })

    it("persists the throttle-blocked final frame on engine teardown", async () => {
      // Given a polling chart with a changed frame blocked by the throttle
      deps.executeSingle = incrementingResults()
      syncOnScreen([drawCell("c1", "select 1", "1s")])
      await flushAsync()
      await vi.advanceTimersByTimeAsync(1000)
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)

      // When the notebook unmounts mid-throttle
      engine.destroy()

      // Then the final frame persists so a reload restores the latest data
      expect(persistCellSnapshot).toHaveBeenCalledTimes(2)
      const snapshot = vi.mocked(persistCellSnapshot).mock.calls[1][0]
      expect(snapshot.results).toBe(cellResults.get("c1")?.results)
    })

    it("discards a fetch that resolves after the cell left draw mode", async () => {
      // Given a draw cell whose fetch response is still in flight
      let resolveFetch: () => void = () => {}
      deps.executeSingle = vi.fn(
        (sql: string) =>
          new Promise<QueryExecResult>((resolve) => {
            resolveFetch = () => resolve(dqlResult(sql))
          }),
      )
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()

      // When the cell exits draw mode before the response lands (the engine's
      // teardown effect has not run yet, so nothing aborted the fetch)
      deps.isDrawCell.mockReturnValue(false)
      resolveFetch()
      await flushAsync()

      // Then no chart rows land in the run-mode cell and nothing persists
      expect(deps.setCellResult).not.toHaveBeenCalled()
      expect(persistCellSnapshot).not.toHaveBeenCalled()
    })

    it("drops the throttle-blocked frame when the cell is deleted", async () => {
      // Given a polling chart with a changed frame blocked by the throttle
      deps.executeSingle = incrementingResults()
      syncOnScreen([drawCell("c1", "select 1", "1s")])
      await flushAsync()
      await vi.advanceTimersByTimeAsync(1000)
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)

      // When the cell is deleted outright
      engine.sync([])
      await vi.advanceTimersByTimeAsync(15_000)

      // Then the blocked frame never persists — no orphan record
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)
    })
  })

  describe("stopping the first chart fetch", () => {
    // Like the real client, the fake rejects once its signal aborts.
    const deferFetch = () => {
      let resolveFetch: () => void = () => {}
      deps.executeSingle = vi.fn(
        (sql: string, signal?: AbortSignal) =>
          new Promise<QueryExecResult>((resolve, reject) => {
            resolveFetch = () => resolve(dqlResult(sql))
            signal?.addEventListener(
              "abort",
              () => reject(new Error("aborted")),
              { once: true },
            )
          }),
      )
      return () => resolveFetch()
    }

    it("aborts the round, settles the canvas as cancelled, and discards the late response", async () => {
      // Given a draw cell whose first fetch is still in flight
      const resolveFetch = deferFetch()
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()
      expect(engine.getState("c1")?.fetching).toBe(true)

      // When the user stops the fetch
      engine.cancelChartFetch("c1")

      // Then the round is over and the chart no longer reads as loading
      const state = engine.getState("c1")!
      expect(state.fetching).toBe(false)
      expect(state.fetchCancelled).toBe(true)
      expect(deriveChartLoading(state, { kind: "missing" }, false)).toBe(false)

      // And the aborted response never lands
      resolveFetch()
      await flushAsync()
      expect(deps.setCellResult).not.toHaveBeenCalled()
    })

    it.each([
      [
        "the cell scrolls out and back",
        () => {
          engine.setVisible("c1", false)
          engine.setVisible("c1", true)
        },
      ],
      [
        "the browser tab is hidden and shown",
        () => {
          setDocumentHidden(true)
          setDocumentHidden(false)
        },
      ],
    ])("keeps a stopped fetch stopped when %s", async (_trigger, reveal) => {
      // Given a stopped first fetch on a draw cell with auto-refresh off
      deferFetch()
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()
      engine.cancelChartFetch("c1")

      // When the cell is revealed again
      reveal()
      await vi.advanceTimersByTimeAsync(60_000)

      // Then the stopped query is not sent again and the canvas stays cancelled
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
      expect(engine.getState("c1")?.fetchCancelled).toBe(true)
      expect(engine.getState("c1")?.fetching).toBe(false)
    })

    it("a stopped first fetch reads again for a new variable value, not for the same one", async () => {
      // Given a stopped first fetch of a draw cell that reads a variable
      deps.statementBinding.mockReturnValue("east")
      deferFetch()
      syncOnScreen([drawCell("c1", "select @station", false)])
      await flushAsync()
      engine.cancelChartFetch("c1")

      // When the same value is set again, nothing is read
      engine.variablesChanged()
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)

      // When another value is selected, the chart reads it
      selectValues("west")
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)
      expect(engine.getState("c1")?.fetchCancelled).toBe(false)
    })

    it("an SQL edit after a stopped first fetch fetches the new SQL", async () => {
      // Given a stopped first fetch on a draw cell with auto-refresh off
      deferFetch()
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()
      engine.cancelChartFetch("c1")

      // When the user edits the SQL and the edit debounce elapses
      engine.sync([drawCell("c1", "select 2", false)])
      await vi.advanceTimersByTimeAsync(301)
      await flushAsync()

      // Then the new SQL is fetched and the cancelled marker is gone
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)
      expect(deps.executeSingle).toHaveBeenLastCalledWith(
        "select 2",
        expect.anything(),
        expect.anything(),
        { background: true },
      )
      expect(engine.getState("c1")?.fetchCancelled).toBe(false)
    })

    it("a retry clears the cancelled marker and fetches again", async () => {
      // Given a stopped first fetch
      const resolveFetch = deferFetch()
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()
      engine.cancelChartFetch("c1")

      // When the user retries
      void engine.refresh("c1")
      await flushAsync()

      // Then a fresh round is in flight without the marker
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)
      expect(engine.getState("c1")?.fetchCancelled).toBe(false)
      expect(engine.getState("c1")?.fetching).toBe(true)

      // And its response settles the chart
      resolveFetch()
      await flushAsync()
      expect(deps.setCellResult).toHaveBeenCalledTimes(1)
      const state = engine.getState("c1")!
      expect(state.settledKey).toBe(state.queriesKey)
    })

    it.each([
      [
        "the cell scrolls out and back",
        () => {
          engine.setVisible("c1", false)
          engine.setVisible("c1", true)
        },
      ],
      [
        "the browser tab is hidden and shown",
        () => {
          setDocumentHidden(true)
          setDocumentHidden(false)
        },
      ],
    ])(
      "keeps a stopped fetch stopped on a polling cell when %s, until the next tick",
      async (_trigger, reveal) => {
        // Given a stopped first fetch on a draw cell that polls every minute
        deferFetch()
        syncOnScreen([drawCell("c1", "select 1", "1m")])
        await flushAsync()
        engine.cancelChartFetch("c1")

        // When the cell is revealed again a few seconds later
        await vi.advanceTimersByTimeAsync(5_000)
        reveal()
        await vi.advanceTimersByTimeAsync(30_000)

        // Then the stopped query is not sent before the interval elapses
        expect(deps.executeSingle).toHaveBeenCalledTimes(1)
        expect(engine.getState("c1")?.fetchCancelled).toBe(true)
        expect(engine.getState("c1")?.fetching).toBe(false)

        // And the next tick fetches again
        await vi.advanceTimersByTimeAsync(30_000)
        expect(deps.executeSingle).toHaveBeenCalledTimes(2)
        expect(engine.getState("c1")?.fetchCancelled).toBe(false)
        expect(engine.getState("c1")?.fetching).toBe(true)
      },
    )

    it("keeps a stopped fetch stopped on an Auto cell until the adaptive interval elapses", async () => {
      // Given an Auto draw cell whose first fetch ran 3 s before the user
      // stopped it, so the adaptive loop settled on a 6 s interval. The loop
      // measures rounds with performance.now, which follows the fake clock here.
      const perfBase = Date.now()
      const perfNow = vi
        .spyOn(performance, "now")
        .mockImplementation(() => Date.now() - perfBase)
      try {
        deferFetch()
        syncOnScreen([drawCell("c1", "select 1", true)])
        await flushAsync()
        await vi.advanceTimersByTimeAsync(3_000)
        engine.cancelChartFetch("c1")
        await flushAsync()

        // When the cell is revealed again a second later
        await vi.advanceTimersByTimeAsync(1_000)
        engine.setVisible("c1", false)
        engine.setVisible("c1", true)
        await vi.advanceTimersByTimeAsync(4_000)

        // Then the stopped query waits for the adaptive interval, not the 2 s
        // floor
        expect(deps.executeSingle).toHaveBeenCalledTimes(1)
        expect(engine.getState("c1")?.fetchCancelled).toBe(true)

        // And the tick lands when it was due
        await vi.advanceTimersByTimeAsync(2_000)
        expect(deps.executeSingle).toHaveBeenCalledTimes(2)
        expect(engine.getState("c1")?.fetchCancelled).toBe(false)
      } finally {
        perfNow.mockRestore()
      }
    })

    it("the next auto-refresh tick fetches again after a stop", async () => {
      // Given a polling draw cell whose first fetch was stopped
      deferFetch()
      syncOnScreen([drawCell("c1", "select 1", "1s")])
      await flushAsync()
      engine.cancelChartFetch("c1")

      // When the poll interval elapses
      await vi.advanceTimersByTimeAsync(1000)

      // Then the marker is gone and a new round is in flight
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)
      expect(engine.getState("c1")?.fetchCancelled).toBe(false)
      expect(engine.getState("c1")?.fetching).toBe(true)
    })

    it("is a no-op once the round has settled", async () => {
      // Given a draw cell whose first fetch already landed
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()
      expect(deps.setCellResult).toHaveBeenCalledTimes(1)

      // When a stale stop arrives
      engine.cancelChartFetch("c1")

      // Then the settled frame is untouched
      const state = engine.getState("c1")!
      expect(state.fetchCancelled).toBe(false)
      expect(state.settledKey).toBe(state.queriesKey)
    })

    it("a snapshot load still shows loading over a cancelled marker", () => {
      // Given a cancelled state whose result snapshot is hydrating
      const state = {
        ...pendingCellFetchState("select 1"),
        fetchCancelled: true,
      }

      // When the loading flag derives while the load is in flight and after it
      const whileLoading = deriveChartLoading(state, { kind: "missing" }, true)
      const afterLoad = deriveChartLoading(state, { kind: "missing" }, false)

      // Then hydration wins until the snapshot settles
      expect(whileLoading).toBe(true)
      expect(afterLoad).toBe(false)
    })
  })

  describe("settling from existing data", () => {
    it("settles on a matching cell result with rows instead of fetching", async () => {
      // Given a cell result produced by the exact same query (grid → chart)
      cellResults.set("c1", dqlCellResult("select 1"))

      // When the engine syncs the draw cell with auto-refresh off
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()

      // Then the data settles without a fetch or a re-write
      expect(deps.executeSingle).not.toHaveBeenCalled()
      expect(deps.setCellResult).not.toHaveBeenCalled()
      const state = engine.getState("c1")
      expect(state?.settledKey).toBe(state?.queriesKey)
    })

    it("fetches newly available rows when opening a chart after an empty notebook run", async () => {
      // Given an ordinary cell with a successful zero-row Run result
      const sql = "select x, y from readings"
      const chart = drawCell("c1", sql, false)
      cellResults.set(chart.id, {
        ...dqlCellResult(sql),
        results: [{ ...dqlResult(sql), type: "dql", dataset: [], count: 0 }],
      })
      syncOnScreen([{ ...chart, mode: undefined }])
      await flushAsync()
      expect(deps.executeSingle).not.toHaveBeenCalled()

      // When rows become available and the user opens the chart for the same SQL
      const rows = [
        [1, 12],
        [2, 24],
      ]
      deps.executeSingle.mockResolvedValue({
        ...dqlResult(sql),
        dataset: rows,
        count: 2,
      })
      syncOnScreen([chart])
      await flushAsync()

      // Then Draw issues one fresh read and settles on the new rows
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
      expect(deps.executeSingle).toHaveBeenCalledWith(
        sql,
        expect.any(AbortSignal),
        10_000,
        { background: true },
      )
      expect(toChartResult(cellResults.get(chart.id), [sql])).toMatchObject({
        kind: "settled",
        results: [{ dataset: rows }],
      })
      expect(engine.getState(chart.id)?.settledKey).toBe(sql)
    })

    it("keeps a captured empty editor result when transferred directly as a chart", async () => {
      // Given an editor result captured by the Chart in notebook action
      const sql = "select x, y from readings"
      const [chart] = createTransferCells([
        {
          sql,
          mode: "draw",
          result: { ...dqlResult(sql), type: "dql", dataset: [], count: 0 },
        },
      ])
      harness.beginLoadOnRequest()

      // When the new notebook hydrates the captured result
      const captured = chart.result!
      syncOnScreen([{ ...chart, result: undefined }])
      harness.settleLoad(chart.id, captured)
      await flushAsync()

      // Then it shows that empty result without rerunning the editor query
      expect(deps.executeSingle).not.toHaveBeenCalled()
      expect(cellResults.get(chart.id)).toBe(captured)
      expect(engine.getState(chart.id)?.settledKey).toBe(sql)
    })

    it("fetches when the result holds running leftovers from an aborted run", async () => {
      // Given a run → draw switch that left transient entries behind
      cellResults.set("c1", {
        results: [{ type: "running", query: "select 1" }],
        activeResultIndex: 0,
        timestamp: 0,
      })

      // When the engine syncs the draw cell
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()

      // Then it fetches fresh data instead of settling on the transient
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
      expect(cellResults.get("c1")?.results[0]).toMatchObject({ type: "dql" })
    })

    it("fetches when the matching result has no chartable rows", async () => {
      // Given an adopted result whose only statement errored
      cellResults.set("c1", {
        results: [{ type: "error", query: "select 1", error: "boom" }],
        activeResultIndex: 0,
        timestamp: 0,
      })

      // When the engine syncs the draw cell
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()

      // Then it fetches instead of settling on a rowless frame
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    })

    it("keeps an engine-settled error frame without refetching on reveal", async () => {
      // Given a fetch that settled with a server-side error
      deps.executeSingle.mockImplementation((sql: string) =>
        Promise.resolve({
          type: "error",
          query: sql,
          columns: [],
          dataset: [],
          count: 0,
          error: "table does not exist",
        } as QueryExecResult),
      )
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)

      // When the cell is hidden and revealed again
      engine.setVisible("c1", false)
      engine.setVisible("c1", true)
      await flushAsync()

      // Then the settled error frame stands — no refetch loop
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    })

    it("waits for an in-flight result load and settles on the loaded frame", async () => {
      // Given a snapshot load that starts when the engine asks for data
      harness.beginLoadOnRequest()
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()
      expect(deps.executeSingle).not.toHaveBeenCalled()

      // When the load settles with a matching frame
      harness.settleLoad("c1", dqlCellResult("select 1"))
      await flushAsync()

      // Then the chart settles on it without fetching
      expect(deps.executeSingle).not.toHaveBeenCalled()
      const state = engine.getState("c1")
      expect(state?.settledKey).toBe(state?.queriesKey)
    })

    it("fetches after a result load settles missing", async () => {
      // Given a snapshot load in flight
      harness.beginLoadOnRequest()
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()
      expect(deps.executeSingle).not.toHaveBeenCalled()

      // When the load finds no snapshot
      harness.settleLoad("c1", "missing")
      await flushAsync()

      // Then the engine falls back to a live fetch
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    })

    it("fetches after a result load fails", async () => {
      // Given a snapshot load in flight
      harness.beginLoadOnRequest()
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()

      // When the load exhausts its retries
      harness.settleLoad("c1", "failed")
      await flushAsync()

      // Then the engine falls back to a live fetch instead of hanging
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    })

    it("fetches when the loaded snapshot is truncated", async () => {
      // Given a load that restores a byte-capped frame
      harness.beginLoadOnRequest()
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()

      // When the truncated frame lands
      harness.settleLoad("c1", {
        results: [
          {
            type: "dql",
            query: "select 1",
            columns: [{ name: "x", type: "INT" }],
            dataset: [[1]],
            count: 5000,
            timestamp: 0,
            truncated: true,
          },
        ],
        activeResultIndex: 0,
        timestamp: 0,
      })
      await flushAsync()

      // Then the partial rows don't settle the chart — it refetches the frame
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    })

    it("unsubscribes a pending load wait on destroy", async () => {
      // Given an engine waiting on a result load
      harness.beginLoadOnRequest()
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()
      expect(harness.loadListeners.get("c1")?.size).toBe(1)

      // When the engine is destroyed mid-wait
      engine.destroy()

      // Then the listener is gone and a late settle reaches nothing
      expect(harness.loadListeners.get("c1")?.size).toBe(0)
      harness.settleLoad("c1", dqlCellResult("select 1"))
      await flushAsync()
      expect(deps.executeSingle).not.toHaveBeenCalled()
    })
  })

  describe("chart slot errors", () => {
    const errorResult = (query: string): QueryExecResult => ({
      type: "error",
      query,
      columns: [],
      dataset: [],
      count: 0,
      error: "boom",
    })

    it("keys a failed statement's fetch error to its own slot and reports it to the agent", async () => {
      // Given a two-statement chart whose second statement fails
      deps.executeSingle.mockImplementation((sql: string) =>
        Promise.resolve(
          sql === "select bad" ? errorResult(sql) : dqlResult(sql),
        ),
      )

      // When the fetch round settles
      syncOnScreen([drawCell("c1", "select 1; select bad", false)])
      await flushAsync()

      // Then only the failing statement's slot carries the error
      const state = engine.getState("c1")
      expect(state?.slotErrors.get(keyOf("select bad"))).toBe("boom")
      expect(state?.slotErrors.size).toBe(1)

      // And the agent view reports it as the last refresh error
      expect(engine.readRefreshState().get("c1")?.lastRefreshError).toBe("boom")
    })

    it("restores a loaded frame's error onto its own statement's slot", async () => {
      // Given a snapshot load in flight for a two-statement chart
      harness.beginLoadOnRequest()
      syncOnScreen([drawCell("c1", "select 1; select bad", false)])
      await flushAsync()

      // When the load settles with a frame whose second statement errored
      harness.settleLoad("c1", {
        results: [
          dqlCellResult("select 1", 1).results[0],
          {
            type: "error",
            query: "select bad",
            error: "old boom",
            fetchedAt: 1,
          },
        ],
        activeResultIndex: 0,
        timestamp: 1,
      })
      await flushAsync()

      // Then the chart settles on the frame without fetching
      expect(deps.executeSingle).not.toHaveBeenCalled()

      // And the error lands on the failing statement's slot and the agent view
      const state = engine.getState("c1")
      expect(state?.slotErrors.get(keyOf("select bad"))).toBe("old boom")
      expect(state?.slotErrors.size).toBe(1)
      expect(engine.readRefreshState().get("c1")?.lastRefreshError).toBe(
        "old boom",
      )
    })
  })

  it("clears result, load status and snapshot when the SQL becomes empty", async () => {
    // Given a settled draw cell with a frame and a snapshot
    syncOnScreen([drawCell("c1", "select 1", false)])
    await flushAsync()
    expect(cellResults.get("c1")).toBeDefined()

    // When the SQL is cleared
    engine.sync([drawCell("c1", "", false)])
    await vi.advanceTimersByTimeAsync(301)
    await flushAsync()

    // Then memory, hydration status and disk are invalidated together, so an
    // in-flight snapshot read cannot resurrect the cleared rows
    expect(cellResults.get("c1")).toBeUndefined()
    expect(deps.noteResultMissing).toHaveBeenCalledWith("c1")
    expect(deleteCellSnapshot).toHaveBeenCalledWith(BUFFER_ID, "c1")
  })

  it("does not skip the catch-up fetch after a poll aborted during its start jitter", async () => {
    // Given a jittered engine whose cell holds an old settled frame
    const jittered = new CellRefreshEngine(
      BUFFER_ID,
      () => deps as CellRefreshDeps,
      { initialFetchJitterMs: 300 },
    )
    cellResults.set("c1", dqlCellResult("select 1"))
    jittered.setVisible("c1", true)
    jittered.sync([drawCell("c1", "select 1", "1s")])

    // When the poll is aborted mid-jitter (cell hidden), the data goes stale
    // off-screen, and the cell is then revealed again
    jittered.setVisible("c1", false)
    await vi.advanceTimersByTimeAsync(5000)
    jittered.setVisible("c1", true)
    await vi.advanceTimersByTimeAsync(300)

    // Then the resumed poll fetches immediately instead of waiting an interval
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    jittered.destroy()
  })

  it("polls on a fixed interval without any mounted component", async () => {
    // Given a draw cell with a fixed 1s auto-refresh interval
    syncOnScreen([drawCell("c1", "select 1", "1s")])

    // When the poll loop runs — an immediate first fetch, then one per interval
    await flushAsync()
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)

    // Then each elapsed interval triggers exactly one more fetch
    await vi.advanceTimersByTimeAsync(1000)
    expect(deps.executeSingle).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(deps.executeSingle).toHaveBeenCalledTimes(3)
  })

  it.each([
    { name: "nobody touches it", refreshAt: null, reads: [2.5, 4.5, 6.5] },
    // The refresh takes the place of the round that waited, and the loop goes
    // on two seconds after that.
    { name: "it is refreshed", refreshAt: 1, reads: [2.5, 3, 5] },
  ])(
    "keeps the pace of an Auto cell that waited for a list while $name",
    async ({ refreshAt, reads }) => {
      // Given an Auto cell whose list takes 2.5 s to load, and quick reads
      const start = Date.now()
      const perfNow = vi
        .spyOn(performance, "now")
        .mockImplementation(() => Date.now())
      const capture = deps.captureExecution
      const loaded = new Promise((resolve) => setTimeout(resolve, 2_500))
      deps.captureExecution = async (_cellId, _sql, signal) => {
        await untilReadyOrAborted(() => loaded, signal)
        return capture()
      }
      const readAt: number[] = []
      deps.executeSingle.mockImplementation((sql) => {
        readAt.push((Date.now() - start) / 1_000)
        return Promise.resolve(dqlResult(sql))
      })
      try {
        syncOnScreen([drawCell("c1", "select @desk", true)])

        // When it goes on for a while
        if (refreshAt !== null) {
          await vi.advanceTimersByTimeAsync(refreshAt * 1_000)
          void engine.refresh("c1")
        }
        await vi.advanceTimersByTimeAsync(start + 6_900 - Date.now())

        // Then it is read every two seconds, as without the wait
        expect(readAt).toEqual(reads)
      } finally {
        perfNow.mockRestore()
      }
    },
  )

  it("skips the poll's immediate first fetch when a fresh result was adopted", async () => {
    // Given a just-run grid result and a fixed 1s interval
    cellResults.set("c1", dqlCellResult("select 1", Date.now()))

    // When the engine syncs the cell
    syncOnScreen([drawCell("c1", "select 1", "1s")])
    await flushAsync()

    // Then the adopted frame serves as the first tick, and the poll only
    // fetches after one full interval
    expect(deps.executeSingle).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)
  })

  it("polls immediately when the adopted result is old", async () => {
    // Given a stale settled frame (a snapshot from a previous session)
    cellResults.set("c1", dqlCellResult("select 1", 0))

    // When the engine syncs the polling cell
    syncOnScreen([drawCell("c1", "select 1", "1s")])
    await flushAsync()

    // Then the poll refreshes the old frame right away
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)
  })

  it("keeps polling after a chart → grid → chart toggle without new observer events", async () => {
    // Given a visible polling chart
    syncOnScreen([drawCell("c1", "select 1", "1s")])
    await flushAsync()
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)

    // When the user switches to the grid and back — the cell never leaves the
    // viewport, so the visibility observer reports nothing new
    engine.sync([{ ...drawCell("c1", "select 1", "1s"), mode: undefined }])
    engine.sync([drawCell("c1", "select 1", "1s")])
    await flushAsync()

    // Then the recreated entry still counts as visible and the poll resumes
    const callsAtReturn = deps.executeSingle.mock.calls.length
    await vi.advanceTimersByTimeAsync(3000)
    expect(deps.executeSingle.mock.calls.length).toBeGreaterThan(callsAtReturn)
  })

  it("drops the visibility record only when the cell is deleted", async () => {
    // Given a visible polling chart
    syncOnScreen([drawCell("c1", "select 1", "1s")])
    await flushAsync()

    // When the cell is deleted and later a NEW cell reuses nothing of it
    engine.sync([])
    engine.sync([drawCell("c1", "select 1", "1s")])
    await flushAsync()

    // Then the recreated entry starts hidden until an observer reports it
    const calls = deps.executeSingle.mock.calls.length
    await vi.advanceTimersByTimeAsync(3000)
    expect(deps.executeSingle.mock.calls.length).toBe(calls)
  })

  it("stops polling when the cell leaves draw mode", async () => {
    // Given a polling draw cell
    syncOnScreen([drawCell("c1", "select 1", "1s")])
    await flushAsync()
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)

    // When the cell is no longer in draw mode
    engine.sync([{ ...drawCell("c1", "select 1", "1s"), mode: undefined }])

    // Then no further fetches happen and the entry's state is gone
    await vi.advanceTimersByTimeAsync(10_000)
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    expect(engine.getState("c1")).toBeUndefined()
  })

  it("refetches when the refresh-chart event fires, even with auto-refresh off", async () => {
    // Given a settled draw cell with auto-refresh off
    syncOnScreen([drawCell("c1", "select 1", false)])
    await flushAsync()
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)

    // When the toolbar publishes a manual refresh
    eventBus.publish(EventType.NOTEBOOK_CELL_REFRESH_CHART, { cellId: "c1" })
    await flushAsync()

    // Then the cell refetches once
    expect(deps.executeSingle).toHaveBeenCalledTimes(2)
  })

  it("debounces SQL changes before refetching", async () => {
    // Given a settled draw cell
    syncOnScreen([drawCell("c1", "select 1", false)])
    await flushAsync()
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)

    // When the SQL changes
    engine.sync([drawCell("c1", "select 2", false)])

    // Then nothing refetches inside the debounce window
    await vi.advanceTimersByTimeAsync(299)
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)

    // And the new SQL fetches once the debounce elapses
    await vi.advanceTimersByTimeAsync(301)
    await flushAsync()
    expect(deps.executeSingle).toHaveBeenCalledTimes(2)
    expect(deps.executeSingle).toHaveBeenLastCalledWith(
      "select 2",
      expect.any(AbortSignal),
      10_000,
      { background: true },
    )
  })

  it("keeps the old frame in the cell while the new query fetches", async () => {
    // Given a settled draw cell showing the old query's rows
    syncOnScreen([drawCell("c1", "select 1", false)])
    await flushAsync()
    const oldFrame = cellResults.get("c1")
    expect(oldFrame?.results[0]).toMatchObject({ query: "select 1" })

    // When the SQL changes and the new query's fetch begins but hasn't landed
    deps.executeSingle = vi.fn(
      (_sql: string) => new Promise<QueryExecResult>(() => undefined),
    )
    engine.sync([drawCell("c1", "select 2", false)])
    await vi.advanceTimersByTimeAsync(301)
    await flushAsync()

    // Then the grid keeps the old rows (the chart gates them out as stale)
    // and the engine reports the fetch in flight
    expect(cellResults.get("c1")).toBe(oldFrame)
    expect(engine.getState("c1")?.fetching).toBe(true)
    expect(toChartResult(cellResults.get("c1"), ["select 2"]).kind).toBe(
      "stale",
    )
  })

  describe("chart zoom on SQL edits", () => {
    const scope = { bufferId: BUFFER_ID, cellId: "c1" }
    const window = { mode: "pinned-pct", start: 20, end: 60 } as const
    let changes: number
    let unsubscribe: () => void

    const zoomedDrawCell = async () => {
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()
      setChartZoomAxes(scope, { time: false, axes: { x0: "category" } })
      setChartZoom(scope, "x0", window)
      changes = 0
    }

    const editSql = async (value: string) => {
      engine.sync([drawCell("c1", value, false)])
      await vi.advanceTimersByTimeAsync(301)
      await flushAsync()
    }

    beforeEach(() => {
      changes = 0
      unsubscribe = subscribeChartZoom(scope, () => changes++)
    })

    afterEach(() => {
      unsubscribe()
      clearChartZoom(scope)
    })

    it.each([
      ["a statement is modified", "select 2"],
      ["a statement is added", "select 1; select 2"],
    ])("resets the zoom when %s", async (_change, value) => {
      // Given a drawn chart zoomed to a sub-window
      await zoomedDrawCell()

      // When the edit changes the chart's statements
      await editSql(value)

      // Then the stored window clears, which the mounted chart hears
      expect(chartZoomed(scope)).toBe(false)
      expect(chartZoomState(scope, "x0")).toEqual({ mode: "default" })
      expect(changes).toBe(1)
    })

    it("keeps the zoom when an edit only adds trailing whitespace", async () => {
      // Given a drawn chart zoomed to a sub-window
      await zoomedDrawCell()

      // When the edit only adds a trailing semicolon and newline
      await editSql("select 1;\n")

      // Then the window survives
      expect(chartZoomState(scope, "x0")).toEqual(window)
      expect(changes).toBe(0)
    })
  })

  it("keeps the frame and skips refetching on a formatting-only SQL change", async () => {
    // Given a settled draw cell showing results
    syncOnScreen([drawCell("c1", "select 1", false)])
    await flushAsync()
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    const frame = cellResults.get("c1")

    // When the SQL only gains whitespace and a trailing semicolon
    engine.sync([drawCell("c1", "select 1;\n", false)])
    await vi.advanceTimersByTimeAsync(301)
    await flushAsync()

    // Then the displayed frame survives without a refetch
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    expect(cellResults.get("c1")).toBe(frame)
    const state = engine.getState("c1")
    expect(state?.settledKey).toBe(state?.queriesKey)
  })

  it("executes only the edited statement when auto-refresh is off", async () => {
    // Given a settled two-statement draw cell with auto-refresh off
    syncOnScreen([drawCell("c1", "select 1;\nselect 2", false)])
    await flushAsync()
    expect(deps.executeSingle).toHaveBeenCalledTimes(2)

    // When one statement changes
    engine.sync([drawCell("c1", "select 1;\nselect 3", false)])
    await vi.advanceTimersByTimeAsync(301)
    await flushAsync()

    // Then only the changed statement executes and the other keeps its result
    expect(
      deps.executeSingle.mock.calls.slice(2).map((call) => call[0]),
    ).toEqual(["select 3"])
    expect(cellResults.get("c1")?.results.map((r) => r.query)).toEqual([
      "select 1",
      "select 3",
    ])
    const state = engine.getState("c1")
    expect(state?.settledKey).toBe(state?.queriesKey)
  })

  it("refetches unchanged Draw SQL with stale variable bindings during edit settle", async () => {
    syncOnScreen([drawCell("c1", "select 1;\nselect 2", false)])
    await flushAsync()
    deps.statementBinding.mockImplementation((_cellId, sql) =>
      sql === "select 1" ? "new" : undefined,
    )
    deps.resultBinding.mockImplementation((result) =>
      result.query === "select 1" ? "old" : undefined,
    )
    engine.sync([drawCell("c1", "select 1;\nselect 3", false)])
    await vi.advanceTimersByTimeAsync(301)
    await flushAsync()
    expect(deps.executeSingle.mock.calls.slice(2).map(([sql]) => sql)).toEqual([
      "select 1",
      "select 3",
    ])
    expect(cellResults.get("c1")?.results.map((r) => r.query)).toEqual([
      "select 1",
      "select 3",
    ])
  })

  it("stamps only the executed statement on an edit; the carried one keeps its fetch time", async () => {
    // Given a settled two-statement draw cell fetched at T0
    syncOnScreen([drawCell("c1", "select 1;\nselect 2", false)])
    await flushAsync()
    const fetchedAt = resultFetchedAt(cellResults.get("c1")!.results[0])
    expect(fetchedAt).toBeGreaterThan(0)
    vi.mocked(persistCellSnapshot).mockClear()

    // When one statement changes an hour later
    const hour = 60 * 60 * 1000
    await vi.advanceTimersByTimeAsync(hour)
    engine.sync([drawCell("c1", "select 1;\nselect 3", false)])
    await vi.advanceTimersByTimeAsync(301)
    await flushAsync()

    // Then the carried rows keep T0 while the edited statement stamps T1,
    // and the persisted frame carries both times with its rows
    const [carried, edited] = cellResults.get("c1")!.results
    expect(resultFetchedAt(carried)).toBe(fetchedAt)
    expect(resultFetchedAt(edited)).toBeGreaterThanOrEqual(fetchedAt! + hour)
    expect(persistCellSnapshot).toHaveBeenCalledTimes(1)
    const persisted = vi.mocked(persistCellSnapshot).mock.calls[0][0]
    expect(persisted.results.map(resultFetchedAt)).toEqual([
      fetchedAt,
      resultFetchedAt(edited),
    ])
    expect(persisted).not.toHaveProperty("slotFetchedAt")
  })

  it("shows each tab's own fetch time after a chart edit switches to the table view", async () => {
    // Given a settled two-statement draw cell fetched at T0
    const fetchedAt = Date.now()
    syncOnScreen([drawCell("c1", "select 1;\nselect 2", false)])
    await flushAsync()

    // When one statement changes an hour later
    const hour = 60 * 60 * 1000
    await vi.advanceTimersByTimeAsync(hour)
    engine.sync([drawCell("c1", "select 1;\nselect 3", false)])
    await vi.advanceTimersByTimeAsync(301)
    await flushAsync()

    // And the cell switches to the table view
    deps.isDrawCell.mockReturnValue(false)
    engine.sync([
      {
        ...drawCell("c1", "select 1;\nselect 3", false),
        mode: undefined,
        result: cellResults.get("c1"),
      },
    ])
    await flushAsync()

    // Then the carried tab shows T0 and the edited tab shows its own fetch
    const state = engine.getState("c1")!
    const frame = deriveStatementFrame(state.queries, cellResults.get("c1"))!
    const [carried, edited] = buildStatementSlotViews(frame, state)
    expect(deps.executeSingle).toHaveBeenCalledTimes(3)
    expect(carried.fetchedAt).toBe(fetchedAt)
    expect(edited.fetchedAt).toBeGreaterThanOrEqual(fetchedAt + hour)
  })

  it("keeps the snapshot when a carried statement fails validation and the edited one fails to run", async () => {
    // Given a settled two-statement draw cell whose first statement reads table t
    syncOnScreen([drawCell("c1", "select 1 from t;\nselect 2", false)])
    await flushAsync()
    await vi.advanceTimersByTimeAsync(60_000)
    vi.mocked(persistCellSnapshot).mockClear()
    const deletesBefore = vi.mocked(deleteCellSnapshot).mock.calls.length

    // And, after a reload, table t is gone
    clearStatementClassCache()
    deps.validateWithGlobals.mockImplementation((sql: string) =>
      Promise.resolve(
        sql.includes("from t")
          ? {
              query: sql,
              position: 14,
              error: "table does not exist [table=t]",
            }
          : dqlValidation,
      ),
    )
    deps.executeSingle.mockImplementation((sql: string) =>
      Promise.resolve({ ...dqlResult(sql), type: "error", error: "boom" }),
    )

    // When the user edits the second statement to one that fails
    engine.sync([drawCell("c1", "select 1 from t;\nselect boom", false)])
    await vi.advanceTimersByTimeAsync(15_000)
    await flushAsync()

    // Then the screen keeps the carried rows, and the disk copy keeps them too
    const frame = cellResults.get("c1")!
    expect(frame.results.map((r) => r.type)).toEqual(["dql", "error"])
    expect(vi.mocked(deleteCellSnapshot).mock.calls.length).toBe(deletesBefore)
    const snapshot = vi.mocked(persistCellSnapshot).mock.calls.at(-1)?.[0]
    expect(snapshot?.results.map((r) => r.type)).toEqual(["dql", "error"])
  })

  it("advances every fetch time on a poll tick even when the rows did not change", async () => {
    // Given a polling draw cell whose rows never change
    const key = statementKeysFor(["select 1"])[0]
    syncOnScreen([drawCell("c1", "select 1", "1s")])
    await flushAsync()
    const written = cellResults.get("c1")!.results[0]
    const firstFetchedAt = resultFetchedAt(written)
    expect(firstFetchedAt).toBeGreaterThan(0)
    expect(engine.getState("c1")?.slotVerifiedAt.has(key)).toBe(false)

    // When the next tick re-fetches identical rows
    await vi.advanceTimersByTimeAsync(1000)
    await flushAsync()

    // Then the frame is untouched but the overlay records the verifying poll
    expect(deps.executeSingle).toHaveBeenCalledTimes(2)
    expect(cellResults.get("c1")!.results[0]).toBe(written)
    expect(engine.getState("c1")?.slotVerifiedAt.get(key)).toBeGreaterThan(
      firstFetchedAt!,
    )
  })

  it("never executes a query that fails validation, and blocks it once it resolves to a write", async () => {
    // Given a polling draw cell whose INSERT fails validation because its
    // target table does not exist yet (reachable via edit-in-draw or the
    // agent path, which skip the UI's all-DQL gate)
    deps.validateWithGlobals.mockResolvedValue({
      query: "insert into t select 1",
      position: 0,
      error: "table does not exist [table=t]",
    })

    // When the engine syncs it
    syncOnScreen([drawCell("c1", "insert into t select 1", "1s")])
    await flushAsync()

    // Then the query never executes and the validation error reaches the cell
    expect(deps.executeSingle).not.toHaveBeenCalled()
    expect(cellResults.get("c1")?.results[0]).toMatchObject({
      type: "error",
      error: "table does not exist [table=t]",
    })

    // When the table appears and the query now classifies as a write
    deps.validateWithGlobals.mockResolvedValue({ queryType: "insert" })
    await vi.advanceTimersByTimeAsync(1000)

    // Then the next tick blocks the write instead of silently running it,
    // and the stale error rows are dropped from the cell
    expect(deps.executeSingle).not.toHaveBeenCalled()
    expect(engine.getState("c1")?.classifyBlock).toEqual({
      kind: "write",
      queryType: "insert",
    })
    expect(cellResults.get("c1")).toBeUndefined()
    expect(deps.noteResultMissing).toHaveBeenCalledWith("c1")
  })

  it("re-validates an erroring query each tick until it charts as DQL", async () => {
    // Given a polling draw cell whose query fails validation at first
    deps.validateWithGlobals.mockResolvedValueOnce({
      query: "select * from t",
      position: 0,
      error: "table does not exist [table=t]",
    })

    // When the engine syncs it
    syncOnScreen([drawCell("c1", "select * from t", "1s")])
    await flushAsync()
    expect(deps.executeSingle).not.toHaveBeenCalled()
    expect(deps.validateWithGlobals).toHaveBeenCalledTimes(1)

    // Then the next tick re-validates, classifies DQL and executes
    await vi.advanceTimersByTimeAsync(1000)
    expect(deps.validateWithGlobals).toHaveBeenCalledTimes(2)
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    expect(cellResults.get("c1")?.results[0]).toMatchObject({ type: "dql" })

    // And the settled DQL class is cached — later ticks skip validation
    await vi.advanceTimersByTimeAsync(1000)
    expect(deps.validateWithGlobals).toHaveBeenCalledTimes(2)
    expect(deps.executeSingle).toHaveBeenCalledTimes(2)
  })

  it("blocks write queries from executing", async () => {
    // Given a cell whose SQL classifies as a write
    deps.validateWithGlobals.mockResolvedValue({ queryType: "update" })

    // When the engine syncs it
    syncOnScreen([drawCell("c1", "update t set x = 1", false)])
    await flushAsync()

    // Then the query never executes and the block reaches the state
    expect(deps.executeSingle).not.toHaveBeenCalled()
    const state = engine.getState("c1")
    expect(state?.classifyBlock).toEqual({ kind: "write", queryType: "update" })
  })

  it.each(["on screen", "off screen"] as const)(
    "retries an unframed draw chart after a failed classification once variables change %s",
    async (visibility) => {
      // Given an unframed draw chart whose classification failed on a long binding
      const sql = "select @syms"
      deps.statementBinding.mockReturnValue("all-values")
      deps.statementInputs.mockReturnValue("all-values")
      deps.validateWithGlobals.mockRejectedValue(new Error(REQUEST_TOO_LONG))
      syncOnScreen([drawCell("c1", sql, false)])
      await flushAsync()
      expect(engine.getState("c1")?.classifyBlock).toEqual({
        kind: "failed",
        message: REQUEST_TOO_LONG,
      })
      expect(deps.executeSingle).not.toHaveBeenCalled()

      // When an unrelated variable change leaves bindings unchanged, nothing retries
      engine.variablesChanged()
      await flushAsync()
      expect(deps.validateWithGlobals).toHaveBeenCalledTimes(1)
      expect(engine.getState("c1")?.classifyBlock).toEqual({
        kind: "failed",
        message: REQUEST_TOO_LONG,
      })

      // When fewer values are selected so classification can succeed
      if (visibility === "off screen") engine.setVisible("c1", false)
      deps.validateWithGlobals.mockResolvedValue(dqlValidation)
      deps.executeSingle.mockResolvedValue({
        ...dqlResult(sql),
        dataset: [[42, 7]],
        effectiveQuery: "one-value",
      })
      deps.statementInputs.mockReturnValue("one-value")
      selectValues("one-value")
      await flushAsync()

      if (visibility === "off screen") {
        expect(deps.executeSingle).not.toHaveBeenCalled()
        expect(engine.getState("c1")?.classifyBlock).toBeNull()
        engine.setVisible("c1", true)
        await flushAsync()
      }

      // Then classification clears and the chart draws the fresh rows
      expect(deps.validateWithGlobals).toHaveBeenCalledTimes(2)
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
      expect(engine.getState("c1")?.classifyBlock).toBeNull()
      expect(engine.getState("c1")?.settledKey).toBe(
        engine.getState("c1")?.queriesKey,
      )
      expect(cellResults.get("c1")?.results[0]).toMatchObject({
        type: "dql",
        query: sql,
        dataset: [[42, 7]],
        effectiveQuery: "one-value",
      })
    },
  )

  it("keeps a write classifyBlock on an unframed draw chart when variables change", async () => {
    // Given an unframed draw chart blocked as a write
    deps.statementBinding.mockReturnValue("all-values")
    deps.statementInputs.mockReturnValue("all-values")
    deps.validateWithGlobals.mockResolvedValue({ queryType: "update" })
    syncOnScreen([drawCell("c1", "update t set x = @syms", false)])
    await flushAsync()
    expect(engine.getState("c1")?.classifyBlock).toEqual({
      kind: "write",
      queryType: "update",
    })

    // When variables change
    deps.statementInputs.mockReturnValue("one-value")
    selectValues("one-value")
    await flushAsync()

    // Then the write block remains and nothing executes
    expect(engine.getState("c1")?.classifyBlock).toEqual({
      kind: "write",
      queryType: "update",
    })
    expect(deps.validateWithGlobals).toHaveBeenCalledTimes(1)
    expect(deps.executeSingle).not.toHaveBeenCalled()
  })

  it("does not poll a cell that is hidden before it enters draw mode", async () => {
    // Given the observer reported the cell offscreen before it became a chart
    engine.setVisible("c1", false)

    // When the engine syncs the polling draw cell
    engine.sync([drawCell("c1", "select 1", "1s")])
    await flushAsync()

    // Then no fetch happens no matter how much time passes
    await vi.advanceTimersByTimeAsync(10_000)
    expect(deps.executeSingle).not.toHaveBeenCalled()
  })

  it("asks for no data at all for a draw cell outside the bands", async () => {
    // Given a hidden draw cell no observer has reported yet
    // When the engine syncs it
    engine.sync([drawCell("c1", "select 1", "1s")])
    await flushAsync()

    // Then no result load, no cell write, and no fetch happen off-band
    expect(deps.requestResultLoad).not.toHaveBeenCalled()
    expect(deps.setCellResult).not.toHaveBeenCalled()
    expect(deps.executeSingle).not.toHaveBeenCalled()
  })

  it("requests the result load when the retain band asks, without fetching", async () => {
    // Given a hidden draw cell whose snapshot loads asynchronously
    harness.beginLoadOnRequest()
    engine.sync([drawCell("c1", "select 1", "1s")])

    // When the retain band reports the cell approaching
    engine.requestHydrate("c1")
    await flushAsync()
    harness.settleLoad("c1", dqlCellResult("select 1"))
    await flushAsync()

    // Then the loaded frame settles without any live fetch (the cell stays
    // outside the mount band)
    expect(deps.requestResultLoad).toHaveBeenCalledTimes(1)
    expect(deps.executeSingle).not.toHaveBeenCalled()
    const state = engine.getState("c1")
    expect(state?.settledKey).toBe(state?.queriesKey)

    // And a repeated band report does not re-request
    engine.requestHydrate("c1")
    await flushAsync()
    expect(deps.requestResultLoad).toHaveBeenCalledTimes(1)
  })

  it("falls through to the fetch on reveal when no snapshot exists", async () => {
    // Given a draw cell born hidden inside the retain band
    engine.sync([drawCell("c1", "select 1", false)])
    await flushAsync()
    expect(deps.requestResultLoad).not.toHaveBeenCalled()

    // When the cell reaches the mount band directly
    engine.setVisible("c1", true)
    await flushAsync()

    // Then the load is requested and, with no snapshot, the fetch runs
    expect(deps.requestResultLoad).toHaveBeenCalledTimes(1)
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)
  })

  it("catches up immediately on reveal when the cell never fetched", async () => {
    // Given a hidden, never-fetched polling cell
    engine.setVisible("c1", false)
    engine.sync([drawCell("c1", "select 1", "1s")])
    await flushAsync()
    expect(deps.executeSingle).not.toHaveBeenCalled()

    // When the cell scrolls into view
    engine.setVisible("c1", true)
    await flushAsync()

    // Then it fetches immediately and keeps polling
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(deps.executeSingle).toHaveBeenCalledTimes(2)
  })

  it("pauses every chart except the listed ones when the view unroots", async () => {
    // Given two visible polling charts
    syncOnScreen([
      drawCell("c1", "select 1", "1s"),
      drawCell("c2", "select 2", "1s"),
    ])
    await flushAsync()
    expect(deps.executeSingle).toHaveBeenCalledTimes(2)

    // When only c1 stays in the DOM (a cell is maximized)
    engine.setOnlyVisible(["c1"])
    await vi.advanceTimersByTimeAsync(3000)

    // Then only c1 keeps polling
    const laterCalls = deps.executeSingle.mock.calls.slice(2)
    expect(laterCalls.length).toBeGreaterThan(0)
    expect(laterCalls.every(([sql]) => sql === "select 1")).toBe(true)
  })

  it("pauses polling when the cell scrolls out of view", async () => {
    // Given a visible polling cell that has fetched once
    syncOnScreen([drawCell("c1", "select 1", "1s")])
    await flushAsync()
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)

    // When it scrolls out of view
    engine.setVisible("c1", false)

    // Then polling stops while its data stays intact
    await vi.advanceTimersByTimeAsync(10_000)
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    expect(cellResults.get("c1")?.results).toHaveLength(1)
  })

  it("skips the reveal catch-up when the data is still fresh", async () => {
    // Given a cell hidden right after a fetch
    syncOnScreen([drawCell("c1", "select 1", "1s")])
    await flushAsync()
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    engine.setVisible("c1", false)

    // When it is revealed again well within its refresh interval
    await vi.advanceTimersByTimeAsync(100)
    engine.setVisible("c1", true)
    await flushAsync()

    // Then there is no immediate refetch — the next one waits a full interval
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(deps.executeSingle).toHaveBeenCalledTimes(2)
  })

  it("defers an auto-refresh-off cell's initial fetch to its first reveal", async () => {
    // Given a hidden cell with auto-refresh off
    engine.setVisible("c1", false)
    engine.sync([drawCell("c1", "select 1", false)])
    await flushAsync()
    expect(deps.executeSingle).not.toHaveBeenCalled()

    // When it is revealed for the first time
    engine.setVisible("c1", true)
    await flushAsync()

    // Then it fetches exactly once
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)

    // And hiding and revealing it again does not refetch settled data
    engine.setVisible("c1", false)
    engine.setVisible("c1", true)
    await flushAsync()
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)
  })

  it("refetches on reveal when the SQL changed while the cell was hidden", async () => {
    // Given a visible auto-refresh-off cell whose query settled
    syncOnScreen([drawCell("c1", "select 1", false)])
    await flushAsync()
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)

    // When its SQL is edited (agent path) while the cell is hidden
    engine.setVisible("c1", false)
    engine.sync([drawCell("c1", "select 2", false)])
    await vi.advanceTimersByTimeAsync(1000)
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)

    // And the cell is revealed again
    engine.setVisible("c1", true)
    await flushAsync()

    // Then the new SQL fetches — the old settled key must not suppress the
    // catch-up
    expect(deps.executeSingle).toHaveBeenCalledTimes(2)
    expect(deps.executeSingle).toHaveBeenLastCalledWith(
      "select 2",
      expect.any(AbortSignal),
      10_000,
      { background: true },
    )
  })

  it("refetches immediately on reveal after its result was released mid-interval", async () => {
    // Given a fixed-interval cell that fetched moments ago
    syncOnScreen([drawCell("c1", "select 1", "1s")])
    await flushAsync()
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)

    // When it hides, its result is released, and it is revealed within the
    // interval
    engine.setVisible("c1", false)
    cellResults.delete("c1")
    engine.setVisible("c1", true)
    await flushAsync()

    // Then the fetch runs now — the pre-release lastFetchedAt must not make
    // the poll sleep out the interval over an empty chart
    expect(deps.executeSingle).toHaveBeenCalledTimes(2)
  })

  it("refetches immediately when a mid-interval reveal's snapshot load settles missing", async () => {
    // Given a fixed-interval cell that fetched moments ago
    syncOnScreen([drawCell("c1", "select 1", "1s")])
    await flushAsync()
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)

    // When it hides, its result is released, and the reveal finds a snapshot
    // load in flight
    engine.setVisible("c1", false)
    cellResults.delete("c1")
    harness.loadStatuses.set("c1", "unrequested")
    harness.beginLoadOnRequest()
    engine.setVisible("c1", true)
    await flushAsync()
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)

    // And the load settles with nothing usable
    harness.settleLoad("c1", "missing")
    await flushAsync()

    // Then the refetch runs now instead of waiting out the sleeping poll
    expect(deps.executeSingle).toHaveBeenCalledTimes(2)
  })

  it("stays loading while fetching with no usable frame, but not over a settled empty frame", () => {
    // Given a settled key that matches while a fetch is in flight
    const state = {
      queries: ["select 1"],
      slotKeys: statementKeysFor(["select 1"]),
      queriesKey: "select 1",
      fetching: true,
      settledKey: "select 1",
      classifyBlock: null,
      slotFetching: new Set<string>(),
      manualGridRefresh: false,
      slotErrors: new Map<string, string>(),
      cancelledSlots: new Set<string>(),
      slotVerifiedAt: new Map<string, number>(),
      slotVerifiedTimings: new Map(),
      fetchCancelled: false,
    }

    // When the loading flag derives over a missing frame and over an empty one
    const overMissing = deriveChartLoading(state, { kind: "missing" }, false)
    const overEmpty = deriveChartLoading(
      state,
      { kind: "settled", results: [], hadError: false },
      false,
    )

    // Then the recovery fetch after a failed restore shows the spinner
    expect(overMissing).toBe(true)

    // And a genuinely empty settled frame keeps "No data" without flicker
    expect(overEmpty).toBe(false)
  })

  it("refetches on reveal when the settled frame was replaced by a truncated one", async () => {
    // Given a settled auto-refresh-off cell released and re-hydrated with a
    // byte-capped snapshot (the >2MB flow)
    syncOnScreen([drawCell("c1", "select 1", false)])
    await flushAsync()
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    engine.setVisible("c1", false)
    cellResults.set("c1", {
      results: [
        {
          type: "dql",
          query: "select 1",
          columns: [{ name: "x", type: "INT" }],
          dataset: [[1]],
          count: 5000,
          timestamp: 0,
          truncated: true,
        },
      ],
      activeResultIndex: 0,
      timestamp: 0,
    })

    // When the cell is revealed again
    engine.setVisible("c1", true)
    await flushAsync()

    // Then the truncated frame does not satisfy the settled key — the full
    // frame refetches instead of leaving the chart empty forever
    expect(deps.executeSingle).toHaveBeenCalledTimes(2)
  })

  it("bounds concurrent fetches across cells", async () => {
    // Given an engine capped at one in-flight fetch and a slow first query
    engine.destroy()
    engine = new CellRefreshEngine(BUFFER_ID, () => deps as CellRefreshDeps, {
      initialFetchJitterMs: 0,
      requestLimiter: createRequestLimiter(1),
    })
    engine.attach()
    let releaseFirst!: (value: QueryExecResult) => void
    deps.executeSingle
      .mockImplementationOnce(
        () => new Promise<QueryExecResult>((res) => (releaseFirst = res)),
      )
      .mockImplementation((sql: string) => Promise.resolve(dqlResult(sql)))

    // When two cells want to fetch at the same time
    syncOnScreen([
      drawCell("c1", "select 1", false),
      drawCell("c2", "select 2", false),
    ])
    await flushAsync()

    // Then only the first is in flight; the second waits its turn
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    releaseFirst(dqlResult("select 1"))
    await flushAsync()
    expect(deps.executeSingle).toHaveBeenCalledTimes(2)
  })

  it("spreads a loop's first fetch by the configured jitter", async () => {
    // Given an engine with 300ms of initial jitter and a fixed random draw,
    // so the jitter is a deterministic 150ms
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5)
    engine.destroy()
    engine = new CellRefreshEngine(BUFFER_ID, () => deps as CellRefreshDeps, {
      initialFetchJitterMs: 300,
    })
    engine.attach()

    // When a polling cell syncs
    syncOnScreen([drawCell("c1", "select 1", "1s")])
    await flushAsync()

    // Then the first fetch waits for the jitter window instead of firing at t=0
    expect(deps.executeSingle).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(149)
    expect(deps.executeSingle).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    random.mockRestore()
  })

  it("exposes loading state for the cell toolbar via its subscription", async () => {
    // Given a subscriber deriving loading from the engine's state and the
    // cell's result, as the toolbar's useChartLoading does
    const states: boolean[] = []
    const listener = () => {
      const state = engine.getState("c1")
      if (!state) {
        states.push(false)
        return
      }
      states.push(
        deriveChartLoading(
          state,
          toChartResult(cellResults.get("c1"), state.queries),
          false,
        ),
      )
    }
    const unsubscribe = engine.subscribe("c1", listener)

    // When a draw cell fetches for the first time
    syncOnScreen([drawCell("c1", "select 1", false)])
    await flushAsync()
    unsubscribe()

    // Then it reports loading during the fetch and idle after it settles
    expect(states[0]).toBe(true)
    expect(states[states.length - 1]).toBe(false)
  })

  it("defers fetching until the observer reports the cell visible", async () => {
    // Given a synced draw cell that no observer has reported yet
    engine.sync([drawCell("c1", "select 1", false)])
    await flushAsync()

    // Then nothing fetches — entries start hidden to avoid an init-load burst
    expect(deps.executeSingle).not.toHaveBeenCalled()

    // When the observer reports it on screen
    engine.setVisible("c1", true)
    await flushAsync()

    // Then the deferred initial fetch runs
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)
  })

  it("discards the in-flight fetch when the SQL changes mid-flight", async () => {
    // Given a visible cell whose first fetch hangs
    let releaseFirst!: (value: QueryExecResult) => void
    deps.executeSingle
      .mockImplementationOnce(
        () => new Promise<QueryExecResult>((res) => (releaseFirst = res)),
      )
      .mockImplementation((sql: string) => Promise.resolve(dqlResult(sql)))
    syncOnScreen([drawCell("c1", "select 1", false)])
    await flushAsync()
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)

    // When the SQL changes while that fetch is still in flight
    syncOnScreen([drawCell("c1", "select 2", false)])
    await vi.advanceTimersByTimeAsync(301)
    await flushAsync()

    // And the superseded fetch finally lands
    releaseFirst(dqlResult("select 1"))
    await flushAsync()

    // Then the old query's frame never reaches the cell
    expect(cellResults.get("c1")?.results[0]?.query).toBe("select 2")
    const writtenQueries = deps.setCellResult.mock.calls.map(
      ([, result]) => result?.results[0]?.query,
    )
    expect(writtenQueries).not.toContain("select 1")
  })

  it("pauses polling while the document is hidden and catches up on return", async () => {
    // Given a visible polling cell with one fetch landed
    syncOnScreen([drawCell("c1", "select 1", "1s")])
    await flushAsync()
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)

    // When the tab is hidden
    setDocumentHidden(true)

    // Then polling fully stops
    await vi.advanceTimersByTimeAsync(10_000)
    expect(deps.executeSingle).toHaveBeenCalledTimes(1)

    // When the tab becomes visible again with stale data
    setDocumentHidden(false)
    await flushAsync()

    // Then it fetches immediately and the poll cadence resumes
    expect(deps.executeSingle).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(deps.executeSingle).toHaveBeenCalledTimes(3)
  })

  it("lands a fetch whose query returns a server-side error in the cell", async () => {
    // Given a query that executes into an error result
    deps.executeSingle.mockImplementation((sql: string) =>
      Promise.resolve({
        type: "error",
        query: sql,
        columns: [],
        dataset: [],
        count: 0,
        error: "table does not exist",
      } as QueryExecResult),
    )

    // When a visible draw cell fetches
    syncOnScreen([drawCell("c1", "select 1", false)])
    await flushAsync()

    // Then the real message reaches the cell for both grid tab and chart
    expect(cellResults.get("c1")?.results[0]).toMatchObject({
      type: "error",
      error: "table does not exist",
    })
    const chartResult = toChartResult(cellResults.get("c1"), ["select 1"])
    expect(chartResult).toMatchObject({ kind: "settled", hadError: true })
  })

  it("preserves the thrown error's message when a fetch rejects", async () => {
    // Given a query whose execution rejects outright
    deps.executeSingle.mockImplementation(() =>
      Promise.reject(new Error("network down")),
    )

    // When a visible draw cell fetches
    syncOnScreen([drawCell("c1", "select 1", false)])
    await flushAsync()

    // Then the rejection's message survives into the cell result
    expect(cellResults.get("c1")?.results[0]).toMatchObject({
      type: "error",
      error: "network down",
    })
  })

  describe("notebook auto-refresh default", () => {
    const inheriting = (id: string, value: string): NotebookCell => ({
      id,
      position: 0,
      value,
      mode: "draw",
    })

    it("polls an inheriting cell at the notebook default while an override keeps its own cadence", async () => {
      // Given an inheriting cell and a 5s-override cell under a 1s default
      syncOnScreen(
        [inheriting("c1", "select 1"), drawCell("c2", "select 2", "5s")],
        "1s",
      )
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)

      // When one default interval elapses
      await vi.advanceTimersByTimeAsync(1000)

      // Then only the inheriting cell fetched again
      expect(
        deps.executeSingle.mock.calls.slice(2).map(([sql]) => sql),
      ).toEqual(["select 1"])

      // And the override cell fetches on its own 5s cadence
      await vi.advanceTimersByTimeAsync(4000)
      expect(
        deps.executeSingle.mock.calls.slice(2).map(([sql]) => sql),
      ).toContain("select 2")
    })

    it("an Off default stops inheriting cells after one settle-fetch", async () => {
      // Given an inheriting cell under an Off default
      syncOnScreen([inheriting("c1", "select 1")], false)
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)

      // Then no polling ever starts
      await vi.advanceTimersByTimeAsync(120_000)
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    })

    it("a default-only change bypasses sameDrawCells and restarts the sleeping poll on the new cadence", async () => {
      // Given an inheriting cell synced under a 1s default
      const cells = [inheriting("c1", "select 1")]
      syncOnScreen(cells, "1s")
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)

      // When the SAME cell array re-syncs with a 5s default
      engine.sync(cells, "5s")

      // Then the next fetch waits the new interval, not the old one
      await vi.advanceTimersByTimeAsync(1000)
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(4000)
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)
    })
  })

  describe("poll schedule", () => {
    it("starts Auto on its own floor after a cell leaves a fixed interval", async () => {
      // Given a draw cell that polled once on a one-minute interval
      syncOnScreen([drawCell("c1", "select 1", "1m")])
      await flushAsync()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)

      // When the user switches the cell to Auto a few seconds later
      await vi.advanceTimersByTimeAsync(5_000)
      syncOnScreen([drawCell("c1", "select 1", true)])
      await flushAsync()

      // Then Auto fetches right away, not when the minute would have ended
      expect(deps.executeSingle).toHaveBeenCalledTimes(3)
    })

    it("keeps polling when the clock is set back", async () => {
      // Given a draw cell that polls every minute
      syncOnScreen([drawCell("c1", "select 1", "1m")])
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)

      // When the clock moves back an hour and the cell is revealed again
      vi.setSystemTime(Date.now() - 3_600_000)
      engine.setVisible("c1", false)
      engine.setVisible("c1", true)

      // Then the next tick still lands within one interval
      await vi.advanceTimersByTimeAsync(60_000)
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)
    })
  })

  describe("refreshAll", () => {
    it("fetches only visible entries on the click; hidden entries send nothing", async () => {
      // Given one visible and one hidden settled Off cell
      engine.setVisible("c1", true)
      engine.setVisible("c2", false)
      engine.sync([
        drawCell("c1", "select 1", false),
        drawCell("c2", "select 2", false),
      ])
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)

      // When the user clicks refresh-all
      engine.refreshAll()
      await flushAsync()

      // Then only the visible cell refetched
      expect(deps.executeSingle.mock.calls.map(([sql]) => sql)).toEqual([
        "select 1",
        "select 1",
      ])

      // And no request ever fires for the hidden cell off-screen
      await vi.advanceTimersByTimeAsync(60_000)
      expect(deps.executeSingle.mock.calls.map(([sql]) => sql)).not.toContain(
        "select 2",
      )
    })

    it("queues visible refetches through the fetch limiter", async () => {
      // Given an engine capped at one in-flight fetch with two settled cells
      engine.destroy()
      engine = new CellRefreshEngine(BUFFER_ID, () => deps as CellRefreshDeps, {
        initialFetchJitterMs: 0,
        requestLimiter: createRequestLimiter(1),
      })
      engine.attach()
      syncOnScreen([
        drawCell("c1", "select 1", false),
        drawCell("c2", "select 2", false),
      ])
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)

      // When refresh-all fires and the first refetch is slow
      let release!: () => void
      deps.executeSingle
        .mockImplementationOnce(
          (sql: string) =>
            new Promise<QueryExecResult>((res) => {
              release = () => res(dqlResult(sql))
            }),
        )
        .mockImplementation((sql: string) => Promise.resolve(dqlResult(sql)))
      engine.refreshAll()
      await flushAsync()

      // Then only one refetch is in flight; the second waits its slot
      expect(deps.executeSingle).toHaveBeenCalledTimes(3)
      release()
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(4)
    })

    it("a hidden polling cell redeems its pending refresh with exactly one fetch on reveal", async () => {
      // Given a polling cell that fetched while visible and then hid
      syncOnScreen([drawCell("c1", "select 1", "1s")])
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
      engine.setVisible("c1", false)

      // When refresh-all flags it — nothing fetches while hidden
      engine.refreshAll()
      await vi.advanceTimersByTimeAsync(5000)
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)

      // And the cell is revealed while its data would still count as fresh
      engine.setVisible("c1", true)
      await flushAsync()

      // Then exactly one catch-up fetch runs (without the flag, the fresh
      // data would skip it) and the normal poll cadence resumes
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1000)
      expect(deps.executeSingle).toHaveBeenCalledTimes(3)
    })

    it("a hidden Off cell redeems its pending refresh on reveal instead of settling silently", async () => {
      // Given a settled Off cell that hid
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
      engine.setVisible("c1", false)
      engine.refreshAll()
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)

      // When the cell is revealed
      engine.setVisible("c1", true)
      await flushAsync()

      // Then the flag forces one real fetch — ensureData alone would settle
      // from the existing frame without touching the network
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)

      // And no poll starts for an Off cell afterwards
      await vi.advanceTimersByTimeAsync(60_000)
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)
    })

    it("requestHydrate does not consume the pending refresh; the later reveal does", async () => {
      // Given a hidden flagged cell whose snapshot loads in the retain band
      harness.beginLoadOnRequest()
      engine.sync([drawCell("c1", "select 1", false)])
      engine.refreshAll()
      engine.requestHydrate("c1")
      await flushAsync()
      harness.settleLoad("c1", dqlCellResult("select 1"))
      await flushAsync()

      // Then hydration fetched nothing
      expect(deps.executeSingle).not.toHaveBeenCalled()

      // When the cell is really revealed
      engine.setVisible("c1", true)
      await flushAsync()

      // Then the pending refresh fires exactly once
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    })

    it("no double fetch on reveal with jitter and a slow query — polling branch", async () => {
      // Given a jittered engine (deterministic 150ms) with a flagged hidden
      // polling cell
      const random = vi.spyOn(Math, "random").mockReturnValue(0.5)
      engine.destroy()
      engine = new CellRefreshEngine(BUFFER_ID, () => deps as CellRefreshDeps, {
        initialFetchJitterMs: 300,
      })
      engine.attach()
      engine.setVisible("c1", true)
      engine.sync([drawCell("c1", "select 1", "1s")])
      await vi.advanceTimersByTimeAsync(150)
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
      engine.setVisible("c1", false)
      engine.refreshAll()

      // When the reveal restarts the poll and its first fetch is SLOW —
      // the race window the forced-fetch design would have hit
      let release!: () => void
      deps.executeSingle.mockImplementation(
        (sql: string) =>
          new Promise<QueryExecResult>((res) => {
            release = () => res(dqlResult(sql))
          }),
      )
      engine.setVisible("c1", true)
      await vi.advanceTimersByTimeAsync(150)
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)

      // Then no second fetch piles on while the slow one is in flight
      await vi.advanceTimersByTimeAsync(2000)
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)
      release()
      await flushAsync()
      random.mockRestore()
    })

    it("a refresh-all click survives the cell hiding during the start jitter", async () => {
      // Given a jittered engine (deterministic 150ms) with a settled 30s cell
      const random = vi.spyOn(Math, "random").mockReturnValue(0.5)
      engine.destroy()
      engine = new CellRefreshEngine(BUFFER_ID, () => deps as CellRefreshDeps, {
        initialFetchJitterMs: 300,
      })
      engine.attach()
      engine.setVisible("c1", true)
      engine.sync([drawCell("c1", "select 1", "30s")])
      await vi.advanceTimersByTimeAsync(150)
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)

      // When the user clicks refresh-all and the cell hides inside the jitter
      engine.refreshAll()
      await vi.advanceTimersByTimeAsync(50)
      engine.setVisible("c1", false)
      await vi.advanceTimersByTimeAsync(5000)
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)

      // Then the reveal redeems the click instead of settling from stale data
      engine.setVisible("c1", true)
      await vi.advanceTimersByTimeAsync(150)
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)
      random.mockRestore()
    })

    it("a refresh-all click survives a tab switch during the start jitter", async () => {
      // Given a jittered engine (deterministic 150ms) with a settled 30s cell
      const random = vi.spyOn(Math, "random").mockReturnValue(0.5)
      engine.destroy()
      engine = new CellRefreshEngine(BUFFER_ID, () => deps as CellRefreshDeps, {
        initialFetchJitterMs: 300,
      })
      engine.attach()
      engine.setVisible("c1", true)
      engine.sync([drawCell("c1", "select 1", "30s")])
      await vi.advanceTimersByTimeAsync(150)
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)

      // When the user clicks refresh-all and switches tabs inside the jitter
      engine.refreshAll()
      await vi.advanceTimersByTimeAsync(50)
      setDocumentHidden(true)
      await vi.advanceTimersByTimeAsync(5000)
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)

      // Then the return to the tab redeems the click with a real fetch
      setDocumentHidden(false)
      await vi.advanceTimersByTimeAsync(150)
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)
      random.mockRestore()
    })

    it("a superseding click leaves no stuck fetching flag when the cell hides during the start jitter", async () => {
      // Given a jittered engine (deterministic 150ms) whose poll tick is
      // mid-flight on a slow query
      const random = vi.spyOn(Math, "random").mockReturnValue(0.5)
      engine.destroy()
      engine = new CellRefreshEngine(BUFFER_ID, () => deps as CellRefreshDeps, {
        initialFetchJitterMs: 300,
      })
      engine.attach()
      engine.setVisible("c1", true)
      engine.sync([drawCell("c1", "select 1", "30s")])
      await vi.advanceTimersByTimeAsync(150)
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
      deps.executeSingle.mockImplementationOnce(
        () => new Promise<QueryExecResult>(() => undefined),
      )
      await vi.advanceTimersByTimeAsync(30000)
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)
      expect(engine.isRefreshing("c1")).toBe(true)

      // When the click supersedes that round and the cell hides inside the
      // replacement's start jitter
      engine.refreshAll()
      await vi.advanceTimersByTimeAsync(50)
      engine.setVisible("c1", false)
      await vi.advanceTimersByTimeAsync(5000)

      // Then the cell is not stuck refreshing, and the reveal redeems the click
      expect(engine.isRefreshing("c1")).toBe(false)
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)
      engine.setVisible("c1", true)
      await vi.advanceTimersByTimeAsync(150)
      expect(deps.executeSingle).toHaveBeenCalledTimes(3)
      random.mockRestore()
    })

    it("the pending refresh dies when the cell leaves draw mode", async () => {
      // Given a settled Off cell that hid and got flagged
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
      engine.setVisible("c1", false)
      engine.refreshAll()

      // When the cell exits draw mode and returns while still hidden
      engine.sync([{ ...drawCell("c1", "select 1", false), mode: undefined }])
      engine.sync([drawCell("c1", "select 1", false)])
      await flushAsync()

      // Then the reveal settles from the existing frame — no redeemed fetch
      engine.setVisible("c1", true)
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    })

    it("refresh-all in a hidden tab flags every cell and redeems them on return", async () => {
      // Given two visible settled Off cells and a hidden tab
      syncOnScreen([
        drawCell("c1", "select 1", false),
        drawCell("c2", "select 2", false),
      ])
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)
      setDocumentHidden(true)

      // When refresh-all fires — a hidden tab must not fetch
      engine.refreshAll()
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)

      // Then the tab's return redeems both flags
      setDocumentHidden(false)
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(4)
    })

    it("a repeated refresh-all click neither aborts nor duplicates the in-flight fetch", async () => {
      // Given a visible Off cell whose refetch is slow
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
      let release!: () => void
      deps.executeSingle.mockImplementation(
        (sql: string) =>
          new Promise<QueryExecResult>((res) => {
            release = () => res(dqlResult(sql))
          }),
      )

      // When the user clicks twice in a row
      engine.refreshAll()
      await flushAsync()
      engine.refreshAll()
      await flushAsync()

      // Then exactly one refetch runs, and it lands
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)
      release()
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)
      expect(cellResults.get("c1")).toBeDefined()
    })

    it("supersedes a background poll fetch instead of silently skipping the click", async () => {
      // Given a visible 5s cell whose poll tick is mid-flight on a slow query
      syncOnScreen([drawCell("c1", "select 1", "5s")])
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
      let release!: () => void
      deps.executeSingle.mockImplementationOnce(
        (sql: string) =>
          new Promise<QueryExecResult>((res) => {
            release = () => res(dqlResult(sql))
          }),
      )
      await vi.advanceTimersByTimeAsync(5000)
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)

      // When the user clicks refresh-all during that fetch
      engine.refreshAll()
      await flushAsync()

      // Then the pre-click fetch is superseded by a fresh one immediately
      expect(deps.executeSingle).toHaveBeenCalledTimes(3)

      // And the aborted straggler lands without side effects
      release()
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(3)
      const state = engine.getState("c1")
      expect(state?.settledKey).toBe(state?.queriesKey)
    })

    it("flags a hidden cell whose last fetch is still in flight, so reveal redeems the click", async () => {
      // Given a polling cell that hid while its poll fetch was in flight
      syncOnScreen([drawCell("c1", "select 1", "1s")])
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
      let release!: () => void
      deps.executeSingle.mockImplementationOnce(
        (sql: string) =>
          new Promise<QueryExecResult>((res) => {
            release = () => res({ ...dqlResult(sql), dataset: [[3, 4]] })
          }),
      )
      await vi.advanceTimersByTimeAsync(1000)
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)
      engine.setVisible("c1", false)

      // When the user clicks refresh-all and the straggler lands a fresh
      // frame while hidden
      engine.refreshAll()
      release()
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)

      // Then the reveal redeems the click with a real fetch — the just-landed
      // frame would otherwise count as fresh and settle silently
      engine.setVisible("c1", true)
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(3)
    })

    it("a flagged cell cleared to empty SQL clears its data on reveal instead of fetching", async () => {
      // Given a settled cell that hid, got flagged, and lost its SQL
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()
      expect(cellResults.get("c1")).toBeDefined()
      engine.setVisible("c1", false)
      engine.refreshAll()
      engine.sync([drawCell("c1", "", false)])
      await vi.advanceTimersByTimeAsync(301)

      // When the cell is revealed
      engine.setVisible("c1", true)
      await flushAsync()

      // Then no query runs and the stale rows are gone
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
      expect(cellResults.get("c1")).toBeUndefined()
    })

    it("a flagged cell edited while hidden fetches the NEW SQL once on reveal", async () => {
      // Given a settled cell that hid, got flagged, and was edited
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()
      engine.setVisible("c1", false)
      engine.refreshAll()
      engine.sync([drawCell("c1", "select 2", false)])
      await vi.advanceTimersByTimeAsync(301)
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)

      // When the cell is revealed
      engine.setVisible("c1", true)
      await flushAsync()

      // Then the redeemed fetch runs the new SQL exactly once
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)
      expect(deps.executeSingle).toHaveBeenLastCalledWith(
        "select 2",
        expect.any(AbortSignal),
        10_000,
        { background: true },
      )
    })

    it("refresh-all on a visible polling cell fetches immediately and restarts the cadence", async () => {
      // Given a visible 30s cell that last fetched 10s ago
      syncOnScreen([drawCell("c1", "select 1", "30s")])
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)

      // When the user clicks refresh-all
      engine.refreshAll()
      await flushAsync()

      // Then one fetch fires immediately despite the fresh data
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)

      // And the old tick time passes without a fetch — the cadence restarted
      await vi.advanceTimersByTimeAsync(20_000)
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)

      // And the next poll fires one full interval after the forced fetch
      await vi.advanceTimersByTimeAsync(10_000)
      expect(deps.executeSingle).toHaveBeenCalledTimes(3)
    })

    it("refresh-all promotes an edit still inside the debounce and fetches only the new SQL", async () => {
      // Given a settled Off cell whose SQL was just edited
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
      engine.sync([drawCell("c1", "select 2", false)])

      // When the user clicks refresh-all before the debounce expires
      engine.refreshAll()
      await flushAsync()

      // Then exactly one fetch runs, with the edited SQL
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)
      expect(deps.executeSingle).toHaveBeenLastCalledWith(
        "select 2",
        expect.any(AbortSignal),
        10_000,
        { background: true },
      )

      // And the debounce expiry does not fetch a second time
      await vi.advanceTimersByTimeAsync(1000)
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)
    })

    it("still refetches when a mid-edit only changes the SQL cosmetically", async () => {
      // Given a settled Off cell edited in a way that leaves the queries equal,
      // so the promoted SQL could settle from the existing frame
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
      engine.sync([drawCell("c1", "select 1;\n", false)])

      // When the user clicks refresh-all inside the debounce window
      engine.refreshAll()
      await flushAsync()

      // Then the click still produces a real fetch, rather than settling from
      // the frame the equal queries already hold
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)

      // And the debounce expiry adds nothing
      await vi.advanceTimersByTimeAsync(1000)
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)
    })
  })

  describe("session end", () => {
    // What an aborted request settles with once logout ended the session.
    const sessionEnded = (query: string): QueryExecResult => ({
      type: "error",
      query,
      columns: [],
      dataset: [],
      count: 0,
      error: SESSION_ENDED_MESSAGE,
      sessionEnded: true,
    })
    const settleWithSessionEnd = () => {
      const settles: (() => void)[] = []
      deps.executeSingle = vi.fn(
        (sql: string) =>
          new Promise<QueryExecResult>((resolve) => {
            settles.push(() => resolve(sessionEnded(sql)))
          }),
      )
      return () => settles.forEach((settle) => settle())
    }

    it("drops a chart round in flight instead of writing or deleting its frame", async () => {
      // Given a draw cell whose fetch is in flight
      const settle = settleWithSessionEnd()
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledOnce()

      // When logout ends the session before React unmounts the notebook, and
      // the aborted request settles
      authSessionState.endSession()
      settle()
      await flushAsync()

      // Then the round is dropped: no frame is written and no snapshot deleted
      expect(deps.setCellResult).not.toHaveBeenCalled()
      expect(persistCellSnapshot).not.toHaveBeenCalled()
      expect(deleteCellSnapshot).not.toHaveBeenCalled()
    })

    it("drops a grid round in flight instead of saving its error", async () => {
      // Given a run cell with rows whose refresh is in flight
      const frame: CellResult = {
        results: [
          {
            type: "dql",
            query: "select 1",
            columns: [{ name: "x", type: "INT" }],
            dataset: [[1]],
            count: 1,
            timestamp: 0,
          },
        ],
        activeResultIndex: 0,
        timestamp: 0,
      }
      cellResults.set("g1", frame)
      const settle = settleWithSessionEnd()
      syncOnScreen([
        {
          id: "g1",
          position: 0,
          value: "select 1",
          autoRefresh: false,
          result: frame,
        },
      ])
      await flushAsync()
      void engine.refresh("g1")
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledOnce()

      // When logout ends the session and the aborted request settles
      authSessionState.endSession()
      settle()
      await flushAsync()

      // Then the rows stay and no refresh error is saved for the next login
      expect(cellResults.get("g1")).toBe(frame)
      expect(persistCellSnapshot).not.toHaveBeenCalled()
    })
  })

  // E.g. after a failed SSO renewal, while the user is still signed in.
  describe("statements the server never executed", () => {
    const notExecuted = (query: string): QueryExecResult => ({
      type: "error",
      query,
      columns: [],
      dataset: [],
      count: 0,
      error: new AuthRefreshUnavailableError().message,
      requestNotSent: true,
    })
    const failToExecute = () =>
      deps.executeSingle.mockImplementation((sql: string) =>
        Promise.resolve(notExecuted(sql)),
      )

    it("keeps a chart's frame and saved snapshot while its refreshes cannot be executed", async () => {
      // Given a polling chart that settled and saved a frame
      syncOnScreen([drawCell("c1", "select 1", "1s")])
      await flushAsync()
      const frame = cellResults.get("c1")
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)

      // When its next polls are not executed
      failToExecute()
      await vi.advanceTimersByTimeAsync(3000)

      // Then the frame on screen and the snapshot on disk stay
      expect(deps.executeSingle.mock.calls.length).toBeGreaterThan(1)
      expect(cellResults.get("c1")).toBe(frame)
      expect(deleteCellSnapshot).not.toHaveBeenCalled()
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)
    })

    it.each(["stopped", "not executed"])(
      "a chart whose read for new values was %s keeps its rows on hold, which agents are told",
      async (end) => {
        // Given
        const sql = "select @desk"
        deps.statementBinding.mockReturnValue("Paris")
        syncOnScreen([drawCell("c1", sql, false)])
        await flushAsync()
        const frame = cellResults.get("c1")

        // When
        if (end === "not executed") failToExecute()
        else deps.executeSingle.mockReturnValue(new Promise(() => undefined))
        selectValues("Tokyo")
        await flushAsync()
        engine.cancelChartFetch("c1")

        // Then
        expect(cellResults.get("c1")).toBe(frame)
        expect(engine.readRefreshState().get("c1")?.heldStatements).toEqual(
          new Set([keyOf(sql)]),
        )
      },
    )

    it("shows the failure of a chart with no frame, without deleting its saved snapshot", async () => {
      // Given a chart whose first fetch is not executed
      failToExecute()

      // When it fetches
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()

      // Then it shows why, and a snapshot from an earlier session survives
      expect(cellResults.get("c1")?.results[0]).toMatchObject({
        type: "error",
        requestNotSent: true,
      })
      expect(deleteCellSnapshot).not.toHaveBeenCalled()
      expect(persistCellSnapshot).not.toHaveBeenCalled()
    })

    it.each(["polls", "is refreshed again"])(
      "keeps the saved snapshot of a chart with no frame while it %s without being executed",
      async (trigger) => {
        // Given a chart that shows the failure of a round not executed
        failToExecute()
        syncOnScreen([
          drawCell("c1", "select 1", trigger === "polls" ? "1s" : false),
        ])
        await flushAsync()
        expect(cellResults.get("c1")?.results[0]).toMatchObject({
          type: "error",
          requestNotSent: true,
        })

        // When its next rounds are not executed either, and so match the
        // failure on screen
        if (trigger === "polls") {
          await vi.advanceTimersByTimeAsync(3000)
        } else {
          await engine.refresh("c1")
          await flushAsync()
        }

        // Then it stays settled on the failure, and the snapshot on disk stays
        // until a round reaches the server
        expect(deps.executeSingle.mock.calls.length).toBeGreaterThan(1)
        const state = engine.getState("c1")!
        expect(state.settledKey).toBe(state.queriesKey)
        expect(cellResults.get("c1")?.results[0]).toMatchObject({
          type: "error",
          requestNotSent: true,
        })
        expect(deleteCellSnapshot).not.toHaveBeenCalled()
        expect(persistCellSnapshot).not.toHaveBeenCalled()
      },
    )

    it("shows the failure of an edited chart instead of keeping the frame of its old SQL", async () => {
      // Given a chart that settled and saved a frame
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)

      // When its SQL is edited, and the edited statement is not executed
      failToExecute()
      engine.sync([drawCell("c1", "select 2", false)])
      await vi.advanceTimersByTimeAsync(301)
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenLastCalledWith(
        "select 2",
        expect.any(AbortSignal),
        10_000,
        { background: true },
      )

      // Then it settles on the failure instead of "Drawing" forever: the old
      // frame was never on screen for the new SQL
      const state = engine.getState("c1")
      expect(state?.settledKey).toBe(state?.queriesKey)
      expect(cellResults.get("c1")?.results).toEqual([
        expect.objectContaining({
          type: "error",
          query: "select 2",
          requestNotSent: true,
        }),
      ])
      expect(
        toChartResult(cellResults.get("c1"), state!.queries),
      ).toMatchObject({ kind: "settled", hadError: true })

      // And the saved snapshot stays until a round reaches the server
      await vi.advanceTimersByTimeAsync(15_000)
      expect(deleteCellSnapshot).not.toHaveBeenCalled()
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)
    })

    it("shows the failure of a chart whose frame for its SQL has nothing to draw", async () => {
      // Given a chart that kept the error of its last run when it became one
      cellResults.set("c1", {
        results: [
          { type: "error", query: "select 1", error: "table does not exist" },
        ],
        activeResultIndex: 0,
        timestamp: 0,
      })

      // When its fetch is not executed
      failToExecute()
      syncOnScreen([drawCell("c1", "select 1", false)])
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledOnce()

      // Then it settles on the failure instead of "Drawing" forever
      const state = engine.getState("c1")!
      const result = cellResults.get("c1")
      expect(state.settledKey).toBe(state.queriesKey)
      expect(result?.results).toEqual([
        expect.objectContaining({ type: "error", requestNotSent: true }),
      ])
      expect(
        deriveChartLoading(state, toChartResult(result, state.queries), false),
      ).toBe(false)
      expect(persistCellSnapshot).not.toHaveBeenCalled()
      expect(deleteCellSnapshot).not.toHaveBeenCalled()
    })

    it("keeps a grid's rows without showing or saving an error, until a refresh is executed", async () => {
      // Given a run cell with rows
      const frame: CellResult = {
        results: [
          {
            type: "dql",
            query: "select 1",
            columns: [{ name: "x", type: "INT" }],
            dataset: [[1]],
            count: 1,
            timestamp: 0,
          },
        ],
        activeResultIndex: 0,
        timestamp: 0,
      }
      cellResults.set("g1", frame)
      syncOnScreen([
        {
          id: "g1",
          position: 0,
          value: "select 1",
          autoRefresh: false,
          result: frame,
        },
      ])
      await flushAsync()

      // When a refresh is not executed
      failToExecute()
      void engine.refresh("g1")
      await flushAsync()

      // Then the rows stay, and no error is shown or saved for the next login
      expect(deps.executeSingle).toHaveBeenCalledOnce()
      expect(cellResults.get("g1")).toBe(frame)
      expect(engine.getState("g1")?.slotErrors.size).toBe(0)
      expect(persistCellSnapshot).not.toHaveBeenCalled()

      // And a refresh that is executed saves the frame as usual
      deps.executeSingle.mockImplementation((sql: string) =>
        Promise.resolve(dqlResult(sql)),
      )
      void engine.refresh("g1")
      await flushAsync()
      expect(persistCellSnapshot).toHaveBeenCalledOnce()
      expect(
        vi.mocked(persistCellSnapshot).mock.calls[0][0].refreshErrors,
      ).toBeUndefined()
    })
  })

  describe("grid entries", () => {
    const gridFrame = (queries: string[]): CellResult => ({
      results: queries.map((q) => ({
        type: "dql" as const,
        query: q,
        columns: [{ name: "x", type: "INT" }],
        dataset: [[1]],
        count: 1,
        timestamp: 0,
      })),
      activeResultIndex: 0,
      timestamp: 0,
    })

    const gridCell = (
      id: string,
      value: string,
      queries: string[],
      autoRefresh: AutoRefresh | undefined,
    ): NotebookCell => {
      const result = gridFrame(queries)
      cellResults.set(id, result)
      return { id, position: 0, value, mode: undefined, autoRefresh, result }
    }

    const errorValidation = (sql: string, error: string) => ({
      query: sql,
      position: 0,
      error,
    })

    const validateBySql = (map: Record<string, unknown>) => {
      deps.validateWithGlobals.mockImplementation((sql: string) =>
        Promise.resolve(map[sql.trim()] ?? dqlValidation),
      )
    }

    it("ticks a refreshable grid and swaps each slot's rows in place", async () => {
      // Given a two-statement run cell with a visible grid on a 1s interval
      const cell = gridCell(
        "g1",
        "select 1; select 2",
        ["select 1", "select 2"],
        "1s",
      )
      syncOnScreen([cell])
      await flushAsync()

      // Then the round executes both statements in parallel
      expect(deps.executeSingle.mock.calls.map(([sql]) => sql)).toEqual([
        "select 1",
        "select 2",
      ])

      // And each slot swapped its own rows while the frame kept both tabs
      const written = cellResults.get("g1")
      expect(written?.results.map((r) => r.query)).toEqual([
        "select 1",
        "select 2",
      ])
      expect(
        written?.results.every(
          (r) => r.type === "dql" && r.columns.length === 2,
        ),
      ).toBe(true)
    })

    it("keeps the frame timestamp across slot settles — sibling tabs never lose their viewport token", async () => {
      // Given a two-statement grid whose frame settled at a known time
      const cell = gridCell(
        "g1",
        "select 1; select 2",
        ["select 1", "select 2"],
        "1s",
      )
      syncOnScreen([cell])
      await flushAsync()

      // Then the swapped frame keeps the run's own timestamp — the token a
      // sibling tab derives its viewport from must not churn per slot settle
      const written = cellResults.get("g1")
      expect(written?.results).toHaveLength(2)
      expect(written?.timestamp).toBe(0)
    })

    it("skips the reveal catch-up when a polling grid ticked recently", async () => {
      // Given a polling grid that completed a round moments ago
      const cell = gridCell("g1", "select 1", ["select 1"], "1m")
      syncOnScreen([cell])
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)

      // When it is hidden and revealed well within its interval
      engine.setVisible("g1", false)
      await vi.advanceTimersByTimeAsync(5000)
      engine.setVisible("g1", true)
      await flushAsync()

      // Then there is no immediate refetch — the stale frame timestamp must
      // not regress the freshness the settled round stamped
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)

      // And the next tick still arrives on the interval
      await vi.advanceTimersByTimeAsync(60_000)
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)
    })

    it.each(["manual", "poll"])(
      "updates %s refresh timing even when an 8s result's rows are unchanged",
      async (kind) => {
        const cell = gridCell(
          "g1",
          "select 1",
          ["select 1"],
          kind === "manual" ? false : "1s",
        )
        const frame = cell.result!
        const previous = frame.results[0]
        if (previous.type !== "dql") throw new Error("Expected DQL fixture")
        previous.fetchedAt = Date.now() - 1000
        previous.timings = {
          compiler: 0,
          authentication: 0,
          count: 0,
          execute: 7_000_000_000,
          fetch: 8_000_000_000,
        }
        const freshTimings = {
          compiler: 0,
          authentication: 0,
          count: 0,
          execute: 400_000_000,
          fetch: 500_000_000,
        }
        deps.executeSingle.mockResolvedValue({
          type: "dql",
          query: previous.query,
          columns: previous.columns,
          dataset: previous.dataset,
          count: previous.count,
          timings: freshTimings,
        })
        syncOnScreen([cell])
        await flushAsync()
        if (kind === "manual") {
          void engine.refresh("g1")
          await flushAsync()
        }
        expect(deps.executeSingle).toHaveBeenCalledOnce()
        expect(deps.setCellResult).not.toHaveBeenCalled()
        expect(cellResults.get("g1")).toBe(frame)
        const slots = buildStatementSlotViews(
          deriveStatementFrame(["select 1"], frame)!,
          engine.getState("g1"),
        )
        expect(slots[0].result).toBe(previous)
        expect(slots[0].timings).toEqual(freshTimings)
        expect(slots[0].fetchedAt).toBeGreaterThan(previous.fetchedAt)

        // A later explicit run owns its own timings, not this refresh overlay.
        engine.noteCellRan("g1")
        expect(engine.getState("g1")?.slotVerifiedTimings.size).toBe(0)
      },
    )

    it("skips the commit on identical rows, while the fetch time advances", async () => {
      // Given a polling grid whose first tick swapped fresh rows in
      const cell = gridCell("g1", "select 1", ["select 1"], "1s")
      syncOnScreen([cell])
      await flushAsync()
      expect(deps.setCellResult).toHaveBeenCalledTimes(1)
      const verifiedAfterSwap = engine
        .getState("g1")
        ?.slotVerifiedAt.get(keyOf("select 1"))
      expect(verifiedAfterSwap).toBeDefined()

      // When later ticks return the same rows
      await vi.advanceTimersByTimeAsync(6000)

      // Then the frame is never re-written — a re-commit would churn renders
      // and snapshots for identical data — while the overlay keeps advancing
      // for the status line
      expect(deps.executeSingle.mock.calls.length).toBeGreaterThan(1)
      expect(deps.setCellResult).toHaveBeenCalledTimes(1)
      expect(
        engine.getState("g1")?.slotVerifiedAt.get(keyOf("select 1")) ?? 0,
      ).toBeGreaterThan(verifiedAfterSwap ?? 0)
    })

    it("keeps the frame when a poll's variables change only outside the statement's binding", async () => {
      const sql = "select @used"
      const cell = gridCell("g1", sql, [sql], "1s")
      deps.resultBinding.mockImplementation((result) =>
        result.type === "dql" && result.effectiveQuery ? "used=1" : undefined,
      )
      deps.executeSingle.mockResolvedValue({
        ...dqlResult(sql),
        effectiveQuery: "DECLARE @used := 1, @other := 1\n" + sql,
      })
      syncOnScreen([cell])
      await flushAsync()
      const first = cellResults.get("g1")
      const verified = engine.getState("g1")!.slotVerifiedAt.get(keyOf(sql))!
      deps.executeSingle.mockResolvedValue({
        ...dqlResult(sql),
        effectiveQuery: "DECLARE @used := 1, @other := 2\n" + sql,
      })
      await vi.advanceTimersByTimeAsync(3000)
      expect(cellResults.get("g1")).toBe(first)
      expect(
        engine.getState("g1")!.slotVerifiedAt.get(keyOf(sql)),
      ).toBeGreaterThan(verified)
    })

    it("commits the new binding even when a variable refresh returns equal rows", async () => {
      const sql = "select abs(@marker)"
      const cell = gridCell("g1", sql, [sql], false)
      deps.statementBinding.mockReturnValue("initial")
      syncOnScreen([cell])
      await flushAsync()
      const refreshWith = async (effectiveQuery: string) => {
        deps.executeSingle.mockResolvedValue({
          ...dqlResult(sql),
          effectiveQuery,
        })
        selectValues(effectiveQuery)
        await flushAsync()
      }
      await refreshWith("select abs(-1)")
      await refreshWith("select abs(1)")
      expect(cellResults.get("g1")?.results[0]).toMatchObject({
        effectiveQuery: "select abs(1)",
      })
      const commits = deps.setCellResult.mock.calls.length
      await refreshWith("select abs(1)")
      expect(deps.setCellResult).toHaveBeenCalledTimes(commits)
    })

    it("keeps an in-flight variable read through an edit that leaves parsed SQL unchanged", async () => {
      const sql = "select @station"
      const cell = gridCell("g1", sql, [sql], false)
      deps.statementBinding.mockReturnValue("east")
      syncOnScreen([cell])
      await flushAsync()
      let signal: AbortSignal | undefined
      let finish: ((r: QueryExecResult) => void) | undefined
      deps.executeSingle.mockImplementation((_query, s) => {
        signal = s
        return new Promise((resolve) => {
          finish = resolve
        })
      })
      selectValues("west")
      await flushAsync()
      expect(signal).toBeDefined()
      syncOnScreen([{ ...cell, value: sql + "\n" }])
      await vi.advanceTimersByTimeAsync(350)
      expect(signal?.aborted).toBe(false)
      finish?.({ ...dqlResult(sql), dataset: [[21, 22]] })
      await flushAsync()
      expect(cellResults.get("g1")?.results[0]).toMatchObject({
        dataset: [[21, 22]],
      })
    })

    it("notifies an identical tick only for the progress its subscribers show", async () => {
      // Given a polling grid past its first tick
      const cell = gridCell("g1", "select 1", ["select 1"], "1s")
      syncOnScreen([cell])
      await flushAsync()
      const notified: Array<[boolean, number]> = []
      const unsubscribe = engine.subscribe("g1", () => {
        const state = engine.getState("g1")
        notified.push([state?.fetching ?? false, state?.slotFetching.size ?? 0])
      })

      // When the next tick returns the same rows
      await vi.advanceTimersByTimeAsync(1000)
      unsubscribe()

      // Then only the round start, the slot settle and the round end notify:
      // re-stating the settled key, a launched slot or an empty slot set does
      // not, since every notify re-renders the cell's subscribers
      expect(notified).toEqual([
        [true, 1],
        [true, 0],
        [false, 0],
      ])
    })

    it("commits again when a tick returns changed rows", async () => {
      // Given a polling grid whose data moves every tick
      let tick = 0
      deps.executeSingle.mockImplementation((sql: string) => {
        tick += 1
        return Promise.resolve({
          type: "dql" as const,
          query: sql,
          columns: [{ name: "x", type: "INT" }],
          dataset: [[100 + tick]],
          count: 1,
        })
      })
      const cell = gridCell("g1", "select 1", ["select 1"], "1s")
      syncOnScreen([cell])
      await flushAsync()
      const writesAfterSwap = deps.setCellResult.mock.calls.length
      expect(writesAfterSwap).toBeGreaterThan(0)

      // When the next tick lands with different rows
      await vi.advanceTimersByTimeAsync(6000)

      // Then the slot commits the changed rows into the frame
      expect(deps.setCellResult.mock.calls.length).toBeGreaterThan(
        writesAfterSwap,
      )
    })

    it("clears a slot's refresh error without a commit when identical rows confirm recovery", async () => {
      // Given a grid whose refresh failed once, old rows still on screen
      deps.executeSingle.mockImplementation((sql: string) =>
        Promise.resolve({
          type: "dql" as const,
          query: sql,
          columns: [{ name: "x", type: "INT" }],
          dataset: [[1]],
          count: 1,
        }),
      )
      deps.executeSingle.mockImplementationOnce((sql: string) =>
        Promise.resolve({
          type: "error" as const,
          query: sql,
          columns: [],
          dataset: [],
          count: 0,
          error: "boom",
        }),
      )
      const cell = gridCell("g1", "select 1", ["select 1"], false)
      syncOnScreen([cell])
      await flushAsync()
      void engine.refresh("g1")
      await flushAsync()
      expect(engine.getState("g1")?.slotErrors.get(keyOf("select 1"))).toBe(
        "boom",
      )

      // When the next refresh succeeds with the rows the frame already holds
      void engine.refresh("g1")
      await flushAsync()

      // Then the badge clears and the overlay records the verifying poll,
      // while the frame stays untouched
      const state = engine.getState("g1")
      expect(state?.slotErrors.size).toBe(0)
      expect(deps.setCellResult).not.toHaveBeenCalled()
      expect(state?.slotVerifiedAt.get(keyOf("select 1"))).toBeDefined()
    })

    it.each(["on screen", "released"])(
      "keeps the error of a refresh only for the value that failed, with its rows %s",
      async (rows) => {
        // Given rows for Paris under a refresh that failed for Tokyo
        const sql = "select @desk"
        const key = keyOf(sql)
        const grid = gridCell("g1", sql, [sql], false)
        const errorOf = () => engine.getState("g1")?.slotErrors.get(key)
        const refreshErrors = [{ statementKey: key, message: "boom" }]
        deps.statementBinding.mockReturnValue("Paris")
        syncOnScreen([grid])
        await flushAsync()
        deps.executeSingle.mockRejectedValue(new Error("boom"))
        selectValues("Tokyo")
        await flushAsync()
        engine.variablesChanged()
        expect(errorOf()).toBe("boom")

        // When Paris is set again
        if (rows === "released") cellResults.delete("g1")
        selectValues("Paris")
        if (rows === "released") {
          cellResults.set("g1", grid.result!)
          engine.seedRefreshState("g1", { refreshErrors })
          engine.variablesChanged()
        }
        await flushAsync()

        // Then the error is gone, on disk too, and nothing is read
        const saved = () => vi.mocked(persistCellSnapshot).mock.lastCall?.[0]
        expect(errorOf()).toBeUndefined()
        expect(saved()?.refreshErrors).toBeUndefined()
        expect(deps.executeSingle).toHaveBeenCalledTimes(1)

        // And a refresh that fails for Paris leaves its own
        void engine.refresh("g1")
        await flushAsync()
        engine.variablesChanged()
        expect(errorOf()).toBe("boom")
        expect(saved()?.refreshErrors).toEqual(refreshErrors)
      },
    )

    it("reads a value that failed when it is set again after another one while its rows are released", async () => {
      // Given rows for Paris that are released after a read for Tokyo failed
      const sql = "select @desk"
      const grid = gridCell("g1", sql, [sql], false)
      deps.statementBinding.mockReturnValue("Paris")
      syncOnScreen([grid])
      await flushAsync()
      deps.executeSingle.mockRejectedValueOnce(new Error("boom"))
      selectValues("Tokyo")
      await flushAsync()
      cellResults.delete("g1")

      // When Paris and then Tokyo are set before the rows are back
      selectValues("Paris")
      selectValues("Tokyo")
      cellResults.set("g1", grid.result!)
      engine.variablesChanged()
      await flushAsync()

      // Then Tokyo is read again
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)
    })

    it("never registers an editor-only run cell", async () => {
      // Given a run cell with no result and no run marker
      const cell: NotebookCell = {
        id: "g1",
        position: 0,
        value: "select 1",
        mode: undefined,
        autoRefresh: "1s",
      }

      // When the engine syncs it
      syncOnScreen([cell])
      await vi.advanceTimersByTimeAsync(5000)

      // Then no entry exists and nothing ever fetches
      expect(engine.getState("g1")).toBeUndefined()
      expect(deps.executeSingle).not.toHaveBeenCalled()
    })

    it("waits for hydration and never bootstraps a missing frame", async () => {
      // Given a released run cell: marker only, snapshot resolves missing
      const cell: NotebookCell = {
        id: "g1",
        position: 0,
        value: "select 1",
        mode: undefined,
        autoRefresh: "1s",
        lastRunStatus: "success",
      }

      // When the engine syncs it and time passes
      syncOnScreen([cell])
      await vi.advanceTimersByTimeAsync(5000)

      // Then the entry exists but no fetch ever ran — the first frame always
      // comes from the run path
      expect(engine.getState("g1")).toBeDefined()
      expect(deps.executeSingle).not.toHaveBeenCalled()
    })

    it("keeps a failed slot's old rows and flushes the frame immediately with its error", async () => {
      // Given a two-statement grid whose second statement fails on refresh
      deps.executeSingle.mockImplementation((sql: string) =>
        sql === "select 2"
          ? Promise.resolve({
              type: "error" as const,
              query: sql,
              columns: [],
              dataset: [],
              count: 0,
              error: "boom",
            })
          : Promise.resolve(dqlResult(sql)),
      )
      const cell = gridCell(
        "g1",
        "select 1; select 2",
        ["select 1", "select 2"],
        false,
      )
      syncOnScreen([cell])
      await flushAsync()

      // When a manual refresh round settles
      void engine.refresh("g1")
      await flushAsync()

      // Then the failed slot keeps its old rows and carries the error
      const state = engine.getState("g1")
      expect(state?.slotErrors.get(keyOf("select 2"))).toBe("boom")
      const written = cellResults.get("g1")
      expect(written?.results[1]).toMatchObject({
        type: "dql",
        query: "select 2",
        dataset: [[1]],
      })
      // And the whole visible frame persisted immediately, error included
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)
      expect(persistCellSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          cellId: "g1",
          refreshErrors: [{ statementKey: keyOf("select 2"), message: "boom" }],
        }),
      )
      const persisted = vi.mocked(persistCellSnapshot).mock.calls[0][0]
      expect(persisted.results).toHaveLength(2)
    })

    it("persists every manual refresh immediately, even back-to-back inside the throttle window", async () => {
      // Given a grid already persisted once, so the throttle window is open
      const cell = gridCell("g1", "select 1", ["select 1"], false)
      syncOnScreen([cell])
      await flushAsync()
      void engine.refresh("g1")
      await flushAsync()
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)

      // When the user refreshes again a moment later — well inside the 10s
      // snapshot throttle
      await vi.advanceTimersByTimeAsync(2000)
      void engine.refresh("g1")
      await flushAsync()

      // Then the fresh frame is written straight away rather than parked in a
      // pending slot that a reload would lose (the pagehide flush is a
      // best-effort backstop, never the thing correctness rests on)
      expect(persistCellSnapshot).toHaveBeenCalledTimes(2)
    })

    it("a repeating failure writes once per throttle window, never per tick", async () => {
      // Given a polling grid whose second statement fails every tick
      deps.executeSingle.mockImplementation((sql: string) =>
        sql === "select 2"
          ? Promise.resolve<QueryExecResult>({
              type: "error",
              query: sql,
              columns: [],
              dataset: [],
              count: 0,
              error: "boom",
            })
          : Promise.resolve(dqlResult(sql)),
      )
      const cell = gridCell(
        "g1",
        "select 1; select 2",
        ["select 1", "select 2"],
        "1s",
      )
      syncOnScreen([cell])
      await flushAsync()
      // the first failing round flushed the frame with its error immediately
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)

      // When the same failure repeats across many ticks
      await vi.advanceTimersByTimeAsync(25_000)

      // Then writes land once per window — savedAt stays fresh with no
      // per-tick churn
      expect(persistCellSnapshot).toHaveBeenCalledTimes(3)

      // And a recovery persists the clean frame immediately
      deps.executeSingle.mockImplementation((sql: string) =>
        Promise.resolve(dqlResult(sql)),
      )
      await vi.advanceTimersByTimeAsync(1500)
      expect(persistCellSnapshot).toHaveBeenCalledTimes(4)
      const recovered = vi.mocked(persistCellSnapshot).mock.calls[3][0]
      expect(recovered.refreshErrors).toBeUndefined()
    })

    it("throttles rows-changing ticks under a repeating failure — the error rides along each window", async () => {
      // Given a polling grid whose data moves every tick while one statement
      // always fails
      let tick = 0
      deps.executeSingle.mockImplementation((sql: string) =>
        sql === "select 2"
          ? Promise.resolve<QueryExecResult>({
              type: "error",
              query: sql,
              columns: [],
              dataset: [],
              count: 0,
              error: "boom",
            })
          : Promise.resolve({
              type: "dql" as const,
              query: sql,
              columns: [{ name: "x", type: "INT" }],
              dataset: [[100 + ++tick]],
              count: 1,
            }),
      )
      const cell = gridCell(
        "g1",
        "select 1; select 2",
        ["select 1", "select 2"],
        "1s",
      )
      syncOnScreen([cell])
      await flushAsync()
      // the first failing round persisted immediately (error set changed)
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)

      // When rows keep changing under the same failure
      await vi.advanceTimersByTimeAsync(4000)

      // Then the intermediate ticks stay throttled — no write per second
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)

      // And the reopened window flushes the latest frame, error included
      await vi.advanceTimersByTimeAsync(7000)
      expect(persistCellSnapshot).toHaveBeenCalledTimes(2)
      const flushed = vi.mocked(persistCellSnapshot).mock.calls[1][0]
      expect(flushed.refreshErrors).toEqual([
        { statementKey: keyOf("select 2"), message: "boom" },
      ])
    })

    it("a changed error message bypasses the throttle", async () => {
      // Given a polling grid whose statement fails with one message
      deps.executeSingle.mockImplementation((sql: string) =>
        Promise.resolve<QueryExecResult>({
          type: "error",
          query: sql,
          columns: [],
          dataset: [],
          count: 0,
          error: "boom",
        }),
      )
      const cell = gridCell("g1", "select 1", ["select 1"], "1s")
      syncOnScreen([cell])
      await flushAsync()
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)

      // When the failure message changes inside the throttle window
      deps.executeSingle.mockImplementation((sql: string) =>
        Promise.resolve<QueryExecResult>({
          type: "error",
          query: sql,
          columns: [],
          dataset: [],
          count: 0,
          error: "boom2",
        }),
      )
      await vi.advanceTimersByTimeAsync(1500)

      // Then the new error state writes straight away
      expect(persistCellSnapshot).toHaveBeenCalledTimes(2)
      const rewritten = vi.mocked(persistCellSnapshot).mock.calls[1][0]
      expect(rewritten.refreshErrors).toEqual([
        { statementKey: keyOf("select 1"), message: "boom2" },
      ])
    })

    it("retries a failed error-frame write immediately on the next round", async () => {
      // Given the disk rejects the first write of a failing round
      vi.mocked(persistCellSnapshot).mockResolvedValueOnce(false)
      deps.executeSingle.mockImplementation((sql: string) =>
        sql === "select 2"
          ? Promise.resolve<QueryExecResult>({
              type: "error",
              query: sql,
              columns: [],
              dataset: [],
              count: 0,
              error: "boom",
            })
          : Promise.resolve(dqlResult(sql)),
      )
      const cell = gridCell(
        "g1",
        "select 1; select 2",
        ["select 1", "select 2"],
        "1s",
      )
      syncOnScreen([cell])
      await flushAsync()
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)

      // When the next round settles with the error still unsynced to disk
      await vi.advanceTimersByTimeAsync(1500)

      // Then the write retries immediately, and once it lands the repeats
      // fall back to the throttle
      expect(persistCellSnapshot).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(2000)
      expect(persistCellSnapshot).toHaveBeenCalledTimes(2)
    })

    it("an unchanged polling frame still re-persists once per window, keeping savedAt fresh", async () => {
      // Given a polling grid whose data never changes after the first swap
      const cell = gridCell("g1", "select 1", ["select 1"], "1s")
      syncOnScreen([cell])
      await flushAsync()
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)

      // When ticks continue long past the 10s throttle window
      await vi.advanceTimersByTimeAsync(25_000)

      // Then one write per window keeps the reload timestamp current — a
      // reload must not show minutes-old data under a live poller
      expect(persistCellSnapshot).toHaveBeenCalledTimes(3)
    })

    it("throttles automatic ticks — a lost tick frame is regenerated by the next one", async () => {
      // Given a grid polling every second
      const cell = gridCell("g1", "select 1", ["select 1"], "1s")
      syncOnScreen([cell])
      await flushAsync()
      const afterFirst = vi.mocked(persistCellSnapshot).mock.calls.length

      // When several ticks land inside one throttle window
      await vi.advanceTimersByTimeAsync(4000)

      // Then they do not each hit IndexedDB — the throttle still protects a
      // live poller from churning the disk
      expect(vi.mocked(persistCellSnapshot).mock.calls.length).toBe(afterFirst)
    })

    it("excludes an invalid statement and refreshes its siblings", async () => {
      // Given the second statement fails validation
      validateBySql({ "select 2": errorValidation("select 2", "bad column") })
      const cell = gridCell(
        "g1",
        "select 1; select 2",
        ["select 1", "select 2"],
        false,
      )
      syncOnScreen([cell])
      await flushAsync()

      // When a refresh round settles
      void engine.refresh("g1")
      await flushAsync()

      // Then only the valid statement executed; the invalid slot carries the
      // validation error and keeps its old rows
      expect(deps.executeSingle.mock.calls.map(([sql]) => sql)).toEqual([
        "select 1",
      ])
      const state = engine.getState("g1")
      expect(state?.slotErrors.get(keyOf("select 2"))).toBe("bad column")
      expect(cellResults.get("g1")?.results[1]).toMatchObject({
        query: "select 2",
        dataset: [[1]],
      })
    })

    it("blocks the whole round when any statement classifies as a write", async () => {
      // Given a grid whose second statement is DML
      validateBySql({ "select 2": { queryType: "INSERT" } })
      const cell = gridCell(
        "g1",
        "select 1; select 2",
        ["select 1", "select 2"],
        false,
      )
      syncOnScreen([cell])
      await flushAsync()

      // When a refresh is attempted
      void engine.refresh("g1")
      await flushAsync()

      // Then nothing executes and the old rows stay
      expect(deps.executeSingle).not.toHaveBeenCalled()
      expect(engine.getState("g1")?.classifyBlock).toEqual({
        kind: "write",
        queryType: "INSERT",
      })
      expect(cellResults.get("g1")?.results[0]).toMatchObject({
        dataset: [[1]],
      })
    })

    it("an Off write grid acquires its classification without ever ticking", async () => {
      // Given an auto-refresh-off cell containing DML
      validateBySql({ "insert into t values (1)": { queryType: "INSERT" } })
      const cell = gridCell(
        "g1",
        "insert into t values (1)",
        ["insert into t values (1)"],
        false,
      )

      // When the engine syncs it
      syncOnScreen([cell])
      await flushAsync()

      // Then classification ran on creation and nothing executed
      expect(engine.getState("g1")?.classifyBlock).toEqual({
        kind: "write",
        queryType: "INSERT",
      })
      expect(deps.executeSingle).not.toHaveBeenCalled()
    })

    // Refresh of a grid that is known to write runs the cell, and its interval
    // menu is off.
    it("knows a write that was checked before, also while its values load", async () => {
      // Given a statement that was checked, in a notebook that opens again
      const sql = "select * from t where s in @list"
      const cell = gridCell("g1", sql, [sql], false)
      validateBySql({ [sql]: { queryType: "INSERT" } })
      engine.sync([cell])
      await flushAsync()
      engine.sync([])

      // When the list that it reads is still loading
      deps.captureExecution = () => new Promise(() => undefined)
      engine.sync([cell])
      await flushAsync()

      // Then
      expect(engine.getState("g1")?.classifyBlock?.kind).toBe("write")
    })

    const READ = "select * from t where s in @list"
    const WRITE = `insert into w ${READ}`
    // Only a write that ran says so before the check.
    it.each<[string, SingleQueryResult[], string[]]>([
      ["wrote", [{ type: "dml", query: WRITE }], []],
      [
        "failed to write",
        [{ type: "error", query: WRITE, error: "no table" }],
        [READ],
      ],
      ["did not write yet", [], [READ]],
    ])(
      "marks no write in a cell that %s while its check waits for a list",
      async (_, written, marked) => {
        // Given a cell with the results of its last run, as a notebook opens
        const cell = gridCell("g1", `${WRITE}; ${READ}`, [READ], false)
        cellResults.get("g1")!.results.unshift(...written)
        deps.captureExecution = () => new Promise(() => undefined)
        deps.statementBinding.mockReturnValue("before")
        syncOnScreen([cell])
        const marks = () => engine.getState("g1")?.slotFetching

        // When the user refreshes it as the list loads
        deps.statementBinding.mockReturnValue(undefined)
        void engine.refresh("g1")

        // Then
        expect(engine.getState("g1")?.fetching).toBe(true)
        expect(marks()).toEqual(new Set(marked.map(keyOf)))

        // When the user picks another value
        deps.statementInputs.mockReturnValue("picked")
        engine.variablesChanged()
        await flushAsync()

        // Then
        expect(engine.getState("g1")?.fetching).toBe(true)
        expect(marks()).toEqual(new Set(marked.map(keyOf)))
      },
    )

    it("cancels one slot after the barrier without failing it", async () => {
      // Given the second statement's execution never returns until aborted
      deps.executeSingle.mockImplementation(
        (sql: string, signal?: AbortSignal) =>
          sql === "select 2"
            ? new Promise<QueryExecResult>((_, reject) => {
                signal?.addEventListener("abort", () =>
                  reject(new DOMException("Aborted", "AbortError")),
                )
              })
            : Promise.resolve(dqlResult(sql)),
      )
      const cell = gridCell(
        "g1",
        "select 1; select 2",
        ["select 1", "select 2"],
        false,
      )
      syncOnScreen([cell])
      await flushAsync()
      void engine.refresh("g1")
      await flushAsync()
      expect(engine.getState("g1")?.slotFetching.has(keyOf("select 2"))).toBe(
        true,
      )

      // When the user cancels that slot
      engine.cancelSlot("g1", keyOf("select 2"))
      await flushAsync()

      expect(trackNotebookExecution).toHaveBeenLastCalledWith(
        expect.objectContaining({
          notebookId: BUFFER_ID,
          cellId: "g1",
          trigger: "manual_refresh",
          outcome: "cancelled",
        }),
      )

      // Then the slot keeps its rows with no error, the sibling settled, and
      // the round finished
      const state = engine.getState("g1")
      expect(state?.fetching).toBe(false)
      expect(state?.slotErrors.size).toBe(0)
      expect(cellResults.get("g1")?.results[1]).toMatchObject({
        dataset: [[1]],
      })
    })

    it("a pre-barrier cancel drops execution intent while validation completes", async () => {
      // Given a validation the round must wait for
      const validations = new Map<string, (value: unknown) => void>()
      deps.validateWithGlobals.mockImplementation(
        (sql: string) =>
          new Promise((resolve) => {
            validations.set(sql.trim(), resolve)
          }),
      )
      const cell = gridCell(
        "g1",
        "select 1; select 2",
        ["select 1", "select 2"],
        false,
      )
      syncOnScreen([cell])
      void engine.refresh("g1")
      await flushAsync()

      // When the second slot is cancelled before the barrier settles
      engine.cancelSlot("g1", keyOf("select 2"))
      validations.get("select 1")?.(dqlValidation)
      validations.get("select 2")?.(dqlValidation)
      await flushAsync()

      // Then the cancelled slot never executes; its sibling does
      expect(deps.executeSingle.mock.calls.map(([sql]) => sql)).toEqual([
        "select 1",
      ])
      expect(engine.getState("g1")?.slotErrors.size).toBe(0)
    })

    it("a pre-barrier cancel never unblocks a write cell", async () => {
      // Given the cancelled statement classifies as a write at the barrier
      const validations = new Map<string, (value: unknown) => void>()
      deps.validateWithGlobals.mockImplementation(
        (sql: string) =>
          new Promise((resolve) => {
            validations.set(sql.trim(), resolve)
          }),
      )
      const cell = gridCell(
        "g1",
        "select 1; insert into t values (1)",
        ["select 1", "insert into t values (1)"],
        false,
      )
      syncOnScreen([cell])
      void engine.refresh("g1")
      await flushAsync()

      // When the user cancels the write statement mid-validation
      engine.cancelSlot("g1", keyOf("insert into t values (1)"))
      validations.get("select 1")?.(dqlValidation)
      validations.get("insert into t values (1)")?.({ queryType: "INSERT" })
      await flushAsync()

      // Then the barrier still blocks the cell — the sibling never launches
      expect(deps.executeSingle).not.toHaveBeenCalled()
      expect(engine.getState("g1")?.classifyBlock).toEqual({
        kind: "write",
        queryType: "INSERT",
      })
    })

    it("seeds persisted refresh errors for surviving statements only", async () => {
      // Given errors seeded before the entry exists — one for a statement the
      // cell no longer contains
      engine.seedRefreshState("g1", {
        refreshErrors: [
          { statementKey: keyOf("select 1"), message: "old failure" },
          { statementKey: keyOf("select gone"), message: "dropped" },
        ],
      })

      // When the cell syncs into the engine
      const cell = gridCell("g1", "select 1", ["select 1"], false)
      syncOnScreen([cell])
      await flushAsync()

      // Then only the surviving statement's error re-enters the channel
      const state = engine.getState("g1")
      expect(state?.slotErrors.get(keyOf("select 1"))).toBe("old failure")
      expect(state?.slotErrors.size).toBe(1)
    })

    it("reshapes the frame on an SQL edit and drops the edited statement's error", async () => {
      // Given a grid with refresh errors on both statements
      const cell = gridCell(
        "g1",
        "select 1; select 2",
        ["select 1", "select 2"],
        false,
      )
      syncOnScreen([cell])
      await flushAsync()
      engine.seedRefreshState("g1", {
        refreshErrors: [
          { statementKey: keyOf("select 1"), message: "e1" },
          { statementKey: keyOf("select 2"), message: "e2" },
        ],
      })

      // When the second statement is edited and the debounce expires
      engine.sync([{ ...cell, value: "select 1; select 3" }])
      await vi.advanceTimersByTimeAsync(1000)

      // Then the surviving statement keeps its rows and its error; the edited
      // one dropped both
      const written = cellResults.get("g1")
      expect(written?.results.map((r) => r.query)).toEqual(["select 1"])
      const state = engine.getState("g1")
      expect(state?.slotErrors.get(keyOf("select 1"))).toBe("e1")
      expect(state?.slotErrors.size).toBe(1)
    })

    it("refreshAll skips write grids and reports the counts", async () => {
      // Given a refreshable grid and a classified write grid
      validateBySql({ "insert into t values (1)": { queryType: "INSERT" } })
      const readable = gridCell("g1", "select 1", ["select 1"], false)
      const write = gridCell(
        "g2",
        "insert into t values (1)",
        ["insert into t values (1)"],
        false,
      )
      syncOnScreen([readable, write])
      await flushAsync()

      // When refresh-all fires
      const counts = engine.refreshAll()
      await flushAsync()

      // Then the write grid is skipped and reported
      expect(counts).toEqual({ refreshed: 1, skippedWrites: 1 })
      expect(deps.executeSingle.mock.calls.map(([sql]) => sql)).toEqual([
        "select 1",
      ])
    })

    it("redeems refresh-all for a released grid once its snapshot load settles", async () => {
      // Given an off-screen grid cell whose rows were released to disk
      harness.beginLoadOnRequest()
      engine.sync([
        {
          id: "g1",
          position: 0,
          value: "select 1",
          mode: undefined,
          autoRefresh: false,
          lastRunStatus: "success",
        },
      ])
      await flushAsync()
      expect(deps.executeSingle).not.toHaveBeenCalled()

      // When the user clicks refresh-all and then scrolls the cell in
      engine.refreshAll()
      engine.setVisible("g1", true)
      await flushAsync()

      // Then the click waits on the snapshot load instead of settling silently
      expect(deps.requestResultLoad).toHaveBeenCalledWith("g1")
      expect(deps.executeSingle).not.toHaveBeenCalled()

      // And once the snapshot lands, the refresh runs against it
      harness.settleLoad("g1", gridFrame(["select 1"]))
      await flushAsync()
      expect(deps.executeSingle.mock.calls.map(([sql]) => sql)).toEqual([
        "select 1",
      ])
    })

    it.each([100, 400])(
      "refreshes a retained snapshot on reveal after %d ms once the edit settles",
      async (delay) => {
        // Given a hidden grid with a stale restored result
        const original = "select @desk"
        const cell: NotebookCell = {
          id: "g1",
          position: 0,
          value: original,
          autoRefresh: false,
          lastRunStatus: "success",
        }
        const frame = gridFrame([original])
        deps.statementBinding.mockReturnValue("new")
        deps.resultBinding.mockImplementation((result) =>
          result.type === "dql" ? (result.effectiveQuery ?? "old") : undefined,
        )
        deps.executeSingle.mockResolvedValue({
          ...dqlResult(original),
          effectiveQuery: "new",
        })
        harness.beginLoadOnRequest()
        engine.sync([cell])
        engine.requestHydrate(cell.id)
        harness.settleLoad(cell.id, frame)
        expect(deps.executeSingle).not.toHaveBeenCalled()

        // When a statement is appended and the grid is then revealed
        engine.sync([
          { ...cell, value: `${original}; select 42`, result: frame },
        ])
        await vi.advanceTimersByTimeAsync(delay)
        engine.setVisible(cell.id, true)
        await flushAsync()

        // Then a pending edit defers the refresh to the end of the debounce
        if (delay === 100) {
          expect(deps.executeSingle).not.toHaveBeenCalled()
          await vi.advanceTimersByTimeAsync(300)
        }
        expect(deps.executeSingle.mock.calls.map(([sql]) => sql)).toEqual([
          original,
        ])
        expect(cellResults.get(cell.id)?.results).toMatchObject([
          { query: original, effectiveQuery: "new" },
        ])
      },
    )

    it("revives the retained snapshot when the SQL settles back after a collapse", async () => {
      // Given a settled grid whose text collapses mid-edit
      const cell = gridCell("g1", "select 1", ["select 1"], false)
      syncOnScreen([cell])
      await flushAsync()
      harness.beginLoadOnRequest()
      engine.sync([{ ...cell, value: "sel" }])
      await vi.advanceTimersByTimeAsync(400)
      expect(cellResults.get("g1")).toBeUndefined()

      // When the text settles back to the original SQL
      engine.sync([{ ...cell, value: "select 1" }])
      await vi.advanceTimersByTimeAsync(400)

      // Then the engine asks hydration for a revive and the restored frame
      // lands without a run
      expect(deps.reviveResultLoad).toHaveBeenCalledWith("g1")
      harness.settleLoad("g1", gridFrame(["select 1"]))
      expect(cellResults.get("g1")?.results[0]).toMatchObject({
        query: "select 1",
      })
    })

    it("consumes refresh-all when the released grid's snapshot is gone", async () => {
      // Given an off-screen released grid whose snapshot load settles missing
      harness.beginLoadOnRequest()
      engine.sync([
        {
          id: "g1",
          position: 0,
          value: "select 1",
          mode: undefined,
          autoRefresh: false,
          lastRunStatus: "success",
        },
      ])
      await flushAsync()

      // When the click lands, the cell scrolls in, and the load finds nothing
      engine.refreshAll()
      engine.setVisible("g1", true)
      await flushAsync()
      harness.settleLoad("g1", "missing")
      await flushAsync()

      // Then the click settles without fetching — nothing loops
      expect(deps.executeSingle).not.toHaveBeenCalled()
      const state = engine.getState("g1")
      expect(state?.settledKey).toBe(state?.queriesKey)
    })

    it("skips a tick while the cell runs", async () => {
      // Given a grid whose cell has a run in flight
      deps.isCellRunning.mockReturnValue(true)
      const cell = gridCell("g1", "select 1", ["select 1"], false)
      syncOnScreen([cell])
      await flushAsync()

      // When a refresh fires
      void engine.refresh("g1")
      await flushAsync()

      // Then nothing executes — the manual run always wins
      expect(deps.executeSingle).not.toHaveBeenCalled()
    })

    it("blocks refreshes for the whole run span, the classification barrier included", async () => {
      // Given a run announced to the engine while runningCellIds still lags —
      // the run is classifying, so isCellRunning reports false
      const cell = gridCell("g1", "select 1", ["select 1"], false)
      syncOnScreen([cell])
      await flushAsync()
      engine.noteRunStarted("g1")

      // When a refresh fires inside that window
      void engine.refresh("g1")
      await flushAsync()

      // Then no round starts — the run owns the cell until it finishes
      expect(deps.executeSingle).not.toHaveBeenCalled()

      // When the run finishes
      engine.noteRunFinished("g1")
      void engine.refresh("g1")
      await flushAsync()

      // Then refreshes work again
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    })

    it("refreshes once with the latest variable after the last manual run finishes", async () => {
      const sql = "select @desk"
      deps.statementBinding.mockReturnValue("London")
      syncOnScreen([gridCell("g1", sql, [sql], false)])
      await flushAsync()
      engine.noteRunStarted("g1")
      engine.noteRunStarted("g1")
      let selected = "Paris"
      deps.executeSingle.mockImplementation((query) =>
        Promise.resolve({ ...dqlResult(query), dataset: [[selected, 2]] }),
      )

      selectValues(selected)
      engine.noteRunFinished("g1")
      await flushAsync()
      expect(deps.executeSingle).not.toHaveBeenCalled()

      selected = "Tokyo"
      selectValues(selected)
      engine.noteRunFinished("g1")
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
      expect(cellResults.get("g1")?.results[0]).toMatchObject({
        dataset: [["Tokyo", 2]],
      })
    })

    it("replays an interrupted variable refresh after rerunning one grid statement", async () => {
      const queries = ["select @desk as a", "select @desk as b"]
      const grid = gridCell("g1", queries.join("; "), queries, false)
      deps.statementBinding.mockReturnValue("Paris")
      syncOnScreen([grid])
      await flushAsync()
      deps.executeSingle.mockImplementation(() => new Promise(() => undefined))
      selectValues("Tokyo")
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(2)

      engine.noteRunStarted("g1", true)
      deps.executeSingle.mockImplementation((sql) =>
        Promise.resolve({ ...dqlResult(sql), dataset: [["Tokyo", 2]] }),
      )
      engine.noteRunFinished("g1", grid)
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(4)
      expect(cellResults.get("g1")?.results[1]).toMatchObject({
        dataset: [["Tokyo", 2]],
      })
    })

    it("does not replay a stopped refresh slot after a sibling reruns", async () => {
      const queries = [
        "select @desk as a",
        "select @desk as b",
        "select @desk as c",
      ]
      const grid = gridCell("g1", queries.join("; "), queries, false)
      deps.statementBinding.mockReturnValue("Paris")
      syncOnScreen([grid])
      await flushAsync()
      deps.executeSingle.mockImplementation(() => new Promise(() => undefined))
      selectValues("Tokyo")
      await flushAsync()
      engine.cancelSlot("g1", keyOf(queries[0]))
      engine.noteRunStarted("g1", true)
      deps.executeSingle.mockImplementation((sql) =>
        Promise.resolve(dqlResult(sql)),
      )
      engine.noteRunFinished("g1", grid)
      await flushAsync()
      expect(deps.executeSingle.mock.calls.map(([sql]) => sql)).toEqual([
        ...queries,
        ...queries.slice(1),
      ])
    })

    it("refreshes siblings without replaying a statement stopped in the foreground", async () => {
      const queries = ["select @desk as a", "select @desk as b"]
      const grid = gridCell("g1", queries.join("; "), queries, false)
      deps.statementBinding.mockReturnValue("Paris")
      syncOnScreen([grid])
      await flushAsync()
      engine.noteRunStarted("g1")
      selectValues("Tokyo")
      const frame = cellResults.get("g1")
      if (!frame) throw new Error("Expected a result frame")
      const current = {
        ...frame,
        results: frame.results.map((result, index) =>
          index === 0
            ? {
                type: "cancelled" as const,
                query: result.query,
                reason: "user" as const,
              }
            : result,
        ),
      }
      cellResults.set("g1", current)
      engine.noteRunFinished("g1", { ...grid, result: current })
      await flushAsync()
      expect(deps.executeSingle.mock.calls.map(([sql]) => sql)).toEqual([
        queries[1],
      ])
      expect(cellResults.get("g1")?.results[0]).toMatchObject({
        type: "cancelled",
        reason: "user",
      })
    })

    it("refreshes a byte-capped result when its statement identities still match", async () => {
      const sql = "select @desk"
      const full = gridCell("g1", sql, [sql], false)
      const result = full.result
      if (!result) throw new Error("Expected a complete frame")
      deps.statementBinding.mockReturnValue("Paris")
      syncOnScreen([
        {
          ...full,
          result: {
            ...result,
            results: result.results.map((r) =>
              r.type === "dql" ? { ...r, truncated: true } : r,
            ),
          },
        },
      ])
      await flushAsync()

      selectValues("Tokyo")
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    })

    it.each(["complete", "partial"])(
      "holds a pending variable refresh on a %s grid when the foreground Run is stopped",
      async (kind) => {
        // Given a foreground Run and a new variable selection
        const sql = "select @desk"
        const value = kind === "partial" ? `${sql}; select @desk as unrun` : sql
        const grid = gridCell("g1", value, [sql], false)
        deps.statementBinding.mockReturnValue("Paris")
        syncOnScreen([grid])
        await flushAsync()
        engine.noteRunStarted("g1")
        selectValues("Tokyo")

        // When the foreground Run is stopped
        engine.noteCellStopped("g1")
        engine.noteRunFinished("g1", grid)
        await flushAsync()

        // Then the retained rows and the stopped target stay in place
        expect(deps.executeSingle).not.toHaveBeenCalled()
        expect(cellResults.get("g1")).toBe(grid.result)

        // When the user selects the same value again, only the retained SQL reads it
        deps.executeSingle.mockResolvedValue({
          ...dqlResult(sql),
          dataset: [["Tokyo", 2]],
          effectiveQuery: "Tokyo",
        })
        engine.refreshStale(() => true)
        await flushAsync()
        expect(deps.executeSingle.mock.calls.map(([query]) => query)).toEqual([
          sql,
        ])
        expect(cellResults.get("g1")?.results).toMatchObject([
          { query: sql, dataset: [["Tokyo", 2]], effectiveQuery: "Tokyo" },
        ])
      },
    )

    // What can happen to rows for Paris while a list that their statement reads
    // loads, so that its value is not known, and how often it is read by the
    // time the list has loaded.
    describe("while the value of a statement is not known", () => {
      const sql = "select @desk"
      const change = (binding: string | undefined) => {
        deps.statementBinding.mockReturnValue(binding)
        engine.variablesChanged()
      }
      const pick = (of = sql, inputs = "picked") => {
        deps.statementInputs.mockImplementation((_, other) =>
          other === of ? inputs : "set",
        )
        engine.variablesChanged()
      }
      const stopARunAfter = (happen: () => void) => {
        engine.noteRunStarted("g1")
        happen()
        engine.noteCellStopped("g1")
        engine.noteRunFinished("g1")
      }

      it.each([
        {
          name: "a pick is read once",
          reads: 1,
          happen: () => {
            change(undefined)
            change("Tokyo")
          },
        },
        {
          name: "an error of a run for the value before is read again",
          reads: 1,
          happen: () => {
            engine.noteRunStarted("g1")
            change(undefined)
            cellResults.set("g1", {
              results: [{ type: "error", query: sql, error: "busy" }],
              activeResultIndex: 0,
              timestamp: 1,
            })
            engine.noteRunFinished("g1")
            change("Tokyo")
          },
        },
        {
          name: "a Stop holds the value that comes",
          reads: 0,
          happen: () => {
            stopARunAfter(() => change(undefined))
            change("Tokyo")
          },
        },
        {
          name: "a Stop from before holds the value that comes back",
          reads: 0,
          happen: () => {
            stopARunAfter(() => change("Tokyo"))
            change(undefined)
            change("Tokyo")
          },
        },
        {
          name: "a pick after a Stop is read",
          reads: 1,
          happen: () => {
            stopARunAfter(() => change(undefined))
            pick()
            change("Tokyo")
          },
        },
        {
          name: "a pick after a Stop is read, also when it is taken back",
          reads: 1,
          happen: () => {
            stopARunAfter(() => change(undefined))
            pick()
            pick(sql, "set")
            change("Tokyo")
          },
        },
        {
          name: "so is one after a Stop at known values",
          reads: 1,
          happen: () => {
            stopARunAfter(() => change("Tokyo"))
            change(undefined)
            pick()
            pick(sql, "set")
            change("Tokyo")
          },
        },
        {
          name: "a Stop after a pick holds the value that comes",
          reads: 0,
          happen: () => {
            change(undefined)
            pick()
            stopARunAfter(() => undefined)
            change("Tokyo")
          },
        },
        {
          name: "a pick for another statement leaves a Stop as it is",
          reads: 0,
          happen: () => {
            stopARunAfter(() => change(undefined))
            pick("select @side")
            change("Tokyo")
          },
        },
        {
          name: "a cell that comes on screen waits for the value",
          reads: 0,
          happen: () => {
            engine.setVisible("g1", false)
            change("Tokyo")
            change(undefined)
            engine.setVisible("g1", true)
            change("Paris")
          },
        },
      ])("$name", async ({ happen, reads }) => {
        // Given
        deps.statementBinding.mockReturnValue("Paris")
        syncOnScreen([gridCell("g1", sql, [sql], false)])
        await flushAsync()

        // When
        happen()
        await flushAsync()

        // Then
        expect(deps.executeSingle).toHaveBeenCalledTimes(reads)
      })

      it("a tick reads every statement after the wait, also when the pick changed nothing", async () => {
        // Given a pick for the first statement of a table, whose list loads
        const queries = [sql, "select 1"]
        deps.statementBinding.mockReturnValue("Paris")
        syncOnScreen([gridCell("g1", queries.join("; "), queries, "5s")])
        await flushAsync()
        deps.executeSingle.mockClear()
        const { captureExecution } = deps
        let load = () => {}
        deps.captureExecution = async () => {
          await new Promise<void>((resolve) => (load = resolve))
          return captureExecution()
        }
        change(undefined)
        pick()

        // When the list has the same values after the next tick
        await vi.advanceTimersByTimeAsync(5000)
        change("Paris")
        load()
        await flushAsync()

        // Then
        expect(deps.executeSingle.mock.calls.map(([query]) => query)).toEqual(
          queries,
        )
      })

      it("a pick keeps its mark when ticks start again while it waits", async () => {
        // Given a tick that waits for the value
        engine.destroy()
        engine = new CellRefreshEngine(
          BUFFER_ID,
          () => deps as CellRefreshDeps,
          { initialFetchJitterMs: 300 },
        )
        deps.statementBinding.mockReturnValue("Paris")
        deps.captureExecution = () => new Promise(() => undefined)
        engine.sync([gridCell("g1", sql, [sql], "1s")])
        engine.variablesChanged()
        change(undefined)
        engine.setVisible("g1", true)
        await vi.advanceTimersByTimeAsync(300)

        // When the cell leaves the screen after a pick, and comes back
        pick()
        engine.setVisible("g1", false)
        engine.setVisible("g1", true)
        await vi.advanceTimersByTimeAsync(300)

        // Then
        expect(engine.getState("g1")).toMatchObject({
          manualGridRefresh: true,
          slotFetching: new Set([keyOf(sql)]),
        })
      })
    })

    it("does not replace a partial Run result when redeeming a variable refresh", async () => {
      // Given only the statement independent of the variable has run
      const dependent = "select @desk"
      const fullSql = `select 1; ${dependent}`
      const partial = gridCell("g1", fullSql, ["select 1"], false)
      let selected = "Paris"
      deps.statementBinding.mockImplementation((_cellId, sql) =>
        sql === dependent ? selected : undefined,
      )
      syncOnScreen([partial])
      await flushAsync()
      engine.noteRunStarted("g1")

      // When the variable changes and the foreground Run ends
      selected = "Tokyo"
      engine.variablesChanged()
      engine.noteRunFinished("g1", partial)
      await flushAsync()

      // Then there are no stale rows and the unrun statement stays idle
      expect(deps.executeSingle).not.toHaveBeenCalled()
      expect(cellResults.get("g1")).toBe(partial.result)
    })

    const RETAINED = "select @desk"
    const WRITTEN = "insert into t values (1)"
    it.each([
      ["an append", RETAINED, `${RETAINED}; select @desk as unrun`, true],
      ["an append", RETAINED, `${RETAINED}; select @desk as unrun`, false],
      ["its write is deleted", `${WRITTEN}; ${RETAINED}`, RETAINED, true],
    ])(
      "refreshes only the retained statement after %s during Run (from %s to %s, editor synced: %s)",
      async (_, before, after, synced) => {
        // Given a foreground Run using the previous selection
        const sql = RETAINED
        validateBySql({ [WRITTEN]: { queryType: "INSERT" } })
        const grid = gridCell("g1", before, [sql], false)
        if (before !== sql)
          grid.result!.results.unshift({ type: "dml", query: WRITTEN })
        deps.statementBinding.mockReturnValue("Paris")
        syncOnScreen([grid])
        await flushAsync()
        engine.noteRunStarted("g1")

        // When the cell is edited and the selected value changes
        const edited = { ...grid, value: after }
        if (synced) syncOnScreen([edited])
        selectValues("Tokyo")
        if (synced) await vi.advanceTimersByTimeAsync(350)
        expect(deps.executeSingle).not.toHaveBeenCalled()
        // The Run ends with a result for each statement that it started with.
        cellResults.set("g1", grid.result!)

        // Then the handoff refreshes only the retained result after the edit settles
        deps.executeSingle.mockResolvedValue({
          ...dqlResult(sql),
          dataset: [["Tokyo", 2]],
          effectiveQuery: "Tokyo",
        })
        engine.noteRunFinished("g1", edited)
        await vi.advanceTimersByTimeAsync(350)
        expect(deps.executeSingle.mock.calls.map(([query]) => query)).toEqual([
          sql,
        ])
        expect(cellResults.get("g1")?.results).toMatchObject([
          { query: sql, dataset: [["Tokyo", 2]], effectiveQuery: "Tokyo" },
        ])
      },
    )

    it("remembers a changed variable before the first Run creates a grid entry", async () => {
      // Given a first Run whose validation hasn't produced a placeholder
      const sql = "select @desk"
      const ran = gridCell("g1", sql, [sql], false)
      // The Run reads the value selected when it started.
      const completed: NotebookCell = {
        ...ran,
        result: {
          ...ran.result!,
          results: ran.result!.results.map((r) => ({
            ...r,
            effectiveQuery: "Paris",
          })),
        },
      }
      cellResults.set("g1", completed.result ?? undefined)
      const first = {
        ...completed,
        result: undefined,
        lastRunStatus: undefined,
      }
      syncOnScreen([first])
      await flushAsync()
      engine.noteRunStarted("g1")

      // When a matching selection changes before the first result
      selectValues("Tokyo")
      await flushAsync()
      expect(deps.executeSingle).not.toHaveBeenCalled()
      engine.noteRunFinished("g1", completed)
      syncOnScreen([completed])
      await flushAsync()

      // Then the refresh is redeemed once a completed grid is available
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    })

    it("keeps the gate closed until the last overlapping run finishes", async () => {
      // Given a run superseded by a second run on the same cell
      const cell = gridCell("g1", "select 1", ["select 1"], false)
      syncOnScreen([cell])
      await flushAsync()
      engine.noteRunStarted("g1")
      engine.noteRunStarted("g1")

      // When only the superseded run finishes
      engine.noteRunFinished("g1")
      void engine.refresh("g1")
      await flushAsync()

      // Then the gate holds for the run still in flight
      expect(deps.executeSingle).not.toHaveBeenCalled()

      // And it reopens when that run finishes too
      engine.noteRunFinished("g1")
      void engine.refresh("g1")
      await flushAsync()
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    })

    it("cancels the in-flight round when a run starts and commits nothing from it", async () => {
      // Given a grid round whose statement response is still in flight
      let resolveFetch: () => void = () => {}
      deps.executeSingle.mockImplementation(
        (sql: string) =>
          new Promise<QueryExecResult>((resolve) => {
            resolveFetch = () => resolve(dqlResult(sql))
          }),
      )
      const cell = gridCell("g1", "select 1", ["select 1"], false)
      syncOnScreen([cell])
      await flushAsync()
      const before = cellResults.get("g1")
      void engine.refresh("g1")
      await flushAsync()
      expect(engine.getState("g1")?.fetching).toBe(true)

      // When a run starts and the late response lands afterwards
      engine.noteRunStarted("g1")
      resolveFetch()
      await flushAsync()

      // Then the round is cancelled: no spinner remains and the aborted
      // slot never swaps its rows into the frame
      expect(engine.getState("g1")?.fetching).toBe(false)
      expect(engine.getState("g1")?.slotFetching.size).toBe(0)
      expect(cellResults.get("g1")).toBe(before)
    })

    const changingResults = () => {
      let tick = 0
      deps.executeSingle.mockImplementation((sql: string) => {
        tick += 1
        return Promise.resolve<QueryExecResult>({
          type: "dql",
          query: sql,
          columns: [{ name: "x", type: "INT" }],
          dataset: [[100 + tick]],
          count: 1,
        })
      })
    }

    // An automatic tick inside the 10s window parks its frame in the pending
    // snapshot; hiding the cell stops further ticks so the pending frame is
    // the only candidate write left.
    const parkThrottledFrame = async () => {
      changingResults()
      const cell = gridCell("g1", "select 1", ["select 1"], "1s")
      syncOnScreen([cell])
      await flushAsync()
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1000)
      engine.setVisible("g1", false)
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)
    }

    it("a run commit drops the throttle-blocked frame — pre-run rows never overwrite the run's snapshot", async () => {
      // Given an automatic tick parked behind the snapshot throttle
      await parkThrottledFrame()

      // When a run commits (the run path persists its own snapshot)
      engine.noteCellRan("g1")

      // Then neither the reopening window nor an explicit flush writes the
      // stale pre-run frame over the run's record
      await vi.advanceTimersByTimeAsync(15_000)
      await engine.flushPendingSnapshots()
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)
    })

    it("a per-statement rerun commit drops the throttle-blocked frame too", async () => {
      // Given an automatic tick parked behind the snapshot throttle
      await parkThrottledFrame()

      // When a rerun commits (the rerun path persists the whole frame)
      engine.noteStatementRan("g1", keyOf("select 1"))

      // Then the stale pending frame never persists
      await vi.advanceTimersByTimeAsync(15_000)
      await engine.flushPendingSnapshots()
      expect(persistCellSnapshot).toHaveBeenCalledTimes(1)
    })

    it("noteStatementRan clears one slot's error; noteCellRan clears them all", async () => {
      // Given a refresh round that failed both statements
      deps.executeSingle.mockImplementation((sql: string) =>
        Promise.resolve<QueryExecResult>({
          type: "error",
          query: sql,
          columns: [],
          dataset: [],
          count: 0,
          error: "boom",
        }),
      )
      const cell = gridCell(
        "g1",
        "select 1; select 2",
        ["select 1", "select 2"],
        false,
      )
      syncOnScreen([cell])
      await flushAsync()
      void engine.refresh("g1")
      await flushAsync()
      expect(engine.getState("g1")?.slotErrors.size).toBe(2)

      // When one statement is rerun
      engine.noteStatementRan("g1", keyOf("select 1"))

      // Then only its badge clears
      expect(engine.getState("g1")?.slotErrors.size).toBe(1)
      expect(engine.getState("g1")?.slotErrors.get(keyOf("select 2"))).toBe(
        "boom",
      )

      // And a full run clears the rest
      engine.noteCellRan("g1")
      expect(engine.getState("g1")?.slotErrors.size).toBe(0)
    })

    it("a per-statement rerun writes surviving sibling refresh errors back to disk", async () => {
      // Given a two-statement grid where only the second statement's refresh fails
      deps.executeSingle.mockImplementation((sql: string) =>
        sql === "select 2"
          ? Promise.resolve<QueryExecResult>({
              type: "error",
              query: sql,
              columns: [],
              dataset: [],
              count: 0,
              error: "boom",
            })
          : Promise.resolve(dqlResult(sql)),
      )
      const cell = gridCell(
        "g1",
        "select 1; select 2",
        ["select 1", "select 2"],
        false,
      )
      syncOnScreen([cell])
      await flushAsync()
      void engine.refresh("g1")
      await flushAsync()
      const persistsBefore = vi.mocked(persistCellSnapshot).mock.calls.length

      // When the healthy statement is rerun (the rerun path wrote a record
      // that carries no refreshErrors)
      engine.noteStatementRan("g1", keyOf("select 1"))

      // Then the engine re-persists the frame so the sibling's failure
      // survives a reload
      const calls = vi.mocked(persistCellSnapshot).mock.calls
      expect(calls.length).toBe(persistsBefore + 1)
      expect(calls[calls.length - 1][0].refreshErrors).toEqual([
        { statementKey: keyOf("select 2"), message: "boom" },
      ])
    })

    it("a run commit clears the overlay so the run's rows show their own fetch time", async () => {
      // Given a grid whose manual refresh swapped fresh rows in (overlay set)
      changingResults()
      const cell = gridCell("g1", "select 1", ["select 1"], false)
      syncOnScreen([cell])
      await flushAsync()
      void engine.refresh("g1")
      await flushAsync()
      const key = keyOf("select 1")
      expect(engine.getState("g1")?.slotVerifiedAt.get(key)).toBeDefined()

      // When a run commits a new frame
      engine.noteCellRan("g1")

      // Then the overlay is gone — the status line must follow the run, not
      // the superseded refresh round
      expect(engine.getState("g1")?.slotVerifiedAt.size).toBe(0)
      expect(engine.getState("g1")?.slotVerifiedTimings.size).toBe(0)
    })

    it("a per-statement rerun clears only that statement's stamp", async () => {
      // Given a two-statement grid with refresh stamps on both slots
      changingResults()
      const cell = gridCell(
        "g1",
        "select 1; select 2",
        ["select 1", "select 2"],
        false,
      )
      syncOnScreen([cell])
      await flushAsync()
      void engine.refresh("g1")
      await flushAsync()
      expect(engine.getState("g1")?.slotVerifiedAt.size).toBe(2)

      // When one statement is rerun
      engine.noteStatementRan("g1", keyOf("select 1"))

      // Then only its overlay entry drops; the sibling keeps its refresh time
      const state = engine.getState("g1")
      expect(state?.slotVerifiedAt.has(keyOf("select 1"))).toBe(false)
      expect(state?.slotVerifiedAt.has(keyOf("select 2"))).toBe(true)
      expect(state?.slotVerifiedTimings.has(keyOf("select 1"))).toBe(false)
      expect(state?.slotVerifiedTimings.has(keyOf("select 2"))).toBe(true)
    })

    it("a superseded round's late settle leaves the replacement round's slot state intact", async () => {
      // Given a manual refresh whose fetch hangs
      const resolvers: Array<() => void> = []
      deps.executeSingle.mockImplementation(
        (sql: string) =>
          new Promise<QueryExecResult>((resolve) => {
            resolvers.push(() => resolve(dqlResult(sql)))
          }),
      )
      const cell = gridCell("g1", "select 1", ["select 1"], false)
      syncOnScreen([cell])
      await flushAsync()
      void engine.refresh("g1")
      await flushAsync()
      expect(resolvers).toHaveLength(1)

      // When a second refresh supersedes it and registers the same statement
      void engine.refresh("g1")
      await flushAsync()
      expect(resolvers).toHaveLength(2)

      // And the aborted round's response lands late
      resolvers[0]()
      await flushAsync()

      // Then the replacement round still reports its slot as fetching — the
      // "Refreshing..." line stays up and Cancel stays routable
      expect(engine.getState("g1")?.slotFetching.has(keyOf("select 1"))).toBe(
        true,
      )
      expect(engine.getState("g1")?.fetching).toBe(true)

      // And the replacement settles normally
      resolvers[1]()
      await flushAsync()
      expect(engine.getState("g1")?.slotFetching.size).toBe(0)
      expect(engine.getState("g1")?.fetching).toBe(false)
    })

    it("a cell refresh inside the SQL debounce promotes the edit and fetches only the new SQL", async () => {
      // Given a settled grid whose SQL was just edited (debounce pending)
      const cell = gridCell("g1", "select 1", ["select 1"], false)
      syncOnScreen([cell])
      await flushAsync()
      engine.sync([{ ...cell, value: "select 2" }])

      // When the user clicks the cell's refresh before the debounce expires
      void engine.refresh("g1")
      await flushAsync()

      // Then the promoted SQL executes — never the stale statement
      expect(deps.executeSingle.mock.calls.map(([sql]) => sql)).toEqual([
        "select 2",
      ])

      // And the debounce expiry adds nothing
      await vi.advanceTimersByTimeAsync(301)
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
    })

    it("a poll tick never aborts an in-flight manual refresh", async () => {
      // Given a settled 1s-interval grid
      const cell = gridCell("g1", "select 1", ["select 1"], "1s")
      syncOnScreen([cell])
      await flushAsync()
      const settledCalls = deps.executeSingle.mock.calls.length

      // When a manual refresh starts and hangs across several intervals
      let resolveManual: () => void = () => {}
      deps.executeSingle.mockImplementation(
        (sql: string) =>
          new Promise<QueryExecResult>((resolve) => {
            resolveManual = () => resolve(dqlResult(sql))
          }),
      )
      void engine.refresh("g1")
      await flushAsync()
      expect(deps.executeSingle.mock.calls.length).toBe(settledCalls + 1)
      await vi.advanceTimersByTimeAsync(2500)

      // Then the ticks are skipped instead of aborting the manual round
      expect(deps.executeSingle.mock.calls.length).toBe(settledCalls + 1)
      expect(engine.getState("g1")?.fetching).toBe(true)
      expect(engine.getState("g1")?.manualGridRefresh).toBe(true)

      // And the user's own round settles
      resolveManual()
      await flushAsync()
      expect(engine.getState("g1")?.fetching).toBe(false)
      expect(engine.getState("g1")?.manualGridRefresh).toBe(false)
    })

    it("a mid-edit collapse drops the frame but keeps the persisted snapshot", async () => {
      // Given a settled grid
      const cell = gridCell("g1", "select 1", ["select 1"], false)
      syncOnScreen([cell])
      await flushAsync()

      // When a transient mid-typing state matches no statement and the
      // debounce fires
      engine.sync([{ ...cell, value: "select 1, b fro" }])
      await vi.advanceTimersByTimeAsync(301)

      // Then the display collapses, but the snapshot survives on disk —
      // only a reload's reconcile against the completed text may delete it
      expect(deps.setCellResult).toHaveBeenCalledWith("g1", undefined)
      expect(deps.noteResultMissing).toHaveBeenCalledWith("g1")
      expect(deleteCellSnapshot).not.toHaveBeenCalled()
    })

    it("re-runs an offscreen error cell that hydrates after a time or variable change", async () => {
      // Given a grid cell that previously failed without a time range and is
      // still unhydrated while offscreen
      const sql = "select @timeFrom"
      deps.isDrawCell.mockReturnValue(false)
      harness.beginLoadOnRequest()
      deps.statementBinding.mockReturnValue("no-range")
      const cell: NotebookCell = {
        id: "g1",
        position: 0,
        value: sql,
        mode: undefined,
        lastRunStatus: "error",
        lastRunError: "Set a time range first.",
      }
      engine.sync([cell])

      // When the user sets a time range before scrolling to the cell, then
      // scrolls to it and its stored error frame hydrates
      deps.statementBinding.mockReturnValue("now-3h..now")
      engine.variablesChanged()
      deps.executeSingle.mockResolvedValue({
        ...dqlResult(sql),
        effectiveQuery: "now-3h..now",
      })
      engine.setVisible("g1", true)
      harness.settleLoad("g1", {
        results: [
          {
            type: "error",
            query: sql,
            effectiveQuery: "no-range",
            error: "Set a time range first.",
          } as SingleQueryResult,
        ],
        activeResultIndex: 0,
        timestamp: 1,
      })
      await flushAsync()

      // Then the engine detects the stale error binding and replaces it with
      // the fresh DQL result
      expect(deps.executeSingle).toHaveBeenCalledTimes(1)
      expect(cellResults.get("g1")?.results[0]).toMatchObject({
        type: "dql",
        query: sql,
        effectiveQuery: "now-3h..now",
      })
    })

    it.each(["validation", "execution"] as const)(
      "replaces a stale grid error result on %s failure under new bindings",
      async (stage) => {
        // Given a visible grid cell currently showing an old error from before
        // a time range was set
        const sql = "select @timeFilter, @derivedFilter"
        const key = keyOf(sql)
        deps.isDrawCell.mockReturnValue(false)
        deps.statementBinding.mockReturnValue("no-range")
        if (stage === "validation") {
          deps.validateWithGlobals.mockResolvedValueOnce({
            query: sql,
            position: 7,
            error: "Set a time range first.",
          })
        }
        const errorFrame: CellResult = {
          results: [
            {
              type: "error",
              query: sql,
              effectiveQuery: "no-range",
              error: "Set a time range first.",
            } as SingleQueryResult,
          ],
          activeResultIndex: 0,
          timestamp: 1,
        }
        cellResults.set("g1", errorFrame)
        harness.loadStatuses.set("g1", "loaded")
        syncOnScreen([
          {
            id: "g1",
            position: 0,
            value: sql,
            mode: undefined,
            result: errorFrame,
            lastRunStatus: "error",
            lastRunError: "Set a time range first.",
          },
        ])
        await flushAsync()

        // When the user sets a time range and the refresh fails with a new
        // error about @derivedFilter
        if (stage === "validation") {
          deps.validateWithGlobals.mockResolvedValueOnce({
            query: sql,
            position: 20,
            error: "tried to use undeclared variable `@derivedFilter`",
          })
        } else {
          deps.executeSingle.mockResolvedValueOnce({
            type: "error",
            query: sql,
            effectiveQuery: "now-3h..now",
            columns: [],
            dataset: [],
            count: 0,
            error: "tried to use undeclared variable `@derivedFilter`",
          })
        }
        deps.statementBinding.mockReturnValue("now-3h..now")
        engine.variablesChanged()
        await flushAsync()

        // Then the slot's error frame updates in place, slotErrors carries the
        // new failure, and the updated frame persists immediately
        expect(cellResults.get("g1")?.results[0]).toMatchObject({
          type: "error",
          query: sql,
          effectiveQuery: "now-3h..now",
          error: "tried to use undeclared variable `@derivedFilter`",
        })
        expect(engine.getState("g1")?.slotErrors.get(key)).toBe(
          "tried to use undeclared variable `@derivedFilter`",
        )
        expect(persistCellSnapshot).toHaveBeenCalledWith(
          expect.objectContaining({
            cellId: "g1",
            results: [
              expect.objectContaining({
                type: "error",
                effectiveQuery: "now-3h..now",
                error: "tried to use undeclared variable `@derivedFilter`",
              }),
            ],
          }),
        )
      },
    )

    it.each([
      "scrolled off-screen",
      "background tab",
      "released off-screen",
    ] as const)(
      "re-classifies and refreshes a grid returning to view after %s variable recovery",
      async (hiddenVia) => {
        // Given a reopened grid with hydrated prior rows whose refresh failed
        // classification under a long binding
        const sql = "select @syms"
        const key = keyOf(sql)
        deps.isDrawCell.mockReturnValue(false)
        deps.statementBinding.mockReturnValue("all-values")
        deps.statementInputs.mockReturnValue("all-values")
        deps.validateWithGlobals.mockRejectedValue(new Error(REQUEST_TOO_LONG))
        const priorFrame: CellResult = {
          results: [
            {
              type: "dql",
              query: sql,
              effectiveQuery: "old-value",
              columns: [{ name: "x", type: "INT" }],
              dataset: [[1]],
              count: 1,
              timestamp: 0,
              fetchedAt: 100,
            },
          ],
          activeResultIndex: 0,
          timestamp: 100,
        }
        cellResults.set("g1", priorFrame)
        harness.loadStatuses.set("g1", "loaded")
        syncOnScreen([
          {
            id: "g1",
            position: 0,
            value: sql,
            mode: undefined,
            autoRefresh: false,
            result: priorFrame,
            lastRunStatus: "success",
          },
        ])
        await flushAsync()
        expect(engine.getState("g1")?.classifyBlock).toEqual({
          kind: "failed",
          message: REQUEST_TOO_LONG,
        })
        expect(engine.getState("g1")?.slotErrors.get(key)).toBe(
          REQUEST_TOO_LONG,
        )
        expect(deps.executeSingle).not.toHaveBeenCalled()

        // When the grid leaves view and fewer values are selected
        if (hiddenVia === "background tab") {
          setDocumentHidden(true)
        } else {
          engine.setVisible("g1", false)
        }
        if (hiddenVia === "released off-screen") {
          cellResults.delete("g1")
          harness.beginLoadOnRequest()
          harness.loadStatuses.set("g1", "unrequested")
        }
        deps.validateWithGlobals.mockResolvedValue(dqlValidation)
        deps.executeSingle.mockResolvedValue({
          ...dqlResult(sql),
          dataset: [[99, 2]],
          effectiveQuery: "one-value",
        })
        deps.statementInputs.mockReturnValue("one-value")
        selectValues("one-value")
        await flushAsync()

        // Then both the slot error and failed classifyBlock clear while hidden,
        // without fetching off-screen
        expect(engine.getState("g1")?.slotErrors.size).toBe(0)
        expect(engine.getState("g1")?.classifyBlock).toBeNull()
        expect(deps.executeSingle).not.toHaveBeenCalled()

        // When the grid returns to view
        if (hiddenVia === "background tab") {
          setDocumentHidden(false)
        } else {
          engine.setVisible("g1", true)
        }
        if (hiddenVia === "released off-screen") {
          harness.settleLoad("g1", priorFrame)
        }
        await flushAsync()

        // Then it re-classifies and refreshes with the new rows instead of
        // showing stale rows under a clean status bar
        expect(deps.executeSingle).toHaveBeenCalledTimes(1)
        expect(engine.getState("g1")?.classifyBlock).toBeNull()
        expect(engine.getState("g1")?.slotErrors.size).toBe(0)
        expect(cellResults.get("g1")?.results[0]).toMatchObject({
          type: "dql",
          query: sql,
          dataset: [[99, 2]],
          effectiveQuery: "one-value",
        })
      },
    )

    it.each([
      { label: "exact revert", revertedSql: "select @syms" },
      { label: "whitespace revert", revertedSql: "select @syms " },
    ])(
      "settles an unframed draw chart after $label during variable recovery",
      async ({ revertedSql }) => {
        // Given an unframed autoRefresh=false draw chart blocked on failed classification
        const sql = "select @syms"
        deps.isDrawCell.mockReturnValue(true)
        deps.statementBinding.mockReturnValue("all-values")
        deps.statementInputs.mockReturnValue("all-values")
        deps.validateWithGlobals.mockRejectedValue(new Error(REQUEST_TOO_LONG))
        const cell = drawCell("c1", sql, false)
        syncOnScreen([cell])
        await flushAsync()
        expect(engine.getState("c1")?.classifyBlock).toEqual({
          kind: "failed",
          message: REQUEST_TOO_LONG,
        })
        expect(deps.executeSingle).not.toHaveBeenCalled()

        // When the user edits SQL, a variable refresh resolves inside the debounce window,
        // and the user reverts the SQL before the debounce expires
        engine.sync([{ ...cell, value: "select @syms, 1" }])
        deps.validateWithGlobals.mockResolvedValue(dqlValidation)
        deps.executeSingle.mockResolvedValue({
          ...dqlResult(sql),
          effectiveQuery: "one-value",
        })
        deps.statementInputs.mockReturnValue("one-value")
        selectValues("one-value")
        await flushAsync()
        engine.sync([{ ...cell, value: revertedSql }])
        await vi.advanceTimersByTimeAsync(1000)
        await flushAsync()

        // Then the chart retries and settles instead of remaining stranded spinning
        expect(deps.executeSingle).toHaveBeenCalledTimes(1)
        expect(engine.getState("c1")?.classifyBlock).toBeNull()
        expect(engine.getState("c1")?.settledKey).toBe(
          engine.getState("c1")?.queriesKey,
        )
        expect(cellResults.get("c1")?.results[0]).toMatchObject({
          type: "dql",
          effectiveQuery: "one-value",
        })
      },
    )
  })
})
