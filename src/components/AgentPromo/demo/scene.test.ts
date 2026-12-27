// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { darkTheme, lightTheme } from "../../../theme"
import { createQuestdbTheme } from "../../../scenes/Editor/Notebook/CellChart/questdbTheme"
import { scenePaletteOf } from "./palette"
import { createScene, type Flow } from "./scene"

const textOf = (root: HTMLElement, name: string) =>
  root.querySelector(`[data-el="${name}"]`)?.textContent

afterEach(() => {
  vi.useRealTimers()
})

describe("the agent promo's demo scene", () => {
  it("without motion, shows the end of each flow it jumps to", () => {
    // Given a still scene
    const root = document.createElement("div")
    const flows: Flow[] = []
    const scene = createScene(root, {
      onFlow: (flow) => flows.push(flow),
      motion: false,
      palette: scenePaletteOf(darkTheme),
    })

    // Then it shows the dashboard the agent built
    expect(textOf(root, "nbTitle")).toBe("FX majors · 24h")
    expect(flows.at(-1)).toBe("dashboards")

    // When it jumps to the analysis, then to monitoring
    scene.jump("analysis")
    expect(textOf(root, "nbTitle")).toBe("GBPUSD · UK CPI")
    expect(flows.at(-1)).toBe("analysis")
    scene.jump("monitoring")

    // Then it shows the monitor, still
    expect(textOf(root, "nbTitle")).toBe("Ingestion health")
    expect(flows.at(-1)).toBe("monitoring")
    expect(root.classList.contains("instant")).toBe(true)

    // When it is taken down
    scene.destroy()

    // Then it leaves nothing behind
    expect(root.innerHTML).toBe("")
  })

  it("plays on a clock, and stops it when taken down", () => {
    // Given a playing scene
    vi.useFakeTimers({
      toFake: [
        "setInterval",
        "clearInterval",
        "requestAnimationFrame",
        "cancelAnimationFrame",
        "performance",
      ],
    })
    const root = document.createElement("div")
    const scene = createScene(root, {
      onFlow: () => undefined,
      motion: true,
      palette: scenePaletteOf(darkTheme),
    })

    // Then it plays from the start of the first flow to its live dashboard
    expect(textOf(root, "nbTitle")).toBe("Notebook 1")
    expect(root.classList.contains("instant")).toBe(false)
    vi.advanceTimersByTime(3600)
    expect(textOf(root, "nbTitle")).toBe("FX majors · 24h")
    expect(vi.getTimerCount()).toBe(2)

    // When
    scene.destroy()

    // Then neither its frames nor the dashboard's refresh go on
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    ["dark", darkTheme],
    ["light", lightTheme],
  ])("draws its charts in the notebook charts' colours, %s", (_, theme) => {
    // Given the notebook chart's lines and candlesticks in this theme
    const chart = createQuestdbTheme(theme.color)
    const candle = chart.candlestick.itemStyle

    // When
    const palette = scenePaletteOf(theme)

    // Then lines, rising and falling candles take its colours
    expect([palette.eur, palette.gbp, palette.vwap]).toEqual(
      chart.color.slice(0, 3),
    )
    expect(palette.up).toBe(candle.color)
    expect(palette.down).toBe(candle.color0)
  })
})
