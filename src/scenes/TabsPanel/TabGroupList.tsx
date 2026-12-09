import React, { useMemo } from "react"
import { format, formatDistance } from "date-fns"
import { useEditor } from "../../providers"
import type { Buffer } from "../../store/buffers"
import { fetchUserLocale, getLocaleFromLanguage } from "../../utils"
import { TabRow } from "./TabRow"
import { BufferIcon } from "./bufferIcon"
import { getTabRowActions } from "./rowActions"
import { DeleteTabDialog } from "./DeleteTabDialog"
import { isOwnActivationKey } from "./keyboard"
import { useRowActions } from "./useRowActions"
import { noteUserOpenedNotebook } from "../Editor/Notebook/cellEditing/userOpenedNotebook"

type Props = {
  // Open tabs first, then closed ones (see buildTabGroups).
  rows: Buffer[]
}

export const TabGroupList = ({ rows }: Props) => {
  const { activeBuffer, setActiveBuffer, previewBuffer, tabsDisabled } =
    useEditor()
  const rowActions = useRowActions()
  const locale = useMemo(() => getLocaleFromLanguage(fetchUserLocale()), [])

  const activate = (buffer: Buffer) => {
    if (buffer.archived) return previewBuffer(buffer.id as number)
    noteUserOpenedNotebook(buffer.id as number)
    return setActiveBuffer(buffer)
  }

  const closedAgo = (buffer: Buffer) =>
    buffer.archived && buffer.archivedAt ? (
      <span title={format(buffer.archivedAt, "P pppp", { locale })}>
        {formatDistance(buffer.archivedAt, Date.now(), { locale })} ago
      </span>
    ) : undefined

  return (
    <div data-hook="tabs-panel-list">
      {rows.map((buffer) => (
        <div
          key={buffer.id}
          data-hook={
            buffer.archived ? "tabs-panel-closed-row" : "tabs-panel-open-row"
          }
        >
          <TabRow
            label={buffer.label}
            icon={<BufferIcon buffer={buffer} />}
            active={activeBuffer.id === buffer.id}
            disabled={tabsDisabled}
            dimmed={buffer.archived === true && !buffer.isTemporary}
            meta={closedAgo(buffer)}
            data-buffer-id={buffer.id}
            onClick={() => void activate(buffer)}
            onKeyDown={(event) => {
              if (isOwnActivationKey(event)) {
                event.preventDefault()
                void activate(buffer)
              }
            }}
            actions={getTabRowActions(buffer, rowActions)}
          />
        </div>
      ))}
      <DeleteTabDialog {...rowActions.deleteDialog} />
    </div>
  )
}
