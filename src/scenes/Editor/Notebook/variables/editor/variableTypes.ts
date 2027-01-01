import type {
  ListVariable,
  NotebookVariable,
} from "../../../../../store/notebook"
import type { VariableScope } from "../scope"
import { createListVariable } from "../variableDrafts"

export type VariableType = "fixed" | "text" | "custom"

export type ListSourceType = ListVariable["source"]["type"]

export const TYPE_OPTIONS: {
  value: VariableType
  label: string
  description: string
}[] = [
  {
    value: "fixed",
    label: "Fixed",
    description: "One value, inserted exactly as written.",
  },
  {
    value: "text",
    label: "Textbox",
    description:
      "SQL value typed in the variables bar. Put text in quotes, like 'Paris'.",
  },
  {
    value: "custom",
    label: "List",
    description: "A picker fed by a query or by values you define.",
  },
]

export const SCOPE_OPTIONS: {
  value: VariableScope
  label: string
  description: string
}[] = [
  {
    value: "notebook",
    label: "This notebook",
    description: "Set this variable only for the current notebook.",
  },
  {
    value: "global",
    label: "All notebooks",
    description:
      "Set this variable for all notebooks. Variable names must be unique.",
  },
]

export const variableTypeOf = (variable: NotebookVariable): VariableType => {
  switch (variable.kind) {
    case "expression":
      return "fixed"
    case "text":
      return "text"
    case "list":
      return "custom"
  }
}

// A switch leaves what the other type or source holds on the draft, for the way
// back; variablesFromDrafts drops it.
export const withVariableType = (
  variable: NotebookVariable,
  type: VariableType,
): NotebookVariable => {
  if (variableTypeOf(variable) === type) return variable
  switch (type) {
    // Both insert their text as it is written.
    case "fixed":
      return { value: "", ...variable, kind: "expression" }
    case "text":
      return { value: "", ...variable, kind: "text" }
    case "custom":
      return { ...createListVariable(), ...variable, kind: "list" }
  }
}

export const withListSource = (
  variable: ListVariable,
  source: ListSourceType,
): ListVariable => ({
  ...variable,
  source:
    source === "query"
      ? { query: "", ...variable.source, type: "query" }
      : { entries: "", ...variable.source, type: "custom" },
})
