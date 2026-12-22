import isEqual from "lodash.isequal"
import type { CellInteractions, DeclareEntry } from "../../../../store/notebook"
import type { VariableSlot } from "./InteractionsEditor"

type Draft = {
  interactions?: CellInteractions
  created: Partial<Record<VariableSlot, DeclareEntry>>
}

// A variable created in the drawer for a slot the interactions use.
const createsVariables = ({ interactions, created }: Draft): boolean =>
  created.click !== undefined && interactions?.click !== undefined

/**
 * The interactions a save stores: the saved ones, the same object, unless
 * the user changed them or created a variable for them.
 */
export const interactionsToSave = (
  saved: CellInteractions | undefined,
  draft: Draft,
): CellInteractions | undefined =>
  !createsVariables(draft) && isEqual(draft.interactions, saved)
    ? saved
    : draft.interactions
