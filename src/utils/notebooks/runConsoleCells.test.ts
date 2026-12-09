import { beforeEach, describe, expect, it, vi } from "vitest"
import * as notebookControllers from "./notebookController"
import type { NotebookController, RunCellSummary } from "./notebookController"
import {
  NOTEBOOK_TOOL_ERROR_CODES,
  NotebookToolError,
  type NotebookToolErrorCode,
} from "./notebookToolError"
import type { CellRunOutcome } from "./runCellsAfterApply"
import type { RunCancellation } from "../../scenes/Editor/Notebook/runCancellation"
import {
  consoleRunVerdict,
  runConsoleCells,
  type ConsoleRunVerdict,
} from "./runConsoleCells"

// The verdicts below come from the user's decisions (settled.md,
// "Reconciliation decisions"): retry an interruption by a mount (the user's
// opening, or the agent's own activation, "like mounted") or a user
// change, and a cancellation by leaving the notebook or an agent's tab
// switch; leave as not run a cell-changed interruption, a denial, a skip and
// a plain cancel (Stop, session end); settle a result, a supersession, and a
// removed notebook or cell. Earlier cycle decisions (d031acba) settle a cell
// a chart took over and leave as not run a cleared result or a result full
// storage could not record.

const USER_AUTO_RUN = { kind: "autoRun", initiator: "user" }

const recorded = (fields: Partial<RunCellSummary> = {}): RunCellSummary => ({
  success: true,
  queryCount: 1,
  results: ["success"],
  ...fields,
})
const unrecorded = (fields: Partial<RunCellSummary>): RunCellSummary => ({
  success: false,
  queryCount: 1,
  results: ["success"],
  unverified: true,
  note: "Run completed, but the result was not recorded.",
  ...fields,
})
const ran = (cellId: string, summary: RunCellSummary): CellRunOutcome => ({
  cellId,
  summary,
})
const failed = (cellId: string, error: unknown): CellRunOutcome => ({
  cellId,
  error,
})

// Each field of a run's summary, by its part in the verdict: a typed reason
// the verdict reads, or the run's payload, which never changes it. A new
// field fails to compile here until it is classified.
const SUMMARY_FIELDS = {
  success: "payload",
  queryCount: "payload",
  results: "payload",
  unverified: "payload",
  note: "payload",
  deniedCode: "payload",
  cancelled: "reason",
  denied: "reason",
  skipped: "reason",
  interruption: "reason",
  storageFull: "reason",
} satisfies Record<keyof RunCellSummary, "reason" | "payload">

// Every cancellation cause. A run ends the same whether it was cancelled
// before its SQL was sent or while it ran. A new cause fails to compile here
// until it has a verdict.
const CANCELLED_VERDICTS = {
  superseded: "settled",
  mode_changed: "settled",
  cell_deleted: "settled",
  notebook_archived: "settled",
  notebook_deleted: "settled",
  notebook_left: "retry",
  agent_switched: "retry",
  // The user's script owns the cell, as a newer run would.
  script_running: "settled",
  result_cleared: "notRun",
  cancelled: "notRun",
} satisfies Record<RunCancellation, ConsoleRunVerdict>

const INTERRUPTION_VERDICTS = {
  mounted: "retry",
  agent_opened: "retry",
  user_changed: "retry",
  cell_changed: "notRun",
} satisfies Record<
  NonNullable<RunCellSummary["interruption"]>,
  ConsoleRunVerdict
>

// A notebook or a cell that is gone leaves nothing to fill; any other
// failure leaves the cell without a result.
const ERROR_VERDICTS = Object.fromEntries(
  NOTEBOOK_TOOL_ERROR_CODES.map((code) => [
    code,
    code === "archived" || code === "deleted" || code === "unknown_cell"
      ? "settled"
      : "notRun",
  ]),
) as Record<NotebookToolErrorCode, ConsoleRunVerdict>

// Every typed state a cell's run can end in.
const STATES: Array<{
  state: string
  outcome: CellRunOutcome
  expected: ConsoleRunVerdict
  reason?: keyof typeof SUMMARY_FIELDS
}> = [
  {
    state: "a recorded run",
    outcome: ran("a", recorded()),
    expected: "settled",
  },
  {
    state: "a recorded run whose request was not confirmed",
    outcome: ran(
      "a",
      recorded({
        success: false,
        results: ["ERROR: interrupted"],
        unverified: true,
        note: "Run outcome unverified",
      }),
    ),
    expected: "settled",
  },
  {
    state: "a recorded run whose rows could not be saved",
    outcome: ran("a", recorded({ note: "rows not saved" })),
    expected: "settled",
  },
  {
    state: "a cell with nothing to run, or left to its run in flight",
    outcome: ran("a", { success: false, queryCount: 0, results: [] }),
    expected: "settled",
  },
  ...(["permission", "classify_failed"] as const).map((deniedCode) => ({
    state: `a run the gate denies (${deniedCode})`,
    outcome: ran("a", {
      success: false,
      queryCount: 0,
      results: [],
      denied: "PERMISSION_DENIED",
      deniedCode,
    }),
    expected: "notRun" as const,
    reason: "denied" as const,
  })),
  {
    state: "a write the gate skips",
    outcome: ran("a", {
      success: false,
      queryCount: 0,
      results: [],
      skipped: "AUTO_RUN_SKIPPED",
    }),
    expected: "notRun",
    reason: "skipped",
  },
  {
    state: "a run full storage could not record",
    outcome: ran("a", unrecorded({ storageFull: true })),
    expected: "notRun",
    reason: "storageFull",
  },
  ...Object.entries(INTERRUPTION_VERDICTS).map(([interruption, expected]) => ({
    state: `a run interrupted (${interruption})`,
    outcome: ran(
      "a",
      unrecorded({
        interruption: interruption as keyof typeof INTERRUPTION_VERDICTS,
      }),
    ),
    expected,
    reason: "interruption" as const,
  })),
  ...Object.entries(CANCELLED_VERDICTS).flatMap(([cause, expected]) => [
    {
      state: `a run cancelled (${cause}) before it started`,
      outcome: ran("a", {
        success: false,
        queryCount: 0,
        results: [],
        cancelled: cause as RunCancellation,
        note: "Run NOT started",
      }),
      expected,
      reason: "cancelled" as const,
    },
    {
      state: `a run cancelled (${cause}) while it ran`,
      outcome: ran("a", unrecorded({ cancelled: cause as RunCancellation })),
      expected,
      reason: "cancelled" as const,
    },
  ]),
  ...Object.entries(ERROR_VERDICTS).map(([code, expected]) => ({
    state: `a run that throws ${code}`,
    outcome: failed(
      "a",
      new NotebookToolError(code as NotebookToolErrorCode, code),
    ),
    expected,
  })),
  {
    state: "a run that fails with an unexpected error",
    outcome: failed("a", new Error("network")),
    expected: "notRun",
  },
]

describe("consoleRunVerdict", () => {
  it.each(STATES)("ends $state as $expected", ({ outcome, expected }) => {
    // Given a cell's run ending in this state
    // When the console classifies it
    const verdict = consoleRunVerdict(outcome)

    // Then the verdict is the user's decision for that state
    expect(verdict).toBe(expected)
  })

  it("has a state for every typed reason of a run's summary", () => {
    // Given the summary fields the verdict reads
    const reasons = Object.entries(SUMMARY_FIELDS)
      .filter(([, role]) => role === "reason")
      .map(([field]) => field)

    // When the states above are listed by the reason they carry
    const covered = new Set(STATES.map(({ reason }) => reason))

    // Then every reason has a state
    expect(reasons.filter((field) => !covered.has(field as never))).toEqual([])
  })

  it.each(STATES.filter(({ reason }) => reason !== undefined))(
    "keeps $state $expected whatever its payload says",
    ({ outcome, expected }) => {
      // Given the state, with a payload that reads as a good result
      if (!("summary" in outcome)) throw new Error("not a summary")
      const withPayload = ran("a", {
        ...outcome.summary,
        success: true,
        queryCount: 3,
        results: ["success", "success", "success"],
        unverified: false,
        note: undefined,
      })

      // When the console classifies it
      // Then only the typed reason decides
      expect(consoleRunVerdict(withPayload)).toBe(expected)
    },
  )
})

// Each cell's runs, by cell id, consumed in order.
const bindNotebook = (
  runs: Record<string, Array<() => Promise<RunCellSummary>>>,
) => {
  const runCell = vi.fn((cellId: string) => {
    const next = runs[cellId]?.shift()
    if (!next) throw new Error(`${cellId} ran more often than expected`)
    return next()
  })
  vi.spyOn(notebookControllers, "withBoundNotebook").mockImplementation(
    (bufferId, run) =>
      run({ bufferId, kind: "live", runCell } as unknown as NotebookController),
  )
  return runCell
}

const held = () => {
  let resolve!: (summary: RunCellSummary) => void
  const promise = new Promise<RunCellSummary>((res) => {
    resolve = res
  })
  return { run: () => promise, resolve }
}

describe("runConsoleCells", () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it("starts every cell's run before any of them ends, through the user's auto-run gate", async () => {
    // Given three cells whose runs the server holds
    const [a, b, c] = [held(), held(), held()]
    const runCell = bindNotebook({ a: [a.run], b: [b.run], c: [c.run] })

    // When the console runs them
    const running = runConsoleCells(1, ["a", "b", "c"])
    await vi.waitFor(() => expect(runCell).toHaveBeenCalledTimes(3))

    // Then all three were started at once, each gated as a console run of the
    // cell's own SQL, and the run ends when they do
    expect(runCell.mock.calls).toEqual(
      ["a", "b", "c"].map((cellId) => [
        cellId,
        undefined,
        undefined,
        USER_AUTO_RUN,
      ]),
    )
    c.resolve(recorded())
    b.resolve(recorded())
    a.resolve(recorded())
    await expect(running).resolves.toEqual(
      ["a", "b", "c"].map((cellId) => ran(cellId, recorded())),
    )
  })

  it("runs once more only the cells whose result was dropped, and returns each cell's final outcome", async () => {
    // Given a cell whose result the notebook's opening dropped, a cell the
    // user left mid-run, a recorded cell and a skipped write
    const mounted = unrecorded({ interruption: "mounted" })
    const left = unrecorded({ cancelled: "notebook_left" })
    const skipped: RunCellSummary = {
      success: false,
      queryCount: 0,
      results: [],
      skipped: "AUTO_RUN_SKIPPED",
    }
    const runCell = bindNotebook({
      a: [() => Promise.resolve(mounted), () => Promise.resolve(recorded())],
      b: [() => Promise.resolve(left), () => Promise.resolve(recorded())],
      c: [() => Promise.resolve(recorded())],
      d: [() => Promise.resolve(skipped)],
    })

    // When the console runs them
    const outcomes = await runConsoleCells(1, ["a", "b", "c", "d"])

    // Then only the two dropped cells ran again, and each cell ends with its
    // last run, in the order asked
    expect(runCell.mock.calls.map(([cellId]) => cellId)).toEqual([
      "a",
      "b",
      "c",
      "d",
      "a",
      "b",
    ])
    expect(outcomes).toEqual([
      ran("a", recorded()),
      ran("b", recorded()),
      ran("c", recorded()),
      ran("d", skipped),
    ])
  })

  it("runs a cell at most twice", async () => {
    // Given a cell whose result is dropped on every run
    const mounted = unrecorded({ interruption: "mounted" })
    const runCell = bindNotebook({
      a: [() => Promise.resolve(mounted), () => Promise.resolve(mounted)],
    })

    // When the console runs it
    const outcomes = await runConsoleCells(1, ["a"])

    // Then it ran twice, and ends with the second drop
    expect(runCell).toHaveBeenCalledTimes(2)
    expect(outcomes).toEqual([ran("a", mounted)])
  })

  it("returns a cell's failure as its outcome without stopping the others", async () => {
    // Given a cell whose notebook was closed and a cell that runs
    const closed = new NotebookToolError("archived", "closed")
    bindNotebook({
      a: [() => Promise.reject(closed)],
      b: [() => Promise.resolve(recorded())],
    })

    // When the console runs them
    const outcomes = await runConsoleCells(1, ["a", "b"])

    // Then each keeps its own outcome
    expect(outcomes).toEqual([failed("a", closed), ran("b", recorded())])
  })
})
