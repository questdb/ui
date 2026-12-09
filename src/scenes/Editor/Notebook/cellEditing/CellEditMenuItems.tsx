import React, { useEffect } from "react"
import {
  ClipboardTextIcon,
  CopyIcon,
  ScissorsIcon,
  SelectionBackgroundIcon,
} from "@phosphor-icons/react"
import { DropdownMenu } from "../../../../components"
import { Trash } from "../../../../components/icons"
import { cellsToPaste } from "./copiedCellsStore"
import {
  CELL_SHORTCUT_LABELS,
  isCellActionShortcut,
  unhandledCellShortcutOf,
} from "./cellShortcut"
import { useCellEditActions } from "./useCellEditActions"
import { useCanEditStructure } from "../NotebookProvider"

// The show flags come from cellToolbarMenuFlags, which also turns them off in
// an archived notebook's preview. The menu's keys follow useCanEditStructure.
type Props = {
  cellId: string
  showDuplicate: boolean
  showCopy: boolean
  showCut: boolean
  showPaste: boolean
  showDelete: boolean
  onClose: () => void
}

// The cell menu's onCloseAutoFocus. Paste, duplicate and undo can focus
// another cell before Radix's deferred trigger restore, which then would take
// focus back to this cell's ⋮ button. Keep that selection.
export const keepFocusInAnotherCell =
  (cellId: string) =>
  (event: Event): void => {
    const focusedCell = document.activeElement?.closest("[data-notebook-cell]")
    if (focusedCell && focusedCell.getAttribute("data-cell-id") !== cellId) {
      event.preventDefault()
    }
  }

// Rendered only while the cell menu is open. Focus then sits in the menu,
// outside the notebook, so the menu runs the shortcuts on its own cell.
// The document listener runs before the notebook's window listener, and
// preventDefault keeps that one out. Paste does what "Paste cell below"
// does: the open menu keeps focus, so no browser paste event brings the
// system clipboard's cells.
const useMenuShortcuts = (
  cellId: string,
  onClose: () => void,
  canEditStructure: boolean,
) => {
  const { pasteCells, runCellShortcut } = useCellEditActions()

  useEffect(() => {
    if (!canEditStructure) return
    const onKeyDown = (event: KeyboardEvent) => {
      const shortcut = unhandledCellShortcutOf(event)
      if (!shortcut) return
      if (shortcut === "paste") {
        const copiedCells = cellsToPaste()
        if (!copiedCells) return
        event.preventDefault()
        onClose()
        pasteCells(copiedCells, cellId, "shortcut")
        return
      }
      if (!isCellActionShortcut(shortcut)) return
      event.preventDefault()
      // Close first: a cut or delete unmounts the menu with its cell.
      onClose()
      runCellShortcut(shortcut, cellId)
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [cellId, onClose, pasteCells, runCellShortcut, canEditStructure])
}

export const CellEditMenuItems: React.FC<Props> = ({
  cellId,
  showDuplicate,
  showCopy,
  showCut,
  showPaste,
  showDelete,
  onClose,
}) => {
  const { copyCell, cutCell, duplicateCell, deleteCell, pasteCells } =
    useCellEditActions()
  const canEditStructure = useCanEditStructure()
  useMenuShortcuts(cellId, onClose, canEditStructure)

  return (
    <>
      {showDuplicate && (
        <DropdownMenu.Item
          onSelect={() => void duplicateCell(cellId, "menu")}
          icon={<SelectionBackgroundIcon size={16} />}
        >
          {`Duplicate (${CELL_SHORTCUT_LABELS.duplicate})`}
        </DropdownMenu.Item>
      )}
      {showCopy && (
        <DropdownMenu.Item
          onSelect={() => copyCell(cellId, "menu")}
          icon={<CopyIcon size={16} />}
        >
          {`Copy cell (${CELL_SHORTCUT_LABELS.copy})`}
        </DropdownMenu.Item>
      )}
      {showCut && (
        <DropdownMenu.Item
          onSelect={() => cutCell(cellId, "menu")}
          icon={<ScissorsIcon size={16} />}
        >
          {`Cut cell (${CELL_SHORTCUT_LABELS.cut})`}
        </DropdownMenu.Item>
      )}
      {showPaste && (
        <DropdownMenu.Item
          onSelect={() => {
            const payload = cellsToPaste()
            if (payload) pasteCells(payload, cellId, "menu")
          }}
          icon={<ClipboardTextIcon size={16} />}
        >
          {`Paste cell below (${CELL_SHORTCUT_LABELS.paste})`}
        </DropdownMenu.Item>
      )}
      {showDelete && (
        <DropdownMenu.Item
          tone="danger"
          onSelect={() => deleteCell(cellId, "menu")}
          icon={<Trash size={16} />}
        >
          {`Delete (${CELL_SHORTCUT_LABELS.delete})`}
        </DropdownMenu.Item>
      )}
    </>
  )
}
