import React, { useRef } from "react"
import styled, { css } from "styled-components"
import { DotsSixVerticalIcon } from "@phosphor-icons/react"
import { useEditor } from "../../providers"
import type { Buffer } from "../../store/buffers"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"
import { TabRow, type LeadingVisibility } from "./TabRow"
import { BufferIcon } from "./bufferIcon"
import { getTabRowActions } from "./rowActions"
import { DeleteTabDialog } from "./DeleteTabDialog"
import { useRowDrag, type RowDragState } from "./useRowDrag"
import { isOwnActivationKey } from "./keyboard"
import { useRowActions } from "./useRowActions"
import { displayedIndexDuringDrag } from "../../components/TabBar/tabLayout"
import { useOptimisticOrder } from "../../hooks/useOptimisticOrder"
import { eventBus } from "../../modules/EventBus"
import { EventType } from "../../modules/EventBus/types"
import { noteUserOpenedNotebook } from "../Editor/Notebook/cellEditing/userOpenedNotebook"

type Props = {
  buffers: Buffer[]
  reorderable: boolean
}

const DragHandle = styled.span`
  display: inline-flex;
  color: ${({ theme }) => theme.color.contentMuted};
  cursor: grab;
`

const RowSlot = styled.div<{ $sorting: boolean; $dragging: boolean }>`
  position: relative;

  ${({ $sorting, $dragging }) =>
    $sorting &&
    !$dragging &&
    css`
      transition: transform 120ms ease-in-out;
    `}

  ${({ $dragging, theme }) =>
    $dragging &&
    css`
      z-index: 2;
      background: ${theme.color.surfaceRaised};
      box-shadow: 0 6px 18px ${theme.color.shadowSoft};
    `}
`

const handleVisibilityFor = (
  drag: RowDragState | null,
  id: number,
): LeadingVisibility => {
  if (!drag) return "auto"
  return drag.id === id ? "visible" : "hidden"
}

const slotStyleFor = (
  drag: RowDragState | null,
  id: number,
  index: number,
): React.CSSProperties | undefined => {
  if (!drag) return undefined
  if (drag.id === id) return { transform: `translateY(${drag.offsetY}px)` }
  const shift =
    displayedIndexDuringDrag(index, drag.fromIndex, drag.toIndex) - index
  return { transform: `translateY(${shift * drag.rowHeight}px)` }
}

export const OpenTabList = ({ buffers, reorderable }: Props) => {
  const { activeBuffer, setActiveBuffer, reorderBuffer, tabsDisabled } =
    useEditor()
  const rowActions = useRowActions()
  const listRef = useRef<HTMLDivElement>(null)
  const { displayedItems: rows, applyMove } = useOptimisticOrder(
    buffers,
    (buffer) => buffer.id as number,
  )
  const { drag, startDrag, consumeDrop } = useRowDrag({
    listRef,
    rowsKey: buffers.map((buffer) => buffer.id).join(","),
    rowCount: rows.length,
    onReorder: (id, fromIndex, toIndex) => {
      if (tabsDisabled) return
      void trackEvent(ConsoleEvent.TAB_PANEL_REORDER)
      applyMove(fromIndex, toIndex)
      void reorderBuffer(id, toIndex).then(() =>
        eventBus.publish(EventType.TAB_REVEAL, String(id)),
      )
    },
  })

  const open = (buffer: Buffer) => {
    noteUserOpenedNotebook(buffer.id as number)
    void setActiveBuffer(buffer)
  }

  const activate = (buffer: Buffer) => {
    if (consumeDrop()) return
    open(buffer)
  }

  const moveByKeyboard = async (buffer: Buffer, delta: -1 | 1) => {
    const fromIndex = rows.findIndex((b) => b.id === buffer.id)
    const toIndex = fromIndex + delta
    if (toIndex < 0 || toIndex >= rows.length) return
    void trackEvent(ConsoleEvent.TAB_PANEL_REORDER)
    applyMove(fromIndex, toIndex)
    await reorderBuffer(buffer.id as number, toIndex)
  }

  return (
    <div ref={listRef} data-hook="tabs-panel-open-list">
      {rows.map((buffer, index) => (
        <RowSlot
          key={buffer.id}
          data-hook="tabs-panel-open-row"
          style={slotStyleFor(drag, buffer.id as number, index)}
          $sorting={drag !== null}
          $dragging={drag?.id === buffer.id}
        >
          <TabRow
            label={buffer.label}
            icon={<BufferIcon buffer={buffer} />}
            data-buffer-id={buffer.id}
            active={activeBuffer.id === buffer.id}
            disabled={tabsDisabled}
            dimmed={false}
            onPointerDown={(event) => {
              const onButton = (event.target as Element).closest("button")
              if (reorderable && !onButton) {
                startDrag(buffer.id as number, index, event)
              }
            }}
            onClick={() => activate(buffer)}
            onKeyDown={(event) => {
              if (isOwnActivationKey(event)) {
                event.preventDefault()
                open(buffer)
              }
              if (reorderable && event.altKey && event.key === "ArrowUp") {
                event.preventDefault()
                void moveByKeyboard(buffer, -1)
              }
              if (reorderable && event.altKey && event.key === "ArrowDown") {
                event.preventDefault()
                void moveByKeyboard(buffer, 1)
              }
            }}
            leading={
              reorderable && (
                <DragHandle
                  data-hook="tabs-panel-open-drag-handle"
                  title="Drag to reorder tabs"
                >
                  <DotsSixVerticalIcon size={14} weight="bold" />
                </DragHandle>
              )
            }
            leadingVisibility={handleVisibilityFor(drag, buffer.id as number)}
            actions={getTabRowActions(buffer, rowActions)}
          />
        </RowSlot>
      ))}
      <DeleteTabDialog {...rowActions.deleteDialog} />
    </div>
  )
}
