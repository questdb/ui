import type {
  DeclareEntry,
  NotebookSettings,
  NotebookVariable,
} from "../store/notebook"
import {
  appendDeclaration,
  type Declaration,
  type ListOptionsByName,
} from "../scenes/Editor/Notebook/variables/declareEntries"
import {
  isTimeVariableName,
  timeRangeToDeclareEntries,
} from "../scenes/Editor/Notebook/variables/timeRange"

/** SQL expression variables, by name. */
export const expressions = (
  values: Record<string, string>,
): (NotebookVariable & DeclareEntry)[] =>
  Object.entries(values).map(([name, value]) => ({
    name,
    kind: "expression",
    value,
  }))

/** What a notebook declares, with the values its lists have. */
export const buildDeclareEntries = (
  settings: NotebookSettings,
  listOptions: ListOptionsByName = {},
  globalEntries: Declaration[] = [],
  blockingErrors: Record<string, string> = {},
): Declaration[] => {
  // A time range takes its names over from variables that had them before.
  const local = (settings.variables ?? []).filter(
    ({ name }) => !settings.timeRange || !isTimeVariableName(name),
  )
  const entries: Declaration[] = [
    ...(settings.timeRange
      ? timeRangeToDeclareEntries(settings.timeRange)
      : []),
    ...globalEntries,
  ]
  const names = local.map(({ name }) => name)
  for (const variable of local)
    appendDeclaration(
      entries,
      variable,
      listOptions,
      Object.hasOwn(blockingErrors, variable.name) ? "none" : "all",
      names,
    )
  return entries
}
