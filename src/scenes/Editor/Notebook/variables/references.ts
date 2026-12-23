import type { DeclareEntry, NotebookVariable } from "../../../../store/notebook"
import { findVariableReferences } from "../declareClause"
import { variableToDeclareEntry } from "./declareEntries"
import { parseCustomEntries } from "./listOptions"

export { findVariableReferences }

// A list's query and its value are separate SQL scopes. A picked expression
// still runs after it disappears from the options. Query-backed All has no
// stored expression: its values come from the query itself.
export const variableInputs = (variable: NotebookVariable) => {
  const query =
    variable.kind === "list" && variable.source.type === "query"
      ? findVariableReferences(variable.source.query)
      : new Set<string>()
  const entry = variableToDeclareEntry(variable, {})
  const required = new Set(query)
  if (entry) {
    for (const name of findVariableReferences(entry.value)) required.add(name)
  }
  return { query, required }
}

// Sharing and validating a definition also needs the other choices. A label
// is display text, not part of the expression.
export const variableReferences = (
  variable: NotebookVariable,
  inputs = variableInputs(variable),
): Set<string> => {
  if (variable.kind !== "list") return inputs.required
  const references = new Set(inputs.required)
  const add = (value: string) => {
    for (const name of findVariableReferences(value)) references.add(name)
  }
  if (
    variable.source.type === "custom" &&
    (variable.selected !== "all" || variable.all.mode === "custom")
  ) {
    for (const option of parseCustomEntries(variable.source.entries))
      add(option.value)
  }
  if (variable.all.mode === "custom" && variable.selected !== "all")
    add(variable.all.value)
  return references
}

export const referencesAny = (
  sql: string,
  names: Iterable<string>,
): boolean => {
  const found = findVariableReferences(sql)
  for (const name of names) {
    if (found.has(name.toLowerCase())) return true
  }
  return false
}

// Each assignment sees only earlier bindings. Walking backwards resolves its
// inputs before a later binding can shadow them, and keeps declaration order.
export const resolveBindings = <T extends { name: string }>(
  roots: ReadonlySet<string>,
  bindings: readonly T[],
  references: (binding: T) => ReadonlySet<string>,
) => {
  const missing = new Set(roots)
  const entries: T[] = []
  for (let i = bindings.length - 1; missing.size && i >= 0; i--) {
    const binding = bindings[i]
    if (!missing.delete(binding.name.toLowerCase())) continue
    entries.push(binding)
    for (const name of references(binding)) missing.add(name)
  }
  return { entries: entries.reverse(), missing }
}

export const resolveStatementBindings = (
  sql: string,
  entries: readonly DeclareEntry[],
) =>
  resolveBindings(findVariableReferences(sql), entries, ({ value }) =>
    findVariableReferences(value),
  )

export const referencedDeclareEntries = (
  sql: string,
  entries: readonly DeclareEntry[],
): DeclareEntry[] => resolveStatementBindings(sql, entries).entries

/** The inputs a statement needs, including names still without a definition. */
export const requiredVariableNames = (
  sql: string,
  variables: readonly NotebookVariable[],
): Set<string> => {
  const { entries, missing } = resolveBindings(
    findVariableReferences(sql),
    variables,
    (variable) => variableInputs(variable).required,
  )
  return new Set([...entries.map(({ name }) => name.toLowerCase()), ...missing])
}
