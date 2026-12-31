// @vitest-environment jsdom
import "../../../test/component"
import { createElement } from "react"
import { act, render, type RenderResult } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { trackNotebookExecution } from "../../../modules/ConsoleEventTracker/notebookExecutionEvents"
import type { QueryExecResult } from "../../../hooks/useQueryExecution"
import { authSessionState } from "../../../modules/OAuth2/authSessionState"
import { setDefaultQueryTimeoutMs } from "../../../utils/queryTimeout"
import {
  SESSION_ENDED_MESSAGE,
  sessionEndedQueryMessage,
} from "../../../modules/OAuth2/session"
import type { CellResult, NotebookCell } from "../../../store/notebook"
import {
  MAX_ACTIVE_STATEMENT_REQUESTS,
  statementRequestLimiter,
} from "../../../utils/questdb/requestLimiter"
import {
  __resetNotebookControllerForTests,
  noteAgentSwitchedAway,
  noteNotebookRemoval,
} from "../../../utils/notebooks/notebookController"
import { persistCellSnapshot } from "./persistCellSnapshot"
import { setResultAt } from "./notebookUtils"
import {
  abortCellRunsOnUnmount,
  launchStatement,
  useCellExecution,
} from "./useCellExecution"

vi.mock("../../../modules/ConsoleEventTracker/notebookExecutionEvents", () => ({
  trackNotebookExecution: vi.fn(),
}))

vi.mock("./persistCellSnapshot", () => ({
  persistCellSnapshot: vi.fn(),
}))

beforeEach(() => {
  vi.mocked(persistCellSnapshot).mockResolvedValue(true)
})

describe("useCellExecution at session end", () => {
  it.each([false, true])(
    "returns the session-end message without saving a result (not executed: %s)",
    async (requestNotSent) => {
      // Given a cell with a last good result, re-run with a statement in flight
      const sql = "insert into trades values (1)"
      const lastGood: CellResult = {
        results: [{ type: "dml", query: sql, fetchedAt: 1 }],
        activeResultIndex: 0,
        timestamp: 1,
      }
      const cellsRef = {
        current: [
          { id: "c1", position: 0, value: sql, result: lastGood },
        ] as NotebookCell[],
      }
      let finish!: (exec: QueryExecResult) => void
      const executeSingle = vi.fn(
        () =>
          new Promise<QueryExecResult>((resolve) => {
            finish = resolve
          }),
      )
      const updateCell = vi.fn(
        (cellId: string, updates: Partial<NotebookCell>) => {
          cellsRef.current = cellsRef.current.map((cell) =>
            cell.id === cellId ? { ...cell, ...updates } : cell,
          )
        },
      )
      let runCell!: ReturnType<typeof useCellExecution>["runCell"]
      const Harness = () => {
        runCell = useCellExecution({
          bufferId: 1,
          cellsRef,
          executorForRun: () => executeSingle,
          validateWithGlobals: vi.fn(),
          updateCellResult: vi.fn(),
          updateCell,
          updateCells: vi.fn(),
          setScriptSummary: vi.fn(),
          onSnapshotPersisted: vi.fn(),
        }).runCell
        return null
      }
      const { unmount } = render(createElement(Harness))
      let run!: ReturnType<typeof runCell>
      await act(async () => {
        run = runCell("c1")
        await vi.waitFor(() => expect(executeSingle).toHaveBeenCalledOnce())
      })
      expect(updateCell).toHaveBeenCalledOnce()

      // When logout ends the session before React unmounts the notebook, and
      // the aborted request settles
      act(() => authSessionState.endSession())
      await act(async () => {
        finish({
          type: "error",
          query: sql,
          columns: [],
          dataset: [],
          count: 0,
          error: SESSION_ENDED_MESSAGE,
          sessionEnded: true,
          requestNotSent,
        })
        await run
      })

      // Then the run is superseded: the last good result and run history stay
      await expect(run).resolves.toMatchObject({
        superseded: true,
        sessionEndedError: sessionEndedQueryMessage({ requestNotSent }),
      })
      expect(updateCell).toHaveBeenCalledOnce()
      expect(persistCellSnapshot).not.toHaveBeenCalled()
      unmount()
    },
  )
})

describe("useCellExecution when its notebook goes away", () => {
  // How a notebook's runs end for good, and how the runs report it.
  const ENDINGS = [
    {
      ending: "the user leaves the notebook",
      end: (view: RenderResult) => view.unmount(),
      cancelled: "notebook_left",
    },
    {
      ending: "its tab is deleted",
      end: (view: RenderResult) => {
        noteNotebookRemoval(1, "notebook_deleted")
        view.unmount()
      },
      cancelled: "notebook_deleted",
    },
    {
      ending: "its tab is closed into the history",
      end: (view: RenderResult) => {
        noteNotebookRemoval(1, "notebook_archived")
        view.unmount()
      },
      cancelled: "notebook_archived",
    },
    {
      ending: "an agent switches to another tab",
      end: (view: RenderResult) => {
        noteAgentSwitchedAway(1)
        view.unmount()
      },
      cancelled: "agent_switched",
    },
    {
      ending: "the session ends",
      end: () => authSessionState.endSession(),
      cancelled: "cancelled",
    },
  ] as const

  beforeEach(() => __resetNotebookControllerForTests())

  it.each(ENDINGS)(
    "reports a run still checking its SQL as not started when $ending",
    async ({ end, cancelled }) => {
      // Given an automatic run of a cell whose SQL the server is still checking
      const sql = "select 1"
      const cellsRef = {
        current: [{ id: "c1", position: 0, value: sql }] as NotebookCell[],
      }
      const validateWithGlobals = vi.fn(
        (_sql: string, signal?: AbortSignal) =>
          new Promise<never>((_resolve, reject) => {
            signal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            )
          }),
      )
      const executeSingle = vi.fn()
      let runCell!: ReturnType<typeof useCellExecution>["runCell"]
      const Harness = () => {
        runCell = useCellExecution({
          bufferId: 1,
          cellsRef,
          executorForRun: () => executeSingle,
          validateWithGlobals,
          updateCellResult: vi.fn(),
          updateCell: vi.fn(),
          updateCells: vi.fn(),
          setScriptSummary: vi.fn(),
          onSnapshotPersisted: vi.fn(),
        }).runCell
        return null
      }
      const view = render(createElement(Harness))
      const run = runCell("c1", undefined, undefined, true, {
        kind: "autoRun",
        initiator: "user",
      })
      await vi.waitFor(() => expect(validateWithGlobals).toHaveBeenCalledOnce())

      // When the notebook's runs end this way
      act(() => end(view))

      // Then the run sent nothing and names why it stopped
      await expect(run).resolves.toEqual({
        ok: false,
        superseded: false,
        notStarted: true,
        cancelled,
      })
      expect(executeSingle).not.toHaveBeenCalled()
      view.unmount()
    },
  )
})

describe("abortCellRunsOnUnmount", () => {
  it("aborts validation and request phases before clearing their registries", () => {
    // Given a cell with a validation barrier, an in-flight request and a generation
    const validation = new AbortController()
    const request = new AbortController()
    const barriers = new Map([["cell", new Set([validation])]])
    const requests = new Map([["cell", [request]]])
    const generations = new Map([["cell", 4]])

    // When the hook tears down
    abortCellRunsOnUnmount(barriers, requests, generations)

    // Then both phases are aborted, the registries are empty and the generation advanced
    expect(validation.signal.aborted).toBe(true)
    expect(request.signal.aborted).toBe(true)
    expect(barriers.size).toBe(0)
    expect(requests.size).toBe(0)
    expect(generations.get("cell")).toBe(5)
  })

  it("supersedes a validation-only cell so it cannot launch after teardown", () => {
    // Given a cell that is still validating and has no generation yet
    const validation = new AbortController()
    const barriers = new Map([["validating", new Set([validation])]])
    const generations = new Map<string, number>()

    // When the hook tears down
    abortCellRunsOnUnmount(barriers, new Map(), generations)

    // Then the validation aborts and the cell gains a newer generation
    expect(validation.signal.aborted).toBe(true)
    expect(generations.get("validating")).toBe(1)
  })
})

describe("launchStatement", () => {
  it("reports a statement aborted while queued as not launched", async () => {
    // Given the limiter is saturated by requests that never settle
    const holds = Array.from({ length: MAX_ACTIVE_STATEMENT_REQUESTS }, () => {
      let release: () => void = () => {}
      const promise = new Promise<void>((resolve) => {
        release = resolve
      })
      return { promise, release }
    })
    const occupied = holds.map((hold) =>
      statementRequestLimiter(() => hold.promise),
    )
    const execute = vi.fn<[], Promise<QueryExecResult>>()
    const ac = new AbortController()

    // When a queued statement's signal aborts before a slot frees up
    const launch = launchStatement(execute, ac.signal, "select 1")
    ac.abort()

    // Then it never executed, so it is not launched
    await expect(launch).resolves.toEqual({ launched: false })
    expect(execute).not.toHaveBeenCalled()
    holds.forEach((hold) => hold.release())
    await Promise.all(occupied)
  })

  it("keeps the unverifiable cancelled error for a statement aborted after launch", async () => {
    // Given a statement whose request rejects once its signal aborts
    const ac = new AbortController()
    const execute = vi.fn(
      () =>
        new Promise<QueryExecResult>((_, reject) => {
          ac.signal.addEventListener("abort", () =>
            reject(new Error("aborted")),
          )
        }),
    )

    // When the abort lands mid-flight
    const launch = launchStatement(execute, ac.signal, "select 1")
    await vi.waitFor(() => expect(execute).toHaveBeenCalled())
    ac.abort()

    // Then the outcome is launched, carrying the error that marks it unverified
    await expect(launch).resolves.toMatchObject({
      launched: true,
      exec: { type: "error", error: "Cancelled by user" },
    })
  })
})

describe("useCellExecution snapshots", () => {
  it("persists the run token of the frame a run landed", async () => {
    // Given a cell whose query returns rows
    vi.mocked(persistCellSnapshot).mockClear()
    const sql = "select 1 x"
    const cellsRef = {
      current: [{ id: "c1", position: 0, value: sql }] as NotebookCell[],
    }
    const executeSingle = vi.fn(() =>
      Promise.resolve<QueryExecResult>({
        type: "dql",
        query: sql,
        columns: [{ name: "x", type: "INT" }],
        dataset: [[1]],
        count: 1,
      }),
    )
    const updateCell = vi.fn(
      (cellId: string, updates: Partial<NotebookCell>) => {
        cellsRef.current = cellsRef.current.map((cell) =>
          cell.id === cellId ? { ...cell, ...updates } : cell,
        )
      },
    )
    let runCell!: ReturnType<typeof useCellExecution>["runCell"]
    const Harness = () => {
      runCell = useCellExecution({
        bufferId: 1,
        cellsRef,
        executorForRun: () => executeSingle,
        validateWithGlobals: vi.fn(),
        updateCellResult: vi.fn(),
        updateCell,
        updateCells: vi.fn(),
        setScriptSummary: vi.fn(),
        onSnapshotPersisted: vi.fn(),
      }).runCell
      return null
    }
    const { unmount } = render(createElement(Harness))

    // When the run lands
    await act(async () => {
      await runCell("c1")
    })

    // Then its snapshot carries the run token the grid keys its state on
    const result = cellsRef.current[0].result
    expect(typeof result?.timestamp).toBe("number")
    expect(persistCellSnapshot).toHaveBeenCalled()
    const snapshot = vi.mocked(persistCellSnapshot).mock.lastCall?.[0]
    expect(snapshot?.results).toBe(result?.results)
    expect(snapshot?.runToken).toBe(result?.timestamp)
    unmount()
  })
})

describe("per-result refresh telemetry", () => {
  it.each(["success", "error", "unverified", "cancelled"] as const)(
    "records %s for the owning notebook and cell",
    async (expected) => {
      vi.mocked(trackNotebookExecution).mockClear()
      const query = "select private_value from private_table"
      const cellsRef: { current: NotebookCell[] } = {
        current: [
          {
            id: "result-cell",
            position: 0,
            value: query,
            result: {
              activeResultIndex: 0,
              timestamp: 0,
              results: [{ type: "ddl", query }],
            },
          },
        ],
      }
      let finish!: (value: QueryExecResult) => void
      const executeSingle = vi.fn(
        () =>
          new Promise<QueryExecResult>((resolve) => {
            finish = resolve
          }),
      )
      const updateCell = (cellId: string, patch: Partial<NotebookCell>) => {
        cellsRef.current = cellsRef.current.map((cell) =>
          cell.id === cellId ? { ...cell, ...patch } : cell,
        )
      }
      let actions!: ReturnType<typeof useCellExecution>
      const Harness = () => {
        actions = useCellExecution({
          bufferId: 21,
          cellsRef,
          executorForRun: () => executeSingle,
          validateWithGlobals: vi.fn(),
          updateCell,
          updateCellResult: (cellId, index, result) => {
            const cell = cellsRef.current.find((cell) => cell.id === cellId)!
            const frame = cell.result!
            updateCell(cellId, {
              result: {
                ...frame,
                results: frame.results.map((old, i) =>
                  i === index ? result : old,
                ),
              },
            })
          },
          updateCells: vi.fn(),
          setScriptSummary: vi.fn(),
          onSnapshotPersisted: vi.fn(),
        })
        return null
      }
      const { unmount } = render(createElement(Harness))
      try {
        let promise!: Promise<{ committed: boolean; ok: boolean }>
        await act(async () => {
          promise = actions.reRunResultAt("result-cell", 0)
          await vi.waitFor(() => expect(executeSingle).toHaveBeenCalledOnce())
          if (expected === "cancelled") actions.cancelCell("result-cell")
          finish({
            type: expected === "success" ? "dql" : "error",
            query,
            dataset: [],
            columns: [],
            count: 0,
            ...(expected === "unverified" ? { requestNotSent: true } : {}),
            error: "private server details",
          })
          await promise
        })
        expect(trackNotebookExecution).toHaveBeenCalledTimes(1)
        expect(trackNotebookExecution).toHaveBeenCalledWith(
          expect.objectContaining({
            notebookId: 21,
            cellId: "result-cell",
            mode: "grid",
            trigger: "manual_refresh",
            outcome: expected,
          }),
        )
        expect(
          JSON.stringify(vi.mocked(trackNotebookExecution).mock.calls),
        ).not.toContain("private")
      } finally {
        unmount()
      }
    },
  )
})

describe("useCellExecution with a statement timeout", () => {
  it("sends the run's timeout and shows it on the running query", async () => {
    // Given a cell whose query is still running
    const sql = "select 1 x"
    const cellsRef = {
      current: [{ id: "c1", position: 0, value: sql }] as NotebookCell[],
    }
    const executeSingle = vi.fn(() => new Promise<QueryExecResult>(() => {}))
    const executorForRun = vi.fn(() => executeSingle)
    const updateCell = (cellId: string, updates: Partial<NotebookCell>) => {
      cellsRef.current = cellsRef.current.map((cell) =>
        cell.id === cellId ? { ...cell, ...updates } : cell,
      )
    }
    let runCell!: ReturnType<typeof useCellExecution>["runCell"]
    const Harness = () => {
      runCell = useCellExecution({
        bufferId: 1,
        cellsRef,
        executorForRun,
        validateWithGlobals: vi.fn(),
        updateCellResult: (cellId, index, result) => {
          cellsRef.current = setResultAt(
            cellsRef.current,
            cellId,
            index,
            result,
          )
        },
        updateCell,
        updateCells: vi.fn(),
        setScriptSummary: vi.fn(),
        onSnapshotPersisted: vi.fn(),
      }).runCell
      return null
    }
    const { unmount } = render(createElement(Harness))

    // When the user runs it with the editor's 30 minute default
    setDefaultQueryTimeoutMs(1_800_000)
    await act(async () => {
      void runCell("c1")
      await Promise.resolve()
    })
    setDefaultQueryTimeoutMs(undefined)

    // Then its statements are sent with that timeout, and the running query
    // shows it with its start time
    await vi.waitFor(() => expect(executeSingle).toHaveBeenCalled())
    expect(executorForRun).toHaveBeenCalledWith({
      statementTimeoutMs: 1_800_000,
    })
    const running = cellsRef.current[0].result?.results[0]
    expect(running).toMatchObject({
      type: "running",
      query: sql,
      statementTimeoutMs: 1_800_000,
    })
    expect(running?.type === "running" && typeof running.startedAt).toBe(
      "number",
    )
    unmount()
  })

  it("cancels a per-tab re-run that is still waiting for a request slot", async () => {
    // Given all request limiter slots are occupied and a cell has a settled result
    const sql = "select 1"
    const holds = Array.from({ length: MAX_ACTIVE_STATEMENT_REQUESTS }, () => {
      let release: () => void = () => {}
      const promise = new Promise<void>((resolve) => {
        release = resolve
      })
      return { promise, release }
    })
    const occupied = holds.map((hold) =>
      statementRequestLimiter(() => hold.promise),
    )
    const cellsRef: { current: NotebookCell[] } = {
      current: [
        {
          id: "c1",
          position: 0,
          value: sql,
          result: {
            activeResultIndex: 0,
            timestamp: 1,
            results: [
              {
                type: "dql",
                query: sql,
                columns: [{ name: "x", type: "INT" }],
                dataset: [[1]],
                count: 1,
              },
            ],
          },
        },
      ],
    }
    const executeSingle = vi.fn<[], Promise<QueryExecResult>>()
    let actions!: ReturnType<typeof useCellExecution>
    const Harness = () => {
      actions = useCellExecution({
        bufferId: 1,
        cellsRef,
        executorForRun: () => executeSingle,
        validateWithGlobals: vi.fn(),
        updateCellResult: (cellId, index, result) => {
          cellsRef.current = setResultAt(
            cellsRef.current,
            cellId,
            index,
            result,
          )
        },
        updateCell: (cellId, updates) => {
          cellsRef.current = cellsRef.current.map((cell) =>
            cell.id === cellId ? { ...cell, ...updates } : cell,
          )
        },
        updateCells: vi.fn(),
        setScriptSummary: vi.fn(),
        onSnapshotPersisted: vi.fn(),
      })
      return null
    }
    const { unmount } = render(createElement(Harness))
    try {
      // When the user starts a per-tab re-run and stops it while queued
      let rerun!: Promise<{ committed: boolean; ok: boolean }>
      act(() => {
        rerun = actions.reRunResultAt("c1", 0)
      })
      expect(cellsRef.current[0].result?.results[0]).toEqual({
        type: "queued",
        query: sql,
        waitingForSlot: true,
      })
      expect(executeSingle).not.toHaveBeenCalled()

      act(() => {
        actions.cancelQuery("c1", 0)
      })
      holds.forEach((hold) => hold.release())
      await Promise.all(occupied)
      const outcome = await rerun

      // Then the slot settles as cancelled by user and the query never executes
      expect(outcome).toEqual({ committed: false, ok: false })
      expect(cellsRef.current[0].result?.results[0]).toMatchObject({
        type: "cancelled",
        query: sql,
        reason: "user",
      })
      expect(executeSingle).not.toHaveBeenCalled()
    } finally {
      holds.forEach((hold) => hold.release())
      await Promise.all(occupied)
      unmount()
    }
  })
})
