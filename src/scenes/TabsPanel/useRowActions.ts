import { useRef, useState } from "react"
import { useEditor } from "../../providers"
import type { Buffer } from "../../store/buffers"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"
import { sortPinnedBuffers } from "../../utils/buffers/tabOrder"
import { acceptRowActionClick } from "../../utils/buffers/rowActionClickGuard"
import {
  focusAndReveal,
  focusNeighbourRow,
  getActionRow,
  getNeighbourRow,
} from "./keyboard"

type DeleteRequest = { buffer: Buffer; origin: Element }

// Close, Delete and Reopen of a Tabs panel row. The panel keeps keyboard
// focus: the neighbouring row takes it before the row goes away, and the
// editor is not focused when a tab is removed.
export const useRowActions = () => {
  const { buffers, closeBuffer, deleteBuffer, restoreBuffer, tabsDisabled } =
    useEditor()
  // Delete of an open tab waits for confirmation: the request outlives the
  // open state so the dialog keeps its title while it fades out.
  const [deleteRequest, setDeleteRequest] = useState<DeleteRequest | null>(null)
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)
  // The row when the user keeps the tab, its neighbour once it is deleted.
  const focusAfterDeleteDialog = useRef<HTMLElement | null>(null)

  // Gate on every open tab, not the rows shown: a filter that hides the other
  // tabs must not disable Close/Delete (same rule as closeBuffer).
  const canRemove = !tabsDisabled && sortPinnedBuffers(buffers).length > 1

  const acceptAction = () => !tabsDisabled && acceptRowActionClick()

  const close = async (buffer: Buffer, action: Element) => {
    if (!acceptAction()) return
    void trackEvent(ConsoleEvent.TAB_PANEL_CLOSE)
    focusNeighbourRow(action)
    await closeBuffer(buffer.id as number, { focus: false })
  }

  const deleteNow = async (buffer: Buffer) => {
    void trackEvent(ConsoleEvent.TAB_PANEL_DELETE)
    await deleteBuffer(buffer.id as number, { focus: false })
  }

  // A closed tab is already out of the tab bar and goes at once. An open tab
  // has no closed-tab entry to fall back on, so a slip from Close must not
  // erase it.
  const remove = async (buffer: Buffer, action: Element) => {
    if (!acceptAction()) return
    if (buffer.archived) {
      focusNeighbourRow(action)
      await deleteNow(buffer)
      return
    }
    focusAfterDeleteDialog.current = getActionRow(action)
    setDeleteRequest({ buffer, origin: action })
    setDeleteDialogOpen(true)
  }

  const confirmDelete = async () => {
    if (!deleteRequest || tabsDisabled) return
    focusAfterDeleteDialog.current = getNeighbourRow(deleteRequest.origin)
    await deleteNow(deleteRequest.buffer)
  }

  const focusAfterDeleteDialogCloses = () => {
    const target = focusAfterDeleteDialog.current
    focusAfterDeleteDialog.current = null
    if (target?.isConnected) focusAndReveal(target)
  }

  const reopen = async (buffer: Buffer, action: Element) => {
    if (!acceptAction()) return
    void trackEvent(ConsoleEvent.TAB_PANEL_RESTORE)
    focusNeighbourRow(action)
    await restoreBuffer(buffer.id as number, { focus: false })
  }

  return {
    canRemove,
    tabsDisabled,
    close,
    remove,
    reopen,
    // Props of the DeleteTabDialog that each row list renders.
    deleteDialog: {
      label: deleteRequest?.buffer.label ?? "",
      open: deleteDialogOpen,
      onConfirm: () => void confirmDelete(),
      onClose: () => setDeleteDialogOpen(false),
      onCloseAutoFocus: focusAfterDeleteDialogCloses,
    },
  }
}

export type RowActionHandlers = ReturnType<typeof useRowActions>
