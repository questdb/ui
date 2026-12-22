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
    previewBuffer: vi.fn(),
    restoreBuffer: vi.fn(),
  },
}))

vi.mock("../../providers", () => ({ useEditor: () => mocks.editor }))
vi.mock("../../modules/ConsoleEventTracker", () => ({ trackEvent: vi.fn() }))

import { TabGroupList } from "./TabGroupList"

const buffer = (id: number, label: string, extra: Partial<Buffer> = {}) =>
  ({ id, label, value: "", position: id - 1, ...extra }) as Buffer

beforeEach(() => {
  resetRowActionClickGuard()
  mocks.editor.closeBuffer.mockReset()
  mocks.editor.deleteBuffer.mockReset()
  mocks.editor.restoreBuffer.mockReset()
})

const renderList = (allBuffers: Buffer[], rows: Buffer[]) => {
  mocks.editor.buffers = allBuffers
  renderComponent(<TabGroupList rows={rows} />)
}

// The row's inline action button, e.g. "Close tab" on the row "alpha".
const rowButton = (row: string, name: string) =>
  within(screen.getByRole("treeitem", { name: row })).getByRole("button", {
    name,
  })

describe("TabGroupList remove gating", () => {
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

  it("offers Reopen/Delete on closed rows, and Delete stays enabled for them", () => {
    const a = buffer(1, "alpha")
    const closed = buffer(2, "closed", { archived: true, position: -1 })
    renderList([a, closed], [a, closed])

    expect(screen.getAllByRole("button", { name: "Reopen tab" })).toEqual([
      rowButton("closed", "Reopen tab"),
    ])
    expect(screen.getAllByRole("button", { name: "Close tab" })).toEqual([
      rowButton("alpha", "Close tab"),
    ])
    expect(rowButton("closed", "Delete tab")).toBeEnabled()
  })
})

describe("TabGroupList row action double-click guard", () => {
  const open = [buffer(1, "alpha"), buffer(2, "beta"), buffer(3, "gamma")]
  const closed = [
    buffer(4, "closed 1", { archived: true, position: -1 }),
    buffer(5, "closed 2", { archived: true, position: -1 }),
  ]

  // Close is on open rows, Reopen on closed ones. Delete runs at once only
  // on closed rows, so its case clicks the closed rows.
  it.each([
    ["Close tab", "closeBuffer", "alpha", "beta"],
    ["Reopen tab", "restoreBuffer", "closed 1", "closed 2"],
    ["Delete tab", "deleteBuffer", "closed 1", "closed 2"],
  ] as const)(
    "ignores a second %s click inside the guard window",
    (name, action, firstRow, nextRow) => {
      // Given open and closed rows
      renderList([...open, ...closed], [...open, ...closed])
      const first = rowButton(firstRow, name)
      const next = rowButton(nextRow, name)

      // When the button is clicked on a row, then on the row that slid up
      // under the pointer, as the second click of a double-click
      fireEvent.click(first)
      fireEvent.click(next)

      // Then only the first row's tab is affected
      expect(mocks.editor[action]).toHaveBeenCalledTimes(1)
    },
  )

  it("passes the clicked closed tab to Delete and keeps focus in the panel", () => {
    // Given open and closed rows
    renderList([...open, ...closed], [...open, ...closed])

    // When Delete is clicked on the first closed row
    fireEvent.click(rowButton("closed 1", "Delete tab"))

    // Then that tab is deleted at once, without focusing the editor
    expect(mocks.editor.deleteBuffer).toHaveBeenCalledWith(4, { focus: false })
  })

  it("passes the clicked open tab to Delete once the user confirms", async () => {
    // Given open rows
    renderList(open, open)

    // When Delete is clicked on the first one
    fireEvent.click(rowButton("alpha", "Delete tab"))

    // Then the confirmation names that tab, and nothing is deleted yet
    const dialog = await screen.findByRole("alertdialog", {
      name: 'Delete "alpha"?',
    })
    expect(mocks.editor.deleteBuffer).not.toHaveBeenCalled()

    // When the user confirms
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete tab" }))

    // Then that tab is deleted, without focusing the editor
    expect(mocks.editor.deleteBuffer).toHaveBeenCalledWith(1, { focus: false })
  })
})
