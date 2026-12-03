import { describe, expect, it } from "vitest"
import { makeBuffer, type Buffer } from "../../store/buffers"
import {
  planSuggestionApply,
  suggestionTabOf,
  type SuggestionApply,
  type SuggestionTab,
} from "./suggestionTarget"

const tab = (id: number, archived = false): Buffer => ({
  ...makeBuffer({ label: `Tab ${id}`, value: "select 1", position: id }),
  id,
  archived,
})
const ACTIVE = tab(1)
const OTHER = tab(2)
const CLOSED = tab(3, true)
const BUFFERS = [ACTIVE, OTHER, CLOSED]

// Each tab a chat can be bound to, as acceptSuggestion finds it.
const BINDINGS: Record<SuggestionTab, number | undefined> = {
  active: ACTIVE.id,
  inactive: OTHER.id,
  archived: CLOSED.id,
  deleted: 99,
  none: undefined,
}

// Where an accepted suggestion goes. With the tabs free, as before: into the
// tab on screen, into the chat's other open tab after bringing it on screen,
// else into a new tab. While a script runs (settled.md): no tab switch and no
// edit of the running tab; a new tab opens in the background.
const PLANS: Record<
  SuggestionTab,
  { free: SuggestionApply; locked: SuggestionApply }
> = {
  active: { free: "edit_active_tab", locked: "wait_for_script" },
  inactive: { free: "switch_then_edit", locked: "wait_for_script" },
  archived: { free: "new_tab", locked: "new_tab" },
  deleted: { free: "new_tab", locked: "new_tab" },
  none: { free: "new_tab", locked: "new_tab" },
}

describe("suggestionTabOf", () => {
  it.each(Object.entries(BINDINGS) as Array<[SuggestionTab, number]>)(
    "finds a chat bound to %s",
    (expected, bufferId) => {
      // Given a chat bound to bufferId, with tab 1 on screen
      // When the tab of its suggestion is looked up
      const found = suggestionTabOf(bufferId, BUFFERS, ACTIVE.id)

      // Then it is the binding's kind
      expect(found).toBe(expected)
    },
  )
})

describe("planSuggestionApply", () => {
  it.each(Object.entries(PLANS) as Array<[SuggestionTab, typeof PLANS.none]>)(
    "sends a suggestion for the %s tab where the tab lock allows",
    (suggestionTab, { free, locked }) => {
      // Given a suggestion for that tab
      // When it is accepted with the tabs free, and while a script runs
      const plans = {
        free: planSuggestionApply(suggestionTab, false),
        locked: planSuggestionApply(suggestionTab, true),
      }

      // Then it goes where the user's decisions say
      expect(plans).toEqual({ free, locked })
    },
  )
})
