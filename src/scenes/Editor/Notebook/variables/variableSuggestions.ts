import type { VariableSuggestion } from "../../Monaco/questdb-sql/variableCompletion"
import type { DeclareEntry, NotebookVariable } from "../../../../store/notebook"
import { effectiveVariables } from "./scope"
import { isTimeVariableName } from "./timeRange"

const TIME_RANGE_DESCRIPTION = "Time range"

export const variableSuggestions = (
  globals: NotebookVariable[],
  local: NotebookVariable[],
  entries: DeclareEntry[],
): VariableSuggestion[] => {
  const values = new Map(
    entries.map(({ name, value }) => [name.toLowerCase(), value]),
  )
  const timeBuiltIns = entries
    .filter((entry) => isTimeVariableName(entry.name))
    .map((entry) => ({
      name: entry.name,
      value: entry.value,
      description: TIME_RANGE_DESCRIPTION,
    }))
  const user = new Map<string, VariableSuggestion>()
  for (const { variable, scope } of effectiveVariables(globals, local)) {
    const key = variable.name.toLowerCase()
    if (isTimeVariableName(key) && values.has(key)) continue
    // Only the last definition can be selected by inserting @name. Keep it
    // in its own scope's position, with its spelling and description.
    user.delete(key)
    user.set(key, {
      name: variable.name,
      value: values.get(key),
      description:
        variable.description ??
        (scope === "global" ? "All notebooks" : "This notebook"),
    })
  }
  return [...timeBuiltIns, ...user.values()]
}
