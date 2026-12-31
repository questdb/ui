import { useCallback, useEffect, useRef } from "react"

// Whether the mousemove being handled changed the pointer's position. WebKit
// also sends one when content scrolls under a resting pointer. Call it in a
// component that is mounted before its list opens: the first event only tells
// where the pointer is.
export const usePointerMoved = () => {
  const moved = useRef(false)

  useEffect(() => {
    let last: { x: number; y: number } | null = null
    const track = ({ clientX: x, clientY: y }: MouseEvent) => {
      moved.current = last !== null && (last.x !== x || last.y !== y)
      last = { x, y }
    }
    // Capture, to run before the list's own handler.
    window.addEventListener("mousemove", track, true)
    return () => window.removeEventListener("mousemove", track, true)
  }, [])

  return useCallback(() => moved.current, [])
}
