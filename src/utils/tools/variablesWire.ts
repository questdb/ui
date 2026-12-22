import type { NotebookVariable, VariableOption } from "../../store/notebook"
import { findVariable } from "../../scenes/Editor/Notebook/declareUtils"
import { normalizeVariable } from "../../scenes/Editor/Notebook/variables/normalizeVariables"

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

const RENAMED_KEYS: Record<string, string> = {
  include_all: "includeAll",
  label_column: "labelColumn",
}

const renameKeys = (raw: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(raw).map(([key, value]) => [
      RENAMED_KEYS[key] ?? key,
      value,
    ]),
  )

// One entry of the `variables` array a tool writes. A null or omitted value,
// selection, kind or list setting keeps the saved variable's one.
export type VariableWrite = Record<string, unknown> & { name: string }

const KINDS = ["expression", "text", "list"]

const isNullable = (type: string, value: unknown) =>
  value == null || typeof value === type

const kindOf = (
  raw: Record<string, unknown>,
  saved: NotebookVariable | undefined,
): unknown => raw.kind ?? saved?.kind ?? "expression"

const sourceProblem = (source: unknown): string | null => {
  if (!isRecord(source)) return "list variables need a source object"
  if (source.type === "query" && typeof source.query !== "string") {
    return "query sources need a string query"
  }
  if (source.type === "custom" && typeof source.entries !== "string") {
    return "custom sources need string entries"
  }
  if (source.type !== "query" && source.type !== "custom") {
    return 'source.type must be "query" or "custom"'
  }
  return null
}

export const describeWireVariableError = (
  raw: unknown,
  savedVariables: readonly NotebookVariable[] = [],
): string | null => {
  if (!isRecord(raw)) return "must be an object"
  if (typeof raw.name !== "string") return "must have a string name"
  if (!isNullable("boolean", raw.authored)) {
    return "must have a boolean authored, or null"
  }
  const saved = findVariable(savedVariables, raw.name)
  const kind = kindOf(raw, saved)
  if (!KINDS.includes(kind as string)) {
    return `has unknown kind ${JSON.stringify(kind)}; use one of ${KINDS.join(", ")}`
  }
  if (!isNullable("string", raw.value)) {
    return "must have a string value to set, or null to keep the current value"
  }
  const keepsKind = saved?.kind === kind
  if (kind === "list") {
    // Any other string would be dropped, and the list saved as All.
    if (typeof raw.selected === "string" && raw.selected !== "all") {
      return `has selected ${JSON.stringify(raw.selected)}; send "all", or the picked options as [{"value", "label"}]`
    }
    return raw.source == null && keepsKind ? null : sourceProblem(raw.source)
  }
  return raw.value == null && !keepsKind
    ? "must have a string value: there is no current value to keep"
    : null
}

// Whether the write leaves the variable's value or selection as it is.
export const keepsVariableValue = (
  write: VariableWrite,
  saved: NotebookVariable | undefined,
): boolean =>
  saved !== undefined &&
  saved.kind === kindOf(write, saved) &&
  write.value == null &&
  write.selected == null

const writtenList = (
  write: Record<string, unknown>,
  saved: NotebookVariable | undefined,
): Record<string, unknown> => {
  const kept = saved?.kind === "list" ? saved : undefined
  const selected =
    write.selected ??
    // A client without `selected` can still set the value it reads as @name.
    (typeof write.value === "string"
      ? [{ value: write.value, label: write.value }]
      : kept?.selected)
  return {
    source: isRecord(write.source) ? renameKeys(write.source) : kept?.source,
    sort: write.sort ?? kept?.sort,
    multi: write.multi ?? kept?.multi,
    includeAll: write.includeAll ?? kept?.includeAll,
    all: write.all ?? kept?.all,
    selected,
  }
}

const resolveWrite = (
  write: VariableWrite,
  saved: NotebookVariable | undefined,
): NotebookVariable | null => {
  const raw = renameKeys(write)
  const kind = kindOf(raw, saved)
  const keeps = keepsVariableValue(write, saved)
  return normalizeVariable({
    name: write.name,
    kind,
    // An older client does not know these fields and leaves them out.
    label: raw.label === undefined ? saved?.label : raw.label,
    description:
      raw.description === undefined ? saved?.description : raw.description,
    ...(kind === "list"
      ? writtenList(raw, saved)
      : {
          value:
            raw.value ??
            (saved && saved.kind !== "list" && saved.kind === kind
              ? saved.value
              : undefined),
        }),
    valueAuthored: keeps ? saved?.valueAuthored : raw.authored === true,
  })
}

/**
 * The variables a complete `variables` array describes. A write matches the
 * saved variable of its name, ignoring case. One that keeps the value of a
 * variable that no longer exists is left out.
 */
export const resolveVariableWrites = (
  writes: readonly VariableWrite[],
  savedVariables: readonly NotebookVariable[],
): NotebookVariable[] =>
  writes.flatMap((write) => {
    const variable = resolveWrite(
      write,
      findVariable(savedVariables, write.name),
    )
    return variable ? [variable] : []
  })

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
  label: variable.label ?? null,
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
  ...(variable.valueAuthored && { authored: true as const }),
})

export type NotebookVariableWire = ReturnType<typeof storedVariableToWire>
