import { tokenize } from "@questdb/sql-parser"
import type {
  DeclareEntry,
  ListVariable,
  NotebookVariable,
  VariableOption,
} from "../../../../store/notebook"
import { maskParserBlockComments } from "../../../../utils/parserSql"
import {
  findVariableReferences,
  findVariableReferenceTokens,
} from "../declareClause"
import { customListOptions } from "./listOptions"
import type { VariableProblem } from "./queryChecks"

/** A value, in the order in which a scope declares it. */
export type Declaration = DeclareEntry & {
  // A later definition hides it. Under a name of its own for those that read it.
  privateInput?: true
  // The server refuses it, so it goes only with a statement that names it.
  isRefused?: true
}

export type ListOptionsState = {
  options: VariableOption[]
  // How many rows of a query a list leaves out, because their value is NULL.
  skippedNulls?: number
}

export type ListOptionsByName = Record<string, ListOptionsState>

const renderValues = (values: string[]): string =>
  values.length === 1 ? values[0] : `(${values.join(", ")})`

export const listOptionsState = <T extends ListOptionsState>(
  listOptions: Record<string, T>,
  name: string,
): T | undefined =>
  Object.prototype.hasOwnProperty.call(listOptions, name)
    ? listOptions[name]
    : undefined

export const listOptionsFor = (
  variable: ListVariable,
  listOptions: ListOptionsByName,
): ListOptionsState | null =>
  variable.source.type === "custom"
    ? { options: customListOptions(variable) }
    : (listOptionsState(listOptions, variable.name) ?? null)

// All of a list is a set of values: a query without ORDER BY can return the same
// ones in another order, and a list can get another sort. In a fixed order they
// are the same text, by which a result, or the values of another list, are known
// to be current. A list can have 10,000 values, so the text is kept for as long
// as they are.
const allTexts = new WeakMap<VariableOption[], string>()
const renderAll = (options: VariableOption[]): string => {
  const known = allTexts.get(options)
  if (known !== undefined) return known
  const text = renderValues(options.map((option) => option.value).sort())
  allTexts.set(options, text)
  return text
}

const listValue = (
  variable: ListVariable,
  listOptions: ListOptionsByName,
): string | null => {
  if (variable.selected === "all") {
    if (variable.all.mode === "custom") {
      return variable.all.value.trim() === "" ? null : variable.all.value
    }
    const state = listOptionsFor(variable, listOptions)
    return state?.options.length ? renderAll(state.options) : null
  }
  if (variable.selected.length === 0) return null
  return renderValues(variable.selected.map((option) => option.value))
}

// QuestDB has no empty list: `DECLARE @x := ()` and `x IN ()` are both
// rejected. A list left without a value is therefore not declared at all, and
// this explains why on the variable itself, instead of leaving cells and
// dependent lists to report it as undeclared.
export const listValueProblem = (
  variable: ListVariable,
  listOptions: ListOptionsByName,
): VariableProblem | null => {
  if (listValue(variable, listOptions) !== null) return null
  if (variable.selected === "all" && variable.all.mode === "custom")
    return { message: 'Give "All" a value.', waits: false }
  const state = listOptionsFor(variable, listOptions)
  const hasNoValues = state?.options.length === 0
  if (variable.selected !== "all" && !hasNoValues)
    return { message: "Select at least one value.", waits: true }
  if (variable.source.type === "custom")
    return { message: "Add at least one value.", waits: false }
  const missing = variable.source.regex
    ? "values that match the regex filter"
    : state?.skippedNulls
      ? "values other than NULL"
      : "values"
  return {
    message: `The query returned no ${missing}. Cells that use @${variable.name} fail until it has values.`,
    waits: true,
  }
}

// A request carries the variables in its URL. The server takes about 32,000
// characters by default, but can be set up for fewer or more.
export const SAFE_URL_LENGTH = 8000

export const mayExceedUrl = (entry: DeclareEntry): boolean =>
  encodedLength(entry.value) > SAFE_URL_LENGTH

export const mayExceedQueryUrl = (sql: string): boolean =>
  encodedLength(sql) > SAFE_URL_LENGTH

const DEFAULT_URL_LENGTH = 32_000

/** Whether a server drops this query, unless it is set up for longer ones. */
export const exceedsDefaultUrl = (sql: string): boolean =>
  encodedLength(sql) > DEFAULT_URL_LENGTH

/** Whether it has half of a character, as of a cut emoji. No URL can hold it. */
export const cannotBeSent = (entry: DeclareEntry): boolean =>
  encodedLength(entry.value) === Infinity

// The statement is in the same URL. This leaves room for the rest of the URL
// and the headers, which count towards the server's limit too.
const SAFE_REQUEST_LENGTH = 28_000

// The browser also escapes the quotes that encodeURIComponent leaves, which a
// long list of texts is full of.
export const encodedLength = (text: string): number => {
  try {
    return encodeURIComponent(text).replaceAll("'", "%27").length
  } catch {
    // Half of a surrogate pair cannot be sent at all.
    return Infinity
  }
}

/** Whether variables a statement does not need still fit its request. */
export const createUrlFit = (sql: string) => {
  const statementLength = encodedLength(sql)
  return (parameter: string): boolean => {
    const length = encodedLength(parameter)
    return (
      length <= SAFE_URL_LENGTH &&
      statementLength + length <= SAFE_REQUEST_LENGTH
    )
  }
}

export const variableToDeclareEntry = (
  variable: NotebookVariable,
  listOptions: ListOptionsByName,
): DeclareEntry | null => {
  switch (variable.kind) {
    case "expression":
    case "text":
      return variable.value.trim() === ""
        ? null
        : { name: variable.name, value: variable.value }
    case "list": {
      const value = listValue(variable, listOptions)
      return value === null ? null : { name: variable.name, value }
    }
  }
}

const variableTokens = (sql: string) =>
  tokenize(maskParserBlockComments(sql)).tokens.filter(
    ({ tokenType }) => tokenType.name === "VariableReference",
  )

/** Every variable that the SQL names (lower case), also one that it declares. */
export const mentionedNames = (sql: string): Set<string> =>
  new Set(variableTokens(sql).map(({ image }) => image.slice(1).toLowerCase()))

/** The SQL, or list of values, with another name for a variable that it reads. */
export const renameReference = (
  sql: string,
  name: string,
  next: string,
): string => {
  const key = name.toLowerCase()
  if (!findVariableReferences(sql).has(key)) return sql
  // From the last one on, so that the offsets of the others stay right.
  return findVariableReferenceTokens(sql).reduceRight(
    (renamed, { image, startOffset, endOffset }) =>
      image.slice(1).toLowerCase() === key
        ? `${renamed.slice(0, startOffset)}@${next}${renamed.slice(endOffset! + 1)}`
        : renamed,
    sql,
  )
}

// A definition with no value hides the earlier binding just as a filled one
// does. Keep that binding private if earlier expressions still need it: a
// statement can read both @market (which uses global @venue) and blank @venue.
export const shadowDeclaration = (
  entries: Declaration[],
  name: string,
  reserved: Iterable<string>,
  // Where the later definition is, when it is already among the entries.
  below = entries.length,
): void => {
  const key = name.toLowerCase()
  const index = entries.findLastIndex(
    (e, i) => i < below && e.name.toLowerCase() === key,
  )
  if (index < 0) return
  const earlier = entries[index]
  const dependents = entries.flatMap(({ value }, i) =>
    i > index && i <= below && findVariableReferences(value).has(key)
      ? [i]
      : [],
  )
  if (!dependents.length) {
    entries.splice(index, 1)
    return
  }
  const taken = new Set(
    [
      ...reserved,
      ...entries.map((entry) => entry.name),
      ...dependents.flatMap((i) => [...mentionedNames(entries[i].value)]),
    ].map((other) => other.toLowerCase()),
  )
  let alias = `__global_${earlier.name}`
  while (taken.has(alias.toLowerCase())) alias += "_"
  entries[index] = { ...earlier, name: alias, privateInput: true }
  for (const i of dependents) {
    const value = renameReference(entries[i].value, name, alias)
    entries[i] = { ...entries[i], value }
  }
}

// A blocked definition still owns its name. Preparation, live runs and
// draft previews must all hide the previous binding at this same position.
export const appendDeclaration = (
  entries: Declaration[],
  variable: NotebookVariable,
  listOptions: ListOptionsByName,
  // The statements that are sent it, as in VariableState.
  sentTo: "all" | "named" | "none",
  reservedNames: string[],
): void => {
  const { name } = variable
  const entry =
    sentTo === "none" ? null : variableToDeclareEntry(variable, listOptions)
  if (!entry || cannotBeSent(entry))
    return shadowDeclaration(entries, name, reservedNames)
  entries.push(sentTo === "named" ? { ...entry, isRefused: true } : entry)
  shadowDeclaration(entries, name, reservedNames, entries.length - 1)
}

export const declaredNames = (entries: readonly Declaration[]): string[] =>
  entries.flatMap(({ name, privateInput }) => (privateInput ? [] : [name]))
