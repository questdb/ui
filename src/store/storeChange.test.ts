import "../test/stubBrowserGlobals"
import { Dexie } from "dexie"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { db } from "./db"
import { refusalMessage, storeChange } from "./storeChange"
import { refusalError } from "../utils/notebooks/refusalError"

beforeEach(async () => {
  await db.open()
  await db.buffers.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("storeChange", () => {
  it.each([
    {
      label: "QuotaExceededError",
      makeError: () =>
        new Dexie.QuotaExceededError(
          "The quota is exceeded.",
          new DOMException("The quota is exceeded.", "QuotaExceededError"),
        ),
    },
    {
      label: "AbortError",
      makeError: () =>
        new Dexie.AbortError(
          "Transaction aborted",
          new DOMException("Transaction aborted", "AbortError"),
        ),
    },
    {
      label: "ModifyError wrapping QuotaExceededError",
      makeError: () =>
        new Dexie.ModifyError(
          "modify failed",
          [new DOMException("The quota is exceeded.", "QuotaExceededError")],
          0,
          [],
        ),
    },
    {
      label: "BulkError wrapping QuotaExceededError",
      makeError: () =>
        new Dexie.BulkError("bulk failed", {
          0: new DOMException("The quota is exceeded.", "QuotaExceededError"),
        }),
    },
    {
      label: "BulkError wrapping AbortError",
      makeError: () =>
        new Dexie.BulkError("bulk aborted", {
          0: new DOMException("Transaction aborted", "AbortError"),
        }),
    },
  ])(
    "classifies $label as full storage without warning",
    async ({ makeError }) => {
      // Given a browser storage write that fails with a quota or commit-abort error
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)

      // When storeChange runs the transaction
      const outcome = await storeChange(() => Promise.reject(makeError()))

      // Then it classifies the refusal as full storage and does not warn
      expect(outcome).toEqual({ kind: "full" })
      expect(warn).not.toHaveBeenCalled()
    },
  )

  it.each([
    {
      label: "UnknownError",
      makeError: () => new Dexie.UnknownError("I/O error"),
    },
    {
      label: "DatabaseClosedError",
      makeError: () => new Dexie.DatabaseClosedError(),
    },
    {
      label: "InvalidStateError",
      makeError: () => new Dexie.InvalidStateError("Connection closing"),
    },
    {
      label: "ModifyError wrapping UnknownError",
      makeError: () =>
        new Dexie.ModifyError(
          "modify failed",
          [new DOMException("I/O error", "UnknownError")],
          0,
          [],
        ),
    },
    {
      label: "BulkError wrapping UnknownError",
      makeError: () =>
        new Dexie.BulkError("bulk failed", {
          0: new DOMException("I/O error", "UnknownError"),
        }),
    },
  ])(
    "logs non-quota $label and reports a truthful storage error",
    async ({ makeError }) => {
      // Given a non-quota IndexedDB error inside a write transaction
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
      const error = makeError()

      // When storeChange runs the transaction
      const outcome = await storeChange(() => Promise.reject(error))

      // Then it warns with the error and does not misclassify it as full storage
      expect(outcome.kind).not.toBe("full")
      expect(outcome.kind).not.toBe("stored")
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]).toContain(error)
      if (outcome.kind !== "stored") {
        expect(refusalMessage(outcome)).not.toMatch(/full/i)
        expect(refusalError(1, outcome, { isOpen: false }).message).not.toMatch(
          /full|applied in the open notebook/i,
        )
        expect(refusalError(1, outcome, { isOpen: true }).message).not.toMatch(
          /full/i,
        )
        expect(refusalError(1, outcome, { isOpen: true }).message).toMatch(
          /applied in the open notebook/i,
        )
      }
    },
  )
})
