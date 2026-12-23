import type {
  NotebookVariable,
  NotebookViewState,
} from "../../../../store/notebook"
import { normalizeVariables } from "./normalizeVariables"
import {
  findVariableReferences,
  resolveBindings,
  variableReferences,
} from "./references"

export const referencedGlobals = (
  view: NotebookViewState,
  globals: NotebookVariable[],
): NotebookVariable[] => {
  // An exported row holds 0 for a value stored as undefined.
  const local = normalizeVariables(view.settings?.variables)
  const wanted = new Set<string>()
  const collect = (names: Iterable<string>) => {
    for (const name of names) wanted.add(name)
  }
  for (const cell of view.cells) {
    if (cell.type === "markdown") continue
    collect(findVariableReferences(cell.value))
    const target = cell.interactions?.click?.variable
    if (typeof target === "string") wanted.add(target.toLowerCase())
  }
  for (const variable of local) collect(variableReferences(variable))
  return resolveBindings(wanted, globals, variableReferences).entries
}

export type ExportedNotebookViewState = NotebookViewState & {
  settings?: NotebookViewState["settings"] & { globals?: NotebookVariable[] }
}

export const inlineReferencedGlobals = (
  view: NotebookViewState,
  globals: NotebookVariable[],
): ExportedNotebookViewState => {
  const inlined = referencedGlobals(view, globals)
  if (inlined.length === 0) return view
  return { ...view, settings: { ...view.settings, globals: inlined } }
}
