import { describe, expect, it } from "vitest"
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
