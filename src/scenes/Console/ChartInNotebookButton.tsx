import React from "react"
import { ChartLineIcon } from "@phosphor-icons/react"
import { Tooltip } from "../../components"
import { Navigation } from "../../components/Sidebar/navigation"
import { SIDEBAR_ICON_SIZE } from "../../consts"
import {
  EDITOR_BUSY_HINT,
  useEditorBusy,
  useEditorBusyState,
} from "../../hooks/useEditorBusy"

const label = "Chart in notebook"

// The result sidebar's "Chart in notebook". Its own component, so that the
// console does not re-render on every editor change. While the editor is busy
// the chart would open in a new tab and abort the editor's work: the button
// waits, and says so in its tooltip, as the read-only Import button does.
export const ChartInNotebookButton = ({
  busy,
  onOpen,
}: {
  busy: boolean
  onOpen: () => void
}) => {
  const editorBusy = useEditorBusyState()
  const isEditorBusy = useEditorBusy()
  return (
    <Tooltip
      placement="right"
      content={editorBusy ? `${label}. ${EDITOR_BUSY_HINT}` : label}
    >
      <Navigation
        aria-label={label}
        data-hook="chart-panel-button"
        direction="left"
        disabled={busy}
        readOnly={editorBusy}
        aria-disabled={editorBusy || undefined}
        onClick={() => {
          if (isEditorBusy()) return
          onOpen()
        }}
        selected={false}
      >
        <ChartLineIcon size={SIDEBAR_ICON_SIZE} />
      </Navigation>
    </Tooltip>
  )
}
