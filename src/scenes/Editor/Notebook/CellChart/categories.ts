// Ordinary text stays stable for ECharts and persisted selections. Encode
// everything else so NULL, empty text, numbers and text never share a key.
const PREFIX = "\u241f"
const NULL_LABEL = "(null)"
const EMPTY_LABEL = "(empty)"

export const categoryKey = (raw: unknown): string =>
  typeof raw === "string" &&
  raw !== "" &&
  raw !== NULL_LABEL &&
  raw !== EMPTY_LABEL &&
  !raw.startsWith(PREFIX)
    ? raw
    : PREFIX + JSON.stringify([raw ?? null])

export const categoryOfKey = (key: string): unknown => {
  if (!key.startsWith(PREFIX)) return key
  try {
    const decoded: unknown = JSON.parse(key.slice(PREFIX.length))
    return Array.isArray(decoded) && decoded.length === 1
      ? (decoded[0] as unknown)
      : key
  } catch {
    return key
  }
}

/** The string used by existing notebook color pins and state mappings. */
export const legacyCategoryValue = (raw: unknown): string => {
  if (raw == null) return ""
  if (typeof raw === "string") return raw
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw)
  return JSON.stringify(raw) ?? ""
}

export const categoryLabel = (raw: unknown): string => {
  if (raw == null) return NULL_LABEL
  if (raw === "") return EMPTY_LABEL
  return raw === NULL_LABEL ||
    raw === EMPTY_LABEL ||
    (typeof raw === "string" && raw.startsWith('"'))
    ? JSON.stringify(raw)
    : legacyCategoryValue(raw)
}

export const categoryLabelOfKey = (key: string): string =>
  categoryLabel(categoryOfKey(key))

export const legacyCategoryOfKey = (key: string): string =>
  legacyCategoryValue(categoryOfKey(key))
