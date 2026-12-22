import { isPasteSink } from "./systemClipboard"

const NOTEBOOK_ROOT_SELECTOR = "[data-notebook-root]"

// A notebook the user opens from a tab list counts as one the user is in: its
// cell shortcuts act once it mounts. No other opening does (the agent's tab
// tools, a transfer or Run all, a dashboard opened after its check), nor one
// the user moved on from, with a pointer press outside a notebook, before the
// notebook mounted. Focus is not counted: the press on a tab that opens it
// focuses the tab after the opening.
let userOpenedBufferId: number | undefined
let listening = false

const forgetOnInteractionOutside = (event: Event) => {
  const target = event.target
  if (!(target instanceof Element) || isPasteSink(target)) return
  if (target.closest(NOTEBOOK_ROOT_SELECTOR) === null) {
    userOpenedBufferId = undefined
  }
}

export const noteUserOpenedNotebook = (bufferId: number): void => {
  if (!listening) {
    document.addEventListener("pointerdown", forgetOnInteractionOutside, true)
    listening = true
  }
  userOpenedBufferId = bufferId
}

export const wasOpenedByUser = (bufferId: number): boolean =>
  userOpenedBufferId === bufferId

// The mounted notebook took it; a later mount of the same notebook is a new
// opening.
export const forgetUserOpenedNotebook = (bufferId: number): void => {
  if (userOpenedBufferId === bufferId) userOpenedBufferId = undefined
}

export const __resetUserOpenedNotebookForTests = (): void => {
  userOpenedBufferId = undefined
}
