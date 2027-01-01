import "../test/stubBrowserGlobals"
import { beforeEach, describe, expect, it } from "vitest"
import { db } from "./db"
import type { ListVariable } from "./notebook"
import {
  copyStoredOptions,
  deleteAllStoredOptions,
  deleteStoredOptions,
  GLOBAL_OPTIONS_OWNER,
  loadStoredOptions,
  notebookOptionsOwner,
  saveStoredOptions,
  saveStoredOptionsIfOwnerExists,
  type StoredVariableOptions,
} from "./notebookOptions"

const row = (
  owner: string,
  name: string,
  values: string[],
): StoredVariableOptions => ({
  owner,
  name,
  options: values.map((value) => ({ value: `'${value}'`, label: value })),
  fetchedAt: 1_700_000_000_000,
})

describe("notebookOptions", () => {
  beforeEach(async () => {
    await db.buffers.clear()
    await db.notebook_globals.clear()
    await db.notebook_options.clear()
  })

  it("stores one row per owner and name and replaces it on save", async () => {
    // Given
    const owner = notebookOptionsOwner(7)
    await saveStoredOptions(row(owner, "pair", ["EURUSD"]))
    await saveStoredOptions(row(GLOBAL_OPTIONS_OWNER, "venue", ["LSE"]))

    // When
    await saveStoredOptions(row(owner, "pair", ["EURUSD", "GBPUSD"]))

    // Then
    const rows = await loadStoredOptions(owner)
    expect(rows).toHaveLength(1)
    expect(rows[0].options.map((o) => o.value)).toEqual([
      "'EURUSD'",
      "'GBPUSD'",
    ])
    expect(await loadStoredOptions(GLOBAL_OPTIONS_OWNER)).toHaveLength(1)
  })

  it("deletes the named rows of one owner and leaves the rest", async () => {
    // Given
    const owner = notebookOptionsOwner(7)
    await saveStoredOptions(row(owner, "pair", ["EURUSD"]))
    await saveStoredOptions(row(owner, "venue", ["LSE"]))
    await saveStoredOptions(row(notebookOptionsOwner(8), "pair", ["USDJPY"]))

    // When
    await deleteStoredOptions(owner, ["pair", "missing"])

    // Then
    expect((await loadStoredOptions(owner)).map((r) => r.name)).toEqual([
      "venue",
    ])
    expect(await loadStoredOptions(notebookOptionsOwner(8))).toHaveLength(1)
  })

  it("deletes every row of an owner", async () => {
    // Given
    const owner = notebookOptionsOwner(7)
    await saveStoredOptions(row(owner, "pair", ["EURUSD"]))
    await saveStoredOptions(row(owner, "venue", ["LSE"]))
    await saveStoredOptions(row(GLOBAL_OPTIONS_OWNER, "pair", ["USDJPY"]))

    // When
    await deleteAllStoredOptions(owner)

    // Then
    expect(await loadStoredOptions(owner)).toEqual([])
    expect(await loadStoredOptions(GLOBAL_OPTIONS_OWNER)).toHaveLength(1)
  })

  it("copies every row of a notebook to a new owner", async () => {
    // Given
    const source = notebookOptionsOwner(7)
    const target = notebookOptionsOwner(9)
    await saveStoredOptions(row(source, "pair", ["EURUSD"]))
    await saveStoredOptions(row(source, "venue", ["LSE"]))

    // When
    await copyStoredOptions(source, target)

    // Then
    const copied = await loadStoredOptions(target)
    expect(copied.map((r) => r.name).sort()).toEqual(["pair", "venue"])
    expect(copied.every((r) => r.owner === target)).toBe(true)
    expect(await loadStoredOptions(source)).toHaveLength(2)
  })

  it("writes only when the owner exists and declares a query-list variable with that name", async () => {
    // Given one notebook with a query list and an expression, one missing buffer,
    // and globals with one query list and one custom list
    await db.buffers.put({
      id: 7,
      label: "nb",
      value: "",
      position: 0,
      notebookViewState: {
        cells: [],
        settings: {
          variables: [
            {
              name: "pair",
              kind: "list",
              source: { type: "query", query: "SELECT s FROM t" },
              sort: "none",
              multi: false,
              includeAll: true,
              all: { mode: "list" },
              selected: "all",
            },
            { name: "fixed", kind: "expression", value: "1" },
          ],
        },
      },
    })
    await db.notebook_globals.put({
      id: "globals",
      revision: 1,
      variables: [
        {
          name: "venue",
          kind: "list",
          source: { type: "query", query: "SELECT v FROM t" },
          sort: "none",
          multi: false,
          includeAll: true,
          all: { mode: "list" },
          selected: "all",
        },
        {
          name: "custom_venue",
          kind: "list",
          source: { type: "custom", entries: "'LSE'" },
          sort: "none",
          multi: false,
          includeAll: true,
          all: { mode: "list" },
          selected: "all",
        },
      ],
    })

    // When saving options for declared query lists, removed/non-query variables, and a deleted buffer
    await saveStoredOptionsIfOwnerExists(
      row(notebookOptionsOwner(7), "pair", ["EURUSD"]),
    )
    await saveStoredOptionsIfOwnerExists(
      row(notebookOptionsOwner(7), "deleted_var", ["EURUSD"]),
    )
    await saveStoredOptionsIfOwnerExists(
      row(notebookOptionsOwner(7), "fixed", ["EURUSD"]),
    )
    await saveStoredOptionsIfOwnerExists(
      row(notebookOptionsOwner(99), "pair", ["GBPUSD"]),
    )
    await saveStoredOptionsIfOwnerExists(
      row(GLOBAL_OPTIONS_OWNER, "venue", ["LSE"]),
    )
    await saveStoredOptionsIfOwnerExists(
      row(GLOBAL_OPTIONS_OWNER, "deleted_global", ["LSE"]),
    )
    await saveStoredOptionsIfOwnerExists(
      row(GLOBAL_OPTIONS_OWNER, "custom_venue", ["LSE"]),
    )

    // Then only declared query-list rows on existing owners are stored
    expect(
      (await loadStoredOptions(notebookOptionsOwner(7))).map((r) => r.name),
    ).toEqual(["pair"])
    expect(await loadStoredOptions(notebookOptionsOwner(99))).toEqual([])
    expect(
      (await loadStoredOptions(GLOBAL_OPTIONS_OWNER)).map((r) => r.name),
    ).toEqual(["venue"])
  })

  it("ignores stale context writes whose query, upstream input, or fetchedAt is outdated", async () => {
    // Given a global query list redefined to Q2 and an upstream global @region = 'EU'
    const q1Context = JSON.stringify({
      source: { type: "query", query: "SELECT a FROM t1 WHERE r = @region" },
      sort: "none",
      entries: [{ name: "region", value: "'US'" }],
    })
    const q2OldInputContext = JSON.stringify({
      source: { type: "query", query: "SELECT b FROM t2 WHERE r = @region" },
      sort: "none",
      entries: [{ name: "region", value: "'US'" }],
    })
    const q2CurrentContext = JSON.stringify({
      source: { type: "query", query: "SELECT b FROM t2 WHERE r = @region" },
      sort: "none",
      entries: [{ name: "region", value: "'EU'" }],
    })
    await db.notebook_globals.put({
      id: "globals",
      revision: 2,
      variables: [
        { name: "region", kind: "text", value: "'EU'", valueAuthored: true },
        {
          name: "venue",
          kind: "list",
          source: {
            type: "query",
            query: "SELECT b FROM t2 WHERE r = @region",
          },
          sort: "none",
          multi: false,
          includeAll: true,
          all: { mode: "list" },
          selected: "all",
        },
      ],
    })
    await saveStoredOptions({
      ...row(GLOBAL_OPTIONS_OWNER, "venue", ["FRESH"]),
      fetchedAt: 2000,
      context: q2CurrentContext,
    })

    // When stale writes from an old query, an old upstream value, or an older fetch arrive
    await saveStoredOptionsIfOwnerExists({
      ...row(GLOBAL_OPTIONS_OWNER, "venue", ["STALE_QUERY"]),
      fetchedAt: 3000,
      context: q1Context,
    })
    await saveStoredOptionsIfOwnerExists({
      ...row(GLOBAL_OPTIONS_OWNER, "venue", ["STALE_INPUT"]),
      fetchedAt: 3000,
      context: q2OldInputContext,
    })
    await saveStoredOptionsIfOwnerExists({
      ...row(GLOBAL_OPTIONS_OWNER, "venue", ["OLDER_SAME_CTX"]),
      fetchedAt: 1500,
      context: q2CurrentContext,
    })

    // Then the freshly persisted C2 row stays intact
    const [stored] = await loadStoredOptions(GLOBAL_OPTIONS_OWNER)
    expect(stored.options.map((o) => o.value)).toEqual(["'FRESH'"])
    expect(stored.context).toBe(q2CurrentContext)
    expect(stored.fetchedAt).toBe(2000)

    // And marking the current row stale at the same fetchedAt still succeeds
    await saveStoredOptionsIfOwnerExists({
      ...row(GLOBAL_OPTIONS_OWNER, "venue", ["FRESH"]),
      fetchedAt: 2000,
      context: q2CurrentContext,
      stale: true,
    })
    expect((await loadStoredOptions(GLOBAL_OPTIONS_OWNER))[0].stale).toBe(true)
  })

  it("accepts and validates stored contexts whose upstream global was aliased by a shadowing local", async () => {
    // Given globals @Venue and @market (reading @venue) shadowed by local @venue before local query list @sym
    const notebookId = 19
    const symVariable: ListVariable = {
      name: "sym",
      kind: "list",
      source: {
        type: "query",
        query: "SELECT s FROM t WHERE m = @market AND v = @local_after",
      },
      sort: "none",
      multi: false,
      includeAll: true,
      all: { mode: "list" },
      selected: "all",
    }
    const shadowedContext = JSON.stringify({
      source: symVariable.source,
      sort: "none",
      entries: [
        { name: "__global_Venue", value: "'LSE'" },
        { name: "market", value: "concat(@__global_Venue, '_EQ')" },
        { name: "venue", value: "'NYSE'" },
        { name: "local_after", value: "concat(@venue, '_LOCAL')" },
      ],
    })
    await db.notebook_globals.put({
      id: "globals",
      revision: 1,
      variables: [
        { name: "Venue", kind: "text", value: "'LSE'", valueAuthored: true },
        {
          name: "market",
          kind: "expression",
          value: "concat(@venue, '_EQ')",
          valueAuthored: true,
        },
      ],
    })
    await db.buffers.put({
      id: notebookId,
      label: "Shadowed",
      value: "",
      position: 0,
      notebookViewState: {
        cells: [],
        settings: {
          variables: [
            {
              name: "venue",
              kind: "text",
              value: "'NYSE'",
              valueAuthored: true,
            },
            {
              name: "local_after",
              kind: "expression",
              value: "concat(@venue, '_LOCAL')",
              valueAuthored: true,
            },
            symVariable,
          ],
        },
      },
    })

    // When saving options whose context carries the __global_Venue alias rewrite
    await saveStoredOptionsIfOwnerExists({
      ...row(notebookOptionsOwner(notebookId), "sym", ["AAPL", "MSFT"]),
      fetchedAt: 1000,
      context: shadowedContext,
    })

    // Then the matching shadowed context is stored
    expect(
      (await loadStoredOptions(notebookOptionsOwner(notebookId))).map(
        (stored) => stored.options.map((o) => o.value),
      ),
    ).toEqual([["'AAPL'", "'MSFT'"]])

    // And when global @Venue changes to 'TSE', a stale write with the old alias value is rejected
    await db.notebook_globals.put({
      id: "globals",
      revision: 2,
      variables: [
        { name: "Venue", kind: "text", value: "'TSE'", valueAuthored: true },
        {
          name: "market",
          kind: "expression",
          value: "concat(@venue, '_EQ')",
          valueAuthored: true,
        },
      ],
    })
    await saveStoredOptionsIfOwnerExists({
      ...row(notebookOptionsOwner(notebookId), "sym", ["STALE_LSE"]),
      fetchedAt: 2000,
      context: shadowedContext,
    })
    expect(
      (
        await loadStoredOptions(notebookOptionsOwner(notebookId))
      )[0].options.map((o) => o.value),
    ).toEqual(["'AAPL'", "'MSFT'"])

    // And when local @venue is removed (unshadowed), a write carrying __global_Venue is rejected
    await db.notebook_globals.put({
      id: "globals",
      revision: 3,
      variables: [
        { name: "Venue", kind: "text", value: "'LSE'", valueAuthored: true },
        {
          name: "market",
          kind: "expression",
          value: "concat(@venue, '_EQ')",
          valueAuthored: true,
        },
      ],
    })
    await db.buffers.update(notebookId, {
      notebookViewState: {
        cells: [],
        settings: {
          variables: [
            {
              name: "local_after",
              kind: "expression",
              value: "concat(@venue, '_LOCAL')",
              valueAuthored: true,
            },
            symVariable,
          ],
        },
      },
    })
    await saveStoredOptionsIfOwnerExists({
      ...row(notebookOptionsOwner(notebookId), "sym", ["STALE_SHADOW"]),
      fetchedAt: 3000,
      context: shadowedContext,
    })
    expect(
      (
        await loadStoredOptions(notebookOptionsOwner(notebookId))
      )[0].options.map((o) => o.value),
    ).toEqual(["'AAPL'", "'MSFT'"])
  })
})
