// The start of a cell edit action that selects a cell once it is done: its
// place among those actions and where keyboard focus was. When it is done,
// the action selects its cell only if the user has not moved on since.
export type CellActionStart = {
  sequence: number
  focused: Element | null
  // A menu gives focus back to its button when it closes, so for an action
  // picked in a menu that button is the same place.
  menuButton: Element | null
}

let latestSequence = 0

export const markCellActionStart = (): CellActionStart => {
  latestSequence += 1
  const focused = document.activeElement
  const menuButtonId = focused
    ?.closest('[role="menu"]')
    ?.getAttribute("aria-labelledby")
  return {
    sequence: latestSequence,
    focused,
    menuButton: menuButtonId ? document.getElementById(menuButtonId) : null,
  }
}

// The user has moved on once a newer action started, whose selection wins,
// or once focus is somewhere else. Focus falls back to the page body when the
// element holding it goes away, e.g. a removed cell or a closed menu; that is
// not the user's move. Focus on the body while that element is still there
// is: the user clicked away.
export const userMovedOnSince = (start: CellActionStart): boolean => {
  if (start.sequence !== latestSequence) return true
  const focused = document.activeElement
  if (focused === start.focused) return false
  if (focused !== null && focused === start.menuButton) return false
  const onBody = focused === null || focused === document.body
  return !onBody || (start.focused?.isConnected ?? false)
}
