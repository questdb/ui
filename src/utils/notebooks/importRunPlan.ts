import type {
  NotebookCell,
  NotebookVariable,
  NotebookViewState,
} from "../../store/notebook"
import type { ValidateQueryResult } from "../questdb/types"
import {
  checkStatementsForAutoRun,
  classifyStatements,
  type ClassifiedStatement,
} from "../tools/permissions"

// Which cells of an imported notebook get a first run, and which are held.
//
// An export carries each cell's run marker but never its rows, so without a
// run an imported grid cell shows its editor only, while the charts beside
// it already poll. The rule: a cell that was showing a result is run again
// when it is read-only (DQL, or a statement validate rejects as invalid,
// which the run reports without executing), the first time the user opens
// its notebook (importRunRequests); a cell with DDL/DML is left as imported,
// and the user is told. A cell that could not be checked at all (the
// validate request failed or was not answered in time) is held too, as the
// agent auto-run gate holds it, and the user is told why.

export type ImportRunPlan = {
  run: string[]
  // Classified as containing DDL/DML.
  held: string[]
  // Not classified: the validate request failed or was not answered in time.
  unchecked: string[]
}

// The import checks all its cells at once, but sends at most this many
// validate requests at a time, so a large import neither floods the server
// nor holds every connection the browser keeps to it. Each request is
// aborted when the server has not answered it this long after it was sent:
// its cell counts as not checked, so the import's note always comes.
export const IMPORT_CHECK_MAX_IN_FLIGHT = 4
export const IMPORT_CHECK_TIMEOUT_MS = 10_000

type Validate = (sql: string) => Promise<ValidateQueryResult>

// The validate function the import checks a notebook's cells with, given the
// notebook's variables. The signal aborts the request at its deadline.
export type ImportValidateFor = (
  variables: NotebookVariable[] | undefined,
) => (sql: string, signal?: AbortSignal) => Promise<ValidateQueryResult>

// One import's validate requests: at most IMPORT_CHECK_MAX_IN_FLIGHT in
// flight across all its notebooks, each with its own deadline from when it
// is sent. Returns the bounded form of a notebook's validate function.
const createImportCheckQueue = () => {
  let inFlight = 0
  const waiting: Array<() => void> = []
  const acquire = () =>
    new Promise<void>((resolve) => {
      if (inFlight < IMPORT_CHECK_MAX_IN_FLIGHT) {
        inFlight++
        resolve()
      } else {
        waiting.push(resolve)
      }
    })
  // A finished request hands its slot to the next waiting one.
  const release = () => {
    const next = waiting.shift()
    if (next) next()
    else inFlight--
  }
  return (
      validate: (
        sql: string,
        signal: AbortSignal,
      ) => Promise<ValidateQueryResult>,
    ): Validate =>
    async (sql) => {
      await acquire()
      const controller = new AbortController()
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined
      // Rejects even when the request ignores the abort.
      const deadline = new Promise<never>((_, reject) => {
        deadlineTimer = setTimeout(() => {
          const reason = new Error(
            `The server did not answer within ${IMPORT_CHECK_TIMEOUT_MS / 1000} s`,
          )
          controller.abort(reason)
          reject(reason)
        }, IMPORT_CHECK_TIMEOUT_MS)
      })
      try {
        return await Promise.race([validate(sql, controller.signal), deadline])
      } finally {
        clearTimeout(deadlineTimer)
        release()
      }
    }
}

// Read before sanitising: the sanitiser drops the run marker on purpose.
// Chart cells are excluded here because the refresh engine starts them on
// its own, with its own write backstop.
export const cellsShowingResults = (rawCells: unknown): string[] => {
  if (!Array.isArray(rawCells)) return []
  return rawCells.flatMap((raw) => {
    if (typeof raw !== "object" || raw === null) return []
    const cell = raw as Record<string, unknown>
    if (typeof cell.id !== "string") return []
    if (cell.type === "markdown" || cell.mode === "draw") return []
    const status = cell.lastRunStatus
    return typeof status === "string" && status !== "none" ? [cell.id] : []
  })
}

const checkCell = async (
  sql: string,
  validate: Validate,
): Promise<keyof ImportRunPlan> => {
  let statements: ClassifiedStatement[]
  try {
    statements = await classifyStatements(sql, validate)
  } catch {
    return "unchecked"
  }
  return checkStatementsForAutoRun(statements).action === "run" ? "run" : "held"
}

// Checks the candidate cells all at once; `validate` bounds the requests.
// The plan lists the cells in the notebook's order.
export const planImportRuns = async (
  cells: NotebookCell[],
  candidateIds: string[],
  validate: Validate,
): Promise<ImportRunPlan> => {
  const wanted = new Set(candidateIds)
  const checked = await Promise.all(
    cells
      .filter((cell) => wanted.has(cell.id) && cell.value.trim() !== "")
      .map(async (cell) => ({
        cellId: cell.id,
        outcome: await checkCell(cell.value, validate),
      })),
  )
  const plan: ImportRunPlan = { run: [], held: [], unchecked: [] }
  for (const { cellId, outcome } of checked) plan[outcome].push(cellId)
  return plan
}

// A notebook tab the import added, open (not closed), with the cells that
// were showing a result in the export.
export type ImportedNotebook = {
  bufferId: number
  view: NotebookViewState
  candidateIds: string[]
}

// The cells of one imported notebook to run once the user opens it.
export type ImportRunRequest = {
  bufferId: number
  cellIds: string[]
}

export type ImportedNotebooksPlan = {
  requests: ImportRunRequest[]
  held: number
  unchecked: number
}

// The import's check: plans every imported notebook at once, each with its
// own variables, through one bounded queue of validate requests. A notebook
// with no cell to run gets no request.
export const planImportedNotebookRuns = async (
  notebooks: ImportedNotebook[],
  validateFor: ImportValidateFor,
): Promise<ImportedNotebooksPlan> => {
  const bounded = createImportCheckQueue()
  const plans = await Promise.all(
    notebooks.map(({ view, candidateIds }) =>
      planImportRuns(
        view.cells,
        candidateIds,
        bounded(validateFor(view.settings?.variables)),
      ),
    ),
  )
  const plan: ImportedNotebooksPlan = { requests: [], held: 0, unchecked: 0 }
  notebooks.forEach(({ bufferId }, index) => {
    const { run, held, unchecked } = plans[index]
    plan.held += held.length
    plan.unchecked += unchecked.length
    if (run.length > 0) plan.requests.push({ bufferId, cellIds: run })
  })
  return plan
}

const cellCount = (count: number) => `${count} cell${count === 1 ? "" : "s"}`

const wasOrWere = (count: number) => (count === 1 ? "was" : "were")

export const heldCellsNote = (held: number): string =>
  `${cellCount(held)} containing DDL/DML ${wasOrWere(held)} not run automatically.`

export const uncheckedCellsNote = (unchecked: number): string =>
  `${cellCount(unchecked)} could not be checked for DDL/DML and ${wasOrWere(
    unchecked,
  )} not run automatically.`

// The import toast's note on cells that were not run, or "" when all ran.
export const importHoldNote = ({
  held,
  unchecked,
}: {
  held: number
  unchecked: number
}): string =>
  [
    held > 0 ? heldCellsNote(held) : "",
    unchecked > 0 ? uncheckedCellsNote(unchecked) : "",
  ]
    .filter(Boolean)
    .join(" ")

// The import toast's note on the cells that were showing a result: the ones
// that run when their notebook is opened, or, when the requests could not be
// stored, that they were not run; then the held ones. "" when there are none.
export const importRunNote = ({
  requests,
  requestsSaved,
  held,
  unchecked,
}: {
  requests: ImportRunRequest[]
  requestsSaved: boolean
  held: number
  unchecked: number
}): string => {
  const cells = requests.reduce((sum, { cellIds }) => sum + cellIds.length, 0)
  const notebooks = requests.length
  const runNote =
    cells === 0
      ? ""
      : requestsSaved
        ? `${cellCount(cells)} that ${wasOrWere(cells)} showing a result will run when you open ${
            cells === 1 ? "its" : "their"
          } ${notebooks === 1 ? "notebook" : "notebooks"}.`
        : `${cellCount(cells)} that ${wasOrWere(cells)} showing a result ${wasOrWere(
            cells,
          )} not run automatically.`
  return [runNote, importHoldNote({ held, unchecked })]
    .filter(Boolean)
    .join(" ")
}
