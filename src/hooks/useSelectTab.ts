import { useCallback } from "react"
import { useEditor } from "../providers/EditorProvider"
import { toastScriptRunning } from "../providers/EditorProvider/scriptRunningToast"
import { bufferStore } from "../store/buffers"

// What selecting a tab in the tab bar does, shared by the "View" of a notebook
// that became ready in the background. Read fresh stored data to reject
// deleted tabs and closed tabs without a visible preview.
export const useSelectTab = () => {
  const { getPreviewedBufferId, getTabsDisabled, setActiveBuffer } = useEditor()

  return useCallback(
    async (bufferId: number): Promise<void> => {
      const tab = await bufferStore.getById(bufferId)
      if (!tab) return
      const isStillPreviewed = () => getPreviewedBufferId?.() === bufferId
      const isTemporary = tab.archived === true && isStillPreviewed()
      if (tab.archived && !isTemporary) return
      if (getTabsDisabled()) {
        toastScriptRunning("Open the tab once it finishes.")
        return
      }
      const target =
        isTemporary || tab.isTemporary ? { ...tab, isTemporary } : tab
      await setActiveBuffer(target, {
        canActivate: () =>
          !getTabsDisabled() && (!isTemporary || isStillPreviewed()),
      })
    },
    [getPreviewedBufferId, getTabsDisabled, setActiveBuffer],
  )
}
