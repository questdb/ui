import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  captureMutationBaseline,
  captureReadSeq,
  createApiWriter,
  createNotebookFreshness,
  MCP_TERMINAL_WRITER,
  mutationBaselineChange,
  signalGlobalVariablesMutation,
  signalNotebookMutation,
  signalUserGlobalVariablesEdit,
} from "./notebookFreshness"
import {
  __resetNotebookAIBridgeForTests,
  getBufferActionSeq,
  signalUserEdit,
} from "./notebookAIBridge"

describe("createNotebookFreshness", () => {
  beforeEach(() => __resetNotebookAIBridgeForTests())
  afterEach(() => __resetNotebookAIBridgeForTests())

  it("reports not_fetched for a buffer that was never read", () => {
    // Given
    const freshness = createNotebookFreshness()

    // When / Then
    expect(freshness.assertFresh(1)).toBe("not_fetched")
  })

  it("reports fresh while the recorded read seq matches the live seq", () => {
    // Given
    const freshness = createNotebookFreshness()

    // When
    freshness.recordRead(1, captureReadSeq(1))

    // Then
    expect(freshness.assertFresh(1)).toBe("fresh")
  })

  it("seeds read baselines from the constructor", () => {
    // Given
    const freshness = createNotebookFreshness([[1, getBufferActionSeq(1)]])

    // Then
    expect(freshness.getReadSeq(1)).toBe(getBufferActionSeq(1))
    expect(freshness.assertFresh(1)).toBe("fresh")
  })

  it("drops every baseline on reset", () => {
    // Given
    const freshness = createNotebookFreshness()
    freshness.recordRead(1, captureReadSeq(1))

    // When
    freshness.reset()

    // Then
    expect(freshness.getReadSeq(1)).toBeUndefined()
    expect(freshness.assertFresh(1)).toBe("not_fetched")
  })

  it("advances the generation on every reset", () => {
    // Given
    const freshness = createNotebookFreshness()
    const before = freshness.generation()

    // When
    freshness.reset()

    // Then
    expect(freshness.generation()).toBe(before + 1)
  })

  it("ignores a recordRead whose read began before a reset (reconnect)", () => {
    // Given — a workspace read captures the generation, then a reconnect resets
    const freshness = createNotebookFreshness()
    const readGeneration = freshness.generation()
    freshness.reset()

    // When — the obsolete read resolves and tries to record freshness
    freshness.recordRead(1, captureReadSeq(1), readGeneration)

    // Then — the new connection never inherits freshness it never fetched
    expect(freshness.assertFresh(1)).toBe("not_fetched")
    expect(freshness.getReadSeq(1)).toBeUndefined()
  })

  it("records a read whose generation still matches", () => {
    // Given
    const freshness = createNotebookFreshness()

    // When — read and record within the same generation
    freshness.recordRead(1, captureReadSeq(1), freshness.generation())

    // Then
    expect(freshness.assertFresh(1)).toBe("fresh")
  })

  it("marks reads stale after a user global variables edit", () => {
    // Given
    const freshness = createNotebookFreshness(undefined, "conv-a")
    const readGeneration = freshness.generation()
    freshness.recordRead(1, captureReadSeq(1), readGeneration)

    // When
    signalUserGlobalVariablesEdit()

    // Then
    expect(freshness.assertFresh(1)).toBe("stale")

    // When — an in-flight read started before the edit resolves afterward
    freshness.recordRead(2, captureReadSeq(2), readGeneration)

    // Then — it is recorded as stale rather than dropped to not_fetched
    expect(freshness.assertFresh(2)).toBe("stale")

    // When — a fresh read starts after the edit
    freshness.recordRead(1, captureReadSeq(1), freshness.generation())

    // Then
    expect(freshness.assertFresh(1)).toBe("fresh")
  })

  it("invalidates other writers on global variables mutation while keeping the writing chat fresh", () => {
    // Given
    const writerA = createNotebookFreshness(undefined, "conv-a")
    const writerB = createNotebookFreshness(undefined, "conv-b")
    writerA.recordRead(1, captureReadSeq(1))
    writerB.recordRead(1, captureReadSeq(1))

    // When
    signalGlobalVariablesMutation("conv-b")

    // Then
    expect(writerA.assertFresh(1)).toBe("not_fetched")
    expect(writerB.assertFresh(1)).toBe("fresh")
  })

  it("detects user and other-writer changes against an immutable mutation baseline", () => {
    // Given
    const baselineForA = captureMutationBaseline(1, "conv-a")
    const baselineForB = captureMutationBaseline(1, "conv-b")

    // Then — unchanged initially
    expect(mutationBaselineChange(baselineForA)).toBeNull()

    // When — conv-b edits buffer 1
    signalNotebookMutation(1, "conv-b")

    // Then — conv-a detects other_writer, conv-b stays clean
    expect(mutationBaselineChange(baselineForA)).toBe("other_writer")
    expect(mutationBaselineChange(baselineForB)).toBeNull()

    // When — conv-a mutates globals
    const baselineAfterBufferEdit = captureMutationBaseline(2, "conv-b")
    signalGlobalVariablesMutation("conv-a")

    // Then — conv-b detects other_writer on any buffer
    expect(mutationBaselineChange(baselineAfterBufferEdit)).toBe("other_writer")

    // When — user edits global variables while a mutation is already in flight
    const baselineBeforeUserGlobal = captureMutationBaseline(3, "conv-a")
    signalUserGlobalVariablesEdit()

    // Then — in-flight variable convergence can still proceed (pre-dispatch assertFresh handles staleness)
    expect(mutationBaselineChange(baselineBeforeUserGlobal)).toBeNull()

    // When — user edits buffer 4 directly
    const baselineBeforeUserBuffer = captureMutationBaseline(4, "conv-a")
    signalUserEdit(4)

    // Then — reports user cause
    expect(mutationBaselineChange(baselineBeforeUserBuffer)).toBe("user")
  })

  it("accepts a newer generation at equal seq while rejecting an older read at equal or lower seq", () => {
    // Given — a read before a user global edit
    const freshness = createNotebookFreshness(undefined, "conv-a")
    const seq = captureReadSeq(1)
    const beforeEdit = freshness.generation()
    freshness.recordRead(1, seq, beforeEdit)
    signalUserGlobalVariablesEdit()
    expect(freshness.assertFresh(1)).toBe("stale")

    // When — a newer snapshot at the same seq arrives after the global edit
    const afterEdit = freshness.generation()
    freshness.recordRead(1, seq, afterEdit)

    // Then — freshness is restored
    expect(freshness.assertFresh(1)).toBe("fresh")

    // When — a slow older snapshot with the same seq arrives after the newer read
    freshness.recordRead(1, seq, beforeEdit)

    // Then — the newer read stays intact
    expect(freshness.assertFresh(1)).toBe("fresh")

    // When — a newer sequence is recorded and an older sequence arrives later
    signalUserEdit(1)
    const newerSeq = captureReadSeq(1)
    freshness.recordRead(1, newerSeq, freshness.generation())
    freshness.recordRead(1, seq, freshness.generation())

    // Then — the newer sequence stays intact
    expect(freshness.getReadSeq(1)).toBe(newerSeq)
    expect(freshness.assertFresh(1)).toBe("fresh")
  })

  it("isolates terminal MCP and API turn writers from each other", () => {
    // Given — a terminal MCP tracker and two API turn trackers
    const mcp = createNotebookFreshness(undefined, MCP_TERMINAL_WRITER)
    const apiTurn1 = createNotebookFreshness(undefined, createApiWriter())
    const apiTurn2 = createNotebookFreshness(undefined, createApiWriter())
    mcp.recordRead(1, captureReadSeq(1))
    apiTurn1.recordRead(1, captureReadSeq(1))
    apiTurn2.recordRead(1, captureReadSeq(1))

    // When — API turn 1 mutates globals
    signalGlobalVariablesMutation(apiTurn1.writer)

    // Then — API turn 1 stays fresh while MCP and API turn 2 require a re-read
    expect(apiTurn1.assertFresh(1)).toBe("fresh")
    expect(mcp.assertFresh(1)).toBe("not_fetched")
    expect(apiTurn2.assertFresh(1)).toBe("not_fetched")

    // When — both re-read and terminal MCP edits buffer 1
    mcp.recordRead(1, captureReadSeq(1))
    apiTurn1.recordRead(1, captureReadSeq(1))
    signalNotebookMutation(1, mcp.writer)

    // Then — MCP stays fresh while API turn 1 requires a re-read
    expect(mcp.assertFresh(1)).toBe("fresh")
    expect(apiTurn1.assertFresh(1)).toBe("not_fetched")
  })

  it("detects another writer's edit behind the reader's own edit, across many API turns", () => {
    // Given — reader A reads buffer 1 before foreign edit B and then own edit A
    const readerA = createNotebookFreshness(undefined, "conv-a")
    const beforeForeign = readerA.generation()
    readerA.recordRead(1, captureReadSeq(1), beforeForeign)

    // When — B edits buffer 1, then A itself edits buffer 1
    signalNotebookMutation(1, "conv-b")
    signalNotebookMutation(1, "conv-a")

    // Then — reader A's earlier read from before B's edit is still invalidated via the previous-writer slot
    expect(readerA.assertFresh(1)).toBe("not_fetched")

    // And — after many distinct API turns edit buffer 1 and globals, the latest turn stays fresh while earlier ones invalidate
    let priorTurn = createNotebookFreshness(undefined, createApiWriter())
    priorTurn.recordRead(1, captureReadSeq(1))
    for (let i = 0; i < 20; i++) {
      const turn = createNotebookFreshness(undefined, createApiWriter())
      turn.recordRead(1, captureReadSeq(1))
      signalNotebookMutation(1, turn.writer)
      signalGlobalVariablesMutation(turn.writer)
      expect(turn.assertFresh(1)).toBe("fresh")
      expect(priorTurn.assertFresh(1)).toBe("not_fetched")
      priorTurn = turn
    }

    // And — a repeated edit by the latest writer updates its generation for both buffer and globals
    readerA.recordRead(1, captureReadSeq(1))
    signalNotebookMutation(1, priorTurn.writer)
    expect(readerA.assertFresh(1)).toBe("not_fetched")

    readerA.recordRead(2, captureReadSeq(2))
    signalGlobalVariablesMutation(priorTurn.writer)
    expect(readerA.assertFresh(2)).toBe("not_fetched")
  })
})
