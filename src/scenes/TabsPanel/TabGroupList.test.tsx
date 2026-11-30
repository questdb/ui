// @vitest-environment jsdom
import React from "react"
import { ThemeProvider } from "styled-components"
import { act, create, type ReactTestRenderer } from "react-test-renderer"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { darkTheme } from "../../theme"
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
vi.mock("../../components", () => ({
  IconButton: ({
    label,
    size: _size,
    variant: _variant,
    ...rest
  }: React.ComponentPropsWithoutRef<"span"> & {
    label: string
    size?: string
    variant?: string
    disabled?: boolean
  }) => <span role="button" aria-label={label} {...rest} />,
  Text: ({ children }: React.PropsWithChildren<unknown>) => (
    <span>{children}</span>
  ),
  Tooltip: ({ children }: React.PropsWithChildren<unknown>) => <>{children}</>,
}))
vi.mock("../../components/icons", () => ({ LineChart: () => null }))
vi.mock("../../modules/ConsoleEventTracker", () => ({ trackEvent: vi.fn() }))
// The dialog portals into react-dom, which react-test-renderer cannot host;
// these tests read the props the list passes to it.
vi.mock("./DeleteTabDialog", () => ({ DeleteTabDialog: () => null }))
vi.mock("../../utils", () => ({
  fetchUserLocale: () => "en-US",
  getLocaleFromLanguage: () => undefined,
}))

import { TabGroupList } from "./TabGroupList"
import { DeleteTabDialog } from "./DeleteTabDialog"

const buffer = (id: number, label: string, extra: Partial<Buffer> = {}) =>
  ({ id, label, value: "", position: id - 1, ...extra }) as Buffer

let renderer: ReactTestRenderer | undefined

beforeEach(() => {
  resetRowActionClickGuard()
  mocks.editor.closeBuffer.mockReset()
  mocks.editor.deleteBuffer.mockReset()
  mocks.editor.restoreBuffer.mockReset()
})

afterEach(() => {
  act(() => renderer?.unmount())
  renderer = undefined
})

const renderList = (allBuffers: Buffer[], rows: Buffer[]) => {
  mocks.editor.buffers = allBuffers
  act(() => {
    renderer = create(
      <ThemeProvider theme={darkTheme}>
        <TabGroupList rows={rows} />
      </ThemeProvider>,
    )
  })
}

const buttons = (hook: string) =>
  renderer!.root.findAll(
    (node) => node.type === "span" && node.props["data-hook"] === hook,
  )

const buttonDisabled = (hook: string) =>
  Boolean(buttons(hook)[0].props.disabled)

describe("TabGroupList remove gating", () => {
  it("enables Close/Delete when a filter shows one row but other tabs are open", () => {
    const a = buffer(1, "alpha")
    const b = buffer(2, "beta")
    renderList([a, b], [a])

    expect(buttonDisabled("tabs-panel-close")).toBe(false)
    expect(buttonDisabled("tabs-panel-delete")).toBe(false)
  })

  it("disables Close/Delete on the last open tab", () => {
    const a = buffer(1, "alpha")
    renderList([a], [a])

    expect(buttonDisabled("tabs-panel-close")).toBe(true)
    expect(buttonDisabled("tabs-panel-delete")).toBe(true)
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

    expect(buttonDisabled("tabs-panel-close")).toBe(true)
    expect(buttonDisabled("tabs-panel-delete")).toBe(true)
  })

  it("offers Reopen/Delete on closed rows, and Delete stays enabled for them", () => {
    const a = buffer(1, "alpha")
    const closed = buffer(2, "closed", { archived: true, position: -1 })
    renderList([a, closed], [a, closed])

    expect(buttons("tabs-panel-reopen")).toHaveLength(1)
    expect(buttons("tabs-panel-close")).toHaveLength(1)
    expect(buttons("tabs-panel-delete")[1].props.disabled).toBeFalsy()
  })
})

describe("TabGroupList row action double-click guard", () => {
  const open = [buffer(1, "alpha"), buffer(2, "beta"), buffer(3, "gamma")]
  const closed = [
    buffer(4, "closed 1", { archived: true, position: -1 }),
    buffer(5, "closed 2", { archived: true, position: -1 }),
  ]
  const click = (hook: string, index: number) =>
    act(() => {
      ;(
        buttons(hook)[index].props as {
          onClick: (event: unknown) => void
        }
      ).onClick({ currentTarget: { closest: () => null } })
    })

  // Buttons are counted across all rows; open rows come first. Delete runs
  // at once only on closed rows, so its case starts at the first closed row.
  it.each([
    ["tabs-panel-close", "closeBuffer", 0],
    ["tabs-panel-reopen", "restoreBuffer", 0],
    ["tabs-panel-delete", "deleteBuffer", open.length],
  ] as const)(
    "ignores a second %s click inside the guard window",
    (hook, action, first) => {
      // Given open and closed rows
      renderList([...open, ...closed], [...open, ...closed])

      // When the button is clicked on a row, then on the row that slid up
      // under the pointer, as the second click of a double-click
      click(hook, first)
      click(hook, first + 1)

      // Then only the first row's tab is affected
      expect(mocks.editor[action]).toHaveBeenCalledTimes(1)
    },
  )

  it("passes the clicked closed tab to Delete and keeps focus in the panel", () => {
    // Given open and closed rows
    renderList([...open, ...closed], [...open, ...closed])

    // When Delete is clicked on the first closed row
    click("tabs-panel-delete", open.length)

    // Then that tab is deleted at once, without focusing the editor
    expect(mocks.editor.deleteBuffer).toHaveBeenCalledWith(4, { focus: false })
  })

  it("passes the clicked open tab to Delete once the user confirms", () => {
    // Given open rows
    renderList(open, open)

    // When Delete is clicked on the first one
    click("tabs-panel-delete", 0)

    // Then the confirmation names that tab, and nothing is deleted yet
    const dialog = () => renderer!.root.findByType(DeleteTabDialog)
    expect(dialog().props).toMatchObject({ open: true, label: "alpha" })
    expect(mocks.editor.deleteBuffer).not.toHaveBeenCalled()

    // When the user confirms
    act(() => (dialog().props as { onConfirm: () => void }).onConfirm())

    // Then that tab is deleted, without focusing the editor
    expect(mocks.editor.deleteBuffer).toHaveBeenCalledWith(1, { focus: false })
  })
})
