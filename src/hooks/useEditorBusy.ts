import { useCallback } from "react"
import { useSelector, useStore } from "react-redux"
import { useEditor } from "../providers/EditorProvider"
import { selectors } from "../store"
import { RunningType } from "../store/Query/types"
import type { StoreShape } from "../store/types"

// The reason shown on a control that is unavailable while the editor is busy.
export const EDITOR_BUSY_HINT = "Available when the running query finishes"

// Whether the SQL editor holds work that switching away from it would abort:
// a script (it owns the tabs) or a single query, refresh or explain in flight.
// Activating a notebook unmounts the editor, and its unmount cleanup aborts the
// statement in flight. The getter reads live state, not the last render, so
// async flows can check it right before they switch tabs, seconds after the
// user's click, even if the component that started them has unmounted.
export const useEditorBusy = (): (() => boolean) => {
  const { getTabsDisabled } = useEditor()
  const store = useStore<StoreShape>()
  return useCallback(
    () =>
      getTabsDisabled() ||
      selectors.query.getRunning(store.getState()) !== RunningType.NONE,
    [getTabsDisabled, store],
  )
}

// The same check as rendered: re-renders when a script takes or releases the
// tabs, or a query, refresh or explain starts or ends. Controls that would
// switch tabs are disabled with it; their clicks still check useEditorBusy,
// as the work may have started before this render.
export const useEditorBusyState = (): boolean => {
  const { tabsDisabled } = useEditor()
  const running = useSelector(selectors.query.getRunning)
  return tabsDisabled || running !== RunningType.NONE
}
