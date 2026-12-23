import type { NotebookVariable } from "../../../../../store/notebook"
import { TIME_VARIABLE_NAMES } from "../timeRange"
import { resolveVariableChanges } from "../variableChanges"
import { isQueryList, type QueryListVariable } from "./fetchVariableOptions"

export const listsAffectedByChange = (
  variables: NotebookVariable[],
  changedNames: readonly string[],
  redefinedNames: string[],
): QueryListVariable[] =>
  resolveVariableChanges(variables, changedNames, redefinedNames).plan.flatMap(
    ({ variable, refreshQuery }) =>
      refreshQuery && isQueryList(variable) ? [variable] : [],
  )

export const listsRefreshedWith = (
  variables: NotebookVariable[],
  name: string,
): QueryListVariable[] => listsAffectedByChange(variables, [name], [name])

export const listsAffectedByTimeRange = (
  variables: NotebookVariable[],
): QueryListVariable[] =>
  listsAffectedByChange(variables, TIME_VARIABLE_NAMES, [])
