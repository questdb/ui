import { getQueriesFromText } from "../../Monaco/utils"
import { parseDeclareBlock } from "../declareUtils"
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
  const missing = new Set<string>()
  for (const statement of getQueriesFromText(sql)) {
    const local = new Set(
      parseDeclareBlock(statement).map(({ name }) => name.toLowerCase()),
    )
    for (const name of findVariableReferences(statement)) {
      if (!available.has(name) && !local.has(name)) missing.add(name)
    }
  }
  return [...missing]
}
