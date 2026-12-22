import type {
  DeclareEntry,
  ListVariable,
  NotebookSettings,
  NotebookVariable,
  VariableOption,
} from "../../../../store/notebook"
import { customListOptions } from "./listOptions"
import type { VariableProblem } from "./queryChecks"
import { isTimeVariableName, timeRangeToDeclareEntries } from "./timeRange"

export type ListOptionsState = {
  options: VariableOption[]
}

export type ListOptionsByName = Record<string, ListOptionsState>

const renderValues = (values: string[]): string =>
  values.length === 1 ? values[0] : `(${values.join(", ")})`

export const listOptionsState = <T extends ListOptionsState>(
  listOptions: Record<string, T>,
  name: string,
): T | undefined =>
  Object.prototype.hasOwnProperty.call(listOptions, name)
    ? listOptions[name]
    : undefined

export const listOptionsFor = (
  variable: ListVariable,
  listOptions: ListOptionsByName,
): ListOptionsState | null =>
  variable.source.type === "custom"
    ? { options: customListOptions(variable) }
    : (listOptionsState(listOptions, variable.name) ?? null)

const listValue = (
  variable: ListVariable,
  listOptions: ListOptionsByName,
): string | null => {
  const state = listOptionsFor(variable, listOptions)
  if (variable.selected === "all") {
    if (variable.all.mode === "custom") {
      return variable.all.value.trim() === "" ? null : variable.all.value
    }
    if (!state || state.options.length === 0) return null
    return renderValues(state.options.map((option) => option.value))
  }
  if (variable.selected.length === 0) return null
  return renderValues(variable.selected.map((option) => option.value))
}

// QuestDB has no empty list: `DECLARE @x := ()` and `x IN ()` are both
// rejected. A list left without a value is therefore not declared at all, and
// this explains why on the variable itself, instead of leaving cells and
// dependent lists to report it as undeclared.
export const listValueProblem = (
  variable: ListVariable,
  listOptions: ListOptionsByName,
): VariableProblem | null => {
  if (listValue(variable, listOptions) !== null) return null
  if (variable.selected !== "all")
    return { message: "Select at least one value.", waits: true }
  if (variable.all.mode === "custom")
    return { message: 'Give "All" a value.', waits: false }
  return variable.source.type === "query"
    ? {
        message: `The query returned no values. Cells that use @${variable.name} fail until it has values.`,
        waits: true,
      }
    : { message: "Add at least one value.", waits: false }
}

// A request carries the variables in its URL. The server takes about 32,000
// characters by default, but can be set up for fewer or more.
const SAFE_URL_LENGTH = 8000

export const mayExceedUrl = (entry: DeclareEntry): boolean =>
  encodeURIComponent(entry.value).length > SAFE_URL_LENGTH

export const variableToDeclareEntry = (
  variable: NotebookVariable,
  listOptions: ListOptionsByName,
): DeclareEntry | null => {
  switch (variable.kind) {
    case "expression":
      return variable.value.trim() === ""
        ? null
        : { name: variable.name, value: variable.value }
    case "text":
      return variable.value.trim() === ""
        ? null
        : { name: variable.name, value: variable.value }
    case "list": {
      const value = listValue(variable, listOptions)
      return value === null ? null : { name: variable.name, value }
    }
  }
}

export const declareEntriesAbove = (
  settings: NotebookSettings,
  listOptions: ListOptionsByName,
  globalEntries: DeclareEntry[],
  name: string,
): DeclareEntry[] => {
  const variables = settings.variables ?? []
  const index = variables.findIndex((variable) => variable.name === name)
  return buildDeclareEntries(
    {
      timeRange: settings.timeRange,
      variables: variables.slice(0, Math.max(index, 0)),
    },
    listOptions,
    globalEntries,
  )
}

export const buildDeclareEntries = (
  settings: NotebookSettings,
  listOptions: ListOptionsByName = {},
  globalEntries: DeclareEntry[] = [],
): DeclareEntry[] => {
  // A time range takes its names over from variables that had them before.
  const local = (settings.variables ?? []).filter(
    ({ name }) => !settings.timeRange || !isTimeVariableName(name),
  )
  return [
    ...(settings.timeRange
      ? timeRangeToDeclareEntries(settings.timeRange)
      : []),
    ...globalEntries,
    ...local.flatMap((variable) => {
      const entry = variableToDeclareEntry(variable, listOptions)
      return entry ? [entry] : []
    }),
  ]
}
