import type { Transaction } from "dexie"
import { db } from "../../../../../store/db"
import { bufferStore, type Buffer } from "../../../../../store/buffers"
import { signalUserEdit } from "../../../../../utils/notebooks/notebookAIBridge"
import type {
  NotebookVariable,
  NotebookViewState,
} from "../../../../../store/notebook"
import { findVariable } from "../../declareUtils"
import { referencedGlobals } from "../inlineGlobals"
import { withNormalizedVariables } from "../normalizeVariables"

export type GlobalReference = {
  name: string
  notebooks: string[]
  // Labels are for display only. A confirmation covers this exact global in
  // these notebooks.
  variable: NotebookVariable
  bufferIds: number[]
}

export type OtherNotebook = Buffer & {
  id: number
  notebookViewState: NotebookViewState
}

export const otherNotebooks = async (
  currentBufferId?: number,
): Promise<OtherNotebook[]> =>
  (await db.buffers.toArray()).flatMap((buffer) =>
    buffer.id !== undefined &&
    buffer.id !== currentBufferId &&
    buffer.notebookViewState
      ? [
          {
            ...buffer,
            id: buffer.id,
            notebookViewState: withNormalizedVariables(
              buffer.notebookViewState,
            ),
          },
        ]
      : [],
  )

export const updateOtherNotebookVariables = async (
  transaction: Transaction,
  { id, notebookViewState }: OtherNotebook,
  variables: NotebookVariable[],
): Promise<void> => {
  await bufferStore.update(id, {
    notebookViewState: {
      ...notebookViewState,
      settings: { ...notebookViewState.settings, variables },
    },
  })
  // Copy and Override run in nested Dexie transactions. Invalidate agent
  // reads only when the enclosing Apply actually commits.
  transaction.idbtrans.addEventListener("complete", () => signalUserEdit(id))
}

export const referencesIn = (
  globals: NotebookVariable[],
  notebooks: OtherNotebook[],
  // Of their own variables, those that the same Apply takes away.
  removed: { name: string }[] = [],
): GlobalReference[] => {
  if (globals.length === 0) return []
  const byName = new Map<string, { notebooks: string[]; bufferIds: number[] }>()
  for (const { id, label, notebookViewState } of notebooks) {
    const { cells, settings } = notebookViewState
    const variables = settings?.variables?.filter(
      ({ name }) => !findVariable(removed, name),
    )
    const view = { cells, settings: { variables } }
    for (const { name } of referencedGlobals(view, globals)) {
      const entry = byName.get(name)
      if (entry) {
        entry.notebooks.push(label)
        entry.bufferIds.push(id)
      } else {
        byName.set(name, { notebooks: [label], bufferIds: [id] })
      }
    }
  }
  return globals.flatMap((variable) => {
    const entry = byName.get(variable.name)
    return entry
      ? [
          {
            name: variable.name,
            notebooks: entry.notebooks,
            variable,
            bufferIds: entry.bufferIds,
          },
        ]
      : []
  })
}

/** The given globals other notebooks use, themselves or through another one. */
export const globalReferences = async (
  globals: NotebookVariable[],
  currentBufferId?: number,
  // Of their own variables, those that the same Apply takes away.
  removed: { name: string }[] = [],
): Promise<GlobalReference[]> =>
  globals.length === 0
    ? []
    : referencesIn(globals, await otherNotebooks(currentBufferId), removed)
