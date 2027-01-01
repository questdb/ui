import isEqual from "lodash.isequal"
import type {
  ListVariable,
  NotebookSettings,
  NotebookVariable,
  VariableOption,
} from "../../store/notebook"
import { findVariable } from "../../scenes/Editor/Notebook/declareUtils"
import { normalizeVariable } from "../../scenes/Editor/Notebook/variables/normalizeVariables"
import { variablePrecheck } from "../../scenes/Editor/Notebook/variables/queryChecks"
import type { VariableScope } from "../../scenes/Editor/Notebook/variables/scope"
import {
  definitionProblem,
  nameProblem,
  sharedNameProblem,
  PROBLEM_MESSAGES,
  type DraftProblem,
} from "../../scenes/Editor/Notebook/variables/variableDrafts"
import { NotebookToolError } from "../notebooks/notebookToolError"
import { isRecord } from "../values"

// One entry of the `variables` array a tool writes, as its schema declares it.
// A null or omitted field keeps the saved variable's one, also in `source`. An
// empty label, description, label column or regex clears it.
export type VariableWrite = Record<string, unknown> & { name: string }

/** What the `variables` array of an apply tool asks for. */
export type VariableWrites = {
  /** The complete list to store. */
  variables: NotebookVariable[]
  /** Those whose value or source the call sets: only these are checked. */
  given: NotebookVariable[]
  /** Those that are new to the list: only their names can be in the way. */
  added: NotebookVariable[]
}

const invalid = (message: string) =>
  new NotebookToolError("validation", message)

const STORED_NAMES: Record<string, string> = {
  include_all: "includeAll",
  label_column: "labelColumn",
}

// The fields that a write sets, by the names they are stored under.
const sentFields = (raw: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(raw).flatMap(([key, value]) =>
      value == null ? [] : [[STORED_NAMES[key] ?? key, value]],
    ),
  )

// The path of the first value in `sent` that `stored` does not hold. A null or
// empty value asks for nothing, and a key `stored` lacks is not a wire field.
const lostPath = (sent: unknown, stored: unknown, path = ""): string | null => {
  if (sent == null || sent === "" || sent === stored) return null
  if (typeof sent !== "object" || typeof stored !== "object" || !stored)
    return path
  if (Array.isArray(sent) && sent.length !== (stored as unknown[]).length)
    return path
  for (const [key, value] of Object.entries(stored)) {
    const lost = lostPath(
      (sent as Record<string, unknown>)[key],
      value,
      path === "" ? key : `${path}.${key}`,
    )
    if (lost !== null) return lost
  }
  return null
}

// The fields of a list as they ask a Fixed variable or a Textbox for nothing.
const NO_LIST = {
  source: null,
  sort: "none",
  multi: false,
  include_all: false,
  all: { mode: "list", value: null },
  selected: [],
}

const LOST_FIELD_PROBLEMS: Record<string, string> = {
  value:
    "has both a value and selected; send the picks in selected, and value: null",
  "all.mode":
    'has all.mode "custom" without a value; send the custom value in all.value, or all: null to keep the saved one',
  "all.value":
    'has an all.value, which all.mode "list" does not use; send all.value: null, or all.mode "custom" to use it',
  selected:
    'has a selected it cannot store; send "all" only with include_all: true, else the picked options as [{"value", "label"}], or [] for none',
}

const missingPart = (kind: unknown, source: unknown): string => {
  if (kind !== "list")
    return "must have a string value: there is no current value to keep"
  if (!isRecord(source)) return "list variables need a source object"
  return source.type === "query"
    ? "query sources need a string query"
    : "custom sources need string entries"
}

const valueOf = (variable: NotebookVariable) =>
  variable.kind === "list" ? variable.selected : variable.value

const normalizeScalar = (
  saved: NotebookVariable | undefined,
): Exclude<NotebookVariable, ListVariable> | null => {
  const normalized =
    saved && saved.kind !== "list" ? normalizeVariable(saved) : null
  return normalized && normalized.kind !== "list" ? normalized : null
}

const partsToCheck = (
  variable: NotebookVariable,
  kept: NotebookVariable | null,
  keepsValue: boolean,
): NotebookVariable | null => {
  if (variable.kind !== "list") return keepsValue ? null : variable
  if (kept?.kind !== "list") return variable
  const isAll = variable.selected === "all"
  const keepsSource = isEqual(kept.source, variable.source)
  const keepsAll =
    isEqual(kept.all, variable.all) &&
    (variable.all.mode !== "custom" || !variable.includeAll || kept.includeAll)
  if (keepsSource && keepsAll && keepsValue) return null
  const isFromSource = isAll && variable.all.mode === "list"
  return {
    ...variable,
    ...(keepsSource && { source: { type: "custom", entries: "1" } }),
    ...(keepsAll && { all: { mode: "list" } }),
    ...(keepsValue && !isFromSource && { selected: [] }),
  }
}

// Why the list cannot be stored as it was sent. The normalizer also reads old
// notebooks, so it drops what a list cannot hold instead.
const listProblem = (
  write: VariableWrite,
  list: ListVariable,
  kept: ListVariable | null,
  keepsValue: boolean,
): string | null => {
  const keepsHidden = keepsValue && kept !== null && hidesValue(kept)
  if (!list.multi && keepsHidden && kept.multi)
    return 'cannot keep a hidden selection when multi is false; send a single option in selected, "all" with include_all: true, or [] for none'
  const visible: ListVariable = keepsHidden ? { ...list, selected: [] } : list
  const picks = visible.selected === "all" ? [] : visible.selected
  const keepsPicks = keepsValue && kept !== null && !kept.multi
  if (!visible.multi && picks.length > 1 && !keepsPicks)
    return "cannot have multiple picks when multi is false; send a single option in selected"
  const lost = lostPath(write, {
    // The wire shape hides picks that are not authored.
    ...storedVariableToWire({ ...visible, valueAuthored: true }),
    authored: write.authored,
    // A value sent without selected is stored as the pick.
    value: picks[0]?.value,
  })
  if (lost === null) return null
  return (
    LOST_FIELD_PROBLEMS[lost] ??
    `has ${lost}, which a list with a ${visible.source.type} source does not store; send it as null`
  )
}

// One entry, with the saved variable that it is about.
const readWrite = (
  write: VariableWrite,
  saved: NotebookVariable | undefined,
  at: string,
): { variable: NotebookVariable; isGiven: boolean } => {
  const kind = write.kind ?? saved?.kind ?? "expression"
  const listField = kind === "list" ? null : lostPath(write, NO_LIST)
  if (listField)
    throw invalid(
      `${at} has ${listField}, which only a list stores; send kind: "list" to make it one, or null for every field of a list.`,
    )
  if (
    kind === "expression" &&
    typeof write.label === "string" &&
    write.label !== ""
  )
    throw invalid(
      `${at} has label, which expression (Fixed) variables do not store; send label: null, or use kind: "text" or "list".`,
    )

  const kept = normalizeVariable(saved?.kind === kind ? saved : undefined)
  const keptScalar = kind !== "list" ? normalizeScalar(saved) : null
  const valueSource = kept ?? keptScalar
  const { authored, source, value, selected, ...fields } = sentFields(write)
  const isValueSent =
    value !== undefined || (kind === "list" && selected !== undefined)
  const merged: Record<string, unknown> = {
    ...kept,
    label: saved?.label,
    description: saved?.description,
    ...fields,
    kind,
    ...(keptScalar && { value: keptScalar.value }),
    // Each type reads only its own fields, so another type keeps nothing.
    ...(isRecord(source) && {
      source: {
        ...(kept?.kind === "list" && kept.source),
        ...sentFields(source),
      },
    }),
    // A client without `selected` can still set the value it reads as @name.
    ...(isValueSent &&
      (kind === "list"
        ? { selected: selected ?? [{ value, label: value }] }
        : { value })),
    // Decided below. A client must not show a hidden value by naming the field.
    valueAuthored: undefined,
  }
  const variable = normalizeVariable(merged)
  if (!variable) throw invalid(`${at} ${missingPart(kind, merged.source)}.`)

  // A hidden value reads as null. One that is sent is new, even when it is the
  // same: telling them apart would give the hidden one away.
  const keepsValue =
    valueSource !== null &&
    (!isValueSent ||
      (!hidesValue(valueSource) &&
        isEqual(valueOf(valueSource), valueOf(variable))))
  if (
    (keepsValue && valueSource.valueAuthored) ||
    (isValueSent && authored === true)
  )
    variable.valueAuthored = true

  if (variable.kind === "list") {
    const problem = listProblem(
      write,
      variable,
      kept?.kind === "list" ? kept : null,
      keepsValue,
    )
    if (problem) throw invalid(`${at} ${problem}.`)
  }
  const checked = partsToCheck(variable, kept, keepsValue)
  const problem =
    checked !== null
      ? definitionProblem(checked)
      : valueSource !== null &&
          !hidesValue(valueSource) &&
          valueSource.kind === "text" &&
          variable.kind === "expression"
        ? definitionProblem(variable)
        : null
  if (problem)
    throw invalid(
      problem === "invalidShape" || problem === "invalidAllShape"
        ? `Variable ${write.name} shape check failed. Each value must be a single expression with no embedded assignments, top-level commas, or DECLARE syntax. Use parentheses to group expressions if commas are needed.`
        : `Variable ${write.name}: ${PROBLEM_MESSAGES[problem]}`,
    )
  return { variable, isGiven: checked !== null }
}

// The dialog's texts for the first two tell an agent less.
const nameProblemMessage = (
  problem: DraftProblem,
  { name }: NotebookVariable,
  index: number,
  scope: VariableScope,
): string => {
  switch (problem) {
    case "emptyName":
    case "invalidName":
      return `variables[${index}].name "${name}" is not a valid QuestDB identifier. First char must be a letter, underscore, or non-ASCII Unicode char (U+0080..U+FFFF); remaining chars may also include digits. No leading '@'.`
    case "reservedName":
      return scope === "global"
        ? `variables[${index}].name "${name}" is reserved for the notebook time range (@timeFrom, @timeTo, @timeFilter). Set the notebook's time_range via apply_notebook_state instead.`
        : `variables[${index}].name "${name}" is reserved for the notebook time range (@timeFrom, @timeTo, @timeFilter). Set time_range instead.`
    default:
      return `Variable ${name}: ${PROBLEM_MESSAGES[problem]}`
  }
}

/**
 * Reads the complete `variables` array of either apply tool, the one place that
 * decides whether it can be stored. What the call leaves as it was saved is
 * taken back whatever it is. Throws a validation error that names the variable.
 * It is about the request, so it is the same with and without Read.
 */
export const readVariableWrites = (
  writes: readonly VariableWrite[],
  saved: readonly NotebookVariable[],
  {
    others = [],
    scope = "notebook",
  }: {
    // The variables of the other scope whose names a new one cannot have.
    others?: readonly NotebookVariable[]
    scope?: VariableScope
  } = {},
): VariableWrites => {
  const read = writes.map((write, index) =>
    readWrite(write, findVariable(saved, write.name), `variables[${index}]`),
  )
  const variables = read.map(({ variable }) => variable)
  const added: NotebookVariable[] = []
  for (const [index, variable] of variables.entries()) {
    const { name } = variable
    const isNew = !findVariable(saved, name)
    // A saved name can stay, whatever it is, but only once.
    const problem = findVariable(variables.slice(0, index), name)
      ? "duplicateName"
      : isNew && nameProblem(name, [])
    if (problem)
      throw invalid(nameProblemMessage(problem, variable, index, scope))
    if (!isNew) continue
    const clash = sharedNameProblem([variable], others)
    if (clash) throw invalid(clash)
    added.push(variable)
  }
  return {
    variables,
    given: read.flatMap(({ variable, isGiven }) => (isGiven ? [variable] : [])),
    added,
  }
}

/**
 * The variables that read a name nothing above them defines. That is wrong
 * whatever the values are, so it is known without them.
 */
export const undeclaredVariables = (
  { variables = [], timeRange }: NotebookSettings,
  globals: readonly NotebookVariable[] = [],
): { name: string; error: string }[] => {
  const definedAbove = globals.map(({ name }) => name)
  return variables.flatMap((variable) => {
    const problem = variablePrecheck(variable, {
      declaredAbove: [],
      definedAbove,
      hasTimeRange: timeRange !== undefined,
    })
    definedAbove.push(variable.name)
    return problem && !problem.waits
      ? [{ name: variable.name, error: problem.message }]
      : []
  })
}

/**
 * The same for an agent without Read. It is told of what it was shown or has
 * sent, so no answer says what a hidden value reads.
 */
export const undeclaredForAgent = (
  settings: NotebookSettings,
  given: readonly NotebookVariable[],
  globals?: readonly NotebookVariable[],
): { name: string; error: string }[] =>
  undeclaredVariables(
    {
      ...settings,
      variables: settings.variables?.map((variable) => {
        if (!hidesValue(variable)) return variable
        if (variable.kind === "list") return { ...variable, selected: [] }
        return given.some((item) => item.name === variable.name)
          ? variable
          : { ...variable, value: "" }
      }),
    },
    globals,
  )

const picksValues = (
  selected: "all" | VariableOption[],
): selected is VariableOption[] => selected !== "all" && selected.length > 0

// A value the user clicked or picked can come from query results, so only an
// authored one is shown as it is. A hidden one reads as null, which a write
// takes as "keep".
const hidesValue = (variable: NotebookVariable): boolean =>
  !variable.valueAuthored &&
  (variable.kind !== "list" || picksValues(variable.selected))

export type HiddenVariableValues = Record<string, string | VariableOption[]>

/** The hidden values by name. Requires Read. */
export const hiddenVariableValues = (
  variables: readonly NotebookVariable[],
): HiddenVariableValues =>
  Object.fromEntries(
    variables
      .filter(hidesValue)
      .map((variable) => [
        variable.name,
        variable.kind === "list"
          ? (variable.selected as VariableOption[])
          : variable.value,
      ]),
  )

// Read responses use the same field names and nullable shape accepted by tools,
// so a client can send them back unchanged.
export const storedVariableToWire = (variable: NotebookVariable) => ({
  name: variable.name,
  kind: variable.kind,
  label: variable.kind === "expression" ? null : (variable.label ?? null),
  description: variable.description ?? null,
  value:
    variable.kind === "list" || hidesValue(variable) ? null : variable.value,
  source:
    variable.kind !== "list"
      ? null
      : {
          type: variable.source.type,
          query:
            variable.source.type === "query" ? variable.source.query : null,
          label_column:
            variable.source.type === "query"
              ? (variable.source.labelColumn ?? null)
              : null,
          entries:
            variable.source.type === "custom" ? variable.source.entries : null,
          regex:
            variable.source.type === "query"
              ? (variable.source.regex ?? null)
              : null,
        },
  sort: variable.kind === "list" ? variable.sort : null,
  multi: variable.kind === "list" ? variable.multi : null,
  include_all: variable.kind === "list" ? variable.includeAll : null,
  all:
    variable.kind === "list"
      ? {
          mode: variable.all.mode,
          value: variable.all.mode === "custom" ? variable.all.value : null,
        }
      : null,
  selected:
    variable.kind === "list" && !hidesValue(variable)
      ? variable.selected
      : null,
  authored: variable.valueAuthored ?? null,
})

export type NotebookVariableWire = ReturnType<typeof storedVariableToWire>
