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
    reorderBuffer: vi.fn(),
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
}))
vi.mock("../../components/icons", () => ({ LineChart: () => null }))
vi.mock("../../modules/ConsoleEventTracker", () => ({ trackEvent: vi.fn() }))
vi.mock("../../modules/EventBus", () => ({
  eventBus: { publish: vi.fn() },
}))
// The dialog portals into react-dom, which react-test-renderer cannot host;
// these tests read the props the list passes to it.
vi.mock("./DeleteTabDialog", () => ({ DeleteTabDialog: () => null }))
// Pointer listeners on `document` are irrelevant here; node has no DOM.
vi.mock("./useRowDrag", () => ({
  useRowDrag: () => ({
    drag: null,
    startDrag: vi.fn(),
    consumeDrop: () => false,
  }),
}))

import { OpenTabList } from "./OpenTabList"
import { DeleteTabDialog } from "./DeleteTabDialog"

const buffer = (id: number, label: string, extra: Partial<Buffer> = {}) =>
  ({ id, label, value: "", position: id - 1, ...extra }) as Buffer

let renderer: ReactTestRenderer | undefined

beforeEach(() => {
  resetRowActionClickGuard()
  mocks.editor.closeBuffer.mockReset()
  mocks.editor.deleteBuffer.mockReset()
})

afterEach(() => {
  act(() => renderer?.unmount())
  renderer = undefined
})

const renderList = (allBuffers: Buffer[], shown: Buffer[]) => {
  mocks.editor.buffers = allBuffers
  act(() => {
    renderer = create(
      <ThemeProvider theme={darkTheme}>
        <OpenTabList buffers={shown} reorderable={false} />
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

describe("OpenTabList remove gating", () => {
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
})

describe("OpenTabList row semantics", () => {
  it("uses one tree item and keeps inline actions outside the keyboard Tab order", () => {
    const a = buffer(1, "alpha")
    const b = buffer(2, "beta")
    renderList([a, b], [a])

    const row = renderer!.root.find(
      (node) =>
        typeof node.type === "string" &&
        node.props["data-hook"] === "tabs-panel-row",
    )
    expect(row.props.role).toBe("treeitem")
    expect(row.props["aria-label"]).toBe("alpha")
    expect(row.props["aria-haspopup"]).toBe("menu")
    expect(buttons("tabs-panel-close")[0].props.tabIndex).toBe(-1)
    expect(buttons("tabs-panel-delete")[0].props.tabIndex).toBe(-1)
  })
})

describe("OpenTabList row action double-click guard", () => {
  const tabs = [buffer(1, "alpha"), buffer(2, "beta"), buffer(3, "gamma")]
  const click = (hook: string, index: number) =>
    act(() => {
      ;(
        buttons(hook)[index].props as {
          onClick: (event: unknown) => void
        }
      ).onClick({ currentTarget: { closest: () => null } })
    })

  it("ignores a second tabs-panel-close click inside the guard window", () => {
    // Given three open tabs
    renderList(tabs, tabs)

    // When the button is clicked on the first row, then on the row that
    // slid up under the pointer, as the second click of a double-click
    click("tabs-panel-close", 0)
    click("tabs-panel-close", 1)

    // Then only the first tab is affected, and the panel keeps focus
    expect(mocks.editor.closeBuffer).toHaveBeenCalledTimes(1)
    expect(mocks.editor.closeBuffer).toHaveBeenCalledWith(1, { focus: false })
  })

  it("asks about the first tab only when Delete is double-clicked, and deletes it once confirmed", () => {
    // Given three open tabs
    renderList(tabs, tabs)

    // When Delete is clicked on the first row, then on the next row, as the
    // second click of a double-click
    click("tabs-panel-delete", 0)
    click("tabs-panel-delete", 1)

    // Then the confirmation names the first tab, and nothing is deleted yet
    const dialog = () => renderer!.root.findByType(DeleteTabDialog)
    expect(dialog().props).toMatchObject({ open: true, label: "alpha" })
    expect(mocks.editor.deleteBuffer).not.toHaveBeenCalled()

    // When the user confirms
    act(() => (dialog().props as { onConfirm: () => void }).onConfirm())

    // Then only the first tab is deleted, and the panel keeps focus
    expect(mocks.editor.deleteBuffer).toHaveBeenCalledTimes(1)
    expect(mocks.editor.deleteBuffer).toHaveBeenCalledWith(1, { focus: false })
  })
})
