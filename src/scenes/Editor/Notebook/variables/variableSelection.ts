import type {
  DeclareEntry,
  ListVariable,
  NotebookVariable,
  VariableOption,
} from "../../../../store/notebook"
import { findVariable } from "../declareUtils"

/** The SQL values a variable holds: one for a value, any number for a list. */
export const heldValues = (
  variable: NotebookVariable | undefined,
): readonly string[] => {
  if (!variable) return []
  if (variable.kind !== "list") return [variable.value]
  return variable.selected === "all"
    ? []
    : variable.selected.map((option) => option.value)
}

/** Whether a click on `value` would leave the variable as it is. */
export const holdsOnly = (
  variable: NotebookVariable | undefined,
  value: string,
): boolean => {
  const held = heldValues(variable)
  return held.length === 1 && held[0] === value
}

export const withSelection = (
  variable: ListVariable,
  selected: ListVariable["selected"],
): ListVariable => {
  // Selected values come from query results.
  const { valueAuthored: _, ...rest } = variable
  return { ...rest, selected }
}

/**
 * The variable with the mark of its value. Only a value that the saved variable
 * does not hold is new, and written by the user. One that it holds can come from
 * query results: put back or entered again, it keeps the mark that it has there.
 */
export const withValueMark = (
  variable: NotebookVariable,
  saved: NotebookVariable | undefined,
): NotebookVariable => {
  const { valueAuthored: _, ...unmarked } = variable
  // The user writes no selection, so a list has the mark that it is saved with.
  const isNew =
    variable.kind !== "list" && !heldValues(saved).includes(variable.value)
  return isNew || saved?.valueAuthored
    ? { ...unmarked, valueAuthored: true }
    : unmarked
}

/** The variable set to a clicked SQL value; the same object if it holds it. */
export const withClickedValue = (
  variable: NotebookVariable,
  value: string,
  options: readonly VariableOption[],
): NotebookVariable => {
  if (holdsOnly(variable, value)) return variable
  if (variable.kind === "list") {
    const option = options.find((o) => o.value === value)
    return withSelection(variable, [option ?? { value, label: value }])
  }
  const { valueAuthored: _, ...rest } = variable
  return { ...rest, value }
}

/** A variable the user, or an agent, wrote as a SQL expression. */
const authoredExpression = ({
  name,
  value,
}: DeclareEntry): NotebookVariable => ({
  name,
  kind: "expression",
  value,
  valueAuthored: true,
})

/** The variables with the ones a drawer created; declared ones are kept. */
export const withCreatedVariables = (
  variables: NotebookVariable[],
  globals: NotebookVariable[],
  created: DeclareEntry[],
): NotebookVariable[] => {
  const out = [...variables]
  for (const entry of created) {
    if (!findVariable([...globals, ...out], entry.name))
      out.push(authoredExpression(entry))
  }
  return out
}
