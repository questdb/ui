import type {
  NotebookSettings,
  NotebookVariable,
} from "../../../../store/notebook"
import { variablesEqual } from "./variableChanges"

export type VariableSettings = Pick<NotebookSettings, "variables" | "timeRange">

export const withVariableSettings = (
  settings: NotebookSettings,
  { variables, timeRange }: VariableSettings,
): NotebookSettings => {
  const { variables: _, timeRange: __, ...rest } = settings
  return {
    ...rest,
    ...(variables && { variables }),
    ...(timeRange && { timeRange }),
  }
}

// Value and provenance form one edit. In particular, a click must clear the
// authored flag of the value it replaces, not inherit it from the definition.
// Null if the two are of different kinds.
const withValueOf = (
  target: NotebookVariable,
  pick: NotebookVariable,
): NotebookVariable | null => {
  const { valueAuthored: _, ...definition } = target
  const origin = pick.valueAuthored ? { valueAuthored: true as const } : {}
  if (definition.kind === "list" && pick.kind === "list")
    return { ...definition, ...origin, selected: pick.selected }
  if (definition.kind !== "list" && pick.kind !== "list")
    return { ...definition, ...origin, value: pick.value }
  return null
}

/**
 * The stored shared variable with the value of a pick, or null when another tab
 * or an agent changed its definition: a value of the old one needs a fresh
 * choice. How it is shown can differ.
 */
export const withPickedValue = (
  stored: NotebookVariable,
  picked: NotebookVariable,
): NotebookVariable | null => {
  const next = withValueOf(stored, picked)
  const { label, description } = stored
  const expected = { ...picked, label, description }
  if (expected.kind === "list" && stored.kind === "list")
    expected.sort = stored.sort
  return next && variablesEqual([next], [expected]) ? next : null
}
