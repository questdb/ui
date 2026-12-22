import { describe, expect, it } from "vitest"
import {
  importTabLimitMessage,
  runAllTabLimitMessage,
  tabLimitReachedMessage,
} from "./tabLimit"

describe("tab limit messages", () => {
  // The Tabs panel lists closed tabs only with "Include closed tabs" ticked;
  // Tab history always lists them.
  it.each([
    {
      when: "a new tab would pass the limit",
      message: tabLimitReachedMessage(100),
      expected:
        "Tab limit reached (100). Delete closed tabs from Tab history or the Tabs panel (Include closed tabs) to free up space.",
    },
    {
      when: "a Run all needs a tab for its notebook",
      message: runAllTabLimitMessage(100),
      expected:
        "Tab limit reached (100). Run all needs a free tab for its notebook. Delete closed tabs from Tab history or the Tabs panel (Include closed tabs) to free up space.",
    },
    {
      when: "an import of one tab would pass the limit",
      message: importTabLimitMessage({
        importTabCount: 1,
        existingTabCount: 100,
        maxTabs: 100,
      }),
      expected:
        "Cannot import: importing 1 tab would exceed the 100 tab limit (100 existing). Delete closed tabs from Tab history or the Tabs panel (Include closed tabs) to free up space.",
    },
    {
      when: "an import of several tabs would pass the limit",
      message: importTabLimitMessage({
        importTabCount: 3,
        existingTabCount: 98,
        maxTabs: 100,
      }),
      expected:
        "Cannot import: importing 3 tabs would exceed the 100 tab limit (98 existing). Delete closed tabs from Tab history or the Tabs panel (Include closed tabs) to free up space.",
    },
  ])(
    "points at the views that show closed tabs when $when",
    ({ message, expected }) => {
      // Given the limit and the tabs involved (in the table)
      // When the message is built (in the table)
      // Then it names Tab history and the Tabs panel's closed-tab option
      expect(message).toBe(expected)
    },
  )
})
