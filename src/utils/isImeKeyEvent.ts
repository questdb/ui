import type React from "react"

// WebKit may dispatch the candidate-confirmation Enter after compositionend,
// with isComposing false but keyCode 229.
export const isImeKeyEvent = (
  event: React.KeyboardEvent | KeyboardEvent,
): boolean => {
  const native = "nativeEvent" in event ? event.nativeEvent : event
  return native.isComposing || native.keyCode === 229
}
