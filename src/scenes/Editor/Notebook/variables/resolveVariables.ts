import type {
  DeclareEntry,
  NotebookSettings,
  NotebookVariable,
} from "../../../../store/notebook"
import {
  createBindingKeys,
  renderDeclareValidationQuery,
} from "../declareUtils"
import type { NotebookDeclarations } from "./cellTime"
import {
  appendDeclaration,
  cannotBeSent,
  declaredNames,
  encodedLength,
  listValueProblem,
  mayExceedQueryUrl,
  mentionedNames,
  SAFE_URL_LENGTH,
  variableToDeclareEntry,
  type Declaration,
  type ListOptionsByName,
} from "./declareEntries"
import { parseCustomEntries } from "./listOptions"
import {
  isQueryList,
  requiresTimeRange,
  TIME_RANGE_REQUIRED,
  variableOptionsContext,
  type FetchedVariableOptions,
  type QueryListVariable,
} from "./options/fetchVariableOptions"
import { failure, variablePrecheck, type VariableProblem } from "./queryChecks"
import {
  findVariableReferences,
  resolveBindings,
  variableInputs,
  variableReferences,
} from "./references"
import { isTimeVariableName, timeRangeToDeclareEntries } from "./timeRange"
import {
  definitionProblem,
  nameProblem,
  PROBLEM_MESSAGES,
} from "./variableDrafts"

/**
 * What the server last answered about a variable, each with the request it
 * answers. An answer to another request is not used. One without its request
 * comes from the caller, and holds for the current one.
 */
export type VariableRead = {
  fetched?: FetchedVariableOptions
  // `isRefused`: the server read the value and refuses it. `unansweredAt`: it
  // said nothing about it, so it is asked again when the variable is used.
  failure?: { context?: string; error: string; unansweredAt?: number }
  check?: {
    sql?: string
    problem: VariableProblem | null
    isRefused?: boolean
    unansweredAt?: number
  }
}

export type ValidationCheck = {
  sql: string
  isLong: boolean
  isExtra?: true
}

export type VariableRequest =
  | {
      kind: "fetch"
      context: string
      variable: QueryListVariable
      entries: Declaration[]
    }
  | {
      kind: "check"
      sql: string
      checks?: ValidationCheck[]
      hasExtras?: true
      variable: NotebookVariable
      // The server may refuse a request of this length.
      isLong: boolean
      // How many values the list has to pick from, if it has any.
      count: number | undefined
    }

export type VariableState = {
  status: "loading" | "ready" | "waits" | "failed"
  // Why it waits or failed. A variable that is ready has one too, when a choice
  // that is not picked lacks an input.
  problem?: VariableProblem
  // The values to pick from. Those of another query or input only show while
  // the current ones load.
  fetched?: FetchedVariableOptions
  // Which statements are sent its value. One that the server refuses, or could
  // not be asked about, goes only with those that name it: their error then says
  // what is wrong.
  sentTo: "all" | "named" | "none"
  // Whether an answer that is still to come can change that value.
  isUndecided: boolean
  // Whether it is a list without a value until its first answer.
  isUnread: boolean
  requests: VariableRequest[]
}

/** The variables above one, as it finds them. Names are in lower case. */
export type VariablesAbove = {
  entries: Declaration[]
  defined: string[]
  failed: ReadonlySet<string>
  waiting: ReadonlySet<string>
  undecided: ReadonlySet<string>
  // Whether a list above has no value before its first answer. The query of a
  // list carries the ones above it, also those it does not name, because a view
  // can read them. So it is sent once each of them has a value, or has none.
  hasUnread: boolean
}

export const nothingAbove = (settings: NotebookSettings): VariablesAbove => ({
  entries: settings.timeRange
    ? timeRangeToDeclareEntries(settings.timeRange)
    : [],
  defined: [],
  failed: new Set(),
  waiting: new Set(),
  undecided: new Set(),
  hasUnread: false,
})

/** The range declares its names itself: a variable that had one is hidden. */
export const isReplacedByRange = (
  { name }: NotebookVariable,
  hasTimeRange: boolean,
): boolean => hasTimeRange && isTimeVariableName(name)

const bindingKeys = createBindingKeys()

/**
 * What the user or an agent set, without the answers of the server: a list that
 * stands for the values of its query has what they follow from as its value.
 */
export const asSet = ({
  timeRange,
  globals,
  variables: own,
}: NotebookDeclarations): NotebookDeclarations => {
  const { entries } = nothingAbove({ timeRange })
  const variables = [...globals, ...own].filter(
    (variable) => !isReplacedByRange(variable, timeRange !== undefined),
  )
  for (const variable of variables)
    entries.push(
      variableToDeclareEntry(variable, {}) ?? {
        name: variable.name,
        value: isQueryList(variable)
          ? JSON.stringify([
              variable.source.query,
              variable.source.regex,
              bindingKeys.current(variable.source.query, entries),
            ])
          : "",
      },
    )
  return { timeRange, globals: [], globalEntries: [], variables, entries }
}

const CANNOT_BE_SENT =
  "The value has half of a character in it, as of a cut emoji, and cannot be sent."

const extraAuthoredValues = (
  variable: NotebookVariable,
  entry: DeclareEntry | null,
): string[] => {
  if (variable.kind !== "list") return []
  if (variable.selected === "all" && variable.all.mode === "list") return []
  const covered = new Set(
    variable.selected === "all"
      ? entry
        ? [entry.value]
        : []
      : variable.selected.map((option) => option.value),
  )
  const values: string[] = []
  const add = (value: string) => {
    if (covered.has(value)) return
    covered.add(value)
    values.push(value)
  }
  if (variable.source.type === "custom") {
    for (const option of parseCustomEntries(variable.source.entries))
      add(option.value)
  }
  if (
    variable.includeAll &&
    variable.all.mode === "custom" &&
    variable.selected !== "all" &&
    variable.all.value.trim() !== ""
  )
    add(variable.all.value)
  return values
}

const buildValidationCheck = (
  aboveEntries: readonly Declaration[],
  variable: NotebookVariable,
  values: ListOptionsByName,
  entry: DeclareEntry | null,
  extras: string[],
): { sql: string; checks?: ValidationCheck[] } => {
  const validationSqlFor = (
    includeEntry: boolean,
    extraEntries: DeclareEntry[],
  ): string => {
    const entries = [...aboveEntries, ...extraEntries]
    const roots = new Set(extraEntries.map(({ name }) => name.toLowerCase()))
    if (includeEntry) {
      appendDeclaration(entries, variable, values, "all", [])
      roots.add(variable.name.toLowerCase())
    }
    const sent = resolveBindings(roots, entries, ({ value }) =>
      findVariableReferences(value),
    )
    return renderDeclareValidationQuery(sent.entries)
  }
  if (extras.length === 0) return { sql: validationSqlFor(true, []) }

  const taken = new Set(
    [
      variable.name,
      ...aboveEntries.map((declaration) => declaration.name),
      ...(entry ? mentionedNames(entry.value) : []),
      ...extras.flatMap((value) => [...mentionedNames(value)]),
    ].map((other) => other.toLowerCase()),
  )
  let nextAlias = 1
  const extraDeclarations = extras.map((value): DeclareEntry => {
    let alias = `__choice_${nextAlias++}`
    while (taken.has(alias.toLowerCase())) alias += "_"
    taken.add(alias.toLowerCase())
    return { name: alias, value }
  })

  const combinedSql = validationSqlFor(entry !== null, extraDeclarations)
  if (!mayExceedQueryUrl(combinedSql)) return { sql: combinedSql }

  const checks: ValidationCheck[] = []
  if (entry !== null) {
    const sql = validationSqlFor(true, [])
    checks.push({
      sql,
      isLong: mayExceedQueryUrl(sql),
    })
  }
  let batch: DeclareEntry[] = []
  let batchChars = 0
  const flush = () => {
    if (batch.length === 0) return
    const sql = validationSqlFor(false, batch)
    checks.push({ sql, isLong: mayExceedQueryUrl(sql), isExtra: true })
    batch = []
    batchChars = 0
  }
  for (const extra of extraDeclarations) {
    const extraChars = extra.name.length + encodedLength(extra.value) + 32
    if (batch.length > 0 && batchChars + extraChars > SAFE_URL_LENGTH) flush()
    batch.push(extra)
    batchChars += extraChars
    if (
      batch.length > 1 &&
      findVariableReferences(extra.value).size > 0 &&
      mayExceedQueryUrl(validationSqlFor(false, batch))
    ) {
      batch.pop()
      flush()
      batch = [extra]
      batchChars = extraChars
    }
  }
  flush()
  return {
    sql: checks.map((check) => check.sql).join("\n"),
    checks,
  }
}

// What is wrong with a saved definition by itself. A name from before it was
// reserved works until there is a range.
const problemInPlace = (variable: NotebookVariable, hasTimeRange: boolean) => {
  const problem = nameProblem(variable.name, [])
  return problem && (problem !== "reservedName" || hasTimeRange)
    ? problem
    : definitionProblem(variable)
}

type ResolveOptions = {
  hasTimeRange: boolean
  // Its values are asked for again, also when they are the current ones.
  isRefreshed?: boolean
  // For one statement: what a choice that is not picked lacks does not count.
  isForStatement?: boolean
}

/**
 * The one place that decides the state of a variable: from its definition, the
 * variables above it and what the server answered, and nothing else.
 */
export const resolveVariable = (
  variable: NotebookVariable,
  above: VariablesAbove,
  read: VariableRead,
  { hasTimeRange, isRefreshed = false, isForStatement = false }: ResolveOptions,
): VariableState => {
  const { name } = variable
  const inputs = variableInputs(variable)
  // The value that the definition itself holds. No answer changes it. Of the
  // others, only an All that stands for the values of a query gets one.
  const own = variableToDeclareEntry(variable, {})
  const isAllOfQuery =
    isQueryList(variable) &&
    variable.selected === "all" &&
    variable.all.mode === "list"

  const context = isQueryList(variable)
    ? variableOptionsContext(variable, above.entries)
    : undefined
  const isCurrent = (answered: string | undefined) =>
    answered === undefined || answered === context
  const error =
    read.failure && isCurrent(read.failure.context)
      ? read.failure.error
      : undefined
  const current =
    isQueryList(variable) && isCurrent(read.fetched?.context)
      ? read.fetched
      : undefined
  const fetched =
    current && error !== undefined ? { ...current, stale: true } : current

  const declaredAbove = declaredNames(above.entries)
  const declared = new Set(declaredAbove.map((entry) => entry.toLowerCase()))
  const areDeclared = (names: Iterable<string>) =>
    [...names].every((input) => declared.has(input))
  const blocked = (
    problem: VariableProblem,
    { isRefused = false } = {},
  ): VariableState => ({
    status: problem.waits ? "waits" : "failed",
    problem,
    fetched,
    sentTo:
      isRefused && own !== null && areDeclared(inputs.required)
        ? "named"
        : "none",
    isUndecided: false,
    isUnread: false,
    requests: [],
  })
  const isUndecidedInput = (input: string) => above.undecided.has(input)
  const loading = (requests: VariableRequest[]): VariableState => {
    const needsCheck = requests.some(({ kind }) => kind === "check")
    const valueInputs = [...(inputs.value ?? [])]
    const isDecided =
      !needsCheck && !isAllOfQuery && !valueInputs.some(isUndecidedInput)
    // Until the list is read again, its last values stay in use.
    const hasValue = isAllOfQuery
      ? !needsCheck && fetched !== undefined
      : isDecided && areDeclared(valueInputs)
    return {
      status: "loading",
      fetched: read.fetched,
      sentTo: hasValue ? "all" : "none",
      isUndecided: !isDecided,
      isUnread: isAllOfQuery && !hasValue,
      requests,
    }
  }
  // What keeps the names from being read here.
  const inputProblem = (names: ReadonlySet<string>): VariableProblem | null => {
    const failed = [...names].find((input) => above.failed.has(input))
    return failed === undefined
      ? variablePrecheck(
          variable,
          { declaredAbove, definedAbove: above.defined, hasTimeRange },
          names,
        )
      : {
          message: `Cannot validate because @${failed} failed.`,
          waits: above.waiting.has(failed),
        }
  }

  const draft = problemInPlace(variable, hasTimeRange)
  if (draft)
    return blocked(failure(PROBLEM_MESSAGES[draft]), {
      isRefused: draft === "invalidShape" || draft === "invalidAllShape",
    })

  const required = [...inputs.required]
  const hasFailedInput = required.some((input) => above.failed.has(input))
  if (!hasFailedInput && required.some(isUndecidedInput)) return loading([])
  const missing = inputProblem(inputs.required)
  if (missing)
    return blocked(
      missing.waits &&
        isQueryList(variable) &&
        !hasTimeRange &&
        requiresTimeRange(variable)
        ? { message: TIME_RANGE_REQUIRED, waits: true }
        : missing,
      // What reads a refused one is refused with it.
      { isRefused: hasFailedInput },
    )

  const requests: VariableRequest[] = []
  if (
    isQueryList(variable) &&
    context !== undefined &&
    (isRefreshed || (!fetched && error === undefined))
  ) {
    if (above.hasUnread) return loading([])
    requests.push({ kind: "fetch", context, variable, entries: above.entries })
  }
  const isFetching = requests.length > 0

  // Values that are read again are checked once they are there.
  const values = fetched && !isFetching ? { [name]: fetched } : {}
  const entry = variableToDeclareEntry(variable, values)
  if (entry && cannotBeSent(entry)) {
    // The list is read all the same, to pick another value from.
    return {
      ...blocked({ message: CANNOT_BE_SENT, waits: variable.kind === "list" }),
      requests,
    }
  }
  const extras = isForStatement ? [] : extraAuthoredValues(variable, entry)
  const hasUnsendableExtra = extras.some((value) =>
    cannotBeSent({ name, value }),
  )
  const checkableExtras = extras.filter(
    (value) =>
      !cannotBeSent({ name, value }) &&
      [...findVariableReferences(value)].every(
        (reference) =>
          declared.has(reference) &&
          !above.failed.has(reference) &&
          !above.undecided.has(reference),
      ),
  )
  if (
    (entry || checkableExtras.length > 0) &&
    (isFetching || error === undefined)
  ) {
    const validation = buildValidationCheck(
      above.entries,
      variable,
      values,
      entry,
      checkableExtras,
    )
    const { check } = read
    if (check && (check.sql === undefined || check.sql === validation.sql)) {
      const { problem } = check
      // Nobody has refused one without an answer, but nobody has taken it either.
      const isRefused = check.isRefused || check.unansweredAt !== undefined
      // The list is read all the same, to pick another value from.
      if (problem) return { ...blocked(problem, { isRefused }), requests }
    } else {
      // The values of a query need no check, but all of them can be too many.
      const isLong = validation.checks
        ? validation.checks.some((check) => check.isLong)
        : mayExceedQueryUrl(validation.sql)
      if (isLong || own !== null || checkableExtras.length > 0)
        requests.push({
          kind: "check",
          sql: validation.sql,
          ...(validation.checks && { checks: validation.checks }),
          ...(checkableExtras.length > 0 && { hasExtras: true }),
          variable,
          isLong,
          count: fetched?.options.length,
        })
    }
  }
  const noValue =
    variable.kind === "list" ? listValueProblem(variable, values) : null
  if (requests.length > 0)
    return !isFetching && entry === null && noValue
      ? { ...blocked(noValue), requests }
      : loading(requests)

  if (noValue)
    return blocked(
      error !== undefined
        ? failure(error)
        : hasUnsendableExtra
          ? failure(CANNOT_BE_SENT)
          : noValue,
    )
  // The choice in use has its inputs. Another one can lack some.
  const otherProblem = isForStatement
    ? null
    : hasUnsendableExtra
      ? failure(CANNOT_BE_SENT)
      : inputProblem(variableReferences(variable, inputs))
  const problem = error === undefined ? otherProblem : failure(error)
  return {
    status: error === undefined ? "ready" : "failed",
    ...(problem && { problem }),
    fetched,
    sentTo: "all",
    isUndecided: false,
    isUnread: false,
    requests,
  }
}

/** Adds a variable to those above the next one. */
export const withVariable = (
  above: VariablesAbove,
  variable: NotebookVariable,
  { status, fetched, sentTo, isUndecided, isUnread }: VariableState,
  // The names of the scope, which a private copy of a hidden value must not take.
  names: string[],
): VariablesAbove => {
  const key = variable.name.toLowerCase()
  const entries = [...above.entries]
  appendDeclaration(
    entries,
    variable,
    fetched ? { [variable.name]: fetched } : {},
    sentTo,
    names,
  )
  const marked = (set: ReadonlySet<string>, isIn: boolean) => {
    if (set.has(key) === isIn) return set
    const next = new Set(set)
    if (isIn) next.add(key)
    else next.delete(key)
    return next
  }
  const isBlocked = status !== "loading" && sentTo !== "all"
  return {
    entries,
    defined: [...above.defined, variable.name],
    failed: marked(above.failed, isBlocked),
    waiting: marked(above.waiting, isBlocked && status === "waits"),
    undecided: marked(above.undecided, isUndecided),
    hasUnread: above.hasUnread || isUnread,
  }
}
