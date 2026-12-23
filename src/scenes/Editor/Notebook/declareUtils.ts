import { tokenize } from "@questdb/sql-parser"
import type { DeclareEntry, NotebookVariable } from "../../../store/notebook"
import type { Client } from "../../../utils/questdb/client"
import { maskParserBlockComments } from "../../../utils/parserSql"

import { extractLeadingDeclare } from "./declareClause"
import { isValidVariableName, sameVariableName } from "./variableName"
import {
  findVariableReferences,
  referencedDeclareEntries,
  variableReferences,
} from "./variables/references"

export { isValidVariableName }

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

/** Includes values derived (transitively) from the changed variables. */
export const affectedVariables = (
  changed: readonly string[],
  variables: readonly NotebookVariable[] | undefined,
): ReadonlySet<string> => {
  const dependents = new Map<string, string[]>()
  for (const variable of variables ?? []) {
    for (const dependency of variableReferences(variable)) {
      const names = dependents.get(dependency) ?? []
      names.push(variable.name.toLowerCase())
      dependents.set(dependency, names)
    }
  }
  const affected = new Set(changed.map((name) => name.toLowerCase()))
  // Set iteration visits names added along the way and terminates on cycles.
  for (const name of affected)
    for (const dependent of dependents.get(name) ?? []) affected.add(dependent)
  return affected
}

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
  const needed = findVariableReferences(sql)
  const reads: Array<[string, string | null]> = []
  // Each assignment reads earlier globals, even when a later declaration
  // replaces one of its dependencies.
  for (let i = variables.length - 1; needed.size && i >= 0; i--) {
    const { name, value } = variables[i]
    const key = name.toLowerCase()
    if (!needed.delete(key)) continue
    reads.push([key, value.trim()])
    for (const dependency of findVariableReferences(value))
      needed.add(dependency)
  }
  for (const missing of needed) reads.push([missing, null])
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

export const bindingKey = (sql: string, effectiveSql: string): string => {
  if (effectiveSql === sql) return bindingFromVariables(sql, [])
  const suffix = "\n" + sql
  // The server-parameter representation preserves the entire original SQL.
  // Older snapshots instead have one merged DECLARE inside the statement.
  const variables =
    effectiveSql.startsWith("DECLARE ") && effectiveSql.endsWith(suffix)
      ? variablesFromParameter(
          effectiveSql.slice("DECLARE ".length, -suffix.length),
        )
      : parseDeclareBlock(effectiveSql)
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

// The variables a statement reads, itself or through another variable. The
// request carries them in its URL, whose length the server limits, so one long
// list must not stop the statements that do not use it.
export const variablesParameterFor = (
  sql: string,
  entries: DeclareEntry[] | undefined,
): VariablesParameter | undefined =>
  renderVariablesParameter(entries && referencedDeclareEntries(sql, entries))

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

export const createValidateWithGlobals =
  (
    quest: Pick<Client, "validateQuery">,
    getEntries: () => DeclareEntry[] | undefined,
  ) =>
  async (sql: string, signal?: AbortSignal) => {
    const variables = variablesParameterFor(sql, getEntries())
    const result = await quest.validateQuery(sql, signal, variables?.text)
    return "error" in result ? mapVariablesError(variables, result) : result
  }
