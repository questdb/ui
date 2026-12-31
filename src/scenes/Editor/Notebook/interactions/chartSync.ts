import type { EChartsType } from "echarts"
import { chartSyncOf } from "../cellVirtualization/chartZoomStore"
import { isTimeChart } from "../CellChart/liveZoom"
export { chartSyncOf, setChartSync } from "../cellVirtualization/chartZoomStore"

// Links a notebook's time charts: moving over one shows the same time on the
// others (a crosshair, optionally with their tooltips). Charts join by
// notebook; each chart registers its live instance and leaves on unmount.
// The zoom store holds the notebook's setting and any linked interval.

type Member = { instance: EChartsType; off: () => void }

const groups = new Map<number, Set<Member>>()
// Set while this module drives charts, so their events are not echoed back.
let driving = false

type GridRect = { y?: unknown; height?: unknown }

type GridModel = {
  coordinateSystem?: { getRect?: () => GridRect | undefined }
}

type AxisModel = {
  getCoordSysModel?: () => GridModel | undefined
}

type SyncModel = {
  getComponent(type: "xAxis", index: number): AxisModel | undefined
  getComponent(type: "grid", index: number): GridModel | undefined
}

const xToPixel = (instance: EChartsType, value: number): number | null => {
  try {
    const px = instance.convertToPixel({ xAxisIndex: 0 }, value)
    return typeof px === "number" && Number.isFinite(px) ? px : null
  } catch {
    return null
  }
}

const primaryGridMidpointY = (instance: EChartsType): number => {
  const model = (
    instance as unknown as { getModel?: () => SyncModel | undefined }
  ).getModel?.()
  const grid =
    model?.getComponent("xAxis", 0)?.getCoordSysModel?.() ??
    model?.getComponent("grid", 0)
  const rect = grid?.coordinateSystem?.getRect?.()
  if (
    typeof rect?.y === "number" &&
    typeof rect.height === "number" &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.height)
  ) {
    return rect.y + rect.height / 2
  }
  return instance.getHeight() / 2
}

const others = (bufferId: number, source: EChartsType) =>
  [...(groups.get(bufferId) ?? [])].filter(
    (m) => m.instance !== source && !m.instance.isDisposed(),
  )

const drive = (fn: () => void) => {
  driving = true
  try {
    fn()
  } finally {
    driving = false
  }
}

const showTime = (bufferId: number, source: EChartsType, value: number) => {
  const sync = chartSyncOf(bufferId)
  if (!sync || sync.crosshair === "off") return
  drive(() => {
    for (const { instance } of others(bufferId, source)) {
      if (!isTimeChart(instance)) continue
      const x = xToPixel(instance, value)
      if (x === null) continue
      const y = primaryGridMidpointY(instance)
      if (sync.crosshair === "tooltip") {
        instance.dispatchAction({ type: "showTip", x, y })
      } else {
        instance.dispatchAction({
          type: "updateAxisPointer",
          currTrigger: "mousemove",
          x,
          y,
          tooltipOption: { showContent: false },
        })
      }
    }
  })
}

const hideTime = (bufferId: number, source: EChartsType) => {
  drive(() => {
    for (const { instance } of others(bufferId, source)) {
      if (!isTimeChart(instance)) continue
      instance.dispatchAction({ type: "hideTip" })
      instance.dispatchAction({
        type: "updateAxisPointer",
        currTrigger: "leave",
      })
    }
  })
}

/** Adds a chart to its notebook's group; returns the function that removes it. */
export const joinChartSync = (
  bufferId: number,
  instance: EChartsType,
): (() => void) => {
  let showedTime = false
  const clearPointer = () => {
    if (!showedTime) return
    showedTime = false
    hideTime(bufferId, instance)
  }
  const onPointer = (event: unknown) => {
    const sync = chartSyncOf(bufferId)
    if (driving || !sync || sync.crosshair === "off" || !isTimeChart(instance))
      return
    const info = (
      event as {
        axesInfo?: { axisDim?: string; axisIndex?: number; value?: unknown }[]
      }
    ).axesInfo
    const x = info?.find((a) => a.axisDim === "x" && a.axisIndex === 0)
    if (typeof x?.value === "number") {
      showedTime = true
      showTime(bufferId, instance, x.value)
    } else if (info) {
      clearPointer()
    }
  }
  const onOut = () => {
    const sync = chartSyncOf(bufferId)
    if (!driving && sync && sync.crosshair !== "off" && isTimeChart(instance))
      clearPointer()
  }
  instance.on("updateAxisPointer", onPointer)
  instance.on("globalout", onOut)
  const member: Member = {
    instance,
    off: () => {
      if (instance.isDisposed()) return
      instance.off("updateAxisPointer", onPointer)
      instance.off("globalout", onOut)
    },
  }
  let group = groups.get(bufferId)
  if (!group) {
    group = new Set()
    groups.set(bufferId, group)
  }
  group.add(member)
  return () => {
    member.off()
    group.delete(member)
  }
}
