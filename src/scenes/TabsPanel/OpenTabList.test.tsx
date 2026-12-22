// @vitest-environment jsdom
import React from "react"
import { fireEvent, screen, within } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../test/component"
import type { Buffer } from "../../store/buffers"
import { resetRowActionClickGuard } from "../../utils/buffers/rowActionClickGuard"

const mocks = vi.hoisted(() => ({
  editor: {
    buffers: [] as unknown[],
    activeBuffer: { id: 1 } as unknown,
    setActiveBuffer: vi.fn(),
    closeBuffer: vi.fn(),
    deleteBuffer: vi.fn(),
    reorderBuffer: vi.fn(),
  },
}))

vi.mock("../../providers", () => ({ useEditor: () => mocks.editor }))
vi.mock("../../modules/ConsoleEventTracker", () => ({ trackEvent: vi.fn() }))
vi.mock("../../modules/EventBus", () => ({
  eventBus: { publish: vi.fn() },
}))
// Pointer listeners on `document` are irrelevant here: no case drags a row.
vi.mock("./useRowDrag", () => ({
  useRowDrag: () => ({
    drag: null,
    startDrag: vi.fn(),
    consumeDrop: () => false,
  }),
}))

import { OpenTabList } from "./OpenTabList"

const buffer = (id: number, label: string, extra: Partial<Buffer> = {}) =>
  ({ id, label, value: "", position: id - 1, ...extra }) as Buffer

beforeEach(() => {
  resetRowActionClickGuard()
  mocks.editor.closeBuffer.mockReset()
  mocks.editor.deleteBuffer.mockReset()
})

const renderList = (allBuffers: Buffer[], shown: Buffer[]) => {
  mocks.editor.buffers = allBuffers
  renderComponent(<OpenTabList buffers={shown} reorderable={false} />)
}

// The row's inline action button, e.g. "Close tab" on the row "alpha".
const rowButton = (row: string, name: string) =>
  within(screen.getByRole("treeitem", { name: row })).getByRole("button", {
    name,
  })

describe("OpenTabList remove gating", () => {
  it("enables Close/Delete when a filter shows one row but other tabs are open", () => {
    const a = buffer(1, "alpha")
    const b = buffer(2, "beta")
    renderList([a, b], [a])

    expect(rowButton("alpha", "Close tab")).toBeEnabled()
    expect(rowButton("alpha", "Delete tab")).toBeEnabled()
  })

  it("disables Close/Delete on the last open tab", () => {
    const a = buffer(1, "alpha")
    renderList([a], [a])

    expect(rowButton("alpha", "Close tab")).toBeDisabled()
    expect(rowButton("alpha", "Delete tab")).toBeDisabled()
  })

  it("does not count closed tabs or the previewed closed tab as open", () => {
    const a = buffer(1, "alpha")
    const closed = buffer(2, "closed", { archived: true, position: -1 })
    const previewed = buffer(3, "previewed", {
      archived: true,
      isTemporary: true,
      position: -1,
    })
    renderList([a, closed, previewed], [a])

    expect(rowButton("alpha", "Close tab")).toBeDisabled()
    expect(rowButton("alpha", "Delete tab")).toBeDisabled()
  })
})

describe("OpenTabList row semantics", () => {
  it("uses one tree item and keeps inline actions outside the keyboard Tab order", () => {
    const a = buffer(1, "alpha")
    const b = buffer(2, "beta")
    renderList([a, b], [a])

    const row = screen.getByRole("treeitem", { name: "alpha" })
    expect(screen.getAllByRole("treeitem")).toEqual([row])
    expect(row).toHaveAttribute("aria-haspopup", "menu")
    expect(rowButton("alpha", "Close tab")).toHaveAttribute("tabindex", "-1")
    expect(rowButton("alpha", "Delete tab")).toHaveAttribute("tabindex", "-1")
  })
})

describe("OpenTabList row action double-click guard", () => {
  const tabs = [buffer(1, "alpha"), buffer(2, "beta"), buffer(3, "gamma")]

  it("ignores a second tabs-panel-close click inside the guard window", () => {
    // Given three open tabs
    renderList(tabs, tabs)
    const first = rowButton("alpha", "Close tab")
    const next = rowButton("beta", "Close tab")

    // When the button is clicked on the first row, then on the row that
    // slid up under the pointer, as the second click of a double-click
    fireEvent.click(first)
    fireEvent.click(next)

    // Then only the first tab is affected, and the panel keeps focus
    expect(mocks.editor.closeBuffer).toHaveBeenCalledTimes(1)
    expect(mocks.editor.closeBuffer).toHaveBeenCalledWith(1, { focus: false })
  })

  it("asks about the first tab only when Delete is double-clicked, and deletes it once confirmed", async () => {
    // Given three open tabs
    renderList(tabs, tabs)
    const first = rowButton("alpha", "Delete tab")
    const next = rowButton("beta", "Delete tab")

    // When Delete is clicked on the first row, then on the next row, as the
    // second click of a double-click
    fireEvent.click(first)
    fireEvent.click(next)

    // Then the confirmation names the first tab, and nothing is deleted yet
    const dialog = await screen.findByRole("alertdialog", {
      name: 'Delete "alpha"?',
    })
    expect(mocks.editor.deleteBuffer).not.toHaveBeenCalled()

    // When the user confirms
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete tab" }))

    // Then only the first tab is deleted, and the panel keeps focus
    expect(mocks.editor.deleteBuffer).toHaveBeenCalledTimes(1)
    expect(mocks.editor.deleteBuffer).toHaveBeenCalledWith(1, { focus: false })
  })
})
