import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import ReactECharts from "echarts-for-react/lib/core"
import type { EChartsOption, EChartsType } from "echarts"
import { createGlobalStyle, useTheme } from "styled-components"
import { echarts } from "./echartsSetup"
import { withZoomDensity } from "./buildEchartsOption"
import { fitLayout } from "./fitLayout"
import { chartZoomDensity, type ChartZoomDensity } from "./chartDensity"
import { CHART_TOOLTIP_CLASS, createQuestdbTheme } from "./questdbTheme"
import { bindChartZoom, type ChartZoomBinding } from "./chartZoomBinding"
import {
  withViewState,
  zoomAxesOf,
  type AxisKey,
  type ZoomState,
} from "./zoomWindow"
import {
  chartLegendSelected,
  chartRoam,
  chartRoamResets,
  subscribeChartZoom,
  chartZoomState,
  resetChartZoom,
  resetOwnChartZoom,
  setChartZoomAxes,
  type ZoomScope,
} from "../cellVirtualization/chartZoomStore"
import { useNotebookBufferId } from "../NotebookProvider"
import {
  settleChartEntryAnimation,
  shouldAnimateChartEntry,
} from "./chartEntryAnimation"
import { CHART_CLICK_TO_VARIABLE } from "../interactions/chartClickFocus"

export type ChartEventHandler = (params: unknown, instance: EChartsType) => void

type Props = {
  option: EChartsOption
  height?: number | string
  isFocused?: boolean
  animateEntry?: boolean
  animate?: boolean
  // Where the chart's zoom and legend selection are kept. Without it they
  // last until the next redraw.
  zoomScope?: ZoomScope
  // False for options that manage their own zoom (custom options, visuals):
  // the renderer then adds no zoom controls.
  zoomable?: boolean
  zoomGestures?: boolean
  /** Lay the option out for the panel's size (custom options, visuals). */
  fit?:
    | boolean
    | ((
        option: EChartsOption,
        size: { width: number; height: number },
      ) => EChartsOption)
  // ECharts events such as click.
  events?: Record<string, ChartEventHandler>
  // Called with the live instance after it mounts, and with null on unmount.
  onInstance?: (instance: EChartsType | null) => void
  onOptionApplied?: (instance: EChartsType) => void
}

const NO_ZOOM: ChartZoomDensity = { slider: false, wheel: false }
const NO_STATES = new Map<AxisKey, ZoomState>()

const zoomControlsHidden = (density: ChartZoomDensity): boolean =>
  !density.slider && !density.wheel

const armDragZoom = (instance: EChartsType, armed: boolean) =>
  instance.dispatchAction(
    {
      type: "takeGlobalCursor",
      key: "dataZoomSelect",
      dataZoomSelectActive: armed,
    },
    { silent: true },
  )

const DRAG_SELECT_THRESHOLD_PX = 2

// The tooltip lives in the document body, outside the chart wrapper.
const HideChartTooltips = createGlobalStyle`
  .${CHART_TOOLTIP_CLASS} {
    visibility: hidden !important;
  }
`

export const ChartRenderer = ({
  option,
  height = "100%",
  isFocused = true,
  animateEntry = true,
  animate = true,
  zoomScope,
  zoomable = true,
  zoomGestures = false,
  fit = false,
  events: extraEvents,
  onInstance,
  onOptionApplied,
}: Props) => {
  const bufferId = useNotebookBufferId()
  const theme = useTheme()
  const [zoomDensity, setZoomDensity] = useState<ChartZoomDensity | null>(null)
  const [selectingRange, setSelectingRange] = useState(false)
  const reactEchartsRef = useRef<ReactECharts | null>(null)
  const wrapperRef = useRef<HTMLDivElement | null>(null)
  const optionRef = useRef(option)
  // Decided once per mount: a chart mounting into an already-settled
  // notebook (scroll remount) skips the entry animation.
  const animateEntryRef = useRef(
    animateEntry && shouldAnimateChartEntry(bufferId),
  )
  const firstInstanceDoneRef = useRef(false)
  const onInstanceRef = useRef(onInstance)
  const onOptionAppliedRef = useRef(onOptionApplied)
  useLayoutEffect(() => {
    onOptionAppliedRef.current = onOptionApplied
  }, [onOptionApplied])
  useEffect(() => {
    onInstanceRef.current = onInstance
  }, [onInstance])

  const chartTheme = useMemo(
    () => createQuestdbTheme(theme.color),
    [theme.color],
  )
  const density = zoomable ? zoomDensity : NO_ZOOM
  const [size, setSize] = useState<{ width: number; height: number } | null>(
    null,
  )
  const optionToDraw = useMemo(() => {
    const zoomed =
      !zoomable || density === null
        ? option
        : withZoomDensity(option, density, zoomGestures)
    if (!fit || !size) return zoomed
    return typeof fit === "function"
      ? fit(zoomed, size)
      : fitLayout(zoomed, size)
  }, [option, density, zoomable, zoomGestures, fit, size])
  const toolbox = optionToDraw.toolbox
  const hasChartZoom = zoomGestures && zoomable && option.xAxis != null
  const hasChartZoomRef = useRef(hasChartZoom)
  const hasDragZoom =
    hasChartZoom &&
    !!toolbox &&
    !Array.isArray(toolbox) &&
    !!toolbox.feature?.dataZoom
  const dragZoomArmed = hasDragZoom && density?.wheel === true
  const optionToDrawRef = useRef(optionToDraw)
  const measureSize = useCallback(
    (width: number, height: number) => {
      if (!fit || width <= 0 || height <= 0) return
      setSize((previous) =>
        previous &&
        Math.abs(previous.width - width) < 1 &&
        Math.abs(previous.height - height) < 1
          ? previous
          : { width, height },
      )
    },
    [fit],
  )
  // Every draw replaces the whole option, so a new instance is needed only
  // where ECharts asks for one: a theme is fixed when an instance is made.
  const key = theme.mode
  const scopeBuffer = zoomScope?.bufferId
  const scopeCell = zoomScope?.cellId
  const scope = useMemo(
    () =>
      scopeBuffer === undefined || scopeCell === undefined
        ? undefined
        : { bufferId: scopeBuffer, cellId: scopeCell },
    [scopeBuffer, scopeCell],
  )
  const zoomAxes = useMemo(() => zoomAxesOf(optionToDraw), [optionToDraw])
  // A Reset of a panned map or graph redraws it without the pan.
  const subscribeRoam = useCallback(
    (listener: () => void) =>
      scope ? subscribeChartZoom(scope, listener) : () => undefined,
    [scope],
  )
  const roamResets = useSyncExternalStore(subscribeRoam, () =>
    scope ? chartRoamResets(scope) : 0,
  )
  const lastRoamReset = useRef(roamResets)
  // The option drawn: the chart's option with the zoom windows and legend
  // selection the store holds. Read when the option changes or a new instance
  // mounts; changes in between reach the instance through its zoom binding.
  const drawn = useMemo(() => {
    // Read first-draw readiness only when building a new chart option.
    // A toolbar render after a zoom must not replay the initial window.
    const suppressEntryAnimation =
      !animateEntryRef.current && !firstInstanceDoneRef.current
    const view = scope
      ? withViewState(
          optionToDraw,
          (axis) => chartZoomState(scope, axis, zoomAxes),
          chartLegendSelected(scope),
          chartRoam(scope),
        )
      : { option: optionToDraw, states: NO_STATES }
    return {
      states: view.states,
      option: {
        ...(suppressEntryAnimation
          ? { ...view.option, animationDuration: 0 }
          : view.option),
        animation: animate,
      },
    }
    // `key`: a new instance draws from the store as it is now.
  }, [optionToDraw, zoomAxes, scope, animate, key, roamResets])
  const drawnRef = useRef(drawn)
  const instanceRef = useRef<EChartsType | null>(null)
  const bindingRef = useRef<ChartZoomBinding | null>(null)
  useEffect(
    () => () => {
      // A remount's new instance can become ready before this deferred
      // cleanup runs; only the disposed instance of the old key is released.
      const instance = instanceRef.current
      if (instance && !instance.isDisposed()) return
      bindingRef.current?.dispose()
      bindingRef.current = null
      instanceRef.current = null
      onInstanceRef.current?.(null)
    },
    [key],
  )
  useEffect(
    () => () => {
      bindingRef.current?.dispose()
      bindingRef.current = null
    },
    [],
  )
  const events = useMemo(() => {
    const bound: Record<string, (params: unknown) => void> = {}
    for (const [name, handler] of Object.entries(extraEvents ?? {})) {
      bound[name] = (params: unknown) => {
        const instance = instanceRef.current
        if (instance) handler(params, instance)
      }
    }
    return bound
  }, [extraEvents])

  const measureDensity = useCallback(
    (width: number, height: number) => {
      if (width <= 0) return
      // The plot is measured with the margins it is drawn with at this size.
      const measured =
        zoomable && typeof fit === "function"
          ? fit(optionRef.current, { width, height })
          : optionRef.current
      const next = chartZoomDensity(measured, width, height)
      setZoomDensity((previous) =>
        previous?.slider === next.slider && previous.wheel === next.wheel
          ? previous
          : next,
      )
    },
    [fit, zoomable],
  )

  const handleChartReady = useCallback<
    NonNullable<React.ComponentProps<typeof ReactECharts>["onChartReady"]>
  >(
    (instance) => {
      bindingRef.current?.dispose()
      bindingRef.current = null
      instanceRef.current = instance
      if (scope) {
        setChartZoomAxes(scope, zoomAxesOf(optionToDrawRef.current))
        const binding = bindChartZoom(
          instance,
          scope,
          () => optionToDrawRef.current,
        )
        bindingRef.current = binding
        binding.drew(drawnRef.current.states)
        // The same instance can switch from an axisless chart to a zoomable one.
        instance.getZr().on("dblclick", () => {
          if (hasChartZoomRef.current) resetChartZoom(scope)
        })
      }
      if (hasDragZoom) armDragZoom(instance, dragZoomArmed)
      onInstanceRef.current?.(instance)
      onOptionAppliedRef.current?.(instance)
      firstInstanceDoneRef.current = true
      if (animateEntryRef.current) {
        const onFinished = () => {
          instance.off("finished", onFinished)
          settleChartEntryAnimation(bufferId)
        }
        instance.on("finished", onFinished)
      }
    },
    [bufferId, scope, hasDragZoom, dragZoomArmed],
  )

  // The density measurement reads the option from a layout effect, so the
  // ref syncs in one too, ahead of it.
  useLayoutEffect(() => {
    optionRef.current = option
  }, [option])

  // ECharts has drawn the new option (echarts-for-react sets it in its own
  // commit, which runs before this one).
  useLayoutEffect(() => {
    optionToDrawRef.current = optionToDraw
    hasChartZoomRef.current = hasChartZoom
    drawnRef.current = drawn
    const resetRoam = lastRoamReset.current !== roamResets
    lastRoamReset.current = roamResets
    const instance = instanceRef.current
    if (!instance || instance.isDisposed()) return
    // Roaming moves the live chart without changing the wrapper's option.
    // Reset must apply the fitted view even if the wrapper skipped its update.
    if (resetRoam) instance.setOption(drawn.option, { notMerge: true })
    // A replacement option also replaces the toolbox's active cursor.
    // Dispatch against the pending lazy draw so it takes effect in that draw.
    if (hasDragZoom) armDragZoom(instance, dragZoomArmed)
    if (scope) setChartZoomAxes(scope, zoomAxes)
    bindingRef.current?.drew(drawn.states)
    onOptionAppliedRef.current?.(instance)
  }, [
    drawn,
    optionToDraw,
    scope,
    zoomAxes,
    roamResets,
    hasChartZoom,
    hasDragZoom,
    dragZoomArmed,
  ])

  // During a range selection, hide the tooltip until the pointer is released.
  useEffect(() => {
    const node = wrapperRef.current
    if (!node || !dragZoomArmed) return
    let endPress: (() => void) | undefined
    const onPointerDown = (down: PointerEvent) => {
      if (down.button !== 0) return
      const instance = instanceRef.current
      if (!instance || instance.isDisposed()) return
      const bounds = instance.getDom().getBoundingClientRect()
      if (
        !instance.containPixel({ gridIndex: "all" }, [
          down.clientX - bounds.left,
          down.clientY - bounds.top,
        ])
      )
        return
      endPress?.()
      const onMove = (move: PointerEvent) => {
        if (
          Math.hypot(
            move.clientX - down.clientX,
            move.clientY - down.clientY,
          ) >= DRAG_SELECT_THRESHOLD_PX
        )
          setSelectingRange(true)
      }
      const stop = () => {
        setSelectingRange(false)
        window.removeEventListener("pointermove", onMove)
        window.removeEventListener("pointerup", stop)
        window.removeEventListener("pointercancel", stop)
        endPress = undefined
      }
      endPress = stop
      window.addEventListener("pointermove", onMove)
      window.addEventListener("pointerup", stop)
      window.addEventListener("pointercancel", stop)
    }
    node.addEventListener("pointerdown", onPointerDown, { capture: true })
    return () => {
      node.removeEventListener("pointerdown", onPointerDown, { capture: true })
      endPress?.()
    }
  }, [dragZoomArmed])

  // ECharts consumes the wheel event even when the Ctrl-only zoom ignores it.
  // Stop it before ECharts sees it so the browser can scroll the page.
  useEffect(() => {
    if (!hasChartZoom && isFocused) return
    const node = wrapperRef.current
    if (!node) return
    const stop = (e: WheelEvent) => {
      if (!hasChartZoom || !e.ctrlKey) e.stopPropagation()
    }
    node.addEventListener("wheel", stop, { capture: true })
    return () => node.removeEventListener("wheel", stop, { capture: true })
  }, [hasChartZoom, isFocused])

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
      measureDensity(box.width, box.height)
      measureSize(box.width, box.height)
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
  }, [measureDensity, measureSize])

  // The chart mounts once the wrapper is measured, so the first instance
  // already carries the right slider decision instead of remounting for it.
  useLayoutEffect(() => {
    const rect = wrapperRef.current?.getBoundingClientRect()
    if (rect?.width) measureDensity(rect.width, rect.height)
    if (rect) measureSize(rect.width, rect.height)
  }, [measureDensity, measureSize, option])

  // Without a slider or a wheel nothing can move the window back, so a
  // window the chart holds on its own resets (a linked window stays).
  useEffect(() => {
    if (!zoomable || !scope) return
    if (zoomDensity === null || !zoomControlsHidden(zoomDensity)) return
    resetOwnChartZoom(scope)
  }, [zoomDensity, zoomable, scope])

  return (
    <div
      ref={wrapperRef}
      {...(extraEvents?.click && { [CHART_CLICK_TO_VARIABLE]: "" })}
      style={{
        width: "100%",
        height: typeof height === "number" ? `${height}px` : height,
      }}
    >
      {selectingRange && <HideChartTooltips />}
      {density !== null && (!fit || size !== null) && (
        <ReactECharts
          key={key}
          ref={reactEchartsRef}
          echarts={echarts}
          option={drawn.option}
          theme={chartTheme}
          notMerge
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
}
