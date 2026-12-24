import { findVariableReferences } from "../variables/references"

// Only names matter here. Variable values and list options stay owned by the
// destination notebook, independently of the clipboard and undo history.
export const findMissingVariables = (
  sql: string,
  availableNames: Iterable<string>,
): string[] => {
  const available = new Set(
    Array.from(availableNames, (name) => name.toLowerCase()),
  )
  return [...findVariableReferences(sql)].filter((name) => !available.has(name))
}
