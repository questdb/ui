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

/**
 * The globals that a notebook reads, itself or through another one. As in a
 * run, a name means the notebook's own variable first, except for the
 * definitions above that one. Each definition counts, also one that no cell
 * reads.
 */
export const referencedGlobals = (
  view: NotebookViewState,
  globals: NotebookVariable[],
): NotebookVariable[] => {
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
  // An exported row holds 0 for a value stored as undefined.
  const local = normalizeVariables(view.settings?.variables)
  for (const variable of local.reverse()) {
    wanted.delete(variable.name.toLowerCase())
    collect(variableReferences(variable))
  }
  return resolveBindings(wanted, globals, variableReferences).entries
}

// Import and Copy both move globals above the existing locals. A local can
// replace a global for cells, but not for definitions above that local.
export const localizeGlobals = (
  globals: NotebookVariable[],
  local: NotebookVariable[],
  notebookLabel?: string,
): NotebookVariable[] => {
  if (!globals.length || !local.length) return globals
  const localNames = new Set(local.map(({ name }) => name.toLowerCase()))
  const hidden = new Map<string, string>()
  const checkInputs = (variable: NotebookVariable) => {
    if (!hidden.size) return
    for (const input of variableReferences(variable)) {
      const name = hidden.get(input)
      if (name === undefined) continue
      const notebook = notebookLabel
        ? `notebook "${notebookLabel}"`
        : "the notebook"
      throw new Error(
        `@${variable.name} needs global @${name}, but ${notebook} also defines @${name}. Rename the notebook variable first.`,
      )
    }
  }
  const localized: NotebookVariable[] = []
  for (const variable of globals) {
    const key = variable.name.toLowerCase()
    if (localNames.has(key)) hidden.set(key, variable.name)
    else {
      checkInputs(variable)
      localized.push(variable)
    }
  }
  for (const variable of local) {
    checkInputs(variable)
    hidden.delete(variable.name.toLowerCase())
  }
  return localized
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
