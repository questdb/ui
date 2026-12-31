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
  endOffset: number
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
      endOffset: aRange.end,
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

// By text. Each refresh asks again, and a DECLARE takes a full parse.
const REFERENCES_CACHE_MAX = 500
const references = new Map<string, ReadonlySet<string>>()

// Use tokens even when a statement contains syntax outside the editor's
// grammar. Only a parsed DECLARE can hide a name, starting after its RHS.
export const findVariableReferenceTokens = (sql: string): IToken[] => {
  if (!sql.includes("@")) return []
  const { tokens } = tokenize(maskParserBlockComments(sql))
  const declarationOffsets = new Set<number>()
  const scopes = new Map<string, { start: number; end: number }[]>()
  if (tokens.some((token) => token.tokenType.name === "Declare")) {
    for (const { assignments, scopeEnd } of declareClauses(sql)) {
      for (const { name, nameOffset, endOffset } of assignments) {
        declarationOffsets.add(nameOffset)
        const key = name.toLowerCase()
        const ranges = scopes.get(key) ?? []
        ranges.push({ start: endOffset + 1, end: scopeEnd })
        scopes.set(key, ranges)
      }
    }
  }
  return tokens.filter((token) => {
    if (token.tokenType.name !== "VariableReference") return false
    if (declarationOffsets.has(token.startOffset)) return false
    const name = token.image.slice(1).toLowerCase()
    const local = scopes
      .get(name)
      ?.some(
        ({ start, end }) =>
          start <= token.startOffset && token.startOffset <= end,
      )
    return !local
  })
}

export const findVariableReferences = (sql: string): ReadonlySet<string> => {
  const known = references.get(sql)
  if (known) return known
  if (!sql.includes("@")) return new Set()
  const names = new Set(
    findVariableReferenceTokens(sql).map(({ image }) =>
      image.slice(1).toLowerCase(),
    ),
  )
  if (references.size >= REFERENCES_CACHE_MAX) references.clear()
  references.set(sql, names)
  return names
}
