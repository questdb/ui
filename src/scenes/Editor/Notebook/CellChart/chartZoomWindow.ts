// A chart's zoom window, as ECharts holds it. A wheel or slider zoom keeps a
// share of the x axis (percent), so a refresh with more rows moves the shown
// range with the data. A drag selection keeps axis values, so the selected
// range stays put. Restoring the window the same way keeps the chart showing
// the range it showed before a remount.
export type ZoomValues = { startValue: number; endValue: number }

export type ZoomWindow = { start: number; end: number; values?: ZoomValues }

export const FULL_ZOOM_WINDOW: ZoomWindow = { start: 0, end: 100 }

export const isZoomed = ({ start, end }: ZoomWindow): boolean =>
  start > 0 || end < 100

type MountedZoomControl = {
  type?: string
  disabled?: boolean
  show?: boolean
  start?: number
  end?: number
}

export const mountedZoomControls = (mounted: {
  dataZoom?: unknown
}): MountedZoomControl[] =>
  Array.isArray(mounted.dataZoom)
    ? (mounted.dataZoom as MountedZoomControl[])
    : []

type ZoomRange = { startValue?: unknown; endValue?: unknown }

// The values a zoom action moved the window to, when it moved it by value.
const valuesOf = (event: unknown): ZoomValues | undefined => {
  const action = event as (ZoomRange & { batch?: ZoomRange[] }) | undefined
  const range = action?.batch?.[0] ?? action
  return typeof range?.startValue === "number" &&
    typeof range.endValue === "number"
    ? { startValue: range.startValue, endValue: range.endValue }
    : undefined
}

// Every zoom control of the axis shares one window; the percentages are read
// off the in-plot control, and the values off the action that moved it.
export const zoomWindowOf = (
  mounted: { dataZoom?: unknown },
  event: unknown,
): ZoomWindow | undefined => {
  const inside = mountedZoomControls(mounted).find(
    (control) => control.type === "inside",
  )
  if (typeof inside?.start !== "number" || typeof inside.end !== "number")
    return undefined
  const values = valuesOf(event)
  return values
    ? { start: inside.start, end: inside.end, values }
    : { start: inside.start, end: inside.end }
}

export const zoomAction = (zoom: ZoomWindow) => ({
  type: "dataZoom",
  ...(zoom.values ?? { start: zoom.start, end: zoom.end }),
})
