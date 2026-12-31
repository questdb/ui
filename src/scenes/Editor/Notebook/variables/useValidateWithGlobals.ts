import { useContext, useMemo } from "react"
import { QuestContext } from "../../../../providers/QuestProvider"
import type { NotebookVariable } from "../../../../store/notebook"
import type { ValidateQueryResult } from "../../../../utils/questdb/types"
import { useNotebookActions } from "../NotebookProvider"
import {
  createValidateWithGlobals,
  variablesParameterFor,
} from "../declareUtils"
import { sameVariableName } from "../variableName"
import { untilReadyOrAborted } from "./captureExecution"
import { useGlobalVariablesActions } from "./globals/GlobalVariablesProvider"
import { requireNotAborted } from "./prepareVariables"
import { findVariableReferences } from "./references"

const awaitingKeyFor = (
  sql: string,
  defined: readonly NotebookVariable[],
): string =>
  [...findVariableReferences(sql)]
    .sort()
    .map((name) => {
      const variable = defined.findLast((v) => sameVariableName(v.name, name))
      if (!variable) return `${name}:none`
      if (
        variable.kind === "list" &&
        variable.selected !== "all" &&
        variable.selected.length === 0
      )
        return `${name}:list:${variable.name}`
      if (variable.kind === "text" && variable.value.trim() === "")
        return `${name}:text:${variable.name}`
      return `${name}:other`
    })
    .join("\0")

export type CellValidation = {
  // Waits for the values the SQL reads, as a run does. The others go as they
  // are.
  validate: (sql: string, signal: AbortSignal) => Promise<ValidateQueryResult>
  mustWait: (sql: string) => boolean
  // Calls back when the last check was sent with other values than one would be
  // now. A view can use a value that the SQL does not name, so each one sent
  // counts. A check that passed has no mark to renew.
  onOutdated: (listener: () => void) => () => void
}

export const useValidateWithGlobals = (cellId: string): CellValidation => {
  const { quest } = useContext(QuestContext)
  const globals = useGlobalVariablesActions()
  const {
    getCellDeclareEntries,
    getVariables,
    hasPendingValues,
    whenValuesSettle,
    onValuesChanged,
  } = useNotebookActions()

  return useMemo(() => {
    const readEntries = () => getCellDeclareEntries(cellId)
    const readDefinedVariables = () => [
      ...globals.getVariables(),
      ...(getVariables() ?? []),
    ]
    let lastCheck: {
      sql: string
      variables: string | undefined
      awaiting: string
    } | null = null

    return {
      mustWait: hasPendingValues,
      validate: async (sql, signal) => {
        lastCheck = null
        await untilReadyOrAborted(() => whenValuesSettle(sql), signal)
        requireNotAborted(signal)
        const entries = readEntries()
        const definedVariables = readDefinedVariables()
        const check = {
          sql,
          variables: variablesParameterFor(sql, entries)?.text,
          awaiting: awaitingKeyFor(sql, definedVariables),
        }
        lastCheck = check
        const result = await createValidateWithGlobals(
          quest,
          () => entries,
          () => definedVariables,
        )(sql, signal)
        if (!("error" in result) && lastCheck === check) lastCheck = null
        return result
      },
      onOutdated: (listener) =>
        onValuesChanged(() => {
          if (!lastCheck) return
          const { sql, variables, awaiting } = lastCheck
          if (
            variablesParameterFor(sql, readEntries())?.text === variables &&
            awaitingKeyFor(sql, readDefinedVariables()) === awaiting
          )
            return
          lastCheck = null
          listener()
        }),
    }
  }, [
    quest,
    globals,
    getCellDeclareEntries,
    getVariables,
    hasPendingValues,
    whenValuesSettle,
    onValuesChanged,
    cellId,
  ])
}
