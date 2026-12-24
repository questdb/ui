import {
  useNotebookCellsState,
  useNotebookSettings,
} from "../scenes/Editor/Notebook/NotebookProvider"

/** A test probe's view of the notebook: its cells state and its settings. */
export const useNotebookState = () => ({
  ...useNotebookCellsState(),
  settings: useNotebookSettings(),
})

export type NotebookState = ReturnType<typeof useNotebookState>
