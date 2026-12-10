import { clamp } from "../../../../utils/clamp"

/** A measurement track has a finite, increasing range. */
export const measurementScale = (min: number, max: number) => {
  if (!(min < max) || !Number.isFinite(min) || !Number.isFinite(max))
    return null

  const bound = (value: number) => clamp(value, min, max)
  // Halve both ends when subtracting two finite extremes would overflow.
  const factor = Number.isFinite(max - min) ? 1 : 0.5
  const start = min * factor
  const span = max * factor - start
  return {
    clamp: bound,
    fraction: (value: number) => (bound(value) * factor - start) / span,
  }
}
