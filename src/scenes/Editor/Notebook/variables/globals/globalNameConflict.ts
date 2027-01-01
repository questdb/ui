import type { NotebookVariable } from "../../../../../store/notebook"
import { otherNotebooks } from "./globalReferences"

export type GlobalNameConflict = {
  name: string
  notebooks: string[]
  // Labels are for display only. A confirmation covers these exact locals.
  targets: { bufferId: number; variable: NotebookVariable }[]
}

export const conflictsIn = (
  names: string[],
  notebooks: Awaited<ReturnType<typeof otherNotebooks>>,
): GlobalNameConflict[] => {
  const conflicts = new Map<string, GlobalNameConflict>()
  for (const name of names)
    conflicts.set(name.toLowerCase(), { name, notebooks: [], targets: [] })
  for (const { id, label, notebookViewState } of notebooks) {
    for (const variable of notebookViewState.settings?.variables ?? []) {
      const conflict = conflicts.get(variable.name.toLowerCase())
      if (!conflict) continue
      conflict.notebooks.push(label)
      conflict.targets.push({ bufferId: id, variable })
    }
  }
  return [...conflicts.values()].filter(({ targets }) => targets.length > 0)
}

export const globalNameConflicts = async (
  globals: NotebookVariable[],
  currentBufferId?: number,
): Promise<GlobalNameConflict[]> =>
  globals.length === 0
    ? []
    : conflictsIn(
        globals.map(({ name }) => name),
        await otherNotebooks(currentBufferId),
      )

export const excludeConflictBuffer = (
  conflicts: GlobalNameConflict[],
  bufferId: number,
): GlobalNameConflict[] =>
  conflicts.flatMap((conflict) => {
    const notebooks: string[] = []
    const targets: GlobalNameConflict["targets"] = []
    conflict.targets.forEach((target, index) => {
      if (target.bufferId === bufferId) return
      notebooks.push(conflict.notebooks[index])
      targets.push(target)
    })
    return targets.length > 0 ? [{ ...conflict, notebooks, targets }] : []
  })

const quoteList = (labels: string[]): string => {
  const quoted = labels.map((label) => `"${label}"`)
  if (quoted.length === 1) return quoted[0]
  return `${quoted.slice(0, -1).join(", ")} and ${quoted[quoted.length - 1]}`
}

export const describeGlobalNameConflict = ({
  notebooks,
}: Pick<GlobalNameConflict, "name" | "notebooks">): string =>
  `This variable is already defined in ${
    notebooks.length === 1 ? "notebook" : "notebooks"
  } ${quoteList(notebooks)}.`
