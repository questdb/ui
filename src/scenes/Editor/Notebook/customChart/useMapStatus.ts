import { useEffect, useState } from "react"
import { ensureMaps, isMapLoaded } from "./maps"

export type MapStatus = "loading" | "error" | "ready"

/**
 * Whether a chart can draw on the named maps now. It is ready only while
 * every map is registered, decided in the render that names them, so a chart
 * edited to a map that is not loaded yet waits instead of drawing without it.
 */
export const useMapStatus = (names: string[]): MapStatus => {
  // Keyed by the names, so a data refresh does not reload (or retry a failed
  // load of) the same maps.
  const key = names.join("\n")
  const ready = names.every(isMapLoaded)
  const [load, setLoad] = useState<{ key: string; failed: boolean }>()
  useEffect(() => {
    setLoad(undefined)
    if (ready) return
    let cancelled = false
    void ensureMaps(key.split("\n")).then(
      () => !cancelled && setLoad({ key, failed: false }),
      () => !cancelled && setLoad({ key, failed: true }),
    )
    return () => {
      cancelled = true
    }
  }, [key, ready])
  if (ready) return "ready"
  if (load?.key !== key) return "loading"
  return load.failed ? "error" : "ready"
}
