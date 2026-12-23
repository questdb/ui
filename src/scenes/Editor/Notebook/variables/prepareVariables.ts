import { classifyOptionQuery } from "./options/classifyOptionQuery"
import type {
  DeclareEntry,
  NotebookSettings,
  NotebookVariable,
} from "../../../../store/notebook"
import type { Client } from "../../../../utils/questdb/client"
import type { ValidateQueryResult } from "../../../../utils/questdb/types"
import { NotebookToolError } from "../../../../utils/notebooks/notebookToolError"
import { renderDeclareValidationQuery } from "../declareUtils"
import {
  listValueProblem,
  mayExceedUrl,
  variableToDeclareEntry,
} from "./declareEntries"
import {
  fetchedValuesEntry,
  fetchVariableOptions,
  requiresTimeRange,
  variableOptionsContext,
  TIME_RANGE_REQUIRED,
  isQueryList,
  type PrefetchedVariableOptions,
  type VariableValuesEntry,
} from "./options/fetchVariableOptions"
import { referencedDeclareEntries, variableReferences } from "./references"
import { resolveVariableChanges } from "./variableChanges"
import {
  isLiteralListSelection,
  variablePrecheck,
  type VariableProblem,
} from "./queryChecks"
import { timeRangeToDeclareEntries } from "./timeRange"
import {
  draftProblem,
  draftsFromVariables,
  isBlockingDraftProblem,
  PROBLEM_MESSAGES,
} from "./variableDrafts"

export type VariableErrors = Record<string, string>
export type VariableStep = {
  kind: "validating" | "fetching" | "committing"
  name: string
}
export type PreparedVariables = {
  settings: NotebookSettings
  options: PrefetchedVariableOptions
  errors: VariableErrors
  // The names in `errors` that still have a value: the values of the list
  // could not be fetched, but the last ones or the picked one stand.
  stale: string[]
  // The names in `errors` whose definition is sound: they only wait for a
  // value to be picked, or for a time range.
  waiting: string[]
  entries: DeclareEntry[]
  report: VariableValuesEntry[]
}
export type PrepareVariablesArgs = {
  quest: Client | undefined
  settings: NotebookSettings
  prefixEntries: DeclareEntry[]
  options: PrefetchedVariableOptions
  errors: VariableErrors
  stale?: string[]
  changed: string[]
  refresh: string[]
  signal: AbortSignal
  validateAll?: boolean
  // Only the inputs for the statement being run were loaded. Other choices
  // are checked with the whole definition, not on a partial read.
  partial?: boolean
  validateEntries?: boolean
  prefixErrors?: VariableErrors
  prefixWaiting?: string[]
  validateSql?: (sql: string) => Promise<ValidateQueryResult>
  onStep?: (step: VariableStep) => void
}

// Read by variable name, which can be one every object has, as `constructor`.
const ownRecord = <T>(record: Record<string, T>): Record<string, T> =>
  Object.assign(Object.create(null) as Record<string, T>, record)

export type VariableFailures = Pick<PreparedVariables, "errors" | "stale">

/** The errors of the variables that no cell can use. */
export const blockingErrors = ({
  errors,
  stale,
}: VariableFailures): VariableErrors =>
  ownRecord(
    Object.fromEntries(
      Object.entries(errors).filter(([name]) => !stale.includes(name)),
    ),
  )

export const requireNotAborted = (signal: AbortSignal): void => {
  if (signal.aborted) throw new DOMException("Aborted", "AbortError")
}

const tooLongMessage = (
  variable: NotebookVariable,
  options: PrefetchedVariableOptions,
): string => {
  if (variable.kind !== "list") return "This value is too long to send."
  if (variable.selected !== "all" || variable.all.mode === "custom")
    return "The selected values are too long to send. Select fewer."
  const count = options[variable.name]?.options.length
  return `${count ? `All ${count.toLocaleString()} values` : "All values"} are too many to send in one request. Select fewer, or give "All" a custom value.`
}

export const prepareVariables = async ({
  quest,
  settings,
  prefixEntries,
  options: staleOptions,
  errors: staleErrors,
  stale: previousStale = [],
  changed,
  refresh,
  signal,
  prefixErrors = {},
  prefixWaiting = [],
  validateAll = false,
  partial = false,
  validateEntries = true,
  validateSql,
  onStep,
}: PrepareVariablesArgs): Promise<PreparedVariables> => {
  requireNotAborted(signal)
  const variables = settings.variables ?? []
  const drafts = draftsFromVariables(variables, "notebook")
  const previousOptions = ownRecord(staleOptions)
  const previousErrors = ownRecord(staleErrors)
  const options: PrefetchedVariableOptions = ownRecord({})
  const errors: VariableErrors = ownRecord({})
  const stale: string[] = []
  const waiting = new Set(prefixWaiting.map((name) => name.toLowerCase()))
  const waitingHere: string[] = []
  const report: VariableValuesEntry[] = []
  const { plan, affected } = resolveVariableChanges(
    variables,
    changed,
    refresh,
    prefixEntries,
  )
  // A definition can be waiting for an unselected alternative. Recheck it
  // and its dependents without forcing a fetch for an unchanged binding.
  const checking = new Set(affected)
  const entries = [
    ...(settings.timeRange
      ? timeRangeToDeclareEntries(settings.timeRange)
      : []),
    ...prefixEntries,
  ]
  const failed = new Map(
    Object.entries(prefixErrors).map(([name, error]) => [
      name.toLowerCase(),
      error,
    ]),
  )
  const validate =
    validateSql ??
    (quest ? (sql: string) => quest.validateQuery(sql, signal) : undefined)

  for (const [index, step] of plan.entries()) {
    requireNotAborted(signal)
    const { variable, inputs, refreshQuery } = step
    const { name } = variable
    const references = partial
      ? inputs.required
      : variableReferences(variable, inputs)
    const dependencyChanged = [...references].some((ref) => checking.has(ref))
    if (dependencyChanged) checking.add(name.toLowerCase())
    const needsCheck = checking.has(name.toLowerCase())
    const needsFetch =
      isQueryList(variable) &&
      (refreshQuery || !previousOptions[name] || previousStale.includes(name))
    const usesAllQueryOptions =
      isQueryList(variable) &&
      variable.selected === "all" &&
      variable.all.mode === "list"
    const reusesSelection =
      isQueryList(variable) &&
      variable.selected !== "all" &&
      needsCheck &&
      !dependencyChanged &&
      !previousErrors[name] &&
      !needsFetch &&
      isLiteralListSelection(variable.selected)
    const found = draftProblem(drafts, index)
    // A variable from before the names were reserved works until the notebook
    // gets a time range, which then declares the name.
    const reserved =
      found === "reservedName" && settings.timeRange !== undefined
    const draft = found === "reservedName" && !reserved ? null : found
    if (draft && !reserved && isBlockingDraftProblem(draft))
      throw new Error(`@${name}: ${PROBLEM_MESSAGES[draft]}`)
    const failure = (message: string): VariableProblem => ({
      message,
      waits: false,
    })
    const dependency = [...references].find((ref) => failed.has(ref))
    let problem: VariableProblem | null = dependency
      ? {
          message: `Cannot validate because @${dependency} failed.`,
          waits: waiting.has(dependency),
        }
      : null
    // Its values are fine, so they stay to pick from.
    let keepsOptions = false
    let fetchError: string | null = null
    if (!needsCheck && !validateAll && !problem && previousErrors[name]) {
      if (previousStale.includes(name)) fetchError = previousErrors[name]
      else problem = failure(previousErrors[name])
    }
    if (previousOptions[name]) options[name] = previousOptions[name]
    if ((needsCheck || validateAll) && !problem) {
      onStep?.({ kind: "validating", name })
      const declaredAbove = entries.map((entry) => entry.name)
      problem = draft
        ? failure(PROBLEM_MESSAGES[draft])
        : variablePrecheck(
            variable,
            {
              declaredAbove,
              definedAbove: [
                ...prefixWaiting,
                ...variables.slice(0, index).map((above) => above.name),
              ],
              hasTimeRange: settings.timeRange !== undefined,
            },
            references,
          )
      if (
        problem?.waits &&
        isQueryList(variable) &&
        !settings.timeRange &&
        requiresTimeRange(variable)
      )
        problem = { message: TIME_RANGE_REQUIRED, waits: true }
      try {
        if (!problem && isQueryList(variable) && needsFetch) {
          // Values read with other inputs are not this list's.
          if (
            options[name]?.context !== variableOptionsContext(variable, entries)
          )
            delete options[name]
          if (!quest) {
            delete options[name]
            const verdict = validate
              ? await classifyOptionQuery(
                  variable.source.query,
                  entries,
                  (sql, variables) =>
                    validate(variables ? `DECLARE ${variables}\n${sql}` : sql),
                )
              : null
            problem = failure(
              verdict && !verdict.ok
                ? verdict.error
                : "Notebook agent runtime is not ready yet.",
            )
          } else {
            onStep?.({ kind: "fetching", name })
            const result = await fetchVariableOptions(
              quest,
              variable,
              entries,
              signal,
            )
            requireNotAborted(signal)
            if (result.kind === "error") fetchError = result.error
            else options[name] = result.fetched
          }
        }
        if (!problem && variable.kind === "list") {
          problem = listValueProblem(variable, options)
          keepsOptions = problem !== null && variable.selected !== "all"
          if (problem && fetchError !== null) {
            problem = failure(fetchError)
            keepsOptions = false
          }
        }
        const entry = problem ? null : variableToDeclareEntry(variable, options)
        const long = entry !== null && mayExceedUrl(entry)
        if (
          entry &&
          fetchError === null &&
          (long ||
            (validateEntries && !usesAllQueryOptions && !reusesSelection))
        ) {
          if (!validate) problem = failure("SQL validation is unavailable.")
          else {
            const dependencies = referencedDeclareEntries(entry.value, entries)
            const verdict = await validate(
              renderDeclareValidationQuery([...dependencies, entry]),
            ).catch((cause: unknown) => {
              requireNotAborted(signal)
              if (!long || cause instanceof NotebookToolError) throw cause
              return null
            })
            requireNotAborted(signal)
            // The server drops a request that is too long, unanswered. Fewer
            // values, picked in the bar, make the variable work.
            if (verdict === null) {
              keepsOptions = true
              problem = {
                message: tooLongMessage(variable, options),
                waits: variable.kind === "list",
              }
            } else if ("error" in verdict) problem = failure(verdict.error)
          }
        }
      } catch (cause) {
        requireNotAborted(signal)
        // The tool was refused, for example because Read was turned off.
        if (cause instanceof NotebookToolError) throw cause
        problem = failure(
          cause instanceof Error
            ? cause.message
            : "Variable validation failed.",
        )
      }
    }
    if (problem) {
      errors[name] = problem.message
      if (problem.waits) {
        waiting.add(name.toLowerCase())
        waitingHere.push(name)
      }
      // The time range declares a reserved name for the variables below.
      if (!reserved) failed.set(name.toLowerCase(), problem.message)
      if (!keepsOptions) delete options[name]
      report.push({ name, error: problem.message })
      continue
    }
    const entry = variableToDeclareEntry(variable, options)
    if (entry) entries.push(entry)
    if (fetchError !== null) {
      errors[name] = fetchError
      stale.push(name)
      // Stored too, so whoever reads the values next fetches them again.
      if (options[name]) options[name] = { ...options[name], stale: true }
      if (needsCheck || validateAll) report.push({ name, error: fetchError })
    } else if (needsFetch && isQueryList(variable) && options[name])
      report.push(fetchedValuesEntry(name, options[name]))
  }
  requireNotAborted(signal)
  return {
    settings,
    options,
    errors,
    stale,
    waiting: waitingHere,
    entries,
    report,
  }
}
