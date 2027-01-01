import { beforeEach, describe, expect, it, vi } from "vitest"
import type {
  ListVariable,
  VariableOption,
} from "../../../../../store/notebook"
import { compileRegex, matchOption } from "../listOptions"
import { normalizeQueryOptions, type QueryRows } from "./normalizeQueryOptions"

const { filterOptionsWithRegex } = vi.hoisted(() => ({
  filterOptionsWithRegex: vi.fn(),
}))

vi.mock("./regexFilter", () => ({ filterOptionsWithRegex }))

const filterOnTestThread = (options: VariableOption[], pattern?: string) => {
  if (!pattern) return Promise.resolve({ kind: "ready", options })
  const regex = compileRegex(pattern)
  if (!regex) {
    return Promise.resolve({
      kind: "error",
      error: "The regex does not compile.",
    })
  }
  return Promise.resolve({
    kind: "ready",
    options: options.flatMap((option) => matchOption(option, regex) ?? []),
  })
}

beforeEach(() => {
  filterOptionsWithRegex.mockImplementation(filterOnTestThread)
})

const queryList = (
  source: Partial<Extract<ListVariable["source"], { type: "query" }>> = {},
  overrides: Partial<Omit<ListVariable, "source">> = {},
): ListVariable & { source: { type: "query" } } => ({
  name: "symbol",
  kind: "list",
  source: {
    type: "query",
    query: "SELECT symbol FROM t",
    ...source,
  },
  sort: "none",
  multi: true,
  includeAll: true,
  all: { mode: "list" },
  selected: "all",
  ...overrides,
})

const rows = (
  columns: { name: string; type: string }[],
  data: (string | number | null)[][],
  truncated = false,
): QueryRows => ({ columns, rows: data, truncated })

const normalize = async (
  result: QueryRows,
  variable: ListVariable & { source: { type: "query" } },
) => {
  const normalized = await normalizeQueryOptions(
    result,
    variable,
    new AbortController().signal,
  )
  if (normalized.kind === "error") throw new Error(normalized.error)
  return normalized
}

describe("normalizeQueryOptions", () => {
  it("quotes text values as SQL literals and keeps the plain text as label", async () => {
    // Given
    const result = rows(
      [
        { name: "symbol", type: "SYMBOL" },
        { name: "name", type: "VARCHAR" },
      ],
      [
        ["EURUSD", "Euro"],
        ["GBPUSD", "Cable"],
      ],
    )

    // When
    const normalized = await normalize(result, queryList())

    // Then
    expect(normalized.options).toEqual([
      { value: "'EURUSD'", label: "EURUSD" },
      { value: "'GBPUSD'", label: "GBPUSD" },
    ])
  })

  it("keeps numeric values bare and uses the chosen column as label", async () => {
    // Given
    const result = rows(
      [
        { name: "id", type: "LONG" },
        { name: "name", type: "VARCHAR" },
      ],
      [
        [1, "one"],
        [2, "two"],
      ],
    )

    // When
    const normalized = await normalize(
      result,
      queryList({ labelColumn: "name" }),
    )

    // Then
    expect(normalized.options).toEqual([
      { value: "1", label: "one" },
      { value: "2", label: "two" },
    ])
  })

  it("writes DECIMAL values as a click does, with the plain number as label", async () => {
    const { options } = await normalize(
      rows([{ name: "price", type: "DECIMAL(10,2)" }], [["1.50"], ["-2.25"]]),
      queryList(),
    )
    expect(options).toEqual([
      { value: "1.50m", label: "1.50" },
      { value: "-2.25m", label: "-2.25" },
    ])
  })

  it("keeps the shape, nulls and SQL type of array options", async () => {
    // Given
    const result: QueryRows = {
      columns: [{ name: "matrix", type: "ARRAY", dim: 2, elemType: "DOUBLE" }],
      rows: [[[[1, 2]]], [[[1], [2]]], [[[1, null]]], [[]]],
      truncated: false,
    }

    // When
    const { options } = await normalize(result, queryList())

    // Then
    expect(options).toEqual([
      { value: "ARRAY[[1,2]]::double[][]", label: "[[1,2]]" },
      { value: "ARRAY[[1],[2]]::double[][]", label: "[[1],[2]]" },
      { value: "ARRAY[[1,null]]::double[][]", label: "[[1,null]]" },
      { value: "ARRAY[]::double[][]", label: "[]" },
    ])
  })

  it("doubles a quote inside a text value", async () => {
    // Given
    const result = rows([{ name: "s", type: "STRING" }], [["O'Hara"]])

    // Then
    expect((await normalize(result, queryList())).options).toEqual([
      { value: "'O''Hara'", label: "O'Hara" },
    ])
  })

  it("drops nulls, dedupes, and reports each with truncation", async () => {
    // Given
    const result = rows(
      [{ name: "s", type: "STRING" }],
      [["a"], [null], ["a"], ["b"]],
      true,
    )

    // When
    const normalized = await normalize(result, queryList())

    // Then
    expect(normalized.options.map((o) => o.label)).toEqual(["a", "b"])
    expect(normalized.warnings).toHaveLength(2)
    expect(normalized.warnings[0]).toBe(
      "The query result is incomplete. Add DISTINCT, a WHERE filter, or a LIMIT.",
    )
    expect(normalized.warnings[1]).toContain("1 duplicate value removed")
    expect(normalized.skippedNulls).toBe(1)
  })

  it.each([
    {
      title: "a NULL next to values that the regex drops",
      data: [
        ["a", "x"],
        [null, "y"],
        ["b", "z"],
      ],
      source: { regex: "^a" },
      labels: ["a"],
      skippedNulls: 1,
    },
    {
      title: "no NULL when only a label is NULL",
      data: [["a", null]],
      source: { labelColumn: "name" },
      labels: ["a"],
      skippedNulls: 0,
    },
    {
      title: "no NULL when a value is empty",
      data: [
        ["a", "x"],
        ["", "y"],
      ],
      source: {},
      labels: ["(empty)", "a"],
      skippedNulls: 0,
    },
    {
      title: "no NULL when only a label is empty",
      data: [
        ["c", ""],
        ["a", "b"],
      ],
      source: { labelColumn: "name" },
      labels: ["b", "c"],
      skippedNulls: 0,
    },
  ])("counts $title", async ({ data, source, labels, skippedNulls }) => {
    // Given
    const result = rows(
      [
        { name: "s", type: "SYMBOL" },
        { name: "name", type: "STRING" },
      ],
      data,
    )

    // When
    const normalized = await normalize(
      result,
      queryList(source, { sort: "alphaAsc" }),
    )

    // Then
    expect(normalized.options.map((o) => o.label)).toEqual(labels)
    expect(normalized.skippedNulls).toBe(skippedNulls)
  })

  it("applies the regex and sort of the variable", async () => {
    // Given
    const result = rows(
      [{ name: "s", type: "SYMBOL" }],
      [["GBPUSD"], ["EURUSD"], ["USDJPY"]],
    )

    // When
    const normalized = await normalize(
      result,
      queryList({ regex: "USD$" }, { sort: "alphaAsc" }),
    )

    // Then
    expect(normalized.options.map((o) => o.value)).toEqual([
      "'EURUSD'",
      "'GBPUSD'",
    ])
  })

  it.each([
    ["INT", -7, "^(-)?[0-9]+$", "-7"],
    ["BYTE", -7, "^(?<value>-)", "error"],
    ["SHORT", -7, "(?<value>)$", "error"],
    ["INT", -7, "^-(?<value>[0-9]+)$", "7"],
    ["LONG", "-9007199254740993", "(?<value>[0-9]+)$", "9007199254740993"],
    ["LONG", "-9007199254740993", "^(?<value>-)", "error"],
    ["FLOAT", 0.1, "^(0)", "0.1f"],
    ["FLOAT", 1.5, "^(?<value>1[.])", "error"],
    ["DOUBLE", 1.5e-7, "^(?<value>.+)$", "1.5e-7"],
    ["DOUBLE", 1.5e-7, "^(?<value>.+e)", "error"],
    ["DOUBLE", -2.5e19, "^-(?<value>[0-9]+)$", "2.5e+19"],
    ["GEOHASH(7b)", "0101010", "^(?<value>.+)$", "##0101010"],
    ["BOOLEAN", true, "^([tf])", "true"],
    ["BOOLEAN", true, "^(?<value>[tf])", "error"],
    ["DECIMAL(10,2)", "-1.50", "^-(?<value>.+)$", "1.50m"],
    ["DECIMAL(10,2)", "-1.50", "^(?<value>-)", "error"],
    ["CHAR", "A", "(?<value>)$", "error"],
    ["CHAR", "A", "^(?<value>A)$", "'A'"],
    ["LONG256", "0x1a", "(?<value>)$", "error"],
    ["LONG256", "0x1a", "^(?<value>0x1a)$", "'0x1a'"],
    ["STRING", "A", "(?<value>)$", "''"],
    ["ARRAY", [1, 2], "^(.1)", "ARRAY[1,2]::double[]"],
    ["ARRAY", [1, 2], "^(?<value>.1)", "error"],
  ])("reads %s %j through %s as %s", async (type, value, regex, literal) => {
    // Given
    const result: QueryRows = {
      columns: [{ name: "v", type, ...(type === "ARRAY" && { dim: 1 }) }],
      rows: [[value]],
      truncated: false,
    }

    // When
    const normalized = await normalizeQueryOptions(
      result,
      queryList({ regex }),
      new AbortController().signal,
    )

    // Then
    expect(normalized).toMatchObject(
      literal === "error"
        ? {
            kind: "error",
            error: `The (?<value>) group in the regex must capture a complete ${type} value. Change the group or remove it.`,
          }
        : { kind: "ready", options: [{ value: literal }] },
    )
  })

  it("returns the filter error and skips the remaining steps", async () => {
    // Given
    filterOptionsWithRegex.mockResolvedValue({
      kind: "error",
      error: "too slow",
    })
    const result = rows([{ name: "s", type: "SYMBOL" }], [["EURUSD"]])

    // When
    const normalized = await normalizeQueryOptions(
      result,
      queryList({ regex: "USD$" }),
      new AbortController().signal,
    )

    // Then
    expect(normalized).toEqual({ kind: "error", error: "too slow" })
  })

  it("propagates a compile error from the real regex filter for an invalid pattern", async () => {
    // Given the real regexFilter implementation and an invalid pattern
    const actual =
      await vi.importActual<typeof import("./regexFilter")>("./regexFilter")
    filterOptionsWithRegex.mockImplementation(actual.filterOptionsWithRegex)
    const result = rows(
      [{ name: "s", type: "SYMBOL" }],
      [["EURUSD"], ["GBPUSD"]],
    )

    // When normalizing with a regex that does not compile
    const normalized = await normalizeQueryOptions(
      result,
      queryList({ regex: "^(EUR|GBP" }),
      new AbortController().signal,
    )

    // Then the compile error is returned instead of unfiltered options
    expect(normalized).toEqual({
      kind: "error",
      error: "The regex does not compile.",
    })
  })
})
