import { sanitizeVisualConfig } from "../../store/notebookFormat"
import { describe, expect, it } from "vitest"
import {
  WireError,
  parseFormats,
  parseInteractions,
  parseVisual,
  visualToWire,
  withSavedBookSides,
} from "./dashboardWire"

describe("dashboard wire", () => {
  it("parses a visual and drops null roles", () => {
    // Given / When
    const visual = parseVisual(
      {
        type: "orderBook",
        columns: { price: "px", size: null, path: null },
        min: null,
        max: null,
      },
      "visual",
    )

    // Then
    expect(visual).toEqual({ type: "orderBook", columns: { price: "px" } })
  })

  it("round-trips footprint trades through import and the agent wire", () => {
    const visual = {
      type: "footprint" as const,
      source: 0,
      columns: { time: "stamp", price: "p", value: "qty", group: "direction" },
      footprintTrades: {
        barSeconds: 30,
        buyValue: "B",
        sellValue: "S",
        showCandle: false,
      },
      priceInterval: 0.25,
    }
    expect(sanitizeVisualConfig(visual)).toEqual(visual)
    expect(parseVisual(visualToWire(visual), "visual")).toEqual(visual)
    expect(() =>
      parseVisual(
        { type: "footprint", footprint_trades: { bar_seconds: 0 } },
        "visual",
      ),
    ).toThrow(/Bar interval/)
    expect(() =>
      parseVisual(
        {
          type: "footprint",
          footprint_trades: { buy_value: "s", sell_value: "s" },
        },
        "visual",
      ),
    ).toThrow(/two different/)
  })

  it("round-trips single-source order book and sparkline mappings", () => {
    // Given explicit part mappings produced by a notebook
    const book = {
      type: "orderBook" as const,
      source: 2,
      book: { side: "direction", askValue: "S", bidValue: "B", total: "depth" },
    }
    const tiles = {
      type: "stat" as const,
      source: 1,
      columns: { sparkline: "history" },
    }
    // When the agent reads and reapplies the configurations
    const series = {
      type: "stat" as const,
      source: 0,
      columns: { value: "reading", time: "ts", label: "station" },
      statSeries: {
        calculation: "mean" as const,
        showChange: true,
        showSparkline: false,
      },
    }
    expect(sanitizeVisualConfig(series)).toEqual(series)
    const timeline = {
      type: "stateTimeline" as const,
      stateMappings: [
        { value: "in-transit", color: "blue" as const, label: "In transit" },
        { value: "future", label: "Expected" },
      ],
    }
    expect(sanitizeVisualConfig(timeline)).toEqual(timeline)
    const uptime = {
      type: "uptime" as const,
      stateMappings: [
        {
          value: "0",
          countsAs: "down" as const,
          label: "Unavailable",
          color: "amber" as const,
        },
      ],
    }
    expect(sanitizeVisualConfig(uptime)).toEqual(uptime)
    const map = {
      type: "map" as const,
      mapMode: "points" as const,
      columns: { lat: "north", lon: "east" },
    }
    expect(sanitizeVisualConfig(map)).toEqual(map)
    const profile = {
      type: "volumeProfile" as const,
      source: 0,
      columns: { price: "px", value: "qty", group: "side" },
      priceInterval: 0.1,
    }
    expect(
      sanitizeVisualConfig({ ...profile, highlightHighest: false }),
    ).toEqual(profile)
    for (const config of [
      book,
      tiles,
      series,
      timeline,
      uptime,
      map,
      profile,
    ]) {
      // Then writable readback preserves single-source roles and private sides.
      const wire = visualToWire(config)
      const next = parseVisual(wire, "visual")
      expect(
        withSavedBookSides(next, config, wire.order_book, false).visual,
      ).toEqual(config)
    }
  })

  it("rejects a partial or duplicate candle mapping from an agent", () => {
    for (const columns of [
      { open: "o" },
      { open: "o", high: "h", low: "l", close: "o" },
    ]) {
      expect(() =>
        parseVisual({ type: "footprint", columns }, "visual"),
      ).toThrow(/four distinct OHLC columns/)
    }
  })

  it.each([true, false, null])("round-trips digit animation %s", (enabled) => {
    // Given / When
    const visual = parseVisual(
      { type: "stat", animate_digits: enabled },
      "visual",
    )

    // Then
    expect(visualToWire(visual).animate_digits).toBe(enabled)
  })

  it("converts older explicit severity choices to uptime mappings", () => {
    // Given / When
    const visual = parseVisual(
      {
        type: "uptime",
        buckets: 30,
        severity: [{ state: "charging", level: "warning" }],
      },
      "visual",
    )

    // Then
    expect(visual).toEqual({
      type: "uptime",
      stateMappings: [{ value: "charging", countsAs: "up", color: "amber" }],
    })
    expect(() =>
      parseVisual(
        { type: "uptime", severity: [{ state: "x", level: "fine" }] },
        "visual",
      ),
    ).toThrow(WireError)
  })

  it("rejects an unknown visual type", () => {
    // Given / When / Then
    expect(() => parseVisual({ type: "pie3d" }, "visual")).toThrow(WireError)
  })

  it("parses formats by column and validates tones", () => {
    // Given
    const wire = [
      {
        column: "cpu",
        kind: "percent",
        decimals: 0,
        thresholds: [{ value: 0.9, tone: "negative" }],
        base_tone: "positive",
      },
    ]

    // When / Then
    expect(parseFormats(wire, "formats")).toEqual({
      cpu: {
        kind: "percent",
        decimals: 0,
        thresholds: [{ value: 0.9, tone: "negative" }],
        baseTone: "positive",
      },
    })
    expect(
      parseFormats([{ column: "x", base_tone: "pink" }], "formats"),
    ).toEqual({ x: { baseTone: "pink" } })
    expect(() =>
      parseFormats([{ column: "x", base_tone: "magenta" }], "formats"),
    ).toThrow(WireError)
  })

  it("strips @ from interaction variables", () => {
    // Given / When / Then
    expect(
      parseInteractions(
        { click: { variable: "@sym", column: null } },
        "interactions",
      ),
    ).toEqual({ click: { variable: "sym" } })
  })
})
