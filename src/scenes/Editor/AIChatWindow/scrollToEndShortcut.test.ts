// @vitest-environment jsdom
import { describe, expect, it } from "vitest"
import { isCaretAtEndOfText } from "./scrollToEndShortcut"

const textarea = (value: string, caret: number) => {
  const element = document.createElement("textarea")
  element.value = value
  element.setSelectionRange(caret, caret)
  return element
}

describe("scroll to end shortcut", () => {
  it("leaves the keys to a text field until its caret is at the end", () => {
    // Then
    expect(isCaretAtEndOfText(textarea("Show trades", 4))).toBe(false)
    expect(isCaretAtEndOfText(textarea("Show trades", 11))).toBe(true)
    expect(isCaretAtEndOfText(textarea("", 0))).toBe(true)
    expect(isCaretAtEndOfText(document.body)).toBe(true)
  })
})
