import type { NotebookVariable, TimeRange } from "../../../../../store/notebook"
import type { Client } from "../../../../../utils/questdb/client"
import { sameVariableName } from "../../variableName"
import {
  declaredNames,
  listOptionsState,
  variableToDeclareEntry,
  type Declaration,
} from "../declareEntries"
import { prepareVariables } from "../prepareVariables"
import { queryPrecheck } from "../queryChecks"
import {
  nothingAbove,
  resolveVariable,
  withVariable,
} from "../resolveVariables"
import type { VariableOptionsByName } from "../useVariableOptions"
import type { ScopedVariable, VariableScope } from "../scope"
import { isTimeVariableName } from "../timeRange"

export type ScopedListOptions = Record<VariableScope, VariableOptionsByName>

// A cached All is valid for both Copy and preview only while its source and
// everything it read match the draft. Values are not checked here.
export const draftDeclareEntries = (
  drafts: ScopedVariable[],
  timeRange: TimeRange | undefined,
  options: ScopedListOptions,
) => {
  const names = drafts.map(({ variable }) => variable.name)
  let above = nothingAbove({ timeRange })
  let needsApply = false
  for (const { scope, variable } of drafts) {
    if (!variable.name || (timeRange && isTimeVariableName(variable.name)))
      continue
    const saved = listOptionsState(options[scope], variable.name)
    const state = resolveVariable(
      variable,
      above,
      {
        ...(saved?.status === "ready" && {
          fetched: { ...saved, fetchedAt: saved.fetchedAt ?? 0 },
        }),
        check: { problem: null },
      },
      { hasTimeRange: !!timeRange },
    )
    if (state.isUndecided) needsApply = true
    above = withVariable(above, variable, state, names)
  }
  return { entries: above.entries, needsApply }
}

export const previewEntries = (
  drafts: ScopedVariable[],
  timeRange: TimeRange | undefined,
  options: ScopedListOptions,
) => draftDeclareEntries(drafts, timeRange, options).entries

// Use Apply's ordered resolver for missing inputs without publishing options.
// It loads the lists in `needed` (lower-case names). Another one goes with the
// values it has in `entriesAbove`, or not at all.
export const prepareDraftInputs = async (
  quest: Client,
  sql: string,
  needed: ReadonlySet<string>,
  variablesAbove: NotebookVariable[],
  entriesAbove: Declaration[],
  timeRange: TimeRange | undefined,
  signal: AbortSignal,
) => {
  const variables = variablesAbove.map((variable): NotebookVariable => {
    const { name } = variable
    if (needed.has(name.toLowerCase()) || variableToDeclareEntry(variable, {}))
      return variable
    // Of two scopes with this name, the later one has it.
    const loaded = entriesAbove.findLast((entry) => entry.name === name)
    return loaded ? { kind: "expression", name, value: loaded.value } : variable
  })
  const prepared = await prepareVariables({
    quest,
    settings: { variables, timeRange },
    prefixEntries: [],
    options: {},
    errors: {},
    changed: [],
    refresh: [],
    signal,
    only: needed,
    validateAll: true,
    validateEntries: false,
  })
  const declaredAbove = declaredNames(prepared.entries)
  // One that has a value is sent with it: the server says whether it is wrong.
  const [, missing] =
    Object.entries(prepared.errors).find(
      ([name]) => !declaredAbove.some((other) => sameVariableName(other, name)),
    ) ?? []
  const error =
    missing ??
    queryPrecheck(sql, {
      declaredAbove,
      definedAbove: variables.map(({ name }) => name),
      hasTimeRange: !!timeRange,
    })
  if (error) throw new Error(error)
  return prepared.entries
}
