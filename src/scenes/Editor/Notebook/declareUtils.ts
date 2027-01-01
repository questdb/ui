import { tokenize } from "@questdb/sql-parser"
import type { DeclareEntry, NotebookVariable } from "../../../store/notebook"
import type { Client } from "../../../utils/questdb/client"
import {
  getParserQuoteAtCursor,
  maskParserBlockComments,
} from "../../../utils/parserSql"

import { extractLeadingDeclare } from "./declareClause"
import { isValidVariableName, sameVariableName } from "./variableName"
import {
  createUrlFit,
  mentionedNames,
  shadowDeclaration,
  type Declaration,
} from "./variables/declareEntries"
import {
  findVariableReferences,
  resolveStatementBindings,
} from "./variables/references"
import { isTimeVariableName, TIME_RANGE_REQUIRED } from "./variables/timeRange"

export { isValidVariableName }
export { affectedVariables } from "./variables/variableChanges"

export const findVariable = <T extends { name: string }>(
  variables: readonly T[] | undefined,
  name: string | undefined,
): T | undefined =>
  name === undefined
    ? undefined
    : variables?.find((v) => sameVariableName(v.name, name))

export const stripLeadingAt = (raw: string): string =>
  raw.startsWith("@") ? raw.slice(1) : raw

/** Matches complete SQL variable tokens, not prefixes, comments or literals. */
export const usesVariables = (
  sql: string,
  names: ReadonlySet<string>,
): boolean => [...findVariableReferences(sql)].some((name) => names.has(name))

export const renderDeclareBlock = (variables: DeclareEntry[]): string => {
  const valid = variables.filter(({ name }) => isValidVariableName(name))
  if (valid.length === 0) return ""
  const lines = valid.map(({ name, value }) => `  @${name} := ${value}`)
  return `DECLARE\n${lines.join(",\n")}`
}

export const renderDeclareValidationQuery = (
  variables: DeclareEntry[],
): string => {
  const block = renderDeclareBlock(variables)
  return block ? `${block}\nSELECT 1` : "SELECT 1"
}

export const parseDeclareBlock = (text: string): DeclareEntry[] => {
  const info = extractLeadingDeclare(text)
  if (!info) return []
  const out: DeclareEntry[] = []
  for (const a of info.assignments) {
    // Strip leading OVERRIDABLE for the map-style consumer (popover etc.).
    const eqIdx = a.originalText.indexOf(":=")
    if (eqIdx < 0) continue
    out.push({ name: a.name, value: a.originalText.slice(eqIdx + 2).trim() })
  }
  return out
}

const bindingFromVariables = (
  sql: string,
  variables: readonly DeclareEntry[],
): string => {
  const { entries, missing } = resolveStatementBindings(sql, variables)
  const reads: Array<[string, string | null]> = entries.map(
    ({ name, value }) => [name.toLowerCase(), value.trim()],
  )
  for (const name of missing) reads.push([name, null])
  return JSON.stringify(reads.sort(([a], [b]) => a.localeCompare(b)))
}

// The saved parameter is emitted by renderVariablesParameter. Read its
// assignment boundaries without parsing their expressions: the server accepts
// expressions outside the editor grammar. Token offsets preserve quoted text
// and comments, including text that looks like another assignment.
const variablesFromParameter = (parameter: string): DeclareEntry[] => {
  const { tokens } = tokenize(maskParserBlockComments(parameter))
  const starts: Array<{ name: string; start: number; valueStart: number }> = []
  let depth = 0
  for (const [index, token] of tokens.entries()) {
    if (token.image === "(" || token.image === "[") depth++
    if (token.image === ")" || token.image === "]") depth--
    const assign = tokens[index + 1]
    if (
      depth === 0 &&
      token.tokenType.name === "VariableReference" &&
      assign?.tokenType.name === "ColonEquals"
    ) {
      starts.push({
        name: stripLeadingAt(token.image),
        start: token.startOffset,
        valueStart: assign.endOffset! + 1,
      })
    }
  }
  return starts.map(({ name, valueStart }, index) => {
    const next = starts[index + 1]
    return {
      name,
      value: parameter.slice(
        valueStart,
        next ? next.start - ASSIGNMENT_SEPARATOR.length : undefined,
      ),
    }
  })
}

// Inverse of effectiveQueryOf. An empty parameter means the statement ran
// without bindings. Older snapshots can instead have one merged DECLARE.
export const savedVariablesParameter = (
  sql: string,
  effectiveSql?: string,
): string | undefined => {
  if (effectiveSql === sql) return ""
  const suffix = "\n" + sql
  return effectiveSql?.startsWith("DECLARE ") && effectiveSql.endsWith(suffix)
    ? effectiveSql.slice("DECLARE ".length, -suffix.length)
    : undefined
}

export const bindingKey = (sql: string, effectiveSql: string): string => {
  const parameter = savedVariablesParameter(sql, effectiveSql)
  const variables =
    parameter === undefined
      ? parseDeclareBlock(effectiveSql)
      : parameter
        ? variablesFromParameter(parameter)
        : []
  return bindingFromVariables(sql, variables)
}

const BINDING_CACHE_MAX = 2000

/**
 * Cached binding keys: the values a statement reads with the given entries,
 * and the values a result was read with.
 */
export const createBindingKeys = () => {
  const cache = new Map<string, string>()
  const cached = (
    kind: "current" | "read",
    sql: string,
    values: string,
    compute: () => string,
  ): string => {
    const cacheKey = `${kind}\u0000${sql}\u0000${values}`
    let key = cache.get(cacheKey)
    if (key === undefined) {
      if (cache.size >= BINDING_CACHE_MAX) cache.clear()
      key = compute()
      cache.set(cacheKey, key)
    }
    return key
  }
  return {
    of: (sql: string, effectiveSql: string): string =>
      cached("read", sql, effectiveSql, () => bindingKey(sql, effectiveSql)),
    // A cell's entries are rebuilt on every read, so the cache is keyed by
    // their text and not by the list.
    current: (
      sql: string,
      entries: readonly DeclareEntry[] | undefined,
    ): string =>
      cached(
        "current",
        sql,
        renderVariablesParameter(entries)?.text ?? "",
        () =>
          bindingFromVariables(
            sql,
            (entries ?? []).filter(({ name }) => isValidVariableName(name)),
          ),
      ),
  }
}

export type VariableShapeError =
  | { kind: "parse" }
  | { kind: "count"; actual: number }
  | { kind: "name"; expected: string; actual: string }
  | { kind: "value"; expected: string; actual: string }

export const validateVariableShape = (
  variable: DeclareEntry,
): VariableShapeError | null => {
  if (!isValidVariableName(variable.name)) return { kind: "parse" }
  const block = renderDeclareBlock([variable])
  const info = extractLeadingDeclare(block)
  if (!info || info.hasInvalidAssignment) return { kind: "parse" }
  if (info.assignments.length !== 1) {
    return { kind: "count", actual: info.assignments.length }
  }
  const a = info.assignments[0]
  if (a.name !== variable.name) {
    return { kind: "name", expected: variable.name, actual: a.name }
  }
  const expectedText = `@${variable.name} := ${variable.value.trim()}`
  if (a.originalText.trim() !== expectedText) {
    return {
      kind: "value",
      expected: expectedText,
      actual: a.originalText.trim(),
    }
  }
  return null
}

// The `variables` parameter of /exec, /exp and /api/v1/sql/validate: the
// assignments of a DECLARE block, which the server reads as a DECLARE block
// that opens the statement. The range of each assignment lets an error the
// server reports in the parameter name its variable.
export type VariablesParameter = {
  text: string
  assignments: Array<{ name: string; start: number; end: number }>
}

// A line comment that ends a value ends at the newline, before the comma.
const ASSIGNMENT_SEPARATOR = "\n, "

export const renderVariablesParameter = (
  entries: readonly DeclareEntry[] | undefined,
): VariablesParameter | undefined => {
  let text = ""
  const assignments: VariablesParameter["assignments"] = []
  for (const { name, value } of entries ?? []) {
    if (!isValidVariableName(name)) continue
    if (assignments.length > 0) text += ASSIGNMENT_SEPARATOR
    const start = text.length
    text += `@${name} := ${value}`
    assignments.push({ name, start, end: text.length })
  }
  return assignments.length > 0 ? { text, assignments } : undefined
}

// Whether a value ends where its assignment does. An open quote, bracket or
// comment, or a comma outside brackets, reaches into the next assignment. Any
// other error in a value is the server's to find: it accepts expressions that
// the editor's parser does not.
const isClosedValue = (value: string): boolean => {
  if (getParserQuoteAtCursor(value, value.length)) return false
  const { tokens } = tokenize(maskParserBlockComments(`${value}\n;`))
  let depth = 0
  const end = tokens.findIndex(({ image }) => {
    if (image === "(" || image === "[") depth++
    if (image === ")" || image === "]") depth--
    return depth < 0 || (depth === 0 && [",", ";", ":="].includes(image))
  })
  return end > 0 && end === tokens.length - 1
}

// The entries a request carries, in declaration order: the one rule for a run,
// a check, a download and the query of a list. Those the statement reads,
// itself or through another variable, always go. The others go too, while the
// URL has room for them: a variable replaces the default of an OVERRIDABLE
// parameter of a view, and the statement does not tell what its views read.
//
// One that the statement does not read must not make it fail. The server
// refuses a variable that reads an undeclared one, so it goes with all its
// inputs or not at all. The time range and a name that the statement declares
// itself never go this way.
export const requestEntries = (
  sql: string,
  entries: readonly Declaration[],
): DeclareEntry[] => {
  const {
    entries: read,
    roots,
    available,
  } = resolveStatementBindings(sql, entries)
  if (read.length === available.length) return read

  const mentioned = mentionedNames(sql)
  const fitsUrl = createUrlFit(sql)
  const fits = (kept: Declaration[]) =>
    fitsUrl(renderVariablesParameter(kept)?.text ?? "")
  const canAdd = (entry: Declaration): boolean => {
    const name = entry.name.toLowerCase()
    return (
      !entry.isRefused &&
      isValidVariableName(entry.name) &&
      !isTimeVariableName(name) &&
      (roots.has(name) || !mentioned.has(name)) &&
      fits([entry]) &&
      isClosedValue(entry.value)
    )
  }

  let sent = new Set(read)
  // The latest binding of each name. An assignment sees only earlier ones.
  const bound = new Map<string, Declaration>()
  // What each entry adds to the request: itself and its inputs, without those
  // the statement reads. One that cannot go has none.
  const additions = new Map<Declaration, Declaration[]>()
  for (const entry of available) {
    if (sent.has(entry)) additions.set(entry, [])
    else if (canAdd(entry)) {
      const inputs = [...findVariableReferences(entry.value)].map((name) => {
        const input = bound.get(name)
        return input && additions.get(input)
      })
      if (!inputs.includes(undefined))
        additions.set(entry, [
          ...new Set([...inputs.flatMap((input) => input ?? []), entry]),
        ])
    }
    bound.set(entry.name.toLowerCase(), entry)
  }

  for (const entry of bound.values()) {
    if (entry.privateInput) continue
    const next = new Set([...sent, ...(additions.get(entry) ?? [])])
    if (
      next.size > sent.size &&
      fits(available.filter((candidate) => next.has(candidate)))
    )
      sent = next
  }
  const kept = available.filter((entry) => sent.has(entry))
  const reserved = [...mentioned, ...available.map(({ name }) => name)]
  for (const [key, latest] of bound) {
    if (sent.has(latest)) continue
    while (kept.some(({ name }) => name.toLowerCase() === key))
      shadowDeclaration(kept, key, reserved)
  }
  return kept
}

export const variablesParameterFor = (
  sql: string,
  entries: DeclareEntry[] | undefined,
): VariablesParameter | undefined =>
  renderVariablesParameter(entries && requestEntries(sql, entries))

// The text a statement runs as, which tells apart the results of one
// statement run with other variable values.
export const effectiveQueryOf = (
  sql: string,
  variables: VariablesParameter | undefined,
): string => (variables ? `DECLARE ${variables.text}\n${sql}` : sql)

type ServerError = {
  error: string
  position: number
  errorSource?: "variables"
}

// An error the server reports in the variables has a position in the
// parameter. Point it at the start of the statement and name the variable.
export const mapVariablesError = <T extends ServerError>(
  variables: VariablesParameter | undefined,
  result: T,
): T => {
  if (result.errorSource !== "variables") return result
  const { errorSource: _, ...rest } = result
  const assignment = variables?.assignments
    .filter(({ start }) => start <= result.position)
    .pop()
  return {
    ...rest,
    position: 0,
    error: assignment
      ? `${result.error} (in variable @${assignment.name})`
      : `${result.error} (in variables)`,
  } as T
}

const VARIABLE_CHAR_RE = /[a-zA-Z0-9\u0080-\uFFFF_]/

const errorMentionsVariable = (error: string, name: string): boolean => {
  const haystack = error.toLowerCase()
  const needle = `@${name.toLowerCase()}`
  let start = 0
  while ((start = haystack.indexOf(needle, start)) >= 0) {
    const after = haystack[start + needle.length]
    if (!after || !VARIABLE_CHAR_RE.test(after)) return true
    start += needle.length
  }
  return false
}

const awaitingValueHint = (variable: NotebookVariable): string | undefined => {
  if (
    variable.kind === "list" &&
    variable.selected !== "all" &&
    variable.selected.length === 0
  ) {
    return `Pick a value for @${variable.name} in the variables bar.`
  }
  if (variable.kind === "text" && variable.value.trim() === "") {
    return `Enter a value for @${variable.name} in the variables bar.`
  }
  return undefined
}

const missingVariableHint = (
  missing: ReadonlySet<string>,
  error: string,
  definedVariables?: readonly NotebookVariable[],
): string | undefined => {
  let timeRangeHint: string | undefined
  for (const name of missing) {
    if (!errorMentionsVariable(error, name)) continue
    const defined = definedVariables?.findLast((variable) =>
      sameVariableName(variable.name, name),
    )
    const hint = defined ? awaitingValueHint(defined) : undefined
    if (hint) return hint
    if (isTimeVariableName(name)) timeRangeHint ??= TIME_RANGE_REQUIRED
  }
  return timeRangeHint
}

// Without a time range or a picked value, the server only says that a
// variable's name is no column.
export const explainError = <T extends ServerError>(
  sql: string,
  entries: readonly DeclareEntry[] | undefined,
  variables: VariablesParameter | undefined,
  result: T,
  definedVariables?: readonly NotebookVariable[],
): T => {
  const mapped = mapVariablesError(variables, result)
  const { missing } = resolveStatementBindings(sql, entries ?? [])
  const hint = missingVariableHint(missing, mapped.error, definedVariables)
  if (!hint) return mapped
  const separator = mapped.error.endsWith(".") ? " " : ". "
  return { ...mapped, error: `${mapped.error}${separator}${hint}` }
}

export const createValidateWithGlobals =
  (
    quest: Pick<Client, "validateQuery">,
    getEntries: () => DeclareEntry[] | undefined,
    getDefinedVariables?: () => readonly NotebookVariable[] | undefined,
  ) =>
  async (sql: string, signal?: AbortSignal) => {
    const entries = getEntries()
    const variables = variablesParameterFor(sql, entries)
    const result = await quest.validateQuery(sql, signal, variables?.text)
    return "error" in result
      ? explainError(sql, entries, variables, result, getDefinedVariables?.())
      : result
  }
