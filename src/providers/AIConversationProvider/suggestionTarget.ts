import type { Buffer } from "../../store/buffers"

// The tab an accepted AI suggestion is for: the one its chat is bound to.
export type SuggestionTab =
  // The tab on screen; while a script runs, the tab running it.
  | "active"
  // Another open tab.
  | "inactive"
  // A closed tab.
  | "archived"
  // A tab that no longer exists.
  | "deleted"
  // The chat is bound to no tab.
  | "none"

// How an accepted suggestion is applied.
export type SuggestionApply =
  // Replace the chat's query in the tab on screen.
  | "edit_active_tab"
  // Bring the chat's tab on screen, then replace its query.
  | "switch_then_edit"
  // Open the query in a new tab, in the background while a script runs.
  | "new_tab"
  // Nothing changes: a running script locks the tabs.
  | "wait_for_script"

export const suggestionTabOf = (
  bufferId: number | null | undefined,
  buffers: Buffer[],
  activeBufferId: Buffer["id"],
): SuggestionTab => {
  if (bufferId == null) return "none"
  const buffer = buffers.find((candidate) => candidate.id === bufferId)
  if (!buffer) return "deleted"
  if (buffer.archived) return "archived"
  return buffer.id === activeBufferId ? "active" : "inactive"
}

// A running script locks the tabs: a suggestion for an open tab would switch
// tabs or edit the running tab, so it waits until the script ends. One for no
// open tab still opens in a new tab, which stays in the background.
export const planSuggestionApply = (
  tab: SuggestionTab,
  tabsLocked: boolean,
): SuggestionApply => {
  switch (tab) {
    case "active":
      return tabsLocked ? "wait_for_script" : "edit_active_tab"
    case "inactive":
      return tabsLocked ? "wait_for_script" : "switch_then_edit"
    case "archived":
    case "deleted":
    case "none":
      return "new_tab"
  }
}
