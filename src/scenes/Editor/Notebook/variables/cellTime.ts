import type {
  DeclareEntry,
  NotebookCell,
  NotebookSettings,
  NotebookVariable,
  TimeRange,
} from "../../../../store/notebook"
import {
  durationToHumanReadable,
  type DurationPreset,
} from "../../TimeRangePicker/utils"
import {
  appendDeclaration,
  shadowDeclaration,
  variableToDeclareEntry,
  type Declaration,
} from "./declareEntries"
import { variableInputs } from "./references"
import {
  isTimeVariableName,
  isValidTimeRange,
  sameTimeRange,
  TIME_VARIABLE_NAMES,
  timeRangeToDeclareEntries,
  type TimeShift,
  type TimeShiftUnit,
} from "./timeRange"
import { usesVariables } from "../declareUtils"
import { variablesMovedBy } from "./variableChanges"
import { definitionProblem, nameProblem } from "./variableDrafts"

export type CellTime = Pick<NotebookCell, "timeRange" | "timeShift">

const TIME_SHIFT_RE = /^([+-])([1-9]\d{0,3})([smhdwMy])$/

export const TIME_SHIFT_ERROR =
  "Start with - for the past or + for the future, then a whole number from 1 to 9999 and one of s, m, h, d, w, M, y."

export const parseTimeShift = (token: string): TimeShift | null => {
  const match = TIME_SHIFT_RE.exec(token)
  if (!match) return null
  const [, sign, amount, unit] = match
  return {
    amount: sign === "-" ? -Number(amount) : Number(amount),
    unit: unit as TimeShiftUnit,
  }
}

export const cellTimeEntries = (
  notebookRange: TimeRange | undefined,
  cell: CellTime,
): DeclareEntry[] => {
  const range = cell.timeRange ?? notebookRange
  if (!range) return []
  const shift = cell.timeShift ? parseTimeShift(cell.timeShift) : null
  return timeRangeToDeclareEntries(range, shift ?? undefined)
}

export const hasCellTime = (cell: CellTime): boolean =>
  cell.timeRange !== undefined || cell.timeShift !== undefined

const sameCellTime = (a: CellTime, b: CellTime): boolean =>
  sameTimeRange(a.timeRange, b.timeRange) && a.timeShift === b.timeShift

export const sameCellTimes = (
  before: NotebookCell[],
  after: NotebookCell[],
): boolean => {
  const previous = new Map(before.map((cell) => [cell.id, cell]))
  return after.every((cell) => {
    const was = previous.get(cell.id)
    return was === undefined || sameCellTime(was, cell)
  })
}

type Times = { settings: NotebookSettings; cells: readonly NotebookCell[] }

/**
 * Whether a change gives a statement of a cell another time range: the range of
 * the notebook, or the range or shift of the cell. The statement can also read
 * it through a variable.
 */
export const readsNewTime = (
  before: Times,
  after: Times,
  globals: readonly NotebookVariable[],
) => {
  const cellsBefore = new Map(before.cells.map((cell) => [cell.id, cell]))
  const cellsAfter = new Map(after.cells.map((cell) => [cell.id, cell]))
  const names = variablesMovedBy(
    TIME_VARIABLE_NAMES,
    [...globals, ...(after.settings.variables ?? [])],
    {
      includeQuery: !sameTimeRange(
        before.settings.timeRange,
        after.settings.timeRange,
      ),
    },
  )
  const entriesOf = ({ settings }: Times, cell: NotebookCell) =>
    JSON.stringify(cellTimeEntries(settings.timeRange, cell))
  return (cellId: string, sql: string): boolean => {
    const was = cellsBefore.get(cellId)
    const cell = cellsAfter.get(cellId)
    return (
      was !== undefined &&
      cell !== undefined &&
      entriesOf(before, was) !== entriesOf(after, cell) &&
      usesVariables(sql, names)
    )
  }
}

/** What a notebook declares for a cell that has no time of its own. */
export type NotebookDeclarations = {
  timeRange: TimeRange | undefined
  globals: NotebookVariable[]
  globalEntries: Declaration[]
  variables: NotebookVariable[]
  // Of the globals and the notebook's variables, in this order.
  entries: Declaration[]
}

const publicEntry = (
  entries: Declaration[],
  name: string,
): Declaration | undefined =>
  entries.findLast(
    (entry) => !entry.privateInput && entry.name.toLowerCase() === name,
  )

// Without a notebook range, the variables that read it are not declared. The
// range of the cell completes those that wait for nothing else, in the order
// and with the hiding of any other declaration. A query list keeps the values
// it has in the notebook, so one whose query reads the range is not completed.
const declareWithCellRange = (
  time: DeclareEntry[],
  { globals, globalEntries, variables, entries }: NotebookDeclarations,
): Declaration[] => {
  const declared: Declaration[] = [...time]
  const reservedNames = [...globals, ...variables].map(({ name }) => name)
  // The names that have no value until there is a range.
  const waiting = new Set(TIME_VARIABLE_NAMES.map((name) => name.toLowerCase()))
  const waits = (name: string) => waiting.has(name)

  const declareScope = (
    scope: NotebookVariable[],
    scopeEntries: Declaration[],
  ) => {
    for (const variable of scope) {
      const name = variable.name.toLowerCase()
      const entry = publicEntry(scopeEntries, name)
      if (isTimeVariableName(name)) {
        // From before the name was reserved: what reads it did not wait.
        if (entry) waiting.delete(name)
        continue
      }
      const { query, required } = variableInputs(variable)
      const inputs = [...required]
      const definition = variableToDeclareEntry(variable, {})
      const isCompleted =
        !entry &&
        definition !== null &&
        inputs.some(waits) &&
        ![...query].some(waits) &&
        inputs.every((input) => publicEntry(declared, input)) &&
        nameProblem(variable.name, []) === null &&
        definitionProblem(variable) === null
      // The definition comes first, because an entry can already read the
      // private copy of a global that a variable below it hides.
      if (definition && (entry || isCompleted)) {
        const isRefused =
          isCompleted ||
          entry?.isRefused ||
          inputs.some((input) => publicEntry(declared, input)?.isRefused)
        const sentTo = isRefused ? "named" : "all"
        appendDeclaration(declared, variable, {}, sentTo, reservedNames)
      } else if (entry) {
        declared.push(entry)
        shadowDeclaration(
          declared,
          variable.name,
          reservedNames,
          declared.length - 1,
        )
      } else shadowDeclaration(declared, variable.name, reservedNames)
      if (isCompleted) waiting.add(name)
      else waiting.delete(name)
    }
  }
  declareScope(globals, globalEntries)
  declareScope(variables, entries)
  return declared
}

/**
 * What the statements of a cell are sent: the one rule for a run, a check, a
 * download and what an agent is told, with the notebook open or closed.
 */
export const withCellTime = (
  notebook: NotebookDeclarations,
  cell: CellTime,
): Declaration[] => {
  const { timeRange, entries } = notebook
  const time = hasCellTime(cell) ? cellTimeEntries(timeRange, cell) : []
  // A shift without any range declares no time.
  if (time.length === 0) return entries
  return timeRange
    ? [...time, ...entries.filter((entry) => !isTimeVariableName(entry.name))]
    : declareWithCellRange(time, notebook)
}

export const describeCellTime = (
  cell: CellTime,
  presets: DurationPreset[],
): string | null => {
  const parts = [
    cell.timeRange
      ? durationToHumanReadable(
          cell.timeRange.from,
          cell.timeRange.to,
          presets,
          "utc",
        )
      : null,
    cell.timeShift ?? null,
  ].filter((part): part is string => part !== null)
  return parts.length > 0 ? parts.join(", ") : null
}

export const readCellTime = (
  raw: Record<string, unknown>,
  type: NotebookCell["type"],
): CellTime => {
  if (type === "markdown") return {}
  const out: CellTime = {}
  if (isValidTimeRange(raw.timeRange)) {
    out.timeRange = { from: raw.timeRange.from, to: raw.timeRange.to }
  }
  if (typeof raw.timeShift === "string" && parseTimeShift(raw.timeShift)) {
    out.timeShift = raw.timeShift
  }
  return out
}
