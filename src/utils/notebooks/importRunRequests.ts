import { db } from "../../store/db"
import type { Buffer } from "../../store/buffers"
import type { NotebookCell } from "../../store/notebook"
import { hasRunMarker } from "../../scenes/Editor/Notebook/resultHydration/cellResultHydration"
import { getController, withBoundNotebookReadOnly } from "./notebookController"
import {
  importRunNote,
  planImportedNotebookRuns,
  type ImportedNotebook,
  type ImportRunRequest,
  type ImportValidateFor,
} from "./importRunPlan"

// An imported notebook's read-only cells that were showing a result run again
// the first time the user opens the notebook, not at import. Background runs
// at import would save results for notebooks the user has not opened, and the
// saved-results budget (MAX_PERSISTED_PASSIVE_NOTEBOOKS) would drop the
// results of the user's own notebooks to make room for them. Opened, the
// notebook runs its cells like any notebook the user runs.
//
// The tab import stores one request per notebook; the notebook's live open
// takes it, once. Requests survive a reload; a request whose tab is gone is
// dropped at the next import. Stored as `{ [bufferId]: cellId[] }`.
const STORAGE_KEY = "notebook.importRuns"

export type RunImportedCells = (
  bufferId: number,
  cellIds: string[],
) => Promise<void>

// Anything this build did not write reads as no request.
const readRequests = (): Map<number, string[]> => {
  const requests = new Map<number, string[]>()
  let stored: unknown
  try {
    stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null")
  } catch {
    return requests
  }
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) {
    return requests
  }
  for (const [key, value] of Object.entries(stored)) {
    const bufferId = Number(key)
    if (!Number.isSafeInteger(bufferId) || !Array.isArray(value)) continue
    const cellIds = value.filter(
      (cellId): cellId is string => typeof cellId === "string",
    )
    if (cellIds.length > 0) requests.set(bufferId, cellIds)
  }
  return requests
}

const writeRequests = (requests: Map<number, string[]>): boolean => {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify(Object.fromEntries(requests)),
    )
    return true
  } catch (error) {
    console.error("Could not store the imported notebooks' runs:", error)
    return false
  }
}

const takeRequest = (bufferId: number): string[] => {
  const requests = readRequests()
  const cellIds = requests.get(bufferId)
  if (!cellIds) return []
  requests.delete(bufferId)
  writeRequests(requests)
  return cellIds
}

// A requested cell runs while it is still the SQL grid cell that was showing
// a result: a cell deleted, made markdown or a chart, or already run (by an
// agent) meanwhile is left as it is.
const cellsAwaitingRun = (
  cells: NotebookCell[],
  cellIds: string[],
): string[] => {
  const byId = new Map(cells.map((cell) => [cell.id, cell]))
  return cellIds.filter((cellId) => {
    const cell = byId.get(cellId)
    return (
      cell !== undefined &&
      cell.type !== "markdown" &&
      cell.mode !== "draw" &&
      cell.value.trim() !== "" &&
      !hasRunMarker(cell)
    )
  })
}

const runRequestedCells = async (
  bufferId: number,
  cellIds: string[],
  run: RunImportedCells,
): Promise<void> => {
  let cells: NotebookCell[]
  try {
    cells = await withBoundNotebookReadOnly(bufferId, (view) =>
      Promise.resolve(view.cells),
    )
  } catch (error) {
    console.error("Could not read the imported notebook:", error)
    return
  }
  const awaiting = cellsAwaitingRun(cells, cellIds)
  if (awaiting.length > 0) await run(bufferId, awaiting)
}

// Called by the notebook's live open (never its closed-tab preview).
export const runImportRunRequest = async (
  bufferId: number,
  run: RunImportedCells,
): Promise<void> => {
  const cellIds = takeRequest(bufferId)
  if (cellIds.length > 0) await runRequestedCells(bufferId, cellIds, run)
}

// Stores the requests, dropping those of tabs that no longer exist. A
// notebook the user already opened (during the import's check) runs its
// cells now instead. Resolves false when the requests could not be stored.
const requestImportRuns = async (
  requests: ImportRunRequest[],
  run: RunImportedCells,
): Promise<boolean> => {
  let tabIds: Set<number>
  try {
    tabIds = new Set(await db.buffers.toCollection().primaryKeys())
  } catch (error) {
    console.error("Could not store the imported notebooks' runs:", error)
    return false
  }
  const stored = readRequests()
  for (const bufferId of stored.keys()) {
    if (!tabIds.has(bufferId)) stored.delete(bufferId)
  }
  const openNow: ImportRunRequest[] = []
  for (const request of requests) {
    if (getController(request.bufferId)) openNow.push(request)
    else stored.set(request.bufferId, request.cellIds)
  }
  const saved = writeRequests(stored)
  for (const { bufferId, cellIds } of openNow) {
    void runRequestedCells(bufferId, cellIds, run)
  }
  return saved
}

const importedNotebooks = (
  addedTabs: readonly Buffer[],
  candidatesOf: (tab: Buffer) => string[] | undefined,
): ImportedNotebook[] =>
  addedTabs.flatMap((tab) => {
    if (tab.id === undefined || tab.archived || !tab.notebookViewState)
      return []
    const candidateIds = candidatesOf(tab)
    return candidateIds
      ? [{ bufferId: tab.id, view: tab.notebookViewState, candidateIds }]
      : []
  })

// The tab import's step for the tabs it added, after it has confirmed the
// import: checks each open notebook's cells that were showing a result
// (`candidatesOf`, read from the export) with the server, requests the
// read-only ones to run on first open, and resolves the note on them for a
// toast of its own ("" when there are none). The check's requests are
// bounded and time out (planImportedNotebookRuns), so it always resolves.
export const requestImportedNotebookRuns = async (
  addedTabs: readonly Buffer[],
  {
    candidatesOf,
    validateFor,
    run,
  }: {
    candidatesOf: (tab: Buffer) => string[] | undefined
    validateFor: ImportValidateFor
    run: RunImportedCells
  },
): Promise<string> => {
  const plan = await planImportedNotebookRuns(
    importedNotebooks(addedTabs, candidatesOf),
    validateFor,
  )
  const requestsSaved =
    plan.requests.length === 0 || (await requestImportRuns(plan.requests, run))
  return importRunNote({ ...plan, requestsSaved })
}
