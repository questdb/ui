import type { NotebookVariable } from "../../../../store/notebook"
import { findVariableReferences } from "../declareClause"
import {
  shadowDeclaration,
  variableToDeclareEntry,
  type Declaration,
} from "./declareEntries"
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
  // Of a value that the definition holds. No answer to a query changes it.
  const value = entry && findVariableReferences(entry.value)
  return { query, value, required: new Set([...query, ...(value ?? [])]) }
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
  if (
    variable.includeAll &&
    variable.all.mode === "custom" &&
    variable.selected !== "all"
  )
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
  entries: readonly Declaration[],
) => {
  const roots = findVariableReferences(sql)
  // A statement can itself use the name chosen for a private input. That
  // doesn't make it a public binding: move it out of the statement's way.
  let available = entries
  for (const entry of entries) {
    if (entry.privateInput && roots.has(entry.name.toLowerCase())) {
      const moved = [...available]
      shadowDeclaration(moved, entry.name, roots)
      available = moved
    }
  }
  return {
    ...resolveBindings(roots, available, ({ value }) =>
      findVariableReferences(value),
    ),
    roots,
    available,
  }
}

export const referencedDeclareEntries = (
  sql: string,
  entries: readonly Declaration[],
): Declaration[] => resolveStatementBindings(sql, entries).entries

/**
 * The names (lower case) of the variables a statement needs, by scope. `all`
 * also has those that nothing defines.
 */
export const requiredVariables = (
  sql: string,
  shared: readonly NotebookVariable[],
  local: readonly NotebookVariable[],
) => {
  const { entries, missing } = resolveBindings(
    findVariableReferences(sql),
    [...shared, ...local],
    (variable) => variableInputs(variable).required,
  )
  const namesOf = (scope: readonly NotebookVariable[]): ReadonlySet<string> =>
    new Set(
      entries.flatMap((variable) =>
        scope.includes(variable) ? [variable.name.toLowerCase()] : [],
      ),
    )
  const required = { shared: namesOf(shared), local: namesOf(local) }
  return {
    ...required,
    all: new Set([...required.shared, ...required.local, ...missing]),
  }
}
export type RequiredVariables = ReturnType<typeof requiredVariables>
