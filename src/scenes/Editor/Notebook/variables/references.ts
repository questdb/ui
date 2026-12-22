import { tokenize } from "@questdb/sql-parser"
import type { DeclareEntry, NotebookVariable } from "../../../../store/notebook"
import { maskParserBlockComments } from "../../../../utils/parserSql"

export const findVariableReferences = (sql: string): Set<string> => {
  const names = new Set<string>()
  for (const token of tokenize(maskParserBlockComments(sql)).tokens) {
    if (token.tokenType.name === "VariableReference") {
      names.add(token.image.slice(1).toLowerCase())
    }
  }
  return names
}

const sourceText = (variable: NotebookVariable): string => {
  if (variable.kind !== "list") return variable.value
  const source =
    variable.source.type === "query"
      ? variable.source.query
      : variable.source.entries
  return variable.all.mode === "custom"
    ? `${source}\n${variable.all.value}`
    : source
}

export const variableReferences = (variable: NotebookVariable): Set<string> =>
  findVariableReferences(sourceText(variable))

export const referencesAny = (
  sql: string,
  names: Iterable<string>,
): boolean => {
  const found = findVariableReferences(sql)
  for (const name of names) {
    if (found.has(name.toLowerCase())) return true
  }
  return false
}

export const referencedDeclareEntries = (
  sql: string,
  entries: DeclareEntry[],
): DeclareEntry[] => {
  const needed = findVariableReferences(sql)
  const kept: DeclareEntry[] = []
  for (const entry of [...entries].reverse()) {
    if (!needed.has(entry.name.toLowerCase())) continue
    kept.unshift(entry)
    for (const name of findVariableReferences(entry.value)) needed.add(name)
  }
  return kept
}

/**
 * The names a statement reads, itself or through the variables it uses, in
 * lower case. A name without a definition is included too.
 */
export const requiredVariableNames = (
  sql: string,
  variables: readonly NotebookVariable[],
): Set<string> => {
  const needed = findVariableReferences(sql)
  let size = -1
  // A later variable can use an earlier one, so one pass is not enough.
  while (needed.size !== size) {
    size = needed.size
    for (const variable of variables) {
      if (!needed.has(variable.name.toLowerCase())) continue
      for (const name of variableReferences(variable)) needed.add(name)
    }
  }
  return needed
}
