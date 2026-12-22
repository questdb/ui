import { beforeEach, describe, expect, it } from "vitest"
import {
  claimLive,
  claimMounting,
  getMountEpoch,
  mountOpenerSince,
  releaseBufferEpoch,
  releaseLive,
  releaseMounting,
  __resetBufferOwnershipForTests,
  type NotebookOpener,
} from "./bufferOwnership"

// Who opened a notebook while a background run of one of its cells was in
// flight: the run reads its buffer's epoch before it starts, and when its
// result is not recorded because the notebook was opened, it names the
// opener. The user's decision (settled.md, "Reconciliation decisions"): the
// agent is told the agent opened it only when its own activation did; any
// other opening is the user's.

const BUFFER = 7

// What can happen to a buffer's ownership, as the console does it.
const EVENTS = {
  // The open notebook begins mounting after the user's or the agent's switch.
  "user mounts": () => claimMounting(BUFFER, "user"),
  "agent mounts": () => claimMounting(BUFFER, "agent"),
  // The mounted provider registers its controller.
  "goes live": () => claimLive(BUFFER),
  // The open notebook goes away (a tab switch, or its mount abandoned).
  releases: () => {
    releaseMounting(BUFFER)
    releaseLive(BUFFER)
  },
  // The tab is closed into the history.
  "is archived": () => releaseBufferEpoch(BUFFER),
} satisfies Record<string, () => void>
type Event = keyof typeof EVENTS

// An independent model of the same history: the openings since the run read
// the epoch, and the claim held when its result is committed if it was
// already held then. Only the agent's own openings make the agent the opener.
const expectedOpener = (before: Event[], after: Event[]): NotebookOpener => {
  type Claim = { opener: NotebookOpener }
  let held: Claim | null = null
  let heldAtStart: Claim | null = null
  const openings: NotebookOpener[] = []
  const play = (event: Event, duringRun: boolean) => {
    const opened = (opener: NotebookOpener) => {
      if (duringRun) openings.push(opener)
    }
    switch (event) {
      case "user mounts":
      case "agent mounts": {
        const opener = event === "user mounts" ? "user" : "agent"
        held = { opener }
        opened(opener)
        return
      }
      case "goes live":
        if (held === null) {
          held = { opener: "user" }
          opened("user")
        }
        return
      case "releases":
        held = null
        return
      case "is archived":
        held = null
        opened("user")
        return
    }
  }
  before.forEach((event) => play(event, false))
  heldAtStart = held
  after.forEach((event) => play(event, true))
  const blamed =
    held !== null && held === heldAtStart
      ? [...openings, (held as Claim).opener]
      : openings
  return blamed.length > 0 && blamed.every((opener) => opener === "agent")
    ? "agent"
    : "user"
}

// Every history of up to `length` events, split at every point into what
// happened before the run read the epoch and what happened during the run.
const histories = (length: number) => {
  const names = Object.keys(EVENTS) as Event[]
  let sequences: Event[][] = [[]]
  const all: Event[][] = [[]]
  for (let size = 1; size <= length; size++) {
    sequences = sequences.flatMap((sequence) =>
      names.map((name) => [...sequence, name]),
    )
    all.push(...sequences)
  }
  return all.flatMap((sequence) =>
    sequence
      .map((_, at) => at)
      .concat(sequence.length)
      .map((at) => ({
        before: sequence.slice(0, at),
        after: sequence.slice(at),
      })),
  )
}

beforeEach(() => {
  __resetBufferOwnershipForTests()
})

describe("mountOpenerSince", () => {
  it("names the agent only when its own activations opened the notebook during the run", () => {
    // Given every history of five ownership events around a run's start
    const mismatches: string[] = []
    for (const { before, after } of histories(5)) {
      __resetBufferOwnershipForTests()
      before.forEach((event) => EVENTS[event]())
      const epoch = getMountEpoch(BUFFER)
      after.forEach((event) => EVENTS[event]())

      // When the run's commit asks who opened the notebook
      const opener = mountOpenerSince(BUFFER, epoch)

      // Then it is the model's answer
      const expected = expectedOpener(before, after)
      if (opener !== expected) {
        mismatches.push(
          `${before.join(", ")} | ${after.join(", ")}: ${opener}, expected ${expected}`,
        )
      }
    }
    expect(mismatches).toEqual([])
  })

  it("names the agent for its activation of a notebook nothing else opened", () => {
    // Given a background notebook whose run read the epoch
    const epoch = getMountEpoch(BUFFER)

    // When the agent's activation mounts it and it goes live
    claimMounting(BUFFER, "agent")
    claimLive(BUFFER)

    // Then the agent opened it
    expect(mountOpenerSince(BUFFER, epoch)).toBe("agent")
  })

  it("names the user once the user opens the notebook too", () => {
    // Given a notebook the agent opened during a run, then left
    const epoch = getMountEpoch(BUFFER)
    claimMounting(BUFFER, "agent")
    releaseMounting(BUFFER)

    // When the user opens it again before the run ends
    claimMounting(BUFFER, "user")

    // Then the user opened it
    expect(mountOpenerSince(BUFFER, epoch)).toBe("user")
  })
})
