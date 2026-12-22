import { isVariableName } from "../../../../store/notebookFormat"
import { describe, expect, it } from "vitest"
import { draftOf, kindOf, parseCustomJson, settingsOf } from "./drawSettings"
import type { ChartConfig } from "./chartTypes"
import { VISUAL_TYPES } from "./chartTypes"
import { VISUAL_CATALOG, visualColumnsOf } from "../visuals/visualCatalog"

const preset: ChartConfig = {
  xColumn: "ts",
  queries: [{ type: "line", yColumns: ["price"] }],
}

describe("draw settings", () => {
  it("keeps a component through the drawer: the saved visual is in the draft and saved back", () => {
    // Given a cell drawn as a gauge
    const saved = {
      chartConfig: { ...preset, visual: { type: "gauge" as const, max: 10 } },
      formats: { price: { decimals: 2 } },
    }

    // When the drawer opens and saves without changes
    const draft = draftOf(saved, preset)
    const result = settingsOf(draft, saved)

    // Then the gauge, the preset and the formats are all still there
    expect(draft.kind).toBe("component")
    expect(result).toEqual({
      ok: true,
      settings: {
        chartConfig: { ...preset, visual: { type: "gauge", max: 10 } },
        formats: { price: { decimals: 2 } },
      },
    })
  })

  it("saves only the chosen kind, and keeps the preset for switching back", () => {
    // Given a custom chart
    const saved = {
      chartConfig: { ...preset, custom: { option: { series: [] } } },
    }
    const draft = draftOf(saved, preset)

    // When the user picks the preset chart again
    const result = settingsOf({ ...draft, kind: "chart" }, saved)

    // Then the custom option is gone and the preset stays
    expect(kindOf(saved.chartConfig)).toBe("custom")
    expect(result).toEqual({ ok: true, settings: { chartConfig: preset } })
  })

  it("does not save a custom option that is not a JSON object", () => {
    // Given / When / Then
    const draft = draftOf({ chartConfig: preset }, preset)
    expect(
      settingsOf(
        { ...draft, kind: "custom", customJson: "{ nope" },
        { chartConfig: preset },
      ),
    ).toMatchObject({ ok: false })
    expect(parseCustomJson("[1, 2]")).toMatchObject({ ok: false })
    expect(parseCustomJson('{"series": []}')).toEqual({
      ok: true,
      option: { series: [] },
    })
  })

  it("holds the drawer to the rules the agent tools and import apply", () => {
    // Given
    const draft = draftOf({ chartConfig: preset }, preset)
    const huge = JSON.stringify({
      data: Array.from({ length: 25_000 }, () => 1),
    })

    // When / Then: a custom option past the size limit is refused
    expect(
      settingsOf(
        { ...draft, kind: "custom", customJson: huge },
        { chartConfig: preset },
      ),
    ).toMatchObject({
      ok: false,
      error: expect.stringMatching(/too large/) as string,
    })
    // and a component scale whose minimum is not below its maximum
    expect(
      settingsOf(
        {
          ...draft,
          kind: "component",
          visual: { type: "gauge", min: 10, max: 10 },
        },
        { chartConfig: preset },
      ),
    ).toMatchObject({
      ok: false,
      error: expect.stringMatching(/minimum/) as string,
    })
    // while notebook variable names in any script are accepted
    expect(isVariableName("größe")).toBe(true)
    expect(isVariableName("9lives")).toBe(false)
  })

  it.each([
    {
      label: "one category and one measure",
      x: "station",
      type: "category",
      measures: ["temperature"],
      columns: [
        ["temperature", "DOUBLE"],
        ["station", "SYMBOL"],
      ],
    },
    {
      label: "one category and several measures",
      x: "station",
      type: "category",
      measures: ["temperature", "humidity"],
      columns: [
        ["temperature", "DOUBLE"],
        ["station", "VARCHAR"],
        ["humidity", "DECIMAL(9,2)"],
      ],
    },
    {
      label: "a timestamp and a category",
      x: "time",
      type: "time",
      measures: ["bids", "asks"],
      columns: [
        ["station", "SYMBOL"],
        ["time", "TIMESTAMP_NS"],
        ["bids", "LONG"],
        ["asks", "INT"],
      ],
    },
    {
      label: "several categories",
      measures: [],
      columns: [
        ["station", "SYMBOL"],
        ["region", "VARCHAR"],
        ["reading", "FLOAT"],
      ],
    },
    {
      label: "no axis",
      measures: [],
      columns: [
        ["a", "INT"],
        ["b", "INT"],
      ],
    },
    { label: "no measure", measures: [], columns: [["time", "TIMESTAMP"]] },
    { label: "no result columns", measures: [], columns: [] },
  ])(
    "opens a Custom starter for $label independently of the preset",
    ({ x, type, measures, columns }) => {
      const pie: ChartConfig = {
        xColumn: "symbol",
        queries: [{ type: "pie", yColumns: ["price"] }],
      }
      const draft = draftOf(
        { chartConfig: pie },
        pie,
        columns.map(([name, type]) => ({ name, type })),
      )
      expect(parseCustomJson(draft.customJson)).toMatchObject({
        ok: true,
        option: {
          ...(x && { xAxis: { type } }),
          series: measures.map((y) => ({
            type: "line",
            datasetId: "q0",
            encode: { x, y },
          })),
        },
      })
    },
  )

  it("limits a wide Custom starter to the default chart series budget", () => {
    const measures = Array.from(
      { length: 11 },
      (_, i) => `measure_${String(i).padStart(2, "0")}`,
    )
    const draft = draftOf({ chartConfig: preset }, preset, [
      { name: "ts", type: "TIMESTAMP" },
      ...[...measures].reverse().map((name) => ({ name, type: "DOUBLE" })),
    ])
    expect(parseCustomJson(draft.customJson)).toMatchObject({
      ok: true,
      option: {
        series: measures.slice(0, 10).map((y) => ({ encode: { x: "ts", y } })),
      },
    })
  })

  it.each(VISUAL_CATALOG)(
    "preserves named mappings and resolves $label defaults regardless of SELECT order",
    (spec) => {
      const types = {
        numeric: "DOUBLE",
        categorical: "SYMBOL",
        temporal: "TIMESTAMP",
        timestamp: "TIMESTAMP",
        any: "VARCHAR",
        array: "ARRAY",
      }
      const columns = spec.roles.map(({ role, accepts }) => ({
        name: role,
        type: types[accepts],
      }))
      const expected = Object.fromEntries(
        spec.roles.map(({ role }) => [role, role]),
      )
      for (const result of [columns, [...columns].reverse()]) {
        expect(
          visualColumnsOf({ type: spec.type, columns: expected }, result),
        ).toMatchObject(expected)
        const inferred = visualColumnsOf({ type: spec.type }, result)
        if (spec.type === "volumeProfile") expect(inferred).toEqual({})
        else if (spec.type === "treemap" || spec.type === "sunburst")
          expect(inferred).toEqual({ value: "value" })
        else expect(inferred).toMatchObject(expected)
      }
      expect(visualColumnsOf({ type: spec.type }, columns)).toEqual(
        visualColumnsOf({ type: spec.type }, [...columns].reverse()),
      )
      // Two unrelated columns of every kind cannot identify any required role.
      const ambiguous = Object.values(types).flatMap((type) =>
        [0, 1].map((i) => ({ name: type + i, type })),
      )
      expect(visualColumnsOf({ type: spec.type }, ambiguous)).toEqual({})
    },
  )

  it("describes every component type in the settings catalog", () => {
    // Given / When / Then
    expect(VISUAL_CATALOG.map((s) => s.type).sort()).toEqual(
      [...VISUAL_TYPES].sort(),
    )
  })

  it("does not freeze inferred chart settings into a component cell", () => {
    // Given a component saved with no preset of its own
    const saved = {
      chartConfig: {
        xColumn: null,
        queries: [],
        visual: { type: "stat" as const },
      },
    }

    // When the drawer saves without touching the chart
    const result = settingsOf(draftOf(saved, preset), saved)

    // Then the preset stays empty, so it keeps following the SQL
    expect(result).toEqual({
      ok: true,
      settings: {
        chartConfig: { xColumn: null, queries: [], visual: { type: "stat" } },
      },
    })
  })

  it("keeps the saved chart when the current result cannot resolve it", () => {
    // Given a line chart over ts, and a result with no rows to resolve it
    // from (the x-axis falls back, a missing column is pruned)
    const saved = {
      chartConfig: {
        ...preset,
        queries: [{ type: "line" as const, yColumns: ["price", "gone"] }],
      },
      formats: { price: { kind: "number" as const } },
    }
    const resolved: ChartConfig = { xColumn: null, queries: [] }

    // When the drawer saves without a change, or with a Formats edit only
    const unchanged = settingsOf(draftOf(saved, resolved), saved)
    const formatsOnly = settingsOf(
      { ...draftOf(saved, resolved), formats: { qty: { decimals: 1 } } },
      saved,
    )

    // Then the chart is the saved one, the same object
    expect(unchanged).toEqual({ ok: true, settings: saved })
    expect(unchanged.ok && unchanged.settings.chartConfig).toBe(
      saved.chartConfig,
    )
    expect(formatsOnly.ok && formatsOnly.settings.chartConfig).toBe(
      saved.chartConfig,
    )
  })
})
