import { expressions } from "../test/variables"
import { describe, expect, it } from "vitest"
import {
  NOTEBOOK_FORMAT_VERSION,
  copyPlainOption,
  migrateNotebookFormat,
  sanitizeChartSync,
  sanitizeInteractions,
  sanitizeVisualConfig,
} from "./notebookFormat"

describe("migrateNotebookFormat", () => {
  it("brings a state without a version to the current one", () => {
    // Given
    const state = { cells: [] }

    // When
    const migrated = migrateNotebookFormat(state)

    // Then
    expect(migrated.newer).toBe(false)
    expect(migrated.state.formatVersion).toBe(NOTEBOOK_FORMAT_VERSION)
  })

  it("keeps a state from a newer console as it is", () => {
    // Given
    const state = { formatVersion: NOTEBOOK_FORMAT_VERSION + 1, cells: [] }

    // When
    const migrated = migrateNotebookFormat(state)

    // Then
    expect(migrated.newer).toBe(true)
    expect(migrated.state).toBe(state)
  })

  it("returns the same object when already current", () => {
    // Given
    const state = { formatVersion: NOTEBOOK_FORMAT_VERSION, cells: [] }

    // When / Then
    expect(migrateNotebookFormat(state).state).toBe(state)
  })

  it("drops the notebook chart types of a development build", () => {
    // Given a stored state with the removed JavaScript chart types
    const state = {
      formatVersion: NOTEBOOK_FORMAT_VERSION,
      cells: [],
      settings: {
        chartSync: { crosshair: "line" as const, zoom: true },
        chartTypes: [{ name: "lanes", renderItem: "return null" }],
      },
    }

    // When
    const migrated = migrateNotebookFormat(state)

    // Then the chart types are gone and the other settings stay
    expect(migrated.state.settings).toEqual({
      chartSync: { crosshair: "line", zoom: true },
    })
  })
})

describe("sanitizers", () => {
  it("preserves an explicitly bound long query alias", () => {
    const column = "a".repeat(201)
    const interactions = { click: { variable: "selected", column } }
    expect(sanitizeInteractions(interactions)).toEqual(interactions)
  })
  it("preserves long query aliases used as visual roles", () => {
    const value = "a".repeat(201)
    for (const type of ["gauge", "stat"] as const) {
      expect(sanitizeVisualConfig({ type, columns: { value } })).toEqual({
        type,
        columns: { value },
      })
    }
  })

  it("preserves an uptime override for a long query-derived state label", () => {
    const state = "device state ".repeat(18)
    const visual = sanitizeVisualConfig({
      type: "uptime",
      severity: { [state]: "bad" },
    })
    expect(visual?.stateMappings).toEqual([
      { value: state, countsAs: "down", color: "red" },
    ])
  })

  it("keeps single-result book mappings from older exports and drops per-part sources", () => {
    // Given older exports for each book layout and a tile with a second query
    const visual = {
      type: "orderBook",
      source: 2,
      columns: { price: "px", size: "qty" },
    }
    // When importing, only mappings that still apply to the whole result survive
    expect(
      sanitizeVisualConfig({
        ...visual,
        book: { mode: "sides", side: "direction", askTotal: "depth" },
      }),
    ).toEqual({ ...visual, book: { side: "direction", total: "depth" } })
    expect(
      sanitizeVisualConfig({
        ...visual,
        book: { mode: "separate", bidQuery: 1, askTotal: "ask_qty" },
      }),
    ).toEqual({ ...visual, book: {} })
    // Then the tile uses its primary query without silently reading Q2 for a sparkline
    expect(
      sanitizeVisualConfig({
        type: "stat",
        source: 0,
        overlayQuery: 1,
        overlayColumns: { value: "v" },
      }),
    ).toEqual({ type: "stat", source: 0 })
  })

  it("keeps a visual's known roles and drops unknown types", () => {
    // Given / When
    const visual = sanitizeVisualConfig({
      type: "orderBook",
      columns: { price: "px", size: "qty", bogus: "x", path: ["a", 3] },
      min: 0,
    })

    // Then
    expect(visual).toEqual({
      type: "orderBook",
      columns: { price: "px", size: "qty", path: ["a"] },
      min: 0,
    })
    expect(sanitizeVisualConfig({ type: "iframe" })).toBeUndefined()
    expect(
      sanitizeVisualConfig({
        type: "uptime",
        buckets: 9000,
        severity: { charging: "warning", idle: "purple" },
      }),
    ).toEqual({
      type: "uptime",
      stateMappings: [{ value: "charging", countsAs: "up", color: "amber" }],
    })
  })

  it("copies plain options and refuses functions and prototype keys", () => {
    // Given
    const option = JSON.parse(
      '{"series":[{"type":"bar"}],"__proto__":{"x":1}}',
    ) as unknown

    // When / Then
    expect(copyPlainOption(option)).toEqual({ series: [{ type: "bar" }] })
    expect(copyPlainOption({ formatter: () => "x" })).toBeUndefined()
  })

  it("accepts interactions only with valid variable names", () => {
    // Given / When / Then
    expect(
      sanitizeInteractions({ click: { variable: "symbol", column: "sym" } }),
    ).toEqual({ click: { variable: "symbol", column: "sym" } })
    expect(sanitizeInteractions({ click: { variable: "1; DROP" } })).toBe(
      undefined,
    )
  })

  it("keeps the click and declared variables when migrating legacy drag bindings", () => {
    // Given a dashboard saved with click and drag bindings
    const click = { variable: "desk" }
    const brush = { from: "start", to: "end" }
    const variables = expressions({ start: "now()" })
    const cells = [
      {
        id: "both",
        position: 0,
        value: "SELECT 1",
        interactions: { click, brush },
      },
      {
        id: "drag",
        position: 1,
        value: "SELECT 2",
        interactions: { brush, click: undefined },
      },
    ]

    // When loading the notebook and importing the same interactions
    const { state } = migrateNotebookFormat({
      formatVersion: 2,
      cells,
      settings: { variables },
    })

    // Then only the click survives and the notebook variables keep their values
    expect(state.cells.map((cell) => cell.interactions)).toEqual([
      { click },
      undefined,
    ])
    expect(state.settings?.variables).toEqual(variables)
    expect(sanitizeInteractions({ click, brush })).toEqual({ click })
    expect(sanitizeInteractions({ brush })).toBeUndefined()
  })

  it("drops a chart sync that does nothing", () => {
    // Given / When / Then
    expect(sanitizeChartSync({ crosshair: "off", zoom: false })).toBe(undefined)
    expect(sanitizeChartSync({ crosshair: "tooltip" })).toEqual({
      crosshair: "tooltip",
      zoom: false,
    })
  })
})
