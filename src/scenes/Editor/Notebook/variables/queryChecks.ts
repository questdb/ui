import type {
  NotebookVariable,
  VariableOption,
} from "../../../../store/notebook"
import { findVariableReferences, variableReferences } from "./references"
import { isTimeVariableName } from "./timeRange"

// What keeps a variable from being declared. One that waits has a sound
// definition: a value picked, or a time range set, elsewhere completes it.
export type VariableProblem = { message: string; waits: boolean }

type Context = {
  declaredAbove: string[]
  // Variables defined above, including those left without a value and so not
  // declared. Tells "has no value" apart from "is not defined above".
  definedAbove?: string[]
  hasTimeRange: boolean
}

const referencePrecheck = (
  references: Iterable<string>,
  { declaredAbove, definedAbove = [], hasTimeRange }: Context,
): VariableProblem | null => {
  const above = new Set(declaredAbove.map((name) => name.toLowerCase()))
  const defined = new Set(definedAbove.map((name) => name.toLowerCase()))
  for (const reference of references) {
    if (above.has(reference)) continue
    if (isTimeVariableName(reference)) {
      if (hasTimeRange) continue
      return { message: "Set a time range in the toolbar first.", waits: true }
    }
    return defined.has(reference)
      ? {
          message: `@${reference} has no value yet. Give it a value first.`,
          waits: true,
        }
      : {
          message: `@${reference} is not declared above this variable. Define it first, or move it up.`,
          waits: false,
        }
  }
  return null
}

export const queryPrecheck = (
  query: string,
  context: Context,
): string | null =>
  query.trim() === ""
    ? "Write the query that fetches the values."
    : (referencePrecheck(findVariableReferences(query), context)?.message ??
      null)

export const variablePrecheck = (
  variable: NotebookVariable,
  context: Context,
  references = variableReferences(variable),
): VariableProblem | null => referencePrecheck(references, context)

const SQL_LITERAL =
  /^(?:'(?:[^']|'')*'|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|true|false|null)$/i

export const isLiteralListSelection = (selected: VariableOption[]): boolean =>
  selected.every((option) => SQL_LITERAL.test(option.value.trim()))
