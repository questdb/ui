import { useCallback, useMemo } from "react"
import type { NotebookVariable } from "../../../../store/notebook"
import { useNotebookActions, useNotebookSettings } from "../NotebookProvider"
import { findVariable } from "../declareUtils"
import {
  useGlobalVariablesActions,
  useGlobalVariablesState,
} from "./globals/GlobalVariablesProvider"
import { heldValues } from "./variableSelection"

/** The variables a click can set: the notebook's, then the globals. */
export const useDeclaredVariables = (): NotebookVariable[] => {
  const { variables } = useNotebookSettings()
  const { variables: globals } = useGlobalVariablesState()
  return useMemo(() => [...(variables ?? []), ...globals], [variables, globals])
}

/** The SQL values a variable holds, as rendered. */
export const useHeldValues = (name: string | undefined): readonly string[] => {
  const variables = useDeclaredVariables()
  return useMemo(
    () => heldValues(findVariable(variables, name)),
    [variables, name],
  )
}

/** Reads a variable as it is now, for an event handler. */
export const useReadVariable = () => {
  const { getVariables } = useNotebookActions()
  const globals = useGlobalVariablesActions()
  return useCallback(
    (name: string): NotebookVariable | undefined =>
      findVariable(getVariables(), name) ??
      findVariable(globals.getVariables(), name),
    [getVariables, globals],
  )
}
