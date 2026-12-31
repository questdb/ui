import type {
  DeclareEntry,
  ListVariable,
  NotebookVariable,
  VariableKind,
} from "../../../../store/notebook"
import {
  findVariable,
  isValidVariableName,
  validateVariableShape,
} from "../declareUtils"
import { sameVariableName } from "../variableName"
import { variableToDeclareEntry } from "./declareEntries"
import { compileRegex, parseCustomEntries } from "./listOptions"
import { normalizeVariable } from "./normalizeVariables"
import type { VariableScope } from "./scope"
import { isTimeVariableName } from "./timeRange"
import { withValueMark } from "./variableSelection"

export type VariableDraft = {
  key: string
  variable: NotebookVariable
  scope: VariableScope
  // The variable as it was when the dialog opened. A new one has none.
  saved?: NotebookVariable
}

let draftKeySequence = 0

export const newDraftKey = (): string => `v${++draftKeySequence}`

export const createListVariable = (name = ""): ListVariable => ({
  name,
  kind: "list",
  source: { type: "query", query: "" },
  sort: "none",
  multi: false,
  includeAll: true,
  all: { mode: "list" },
  selected: "all",
})

export const createVariable = (
  kind: VariableKind,
  name = "",
): NotebookVariable => {
  switch (kind) {
    case "expression":
      return { name, kind, value: "" }
    case "text":
      return { name, kind, value: "" }
    case "list":
      return createListVariable(name)
  }
}

export const draftsFromVariables = (
  variables: NotebookVariable[],
  scope: VariableScope,
): VariableDraft[] =>
  variables.map((variable) => ({
    key: newDraftKey(),
    variable,
    scope,
    saved: variable,
  }))

export const draftsInScope = (
  drafts: VariableDraft[],
  scope: VariableScope,
): VariableDraft[] => drafts.filter((draft) => draft.scope === scope)

export const orderDraftsByScope = (
  drafts: VariableDraft[],
): VariableDraft[] => [
  ...draftsInScope(drafts, "global"),
  ...draftsInScope(drafts, "notebook"),
]

export const SELECT_VALUE_MESSAGE = "Select at least one value."

export const isWaitingListSelection = (
  variable: NotebookVariable | undefined,
  error: string | undefined,
  waiting: readonly string[],
): boolean =>
  variable?.kind === "list" &&
  variable.selected !== "all" &&
  variable.selected.length === 0 &&
  error === SELECT_VALUE_MESSAGE &&
  waiting.includes(variable.name)

export const reloadGlobalDrafts = (
  drafts: VariableDraft[],
  baselineGlobals: readonly NotebookVariable[],
  baselineLocal: readonly NotebookVariable[],
  freshGlobals: NotebookVariable[],
): VariableDraft[] => {
  const freshDrafts = draftsFromVariables(freshGlobals, "global")
  const keptDrafts = drafts.flatMap((draft) => {
    const fromBaselineGlobals =
      draft.saved !== undefined && baselineGlobals.includes(draft.saved)
    if (fromBaselineGlobals) return []
    if (draft.scope === "notebook") return [draft]
    const fromBaselineLocal =
      draft.saved !== undefined && baselineLocal.includes(draft.saved)
    if (fromBaselineLocal) return [{ ...draft, scope: "notebook" as const }]
    const collides =
      draft.variable.name !== "" &&
      findVariable(freshGlobals, draft.variable.name) !== undefined
    return collides ? [{ ...draft, scope: "notebook" as const }] : [draft]
  })
  return [...freshDrafts, ...keptDrafts]
}

const removedCustomEntries = (
  saved: ListVariable | null,
  next: ListVariable,
): ReadonlySet<string> | null => {
  if (
    saved?.source.type !== "custom" ||
    next.source.type !== "custom" ||
    saved.source.entries === next.source.entries
  )
    return null
  const current = new Set(
    parseCustomEntries(next.source.entries).map((option) => option.value),
  )
  return new Set(
    parseCustomEntries(saved.source.entries)
      .map((option) => option.value)
      .filter((value) => !current.has(value)),
  )
}

export const withFormChange = (
  draft: VariableDraft,
  variable: NotebookVariable,
): VariableDraft => {
  if (variable.kind !== "list") return { ...draft, variable }
  const savedList = draft.saved?.kind === "list" ? draft.saved : null
  const saved = savedList ? savedList.selected : "all"
  const removed = removedCustomEntries(savedList, variable)
  const kept =
    saved === "all"
      ? []
      : removed
        ? saved.filter((option) => !removed.has(option.value))
        : saved
  const picks = kept.slice(0, variable.multi ? undefined : 1)
  const selected = saved === "all" && variable.includeAll ? saved : picks
  return { ...draft, variable: { ...variable, selected } }
}

/**
 * The variables that the drafts stand for, and the one place that decides which
 * values the user wrote. `saved` are those of both scopes that the dialog opened
 * with: one that was deleted and added again is no new one.
 */
export const variablesFromDrafts = (
  drafts: VariableDraft[],
  saved: NotebookVariable[],
): NotebookVariable[] =>
  drafts
    .filter(({ variable }) => variable.name !== "")
    .map((draft) =>
      withValueMark(
        draft.variable === draft.saved
          ? draft.variable
          : (normalizeVariable(draft.variable) ?? draft.variable),
        draft.saved ?? findVariable(saved, draft.variable.name),
      ),
    )

/**
 * The drafts with the values of an imported DECLARE block. A block has values
 * only, so a list and a variable of all notebooks stay as they are; `kept`
 * names those for which the block has another value. `current` is the block
 * that Copy writes for the drafts, whose values need no import.
 */
export const importDeclaredValues = (
  drafts: VariableDraft[],
  declared: DeclareEntry[],
  current: DeclareEntry[],
): { drafts: VariableDraft[]; kept: string[] } => {
  // The last assignment to a name is its value.
  const assignments = new Map(
    declared.map((entry) => [entry.name.toLowerCase(), entry]),
  )
  const kept: string[] = []
  let next = drafts
  for (const { name, value } of assignments.values()) {
    const held = current.findLast((entry) => sameVariableName(entry.name, name))
    if (held?.value === value) continue
    const draft = next.findLast((d) => sameVariableName(d.variable.name, name))
    if (!draft) {
      const variable: NotebookVariable = { name, kind: "expression", value }
      next = [...next, { key: newDraftKey(), variable, scope: "notebook" }]
      continue
    }
    const { variable } = draft
    if (variable.kind !== "list" && variable.value.trim() === value) continue
    if (variable.kind === "list" || draft.scope === "global") {
      kept.push(variable.name)
      continue
    }
    const updated: NotebookVariable = { ...variable, value }
    next = next.map((d) => (d === draft ? { ...d, variable: updated } : d))
  }
  return { drafts: next, kept }
}

export type DraftProblem =
  | "emptyName"
  | "invalidName"
  | "reservedName"
  | "duplicateName"
  | "emptyValue"
  | "emptyQuery"
  | "emptyValues"
  | "emptyAllValue"
  | "invalidRegex"
  | "invalidShape"
  | "invalidAllShape"

export const NAME_PROBLEMS: DraftProblem[] = [
  "emptyName",
  "invalidName",
  "reservedName",
  "duplicateName",
]

const INVALID_SHAPE_MESSAGE =
  "Value must be a single expression: put text in quotes, like 'New York', or wrap it in parentheses if it needs commas."

export const PROBLEM_MESSAGES: Record<DraftProblem, string> = {
  emptyName: "Give the variable a name.",
  invalidName:
    "Names start with a letter, underscore, or Unicode character; then letters, digits, underscores, or Unicode characters.",
  reservedName: "The time range uses this name. Rename the variable.",
  duplicateName: "This variable is already defined.",
  emptyValue: "Give the variable a value.",
  emptyQuery: "Write the query that fetches the values.",
  emptyValues: "Add at least one value.",
  emptyAllValue: 'Give "All" a value.',
  invalidRegex: "The regex does not compile.",
  invalidShape: INVALID_SHAPE_MESSAGE,
  invalidAllShape: INVALID_SHAPE_MESSAGE,
}

export const nameProblem = (
  name: string,
  others: readonly { name: string }[],
): DraftProblem | null => {
  if (name === "") return "emptyName"
  if (!isValidVariableName(name)) return "invalidName"
  if (findVariable(others, name)) return "duplicateName"
  return isTimeVariableName(name) ? "reservedName" : null
}

/** What an agent is told when a notebook variable takes the name of a shared one. */
export const sharedNameProblem = (
  locals: readonly { name: string }[],
  shared: readonly { name: string }[],
): string | undefined => {
  const names = new Set(shared.map(({ name }) => name.toLowerCase()))
  const clash = locals.find(({ name }) => names.has(name.toLowerCase()))
  return (
    clash &&
    `Variable ${clash.name}: ${PROBLEM_MESSAGES.duplicateName} Each name may only appear once across the notebook's variables and the globals, ignoring case.`
  )
}

export const definitionProblem = (
  variable: NotebookVariable,
): DraftProblem | null => {
  if (variable.kind === "expression" && variable.value.trim() === "")
    return "emptyValue"
  if (variable.kind === "list") {
    const { source, includeAll, all } = variable
    if (source.type === "custom") {
      const options = parseCustomEntries(source.entries)
      if (options.length === 0) return "emptyValues"
      if (
        options.some((option) =>
          validateVariableShape({ name: "x", value: option.value }),
        )
      )
        return "invalidShape"
    }
    if (source.type === "query") {
      if (source.query.trim() === "") return "emptyQuery"
      if (source.regex && !compileRegex(source.regex)) return "invalidRegex"
    }
    if (includeAll && all.mode === "custom") {
      if (all.value.trim() === "") return "emptyAllValue"
      if (validateVariableShape({ name: "x", value: all.value }))
        return "invalidAllShape"
    }
  }
  const entry = variableToDeclareEntry(variable, {})
  return entry && validateVariableShape({ ...entry, name: "x" })
    ? "invalidShape"
    : null
}

/**
 * What keeps a draft from being applied. The notebook can stay with a name in
 * `kept`, also when it is reserved or a shared variable has it, but only once.
 */
export const draftProblem = (
  drafts: VariableDraft[],
  index: number,
  kept: readonly NotebookVariable[] = [],
): DraftProblem | null => {
  const { variable, scope } = drafts[index]
  const isKept = scope === "notebook" && !!findVariable(kept, variable.name)
  const others = drafts
    .slice(0, index)
    .filter((draft) => !isKept || draft.scope === scope)
    .map((draft) => draft.variable)
  const problem = nameProblem(variable.name, others)
  return problem && !(isKept && problem === "reservedName")
    ? problem
    : definitionProblem(variable)
}
