import { describe, expect, it } from "vitest"
import {
  decodeQwpEgressMessage,
  encodeQwpFrame,
  QWP_COLUMN_TYPE,
  QWP_EGRESS_MESSAGE,
  QWP_FLAG_DELTA_SYMBOL_DICTIONARY,
  QwpByteWriter,
  QwpResultBatchDecoder,
  writeQwpVarint,
  type QwpResultBatch,
  type QwpResultColumn,
} from "@questdb/browser-client"
import { QwpResultCollector } from "./result"

const batch = (columns: QwpResultColumn[]) =>
  ({
    columns,
    rowCount: columns[0]?.values.length ?? 0,
  }) as unknown as QwpResultBatch

// A first RESULT_BATCH of one VARCHAR column `v`, as QuestDB sends it, with
// each value's bytes as stored, decoded by the QWP client.
const decodedVarchars = (values: Uint8Array[]) => {
  const payload = new QwpByteWriter()
  payload.writeUint8(QWP_EGRESS_MESSAGE.RESULT_BATCH).writeBigUint64(BigInt(0))
  writeQwpVarint(payload, 0) // batch sequence
  writeQwpVarint(payload, 0) // symbol dictionary delta start
  writeQwpVarint(payload, 0) // symbol dictionary delta count
  writeQwpVarint(payload, 0) // table name
  writeQwpVarint(payload, values.length) // rows
  writeQwpVarint(payload, 1) // columns
  writeQwpVarint(payload, 1)
  payload.writeUtf8("v").writeUint8(QWP_COLUMN_TYPE.VARCHAR)
  payload.writeUint8(0) // no NULLs
  let offset = 0
  payload.writeUint32(offset)
  for (const value of values) payload.writeUint32((offset += value.length))
  for (const value of values) payload.writeBytes(value)
  const message = decodeQwpEgressMessage(
    encodeQwpFrame(payload.toUint8Array(), QWP_FLAG_DELTA_SYMBOL_DICTIONARY, 1),
  )
  if (message.kind !== "result-batch") throw new Error(message.kind)
  return new QwpResultBatchDecoder().decode(message)
}

describe("QwpResultCollector", () => {
  it("collects rows across batches as /exec cells", () => {
    const collector = new QwpResultCollector()
    collector.add(
      batch([
        { name: "x", type: QWP_COLUMN_TYPE.LONG, values: [BigInt(1), null] },
        { name: "s", type: QWP_COLUMN_TYPE.VARCHAR, values: ["a", null] },
        {
          name: "ts",
          type: QWP_COLUMN_TYPE.TIMESTAMP,
          values: [BigInt(0), BigInt(1)],
        },
      ]),
    )
    collector.add(
      batch([
        { name: "x", type: QWP_COLUMN_TYPE.LONG, values: [BigInt(3)] },
        { name: "s", type: QWP_COLUMN_TYPE.VARCHAR, values: ["c"] },
        { name: "ts", type: QWP_COLUMN_TYPE.TIMESTAMP, values: [null] },
      ]),
    )

    expect(collector.columns).toEqual([
      { name: "x", type: "LONG" },
      { name: "s", type: "VARCHAR" },
      { name: "ts", type: "TIMESTAMP" },
    ])
    expect(collector.dataset).toEqual([
      ["1", "a", "1970-01-01T00:00:00.000000Z"],
      [null, null, "1970-01-01T00:00:00.000001Z"],
      ["3", "c", null],
    ])
  })

  it("shows a VARCHAR that is not valid UTF-8 as /exec does", () => {
    // Given: what an ILP sender or a CSV import wrote in Latin-1, which QuestDB
    // stores and returns as sent: "café" with é as the single byte 0xE9
    const collector = new QwpResultCollector()
    const latin1 = Uint8Array.of(0x63, 0x61, 0x66, 0xe9)

    // When
    collector.add(decodedVarchars([latin1, new TextEncoder().encode("ok")]))

    // Then: as a browser decodes the same bytes in `/exec`'s answer
    expect(collector.dataset).toEqual([["caf\uFFFD"], ["ok"]])
  })

  it("describes the columns of an empty result", () => {
    const collector = new QwpResultCollector()
    collector.add(
      batch([
        {
          name: "g",
          type: QWP_COLUMN_TYPE.GEOHASH,
          precisionBits: 10,
          values: [],
        },
        { name: "d", type: QWP_COLUMN_TYPE.DECIMAL64, scale: 2, values: [] },
      ]),
    )
    expect(collector.dataset).toEqual([])
    expect(collector.columns).toEqual([
      { name: "g", type: "GEOHASH(2c)" },
      { name: "d", type: "DECIMAL(18,2)" },
    ])
  })

  it("takes an array column's dimensions from the first array it holds", () => {
    const collector = new QwpResultCollector()
    collector.add(
      batch([
        { name: "a", type: QWP_COLUMN_TYPE.DOUBLE_ARRAY, values: [null] },
      ]),
    )
    collector.add(
      batch([
        {
          name: "a",
          type: QWP_COLUMN_TYPE.DOUBLE_ARRAY,
          values: [{ dimensions: [1, 2], values: [1, 2] }],
        },
      ]),
    )
    expect(collector.columns).toEqual([
      { name: "a", type: "ARRAY", dim: 2, elemType: "DOUBLE" },
    ])
    expect(collector.dataset).toEqual([[null], [[[1, 2]]]])
  })

  it("describes columns as a version 3 schema declares them, as /exec does", () => {
    // CREATE TABLE t (s STRING, d DECIMAL(10,2), arr DOUBLE[][]), with a NULL
    // array in every row, where `/exec` reports string, decimal(10,2) and
    // double[][]
    const collector = new QwpResultCollector()
    collector.add(
      batch([
        { name: "s", type: QWP_COLUMN_TYPE.STRING, values: ["a", null] },
        {
          name: "d",
          type: QWP_COLUMN_TYPE.DECIMAL64,
          precision: 10,
          scale: 2,
          values: [{ unscaled: BigInt(-1), scale: 2 }, null],
        },
        {
          name: "arr",
          type: QWP_COLUMN_TYPE.DOUBLE_ARRAY,
          dimensionality: 2,
          values: [null, null],
        },
      ]),
    )
    expect(collector.columns).toEqual([
      { name: "s", type: "STRING" },
      { name: "d", type: "DECIMAL(10,2)" },
      { name: "arr", type: "ARRAY", dim: 2, elemType: "DOUBLE" },
    ])
    expect(collector.dataset).toEqual([
      ["a", "-0.01", null],
      [null, null, null],
    ])
  })

  it("keeps a version 3 schema's dimensions over those of the arrays", () => {
    const collector = new QwpResultCollector()
    collector.add(
      batch([
        {
          name: "a",
          type: QWP_COLUMN_TYPE.DOUBLE_ARRAY,
          dimensionality: 3,
          values: [{ dimensions: [1], values: [1] }],
        },
        {
          name: "open",
          type: QWP_COLUMN_TYPE.DOUBLE_ARRAY,
          dimensionality: 0,
          values: [{ dimensions: [1, 1], values: [2] }],
        },
      ]),
    )
    // the schema decides; for a type that leaves the dimensions open, the
    // first array
    expect(collector.columns).toEqual([
      { name: "a", type: "ARRAY", dim: 3, elemType: "DOUBLE" },
      { name: "open", type: "ARRAY", dim: 2, elemType: "DOUBLE" },
    ])
  })

  it("has no columns before a batch", () => {
    const collector = new QwpResultCollector()
    expect(collector.columns).toEqual([])
    expect(collector.dataset).toEqual([])
  })
})
