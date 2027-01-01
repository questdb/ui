import "../../../../test/stubBrowserGlobals"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { db } from "../../../../store/db"
import {
  GLOBAL_OPTIONS_OWNER,
  loadStoredOptions,
  notebookOptionsOwner,
} from "../../../../store/notebookOptions"
import { expressions } from "../../../../test/variables"
import {
  keepFreshListValues,
  keepListValues,
  keepNotebookListValues,
} from "./keepListValues"
import type { FetchedVariableOptions } from "./options/fetchVariableOptions"
import { fetchedFromStored } from "./options/storedOptions"
import type { PreparedVariables } from "./prepareVariables"

const OWNER = "buffer:1"
const valuesOf = (value: string): FetchedVariableOptions => ({
  options: [{ value, label: value }],
  columns: [],
  truncated: false,
  warnings: [],
  fetchedAt: 1,
})
const prepared = (
  options: Record<string, FetchedVariableOptions>,
  names = Object.keys(options),
): PreparedVariables => ({
  settings: {
    variables: expressions(Object.fromEntries(names.map((n) => [n, "1"]))),
  },
  options,
  errors: {},
  stale: [],
  waiting: [],
  entries: [],
  report: [],
})
const kept = async (owner = OWNER) =>
  fetchedFromStored(await loadStoredOptions(owner))

beforeEach(async () => {
  await db.buffers.clear()
  await db.notebook_globals.clear()
  await db.notebook_options.clear()
  await db.buffers.put({ id: 1, label: "nb", value: "", position: 0 })
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe("keepListValues", () => {
  it("keeps that a list was cut, its columns and its warnings", async () => {
    // Given a list cut at the row limit
    const cut = {
      ...valuesOf("2"),
      columns: ["n"],
      truncated: true,
      warnings: ["cut"],
    }

    // When it is stored and read back
    await keepListValues(OWNER, prepared({ a: cut }))

    // Then it is still known to be cut
    expect(await kept()).toEqual({ a: cut })
  })

  it.each([
    { partial: true, left: ["b", "other"] },
    { partial: false, left: ["b"] },
  ])(
    "replaces the values of all lists, or of the ones it was prepared for (partial: $partial)",
    async ({ partial, left }) => {
      // Given the values of three lists
      const all = { a: valuesOf("1"), b: valuesOf("1"), other: valuesOf("1") }
      await keepListValues(OWNER, prepared(all))

      // When it was prepared for two of them, and one has no values any more
      const read = prepared({ b: valuesOf("2") }, ["a", "b"])
      await keepListValues(OWNER, read, partial)

      // Then the third keeps its values, unless the two are all there are now
      const now = await kept()
      expect(Object.keys(now)).toEqual(left)
      expect(now.b).toEqual(valuesOf("2"))
    },
  )

  it.each([
    { owner: GLOBAL_OPTIONS_OWNER, left: ["byTime"] },
    { owner: OWNER, left: [] },
  ])(
    "keeps the values of a list of $owner that waits here, if other notebooks share it",
    async ({ owner, left }) => {
      // Given the values of two lists, one of which reads the time range
      const all = { byTime: valuesOf("1"), removed: valuesOf("1") }
      await keepListValues(owner, prepared(all))

      // When a notebook without a range stores a change
      const read = { ...prepared({}, ["byTime"]), waiting: ["byTime"] }
      await keepListValues(owner, read)

      // Then only the values that no notebook can use are gone
      expect(Object.keys(await kept(owner))).toEqual(left)
    },
  )

  it("leaves the stored values as they are when the browser has no room", async () => {
    // Given stored values, and a browser that refuses new ones
    await keepListValues(OWNER, prepared({ a: valuesOf("1") }))
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => {
      throw new DOMException("The quota is exceeded.", "QuotaExceededError")
    })

    // When others are to be kept, then it does not fail
    await keepListValues(OWNER, prepared({ a: valuesOf("2") }))
    expect(await kept()).toEqual({ a: valuesOf("1") })
  })

  it("skips writing options for a deleted notebook buffer", async () => {
    // Given a buffer id that no longer exists in db.buffers
    const deletedOwner = "buffer:999"

    // When list values are saved for that owner
    await keepListValues(deletedOwner, prepared({ a: valuesOf("1") }))

    // Then no orphan row is created
    expect(await loadStoredOptions(deletedOwner)).toEqual([])
  })

  it("preserves a strictly newer same-context row already stored", async () => {
    // Given a stored row that was refreshed more recently for the same context
    const newer: FetchedVariableOptions = {
      ...valuesOf("REFRESHED"),
      context: "ctx-1",
      fetchedAt: 2000,
    }
    const older: FetchedVariableOptions = {
      ...valuesOf("OLD"),
      context: "ctx-1",
      fetchedAt: 1000,
    }
    await keepListValues(OWNER, prepared({ a: newer }))

    // When an Apply with an older snapshot of the same context runs
    await keepListValues(OWNER, prepared({ a: older }))

    // Then the newer same-context row is not reverted
    expect(await kept()).toEqual({ a: newer })
  })

  it("skips global writes when expectedGlobalsRevision is stale", async () => {
    // Given globals at revision 2 with cached options for @g
    await db.notebook_globals.put({
      id: "globals",
      revision: 2,
      variables: [],
    })
    const current = { ...valuesOf("CURRENT"), context: "ctx-2", fetchedAt: 200 }
    await keepListValues(GLOBAL_OPTIONS_OWNER, prepared({ g: current }))

    // When a stale revision-1 Apply tries to write older options
    await keepListValues(
      GLOBAL_OPTIONS_OWNER,
      prepared({
        g: { ...valuesOf("STALE"), context: "ctx-1", fetchedAt: 100 },
      }),
      false,
      { expectedGlobalsRevision: 1 },
    )

    // Then revision 2's options stay intact
    expect(await kept(GLOBAL_OPTIONS_OWNER)).toEqual({ g: current })
  })

  it("keepFreshListValues preserves untouched rows and writes only newly fetched matching rows", async () => {
    // Given globals at revision 1 with two query lists, one refreshed concurrently
    const q1 = "SELECT 1"
    const q2 = "SELECT 2"
    const ctx1 = JSON.stringify({
      source: { type: "query", query: q1 },
      sort: "none",
      entries: [],
    })
    const ctx2Old = JSON.stringify({
      source: { type: "query", query: q2 },
      sort: "none",
      entries: [{ name: "timeFrom", value: "t1" }],
    })
    const ctx2New = JSON.stringify({
      source: { type: "query", query: q2 },
      sort: "none",
      entries: [{ name: "timeFrom", value: "t2" }],
    })
    await db.notebook_globals.put({
      id: "globals",
      revision: 1,
      variables: [
        {
          name: "untouched",
          kind: "list",
          source: { type: "query", query: q1 },
          sort: "none",
          multi: false,
          includeAll: true,
          all: { mode: "list" },
          selected: "all",
        },
        {
          name: "byTime",
          kind: "list",
          source: { type: "query", query: q2 },
          sort: "none",
          multi: false,
          includeAll: true,
          all: { mode: "list" },
          selected: "all",
        },
      ],
    })
    const refreshed: FetchedVariableOptions = {
      ...valuesOf("REFRESHED"),
      context: ctx1,
      fetchedAt: 1000,
    }
    const oldTime: FetchedVariableOptions = {
      ...valuesOf("T1"),
      context: ctx2Old,
      fetchedAt: 1000,
    }
    await keepListValues(
      GLOBAL_OPTIONS_OWNER,
      prepared({ untouched: refreshed, byTime: oldTime }),
    )

    // When an untouched-scope Apply has an older copy of @untouched (same ms) and
    // a newly fetched @byTime for the new time range
    const newTime: FetchedVariableOptions = {
      ...valuesOf("T2"),
      context: ctx2New,
      fetchedAt: 1000,
    }
    await keepFreshListValues(
      GLOBAL_OPTIONS_OWNER,
      {
        ...prepared({
          untouched: {
            ...valuesOf("STALE_COPY"),
            context: ctx1,
            fetchedAt: 1000,
          },
          byTime: newTime,
        }),
        report: [{ name: "byTime", count: 1, fetched_at: 1000 }],
      },
      { expectedGlobalsRevision: 1 },
    )

    // Then @untouched keeps REFRESHED and @byTime updates to T2
    expect(await kept(GLOBAL_OPTIONS_OWNER)).toEqual({
      untouched: refreshed,
      byTime: newTime,
    })
  })

  it("keepFreshListValues deletes invalidated local rows when timeRange changes or clears while preserving matching local rows", async () => {
    // Given a notebook with a time-dependent local list and an independent local list
    const owner = notebookOptionsOwner(12)
    const rangeVar = {
      name: "rangeValue",
      kind: "list" as const,
      source: {
        type: "query" as const,
        query: "SELECT cast(@timeFrom as string) AS v FROM variable_ranges",
      },
      sort: "none" as const,
      multi: false,
      includeAll: true,
      all: { mode: "list" as const },
      selected: "all" as const,
    }
    const steadyVar = {
      name: "steady",
      kind: "list" as const,
      source: { type: "query" as const, query: "SELECT 'OK' AS v" },
      sort: "none" as const,
      multi: false,
      includeAll: true,
      all: { mode: "list" as const },
      selected: "all" as const,
    }
    const oldRangeCtx = JSON.stringify({
      source: rangeVar.source,
      sort: "none",
      entries: [
        { name: "timeFrom", value: "'2025-01-03T00:00:00.000Z'::timestamp" },
      ],
    })
    const steadyCtx = JSON.stringify({
      source: steadyVar.source,
      sort: "none",
      entries: [],
    })
    const steadyRow: FetchedVariableOptions = {
      ...valuesOf("OK"),
      context: steadyCtx,
      fetchedAt: 1000,
    }
    const oldRangeRow: FetchedVariableOptions = {
      ...valuesOf("2025-01-03"),
      context: oldRangeCtx,
      fetchedAt: 1000,
    }
    await db.buffers.put({
      id: 12,
      label: "Range notebook",
      value: "",
      position: 0,
      notebookViewState: {
        cells: [],
        settings: {
          timeRange: { from: "now-1h", to: "now" },
          variables: [rangeVar, steadyVar],
        },
      },
    })
    await keepListValues(
      owner,
      prepared({ rangeValue: oldRangeRow, steady: steadyRow }),
    )

    // When keepFreshListValues runs after the range changed and rangeValue failed (empty options)
    await keepFreshListValues(owner, prepared({}))

    // Then the invalidated rangeValue row is deleted while the matching steady row stays
    expect(await kept(owner)).toEqual({ steady: steadyRow })

    // And when the time range is cleared while a new rangeValue row exists for now-1h, it is also deleted
    const relRangeCtx = JSON.stringify({
      source: rangeVar.source,
      sort: "none",
      entries: [
        { name: "timeTo", value: "now()" },
        { name: "timeFrom", value: "dateadd('h', -1, @timeTo)" },
      ],
    })
    await keepListValues(
      owner,
      prepared({
        rangeValue: {
          ...valuesOf("now-1h"),
          context: relRangeCtx,
          fetchedAt: 2000,
        },
        steady: steadyRow,
      }),
    )
    await db.buffers.update(12, {
      notebookViewState: {
        cells: [],
        settings: {
          variables: [rangeVar, steadyVar],
        },
      },
    })
    await keepFreshListValues(owner, prepared({}))

    expect(await kept(owner)).toEqual({ steady: steadyRow })
  })

  it("keepNotebookListValues skips stale global options while still writing local options", async () => {
    // Given globals at revision 2 with cached options for @g
    await db.notebook_globals.put({
      id: "globals",
      revision: 2,
      variables: [],
    })
    const currentGlobal: FetchedVariableOptions = {
      ...valuesOf("CURRENT"),
      context: "ctx-2",
      fetchedAt: 200,
    }
    const localValue: FetchedVariableOptions = {
      ...valuesOf("LOCAL"),
      context: "local-ctx",
      fetchedAt: 150,
    }
    await keepListValues(GLOBAL_OPTIONS_OWNER, prepared({ g: currentGlobal }))

    // When a stale revision-1 prepared pair is kept for buffer 1
    await keepNotebookListValues(
      1,
      {
        global: prepared({
          g: { ...valuesOf("STALE"), context: "ctx-1", fetchedAt: 100 },
        }),
        notebook: prepared({ localVar: localValue }),
      },
      false,
      { expectedGlobalsRevision: 1 },
    )

    // Then revision 2's global options stay intact while local options are stored
    expect(await kept(GLOBAL_OPTIONS_OWNER)).toEqual({ g: currentGlobal })
    expect(await kept(OWNER)).toEqual({ localVar: localValue })
  })

  it("keepNotebookListValues writes both global and local options when expectedGlobalsRevision matches", async () => {
    // Given globals at revision 2 with older options for @g
    await db.notebook_globals.put({
      id: "globals",
      revision: 2,
      variables: [],
    })
    const freshGlobal: FetchedVariableOptions = {
      ...valuesOf("FRESH"),
      context: "ctx-2",
      fetchedAt: 200,
    }
    const localValue: FetchedVariableOptions = {
      ...valuesOf("LOCAL"),
      context: "local-ctx",
      fetchedAt: 200,
    }

    // When a matching revision-2 prepared pair is kept for buffer 1
    await keepNotebookListValues(
      1,
      {
        global: prepared({ g: freshGlobal }),
        notebook: prepared({ localVar: localValue }),
      },
      false,
      { expectedGlobalsRevision: 2 },
    )

    // Then both global and local options are stored
    expect(await kept(GLOBAL_OPTIONS_OWNER)).toEqual({ g: freshGlobal })
    expect(await kept(OWNER)).toEqual({ localVar: localValue })
  })
})
