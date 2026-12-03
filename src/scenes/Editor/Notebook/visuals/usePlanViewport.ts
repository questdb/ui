import { useLayoutEffect, useRef } from "react"
import { select } from "d3-selection"
import { zoom, zoomIdentity, zoomTransform, type D3ZoomEvent } from "d3-zoom"
import {
  chartRoam,
  chartRoamResets,
  resetChartZoom,
  resetOwnChartZoom,
  setChartRoam,
  setChartZoomAxes,
  subscribeChartZoom,
  type ZoomScope,
} from "../cellVirtualization/chartZoomStore"

export function usePlanViewport(scope: ZoomScope, isFocused: boolean) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const treeRef = useRef<HTMLUListElement>(null)
  const focused = useRef(isFocused)
  useLayoutEffect(() => {
    focused.current = isFocused
  }, [isFocused])

  useLayoutEffect(() => {
    const viewport = viewportRef.current
    const tree = treeRef.current
    if (!viewport || !tree) return
    if (!chartRoam(scope)?.plan) resetOwnChartZoom(scope)
    setChartZoomAxes(scope, { time: false, axes: {} })

    const stage = select(viewport)
    const behavior = zoom<HTMLDivElement, unknown>().duration(0)
    const accepts = behavior.filter()
    behavior.filter(function (event: Event, datum) {
      return (
        (event.type !== "wheel" || focused.current) &&
        accepts.call(this, event, datum)
      )
    })
    let fit = 1
    let restoring = false
    behavior.on(
      "zoom",
      ({ transform }: D3ZoomEvent<HTMLDivElement, unknown>) => {
        tree.style.transform = `translate(${transform.x}px, ${transform.y}px) scale(${transform.k})`
        if (restoring) return
        const [cx, cy] = transform.invert([
          viewport.clientWidth / 2,
          viewport.clientHeight / 2,
        ])
        setChartRoam(scope, {
          plan: {
            center: [cx / tree.offsetWidth, cy / tree.offsetHeight],
            zoom: transform.k / fit,
          },
        })
      },
    )
    stage.call(behavior)

    // Store the center in tree coordinates so resizing or remounting the cell
    // can restore the same point of interest in its new viewport.
    const layout = () => {
      const width = viewport.clientWidth
      const height = viewport.clientHeight
      const treeWidth = tree.offsetWidth
      const treeHeight = tree.offsetHeight
      if (!width || !height || !treeWidth || !treeHeight) return
      fit = Math.min(
        1,
        Math.max(1, width - 24) / treeWidth,
        Math.max(1, height - 24) / treeHeight,
      )
      const minScale = fit / 2
      const maxScale = 4
      behavior.scaleExtent([minScale, maxScale])
      const saved = chartRoam(scope)?.plan
      const center = Array.isArray(saved?.center) ? saved.center : [0.5, 0.5]
      const zoomFactor = typeof saved?.zoom === "number" ? saved.zoom : 1
      const scale = Math.min(maxScale, Math.max(minScale, fit * zoomFactor))
      restoring = true
      behavior.transform(
        stage,
        zoomIdentity
          .translate(width / 2, height / 2)
          .scale(scale)
          .translate(-treeWidth * center[0], -treeHeight * center[1]),
      )
      restoring = false
    }
    const keydown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return
      const step = 40 / zoomTransform(viewport).k
      switch (event.key) {
        case "+":
        case "=":
          behavior.scaleBy(stage, 1.25)
          break
        case "-":
          behavior.scaleBy(stage, 0.8)
          break
        case "ArrowLeft":
          behavior.translateBy(stage, step, 0)
          break
        case "ArrowRight":
          behavior.translateBy(stage, -step, 0)
          break
        case "ArrowUp":
          behavior.translateBy(stage, 0, step)
          break
        case "ArrowDown":
          behavior.translateBy(stage, 0, -step)
          break
        case "Home":
          resetChartZoom(scope)
          break
        default:
          return
      }
      event.preventDefault()
      event.stopPropagation()
    }
    viewport.addEventListener("keydown", keydown)
    let resets = chartRoamResets(scope)
    const unsubscribe = subscribeChartZoom(scope, () => {
      const current = chartRoamResets(scope)
      if (current !== resets) {
        resets = current
        layout()
      }
    })
    layout()
    const observer = new ResizeObserver(layout)
    observer.observe(viewport)
    observer.observe(tree)
    return () => {
      unsubscribe()
      observer.disconnect()
      viewport.removeEventListener("keydown", keydown)
      stage.on(".zoom", null)
      behavior.on("zoom", null)
    }
  }, [scope])
  return { viewportRef, treeRef }
}
