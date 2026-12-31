import React from "react"
import { AlertDialog, Button } from "../../../../../components"
import type { GlobalNameConflict } from "../globals/globalNameConflict"
import { ScopeChangeDialog } from "./ScopeChangeDialog"

type Props = {
  conflicts: GlobalNameConflict[]
  changed?: boolean
  onCancel: () => void
  onConfirm: () => void
}

export const OverrideLocalsDialog: React.FC<Props> = ({
  conflicts,
  changed,
  onCancel,
  onConfirm,
}) => (
  <ScopeChangeDialog
    title="Override local variables?"
    message={
      changed
        ? "Local variables changed in another notebook. Check the updated list before removing these definitions and their values."
        : "Other notebooks define these variables locally. Making them global removes the local definitions and their values."
    }
    affected={conflicts}
    dataHook="override-locals-dialog"
    onCancel={onCancel}
    actions={
      <AlertDialog.Action asChild>
        <Button
          variant="danger"
          onClick={onConfirm}
          data-hook="override-locals-confirm"
        >
          Override
        </Button>
      </AlertDialog.Action>
    }
  />
)
