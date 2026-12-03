// @vitest-environment jsdom
import React from "react"
import { screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { renderComponent } from "../../../test/component"
import { Button, DropdownMenu } from "../../../components"
import { ScreenSize } from "../../../hooks/useScreenSize"
import { RunningType } from "../../../store/Query/types"
import { MAX_NOTEBOOK_CELLS } from "../../../store/notebook"
import type { NotebookTransferRequest } from "../../../hooks/useNotebookTransfer"
import {
  NotebookFromEditorButton,
  NotebookFromEditorMenu,
} from "./NotebookFromEditorMenu"

const mocks = vi.hoisted(() => ({
  transfer: vi.fn<[NotebookTransferRequest], Promise<void>>(),
  value: "",
  screenSize: 0,
  isTemporary: false,
}))
vi.mock("../../../providers/EditorProvider", () => ({
  useEditor: () => ({
    activeBuffer: {
      id: 1,
      label: "Analysis",
      value: mocks.value,
      position: 0,
      ...(mocks.isTemporary ? { isTemporary: true } : {}),
    },
    editorRef: { current: null },
    getTabsDisabled: () => false,
  }),
}))
vi.mock("../../../hooks/useNotebookTransfer", () => ({
  useNotebookTransfer: () => ({ transfer: mocks.transfer, busy: false }),
}))
vi.mock("../../../hooks/useScreenSize", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../hooks/useScreenSize")>()),
  useScreenSize: () => mocks.screenSize,
}))

const renderAction = (
  element: React.ReactElement,
  running = RunningType.NONE,
) =>
  renderComponent(
    <Provider store={createStore(() => ({ query: { running } }))}>
      {element}
    </Provider>,
  )

const renderMenu = (value: string) => {
  mocks.value = value
  mocks.screenSize = ScreenSize.SM
  mocks.transfer.mockClear()
  renderAction(
    <DropdownMenu.Root open>
      <DropdownMenu.Trigger asChild>
        <Button>Menu</Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Content>
        <NotebookFromEditorMenu />
      </DropdownMenu.Content>
    </DropdownMenu.Root>,
  )
}

const openMenu = (value: string) => {
  renderMenu(value)
  return screen.getByRole("menuitem", { name: /Convert to notebook/ })
}

describe("Convert to notebook", () => {
  it("copies only the first cells a notebook can hold and says so", async () => {
    const queries = Array.from(
      { length: MAX_NOTEBOOK_CELLS + 1 },
      (_, i) => `select ${i};`,
    )
    const item = openMenu(queries.join("\n"))
    expect(item).toHaveTextContent(
      `First ${MAX_NOTEBOOK_CELLS} of ${MAX_NOTEBOOK_CELLS + 1} queries`,
    )
    await userEvent.click(item)
    const [request] = mocks.transfer.mock.calls[0]
    expect(request.queries).toHaveLength(MAX_NOTEBOOK_CELLS)
    expect(request.queries[0]).toEqual({ sql: "select 0;" })
    expect(request.queries.at(-1)).toEqual({
      sql: `select ${MAX_NOTEBOOK_CELLS - 1};`,
    })
    expect(request.queries.some((query) => "result" in query)).toBe(false)
    expect(request).toMatchObject({
      source: "editor_split",
      sourceBufferId: 1,
    })
  })

  it("converts a script within the limit without a subtitle", async () => {
    const item = openMenu("select 1;\nselect 2;")
    expect(item).not.toHaveTextContent(/First \d+ of/)
    await userEvent.click(item)
    expect(mocks.transfer.mock.calls[0][0].queries).toEqual([
      { sql: "select 1;" },
      { sql: "select 2;" },
    ])
  })

  it("does not show the toolbar conversion for a single statement", () => {
    mocks.value = "select 1"
    mocks.screenSize = ScreenSize.XL
    renderAction(<NotebookFromEditorButton />)
    expect(
      screen.queryByRole("button", { name: "Convert to notebook" }),
    ).toBeNull()
  })

  it("disables the toolbar conversion while an editor query is running", async () => {
    mocks.value = "select 1;\nselect 2;"
    mocks.screenSize = ScreenSize.XL
    mocks.transfer.mockClear()
    renderAction(<NotebookFromEditorButton />, RunningType.QUERY)
    const button = screen.getByRole("button", { name: "Convert to notebook" })
    expect(button).toBeDisabled()
    await userEvent.click(button)
    expect(mocks.transfer).not.toHaveBeenCalled()
  })

  // A closed-tab preview is read-only and shows no editor run or convert
  // controls: neither the toolbar button nor the narrow-screen menu item
  // offers to convert the previewed script.
  it.each([
    {
      control: "tabs menu item",
      render: () => renderMenu("select 1;\nselect 2;"),
      find: () =>
        screen.queryByRole("menuitem", { name: /Convert to notebook/ }),
    },
    {
      control: "toolbar button",
      render: () => {
        mocks.value = "select 1;\nselect 2;"
        mocks.screenSize = ScreenSize.XL
        renderAction(<NotebookFromEditorButton />)
      },
      find: () => screen.queryByRole("button", { name: "Convert to notebook" }),
    },
  ])(
    "offers no conversion from a closed-tab preview: $control",
    ({ render, find }) => {
      // Given a closed SQL tab previewed with a script of two queries
      mocks.isTemporary = true
      try {
        // When its conversion control would render
        render()

        // Then it is not offered
        expect(find()).toBeNull()
      } finally {
        mocks.isTemporary = false
      }
    },
  )
})
