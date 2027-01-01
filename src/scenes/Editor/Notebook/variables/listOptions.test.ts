import { describe, expect, it } from "vitest"
import {
  customListOptions,
  dedupeOptions,
  matchOption,
  parseCustomEntries,
  sortOptions,
} from "./listOptions"

const options = (...values: string[]) =>
  values.map((value) => ({ value, label: value }))

describe("parseCustomEntries", () => {
  it("reads plain values and values with an alias in either case", () => {
    // Given
    const entries = "'EURUSD', 'GBPUSD' as Cable ,, 'USDJPY' AS \"Yen pair\""

    // When
    const parsed = parseCustomEntries(entries)

    // Then
    expect(parsed).toEqual([
      { value: "'EURUSD'", label: "'EURUSD'" },
      { value: "'GBPUSD'", label: "Cable" },
      { value: "'USDJPY'", label: "Yen pair" },
    ])
  })

  it("normalizes whitespace outside quotes and keeps it inside", () => {
    // Given
    const entries = "  'EURUSD'\n as   Euro , 'A  B'\t,  now( )  "

    // When
    const parsed = parseCustomEntries(entries)

    // Then
    expect(parsed).toEqual([
      { value: "'EURUSD'", label: "Euro" },
      { value: "'A  B'", label: "'A  B'" },
      { value: "now( )", label: "now( )" },
    ])
  })

  it("splits entries and aliases only outside nested SQL expressions", () => {
    // Given
    const entries =
      "cast(7 as long), dateadd('d', -1, now()) AS Yesterday, ARRAY[1, 2] as Pair"

    // When
    const parsed = parseCustomEntries(entries)

    // Then
    expect(parsed).toEqual([
      { value: "cast(7 as long)", label: "cast(7 as long)" },
      { value: "dateadd('d', -1, now())", label: "Yesterday" },
      { value: "ARRAY[1, 2]", label: "Pair" },
    ])
  })

  it("keeps commas and the word as inside quotes", () => {
    expect(parseCustomEntries("'a, b' as 'x as y', 'as'")).toEqual([
      { value: "'a, b'", label: "x as y" },
      { value: "'as'", label: "'as'" },
    ])
  })
})

describe("matchOption", () => {
  it("keeps the option when the pattern has no groups", () => {
    expect(matchOption(options("EURUSD")[0], /USD$/)).toEqual(
      options("EURUSD")[0],
    )
  })

  it("removes the option when the pattern does not match", () => {
    expect(matchOption(options("GBPJPY")[0], /USD$/)).toBeNull()
  })

  it("keeps the value for an unnamed group and for a text group alone", () => {
    // Given
    const euro = { value: "EURUSD", label: "Euro" }

    // When
    const unnamed = matchOption(euro, /^(\w{3})/)
    const textOnly = matchOption(euro, new RegExp("^(?<text>\\w{3})"))

    // Then
    expect(unnamed).toEqual(euro)
    expect(textOnly).toEqual({ value: "EURUSD", label: "EUR" })
  })

  it("maps named text and value groups", () => {
    // Given
    const pattern = new RegExp("^(?<text>\\w{3})(?<value>\\w{3})$")

    // When
    const mapped = matchOption(options("EURUSD")[0], pattern)

    // Then
    expect(mapped).toEqual({ value: "USD", label: "EUR" })
  })
})

describe("dedupeOptions", () => {
  it("keeps the first label for a repeated value", () => {
    // Given
    const repeated = [
      { value: "1", label: "one" },
      { value: "1", label: "uno" },
      { value: "2", label: "two" },
    ]

    // When
    const deduped = dedupeOptions(repeated)

    // Then
    expect(deduped).toEqual([
      { value: "1", label: "one" },
      { value: "2", label: "two" },
    ])
  })
})

describe("sortOptions", () => {
  it.each([
    ["9007199254740992", "9007199254740993"],
    ["1.500000000000000001", "1.500000000000000002"],
    ["-1.000000000000000001", "-1.0"],
  ])("orders %s and %s beyond Number precision", (lo, hi) => {
    // Given
    const highFirst = options(hi, lo, "-2")
    const lowFirst = options(lo, hi, "-2")

    // When
    const ascending = sortOptions(highFirst, "numAsc")
    const descending = sortOptions(lowFirst, "numDesc")

    // Then
    expect(ascending).toEqual(options("-2", lo, hi))
    expect(descending).toEqual(options(hi, lo, "-2"))
  })

  it("sorts numerically by value and alphabetically by label", () => {
    expect(sortOptions(options("10", "9", "100"), "numAsc")).toEqual(
      options("9", "10", "100"),
    )
    expect(sortOptions(options("b", "a", "c"), "alphaDesc")).toEqual(
      options("c", "b", "a"),
    )
    expect(sortOptions(options("b", "a"), "none")).toEqual(options("b", "a"))
  })

  it.each([
    {
      title: "mixed numeric and non-numeric values",
      input: ["200", "404", "500", "unknown", "100", "301", "N/A", "20"],
      asc: ["20", "100", "200", "301", "404", "500", "N/A", "unknown"],
      desc: ["500", "404", "301", "200", "100", "20", "N/A", "unknown"],
    },
    {
      title: "empty and whitespace strings alongside numbers",
      input: ["-5", "10", "   ", "", "-1", "2"],
      asc: ["-5", "-1", "2", "10", "", "   "],
      desc: ["10", "2", "-1", "-5", "", "   "],
    },
    {
      title: "decimal SQL literals",
      input: ["10.5m", "2.5m", "100.5m"],
      asc: ["2.5m", "10.5m", "100.5m"],
      desc: ["100.5m", "10.5m", "2.5m"],
    },
    {
      title: "float SQL literals",
      input: ["10.5f", "2.5f", "100.5f"],
      asc: ["2.5f", "10.5f", "100.5f"],
      desc: ["100.5f", "10.5f", "2.5f"],
    },
    {
      title: "quoted numeric literals and quoted non-numeric text",
      input: ["'10'", "'10m'", "'2'", "''", "'100'"],
      asc: ["'2'", "'10'", "'100'", "''", "'10m'"],
      desc: ["'100'", "'10'", "'2'", "''", "'10m'"],
    },
    {
      title: "long SQL literals",
      input: [
        "10L",
        "2L",
        "30L",
        "-5L",
        "9007199254740993L",
        "9007199254740992L",
      ],
      asc: [
        "-5L",
        "2L",
        "10L",
        "30L",
        "9007199254740992L",
        "9007199254740993L",
      ],
      desc: [
        "9007199254740993L",
        "9007199254740992L",
        "30L",
        "10L",
        "2L",
        "-5L",
      ],
    },
    {
      title: "scientific and trailing-dot decimal SQL literals",
      input: [
        "1.5e3m",
        "200m",
        "3e2m",
        "10.m",
        "2.5m",
        "1.500000000000000002e3m",
        "1.500000000000000001e3m",
      ],
      asc: [
        "2.5m",
        "10.m",
        "200m",
        "3e2m",
        "1.5e3m",
        "1.500000000000000001e3m",
        "1.500000000000000002e3m",
      ],
      desc: [
        "1.500000000000000002e3m",
        "1.500000000000000001e3m",
        "1.5e3m",
        "3e2m",
        "200m",
        "10.m",
        "2.5m",
      ],
    },
    {
      title: "scientific double SQL literals alongside durations",
      input: ["1e2d", "20", "3e1d", "10d", "10.5d"],
      asc: ["20", "3e1d", "1e2d", "10.5d", "10d"],
      desc: ["1e2d", "3e1d", "20", "10.5d", "10d"],
    },
    {
      title: "hex SQL literals and non-finite or overflowing values",
      input: [
        "0x10",
        "0x2",
        "-0x5",
        "0x10L",
        "1e400",
        "1e400m",
        "Infinity",
        "NaN",
      ],
      asc: [
        "-0x5",
        "0x2",
        "0x10",
        "0x10L",
        "1e400",
        "1e400m",
        "Infinity",
        "NaN",
      ],
      desc: [
        "0x10",
        "0x10L",
        "0x2",
        "-0x5",
        "1e400",
        "1e400m",
        "Infinity",
        "NaN",
      ],
    },
  ])("orders $title strictly under numeric sort", ({ input, asc, desc }) => {
    // Given
    const items = options(...input)

    // When
    const ascending = sortOptions(items, "numAsc")
    const descending = sortOptions(items, "numDesc")

    // Then
    expect(ascending).toEqual(options(...asc))
    expect(descending).toEqual(options(...desc))
    if (input.every((value) => value.trim() !== "")) {
      const custom = (sort: "numAsc" | "numDesc") =>
        customListOptions({
          name: "v",
          kind: "list",
          source: { type: "custom", entries: input.join(", ") },
          sort,
          multi: true,
          includeAll: true,
          all: { mode: "list" },
          selected: "all",
        })
      expect(custom("numAsc")).toEqual(options(...asc))
      expect(custom("numDesc")).toEqual(options(...desc))
    }
  })
})
