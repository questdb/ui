// The start of a cell edit action that selects a cell once it is done. The
// action selects its cell only if the user has not moved on since: started a
// newer action, whose selection wins, or pressed a key or the pointer. Focus
// the page moves on its own is not the user's move, whenever it lands: a
// closed menu giving focus back to its button, a removed cell or toast taking
// it with it.
export type CellActionStart = number

// Each action start and each user press since the first action.
let latestSequence = 0

// A modifier pressed alone begins the next shortcut, and a held key repeats
// the press that started the action: neither is a move.
const MODIFIER_KEYS = new Set(["Alt", "AltGraph", "Control", "Meta", "Shift"])

const countKeyPress = (event: KeyboardEvent) => {
  if (event.repeat || MODIFIER_KEYS.has(event.key)) return
  latestSequence += 1
}

const countPointerPress = () => {
  latestSequence += 1
}

let listening = false

// The window's capture phase comes before every handler that starts an
// action, so the press that starts one counts before its start.
const listenForUserPresses = () => {
  if (listening) return
  listening = true
  window.addEventListener("keydown", countKeyPress, true)
  window.addEventListener("pointerdown", countPointerPress, true)
}

export const markCellActionStart = (): CellActionStart => {
  listenForUserPresses()
  latestSequence += 1
  return latestSequence
}

export const userMovedOnSince = (start: CellActionStart): boolean =>
  start !== latestSequence
