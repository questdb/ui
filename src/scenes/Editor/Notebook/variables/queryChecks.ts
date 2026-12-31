import type {
  NotebookVariable,
  VariableOption,
} from "../../../../store/notebook"
import { findVariableReferences, variableReferences } from "./references"
import { isTimeVariableName, TIME_RANGE_REQUIRED } from "./timeRange"

// What keeps a variable from being declared. One that waits has a sound
// definition: a value picked, or a time range set, elsewhere completes it.
export type VariableProblem = { message: string; waits: boolean }

export const failure = (message: string): VariableProblem => ({
  message,
  waits: false,
})

type Context = {
  declaredAbove: string[]
  // Variables defined above, including those left without a value and so not
  // declared. Tells "has no value" apart from "is not defined above".
  definedAbove?: string[]
  hasTimeRange: boolean
}

// A name that nothing defines is an error whatever the other names wait for, so
// it goes first.
const referencePrecheck = (
  references: Iterable<string>,
  { declaredAbove, definedAbove = [], hasTimeRange }: Context,
): VariableProblem | null => {
  const above = new Set(declaredAbove.map((name) => name.toLowerCase()))
  const defined = new Set(definedAbove.map((name) => name.toLowerCase()))
  let waiting: VariableProblem | null = null
  for (const reference of references) {
    if (above.has(reference)) continue
    if (isTimeVariableName(reference)) {
      if (!hasTimeRange)
        waiting ??= {
          message: TIME_RANGE_REQUIRED,
          waits: true,
        }
    } else if (defined.has(reference))
      waiting ??= {
        message: `@${reference} has no value yet. Give it a value first.`,
        waits: true,
      }
    else
      return {
        message: `@${reference} is not declared above this variable. Define it first, or move it up.`,
        waits: false,
      }
  }
  return waiting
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
  references: ReadonlySet<string> = variableReferences(variable),
): VariableProblem | null => referencePrecheck(references, context)

// A FLOAT ends in f, a DECIMAL in m, and the bits of a GEOHASH start with ##.
// The server refuses a plus sign before a number, and skips no space around the
// literal but these four.
const SQL_LITERAL =
  /^[ \t\r\n]*(?:'(?:[^']|'')*'|-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?[fm]?|##[01]+|true|false|null)[ \t\r\n]*$/i

export const isLiteralListSelection = (selected: VariableOption[]): boolean =>
  selected.every((option) => SQL_LITERAL.test(option.value))
