import type { NotebookVariable, TimeRange } from "../../../../../store/notebook"
import type { Client } from "../../../../../utils/questdb/client"
import {
  buildDeclareEntries,
  listOptionsState,
  variableToDeclareEntry,
  type ListOptionsByName,
} from "../declareEntries"
import {
  isQueryList,
  variableOptionsContext,
} from "../options/fetchVariableOptions"
import { prepareVariables } from "../prepareVariables"
import { queryPrecheck } from "../queryChecks"
import type { VariableOptionsByName } from "../useVariableOptions"
import type { VariableScope } from "../scope"
import { isTimeVariableName } from "../timeRange"
import {
  draftsInScope,
  variablesFromDrafts,
  type VariableDraft,
} from "../variableDrafts"
export type ScopedListOptions = Record<VariableScope, ListOptionsByName>
export const draftDeclareEntries = (
  drafts: VariableDraft[],
  timeRange: TimeRange | undefined,
  options: ScopedListOptions,
) =>
  buildDeclareEntries(
    {
      timeRange,
      variables: variablesFromDrafts(draftsInScope(drafts, "notebook")),
    },
    options.notebook,
    buildDeclareEntries(
      { variables: variablesFromDrafts(draftsInScope(drafts, "global")) },
      options.global,
    ),
  )

// A cached All is a valid preview input only while both its source and
// everything it read match the draft. Check in order so a stale parent
// invalidates its children too.
export const previewEntries = (
  drafts: VariableDraft[],
  timeRange: TimeRange | undefined,
  options: Record<VariableScope, VariableOptionsByName>,
) => {
  const entries = buildDeclareEntries({ timeRange })
  for (const { scope, variable } of drafts) {
    if (!variable.name || (timeRange && isTimeVariableName(variable.name)))
      continue
    const available = options[scope]
    if (
      isQueryList(variable) &&
      variable.selected === "all" &&
      variable.all.mode === "list"
    ) {
      const saved = listOptionsState(available, variable.name)
      if (
        saved?.status !== "ready" ||
        saved.context !== variableOptionsContext(variable, entries)
      )
        continue
    }
    const entry = variableToDeclareEntry(variable, available)
    if (entry) entries.push(entry)
  }
  return entries
}

// Use Apply's ordered resolver for missing inputs without publishing options.
export const prepareDraftInputs = async (
  quest: Client,
  sql: string,
  variables: NotebookVariable[],
  timeRange: TimeRange | undefined,
  signal: AbortSignal,
) => {
  const prepared = await prepareVariables({
    quest,
    settings: { variables, timeRange },
    prefixEntries: [],
    options: {},
    errors: {},
    changed: [],
    refresh: [],
    signal,
    partial: true,
    validateAll: true,
    validateEntries: false,
  })
  const error =
    Object.values(prepared.errors)[0] ??
    queryPrecheck(sql, {
      declaredAbove: prepared.entries.map(({ name }) => name),
      definedAbove: variables.map(({ name }) => name),
      hasTimeRange: !!timeRange,
    })
  if (error) throw new Error(error)
  return prepared.entries
}
