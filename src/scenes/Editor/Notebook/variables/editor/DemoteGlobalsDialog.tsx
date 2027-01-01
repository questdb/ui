import React from "react"
import { AlertDialog, Button } from "../../../../../components"
import type { GlobalReference } from "../globals/globalReferences"
import { ScopeChangeDialog } from "./ScopeChangeDialog"

export type DemotionChoice = "copy" | "drop"

type Props = {
  references: GlobalReference[]
  changed?: boolean
  onCancel: () => void
  onChoose: (choice: DemotionChoice) => void
}

export const DemoteGlobalsDialog: React.FC<Props> = ({
  references,
  changed,
  onCancel,
  onChoose,
}) => (
  <ScopeChangeDialog
    title="Other notebooks use these variables"
    // A rename takes the old name away as well.
    message={
      changed
        ? "Global variables or the notebooks using them changed. Check the updated list before copying these variables into those notebooks or removing the old names."
        : "The cells of these notebooks read the old names, and fail without them. Copy the variables into those notebooks under the old names, or remove the old names anyway."
    }
    affected={references}
    dataHook="demote-globals-dialog"
    onCancel={onCancel}
    actions={
      <>
        <AlertDialog.Action asChild>
          <Button
            variant="danger"
            onClick={() => onChoose("drop")}
            data-hook="demote-globals-drop"
          >
            Remove anyway
          </Button>
        </AlertDialog.Action>
        <AlertDialog.Action asChild>
          <Button
            variant="primary"
            onClick={() => onChoose("copy")}
            data-hook="demote-globals-copy"
          >
            Copy to those notebooks
          </Button>
        </AlertDialog.Action>
      </>
    }
  />
)
