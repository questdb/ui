// The Tabs panel lists closed tabs only with "Include closed tabs" ticked, so
// the hint names that option and Tab history, which always lists them.
const DELETE_CLOSED_TABS_HINT =
  "Delete closed tabs from Tab history or the Tabs panel (Include closed tabs) to free up space."

export const tabLimitReachedMessage = (maxTabs: number): string =>
  `Tab limit reached (${maxTabs}). ${DELETE_CLOSED_TABS_HINT}`

// Run all opens its notebook in a new tab, unless an earlier one is reused.
export const runAllTabLimitMessage = (maxTabs: number): string =>
  `Tab limit reached (${maxTabs}). Run all needs a free tab for its notebook. ${DELETE_CLOSED_TABS_HINT}`

export const importTabLimitMessage = ({
  importTabCount,
  existingTabCount,
  maxTabs,
}: {
  importTabCount: number
  existingTabCount: number
  maxTabs: number
}): string =>
  `Cannot import: importing ${importTabCount} tab${importTabCount === 1 ? "" : "s"} would exceed the ${maxTabs} tab limit (${existingTabCount} existing). ${DELETE_CLOSED_TABS_HINT}`
