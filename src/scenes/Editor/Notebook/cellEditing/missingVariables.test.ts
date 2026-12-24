import { describe, expect, it } from "vitest"
import { findMissingVariables } from "./missingVariables"

describe("missing variables in pasted SQL", () => {
  it.each([
    ["SELECT @absent, @ABSENT, @other", [], ["absent", "other"]],
    ["SELECT @SINCE, @since", ["Since"], []],
    ["SELECT '@literal', 1 /* @block */ -- @line", [], []],
    ['SELECT "@column" FROM trades', [], []],
    ["DECLARE @local := 1 SELECT @LOCAL", [], []],
    ["DECLARE @local := @dependency SELECT @local", [], ["dependency"]],
    ["DECLARE @local := 1 SELECT @local; SELECT @local", [], ["local"]],
    ["DECLARE @first := 1, @second := @first SELECT @second", [], []],
    ["DECLARE @first := @n, @n := 2 SELECT @first", [], ["n"]],
    ["SELECT @n FROM (DECLARE @n := 2 SELECT @n)", [], ["n"]],
    ["SELECT @Δvalue, @ΔVALUE", ["δvalue"], []],
  ])("checks %s", (sql, available, missing) => {
    // Given a pasted script and the destination's variables
    // When
    const names = findMissingVariables(sql, available)
    // Then
    expect(names).toEqual(missing)
  })
})
