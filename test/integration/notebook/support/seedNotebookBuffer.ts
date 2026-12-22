import { db } from "../../../../src/store/db"
import type { NotebookViewState } from "../../../../src/store/notebook"

export const seedNotebookBuffer = (
  id: number,
  notebookViewState: NotebookViewState,
) =>
  db.buffers.put({
    id,
    label: "Notebook",
    position: 0,
    value: "",
    notebookViewState,
  })
