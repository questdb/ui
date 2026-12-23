import { describe, expect, it, vi } from "vitest"
import type { QueryKey } from "../../../store/Query/types"
import { QueryExecutionManager } from "../../../utils/questdb/queryExecutionManager"
import type { RunCellGate } from "../../../utils/tools/permissions"
import { requestCellRun } from "./requestCellRun"

const SCOPE_KEY = "notebook:1:c1"
const RUNNING_KEY = "notebook:1:c1@run-1" as QueryKey
const NEW_KEY = "notebook:1:c1@run-2" as QueryKey

// How a new run of a cell starts while the cell's run is in flight.
const WHILE_RUNNING = {
  // The user is asked before the cell's run is cancelled.
  asks: {
    dialogOpen: true,
    runningAbortedWith: [],
    started: false,
    dismissed: false,
  },
  // The cell is left to its run, and the user is asked nothing.
  leaves: {
    dialogOpen: false,
    runningAbortedWith: [],
    started: false,
    dismissed: true,
  },
  // The cell's run is cancelled as superseded, and the new one starts.
  replaces: {
    dialogOpen: false,
    runningAbortedWith: [["superseded"]],
    started: true,
    dismissed: false,
  },
}

// Every kind of cell run.
const RUN_KINDS: Array<{
  run: string
  signal?: AbortSignal
  gate?: RunCellGate
  whileRunning: keyof typeof WHILE_RUNNING
}> = [
  { run: "the user's run", whileRunning: "asks" },
  {
    run: "the console's automatic run",
    gate: { kind: "autoRun", initiator: "user" },
    whileRunning: "leaves",
  },
  {
    // A monitoring dashboard's first run, or a script's parallel run of a
    // shared link's reads: the console's own runs that stop with a signal.
    run: "the console's automatic run with a signal",
    signal: new AbortController().signal,
    gate: { kind: "autoRun", initiator: "user" },
    whileRunning: "leaves",
  },
  {
    run: "the agent's automatic run",
    signal: new AbortController().signal,
    gate: { kind: "autoRun" },
    whileRunning: "replaces",
  },
  {
    run: "the agent's run",
    signal: new AbortController().signal,
    gate: {
      kind: "explicit",
      permissions: { grantSchemaAccess: true, read: true, write: true },
    },
    whileRunning: "replaces",
  },
]

// Hands a new run of the cell to the manager; the run records what happens
// to it.
const requestNewRun = (
  questExecution: QueryExecutionManager,
  { signal, gate }: { signal?: AbortSignal; gate?: RunCellGate },
) => {
  const execute = vi.fn()
  const onDismiss = vi.fn()
  requestCellRun(
    questExecution,
    {
      abort: vi.fn(),
      bufferId: 1,
      execute,
      onDismiss,
      queryKey: NEW_KEY,
      scopeKey: SCOPE_KEY,
    },
    signal,
    gate,
  )
  return { execute, onDismiss }
}

describe("requestCellRun", () => {
  it.each(RUN_KINDS)("starts $run at once on an idle cell", (kind) => {
    // Given a cell with no run in flight
    const questExecution = new QueryExecutionManager()

    // When a run of it is requested
    const { execute } = requestNewRun(questExecution, kind)

    // Then it starts without asking the user
    expect(execute).toHaveBeenCalledOnce()
    expect(questExecution.getActive(SCOPE_KEY)?.queryKey).toBe(NEW_KEY)
    expect(questExecution.isDialogOpen()).toBe(false)
  })

  it.each(RUN_KINDS)(
    "handles $run of a cell whose run is in flight: $whileRunning",
    (kind) => {
      // Given a cell whose run is in flight
      const questExecution = new QueryExecutionManager()
      const abortRunning = vi.fn()
      questExecution.requestExecution({
        abort: abortRunning,
        bufferId: 1,
        execute: vi.fn(),
        queryKey: RUNNING_KEY,
        scopeKey: SCOPE_KEY,
      })

      // When another run of it is requested
      const { execute, onDismiss } = requestNewRun(questExecution, kind)

      // Then the user is asked, the cell is left to its run, or the new run
      // replaces it, by the kind of run
      expect({
        dialogOpen: questExecution.isDialogOpen(),
        runningAbortedWith: abortRunning.mock.calls,
        started: execute.mock.calls.length === 1,
        dismissed: onDismiss.mock.calls.length === 1,
      }).toEqual(WHILE_RUNNING[kind.whileRunning])
    },
  )

  it.each([
    ...RUN_KINDS.filter(({ whileRunning }) => whileRunning === "leaves"),
    { run: "an already cancelled request", signal: AbortSignal.abort() },
  ])(
    "leaves a cell whose user's run waits for the user's answer to $run",
    (kind) => {
      // Given a cell whose run is in flight, and the user's new run of it
      // waiting for the user to confirm the cancel
      const questExecution = new QueryExecutionManager()
      const abortRunning = vi.fn()
      questExecution.requestExecution({
        abort: abortRunning,
        bufferId: 1,
        execute: vi.fn(),
        queryKey: RUNNING_KEY,
        scopeKey: SCOPE_KEY,
      })
      const usersRun = requestNewRun(questExecution, {})

      // When another request arrives
      const { execute, onDismiss } = requestNewRun(questExecution, kind)

      // Then the request is dropped, and the run in flight and the
      // user's question are left as they were
      expect(onDismiss).toHaveBeenCalledOnce()
      expect(execute).not.toHaveBeenCalled()
      expect(abortRunning).not.toHaveBeenCalled()
      expect(usersRun.onDismiss).not.toHaveBeenCalled()
      expect(questExecution.isDialogOpen()).toBe(true)
      expect(questExecution.getPending(SCOPE_KEY)?.queryKey).toBe(NEW_KEY)
    },
  )
})
