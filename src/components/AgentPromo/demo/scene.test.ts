// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { darkTheme, lightTheme } from "../../../theme"
import { createQuestdbTheme } from "../../../scenes/Editor/Notebook/CellChart/questdbTheme"
import { scenePaletteOf } from "./palette"
import { createScene, type Flow } from "./scene"

const CHART_NAMES = [
  "candles",
  "spread",
  "vol",
  "quote",
  "depth",
  "ingest",
  "gap",
] as const

const textOf = (root: HTMLElement, name: string) =>
  root.querySelector(`[data-el="${name}"]`)?.textContent

const useFakeClock = () => {
  vi.useFakeTimers({
    now: 0,
    toFake: [
      "Date",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "performance",
    ],
  })
}

const trackActiveIntervals = () => {
  const active = new Set<NonNullable<Parameters<typeof clearInterval>[0]>>()
  const origSet = globalThis.setInterval
  const origClear = globalThis.clearInterval
  const setSpy = vi
    .spyOn(globalThis, "setInterval")
    .mockImplementation((...args: Parameters<typeof setInterval>) => {
      const id = origSet(...args)
      active.add(id)
      return id
    })
  vi.spyOn(globalThis, "clearInterval").mockImplementation((id) => {
    if (id !== undefined) active.delete(id)
    return origClear(id)
  })
  return { active, setSpy }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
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
    const frame = vi.spyOn(window, "requestAnimationFrame")
    const cancel = vi.spyOn(window, "cancelAnimationFrame")
    const root = document.createElement("div")
    const scene = createScene(root, {
      onFlow: () => undefined,
      motion: true,
      palette: scenePaletteOf(darkTheme),
    })

    // Then it asks for frames, from the start of the first flow
    expect(frame).toHaveBeenCalled()
    expect(textOf(root, "nbTitle")).toBe("Notebook 1")
    expect(root.classList.contains("instant")).toBe(false)

    // When
    scene.destroy()

    // Then
    expect(cancel).toHaveBeenCalled()
  })

  it("takes its colours from the console's theme", () => {
    // When
    const dark = scenePaletteOf(darkTheme)
    const light = scenePaletteOf(lightTheme)

    // Then
    expect(dark.canvas).toBe(darkTheme.color.surfaceStage)
    expect(light.canvas).toBe(lightTheme.color.surfaceStage)
    expect(light.primary).toBe(lightTheme.color.contentPrimary)
    expect([light.eur, light.gbp, light.vwap]).toEqual(
      createQuestdbTheme(lightTheme.color).color.slice(0, 3),
    )
    expect(dark.userBubble).toBe(darkTheme.color.authBackdrop)
    expect(light.userBubble).toBe(lightTheme.color.surfaceValue)
    expect(dark.shadow).toBe(darkTheme.color.shadowStrong)
    expect(light.shadow).toBe(lightTheme.color.shadowStrong)
    for (const [palette, { color }] of [
      [dark, darkTheme],
      [light, lightTheme],
    ] as const) {
      expect(palette.inverse).toBe(color.contentInverse)
      expect(palette.aiStart).toBe(color.aiPinkStart)
      expect(palette.aiEnd).toBe(color.aiPinkEnd)
      expect(palette.pointer).toBe(color.contentInverse)
      expect(palette.pointerEdge).toBe(color.neutralInk)
    }
  })

  it.each([
    ["dark", darkTheme],
    ["light", lightTheme],
  ])("draws its candles as the notebook charts fill them, %s", (_, theme) => {
    // Given the notebook chart's candlestick style in this theme
    const candle = createQuestdbTheme(theme.color).candlestick.itemStyle

    // When
    const palette = scenePaletteOf(theme)

    // Then rising and falling candles take its fill colours
    expect(palette.up).toBe(candle.color)
    expect(palette.down).toBe(candle.color0)
  })

  it("clears Flow 1's interval on view switch and skips spawning it when jumping to later flows", () => {
    // Given a playing scene with layout dimensions
    useFakeClock()
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(320)
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(200)
    const { active, setSpy } = trackActiveIntervals()
    const root = document.createElement("div")
    const scene = createScene(root, {
      onFlow: () => undefined,
      motion: true,
      palette: scenePaletteOf(darkTheme),
    })

    // When Flow 1 builds its live dashboard
    vi.advanceTimersByTime(3600)
    const dash = root.querySelector<HTMLElement>('[data-el="dash"]')!
    const ana = root.querySelector<HTMLElement>('[data-el="ana"]')!
    const mon = root.querySelector<HTMLElement>('[data-el="mon"]')!

    // Then Flow 1's refresh interval is active
    expect(dash.classList.contains("off")).toBe(false)
    expect(active.size).toBe(1)

    // When autoplay opens Flow 2 (analysis)
    vi.advanceTimersByTime(3000)

    // Then Flow 1's interval is cleared and hidden dashboard markup stops mutating
    expect(dash.classList.contains("off")).toBe(true)
    expect(ana.classList.contains("off")).toBe(false)
    expect(active.size).toBe(0)
    const hiddenSpread = root.querySelector('[data-el="spread"]')!.innerHTML
    const hiddenEurPx = textOf(root, "eurPx")
    vi.advanceTimersByTime(1500)
    expect(root.querySelector('[data-el="spread"]')!.innerHTML).toBe(
      hiddenSpread,
    )
    expect(textOf(root, "eurPx")).toBe(hiddenEurPx)

    // When autoplay opens Flow 3 (monitoring)
    vi.advanceTimersByTime(4000)

    // Then only Flow 3's interval runs (never concurrently with Flow 1)
    expect(mon.classList.contains("off")).toBe(false)
    expect(active.size).toBe(1)
    const ingestBefore = root.querySelector('[data-el="ingest"]')!.innerHTML
    vi.advanceTimersByTime(1000)
    expect(root.querySelector('[data-el="spread"]')!.innerHTML).toBe(
      hiddenSpread,
    )
    expect(root.querySelector('[data-el="ingest"]')!.innerHTML).not.toBe(
      ingestBefore,
    )

    // When jumping directly to analysis or monitoring
    setSpy.mockClear()
    scene.jump("analysis")
    expect(setSpy).not.toHaveBeenCalled()
    expect(active.size).toBe(0)

    setSpy.mockClear()
    scene.jump("monitoring")
    expect(setSpy).not.toHaveBeenCalled()
    expect(active.size).toBe(0)
    expect(
      root
        .querySelector<HTMLElement>('[data-el="dash"]')!
        .classList.contains("off"),
    ).toBe(true)

    // Then Flow 3 still starts its own single interval when its view opens
    vi.advanceTimersByTime(2500)
    expect(active.size).toBe(1)

    // When relayout runs while Flow 1 is active, Flow 1 keeps its single interval
    scene.jump("dashboards")
    vi.advanceTimersByTime(3600)
    expect(active.size).toBe(1)
    scene.relayout()
    expect(active.size).toBe(1)

    scene.destroy()
    expect(active.size).toBe(0)
  })

  it("skips chart geometry and pointer math when mounted at 0x0 and draws on relayout", () => {
    // Given a playing scene mounted in a 0x0 container
    useFakeClock()
    const invalidStyles: string[] = []
    for (const prop of ["left", "right", "top"] as const) {
      const desc = Object.getOwnPropertyDescriptor(
        CSSStyleDeclaration.prototype,
        prop,
      )
      if (desc?.set) {
        vi.spyOn(CSSStyleDeclaration.prototype, prop, "set").mockImplementation(
          function (this: CSSStyleDeclaration, value: string) {
            if (/Infinity|NaN/.test(value))
              invalidStyles.push(`${prop}=${value}`)
            desc.set?.call(this, value)
          },
        )
      }
    }
    const root = document.createElement("div")
    const scene = createScene(root, {
      onFlow: () => undefined,
      motion: true,
      palette: scenePaletteOf(darkTheme),
    })

    // Then no chart gets a 0x0 viewBox or negative rect dimensions
    for (const name of CHART_NAMES) {
      const svg = root.querySelector(`[data-el="${name}"]`)!
      expect(svg.getAttribute("viewBox")).toBeNull()
    }
    const negativeRects = Array.from(root.querySelectorAll("svg rect")).filter(
      (r) =>
        Number(r.getAttribute("width")) < 0 ||
        Number(r.getAttribute("height")) < 0,
    )
    expect(negativeRects).toHaveLength(0)

    // When playing through Flow 1, Flow 2 explore(), and Flow 3 at 0x0
    for (let ms = 0; ms < 12000; ms += 250) {
      vi.advanceTimersByTime(250)
      expect(
        root.querySelector<HTMLElement>('[data-el="cur"]')!.style.display,
      ).not.toBe("block")
      expect(
        root.querySelector<HTMLElement>('[data-el="tip"]')!.style.display,
      ).not.toBe("block")
    }
    expect(invalidStyles).toEqual([])

    // When real dimensions become available and relayout runs
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(320)
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(200)
    scene.relayout()

    // Then all 7 charts draw valid positive geometry
    for (const name of CHART_NAMES) {
      const svg = root.querySelector(`[data-el="${name}"]`)!
      expect(svg.getAttribute("viewBox")).toBe("0 0 320 200")
    }
    const drawnRects = Array.from(root.querySelectorAll("svg rect"))
    expect(drawnRects.length).toBeGreaterThan(0)
    for (const rect of drawnRects) {
      expect(Number(rect.getAttribute("width"))).toBeGreaterThan(0)
      expect(Number(rect.getAttribute("height"))).toBeGreaterThan(0)
    }

    scene.destroy()
  })
})
