import { db } from "../../../../../store/db"
import type { Buffer } from "../../../../../store/buffers"
import type {
  NotebookVariable,
  NotebookViewState,
} from "../../../../../store/notebook"
import { referencedGlobals } from "../inlineGlobals"

export type GlobalReference = {
  name: string
  notebooks: string[]
}

export const otherNotebooks = async (
  currentBufferId?: number,
): Promise<(Buffer & { id: number; notebookViewState: NotebookViewState })[]> =>
  (await db.buffers.toArray()).flatMap((buffer) =>
    buffer.id !== undefined &&
    buffer.id !== currentBufferId &&
    buffer.notebookViewState
      ? [
          {
            ...buffer,
            id: buffer.id,
            notebookViewState: buffer.notebookViewState,
          },
        ]
      : [],
  )

/** The given globals other notebooks use, themselves or through another one. */
export const globalReferences = async (
  globals: NotebookVariable[],
  currentBufferId?: number,
): Promise<GlobalReference[]> => {
  if (globals.length === 0) return []
  const notebooksByName = new Map<string, string[]>()
  for (const { label, notebookViewState } of await otherNotebooks(
    currentBufferId,
  )) {
    for (const { name } of referencedGlobals(notebookViewState, globals)) {
      notebooksByName.set(name, [...(notebooksByName.get(name) ?? []), label])
    }
  }
  return globals.flatMap(({ name }) => {
    const notebooks = notebooksByName.get(name)
    return notebooks ? [{ name, notebooks }] : []
  })
}
