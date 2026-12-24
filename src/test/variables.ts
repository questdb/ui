import type { DeclareEntry, NotebookVariable } from "../store/notebook"

/** SQL expression variables, by name. */
export const expressions = (
  values: Record<string, string>,
): (NotebookVariable & DeclareEntry)[] =>
  Object.entries(values).map(([name, value]) => ({
    name,
    kind: "expression",
    value,
  }))
