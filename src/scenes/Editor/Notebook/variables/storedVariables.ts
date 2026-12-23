import {
  hasLegacyVariables,
  type NotebookSettings,
  type NotebookVariable,
  type NotebookViewState,
} from "../../../../store/notebook"
import { normalizeVariables } from "./normalizeVariables"
import { maxOf } from "../../../../utils/values"
import { sameTimeRange } from "./timeRange"
import { variablesEqual } from "./variableChanges"

export type VariableSettings = Pick<NotebookSettings, "variables" | "timeRange">

export const variableSettingsOf = ({
  variables,
  timeRange,
}: NotebookSettings): VariableSettings => ({ variables, timeRange })

export const storedVariableSettings = (
  view: NotebookViewState,
): VariableSettings => ({
  variables: hasLegacyVariables(view)
    ? normalizeVariables(view.settings?.variables)
    : view.settings?.variables,
  timeRange: view.settings?.timeRange,
})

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

const find = (variables: NotebookVariable[], name: string) =>
  variables.find((variable) => variable.name === name)

const sameNames = (a: NotebookVariable[], b: NotebookVariable[]): boolean =>
  a.length === b.length && a.every(({ name }, index) => name === b[index].name)

// A variable can only use the ones above it. So when this tab added, removed or
// moved any, its order stands, and each one that another tab added goes below
// the ones it was stored under.
const mergeVariables = (
  stored: NotebookVariable[],
  saved: NotebookVariable[],
  current: NotebookVariable[],
): NotebookVariable[] => {
  if (variablesEqual(stored, saved)) return current
  const changed = current.filter((variable) => {
    const before = find(saved, variable.name)
    return !before || !variablesEqual([before], [variable])
  })
  const merged = sameNames(current, saved)
    ? [
        ...stored.map((variable) => find(changed, variable.name) ?? variable),
        ...changed.filter(({ name }) => !find(stored, name)),
      ]
    : current.flatMap((variable) => {
        const kept = changed.includes(variable)
          ? variable
          : find(stored, variable.name)
        return kept ? [kept] : []
      })
  for (const [index, variable] of stored.entries()) {
    const { name } = variable
    if (find(merged, name) || find(saved, name)) continue
    const above = stored
      .slice(0, index)
      .map((other) => merged.findIndex((v) => v.name === other.name))
    merged.splice(maxOf([-1, ...above]) + 1, 0, variable)
  }
  return merged
}

/**
 * What to store of this tab's variables and time range. Another browser tab
 * can write them too: replacing a global copies it into the notebooks that use
 * it, or removes the variable that hid it. So only what this tab changed since
 * it last read or saved them goes over the stored ones.
 */
export const variableSettingsToStore = (
  stored: VariableSettings,
  saved: VariableSettings,
  current: VariableSettings,
): VariableSettings => ({
  variables: variablesEqual(saved.variables ?? [], current.variables ?? [])
    ? stored.variables
    : mergeVariables(
        stored.variables ?? [],
        saved.variables ?? [],
        current.variables ?? [],
      ),
  timeRange: sameTimeRange(saved.timeRange, current.timeRange)
    ? stored.timeRange
    : current.timeRange,
})
