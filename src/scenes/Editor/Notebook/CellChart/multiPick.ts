// A pick of several columns made through a SearchableSelect, one toggle at a
// time.

type Option = { label: string; value: string }

/** The trigger's text: empty when nothing is picked, so the placeholder shows. */
export const summarizePicked = (value: string[], options: Option[]): string => {
  if (value.length === 0) return ""
  // The picker also shows checked columns absent from the options.
  const count = new Set([...value, ...options.map((option) => option.value)])
    .size
  if (value.length === count) return `All (${count})`
  if (value.length <= 2) return value.join(", ")
  return `${value.length} of ${count}`
}

/**
 * Removal preserves survivor order. An addition puts present columns in
 * query order, followed by checked columns absent from the latest result.
 */
export const togglePicked = (
  value: string[],
  name: string,
  columns: { name: string }[],
): string[] => {
  if (value.includes(name)) return value.filter((v) => v !== name)
  const next = new Set([...value, name])
  const present = columns.flatMap(({ name }) =>
    next.delete(name) ? [name] : [],
  )
  return [...present, ...next]
}
