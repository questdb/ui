import { describe, expect, it } from "vitest"
import { operatorFields, parsePlan } from "./PlanTree"

describe("parsePlan", () => {
  it("distinguishes repeated operator names under the same parent", () => {
    const [root] = parsePlan(["Union", "    Scan", "    Scan"])
    expect(root.children).toHaveLength(2)
    expect(root.children[0].id).not.toBe(root.children[1].id)
  })

  it("nests operators by indent and attaches attributes to the operator above", () => {
    // Given
    const lines = [
      "SelectedRecord",
      "    Async JIT Group By workers: 14",
      "      keys: [symbol]",
      "      filter: 10<price",
      "        PageFrame",
      "            Row forward scan",
      "            Frame forward scan on: trades",
    ]

    // When
    const [root] = parsePlan(lines)

    // Then
    expect(root.name).toBe("SelectedRecord")
    const group = root.children[0]
    expect(group.name).toBe("Async JIT Group By workers: 14")
    expect(group.attributes).toEqual([
      { line: 2, key: "keys", value: "[symbol]" },
      { line: 3, key: "filter", value: "10<price" },
    ])
    expect(group.children[0].children.map((c) => c.name)).toEqual([
      "Row forward scan",
      "Frame forward scan on: trades",
    ])
  })

  it("distinguishes multi-word attributes from operators containing a colon", () => {
    const [join] = parsePlan([
      "Window Join",
      "  window lo: 1000000 preceding (include prevailing)",
      "  window hi: 0 following",
      "  join filter: symbol = 'key:  value'",
      "    File Scan: trades.parquet",
    ])
    expect(join.attributes.map(({ key, value }) => [key, value])).toEqual([
      ["window lo", "1000000 preceding (include prevailing)"],
      ["window hi", "0 following"],
      ["join filter", "symbol = 'key:  value'"],
    ])
    expect(join.children.map(({ name }) => name)).toEqual([
      "File Scan: trades.parquet",
    ])
  })
})

describe("operatorFields", () => {
  it("keeps every field of a bounded Limit in execution plan order", () => {
    expect(
      operatorFields(
        "Limit left: 10 right: 20 skip-rows-max: 10 take-rows-max: 10",
      ),
    ).toEqual({
      title: "Limit",
      fields: [
        { key: "left", value: "10" },
        { key: "right", value: "20" },
        { key: "skip-rows-max", value: "10" },
        { key: "take-rows-max", value: "10" },
      ],
    })
  })

  it("preserves execution qualifiers, worker counts and free-form SQL", () => {
    expect(
      operatorFields("GroupBy vectorized: true workers: 1").fields,
    ).toEqual([
      { key: "vectorized", value: "true" },
      { key: "workers", value: "1" },
    ])
    const expr = "name = 'some filter:  value'::string"
    expect(operatorFields("Async JIT Filter filter: " + expr)).toEqual({
      title: "Async JIT Filter",
      fields: [{ key: "filter", value: expr }],
    })
    expect(operatorFields("File Scan: path with key: text")).toEqual({
      title: "File Scan: path with key: text",
      fields: [],
    })
  })
})
