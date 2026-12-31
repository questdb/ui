import isEqual from "lodash.isequal"
import type {
  CellInteractions,
  DeclareEntry,
  NotebookSettings,
} from "../../../../store/notebook"
import { findVariable } from "../declareUtils"
import { isTimeVariableName } from "../variables/timeRange"
import type { VariableSlot } from "./InteractionsEditor"

// Whether a click on the name sets a variable of the notebook, and not a name
// that the time range declares.
const ownsName = (settings: NotebookSettings | undefined, name: string) =>
  settings?.timeRange === undefined &&
  findVariable(settings?.variables, name) !== undefined

/**
 * Whether the click may not be saved because the time range declares its name.
 * One from before the names were reserved stays as it is, also when it sets
 * nothing now. Neither a new mapping nor a new variable may claim such a name,
 * and an edit may not take the variable from a click that works.
 */
export const isReservedClick = (
  click: NonNullable<CellInteractions["click"]>,
  saved?: CellInteractions,
  settings?: NotebookSettings,
  // The settings before the edit, when it changes them too.
  before = settings,
): boolean =>
  isTimeVariableName(click.variable) &&
  (click.variable !== saved?.click?.variable ||
    click.column !== saved.click.column ||
    (ownsName(before, click.variable) && !ownsName(settings, click.variable)))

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
