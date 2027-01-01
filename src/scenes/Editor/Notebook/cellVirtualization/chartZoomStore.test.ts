import { afterEach, describe, expect, it, vi } from "vitest"
import { setChartSync } from "../interactions/chartSync"
import type { ZoomAxes, ZoomState } from "../CellChart/zoomWindow"
import {
  chartZoomState,
  chartZoomed,
  clearChartZoom,
  clearNotebookChartZooms,
  resetChartZoom,
  resetOwnChartZoom,
  resetZoomsOfRange,
  setChartZoom,
  setChartZoomAxes,
  setLinkedZoom,
  subscribeChartZoom,
} from "./chartZoomStore"

const BUFFER = 71
const c1 = { bufferId: BUFFER, cellId: "c1" }
const c2 = { bufferId: BUFFER, cellId: "c2" }
const TIME: ZoomAxes = { time: true, axes: { x0: "time", y0: "value" } }
const pinned = (from: number, to: number): ZoomState => ({
  mode: "pinned",
  from,
  to,
  axis: "time",
})

describe("chartZoomStore", () => {
  afterEach(() => {
    clearNotebookChartZooms(BUFFER)
    setChartSync(BUFFER, undefined)
  })

  it("keeps each control's window, and a full-range zoom is not a zoom", () => {
    // Given a zoomed chart written through
    setChartZoomAxes(c1, TIME)
    setChartZoom(c1, "x0", pinned(20, 60))
    expect(chartZoomState(c1, "x0")).toEqual(pinned(20, 60))
    expect(chartZoomState(c1, "y0")).toEqual({ mode: "default" })
    expect(chartZoomed(c1)).toBe(true)

    // When the zoom goes out to the full range
    setChartZoom(c1, "x0", { mode: "full" })

    // Then the chart follows all its data and is not zoomed
    expect(chartZoomState(c1, "x0")).toEqual({ mode: "full" })
    expect(chartZoomed(c1)).toBe(false)
  })

  it("keeps a linked interval that currently covers every peer sample", () => {
    // Given a sparse time chart whose data the linked window covers
    setChartZoomAxes(c1, TIME)
    setLinkedZoom(BUFFER, pinned(40, 80))

    // Then it stays on those times, and is zoomed
    expect(chartZoomState(c1, "x0")).toEqual(pinned(40, 80))
    expect(chartZoomed(c1)).toBe(true)
  })

  it("shows the newer of a chart's own window and the linked one", () => {
    setChartZoomAxes(c1, TIME)
    setChartZoomAxes(c2, TIME)
    setChartZoom(c1, "x0", pinned(1, 2))
    setLinkedZoom(BUFFER, pinned(3, 4))
    expect(chartZoomState(c1, "x0")).toEqual(pinned(3, 4))
    expect(chartZoomState(c2, "x0")).toEqual(pinned(3, 4))
    // An SQL edit resets the edited chart alone, leaving the linked window
    resetChartZoom(c1, { localOnly: true })
    expect(chartZoomState(c1, "x0")).toEqual({ mode: "default" })
    expect(chartZoomState(c2, "x0")).toEqual(pinned(3, 4))
    // Only a time chart's first x axis takes the linked window
    expect(chartZoomState(c2, "y0")).toEqual({ mode: "default" })
    expect(
      chartZoomState(c2, "x0", { time: false, axes: { x0: "category" } }),
    ).toEqual({ mode: "default" })
  })

  it("resets linked peers on Reset zoom while charts zoom together", () => {
    setChartSync(BUFFER, { crosshair: "off", zoom: true })
    setChartZoomAxes(c1, TIME)
    setChartZoomAxes(c2, TIME)
    setLinkedZoom(BUFFER, pinned(3, 4))
    resetChartZoom(c1)
    expect(chartZoomState(c2, "x0")).toEqual({ mode: "default" })
  })

  it.each([undefined, { crosshair: "line" as const, zoom: false }])(
    "keeps existing windows but gives new charts their own default after unlinking (%j)",
    (settings) => {
      // Given two known time charts, one locally reset after a linked zoom
      setChartSync(BUFFER, { crosshair: "off", zoom: true })
      setChartZoomAxes(c1, TIME)
      setChartZoomAxes(c2, TIME)
      setLinkedZoom(BUFFER, pinned(20, 60))
      resetChartZoom(c1, { localOnly: true })

      // When linking ends and another time chart opens
      setChartSync(BUFFER, settings)
      const fresh = { bufferId: BUFFER, cellId: "new" }
      setChartZoomAxes(fresh, TIME)

      // Then existing charts keep their windows and the new one starts at its default
      expect(chartZoomState(c1, "x0")).toEqual({ mode: "default" })
      expect(chartZoomState(c2, "x0")).toEqual(pinned(20, 60))
      expect(chartZoomState(fresh, "x0")).toEqual({ mode: "default" })
      setChartZoom(c2, "x0", pinned(30, 50))
      expect(chartZoomState(c1, "x0")).toEqual({ mode: "default" })
      expect(chartZoomState(fresh, "x0")).toEqual({ mode: "default" })
    },
  )

  it("leaves the linked window to the charts whose time range stayed", () => {
    // Given linked time charts, one of them not drawn yet
    const below = { bufferId: BUFFER, cellId: "below" }
    const fresh = { bufferId: BUFFER, cellId: "new" }
    const ids = ["c1", "c2", "below"]
    const shown = () =>
      [c1, c2, below, fresh].map((scope) => chartZoomState(scope, "x0", TIME))
    const none: ZoomState = { mode: "default" }
    setChartSync(BUFFER, { crosshair: "off", zoom: true })
    setChartZoomAxes(c1, TIME)
    setChartZoomAxes(c2, TIME)
    setLinkedZoom(BUFFER, pinned(20, 60))

    // When all but one read another range, and a chart is added
    resetZoomsOfRange(BUFFER, new Set(["c1", "below"]), ids)
    setChartZoomAxes(below, TIME)
    setChartZoomAxes(fresh, TIME)

    // Then only that one keeps the window, until the next gesture on any chart
    expect(shown()).toEqual([none, pinned(20, 60), none, none])
    setLinkedZoom(BUFFER, pinned(30, 50))
    expect(shown()).toEqual(Array(4).fill(pinned(30, 50)))

    // And unlinking gives it to no other chart either
    resetZoomsOfRange(BUFFER, new Set(["c1"]), ids)
    resetZoomsOfRange(BUFFER, new Set(["below"]), ids)
    setChartSync(BUFFER, undefined)
    expect(shown()).toEqual([none, pinned(30, 50), none, none])
  })

  it("drops a time window once its axis holds other units", () => {
    setChartZoomAxes(c1, TIME)
    setChartZoom(c1, "x0", pinned(1767225799800, 1767226399200))
    setChartZoomAxes(c1, { time: false, axes: { x0: "value" } })
    expect(chartZoomState(c1, "x0")).toEqual({ mode: "default" })
    expect(chartZoomed(c1)).toBe(false)
  })

  it("resets a chart's own windows but not a linked one when no control can move them", () => {
    setChartZoomAxes(c1, TIME)
    setChartZoom(c1, "y0", { mode: "pinned-pct", start: 10, end: 20 })
    setLinkedZoom(BUFFER, pinned(3, 4))
    resetOwnChartZoom(c1)
    expect(chartZoomState(c1, "y0")).toEqual({ mode: "default" })
    expect(chartZoomState(c1, "x0")).toEqual(pinned(3, 4))
  })

  it("notifies only the changed cell's subscribers, until unsubscribed", () => {
    // Given subscribers on two cells
    const forC1 = vi.fn()
    const forC2 = vi.fn()
    const offC1 = subscribeChartZoom(c1, forC1)
    subscribeChartZoom(c2, forC2)()

    // When one cell zooms and then is deleted
    setChartZoom(c1, "x0", pinned(20, 60))
    clearChartZoom(c1)

    // Then only its own live subscriber was notified, once per change
    expect(forC1).toHaveBeenCalledTimes(2)
    expect(forC2).not.toHaveBeenCalled()

    // And no notification lands after unsubscribing
    offC1()
    setChartZoom(c1, "x0", pinned(10, 40))
    expect(forC1).toHaveBeenCalledTimes(2)
  })
})
