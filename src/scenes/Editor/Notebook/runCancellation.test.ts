import { describe, expect, it } from "vitest"
import {
  SUPERSEDED_RUN_NOTE,
  cancelledBeforeRunNote,
  midRunCancellationNote,
  runCancelReasonOf,
  runCancellationOf,
  type RunCancellation,
} from "./runCancellation"

describe("runCancelReasonOf", () => {
  it("accepts a reason a transition named", () => {
    // Given abort reasons a transition passed to the run's controller
    const reasons = ["superseded", "cell_deleted"]

    // When each one is read back
    const read = reasons.map(runCancelReasonOf)

    // Then each comes back as the named reason
    expect(read).toEqual(reasons)
  })

  it("rejects a foreign string and a non-string abort reason", () => {
    // Given reasons no transition names: a user string, an Error, and none
    const foreign = ["user", new Error("aborted"), undefined]

    // When each one is read back
    const read = foreign.map(runCancelReasonOf)

    // Then none is a run cancel reason
    expect(read).toEqual([undefined, undefined, undefined])
  })
})

describe("runCancellationOf", () => {
  it("reads the named reason off the aborted signal", () => {
    // Given a run aborted because a newer run started
    const controller = new AbortController()
    controller.abort("superseded")

    // When the shell reports the cancellation
    const cancellation = runCancellationOf(controller.signal)

    // Then the agent gets the superseded note, not the generic one
    expect(cancellation).toBe("superseded")
    expect(midRunCancellationNote(cancellation)).toBe(SUPERSEDED_RUN_NOTE)
  })

  it("falls back to a plain cancellation for an abort without a known reason", () => {
    // Given a signal aborted with the DOM default reason
    const controller = new AbortController()
    controller.abort()

    // When the shell reports the cancellation
    const cancellation = runCancellationOf(controller.signal)

    // Then it is a plain cancellation
    expect(cancellation).toBe("cancelled")
  })
})

describe("the notes of a cancelled run", () => {
  // Each cause in the agent's words, and what the agent can do next about a
  // run that never started: a deleted notebook is gone, an archived one must
  // be restored first, any other cell can be checked and run again. A new
  // cause fails to compile here until it has its words.
  const CAUSES: Record<
    RunCancellation,
    { words: RegExp; notStartedNextStep: RegExp }
  > = {
    result_cleared: {
      words: /result (view )?was cleared/,
      notStartedNextStep: /get_notebook_state.*safe to re-run/,
    },
    mode_changed: {
      words: /switched to chart mode/,
      notStartedNextStep: /get_notebook_state.*safe to re-run/,
    },
    cell_deleted: {
      words: /the cell was deleted/,
      notStartedNextStep: /get_notebook_state.*safe to re-run/,
    },
    notebook_archived: {
      words: /the notebook was archived/,
      notStartedNextStep: /Restore it and call get_notebook_state/,
    },
    notebook_deleted: {
      words: /the notebook was deleted/,
      notStartedNextStep: /Call get_workspace_state/,
    },
    notebook_left: {
      words: /the user left the notebook/,
      notStartedNextStep: /get_notebook_state.*safe to re-run/,
    },
    agent_switched: {
      words: /the agent switched to another tab/,
      notStartedNextStep: /get_notebook_state.*safe to re-run/,
    },
    superseded: {
      words: /a newer run of this cell started/,
      notStartedNextStep: /get_notebook_state.*safe to re-run/,
    },
    // The cell belongs to the user's script until it ends, so the agent waits
    // for it before it re-reads or re-runs the cell.
    script_running: {
      words: /a script the user started/,
      notStartedNextStep:
        /Wait for the script to finish, then .*get_notebook_state/,
    },
    cancelled: {
      words: /was cancelled/,
      notStartedNextStep: /get_notebook_state.*safe to re-run/,
    },
  }
  const causesNamedBy = (note: string) =>
    Object.entries(CAUSES)
      .filter(([, { words }]) => words.test(note))
      .map(([cause]) => cause)
  const cases = Object.entries(CAUSES).map(([cause, expected]) => ({
    cause: cause as RunCancellation,
    ...expected,
  }))

  it.each(cases)(
    "says a run $cause before it started names that cause only, with a next step that fits it",
    ({ cause, notStartedNextStep }) => {
      // Given a run stopped for this cause before its SQL was sent
      // When the agent is told
      const note = cancelledBeforeRunNote(cause)

      // Then the note says nothing ran, names this cause only, and gives the
      // next step for it
      expect(note).toMatch(/^Run NOT started: .* nothing was executed\. /)
      expect(causesNamedBy(note)).toEqual([cause])
      expect(note).toMatch(notStartedNextStep)
    },
  )

  it.each(cases)(
    "says a run $cause while it ran names that cause only",
    ({ cause }) => {
      // Given a run stopped for this cause after its SQL was sent
      // When the agent is told
      const note = midRunCancellationNote(cause)

      // Then the note names this cause only
      expect(note).toMatch(/^Run completed, but /)
      expect(causesNamedBy(note)).toEqual([cause])
    },
  )

  it.each(["notebook_deleted", "notebook_archived"] as const)(
    "does not tell the agent a %s cell is there to re-run",
    (cause) => {
      // Given a run that never started because its notebook was removed
      // When the agent is told
      const note = cancelledBeforeRunNote(cause)

      // Then it is not told the cell can be re-run as it is
      expect(note).not.toMatch(/it is safe to re-run/)
    },
  )
})
