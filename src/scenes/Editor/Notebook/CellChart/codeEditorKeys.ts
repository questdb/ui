// The way out of a code editor field by keyboard, shared by the settings drawer
// and dialogs: Escape leaves the editor for its frame, and Tab goes on from there.
import { claimEscape } from "../../../../utils/escapeKey"

// Monaco widgets that Escape closes before it leaves the editor. The context
// menu and the command palette stay in the page once closed, but hold the
// focus while they are open.
const MONACO_OPEN_WIDGET =
  ".suggest-widget.visible, .find-widget.visible, .parameter-hints-widget.visible, " +
  ".monaco-menu-container:focus-within, .quick-input-widget:focus-within"

// A code editor field's frame, focusable so Escape can leave the editor.
export const CODE_EDITOR_FRAME = "[data-hook='code-editor-field']"

/**
 * Handles an unclaimed Escape in the code editor of `frame`: it closes the open
 * widget of the editor, which Monaco does, or leaves the editor for the frame.
 * False when the key is not the editor's. Monaco can draw its widgets in a node
 * outside the frame, `widgets`.
 */
export const escapeCodeEditor = (
  event: KeyboardEvent,
  frame: HTMLElement | null | undefined,
  widgets?: HTMLElement,
): boolean => {
  const { target } = event
  const nodes = [frame, widgets]
  if (
    !frame ||
    target === frame ||
    !(target instanceof Node && nodes.some((node) => node?.contains(target)))
  )
    return false
  claimEscape(event)
  if (!nodes.some((node) => node?.querySelector(MONACO_OPEN_WIDGET)))
    frame.focus()
  return true
}

const FOCUSABLE =
  "button:not([disabled]), [href], input:not([disabled]), select, textarea, [tabindex]:not([tabindex='-1'])"

/** The first focusable control after `element` in `panel`, outside it. */
const controlAfter = (
  panel: HTMLElement | null,
  element: HTMLElement,
): HTMLElement | null =>
  Array.from(panel?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []).find(
    (candidate) =>
      !element.contains(candidate) &&
      Boolean(
        element.compareDocumentPosition(candidate) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
  ) ?? null

/**
 * Tab from a code editor's frame (where Escape left the editor) moves on to
 * the next control in `panel` instead of back into the editor. True when it
 * moved focus.
 */
export const tabPastCodeEditor = (
  event: Pick<KeyboardEvent, "key" | "shiftKey" | "target" | "preventDefault">,
  panel: HTMLElement | null,
): boolean => {
  if (
    event.key !== "Tab" ||
    event.shiftKey ||
    !(event.target instanceof HTMLElement) ||
    !event.target.matches(CODE_EDITOR_FRAME) ||
    !panel?.contains(event.target)
  )
    return false
  const next = controlAfter(panel, event.target)
  if (!next) return false
  event.preventDefault()
  next.focus()
  return true
}
