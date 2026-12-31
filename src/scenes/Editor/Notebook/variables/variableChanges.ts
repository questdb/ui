import type { DeclareEntry, NotebookVariable } from "../../../../store/notebook"
import { findVariableReferences, variableInputs } from "./references"

const lower = (name: string) => name.toLowerCase()

// The same change can affect a list's declaration without changing the query
// that supplies its options. Only the latter needs a new fetch.
export const resolveVariableChanges = (
  variables: readonly NotebookVariable[],
  changed: readonly string[],
  refresh: readonly string[] = [],
  prefixEntries: readonly DeclareEntry[] = [],
) => {
  const dependents = new Map<string, string[]>()
  const addInputs = (name: string, inputs: ReadonlySet<string>) => {
    for (const dependency of inputs) {
      const names = dependents.get(dependency) ?? []
      names.push(lower(name))
      dependents.set(dependency, names)
    }
  }
  // A notebook can read a derived global whose input changed, even when the
  // global's own expression stayed the same.
  for (const { name, value } of prefixEntries)
    addInputs(name, findVariableReferences(value))
  const inputs = variables.map((variable) => {
    const references = variableInputs(variable)
    addInputs(variable.name, references.required)
    return references
  })
  const refreshNames = new Set(refresh.map(lower))
  const affected = new Set([...changed.map(lower), ...refreshNames])
  // Set iteration visits names added along the way and terminates on cycles.
  for (const name of affected)
    for (const dependent of dependents.get(name) ?? []) affected.add(dependent)

  const plan = variables.map((variable, index) => ({
    variable,
    inputs: inputs[index],
    refreshQuery:
      refreshNames.has(lower(variable.name)) ||
      [...inputs[index].query].some((name) => affected.has(name)),
  }))
  return { affected, plan }
}

export const affectedVariables = (
  changed: readonly string[],
  variables: readonly NotebookVariable[] | undefined,
): ReadonlySet<string> =>
  resolveVariableChanges(variables ?? [], changed).affected

const readsQueryValue = (variable: NotebookVariable): boolean =>
  variable.kind === "list" &&
  variable.source.type === "query" &&
  variable.selected === "all" &&
  variable.all.mode === "list"

/** The variables whose value can move with the changed ones. */
export const variablesMovedBy = (
  changed: readonly string[],
  variables: readonly NotebookVariable[],
  { includeQuery }: { includeQuery: boolean } = { includeQuery: true },
): ReadonlySet<string> => {
  const direct = new Set(changed.map(lower))
  const moved = new Set(direct)
  for (const variable of variables) {
    const key = lower(variable.name)
    const { value, query } = variableInputs(variable)
    const inputs =
      value ?? (includeQuery && readsQueryValue(variable) ? query : [])
    if ([...inputs].some((name) => moved.has(name))) moved.add(key)
    else if (!direct.has(key)) moved.delete(key)
  }
  return moved
}

const withSortedKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withSortedKeys)
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, withSortedKeys(record[key])]),
    )
  }
  return value
}

const serialize = (variable: NotebookVariable): string =>
  JSON.stringify(withSortedKeys(variable))

export const variablesEqual = (
  a: NotebookVariable[],
  b: NotebookVariable[],
): boolean =>
  a.length === b.length &&
  a.every((variable, index) => serialize(variable) === serialize(b[index]))

const definitionOf = (variable: NotebookVariable): NotebookVariable =>
  variable.kind === "list"
    ? { ...variable, selected: "all", valueAuthored: undefined }
    : variable

export const changedVariableNames = (
  before: NotebookVariable[],
  after: NotebookVariable[],
): string[] => {
  const previous = new Map(before.map((v) => [v.name, serialize(v)]))
  const names = after.flatMap((variable, index) => {
    const { name } = variable
    const isSame =
      previous.get(name) === serialize(variable) && before[index]?.name === name
    previous.delete(name)
    return isSame ? [] : [name]
  })
  return [...names, ...previous.keys()]
}

export const redefinedVariableNames = (
  before: NotebookVariable[],
  after: NotebookVariable[],
): string[] =>
  changedVariableNames(before.map(definitionOf), after.map(definitionOf))
