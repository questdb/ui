import React from "react"
import styled from "styled-components"
import { AlertDialog, Button, ForwardRef, Overlay } from "../../components"

type Props = {
  label: string
  open: boolean
  onConfirm: () => void
  onClose: () => void
  // Replaces Radix's focus return: the row action that opened the dialog may
  // sit in a closed menu or in a deleted row.
  onCloseAutoFocus: () => void
}

const DialogHeader = styled.div`
  padding: 1.5rem 2rem;
  border-bottom: 1px solid ${({ theme }) => theme.color.interactionNeutral};
`

// Asks before Delete erases an open tab: unlike Close, it leaves no closed
// tab to reopen.
export const DeleteTabDialog = ({
  label,
  open,
  onConfirm,
  onClose,
  onCloseAutoFocus,
}: Props) => (
  <AlertDialog.Root
    open={open}
    onOpenChange={(isOpen) => {
      if (!isOpen) onClose()
    }}
  >
    <AlertDialog.Portal>
      <ForwardRef>
        <Overlay primitive={AlertDialog.Overlay} />
      </ForwardRef>
      <AlertDialog.Content
        maxwidth="44rem"
        data-hook="tabs-panel-delete-dialog"
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          onCloseAutoFocus()
        }}
      >
        <DialogHeader>
          <AlertDialog.Title>Delete &quot;{label}&quot;?</AlertDialog.Title>
        </DialogHeader>
        <AlertDialog.Description>
          This deletes the tab and its content instead of keeping it with the
          closed tabs. This operation is irreversible.
        </AlertDialog.Description>
        <AlertDialog.ActionButtons>
          <AlertDialog.Cancel asChild>
            <Button variant="secondary" data-hook="tabs-panel-delete-dismiss">
              Keep
            </Button>
          </AlertDialog.Cancel>
          <AlertDialog.Action asChild>
            <Button
              variant="danger"
              onClick={onConfirm}
              data-hook="tabs-panel-delete-confirm"
            >
              Delete tab
            </Button>
          </AlertDialog.Action>
        </AlertDialog.ActionButtons>
      </AlertDialog.Content>
    </AlertDialog.Portal>
  </AlertDialog.Root>
)
