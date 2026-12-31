import { describe, expect, it } from "vitest"
import { createListVariable } from "../variables/variableDrafts"
import { normalizeQueryOptions } from "../variables/options/normalizeQueryOptions"
import { isLiteralListSelection } from "../variables/queryChecks"
import {
  boundColumnProblem,
  mergePicks,
  pickLiteral,
  pickOf,
  pickOfParams,
  type PickSource,
} from "./selection"

const statement = (
  columns: [string, string][],
  rows: unknown[][],
): PickSource => ({
  columns: columns.map(([name, type]) => ({ name, type })),
  rows,
})

// Trades as QuestDB sends them: LONG and DECIMAL as text, timestamps as ISO
// text, NULL as null.
const trades = statement(
  [
    ["desk", "SYMBOL"],
    ["id", "LONG"],
    ["price", "DECIMAL(10,2)"],
    ["ts", "TIMESTAMP"],
    ["qty", "DOUBLE"],
  ],
  [
    ["d1", "9007199254740993", "1.50", "2026-01-01T09:00:00.000000Z", 2],
    ["d1", "9007199254740993", "1.50", "2026-01-01T10:00:00.000000Z", 3],
    [null, "7", "2.25", "2026-01-01T11:00:00.000000Z", 4],
  ],
)

describe("pickLiteral", () => {
  it("writes the drawn column of a single row, typed by its column", () => {
    // Given / When / Then
    expect(pickLiteral(pickOf(0, [0], 0), undefined, [trades])).toBe("'d1'")
    expect(pickLiteral(pickOf(0, [0], 4), undefined, [trades])).toBe("2")
  })

  it("writes the bound column instead of the drawn one", () => {
    // Given a mark drawn from the desk column
    const pick = pickOf(0, [2], 0)

    // When / Then the bound column of its row is written
    expect(pickLiteral(pick, "qty", [trades])).toBe("4")
  })

  it("uses the current named click column and writes nothing after a rename", () => {
    const pick = pickOf(0, [0], 1)
    const reordered = statement(
      [
        ["qty", "DOUBLE"],
        ["desk", "SYMBOL"],
      ],
      [[42, "A"]],
    )
    const renamed = statement(
      [
        ["renamed", "DOUBLE"],
        ["desk", "SYMBOL"],
      ],
      [[42, "A"]],
    )
    expect(pickLiteral(pick, "qty", [reordered])).toBe("42")
    expect(pickLiteral(pick, "qty", [renamed])).toBeUndefined()
    expect(boundColumnProblem("qty", [renamed])).toBe(
      'Click column "qty" not found.',
    )
  })

  it("writes the value all rows of a mark agree on", () => {
    // Given a mark drawn from the first two rows
    const pick = pickOf(0, [0, 1], 0)

    // When / Then
    expect(pickLiteral(pick, undefined, [trades])).toBe("'d1'")
    expect(pickLiteral(pick, "id", [trades])).toBe("9007199254740993")
  })

  it("writes nothing when the rows of a mark disagree", () => {
    // Given a mark drawn from two rows with different times
    const pick = pickOf(0, [0, 1], 0)

    // When / Then
    expect(pickLiteral(pick, "ts", [trades])).toBeUndefined()
    expect(pickLiteral(pickOf(0, [1, 2], 0), undefined, [trades])).toBe(
      undefined,
    )
  })

  it("writes NULL for a NULL value", () => {
    expect(pickLiteral(pickOf(0, [2], 0), undefined, [trades])).toBe("null")
  })

  it("keeps a LONG past 2^53 exact and unquoted", () => {
    expect(pickLiteral(pickOf(0, [0], 1), undefined, [trades])).toBe(
      "9007199254740993",
    )
  })

  it("writes a DECIMAL as a decimal literal", () => {
    expect(pickLiteral(pickOf(0, [0], 2), undefined, [trades])).toBe("1.50m")
  })

  it.each([
    { dim: undefined, value: [[1, 2]], literal: "ARRAY[[1,2]]" },
    { dim: 1, value: [1, 2.5], literal: "ARRAY[1,2.5]::double[]" },
    {
      dim: 2,
      value: [
        [1e25, null],
        [4, 5],
      ],
      literal: "ARRAY[[1e+25,null],[4,5]]::double[][]",
    },
    { dim: 3, value: [], literal: "ARRAY[]::double[][][]" },
    { dim: 1, value: [null], literal: "ARRAY[null]::double[]" },
  ])(
    "keeps a selected numeric array as a SQL array ($literal)",
    ({ dim, value, literal }) => {
      // Given the dimensionality and numeric elements reported by QuestDB
      const columns = [
        { name: "sample", type: "ARRAY", dim, elemType: "DOUBLE" },
      ]
      // When a click selects the column
      const picked = pickLiteral(pickOf(0, [0], 0), undefined, [
        { columns, rows: [[value]] },
      ])
      // Then the variable expression retains its element type and dimensionality
      expect(picked).toBe(literal)
    },
  )

  // Values as QuestDB sends them, and the literals that it finds them by with
  // `=`, both read from a server.
  it.each([
    ["BOOLEAN", false, "false"],
    ["BYTE", -128, "-128"],
    ["SHORT", 32767, "32767"],
    ["INT", -2147483647, "-2147483647"],
    ["LONG", "9007199254740993", "9007199254740993"],
    ["FLOAT", 0.1, "0.1f"],
    ["FLOAT", -1.5e-7, "-1.5e-7f"],
    ["FLOAT", 3.4e38, "3.4e+38f"],
    ["DOUBLE", 0.1, "0.1"],
    ["DOUBLE", -1e300, "-1e+300"],
    ["DOUBLE", -2.5e19, "-2.5e+19"],
    ["DOUBLE", 0.000001234567890123456, "0.000001234567890123456"],
    ["DECIMAL(10,2)", "-0.01", "-0.01m"],
    ["CHAR", "'", "''''"],
    ["CHAR", "", "null"],
    ["STRING", "", "''"],
    ["VARCHAR", "O'Hara", "'O''Hara'"],
    ["SYMBOL", "42", "'42'"],
    ["DATE", "2026-01-01T00:00:00.123Z", "'2026-01-01T00:00:00.123Z'"],
    [
      "TIMESTAMP",
      "2026-01-01T09:00:00.123456Z",
      "'2026-01-01T09:00:00.123456Z'",
    ],
    [
      "TIMESTAMP_NS",
      "2026-01-01T09:00:00.123456789Z",
      "'2026-01-01T09:00:00.123456789Z'",
    ],
    [
      "UUID",
      "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
      "'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'",
    ],
    ["IPv4", "10.0.0.1", "'10.0.0.1'"],
    ["LONG256", "0x1234567890abcdef", "'0x1234567890abcdef'"],
    ["LONG256", "", "null"],
    ["GEOHASH(4c)", "u33d", "'u33d'"],
    ["GEOHASH(7b)", "0101010", "##0101010"],
    ["ARRAY", [0.1, null], "ARRAY[0.1,null]::double[]"],
    ["ARRAY", [2.5e19, -2.5e19], "ARRAY[2.5e+19,-2.5e+19]::double[]"],
    ["ARRAY", null, "null::double[]"],
  ])(
    "writes the %s %j as %s, for a click and in a list",
    async (type, value, literal) => {
      // Given a column of the type
      const columns = [{ name: "v", type, ...(type === "ARRAY" && { dim: 1 }) }]
      const list = {
        ...createListVariable("v"),
        source: { type: "query" as const, query: "SELECT v FROM t" },
      }

      // When a click selects the value, and a list has it
      const picked = pickLiteral(pickOf(0, [0], 0), undefined, [
        { columns, rows: [[value]] },
      ])
      const listed = await normalizeQueryOptions(
        { columns, rows: [[value]], truncated: false },
        list,
        new AbortController().signal,
      )

      // Then both write the same, but a list leaves a NULL out
      expect(picked).toBe(literal)
      expect(listed).toMatchObject({
        options: literal.startsWith("null") ? [] : [{ value: literal }],
      })
      // And only an array, which has a cast, is checked before it is used. The
      // server skips these spaces around a literal, and no other one.
      const isLiteral = (value: string) =>
        isLiteralListSelection([{ value, label: "" }])
      expect(isLiteral(literal)).toBe(type !== "ARRAY")
      expect(isLiteral(` \t\r\n${literal}\n\r\t `)).toBe(type !== "ARRAY")
      expect(isLiteral(`${literal}\u00a0`)).toBe(false)
    },
  )

  it("writes a TIMESTAMP as its quoted timestamp text", () => {
    expect(pickLiteral(pickOf(0, [1], 3), undefined, [trades])).toBe(
      "'2026-01-01T10:00:00.000000Z'",
    )
  })

  it("writes nothing without a column to write", () => {
    // Given a mark drawn from no column (an edge, a total)
    const edge = pickOf(0, [0])

    // When / Then: unbound, or bound to a column the statement lacks
    expect(pickLiteral(edge, undefined, [trades])).toBeUndefined()
    expect(pickLiteral(edge, "nope", [trades])).toBeUndefined()
    expect(pickLiteral(undefined, "desk", [trades])).toBeUndefined()
    expect(pickLiteral(pickOf(0, [], 0), undefined, [trades])).toBeUndefined()
  })

  it("writes nothing for rows or statements that are not there", () => {
    expect(pickLiteral(pickOf(0, [9], 0), undefined, [trades])).toBeUndefined()
    expect(pickLiteral(pickOf(1, [0], 0), undefined, [trades])).toBeUndefined()
    expect(pickLiteral(pickOf(0, [0], 0), undefined, [null])).toBeUndefined()
  })

  it("types the value by its own statement's column", () => {
    // Given two statements with a same-named column of different types
    const asText = statement([["id", "VARCHAR"]], [["42"]])
    const asLong = statement([["id", "LONG"]], [["42"]])

    // When / Then each pick is typed by its statement
    expect(pickLiteral(pickOf(0, [0]), "id", [asText, asLong])).toBe("'42'")
    expect(pickLiteral(pickOf(1, [0]), "id", [asText, asLong])).toBe("42")
  })
})

describe("mergePicks", () => {
  it("joins the rows of picks of one statement and column", () => {
    expect(mergePicks(pickOf(0, [1], 2), pickOf(0, [3], 2))).toEqual({
      statement: 0,
      rows: [1, 3],
      column: 2,
    })
    expect(mergePicks(undefined, pickOf(0, [3], 2))).toEqual(pickOf(0, [3], 2))
  })

  it("drops the drawn column, or the pick, when they differ", () => {
    expect(mergePicks(pickOf(0, [1], 2), pickOf(0, [3], 1))).toEqual({
      statement: 0,
      rows: [1, 3],
    })
    expect(mergePicks(pickOf(0, [1], 2), pickOf(1, [3], 2))).toBeUndefined()
  })
})

describe("pickOfParams", () => {
  it("reads the pick a clicked item carries", () => {
    expect(
      pickOfParams({
        data: { name: "d1", pick: { statement: 0, rows: [1], column: 0 } },
      }),
    ).toEqual(pickOf(0, [1], 0))
  })

  it("prefers the pick worked out for the click", () => {
    expect(
      pickOfParams({
        data: ["d1", 3],
        pick: { statement: 0, rows: [2], column: 0 },
      }),
    ).toEqual(pickOf(0, [2], 0))
  })

  it("never takes a label, a name or a value for a pick", () => {
    expect(pickOfParams({ data: { name: "d1", value: 3 } })).toBeUndefined()
    expect(pickOfParams({ data: ["d1", 3] })).toBeUndefined()
    expect(
      pickOfParams({ data: { pick: { statement: -1, rows: [0] } } }),
    ).toBeUndefined()
  })
})

describe("boundColumnProblem", () => {
  it("reports a bound column no statement returns", () => {
    expect(boundColumnProblem("nope", [null, trades])).toBe(
      'Click column "nope" not found.',
    )
    expect(boundColumnProblem("qty", [null, trades])).toBeUndefined()
    expect(boundColumnProblem(undefined, [trades])).toBeUndefined()
    expect(boundColumnProblem("nope", [null])).toBeUndefined()
  })
})
