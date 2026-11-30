import { useEffect, useState } from "react"
import { unstable_batchedUpdates } from "react-dom"
import { authSessionState } from "../../../../modules/OAuth2/authSessionState"
import {
  CELL_CLIPBOARD_MIME,
  parseCellClipboardPayload,
  serializeCellClipboardPayload,
  type CellClipboardPayload,
} from "./cellClipboardPayload"

export const COPIED_CELLS_CHANNEL = "questdb.notebook.copied-cells"

let copiedCells: CellClipboardPayload | null = null
const listeners = new Set<() => void>()

// The console tabs of this origin share their copied cells, so the last copy
// made in any of them is the one each of them pastes.
const otherTabs = new BroadcastChannel(COPIED_CELLS_CHANNEL)

export const getCopiedCells = (): CellClipboardPayload | null => copiedCells

// A copy from the keyboard runs in a native listener, where React 17 does
// not batch: without the batch, every Paste Cell button (one per cell in list
// layout) would commit on its own.
const updateCopiedCells = (payload: CellClipboardPayload | null): void => {
  if (copiedCells === payload) return
  copiedCells = payload
  unstable_batchedUpdates(() => listeners.forEach((listener) => listener()))
}

export const setCopiedCells = (payload: CellClipboardPayload): void => {
  updateCopiedCells(payload)
  otherTabs.postMessage(serializeCellClipboardPayload(payload))
}

// Another tab may run another build of the console, so its copy is checked
// like a paste from the system clipboard.
otherTabs.addEventListener("message", (event: MessageEvent<unknown>) => {
  if (typeof event.data !== "string") return
  const payload = parseCellClipboardPayload(event.data)
  if (payload) updateCopiedCells(payload)
})

authSessionState.onEnd(() => updateCopiedCells(null))

// Every paste entry pastes these cells: this tab's copy, shared by the
// console tabs of this origin. The cells on the system clipboard, e.g. copied
// in a console on another origin, are pasted only while this tab holds no
// copy; only a browser paste event carries them.
export const cellsToPaste = (
  systemClipboard?: DataTransfer,
): CellClipboardPayload | null =>
  copiedCells ??
  (systemClipboard
    ? parseCellClipboardPayload(systemClipboard.getData(CELL_CLIPBOARD_MIME))
    : null)

const subscribeCopiedCells = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const useCopiedCells = (): CellClipboardPayload | null => {
  const [payload, setPayload] = useState(getCopiedCells)

  useEffect(() => {
    setPayload(getCopiedCells())
    return subscribeCopiedCells(() => setPayload(getCopiedCells()))
  }, [])

  return payload
}
