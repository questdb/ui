import { parse, tokenize } from "@questdb/sql-parser"
import type { CstNode, IToken } from "@chevrotain/types"
import { maskParserBlockComments } from "../../../utils/parserSql"
import { isValidVariableName } from "./variableName"

const isToken = (n: CstNode | IToken): n is IToken =>
  (n as IToken).image !== undefined

const subtreeRange = (node: CstNode): { start: number; end: number } | null => {
  let start = Infinity
  let end = -1
  const visit = (n: CstNode): void => {
    for (const key of Object.keys(n.children)) {
      for (const child of n.children[key]) {
        if (isToken(child)) {
          if (child.startOffset < start) start = child.startOffset
          const ce = child.endOffset ?? child.startOffset
          if (ce > end) end = ce
        } else {
          visit(child)
        }
      }
    }
  }
  visit(node)
  return end < 0 ? null : { start, end }
}

type UserDeclareAssignment = {
  name: string
  originalText: string
  nameOffset: number
}

type DeclareClause = {
  scopeEnd: number
  assignments: UserDeclareAssignment[]
  hasInvalidAssignment: boolean
}

const readClause = (
  text: string,
  decl: CstNode,
  scopeEnd: number,
): DeclareClause => {
  const assignments: UserDeclareAssignment[] = []
  let hasInvalidAssignment = false
  const rawAssignments = decl.children.declareAssignment ?? []
  for (const a of rawAssignments) {
    if (isToken(a)) continue
    const aRange = subtreeRange(a)
    if (!aRange) {
      hasInvalidAssignment = true
      continue
    }
    const nameTok = a.children.VariableReference?.[0] as IToken | undefined
    const exprNode = a.children.expression?.[0] as CstNode | undefined
    const hasColonEquals = Boolean(a.children.ColonEquals)
    if (!nameTok || !exprNode || !hasColonEquals) {
      hasInvalidAssignment = true
      continue
    }
    const name = nameTok.image.slice(1)
    if (!isValidVariableName(name)) {
      hasInvalidAssignment = true
      continue
    }
    assignments.push({
      name,
      nameOffset: nameTok.startOffset,
      originalText: text.slice(aRange.start, aRange.end + 1),
    })
  }
  return { assignments, hasInvalidAssignment, scopeEnd }
}

// A declaration belongs to its enclosing query, not to a sibling statement
// or a SELECT outside the subquery that declares it.
const declareClauses = (text: string): DeclareClause[] => {
  const { cst } = parse(maskParserBlockComments(text))
  const clauses: DeclareClause[] = []
  const visit = (node: CstNode) => {
    for (const children of Object.values(node.children)) {
      for (const child of children) {
        if (isToken(child)) continue
        if (child.name === "declareClause") {
          const range = subtreeRange(node)
          if (range) clauses.push(readClause(text, child, range.end))
        }
        visit(child)
      }
    }
  }
  if (cst) visit(cst)
  return clauses
}

export const extractLeadingDeclare = (text: string): DeclareClause | null =>
  declareClauses(text)[0] ?? null

// Use tokens even when a statement contains syntax outside the editor's
// grammar. Only a parsed DECLARE can hide a name, from its assignment on.
export const findVariableReferences = (sql: string): Set<string> => {
  const names = new Set<string>()
  if (!sql.includes("@")) return names
  const { tokens } = tokenize(maskParserBlockComments(sql))
  const scopes = new Map<string, { start: number; end: number }[]>()
  if (tokens.some((token) => token.tokenType.name === "Declare")) {
    for (const { assignments, scopeEnd } of declareClauses(sql)) {
      for (const { name, nameOffset } of assignments) {
        const key = name.toLowerCase()
        const ranges = scopes.get(key) ?? []
        ranges.push({ start: nameOffset, end: scopeEnd })
        scopes.set(key, ranges)
      }
    }
  }
  for (const token of tokens) {
    if (token.tokenType.name !== "VariableReference") continue
    const name = token.image.slice(1).toLowerCase()
    const local = scopes
      .get(name)
      ?.some(
        ({ start, end }) =>
          start <= token.startOffset && token.startOffset <= end,
      )
    if (!local) names.add(name)
  }
  return names
}
