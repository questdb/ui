import React from "react"
import styled from "styled-components"
import { toast } from "../../../../components/Toast"
import { TextButton } from "../../../../components"
import {
  peekUndoEntry,
  subscribeUndoHistory,
} from "../undo/notebookUndoHistory"

type ToastId = ReturnType<typeof toast.success>

const Content = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1.2rem;
`

const UndoButton = styled(TextButton)`
  flex-shrink: 0;
  white-space: nowrap;
`

// One undo toast per notebook, for the change just recorded, and only while
// that change is the newest on the history: a later change, its undo from
// another entry or a cleared history (an agent edit) takes the toast away.
// A refused undo, e.g. behind a settings drawer, leaves the history as it
// is, so the toast stays for when the step can run. A closing notebook takes
// it away too, as its undo would act on an unmounted notebook.
const toastByNotebook = new Map<
  number,
  { toastId: ToastId; stopWatchingHistory: () => void }
>()

export const dismissUndoToast = (bufferId: number): void => {
  const shown = toastByNotebook.get(bufferId)
  if (shown === undefined) return
  toastByNotebook.delete(bufferId)
  shown.stopWatchingHistory()
  toast.dismiss(shown.toastId)
}

export const showUndoToast = (
  bufferId: number,
  message: string,
  onUndo: () => void,
): void => {
  dismissUndoToast(bufferId)
  const change = peekUndoEntry(bufferId)
  // A click as the toast slides out must not undo a later change.
  const handleUndo = () => {
    if (peekUndoEntry(bufferId) === change) onUndo()
  }
  const toastId = toast.success(
    <Content>
      <span>{message}</span>
      <UndoButton onClick={handleUndo}>Undo</UndoButton>
    </Content>,
    { closeOnClick: false },
  )
  toastByNotebook.set(bufferId, {
    toastId,
    stopWatchingHistory: subscribeUndoHistory(bufferId, () => {
      if (peekUndoEntry(bufferId) !== change) dismissUndoToast(bufferId)
    }),
  })
}
