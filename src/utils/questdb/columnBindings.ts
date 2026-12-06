type NamedColumn = { name?: string }

// SQL output has no stable identity beyond the returned name. Always resolve
// against the current schema so a dropped or renamed column cannot bind to
// whichever column now occupies its old position.
export const columnIndexOf = (
  columns: readonly NamedColumn[],
  name: unknown,
): number =>
  typeof name === "string"
    ? columns.findIndex((column) => column.name === name)
    : -1

export const columnIndexesOf = (columns: readonly { name: string }[]) =>
  new Map(columns.map(({ name }, index) => [name, index]))

export const missingColumnNames = (
  columns: readonly NamedColumn[],
  names: readonly string[],
): string[] =>
  [...new Set(names)].filter((name) => columnIndexOf(columns, name) < 0)

// ECharts transforms also accept a numeric string when no dimension has that
// name. Encodes take strings as names and require a number for a position.
export const dimensionIndexOf = (
  columns: readonly NamedColumn[],
  reference: unknown,
  numericText = false,
): number => {
  const named = columnIndexOf(columns, reference)
  if (named >= 0) return named
  const index =
    typeof reference === "number"
      ? reference
      : numericText &&
          typeof reference === "string" &&
          /^(0|[1-9]\d*)$/.test(reference)
        ? Number(reference)
        : -1
  return Number.isInteger(index) && index >= 0 && index < columns.length
    ? index
    : -1
}
