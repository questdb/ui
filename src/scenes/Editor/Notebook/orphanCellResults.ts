import { db } from "../../../store/db"
import { getNotebookGlobals } from "../../../store/notebookGlobals"
import {
  bufferIdFromOptionsOwner,
  GLOBAL_OPTIONS_OWNER,
  isQueryListVariable,
} from "../../../store/notebookOptions"
import {
  listNotebookCellLayoutIds,
  removeNotebookCellLayouts,
} from "./notebookColumnLayoutStore"
import { isCellHeldByUndo } from "./undo/notebookUndoHistory"

// A deleted cell keeps its stored rows and column layout while the undo
// history can bring it back. The history lives in memory, so a page load
// starts without it: every notebook's stored rows and column layouts of cells
// that are neither in its saved document nor held by the history go. The
// documents and the rows are read and deleted in one transaction, so no
// notebook write lands between them.
export const deleteOrphanCellResults = async (): Promise<void> => {
  try {
    await db.transaction(
      "rw",
      db.buffers,
      db.notebook_globals,
      db.notebook_results,
      db.notebook_options,
      async () => {
        const cellIdsByNotebook = new Map<number, Set<string>>()
        const queryListNamesByNotebook = new Map<number, Set<string>>()
        await db.buffers.each((buffer) => {
          if (buffer.id === undefined || !buffer.notebookViewState) return
          cellIdsByNotebook.set(
            buffer.id,
            new Set(buffer.notebookViewState.cells.map((cell) => cell.id)),
          )
          queryListNamesByNotebook.set(
            buffer.id,
            new Set(
              (buffer.notebookViewState.settings?.variables ?? [])
                .filter(isQueryListVariable)
                .map((variable) => variable.name),
            ),
          )
        })
        const isOrphan = (bufferId: number, cellId: string) => {
          const cellIds = cellIdsByNotebook.get(bufferId)
          return (
            cellIds !== undefined &&
            !cellIds.has(cellId) &&
            !isCellHeldByUndo(bufferId, cellId)
          )
        }
        for (const bufferId of cellIdsByNotebook.keys()) {
          listNotebookCellLayoutIds(bufferId)
            .filter((cellId) => isOrphan(bufferId, cellId))
            .forEach((cellId) => removeNotebookCellLayouts(bufferId, cellId))
        }
        const snapshotKeys = await db.notebook_results
          .toCollection()
          .primaryKeys()
        await db.notebook_results.bulkDelete(
          snapshotKeys.filter(([bufferId, cellId]) =>
            isOrphan(bufferId, cellId),
          ),
        )
        const globals = await getNotebookGlobals()
        const globalQueryListNames = new Set(
          (globals?.variables ?? [])
            .filter(isQueryListVariable)
            .map((variable) => variable.name),
        )
        const optionKeys = await db.notebook_options
          .toCollection()
          .primaryKeys()
        await db.notebook_options.bulkDelete(
          optionKeys.filter(([owner, name]) => {
            if (owner === GLOBAL_OPTIONS_OWNER)
              return !globalQueryListNames.has(name)
            const bufferId = bufferIdFromOptionsOwner(owner)
            if (bufferId === null) return true
            const declared = queryListNamesByNotebook.get(bufferId)
            return declared === undefined || !declared.has(name)
          }),
        )
      },
    )
  } catch (error) {
    console.warn("Failed to delete the stored results of deleted cells", error)
  }
}
