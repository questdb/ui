// Shared by the jsdom chart tests that draw cells through DrawCanvas with a
// real ECharts: a sized layout, a canvas that only measures text, result
// builders and a reader for the instance a host element shows.
import type { EChartsType } from "echarts"
import { act, fireEvent, waitFor } from "@testing-library/react"
import { vi } from "vitest"
import type { CellResult } from "../../../../store/notebook"
import { echarts } from "../CellChart/echartsSetup"

export const stubChartLayout = (width = 700, height = 400) => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, width, height),
  )
  for (const [property, size] of [
    ["clientWidth", width],
    ["clientHeight", height],
  ] as const) {
    vi.spyOn(HTMLElement.prototype, property, "get").mockReturnValue(size)
  }
  // jsdom has no Canvas2D: drawing is a no-op and text has a fixed width.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    function (this: HTMLCanvasElement) {
      return new Proxy(
        {
          canvas: this,
          measureText: (text: string) => ({ width: text.length * 7 }),
          createLinearGradient: () => ({ addColorStop: () => undefined }),
          createRadialGradient: () => ({ addColorStop: () => undefined }),
        },
        {
          get: (target, key): unknown =>
            (Reflect.get(target, key) as unknown) ?? (() => undefined),
        },
      ) as unknown as CanvasRenderingContext2D
    } as unknown as typeof HTMLCanvasElement.prototype.getContext,
  )
}

export type Column = { name: string; type: string }

export type Statement = { query: string; columns: Column[]; rows: unknown[][] }

/** A settled cell result, one DQL result per statement. */
export const resultOf = (statements: Statement[], timestamp = 1): CellResult =>
  ({
    activeResultIndex: 0,
    timestamp,
    results: statements.map(({ query, columns, rows }) => ({
      type: "dql",
      query,
      columns,
      dataset: rows,
      count: rows.length,
      timestamp: 0,
    })),
  }) as unknown as CellResult

export const sqlOf = (statements: Statement[]) =>
  statements.map(({ query }) => query).join(";\n")

/** The live ECharts instance drawn inside `root`, if any. */
export const instanceIn = (root: ParentNode): EChartsType | undefined => {
  const host = root.querySelector<HTMLElement>("[_echarts_instance_]")
  const instance = host ? echarts.getInstanceByDom(host) : undefined
  return instance && !instance.isDisposed() ? instance : undefined
}

export const clickChartMark = (root: ParentNode, x: string, y: number) =>
  waitFor(() => {
    const chart = instanceIn(root)
    const canvas = chart?.getDom().querySelector("canvas")
    const point = chart?.convertToPixel({ seriesIndex: 0 }, [x, y])
    if (!chart || !canvas || !point?.every(Number.isFinite))
      throw new Error("The chart has not drawn the mark yet.")
    // Read and click the same mounted canvas; the chart can remount between ticks.
    const coordinates = {
      clientX: Math.round(point[0]),
      clientY: Math.round(point[1]),
    }
    const pointer = (type: string) =>
      fireEvent(canvas, new MouseEvent(type, { bubbles: true, ...coordinates }))
    act(() => {
      pointer("mousemove")
      chart.getZr().flush()
      pointer("mousedown")
      pointer("mouseup")
      pointer("click")
    })
  })

/** The instance lifecycle methods used when the renderer is a test double. */
export const testChartInstance = {
  on: () => undefined,
  off: () => undefined,
  isDisposed: () => false,
} as unknown as EChartsType

export const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms))
