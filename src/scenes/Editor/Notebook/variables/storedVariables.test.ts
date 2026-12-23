import { describe, expect, it } from "vitest"
import type { ListVariable } from "../../../../store/notebook"
import { expressions } from "../../../../test/variables"
import { variableSettingsToStore } from "./storedVariables"

const hour = { from: "now-1h", to: "now" }
const day = { from: "now-1d", to: "now" }

describe("variableSettingsToStore", () => {
  it("keeps what another tab stored when this one changed nothing", () => {
    const saved = { variables: expressions({ a: "1" }), timeRange: hour }
    const stored = { variables: expressions({ b: "2" }), timeRange: day }
    expect(variableSettingsToStore(stored, saved, saved)).toEqual(stored)
  })

  it("stores this tab's variables, in their order, when no other tab wrote any", () => {
    const saved = { variables: expressions({ a: "1", b: "2" }) }
    const current = { variables: expressions({ b: "2", c: "3", a: "4" }) }
    expect(variableSettingsToStore(saved, saved, current)).toEqual({
      ...current,
      timeRange: undefined,
    })
  })

  it("puts only this tab's changes over another tab's variables", () => {
    // Given another tab copied @sym here, changed @kept and removed @dropped
    const saved = {
      variables: expressions({ a: "1", kept: "1", dropped: "1", gone: "1" }),
    }
    const stored = {
      variables: expressions({ sym: "'X'", a: "1", kept: "2", gone: "1" }),
    }
    // When this one changes @a, adds @new and removes @gone
    const current = {
      variables: expressions({ a: "9", kept: "1", dropped: "1", new: "3" }),
      timeRange: day,
    }
    // Then both sides are in the result
    expect(variableSettingsToStore(stored, saved, current)).toEqual({
      variables: expressions({ sym: "'X'", a: "9", kept: "2", new: "3" }),
      timeRange: day,
    })
  })

  it("rebases just the selection and clears its authored flag on a peer's list", () => {
    // Given a list with an authored value and newer display settings
    const list: ListVariable = {
      kind: "list",
      name: "side",
      source: { type: "custom", entries: "1,2" },
      selected: "all",
      all: { mode: "list" },
      includeAll: true,
      multi: false,
      sort: "none",
      valueAuthored: true,
    }
    const stored: ListVariable = {
      ...list,
      label: "Side",
      description: "Pick one",
      sort: "alphaAsc",
    }
    const selected = [{ value: "1", label: "1" }]

    // When a click replaces the selected value
    const { variables } = variableSettingsToStore(
      { variables: [stored] },
      { variables: [list] },
      { variables: [{ ...list, selected, valueAuthored: undefined }] },
    )

    // Then the display settings stay and the new selection is not authored
    expect(variables).toEqual([
      { ...stored, selected, valueAuthored: undefined },
    ])
  })

  it.each([
    { change: "removed", variables: [] },
    { change: "renamed", variables: expressions({ SYM: "1" }) },
    {
      change: "retyped",
      variables: [{ name: "sym", kind: "text" as const, value: "1" }],
    },
    { change: "edited", variables: expressions({ sym: "2" }) },
  ])("refuses a stale pick for a variable a peer $change", ({ variables }) => {
    // Given a pick from an earlier definition
    const saved = { variables: expressions({ sym: "1" }) }
    const picked = { variables: expressions({ sym: "3" }) }

    // When the stored variable no longer matches
    const save = () => variableSettingsToStore({ variables }, saved, picked)

    // Then the caller cannot replace or recreate that variable
    expect(save).toThrow(/@sym changed/)
  })

  it("refuses competing edits of the same time range", () => {
    // Given a saved hour and a day chosen elsewhere
    const saved = { timeRange: hour }
    const stored = { timeRange: day }

    // When this tab clears the old hour
    const clear = () => variableSettingsToStore(stored, saved, {})

    // Then the newer day cannot be cleared without reloading
    expect(clear).toThrow(/time range changed/i)
  })

  it("keeps the order this tab gave its variables, which can use the ones above", () => {
    // Given another tab changed @other, and added @below, which uses @sym
    const saved = { variables: expressions({ sym: "1", other: "1" }) }
    const stored = {
      variables: expressions({ sym: "1", below: "@sym", other: "2" }),
    }
    // When this one adds @region and makes @sym, now last, use it
    const current = {
      variables: expressions({ region: "3", other: "1", sym: "@region" }),
    }
    // Then every variable is below the ones it uses
    expect(variableSettingsToStore(stored, saved, current).variables).toEqual(
      expressions({
        region: "3",
        other: "2",
        sym: "@region",
        below: "@sym",
      }),
    )
  })
})
