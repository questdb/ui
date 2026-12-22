import { useEffect, useState } from "react"
import { toast } from "../../components/Toast"
import { useNotebookTransfer } from "../../hooks/useNotebookTransfer"
import { useEditor } from "../../providers/EditorProvider"
import { MAX_NOTEBOOK_CELLS } from "../../store/notebook"
import {
  clearShareLinkParams,
  getQueriesFromText,
  readShareLinkParams,
} from "./Monaco/utils"

export const useSharedNotebookLink = (): boolean => {
  const { getActiveBuffer } = useEditor()
  const { transfer } = useNotebookTransfer()
  // The notebook path owns multi-statement links for this workspace mount.
  // Monaco may mount later, after the URL has been consumed.
  const [link] = useState(() => {
    const { query, executeQuery } = readShareLinkParams()
    if (!query) return null
    const statements = getQueriesFromText(query)
    return statements.length > 1
      ? { sql: query.trim(), statements, execute: Boolean(executeQuery) }
      : null
  })

  useEffect(() => {
    if (!link) return
    clearShareLinkParams()
    if (link.statements.length > MAX_NOTEBOOK_CELLS) {
      toast.error(
        link.execute
          ? `Cannot run more than ${MAX_NOTEBOOK_CELLS} queries`
          : `A notebook supports up to ${MAX_NOTEBOOK_CELLS} cells.`,
      )
      return
    }

    // The live tab, not the last render's: the transfer opens the notebook
    // only while this tab is still active.
    const sourceBuffer = getActiveBuffer()
    const sourceStatements = sourceBuffer.editorViewState
      ? getQueriesFromText(sourceBuffer.value)
      : []
    const matchesSource = sourceStatements.some(
      (sql, index) =>
        sql === link.statements[0] &&
        link.statements.every(
          (statement, offset) => sourceStatements[index + offset] === statement,
        ),
    )
    void transfer({
      queries: link.statements.map((sql) => ({ sql })),
      source: "shared_sql",
      sourceBufferId: matchesSource ? sourceBuffer.id : undefined,
      label: matchesSource ? undefined : "Shared Query – notebook",
      compare: true,
      runBatch: link.execute
        ? { sharedSql: link.sql, stopAfterFailure: false }
        : undefined,
    })
  }, [link])

  return link !== null
}
