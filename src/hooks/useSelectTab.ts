import { useCallback } from "react"
import { useEditor } from "../providers/EditorProvider"
import { toastScriptRunning } from "../providers/EditorProvider/scriptRunningToast"
import { bufferStore } from "../store/buffers"

// What selecting a tab in the tab bar does, shared by the "View" of a notebook
// that became ready in the background. The tab is read from storage: a View
// clicked after the tab was deleted or closed does nothing. While a script
// locks the tabs (the tab on screen is running it), the switch is refused
// with the script-running notice.
export const useSelectTab = () => {
  const { getTabsDisabled, setActiveBuffer } = useEditor()
  return useCallback(
    async (bufferId: number): Promise<void> => {
      const tab = await bufferStore.getById(bufferId)
      // A closed tab's preview (isTemporary) is in the tab bar.
      if (!tab || (tab.archived && !tab.isTemporary)) return
      if (getTabsDisabled()) {
        toastScriptRunning("Open the tab once it finishes.")
        return
      }
      await setActiveBuffer(tab, { canActivate: () => !getTabsDisabled() })
    },
    [getTabsDisabled, setActiveBuffer],
  )
}
