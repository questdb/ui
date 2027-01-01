import type {
  DeclareEntry,
  NotebookCell,
  NotebookSettings,
  NotebookVariable,
} from "../../../../store/notebook"
import type { Client } from "../../../../utils/questdb/client"
import {
  executeSingleRaw,
  RESULT_DISPLAY_LIMIT,
  type QueryExecResult,
} from "../../../../utils/executeSingleRaw"
import type { ValidateQueryResult } from "../../../../utils/questdb/types"
import {
  createValidateWithGlobals,
  effectiveQueryOf,
  variablesParameterFor,
} from "../declareUtils"
import { withCellTime } from "./cellTime"
import type { Declaration } from "./declareEntries"
import type { GlobalVariablesActions } from "./globals/GlobalVariablesProvider"
import type { LiveVariables } from "./liveVariables"
import { requireNotAborted } from "./prepareVariables"
import { findVariableReferences, requiredVariables } from "./references"
import { nothingAbove, type VariablesAbove } from "./resolveVariables"

/** What the variables of a notebook find above them. */
export const aboveNotebook = (
  settings: Pick<NotebookSettings, "timeRange">,
  shared: VariablesAbove,
): VariablesAbove => ({
  ...shared,
  entries: [...nothingAbove(settings).entries, ...shared.entries],
})

/**
 * The values of this moment, for a run that starts with it. While it waits for a
 * list, others can already be set for the next one: the answers to come fill in
 * what is missing, and nothing else changes. If that list then reads another
 * value, nobody asks for its values from the start any more. The run is then
 * sent the values on screen.
 */
export const freezeValues = ({
  globals,
  live,
  getSettings,
  cells,
  onScreen,
}: {
  globals: GlobalVariablesActions
  live: LiveVariables
  getSettings: () => NotebookSettings
  cells: readonly NotebookCell[]
  onScreen: (cellId?: string) => Declaration[]
}) => {
  const started = getSettings()
  const applying = live.getApplying()
  const isRangeApplied = applying.some((names) => names.has("timefilter"))
  const readShared = globals.freeze(applying)
  const readOwn = live.freeze(applying)

  const read = (sql: string) => {
    const { timeRange } = isRangeApplied ? getSettings() : started
    const shared = readShared(timeRange)
    const own =
      shared &&
      readOwn(
        aboveNotebook({ timeRange }, shared.below),
        timeRange !== undefined,
      )
    if (!own) return null
    const names = [...findVariableReferences(sql)]
    const { all } = requiredVariables(sql, shared.variables, own.variables)
    return {
      isComplete: !names.some((name) => own.below.undecided.has(name)),
      isAsked: [...shared.asked, ...own.asked].some((name) => all.has(name)),
      declarations: {
        timeRange,
        globals: shared.variables,
        globalEntries: shared.below.entries,
        variables: own.variables,
        entries: own.below.entries,
      },
    }
  }
  return {
    whenKnown: (sql: string): Promise<void> =>
      live.when(() => {
        const values = read(sql)
        if (!values || values.isComplete) return values !== null
        return !values.isAsked && live.isDecided(findVariableReferences(sql))
      }),
    getEntries: (sql: string, cellId?: string): Declaration[] => {
      const values = read(sql)
      if (!values?.isComplete) return onScreen(cellId)
      const cell = cells.find(({ id }) => id === cellId)
      return withCellTime(values.declarations, cell ?? {})
    },
    getVariables: (sql: string): NotebookVariable[] => {
      const values = read(sql)
      if (!values?.isComplete)
        return [...globals.getVariables(), ...(getSettings().variables ?? [])]
      return [...values.declarations.globals, ...values.declarations.variables]
    },
  }
}
export type FrozenValues = ReturnType<typeof freezeValues>

export const untilReadyOrAborted = (
  ready: () => Promise<unknown>,
  signal?: AbortSignal,
): Promise<void> => {
  if (!signal) return ready().then(() => undefined)
  return new Promise<void>((resolve, reject) => {
    const abort = () => reject(new DOMException("Aborted", "AbortError"))
    if (signal.aborted) return abort()
    signal.addEventListener("abort", abort, { once: true })
    ready()
      .then(() => resolve(), reject)
      .finally(() => signal.removeEventListener("abort", abort))
  })
}

export type CapturedExecution = {
  executeSingle: (
    sql: string,
    signal?: AbortSignal,
    limit?: number,
    options?: { background?: boolean },
  ) => Promise<QueryExecResult>
  validateWithGlobals: (
    sql: string,
    signal?: AbortSignal,
  ) => Promise<ValidateQueryResult>
  effectiveQueryFor?: (sql: string) => string
}

export const captureExecution = async (
  quest: Client,
  ready: () => Promise<unknown>,
  read: () => DeclareEntry[],
  signal?: AbortSignal,
  readVariables?: () => readonly NotebookVariable[],
): Promise<CapturedExecution> => {
  await untilReadyOrAborted(ready, signal)
  if (signal) requireNotAborted(signal)
  const entries = read()
  const definedVariables = readVariables?.()
  const validate = createValidateWithGlobals(
    quest,
    () => entries,
    definedVariables ? () => definedVariables : undefined,
  )
  return {
    executeSingle: (
      sql: string,
      signal?: AbortSignal,
      limit = RESULT_DISPLAY_LIMIT,
      options?: { background?: boolean },
    ): Promise<QueryExecResult> =>
      executeSingleRaw(quest, sql, entries, signal, limit, {
        ...options,
        ...(definedVariables && { definedVariables }),
      }),
    validateWithGlobals: validate,
    effectiveQueryFor: (sql: string): string =>
      effectiveQueryOf(sql, variablesParameterFor(sql, entries)),
  }
}
