import React from "react"
import { NotebookIcon } from "@phosphor-icons/react"
import {
  useNotebookTransfer,
  type NotebookTransferRequest,
} from "../../hooks/useNotebookTransfer"
import {
  EDITOR_BUSY_HINT,
  useEditorBusy,
  useEditorBusyState,
} from "../../hooks/useEditorBusy"
import {
  NotebookActionIcon,
  ResultToolbarAction,
  type ResultActionDensity,
} from "./ResultToolbarAction"

export const NotebookTransferActions: React.FC<{
  request?: NotebookTransferRequest
  chart: boolean
  density: ResultActionDensity
  retainedGrid?: boolean
  showMonitor: boolean
}> = ({ request, chart, density, retainedGrid, showMonitor }) => {
  const { transfer, busy } = useNotebookTransfer()
  // A transfer would switch tabs and abort the editor's work.
  const editorBusy = useEditorBusyState()
  const isEditorBusy = useEditorBusy()
  const label = showMonitor
    ? retainedGrid
      ? "Auto-refresh last successful query in a notebook"
      : "Auto-refresh in a notebook"
    : chart
      ? "Save chart to notebook"
      : retainedGrid
        ? "Add last successful query to notebook"
        : "Add query to notebook"
  const compactLabel = showMonitor
    ? retainedGrid
      ? "Auto-refresh last result"
      : "Auto-refresh"
    : chart
      ? "Save chart"
      : retainedGrid
        ? "Add last result"
        : "Add query"
  return (
    <ResultToolbarAction
      density={density}
      label={label}
      compactLabel={compactLabel}
      icon={
        <NotebookActionIcon>
          <NotebookIcon size={18} />
        </NotebookActionIcon>
      }
      disabled={!request}
      busy={busy}
      unavailable={editorBusy}
      description={editorBusy ? EDITOR_BUSY_HINT : undefined}
      data-hook={
        showMonitor ? "result-auto-refresh-notebook" : "result-add-notebook"
      }
      onClick={() => {
        if (!request || busy || isEditorBusy()) return
        void transfer({
          ...request,
          monitor: showMonitor,
          source: showMonitor ? "result_monitor" : request.source,
        })
      }}
    />
  )
}
