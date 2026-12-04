import React, {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import ReactECharts from "echarts-for-react/lib/core"
import type { EChartsOption } from "echarts"
import { createGlobalStyle, useTheme } from "styled-components"
import { echarts } from "./echartsSetup"
import { withLegendSelection, withZoomDensity } from "./buildEchartsOption"
import { chartZoomDensity, type ChartZoomDensity } from "./chartDensity"
import {
  isZoomed,
  mountedZoomControls,
  zoomAction,
  zoomWindowOf,
  type ZoomValues,
  type ZoomWindow,
} from "./chartZoomWindow"
import { CHART_TOOLTIP_CLASS, createQuestdbTheme } from "./questdbTheme"
import { useNotebookBufferId } from "../NotebookProvider"
import {
  settleChartEntryAnimation,
  shouldAnimateChartEntry,
} from "./chartEntryAnimation"

export type ChartRendererHandle = {
  resetZoom: () => void
}

type Props = {
  option: EChartsOption
  height?: number | string
  onZoomChange?: (start: number, end: number, values?: ZoomValues) => void
  getLegendSelection?: () => Record<string, boolean> | undefined
  onLegendSelect?: (selected: Record<string, boolean>) => void
  animateEntry?: boolean
  animate?: boolean
  zoomWindow: ZoomWindow
}

// Structural fingerprint — we remount on changes here so stale series from
// the prior option don't linger; routine data refreshes keep the key stable
// so dataZoom state survives the merge.
const structuralKey = (option: EChartsOption): string => {
  const rawSeries = option.series
  const series = Array.isArray(rawSeries)
    ? rawSeries
    : rawSeries
      ? [rawSeries]
      : []
  const seriesTypes = series.map((s) => {
    const spec = s as {
      type?: string
      areaStyle?: unknown
      step?: unknown
      stack?: unknown
    }
    return [
      spec.type ?? "",
      spec.areaStyle ? "a" : "",
      spec.step ? "s" : "",
      spec.stack ? "k" : "",
    ].join("")
  })
  const xAxis = Array.isArray(option.xAxis) ? option.xAxis[0] : option.xAxis
  const yAxis = Array.isArray(option.yAxis) ? option.yAxis[0] : option.yAxis
  const hasZoom = Array.isArray(option.dataZoom) && option.dataZoom.length > 0
  const axisCount = Array.isArray(option.yAxis) ? "2y" : "1y"
  return [
    seriesTypes.join("|"),
    (xAxis as { type?: string } | undefined)?.type ?? "",
    (yAxis as { type?: string } | undefined)?.type ?? "",
    axisCount,
    hasZoom ? "z" : "nz",
  ].join("::")
}

type EChartsInstance = ReturnType<ReactECharts["getEchartsInstance"]>

const zoomControlsHidden = (density: ChartZoomDensity): boolean =>
  !density.slider && !density.wheel

const hasActiveZoomControl = (mounted: { dataZoom?: unknown }): boolean =>
  mountedZoomControls(mounted).some((control) =>
    control.type === "inside" ? !control.disabled : control.show === true,
  )

const armDragZoom = (instance: EChartsInstance, armed: boolean) =>
  instance.dispatchAction({
    type: "takeGlobalCursor",
    key: "dataZoomSelect",
    dataZoomSelectActive: armed,
  })

// A press becomes a drag selection once the pointer travels this far.
const DRAG_SELECT_THRESHOLD_PX = 2

// The tooltip lives in the document body, outside the chart. Only the chart
// under the pointer shows one, so the selecting chart hides them all.
const HideChartTooltips = createGlobalStyle`
  .${CHART_TOOLTIP_CLASS} {
    visibility: hidden !important;
  }
`

export const ChartRenderer = React.forwardRef<ChartRendererHandle, Props>(
  function ChartRenderer(
    {
      option,
      height = "100%",
      onZoomChange,
      getLegendSelection,
      onLegendSelect,
      animateEntry = true,
      animate = true,
      zoomWindow,
    },
    ref,
  ) {
    const bufferId = useNotebookBufferId()
    const theme = useTheme()
    const [zoomDensity, setZoomDensity] = useState<ChartZoomDensity | null>(
      null,
    )
    const reactEchartsRef = useRef<ReactECharts | null>(null)
    const wrapperRef = useRef<HTMLDivElement | null>(null)
    const zoomWindowRef = useRef(zoomWindow)
    const optionRef = useRef(option)
    // Decided once per mount: a chart mounting into an already-settled
    // notebook (scroll remount) skips the entry animation.
    const animateEntryRef = useRef(
      animateEntry && shouldAnimateChartEntry(bufferId),
    )
    const firstInstanceDoneRef = useRef(false)
    const onZoomChangeRef = useRef(onZoomChange)

    const chartTheme = useMemo(
      () => createQuestdbTheme(theme.color),
      [theme.color],
    )
    const optionToDraw = useMemo(
      () =>
        zoomDensity === null ? option : withZoomDensity(option, zoomDensity),
      [option, zoomDensity],
    )
    const key = useMemo(() => structuralKey(optionToDraw), [optionToDraw])
    const instanceKey = `${theme.mode}:${key}`
    const suppressEntryAnimation =
      !animateEntryRef.current && !firstInstanceDoneRef.current
    // ECharts owns live legend changes. Read the saved selection when applying
    // an option, including on theme/structure remounts with unchanged data.
    // No override means a new chart starts with every series visible.
    const renderOption = useMemo(
      () =>
        withLegendSelection(
          {
            ...optionToDraw,
            ...(suppressEntryAnimation ? { animationDuration: 0 } : {}),
            animation: animate,
          },
          getLegendSelection?.(),
        ),
      [
        optionToDraw,
        suppressEntryAnimation,
        animate,
        getLegendSelection,
        instanceKey,
        chartTheme,
      ],
    )
    const events = useMemo(() => {
      const handlers: Record<string, (event: unknown) => void> = {}
      if (onZoomChange) {
        handlers.datazoom = (event) => {
          const instance = reactEchartsRef.current?.getEchartsInstance()
          const zoom =
            instance &&
            zoomWindowOf(instance.getOption() as { dataZoom?: unknown }, event)
          if (zoom) onZoomChange(zoom.start, zoom.end, zoom.values)
        }
      }
      if (onLegendSelect) {
        const report = (event: unknown) => {
          const { selected } = event as { selected?: Record<string, boolean> }
          if (selected) onLegendSelect(selected)
        }
        handlers.legendselectchanged = report
        handlers.legendselectall = report
        handlers.legendinverseselect = report
      }
      return Object.keys(handlers).length > 0 ? handlers : undefined
    }, [onZoomChange, onLegendSelect])

    const measureDensity = useCallback((width: number) => {
      if (width <= 0) return
      const next = chartZoomDensity(optionRef.current, width)
      setZoomDensity((previous) =>
        previous?.slider === next.slider && previous.wheel === next.wheel
          ? previous
          : next,
      )
    }, [])

    const resetZoom = useCallback(() => {
      reactEchartsRef.current?.getEchartsInstance()?.dispatchAction({
        type: "dataZoom",
        start: 0,
        end: 100,
      })
    }, [])

    const handleChartReady = useCallback<
      NonNullable<React.ComponentProps<typeof ReactECharts>["onChartReady"]>
    >(
      (instance) => {
        firstInstanceDoneRef.current = true
        armDragZoom(instance, zoomDensity?.wheel ?? false)
        instance.getZr().on("dblclick", resetZoom)
        const zoom = zoomWindowRef.current
        if (isZoomed(zoom)) {
          const mounted = instance.getOption() as { dataZoom?: unknown }
          if (hasActiveZoomControl(mounted)) {
            instance.dispatchAction(zoomAction(zoom))
          } else {
            // The remounted chart has no control that could move the window
            // back: report the zoom as gone, or the owner's Reset button keeps
            // pointing at a zoom that no longer exists.
            onZoomChangeRef.current?.(0, 100)
          }
        }
        if (animateEntryRef.current) {
          const onFinished = () => {
            instance.off("finished", onFinished)
            settleChartEntryAnimation(bufferId)
          }
          instance.on("finished", onFinished)
        }
      },
      [bufferId, zoomDensity, resetZoom],
    )

    // The density measurement reads the option from a layout effect, so the
    // ref syncs in one too, ahead of it.
    useLayoutEffect(() => {
      optionRef.current = option
    }, [option])

    useEffect(() => {
      zoomWindowRef.current = zoomWindow
    }, [zoomWindow])

    useEffect(() => {
      onZoomChangeRef.current = onZoomChange
    }, [onZoomChange])

    useEffect(() => {
      const instance = reactEchartsRef.current?.getEchartsInstance()
      if (instance && zoomDensity) armDragZoom(instance, zoomDensity.wheel)
    }, [zoomDensity])

    // The tooltip would cover the range being selected, so it hides from the
    // moment a press turns into a drag until the button is released.
    const [selectingRange, setSelectingRange] = useState(false)
    const dragZoomArmed = zoomDensity?.wheel ?? false
    useEffect(() => {
      const node = wrapperRef.current
      if (!node || !dragZoomArmed) return
      let cancelPress: (() => void) | undefined
      const onPointerDown = (down: PointerEvent) => {
        if (down.button !== 0) return
        cancelPress?.()
        const onMove = (move: PointerEvent) => {
          const travel = Math.hypot(
            move.clientX - down.clientX,
            move.clientY - down.clientY,
          )
          if (travel >= DRAG_SELECT_THRESHOLD_PX) setSelectingRange(true)
        }
        const endPress = () => {
          setSelectingRange(false)
          window.removeEventListener("pointermove", onMove)
          window.removeEventListener("pointerup", endPress)
          window.removeEventListener("pointercancel", endPress)
          cancelPress = undefined
        }
        window.addEventListener("pointermove", onMove)
        window.addEventListener("pointerup", endPress)
        window.addEventListener("pointercancel", endPress)
        cancelPress = endPress
      }
      node.addEventListener("pointerdown", onPointerDown, { capture: true })
      return () => {
        node.removeEventListener("pointerdown", onPointerDown, {
          capture: true,
        })
        cancelPress?.()
      }
    }, [dragZoomArmed])

    // ECharts swallows every wheel over the plot once in-plot zoom is armed,
    // even one its Ctrl-only zoom ignores. A plain wheel is stopped before
    // ECharts sees it, so it scrolls the page.
    useEffect(() => {
      const node = wrapperRef.current
      if (!node) return
      const passPlainWheel = (e: WheelEvent) => {
        if (!e.ctrlKey) e.stopPropagation()
      }
      node.addEventListener("wheel", passPlainWheel, { capture: true })
      return () =>
        node.removeEventListener("wheel", passPlainWheel, { capture: true })
    }, [])

    useEffect(() => {
      const wrapper = wrapperRef.current
      if (!wrapper) return

      const resizeTo = (width: number, height: number) => {
        if (width === 0 || height === 0) return
        reactEchartsRef.current?.getEchartsInstance()?.resize({ width, height })
      }

      const observer = new ResizeObserver((entries) => {
        const box = entries[0]?.contentRect
        if (!box) return
        resizeTo(box.width, box.height)
        measureDensity(box.width)
      })
      observer.observe(wrapper)

      const handleVisibility = () => {
        if (document.visibilityState !== "visible") return
        requestAnimationFrame(() => {
          const rect = wrapper.getBoundingClientRect()
          resizeTo(rect.width, rect.height)
        })
      }
      document.addEventListener("visibilitychange", handleVisibility)

      return () => {
        observer.disconnect()
        document.removeEventListener("visibilitychange", handleVisibility)
      }
    }, [measureDensity])

    // The chart mounts once the wrapper is measured, so the first instance
    // already carries the right slider decision instead of remounting for it.
    useLayoutEffect(() => {
      const width = wrapperRef.current?.getBoundingClientRect().width
      if (width) measureDensity(width)
    }, [measureDensity, option])

    // Without a slider or a wheel nothing can move the window back, so a
    // window that outlives its controls resets and the owner hears it go.
    useEffect(() => {
      if (zoomDensity === null || !zoomControlsHidden(zoomDensity)) return
      if (!isZoomed(zoomWindowRef.current)) return
      resetZoom()
      onZoomChangeRef.current?.(0, 100)
    }, [zoomDensity, resetZoom])

    useImperativeHandle(ref, () => ({ resetZoom }), [resetZoom])

    return (
      <div
        ref={wrapperRef}
        style={{
          width: "100%",
          height: typeof height === "number" ? `${height}px` : height,
        }}
      >
        {selectingRange && <HideChartTooltips />}
        {zoomDensity !== null && (
          <ReactECharts
            key={instanceKey}
            ref={reactEchartsRef}
            echarts={echarts}
            option={renderOption}
            theme={chartTheme}
            notMerge={false}
            lazyUpdate
            autoResize={false}
            onEvents={events}
            onChartReady={handleChartReady}
            style={{ height: "100%", width: "100%" }}
            opts={{ renderer: "canvas" }}
          />
        )}
      </div>
    )
  },
)
