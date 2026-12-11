import { isHighlightHue } from "../../../../components/ResultGrid/highlight/types"
import { isRecord } from "../../../../utils/values"
import { isTone } from "../../../../utils/formats/columnFormat"
import type { ChartReference } from "./chartTypes"

// QuestDB dates and timestamps are UTC. datetime-local inputs omit the zone.
export const guideTime = (value: unknown): number | undefined => {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d{1,9})?)?(?:Z|[+-]\d\d:\d\d)?)?$/i.test(
      value,
    )
  )
    return
  const iso = value.replace(" ", "T")
  const utc =
    iso.length === 10
      ? iso + "T00:00:00Z"
      : /Z$|[+-]\d\d:\d\d$/i.test(iso)
        ? iso
        : iso + "Z"
  // Date.parse normalizes impossible dates such as February 30 into March.
  const day = iso.slice(0, 10)
  const midnight = Date.parse(day + "T00:00:00Z")
  if (
    !Number.isFinite(midnight) ||
    new Date(midnight).toISOString().slice(0, 10) !== day
  )
    return
  const time = Date.parse(utc)
  if (Number.isFinite(time)) return time
}

// Fixed category endpoints are selected from plotted rows. The tool edits the
// references as one list, so a partial list cannot be safely echoed back.
export const referencesNeedRead = (
  refs: ChartReference[] | undefined,
): boolean =>
  refs?.some((ref) => ref?.kind === "category" && ref.source == null) ?? false

export const parseReference = (r: unknown): ChartReference | string => {
  if (!isRecord(r) || (r.type !== "line" && r.type !== "band"))
    return "Choose Line or Band."
  const ref: ChartReference = { type: r.type }
  if (r.axis != null) {
    if (r.axis !== "left" && r.axis !== "right" && r.axis !== "x")
      return "Choose an axis."
    ref.axis = r.axis
  }
  if (r.kind != null) {
    if (r.kind !== "number" && r.kind !== "time" && r.kind !== "category")
      return "Choose a supported axis type."
    ref.kind = r.kind
  }
  if (r.source != null) {
    if (
      typeof r.source !== "number" ||
      !Number.isSafeInteger(r.source) ||
      r.source < 0
    )
      return "Choose a source query."
    ref.source = r.source
  }
  if (r.labelColumn != null) {
    if (
      ref.source === undefined ||
      typeof r.labelColumn !== "string" ||
      !r.labelColumn
    )
      return "Choose a label column."
    if (r.label) return "Choose fixed text or a label column."
    ref.labelColumn = r.labelColumn
  }
  if (r.color != null) {
    if (!isHighlightHue(r.color) && !isTone(r.color))
      return "Choose a theme colour."
    ref.color = r.color
  }
  if (r.label != null && typeof r.label !== "string")
    return "Enter a text label."
  if (typeof r.label === "string" && r.label) ref.label = r.label
  const fields =
    r.type === "line" ? (["value"] as const) : (["from", "to"] as const)
  for (const field of fields) {
    const v = r[field]
    if (field !== "value" && v == null) {
      // Old fixed numeric references used an omitted bound for an open edge.
      if (r.kind == null && r.source == null) continue
      if (v === null) {
        ref[field] = null
        continue
      }
      return "Set both band bounds or choose Axis edge."
    }
    if (ref.source !== undefined) {
      if (typeof v !== "string" || !v)
        return field === "value"
          ? "Choose a column for Value."
          : `Choose a column for ${field === "from" ? "From" : "To"}.`
    } else if (ref.kind === "time") {
      if (guideTime(v) === undefined) return "Enter a UTC timestamp."
    } else if (ref.kind === "category") {
      if (typeof v !== "string") return "Choose a category."
    } else if (typeof v !== "number" || !Number.isFinite(v))
      return "Enter a finite numeric value."
    ref[field] = v as string | number
  }
  if (r.type === "band" && ref.from == null && ref.to == null)
    return "Set at least one band bound."
  return ref
}
