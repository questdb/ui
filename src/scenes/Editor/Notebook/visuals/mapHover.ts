import type { EChartsType } from "echarts"
import type { ElementEvent } from "zrender/lib/Element.js"

// ECharts replaces region paths on a redraw. ZRender normally hit-tests only
// when the pointer moves, so the replacement never receives the initial hover.
export function bindMapHover(chart: EChartsType) {
  const zr = chart.getZr()
  const host = chart.getDom()
  let last: ElementEvent | undefined
  const move = (event: ElementEvent) => {
    last = event.zrByTouch ? undefined : event
  }
  const leave = () => {
    last = undefined
  }
  const restore = () => {
    if (
      !last?.target ||
      last.target.__zr ||
      !(last.event instanceof MouseEvent)
    )
      return
    const { clientX, clientY } = last.event
    const underPointer = host.ownerDocument.elementFromPoint(clientX, clientY)
    if (!underPointer || !host.contains(underPointer)) {
      leave()
      return
    }
    // As on resize, discard the detached hit target before testing the
    // stationary pointer against the new geometry and updating its tooltip.
    zr.handler.resize()
    underPointer.dispatchEvent(
      new MouseEvent(last.event.type, { bubbles: true, clientX, clientY }),
    )
  }
  zr.on("mousemove", move)
  zr.on("globalout", leave)
  zr.on("rendered", restore)
  return () => {
    zr.off("mousemove", move)
    zr.off("globalout", leave)
    zr.off("rendered", restore)
  }
}
