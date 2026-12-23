import {
  hasLegacyVariables,
  type NotebookSettings,
  type NotebookVariable,
  type NotebookViewState,
} from "../../../../store/notebook"
import { sameVariableName } from "../variableName"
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

export class VariableEditConflict extends Error {
  constructor(subject: string) {
    super(
      `${subject} changed in another tab. Reopen the notebook before editing it.`,
    )
    this.name = "VariableEditConflict"
  }
}

// Value and provenance form one edit. In particular, a click must clear the
// authored flag of the value it replaces, not inherit it from the definition.
const withValueOf = (
  target: NotebookVariable,
  pick: NotebookVariable,
): NotebookVariable => {
  const { valueAuthored: _, ...definition } = target
  const origin = pick.valueAuthored ? { valueAuthored: true as const } : {}
  if (definition.kind === "list" && pick.kind === "list")
    return { ...definition, ...origin, selected: pick.selected }
  if (definition.kind !== "list" && pick.kind !== "list")
    return { ...definition, ...origin, value: pick.value }
  throw new VariableEditConflict(`@${pick.name}`)
}

const mergeVariable = (
  stored: NotebookVariable | undefined,
  saved: NotebookVariable | undefined,
  current: NotebookVariable,
): NotebookVariable => {
  if (!saved && !stored) return current
  if (
    stored &&
    (variablesEqual([stored], [current]) ||
      (saved && variablesEqual([stored], [saved])))
  )
    return current
  if (
    !stored ||
    !saved ||
    stored.kind !== saved.kind ||
    !variablesEqual([withValueOf(saved, current)], [current])
  )
    throw new VariableEditConflict(`@${current.name}`)

  // Only display metadata can move under a pick. A different list source,
  // kind, name or previous value needs a fresh choice, not a replay.
  const { label, description } = stored
  const expected = { ...saved, label, description }
  if (expected.kind === "list" && stored.kind === "list")
    expected.sort = stored.sort
  if (
    !variablesEqual([stored], [expected]) &&
    !variablesEqual([stored], [withValueOf(expected, current)])
  )
    throw new VariableEditConflict(`@${current.name}`)
  return withValueOf(stored, current)
}

// A variable can only use the ones above it. So when this tab added, removed or
// moved any, its order stands, and each one that another tab added goes below
// the ones it was stored under.
const mergeVariables = (
  stored: NotebookVariable[],
  saved: NotebookVariable[],
  current: NotebookVariable[],
): NotebookVariable[] => {
  if (variablesEqual(stored, saved)) return current
  const changed = current.flatMap((variable) => {
    const before = find(saved, variable.name)
    if (before && variablesEqual([before], [variable])) return []
    const latest = stored.find(({ name }) =>
      sameVariableName(name, variable.name),
    )
    return [mergeVariable(latest, before, variable)]
  })
  const merged = sameNames(current, saved)
    ? stored.map((variable) => find(changed, variable.name) ?? variable)
    : current.flatMap(
        ({ name }) => find(changed, name) ?? find(stored, name) ?? [],
      )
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
): VariableSettings => {
  const rangeEdited = !sameTimeRange(saved.timeRange, current.timeRange)
  if (
    rangeEdited &&
    !sameTimeRange(stored.timeRange, saved.timeRange) &&
    !sameTimeRange(stored.timeRange, current.timeRange)
  )
    throw new VariableEditConflict("The time range")
  return {
    variables: variablesEqual(saved.variables ?? [], current.variables ?? [])
      ? stored.variables
      : mergeVariables(
          stored.variables ?? [],
          saved.variables ?? [],
          current.variables ?? [],
        ),
    timeRange: rangeEdited ? current.timeRange : stored.timeRange,
  }
}
