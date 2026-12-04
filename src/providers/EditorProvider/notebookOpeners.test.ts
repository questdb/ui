import { beforeEach, describe, expect, it, vi } from "vitest"
import * as notebookControllers from "../../utils/notebooks/notebookController"
import type {
  NotebookController,
  RunCellSummary,
} from "../../utils/notebooks/notebookController"
import { NotebookToolError } from "../../utils/notebooks/notebookToolError"
import {
  CELL_CHANGED_BEFORE_RUN_NOTE,
  CELL_CHANGED_MID_RUN_NOTE,
  MOUNTED_MID_RUN_NOTE,
  RESULT_NOT_SAVED_RUN_NOTE,
  STORAGE_FULL_RUN_NOTE,
  UNVERIFIED_RUN_NOTE,
  USER_CHANGED_MID_RUN_NOTE,
} from "../../scenes/Editor/Notebook/notebookUtils"
import {
  cancelledBeforeLaunchSummary,
  CELL_DELETED_MID_RUN_NOTE,
  midRunCancellationNote,
  NOTEBOOK_ARCHIVED_MID_RUN_NOTE,
  NOTEBOOK_DELETED_MID_RUN_NOTE,
  RESULT_CLEARED_MID_RUN_NOTE,
  SUPERSEDED_RUN_NOTE,
  type RunCancellation,
} from "../../scenes/Editor/Notebook/runCancellation"
import { runCellsAutomatically } from "./notebookOpeners"

const toastError = vi.hoisted(() => vi.fn())
vi.mock("../../components/Toast", () => ({
  toast: { error: toastError, success: vi.fn(), info: vi.fn() },
}))

const ran = (): RunCellSummary => ({
  success: true,
  queryCount: 1,
  results: ["OK"],
})
const openedMidRun = (): RunCellSummary => ({
  success: false,
  queryCount: 0,
  results: [],
  interruption: "mounted",
})
const denied = (): RunCellSummary => ({
  success: false,
  queryCount: 0,
  results: [],
  denied: "could not classify SQL",
})
const skipped = (): RunCellSummary => ({
  success: false,
  queryCount: 0,
  results: [],
  skipped: "AUTO_RUN_SKIPPED: this cell contains a 'CREATE TABLE' statement",
})
// The background run finished after the user opened the notebook, so its
// result was not recorded.
const droppedByMount = (): RunCellSummary => ({
  success: true,
  queryCount: 1,
  results: ["success"],
  unverified: true,
  interruption: "mounted",
  note: MOUNTED_MID_RUN_NOTE,
})
const superseded = (): RunCellSummary => ({
  success: true,
  queryCount: 1,
  results: ["success"],
  unverified: true,
  cancelled: "superseded",
  note: SUPERSEDED_RUN_NOTE,
})
// A recorded run whose request ended without a confirmation.
const unconfirmed = (): RunCellSummary => ({
  success: false,
  queryCount: 1,
  results: ["ERROR: interrupted"],
  unverified: true,
  note: UNVERIFIED_RUN_NOTE,
})
// A run that did not record its result, as both controllers report it: with
// the typed reason and the note they give for it.
const unrecorded = (
  note: string,
  reason: Pick<RunCellSummary, "interruption" | "cancelled" | "storageFull">,
): RunCellSummary => ({
  success: false,
  queryCount: 0,
  results: [],
  unverified: true,
  ...reason,
  note,
})
// The live controller's report of a run cancelled after its SQL was sent.
const cancelledMidRun = (reason: RunCancellation): RunCellSummary => ({
  success: false,
  queryCount: 0,
  results: [],
  unverified: true,
  cancelled: reason,
  note: midRunCancellationNote(reason),
})
const ONE_CELL_NOT_RUN =
  "1 cell could not be run automatically. Run it from the notebook."

// How a cell's automatic run should end: "settled" when the cell holds a
// result or something else took it over, "retry" when it is run once more,
// "notRun" when the user is told it did not run.
type AutoRunOutcome = "settled" | "retry" | "notRun"

// Every reason a run is cancelled for. A run ends the same whether it was
// cancelled before its SQL was sent or while it ran.
const CANCELLED_RUN_OUTCOMES = {
  // A newer run of the cell fills it.
  superseded: "settled",
  // The cell became a chart, which draws itself.
  mode_changed: "settled",
  // Nothing is left to fill.
  cell_deleted: "settled",
  notebook_archived: "settled",
  notebook_deleted: "settled",
  // The user left the notebook, or an agent switched to another tab: the
  // cell runs once more, in the background.
  notebook_left: "retry",
  agent_switched: "retry",
  // A script the user started owns the cell and runs it.
  script_running: "settled",
  // The cell's result was discarded while it ran.
  result_cleared: "notRun",
  // The cell's Stop button, which must not be overridden, or the end of the
  // session.
  cancelled: "notRun",
} satisfies Record<RunCancellation, AutoRunOutcome>

// Every way the live and background controllers end a cell's run.
const RUN_OUTCOMES: Array<{
  run: string
  summary: RunCellSummary
  expected: AutoRunOutcome
}> = [
  { run: "a recorded run", summary: ran(), expected: "settled" },
  {
    run: "a recorded run whose request was not confirmed",
    summary: unconfirmed(),
    expected: "settled",
  },
  {
    run: "a recorded run whose rows could not be saved",
    summary: { ...ran(), note: RESULT_NOT_SAVED_RUN_NOTE },
    expected: "settled",
  },
  {
    run: "a cell with no SQL to run",
    summary: { success: false, queryCount: 0, results: [] },
    expected: "settled",
  },
  { run: "a run the gate refuses", summary: denied(), expected: "notRun" },
  { run: "a write the gate skips", summary: skipped(), expected: "notRun" },
  {
    run: "a background run the user opened the notebook during",
    summary: unrecorded(MOUNTED_MID_RUN_NOTE, { interruption: "mounted" }),
    expected: "retry",
  },
  {
    run: "a background run the user changed the notebook during",
    summary: unrecorded(USER_CHANGED_MID_RUN_NOTE, {
      interruption: "user_changed",
    }),
    expected: "retry",
  },
  {
    run: "a run whose SQL changed while it ran",
    summary: unrecorded(CELL_CHANGED_MID_RUN_NOTE, {
      interruption: "cell_changed",
    }),
    expected: "notRun",
  },
  {
    run: "a run whose SQL changed before it started",
    summary: unrecorded(CELL_CHANGED_BEFORE_RUN_NOTE, {
      interruption: "cell_changed",
    }),
    expected: "notRun",
  },
  {
    run: "a run full storage could not record",
    summary: unrecorded(STORAGE_FULL_RUN_NOTE, { storageFull: true }),
    expected: "notRun",
  },
  {
    run: "a run whose result was cleared while it ran",
    summary: unrecorded(RESULT_CLEARED_MID_RUN_NOTE, {
      cancelled: "result_cleared",
    }),
    expected: "notRun",
  },
  {
    run: "a run a newer run of the cell replaced",
    summary: unrecorded(SUPERSEDED_RUN_NOTE, { cancelled: "superseded" }),
    expected: "settled",
  },
  {
    run: "a run of a cell deleted while it ran",
    summary: unrecorded(CELL_DELETED_MID_RUN_NOTE, {
      cancelled: "cell_deleted",
    }),
    expected: "settled",
  },
  {
    run: "a run of a notebook deleted while it ran",
    summary: unrecorded(NOTEBOOK_DELETED_MID_RUN_NOTE, {
      cancelled: "notebook_deleted",
    }),
    expected: "settled",
  },
  {
    run: "a run of a notebook closed while it ran",
    summary: unrecorded(NOTEBOOK_ARCHIVED_MID_RUN_NOTE, {
      cancelled: "notebook_archived",
    }),
    expected: "settled",
  },
  ...(
    Object.entries(CANCELLED_RUN_OUTCOMES) as Array<
      [RunCancellation, AutoRunOutcome]
    >
  ).flatMap(([reason, expected]) => [
    {
      run: `a run cancelled (${reason}) before it started`,
      summary: cancelledBeforeLaunchSummary(reason),
      expected,
    },
    {
      run: `a run cancelled (${reason}) while it ran`,
      summary: cancelledMidRun(reason),
      expected,
    },
  ]),
]

// Each cell's run outcome, by cell id.
const bindNotebook = (
  outcomes: Record<string, () => Promise<RunCellSummary>>,
) => {
  const runCell = vi.fn((cellId: string) => outcomes[cellId]())
  vi.spyOn(notebookControllers, "withBoundNotebook").mockImplementation(
    (bufferId, run) =>
      run({ bufferId, kind: "live", runCell } as unknown as NotebookController),
  )
  return runCell
}

describe("runCellsAutomatically", () => {
  beforeEach(() => {
    toastError.mockReset()
    vi.spyOn(console, "error").mockImplementation(() => undefined)
  })

  it("runs every cell through the auto-run gate", async () => {
    // Given two cells that run
    const runCell = bindNotebook({
      a: () => Promise.resolve(ran()),
      b: () => Promise.resolve(ran()),
    })

    // When they are run automatically
    await runCellsAutomatically(1, ["a", "b"])

    // Then both ran gated, as user runs, and nothing is reported
    expect(runCell).toHaveBeenCalledWith("a", undefined, undefined, {
      kind: "autoRun",
      initiator: "user",
    })
    expect(runCell).toHaveBeenCalledWith("b", undefined, undefined, {
      kind: "autoRun",
      initiator: "user",
    })
    expect(toastError).not.toHaveBeenCalled()
  })

  it("runs a cell again in the notebook opened while it ran", async () => {
    // Given a cell whose background run the user interrupts by opening the
    // notebook, and which then runs in the open notebook
    const outcomes = [openedMidRun(), ran()]
    const runCell = bindNotebook({
      a: () => Promise.resolve(outcomes.shift() ?? ran()),
    })

    // When the cell is run automatically
    await runCellsAutomatically(1, ["a"])

    // Then it runs a second time, and nothing is reported
    expect(runCell).toHaveBeenCalledTimes(2)
    expect(toastError).not.toHaveBeenCalled()
  })

  it("starts every cell's run before any of them ends", async () => {
    // Given two cells whose runs the server holds
    const finish: Array<(summary: RunCellSummary) => void> = []
    const held = () =>
      new Promise<RunCellSummary>((resolve) => {
        finish.push(resolve)
      })
    const runCell = bindNotebook({ a: held, b: held })

    // When they are run automatically
    const running = runCellsAutomatically(1, ["a", "b"])

    // Then both are running at once, and the run ends once both do, with
    // nothing reported
    await vi.waitFor(() => expect(runCell).toHaveBeenCalledTimes(2))
    finish.forEach((resolve) => resolve(ran()))
    await running
    expect(toastError).not.toHaveBeenCalled()
  })

  it("keeps going after a failed or refused cell and reports how many did not run", async () => {
    // Given a cell that fails and a cell the gate refuses before a good one
    const runCell = bindNotebook({
      a: () => Promise.reject(new Error("network")),
      b: () => Promise.resolve(denied()),
      c: () => Promise.resolve(ran()),
    })

    // When they are run automatically
    await runCellsAutomatically(1, ["a", "b", "c"])

    // Then the last cell still ran, and the user is told about the other two
    expect(runCell).toHaveBeenCalledTimes(3)
    expect(toastError).toHaveBeenCalledWith(
      "2 cells could not be run automatically. Run them from the notebook.",
    )
  })

  it.each([
    {
      outcome: "a write cell the auto-run gate skips",
      runs: [skipped],
      reported: [ONE_CELL_NOT_RUN],
    },
    {
      outcome: "a cell whose run the gate refuses",
      runs: [denied],
      reported: [ONE_CELL_NOT_RUN],
    },
    {
      outcome: "a cell whose run lost its result to the notebook opening",
      runs: [droppedByMount, ran],
      reported: [],
    },
    {
      outcome: "a cell that loses its result to the notebook opening twice",
      runs: [droppedByMount, droppedByMount],
      reported: [ONE_CELL_NOT_RUN],
    },
    {
      outcome: "a cell whose second run the gate skips",
      runs: [droppedByMount, skipped],
      reported: [ONE_CELL_NOT_RUN],
    },
    {
      outcome: "a cell whose second run fails",
      runs: [droppedByMount, () => Promise.reject(new Error("network"))],
      reported: [ONE_CELL_NOT_RUN],
    },
    {
      outcome: "a cell whose run the user left the notebook during",
      runs: [() => cancelledMidRun("notebook_left"), ran],
      reported: [],
    },
    {
      outcome: "a cell whose run the user left the notebook before it started",
      runs: [() => cancelledBeforeLaunchSummary("notebook_left"), ran],
      reported: [],
    },
    {
      outcome: "a cell closed with its notebook before its second run",
      runs: [
        droppedByMount,
        () => Promise.reject(new NotebookToolError("archived", "closed")),
      ],
      reported: [],
    },
    {
      outcome: "a cell whose run a newer run of it superseded",
      runs: [superseded],
      reported: [],
    },
    {
      outcome: "a cell whose recorded run was not confirmed",
      runs: [unconfirmed],
      reported: [],
    },
  ])("handles $outcome", async ({ runs, reported }) => {
    // Given a cell whose runs end with these outcomes, in order
    const pendingRuns: Array<() => RunCellSummary | Promise<RunCellSummary>> = [
      ...runs,
    ]
    const runCell = bindNotebook({
      a: async () => {
        const next = pendingRuns.shift()
        if (!next) throw new Error("ran more often than expected")
        return next()
      },
    })

    // When the cell is run automatically
    await runCellsAutomatically(1, ["a"])

    // Then it ran once per outcome, gated each time, and the user is told
    // only about a cell left without a run
    expect(runCell.mock.calls).toEqual(
      runs.map(() => [
        "a",
        undefined,
        undefined,
        { kind: "autoRun", initiator: "user" },
      ]),
    )
    expect(toastError.mock.calls).toEqual(reported.map((message) => [message]))
  })

  it.each(RUN_OUTCOMES)(
    "ends $run as $expected",
    async ({ summary, expected }) => {
      // Given a cell whose every automatic run ends this way
      const runCell = bindNotebook({ a: () => Promise.resolve(summary) })

      // When it is run automatically
      await runCellsAutomatically(1, ["a"])

      // Then a cell whose result the user's moves dropped is run once more,
      // and a cell left without a result is reported
      expect(runCell).toHaveBeenCalledTimes(expected === "retry" ? 2 : 1)
      expect(toastError.mock.calls).toEqual(
        expected === "settled" ? [] : [[ONE_CELL_NOT_RUN]],
      )
    },
  )

  it("skips a cell deleted meanwhile without reporting it", async () => {
    // Given a cell the user deleted while an earlier one ran
    const runCell = bindNotebook({
      a: () => Promise.reject(new NotebookToolError("unknown_cell", "gone")),
      b: () => Promise.resolve(ran()),
    })

    // When the cells are run automatically
    await runCellsAutomatically(1, ["a", "b"])

    // Then the next cell runs and nothing is reported
    expect(runCell).toHaveBeenCalledTimes(2)
    expect(toastError).not.toHaveBeenCalled()
  })

  it("reports nothing when the notebook is closed meanwhile", async () => {
    // Given a notebook closed while its cells run
    const runCell = bindNotebook({
      a: () => Promise.reject(new NotebookToolError("archived", "closed")),
      b: () => Promise.reject(new NotebookToolError("deleted", "gone")),
    })

    // When the cells are run automatically
    await runCellsAutomatically(1, ["a", "b"])

    // Then the closed cell is not run again, and nothing is reported. The
    // cells run in parallel (the user's reconciliation decision), so the
    // second one had started before the first one found its notebook closed.
    expect(runCell.mock.calls.map(([cellId]) => cellId)).toEqual(["a", "b"])
    expect(toastError).not.toHaveBeenCalled()
  })
})
