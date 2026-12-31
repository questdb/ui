import type {
  AllMode,
  ExpressionVariable,
  ListSort,
  ListSource,
  ListVariable,
  NotebookVariable,
  NotebookViewState,
  TextVariable,
  VariableOption,
} from "../../../../store/notebook"
import { sameVariableName } from "../variableName"
import { mentionedNames, renameReference } from "./declareEntries"

type RawRecord = Record<string, unknown>

type VariableBase = Pick<
  NotebookVariable,
  "name" | "label" | "description" | "valueAuthored"
>

const LIST_SORTS: ListSort[] = [
  "none",
  "alphaAsc",
  "alphaDesc",
  "numAsc",
  "numDesc",
]

const isRecord = (value: unknown): value is RawRecord =>
  typeof value === "object" && value !== null

const optionalString = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined

const readBase = (raw: RawRecord): VariableBase | null => {
  if (typeof raw.name !== "string") return null
  const label = optionalString(raw.label)
  const description = optionalString(raw.description)
  return {
    name: raw.name,
    ...(label !== undefined ? { label } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(raw.valueAuthored === true ? { valueAuthored: true as const } : {}),
  }
}

const readExpression = (
  raw: RawRecord,
  base: VariableBase,
): ExpressionVariable | null => {
  if (typeof raw.value !== "string") return null
  const { label: _label, ...expressionBase } = base
  return { ...expressionBase, kind: "expression", value: raw.value }
}

const readText = (raw: RawRecord, base: VariableBase): TextVariable | null =>
  typeof raw.value === "string"
    ? { ...base, kind: "text", value: raw.value }
    : null

const readSource = (raw: unknown): ListSource | null => {
  if (!isRecord(raw)) return null
  if (raw.type === "query" && typeof raw.query === "string") {
    return {
      type: "query",
      query: raw.query,
      labelColumn: optionalString(raw.labelColumn),
      regex: optionalString(raw.regex),
    }
  }
  if (raw.type === "custom" && typeof raw.entries === "string") {
    return { type: "custom", entries: raw.entries }
  }
  return null
}

const readOption = (raw: unknown): VariableOption | null => {
  if (!isRecord(raw) || typeof raw.value !== "string") return null
  return {
    value: raw.value,
    label: typeof raw.label === "string" ? raw.label : raw.value,
  }
}

const readSelected = (
  raw: unknown,
  includeAll: boolean,
): ListVariable["selected"] => {
  if (Array.isArray(raw)) {
    return raw.flatMap((item) => {
      const option = readOption(item)
      return option ? [option] : []
    })
  }
  return includeAll ? "all" : []
}

const readAll = (raw: unknown): AllMode =>
  isRecord(raw) && raw.mode === "custom" && typeof raw.value === "string"
    ? { mode: "custom", value: raw.value }
    : { mode: "list" }

const readList = (raw: RawRecord, base: VariableBase): ListVariable | null => {
  const source = readSource(raw.source)
  if (!source) return null
  const includeAll = raw.includeAll === true
  return {
    ...base,
    kind: "list",
    source,
    sort: LIST_SORTS.includes(raw.sort as ListSort)
      ? (raw.sort as ListSort)
      : "none",
    multi: raw.multi === true,
    includeAll,
    all: readAll(raw.all),
    selected: readSelected(raw.selected, includeAll),
  }
}

export const normalizeVariable = (raw: unknown): NotebookVariable | null => {
  if (!isRecord(raw)) return null
  const base = readBase(raw)
  if (!base) return null
  switch (raw.kind) {
    case "text":
      return readText(raw, base)
    case "list":
      return readList(raw, base)
    case "expression":
    case undefined:
    case null:
      return readExpression(raw, base)
    default:
      return null
  }
}

// The fields of a variable that hold SQL.
const SQL_FIELDS = ["value", "query", "entries"]

const mentionedInVariables = (
  variables: readonly NotebookVariable[],
): Set<string> => {
  const names = new Set<string>()
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (!isRecord(value)) return
    for (const [key, field] of Object.entries(value)) {
      if (SQL_FIELDS.includes(key) && typeof field === "string") {
        for (const name of mentionedNames(field)) names.add(name)
      } else {
        visit(field)
      }
    }
  }
  visit(variables)
  return names
}

// The console gives no name twice, but a file can. The last variable of a name
// keeps it, because that is the one that cells read. Each earlier one gets a
// free name, also in the ones down to the next of its name, which read it.
const withUniqueNames = (variables: NotebookVariable[]): NotebookVariable[] => {
  let unique = variables
  for (const [index, { name }] of variables.entries()) {
    const next = variables.findIndex(
      (other, i) => i > index && sameVariableName(other.name, name),
    )
    if (next < 0) continue
    const taken = new Set([
      ...unique.map((variable) => variable.name.toLowerCase()),
      ...mentionedInVariables(unique.slice(index)),
    ])
    let count = 2
    while (taken.has(`${name}_${count}`.toLowerCase())) count++
    const free = `${name}_${count}`
    const readers = JSON.stringify(unique.slice(index + 1, next + 1))
    unique = [
      ...unique.slice(0, index),
      { ...unique[index], name: free },
      ...(JSON.parse(readers, (key, field: unknown) =>
        SQL_FIELDS.includes(key) && typeof field === "string"
          ? renameReference(field, name, free)
          : field,
      ) as NotebookVariable[]),
      ...unique.slice(next + 1),
    ]
  }
  return unique
}

export type NormalizedVariables = {
  variables: NotebookVariable[]
  dropped: string[]
}

const droppedName = (raw: unknown): string =>
  isRecord(raw) && typeof raw.name === "string" && raw.name !== ""
    ? raw.name
    : "unnamed"

export const normalizeVariableList = (raw: unknown[]): NormalizedVariables => {
  const variables: NotebookVariable[] = []
  const dropped: string[] = []
  for (const item of raw) {
    const variable = normalizeVariable(item)
    if (variable) variables.push(variable)
    else dropped.push(droppedName(item))
  }
  return { variables: withUniqueNames(variables), dropped }
}

export const normalizeVariables = (raw: unknown): NotebookVariable[] => {
  // Early notebooks stored a `{ name: value }` map instead of a list.
  const list = Array.isArray(raw)
    ? raw
    : Object.entries(isRecord(raw) ? raw : {}).map(([name, value]) => ({
        name,
        value,
      }))
  return normalizeVariableList(list).variables
}

const isTyped = (raw: unknown): boolean =>
  isRecord(raw) && typeof raw.kind === "string" && typeof raw.name === "string"

/**
 * A stored notebook with its variables as the console stores them now. Those
 * stay as they are, also of a kind that only a newer console knows.
 */
export const withNormalizedVariables = (
  view: NotebookViewState,
): NotebookViewState => {
  const stored: unknown = view.settings?.variables
  if (stored == null) return view
  const variables =
    Array.isArray(stored) && stored.every(isTyped)
      ? withUniqueNames(stored as NotebookVariable[])
      : normalizeVariables(stored)
  return variables === stored
    ? view
    : { ...view, settings: { ...view.settings, variables } }
}
