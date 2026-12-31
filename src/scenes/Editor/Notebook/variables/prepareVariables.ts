import { classifyOptionQuery } from "./options/classifyOptionQuery"
import type {
  NotebookSettings,
  NotebookVariable,
} from "../../../../store/notebook"
import {
  exceedsDefaultUrl,
  listValueProblem,
  type Declaration,
} from "./declareEntries"
import type { Client } from "../../../../utils/questdb/client"
import type { ValidateQueryResult } from "../../../../utils/questdb/types"
import { NotebookToolError } from "../../../../utils/notebooks/notebookToolError"
import {
  fetchedValuesEntry,
  fetchVariableOptions,
  isQueryList,
  type PrefetchedVariableOptions,
  type VariableValuesEntry,
} from "./options/fetchVariableOptions"
import { referencedDeclareEntries, variableReferences } from "./references"
import {
  isReplacedByRange,
  nothingAbove,
  resolveVariable,
  withVariable,
  type VariableRead,
  type VariableRequest,
  type VariablesAbove,
  type VariableState,
} from "./resolveVariables"
import { resolveVariableChanges } from "./variableChanges"
import { failure, isLiteralListSelection } from "./queryChecks"

export type VariableErrors = Record<string, string>
export type VariableStep = {
  kind: "validating" | "fetching" | "committing"
  name: string
}
export type PreparedVariables = {
  settings: NotebookSettings
  options: PrefetchedVariableOptions
  errors: VariableErrors
  // The names in `errors` that still have a value. The values of the list could
  // not be fetched, but the last ones or the picked one stand. Or a choice that
  // is not picked lacks an input.
  stale: string[]
  // The names in `errors` whose definition is sound: they only wait for a
  // value to be picked, or for a time range.
  waiting: string[]
  entries: Declaration[]
  report: VariableValuesEntry[]
  // What the server answered, by name.
  reads?: Record<string, VariableRead>
}
export type PrepareVariablesArgs = {
  quest: Client | undefined
  settings: NotebookSettings
  prefixEntries: Declaration[]
  options: PrefetchedVariableOptions
  errors: VariableErrors
  stale?: string[]
  changed: string[]
  refresh: string[]
  signal: AbortSignal
  validateAll?: boolean
  // The variables (lower-case names) that the statement being run reads. Only
  // these are loaded and returned. Their other choices are checked with the
  // whole definition, not on a partial read. The remaining variables go with the
  // value they have, as a view can use them: that sends no request.
  only?: ReadonlySet<string>
  validateEntries?: boolean
  prefixErrors?: VariableErrors
  prefixWaiting?: string[]
  validateSql?: (sql: string) => Promise<ValidateQueryResult>
  onStep?: (step: VariableStep) => void
}

// Read by variable name, which can be one every object has, as `constructor`.
export const ownRecord = <T>(record: Record<string, T>): Record<string, T> =>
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

/** Picked among the values of a query, so the server needs no check of it. */
const isLiteralPick = (variable: NotebookVariable): boolean =>
  isQueryList(variable) &&
  variable.selected !== "all" &&
  isLiteralListSelection(variable.selected)

const tooLongMessage = (
  variable: NotebookVariable,
  count: number | undefined,
  isExtra: boolean,
): string => {
  if (isExtra) return "A value in this list is too long to send."
  if (variable.kind !== "list") return "This value is too long to send."
  if (variable.selected !== "all" || variable.all.mode === "custom")
    return "The selected values are too long to send. Select fewer."
  return `${count ? `All ${count.toLocaleString()} values` : "All values"} are too many to send in one request. Select fewer, or give "All" a custom value.`
}

// What `validateQuery` rejects with when an answer has no verdict on the SQL.
type HttpFailure = { status: number }

type Server = {
  quest: Client | undefined
  validate: ((sql: string) => Promise<ValidateQueryResult>) | undefined
  signal: AbortSignal
}

const fetchValues = async (
  { variable, context, entries }: VariableRequest & { kind: "fetch" },
  { quest, validate, signal }: Server,
): Promise<VariableRead> => {
  if (quest) {
    const result = await fetchVariableOptions(quest, variable, entries, signal)
    return result.kind === "error"
      ? { failure: { context, error: result.error } }
      : { fetched: result.fetched, failure: undefined }
  }
  // The answer only explains the error, and cannot name the variable it is in:
  // one the query does not name must not cause it.
  const { query } = variable.source
  const verdict = validate
    ? await classifyOptionQuery(
        query,
        referencedDeclareEntries(query, entries),
        (sql, variables) =>
          validate(variables ? `DECLARE ${variables}\n${sql}` : sql),
      )
    : null
  const error =
    verdict && !verdict.ok
      ? verdict.error
      : "Notebook agent runtime is not ready yet."
  return { fetched: undefined, failure: { context, error } }
}

const checkValue = async (
  { variable, sql, checks, isLong, count }: VariableRequest & { kind: "check" },
  { validate, signal }: Server,
): Promise<VariableRead> => {
  if (!validate)
    return {
      check: { sql, problem: failure("SQL validation is unavailable.") },
    }
  const queries = checks ?? [{ sql, isLong }]
  for (const query of queries) {
    const verdict = await validate(query.sql).catch((cause: unknown) => {
      requireNotAborted(signal)
      if (!query.isLong || cause instanceof NotebookToolError) throw cause
      return null
    })
    // The server drops a request that is too long, unanswered, and a proxy tells
    // that with a status of its own. Fewer values, picked in the bar, make the
    // variable work. A shorter one can also have lost its connection.
    if (verdict === null) {
      const message = tooLongMessage(variable, count, query.isExtra === true)
      return {
        check: {
          sql,
          problem: {
            message,
            waits: !query.isExtra && variable.kind === "list",
          },
          ...(!exceedsDefaultUrl(query.sql) && { unansweredAt: Date.now() }),
        },
      }
    }
    if ("error" in verdict)
      return {
        check: { sql, problem: failure(verdict.error), isRefused: true },
      }
  }
  return { check: { sql, problem: null } }
}

/** Asks the server, and says what to remember of its answer. */
export const sendVariableRequest = async (
  request: VariableRequest,
  server: Server,
): Promise<VariableRead> => {
  try {
    return request.kind === "fetch"
      ? await fetchValues(request, server)
      : await checkValue(request, server)
  } catch (cause) {
    requireNotAborted(server.signal)
    // The tool was refused, for example because Read was turned off.
    if (cause instanceof NotebookToolError) throw cause
    const error =
      cause instanceof Error
        ? cause.message
        : `The server did not check this value (HTTP ${(cause as HttpFailure).status}).`
    const unansweredAt = Date.now()
    return request.kind === "fetch"
      ? { failure: { context: request.context, error, unansweredAt } }
      : { check: { sql: request.sql, problem: failure(error), unansweredAt } }
  }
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
  only,
  validateEntries = true,
  validateSql,
  onStep,
}: PrepareVariablesArgs): Promise<PreparedVariables> => {
  requireNotAborted(signal)
  const variables = settings.variables ?? []
  const names = variables.map(({ name }) => name)
  const hasTimeRange = settings.timeRange !== undefined
  const previousOptions = ownRecord(staleOptions)
  const previousErrors = ownRecord(staleErrors)
  const options: PrefetchedVariableOptions = ownRecord({})
  const errors: VariableErrors = ownRecord({})
  const reads: Record<string, VariableRead> = ownRecord({})
  const stale: string[] = []
  const waiting: string[] = []
  const report: VariableValuesEntry[] = []
  const { plan, affected } = resolveVariableChanges(
    variables,
    changed,
    refresh,
    prefixEntries,
  )
  const refreshed = new Set(refresh.map((name) => name.toLowerCase()))
  const time = nothingAbove(settings)
  let above: VariablesAbove = {
    ...time,
    entries: [...time.entries, ...prefixEntries],
    defined: prefixWaiting,
    failed: new Set(Object.keys(prefixErrors).map((n) => n.toLowerCase())),
    waiting: new Set(prefixWaiting.map((n) => n.toLowerCase())),
  }
  const validate =
    validateSql ??
    (quest ? (sql: string) => quest.validateQuery(sql, signal) : undefined)

  for (const { variable, inputs, refreshQuery } of plan) {
    requireNotAborted(signal)
    const { name } = variable
    const key = name.toLowerCase()
    // One that is not loaded goes with the value it has.
    const isLoaded = !only || only.has(key)
    const references = only
      ? inputs.required
      : variableReferences(variable, inputs)
    const hasChangedInput = [...references].some((ref) => affected.has(ref))
    if (hasChangedInput) affected.add(key)
    const isAsked = isLoaded && (validateAll || affected.has(key))

    const previous = previousOptions[name]
    const previousError = previousErrors[name]
    // It has no values, or only those from before its last read.
    const wasNotRead =
      isQueryList(variable) &&
      previousError !== undefined &&
      (!previous || previous.stale === true)
    // Values that do not say what they answer are current until an input changes.
    const isOutdated = previous?.context === undefined && refreshQuery
    let read: VariableRead = { fetched: isOutdated ? undefined : previous }
    const noValue =
      variable.kind === "list"
        ? listValueProblem(
            variable,
            read.fetched ? { [name]: read.fetched } : {},
          )
        : null
    if (!isLoaded) read.check = { problem: null }
    else if (!isAsked && previousError !== undefined) {
      if (wasNotRead) read.failure = { error: previousError }
      // If it still has a value, another choice lacks an input. That is found
      // again. Same when it only lacks a selected value.
      else if (
        !previousStale.includes(name) &&
        previousError !== noValue?.message
      )
        read.check = { problem: failure(previousError) }
    }
    // Written by the console, from values that it has.
    const isKnownPick =
      isLiteralPick(variable) && !hasChangedInput && !previousError
    let isRefreshed = isAsked && (refreshed.has(key) || wasNotRead)
    let hasFetched = false
    let state: VariableState
    for (;;) {
      state = resolveVariable(variable, above, read, {
        hasTimeRange,
        isRefreshed,
        isForStatement: only !== undefined,
      })
      const [request] = state.requests
      if (!request || !isLoaded) break
      if (request.kind === "check") {
        const isNew = isAsked || hasFetched
        const isTrusted =
          !validateEntries || (isKnownPick && !hasFetched && !request.hasExtras)
        if (!isNew || (isTrusted && !request.isLong)) {
          read = { ...read, check: { sql: request.sql, problem: null } }
          continue
        }
      }
      const kind = request.kind === "fetch" ? "fetching" : "validating"
      onStep?.({ kind, name })
      const answer = await sendVariableRequest(request, {
        quest,
        validate,
        signal,
      })
      requireNotAborted(signal)
      read = { ...read, ...answer }
      if (request.kind === "fetch") {
        isRefreshed = false
        hasFetched = true
      }
    }
    if (!isReplacedByRange(variable, hasTimeRange))
      // What is not read by now is not read at all: nothing below waits for it.
      above = {
        ...withVariable(above, variable, state, names),
        undecided: time.undecided,
        hasUnread: false,
      }
    if (!isLoaded) continue
    reads[name] = read
    const { problem, fetched, sentTo } = state
    if (fetched) options[name] = fetched
    if (problem) {
      errors[name] = problem.message
      if (sentTo === "all") stale.push(name)
      if (problem.waits) waiting.push(name)
    }
    const error = problem?.message
    if (hasFetched || (problem && (isAsked || sentTo !== "all")))
      report.push(
        isQueryList(variable)
          ? fetchedValuesEntry(name, {
              ...fetched,
              stale: fetched?.stale && sentTo === "all",
              error,
            })
          : { name, error },
      )
  }
  requireNotAborted(signal)
  return {
    settings: only
      ? {
          ...settings,
          variables: variables.filter(({ name }) =>
            only.has(name.toLowerCase()),
          ),
        }
      : settings,
    options,
    errors,
    stale,
    waiting,
    entries: above.entries,
    report,
    reads,
  }
}
