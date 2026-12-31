import { describe, expect, it, vi } from "vitest"
import {
  QWP_COLUMN_TYPE,
  QWP_INTERVAL_UNIT,
  type QwpResultValue,
} from "@questdb/browser-client"
import {
  cellFormatter,
  columnDefinition,
  epochFormatter,
  formatDecimal,
  formatEpoch,
  formatGeohash,
  formatIPv4,
  formatLong128,
  formatLong256,
  formatUuid,
  QwpUnsupportedColumnError,
  shortestFloat32,
  type ExecCell,
} from "./format"

const big = (value: string | number) => BigInt(value)

// Values QuestDB returned for the same rows over QWP and `/exec`.
describe("epoch formatting", () => {
  it.each([
    ["1704164645123456", "micros", "2024-01-02T03:04:05.123456Z"],
    ["-1", "micros", "1969-12-31T23:59:59.999999Z"],
    ["0", "micros", "1970-01-01T00:00:00.000000Z"],
    ["253402300799999999", "micros", "9999-12-31T23:59:59.999999Z"],
    ["253402300800000000", "micros", "10000-01-01T00:00:00.000000Z"],
    ["1704164645123456789", "nanos", "2024-01-02T03:04:05.123456789Z"],
    ["-2208988799999999999", "nanos", "1900-01-01T00:00:00.000000001Z"],
    ["9223372036854775807", "nanos", "2262-04-11T23:47:16.854775807Z"],
    ["1704164645123", "millis", "2024-01-02T03:04:05.123Z"],
    ["-60576249599999", "millis", "0050-06-01T00:00:00.001Z"],
    ["-62135596800000", "millis", "0001-01-01T00:00:00.000Z"],
  ] as const)("formats %s %s as %s", (value, unit, expected) => {
    expect(formatEpoch(big(value), unit)).toBe(expected)
  })

  it("prints years before 1 as QuestDB does", () => {
    // Year 0 prints as 1, and a negative year is padded by its magnitude.
    expect(formatEpoch(big("-62167219200000"), "millis")).toBe(
      "0001-01-01T00:00:00.000Z",
    )
    expect(formatEpoch(big("-62198755200000"), "millis")).toBe(
      "000-1-01-01T00:00:00.000Z",
    )
  })

  it("formats values of other days after one it cached", () => {
    const format = epochFormatter("micros")
    expect(format(big("86399999999"))).toBe("1970-01-01T23:59:59.999999Z")
    expect(format(big("86400000000"))).toBe("1970-01-02T00:00:00.000000Z")
    expect(format(big("-86400000000"))).toBe("1969-12-31T00:00:00.000000Z")
    expect(format(big("86400000001"))).toBe("1970-01-02T00:00:00.000001Z")
  })

  it("agrees with Date across the range Date covers", () => {
    const format = epochFormatter("millis")
    for (let millis = -8.64e15; millis <= 8.64e15; millis += 7.77e13 + 13_579) {
      const iso = new Date(millis).toISOString()
      if (!/^\d{4}-/.test(iso)) continue
      expect(format(BigInt(millis))).toBe(iso)
    }
  })
})

describe("FLOAT values", () => {
  it.each([
    [0.10000000149011612, 0.1],
    [1.0000000116860974e-7, 1e-7],
    [123456792, 123456790],
    [16777216, 16777216],
    [0.0010000000474974513, 0.001],
    [9999999, 9999999],
    [1, 1],
    // As `/exec` prints them: a tie, which rounds up
    [Math.fround(277981.875), 277981.88],
    [Math.fround(-277981.875), -277981.88],
    // both ends of the range computed without printing
    [Math.fround(1e-14), 1e-14],
    [Math.fround(1e22), 1e22],
    // and outside it
    [Math.fround(1e-20), 1e-20],
    [Math.fround(3e30), 3e30],
    // next to, and at, a power of ten
    [Math.fround(1000.00006103515625), 1000.00006],
    [Math.fround(1e10), 1e10],
    [Math.fround(8956.29), 8956.29],
  ])("reads %d as %d", (value, expected) => {
    expect(shortestFloat32(value)).toBe(expected)
  })

  // The language leaves the precision of Math.log10() to the engine.
  it.each([0, -0.5, 0.5])(
    "agrees with the digits toPrecision() prints, Math.log10() off by %d",
    (skew) => {
      // Given: the shortest rounding that reads back, found by printing each
      const printed = (value: number) => {
        let low = 1
        let high = 9
        while (low < high) {
          const middle = (low + high) >> 1
          if (Math.fround(Number(value.toPrecision(middle))) === value)
            high = middle
          else low = middle + 1
        }
        return Number(value.toPrecision(low))
      }
      const log10 = Math.log10
      const spy = vi
        .spyOn(Math, "log10")
        .mockImplementation((x) => log10(x) + skew)
      const view = new DataView(new ArrayBuffer(4))
      try {
        for (let bits = 1; bits < 0x7f800000; bits += 0x00004f1b) {
          // When
          view.setUint32(0, bits)
          const value = view.getFloat32(0)

          // Then
          expect(shortestFloat32(value)).toBe(printed(value))
          expect(shortestFloat32(-value)).toBe(-printed(value))
        }
      } finally {
        spy.mockRestore()
      }
    },
  )

  it("reads every float back as itself", () => {
    const view = new DataView(new ArrayBuffer(4))
    for (let bits = 1; bits < 0x7f800000; bits += 0x00123457) {
      view.setUint32(0, bits)
      const value = view.getFloat32(0)
      expect(Math.fround(shortestFloat32(value))).toBe(value)
    }
  })

  it("keeps negative zero", () => {
    expect(Object.is(shortestFloat32(-0), -0)).toBe(true)
  })
})

describe("value formatting", () => {
  it.each([
    [[big(1), big(0), big(0), big(0)], "0x01"],
    [[big(0), big(0), big(0), big(0)], "0x00"],
    [[big(-1), big(-1), big(-1), big(-1)], "0x" + "f".repeat(64)],
    [[big(1), big(2), big(0), big(0)], "0x020000000000000001"],
    [[big(0x123), big(0), big(0), big(0)], "0x0123"],
  ])("formats LONG256 %s", (words, expected) => {
    expect(
      formatLong256({
        words: words as [bigint, bigint, bigint, bigint],
      }),
    ).toBe(expected)
  })

  it.each([
    [big(1), big(2), "0x020000000000000001"],
    [big(1), big(0), "0x01"],
    [big(0), big(0), "0x00"],
    [big(0x123), big(0), "0x0123"],
    // the halves are signed, and print as the bits they hold
    [big(-1), big(-1), "0x" + "f".repeat(32)],
    [big(-1), big(0), "0xffffffffffffffff"],
    [big("-9223372036854775808"), big(7), "0x078000000000000000"],
    [big(0), big("-9223372036854775808"), "0x80000000000000000000000000000000"],
  ])("formats LONG128 %s, %s like a LONG256", (low, high, expected) => {
    expect(formatLong128({ low, high })).toBe(expected)
    expect(formatLong256({ words: [low, high, big(0), big(0)] })).toBe(expected)
  })

  it("formats a UUID", () => {
    expect(
      formatUuid({
        high: big("1229782938533638963"),
        low: big("4919150517987661141"),
      }),
    ).toBe("11111111-2222-3333-4444-555555555555")
    expect(formatUuid({ high: big(0), low: big(1) })).toBe(
      "00000000-0000-0000-0000-000000000001",
    )
  })

  it("formats an IPv4 address from its signed value", () => {
    expect(formatIPv4(-1062731519)).toBe("192.168.1.1")
    expect(formatIPv4(1)).toBe("0.0.0.1")
    expect(formatIPv4(-1)).toBe("255.255.255.255")
  })

  it.each([
    [big(27364744), 25, "u33d8"],
    [big(26), 5, "u"],
    [big(0), 25, "00000"],
    [big(85), 7, "1010101"],
    [big(1), 7, "0000001"],
    // Above 30 bits, as QuestDB stores and `/exec` prints them
    [big("0x47eafd"), 31, "0000000010001111110101011111101"],
    [big("0x7ab24eefd"), 35, "ypk9vrx"],
    [big("0xdab03d587"), 37, "0110110101011000000111101010110000111"],
    [big("0x8c12ca312d"), 40, "jh9dnd9e"],
    [
      big("0x129c6cc5b04174"),
      53,
      "10010100111000110110011000101101100000100000101110100",
    ],
    [
      big("0x3920e163b93428"),
      54,
      "111001001000001110000101100011101110010011010000101000",
    ],
    [big("0x52391c3deca51"), 55, "193k71xxkkj"],
    [big("0xee77c6f3b61a2da"), 60, "xtvwewxq38qu"],
  ])("formats geohash %s of %d bits as %s", (bits, precisionBits, expected) => {
    expect(formatGeohash({ bits, precisionBits })).toBe(expected)
  })

  it.each([
    [big(123456), 3, "123.456"],
    [big(150), 2, "1.50"],
    [big(-1), 10, "-0.0000000001"],
    [big(0), 10, "0.0000000000"],
    [big(42), 0, "42"],
    [big(-1000), 3, "-1.000"],
    [big("-100000000000000000000"), 20, "-1.00000000000000000000"],
    [
      big("1234567890123456789012345678901234567890"),
      20,
      "12345678901234567890.12345678901234567890",
    ],
  ])("formats decimal %s with scale %d", (unscaled, scale, expected) => {
    expect(formatDecimal({ unscaled, scale })).toBe(expected)
  })
})

const format = (
  type: number,
  value: Parameters<ReturnType<typeof cellFormatter>>[0],
) => cellFormatter({ name: "c", type: type as never })(value)

describe("cells", () => {
  it("passes values through that JSON carries as they are", () => {
    expect(format(QWP_COLUMN_TYPE.BOOLEAN, true)).toBe(true)
    expect(format(QWP_COLUMN_TYPE.INT, null)).toBe(null)
    expect(format(QWP_COLUMN_TYPE.VARCHAR, "vc ✓")).toBe("vc ✓")
    expect(format(QWP_COLUMN_TYPE.STRING, "st ✓")).toBe("st ✓")
    expect(format(QWP_COLUMN_TYPE.STRING, null)).toBe(null)
    expect(format(QWP_COLUMN_TYPE.SYMBOL, "")).toBe("")
  })

  it("sends LONG as decimal text", () => {
    expect(format(QWP_COLUMN_TYPE.LONG, big("9007199254740993"))).toBe(
      "9007199254740993",
    )
    expect(format(QWP_COLUMN_TYPE.LONG, null)).toBe(null)
  })

  it("sends NaN and infinities as null", () => {
    expect(format(QWP_COLUMN_TYPE.DOUBLE, Number.NaN)).toBe(null)
    expect(format(QWP_COLUMN_TYPE.DOUBLE, Number.NEGATIVE_INFINITY)).toBe(null)
    expect(format(QWP_COLUMN_TYPE.FLOAT, Number.POSITIVE_INFINITY)).toBe(null)
    expect(format(QWP_COLUMN_TYPE.DOUBLE, 0.30000000000000004)).toBe(
      0.30000000000000004,
    )
  })

  it("sends the zero CHAR and a null LONG256 as empty text", () => {
    expect(format(QWP_COLUMN_TYPE.CHAR, "\u0000")).toBe("")
    expect(format(QWP_COLUMN_TYPE.CHAR, "z")).toBe("z")
    expect(format(QWP_COLUMN_TYPE.LONG256, null)).toBe("")
  })

  it("sends BINARY as an empty array, as `/exec` does", () => {
    expect(format(QWP_COLUMN_TYPE.BINARY, new Uint8Array([1, 2]))).toEqual([])
    // what QuestDB sends for a value when the query omits BINARY bytes
    expect(format(QWP_COLUMN_TYPE.BINARY, new Uint8Array(0))).toEqual([])
    expect(format(QWP_COLUMN_TYPE.BINARY, null)).toEqual([])
  })

  it("nests arrays by their dimensions", () => {
    expect(
      format(QWP_COLUMN_TYPE.DOUBLE_ARRAY, {
        dimensions: [2, 2],
        values: [1, 2, 3, 4],
      }),
    ).toEqual([
      [1, 2],
      [3, 4],
    ])
    expect(
      format(QWP_COLUMN_TYPE.DOUBLE_ARRAY, {
        dimensions: [3],
        values: [1.5, Number.NaN, 3],
      }),
    ).toEqual([1.5, null, 3])
    expect(
      format(QWP_COLUMN_TYPE.DOUBLE_ARRAY, { dimensions: [2, 0], values: [] }),
    ).toEqual([])
    expect(format(QWP_COLUMN_TYPE.DOUBLE_ARRAY, null)).toBe(null)
    expect(
      format(QWP_COLUMN_TYPE.LONG_ARRAY, {
        dimensions: [2],
        values: [big(7), big("-9223372036854775808")],
      }),
    ).toEqual([7, null])
  })

  it("formats temporal and other text values, and their nulls", () => {
    expect(format(QWP_COLUMN_TYPE.TIMESTAMP, big("1704164645123456"))).toBe(
      "2024-01-02T03:04:05.123456Z",
    )
    expect(format(QWP_COLUMN_TYPE.DATE, null)).toBe(null)
    expect(format(QWP_COLUMN_TYPE.IPV4, null)).toBe(null)
    expect(format(QWP_COLUMN_TYPE.UUID, null)).toBe(null)
    expect(format(QWP_COLUMN_TYPE.GEOHASH, null)).toBe(null)
    expect(format(QWP_COLUMN_TYPE.DECIMAL64, null)).toBe(null)
  })

  it("sends every value of an untyped NULL column as null", () => {
    expect(format(QWP_COLUMN_TYPE.NULL, null)).toBe(null)
  })

  it("rejects a column type it cannot render", () => {
    expect(() => cellFormatter({ name: "c", type: 0x7f as never })).toThrow(
      QwpUnsupportedColumnError,
    )
  })
})

type ColumnType = keyof typeof QWP_COLUMN_TYPE

// A value as QuestDB sends it over QWP, and the cell `/exec` sends for it.
type Cell = [qwp: QwpResultValue, exec: ExecCell]

// A value and the NULL of each column type, as QuestDB returned them over QWP
// and over `/exec` (`src=con`) for the same SQL. QuestDB has no NULL BOOLEAN,
// BYTE or SHORT. No SQL returns a LONG array: `/exec` writes its elements as
// numbers (ArrayTypeDriver.appendLongFromArrayToSink).
const cellsByType: Record<ColumnType, { value: Cell; nullValue?: Cell }> = {
  BOOLEAN: { value: [true, true] },
  BYTE: { value: [-128, -128] },
  SHORT: { value: [-32768, -32768] },
  INT: { value: [-2147483647, -2147483647], nullValue: [null, null] },
  LONG: {
    value: [big("9007199254740993"), "9007199254740993"],
    nullValue: [null, null],
  },
  FLOAT: { value: [0.10000000149011612, 0.1], nullValue: [null, null] },
  DOUBLE: { value: [-1.5e300, -1.5e300], nullValue: [null, null] },
  SYMBOL: { value: ["sym", "sym"], nullValue: [null, null] },
  TIMESTAMP: {
    value: [big("1704164645123456"), "2024-01-02T03:04:05.123456Z"],
    nullValue: [null, null],
  },
  DATE: {
    value: [big("1704164645123"), "2024-01-02T03:04:05.123Z"],
    nullValue: [null, null],
  },
  UUID: {
    value: [
      { low: big("4919150517987661141"), high: big("1229782938533638963") },
      "11111111-2222-3333-4444-555555555555",
    ],
    nullValue: [null, null],
  },
  // `/exec` cannot send a LONG128: the console shows it in hex, as a LONG256.
  LONG128: {
    value: [{ low: big(1), high: big(2) }, "0x020000000000000001"],
    nullValue: [null, null],
  },
  LONG256: {
    value: [
      { words: [big(1), big(2), big(0), big(0)] },
      "0x020000000000000001",
    ],
    nullValue: [null, ""],
  },
  GEOHASH: {
    value: [{ bits: big(27364744), precisionBits: 25 }, "u33d8"],
    nullValue: [null, null],
  },
  VARCHAR: { value: ["vc ✓", "vc ✓"], nullValue: [null, null] },
  TIMESTAMP_NANOS: {
    value: [big("1704164645123456789"), "2024-01-02T03:04:05.123456789Z"],
    nullValue: [null, null],
  },
  DOUBLE_ARRAY: {
    value: [
      { dimensions: [2, 2], values: [1.5, 2, 3, 4.5] },
      [
        [1.5, 2],
        [3, 4.5],
      ],
    ],
    nullValue: [null, null],
  },
  LONG_ARRAY: {
    value: [{ dimensions: [2], values: [big(7), big(-9)] }, [7, -9]],
    nullValue: [null, null],
  },
  DECIMAL64: {
    value: [{ unscaled: big(-1234), scale: 2 }, "-12.34"],
    nullValue: [null, null],
  },
  DECIMAL128: {
    value: [
      { unscaled: big("1234567890123456789"), scale: 6 },
      "1234567890123.456789",
    ],
    nullValue: [null, null],
  },
  DECIMAL256: {
    value: [
      {
        unscaled: big("-1234567890123456789012345678901234567890"),
        scale: 20,
      },
      "-12345678901234567890.12345678901234567890",
    ],
    nullValue: [null, null],
  },
  // The zero char is CHAR's NULL.
  CHAR: { value: ["z", "z"], nullValue: ["\u0000", ""] },
  // QWP queries leave the bytes out, so a value arrives empty.
  BINARY: { value: [new Uint8Array(0), []], nullValue: [null, []] },
  IPV4: { value: [-1062731519, "192.168.1.1"], nullValue: [null, null] },
  INTERVAL: {
    value: [
      {
        lo: big("1704164645123456"),
        hi: big("1704164645987654"),
        unit: QWP_INTERVAL_UNIT.MICROS,
      },
      "('2024-01-02T03:04:05.123Z', '2024-01-02T03:04:05.987Z')",
    ],
    nullValue: [null, null],
  },
  // The type of the NULL literal has no other value.
  NULL: { value: [null, null] },
  STRING: { value: ["st ✓", "st ✓"], nullValue: [null, null] },
}

// Every type the QWP client names, so that a type it adds fails here until it
// has a row above.
describe("cells of every column type", () => {
  const types = Object.keys(QWP_COLUMN_TYPE) as ColumnType[]
  const nullCases = types.flatMap((type) => {
    const nullValue = cellsByType[type]?.nullValue
    return nullValue ? [[type, ...nullValue] as const] : []
  })

  it.each(types)("formats a %s value as /exec sends it", (type) => {
    // Given a value of the type as QuestDB sends it over QWP
    const [value, exec] = cellsByType[type].value

    // When the console formats it
    const cell = format(QWP_COLUMN_TYPE[type], value)

    // Then it is the cell /exec sends for the same value
    expect(cell).toStrictEqual(exec)
  })

  it.each(nullCases)(
    "formats a %s NULL as /exec sends it",
    (type, value, exec) => {
      // Given the NULL of the type as QuestDB sends it over QWP
      // When the console formats it
      const cell = format(QWP_COLUMN_TYPE[type], value)

      // Then it is the cell /exec sends for a NULL
      expect(cell).toStrictEqual(exec)
    },
  )
})

describe("INTERVAL cells", () => {
  const { MICROS, NANOS, RAW } = QWP_INTERVAL_UNIT

  // Values QuestDB returned for the same rows over QWP and `/exec`: each bound
  // quoted, timestamps cut to the millisecond whatever their unit.
  it.each([
    [
      MICROS,
      "1704164645123456",
      "1704164645987654",
      "('2024-01-02T03:04:05.123Z', '2024-01-02T03:04:05.987Z')",
    ],
    [
      MICROS,
      "-2194729076543211",
      "-1",
      "('1900-06-15T01:02:03.456Z', '1969-12-31T23:59:59.999Z')",
    ],
    [
      MICROS,
      "-1001",
      "-999",
      "('1969-12-31T23:59:59.998Z', '1969-12-31T23:59:59.999Z')",
    ],
    [
      MICROS,
      "-62198755200000000",
      "-62167219200000000",
      "('000-1-01-01T00:00:00.000Z', '0001-01-01T00:00:00.000Z')",
    ],
    [
      MICROS,
      "253402300799999999",
      "253402300800000000",
      "('9999-12-31T23:59:59.999Z', '10000-01-01T00:00:00.000Z')",
    ],
    [
      NANOS,
      "1704164645123456789",
      "1704164645999999999",
      "('2024-01-02T03:04:05.123Z', '2024-01-02T03:04:05.999Z')",
    ],
    [
      NANOS,
      "-2194729076543210877",
      "-999999",
      "('1900-06-15T01:02:03.456Z', '1969-12-31T23:59:59.999Z')",
    ],
    [
      NANOS,
      "-1000001",
      "-1000000",
      "('1969-12-31T23:59:59.998Z', '1969-12-31T23:59:59.999Z')",
    ],
    [RAW, "1", "3", "('1', '3')"],
    // An INT NULL bound of the `lo:hi` range
    [RAW, "-2147483648", "3", "('-2147483648', '3')"],
  ] as const)("formats unit %d bounds %s and %s", (unit, lo, hi, expected) => {
    expect(
      format(QWP_COLUMN_TYPE.INTERVAL, { lo: big(lo), hi: big(hi), unit }),
    ).toBe(expected)
  })

  it("sends a NULL interval as null and a NULL bound as a bare null", () => {
    expect(format(QWP_COLUMN_TYPE.INTERVAL, null)).toBe(null)
    // No SQL function returns a NULL bound; Interval.toSink() prints it
    // unquoted.
    expect(
      format(QWP_COLUMN_TYPE.INTERVAL, {
        lo: big("-9223372036854775808"),
        hi: big(1000),
        unit: MICROS,
      }),
    ).toBe("(null, '1970-01-01T00:00:00.001Z')")
    expect(
      format(QWP_COLUMN_TYPE.INTERVAL, {
        lo: big(1),
        hi: big("-9223372036854775808"),
        unit: RAW,
      }),
    ).toBe("('1', null)")
  })
})

describe("column definitions", () => {
  it.each([
    [{ type: QWP_COLUMN_TYPE.TIMESTAMP_NANOS }, "TIMESTAMP_NS"],
    [{ type: QWP_COLUMN_TYPE.INTERVAL }, "INTERVAL"],
    [{ type: QWP_COLUMN_TYPE.LONG128 }, "LONG128"],
    // `/exec` reports the type of the NULL and NaN literals as STRING.
    [{ type: QWP_COLUMN_TYPE.NULL }, "STRING"],
    [{ type: QWP_COLUMN_TYPE.IPV4 }, "IPv4"],
    [{ type: QWP_COLUMN_TYPE.GEOHASH, precisionBits: 25 }, "GEOHASH(5c)"],
    [{ type: QWP_COLUMN_TYPE.GEOHASH, precisionBits: 7 }, "GEOHASH(7b)"],
    [{ type: QWP_COLUMN_TYPE.VARCHAR }, "VARCHAR"],
    // QWP version 3 keeps STRING apart from VARCHAR
    [{ type: QWP_COLUMN_TYPE.STRING }, "STRING"],
    // and names each DECIMAL column's precision
    [
      { type: QWP_COLUMN_TYPE.DECIMAL64, precision: 1, scale: 0 },
      "DECIMAL(1,0)",
    ],
    [
      { type: QWP_COLUMN_TYPE.DECIMAL64, precision: 10, scale: 2 },
      "DECIMAL(10,2)",
    ],
    [
      { type: QWP_COLUMN_TYPE.DECIMAL128, precision: 19, scale: 0 },
      "DECIMAL(19,0)",
    ],
    [
      { type: QWP_COLUMN_TYPE.DECIMAL256, precision: 76, scale: 76 },
      "DECIMAL(76,76)",
    ],
    // which version 1 does not: the widest precision of each width stands in
    [{ type: QWP_COLUMN_TYPE.DECIMAL64, scale: 3 }, "DECIMAL(18,3)"],
    [{ type: QWP_COLUMN_TYPE.DECIMAL128, scale: 10 }, "DECIMAL(38,10)"],
    [{ type: QWP_COLUMN_TYPE.DECIMAL256, scale: 20 }, "DECIMAL(76,20)"],
  ])("names %o %s", (column, type) => {
    expect(columnDefinition({ name: "c", ...column })).toEqual({
      name: "c",
      type,
    })
  })

  it("describes arrays by their dimensions and element type", () => {
    expect(
      columnDefinition({ name: "a", type: QWP_COLUMN_TYPE.DOUBLE_ARRAY }, 2),
    ).toEqual({ name: "a", type: "ARRAY", dim: 2, elemType: "DOUBLE" })
    expect(
      columnDefinition({ name: "a", type: QWP_COLUMN_TYPE.LONG_ARRAY }),
    ).toEqual({ name: "a", type: "ARRAY", dim: 1, elemType: "LONG" })
  })

  it("takes an array column's dimensions from a version 3 schema", () => {
    // over those its values show, which an all-NULL column has none of
    expect(
      columnDefinition(
        { name: "a", type: QWP_COLUMN_TYPE.DOUBLE_ARRAY, dimensionality: 2 },
        undefined,
      ),
    ).toEqual({ name: "a", type: "ARRAY", dim: 2, elemType: "DOUBLE" })
    expect(
      columnDefinition(
        { name: "a", type: QWP_COLUMN_TYPE.LONG_ARRAY, dimensionality: 32 },
        1,
      ),
    ).toEqual({ name: "a", type: "ARRAY", dim: 32, elemType: "LONG" })
    // A type that leaves the dimensions open names 0: the values decide.
    expect(
      columnDefinition(
        { name: "a", type: QWP_COLUMN_TYPE.DOUBLE_ARRAY, dimensionality: 0 },
        3,
      ),
    ).toEqual({ name: "a", type: "ARRAY", dim: 3, elemType: "DOUBLE" })
    expect(
      columnDefinition({
        name: "a",
        type: QWP_COLUMN_TYPE.DOUBLE_ARRAY,
        dimensionality: 0,
      }),
    ).toEqual({ name: "a", type: "ARRAY", dim: 1, elemType: "DOUBLE" })
  })
})
