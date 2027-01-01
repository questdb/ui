// @vitest-environment jsdom
import { FakeBroadcastChannel } from "../../../../test/fakeBroadcastChannel"
import React, { useEffect, useMemo, useRef, useState } from "react"
import { act, fireEvent, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import { Button, DropdownMenu } from "../../../../components"
import type { NotebookCell } from "../../../../store/notebook"
import type { NotebookActions } from "../NotebookProvider"
import type { NotebookMode } from "../../../../store/notebook"
import {
  CELL_CLIPBOARD_MIME,
  serializeCellClipboardPayload,
} from "./cellClipboardPayload"
import {
  COPIED_CELLS_CHANNEL,
  getCopiedCells,
  setCopiedCells,
  useCopiedCells,
} from "./copiedCellsStore"
import { CellEditMenuItems } from "./CellEditMenuItems"
import { useCellShortcuts } from "./useCellShortcuts"
import { AddCellBottom } from "../cells/AddCellButton"
import { authSessionState } from "../../../../modules/OAuth2/authSessionState"
import { ToastContainer, toast } from "../../../../components/Toast"
import type { HistoryStep } from "../undo/stepUndoHistory"
import {
  __resetNotebookUndoHistoryForTests,
  clearNotebookUndoHistory,
  recordUndoEntry,
} from "../undo/notebookUndoHistory"
import {
  __resetUserOpenedNotebookForTests,
  noteUserOpenedNotebook,
} from "./userOpenedNotebook"

const notebook = vi.hoisted(() => ({
  actions: null as Partial<NotebookActions> | null,
  enterNotebook: null as (() => void) | null,
  preview: false,
  mode: "edit" as NotebookMode,
  pasted: [] as string[][],
}))

const canEditStructure = () => !notebook.preview && notebook.mode === "edit"

vi.mock("../NotebookProvider", () => ({
  useNotebookActions: () => notebook.actions,
  useNotebookBufferId: () => 1,
  useNotebookPreview: () => notebook.preview,
  useCanEditStructure: () => canEditStructure(),
  useNotebookCellsState: () => ({ cells: [] }),
  useNotebookSettings: () => ({}),
}))
vi.mock("../../../../modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const cell = (id: string): NotebookCell => ({
  id,
  position: 0,
  value: `SELECT '${id}'`,
})

// The notebook stays well inside its cell bounds, so every edit item is on
// the menu, Paste once there are copied cells.
const CellMenu: React.FC<{ cellId: string }> = ({ cellId }) => {
  const [open, setOpen] = useState(false)
  const copiedCells = useCopiedCells()

  return (
    <DropdownMenu.Root open={open} onOpenChange={setOpen}>
      <DropdownMenu.Trigger asChild>
        <Button>{`More actions ${cellId}`}</Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content>
          <CellEditMenuItems
            cellId={cellId}
            showDuplicate
            showCopy
            showCut
            showPaste={copiedCells !== null}
            showDelete
            onClose={() => setOpen(false)}
          />
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}

const nothingToStep = (): HistoryStep => ({ kind: "empty" })

// A change on the notebook's history, so there is something to undo. The
// FakeNotebook's `onUndo` stands in for stepping it.
const recordUndoableChange = () =>
  recordUndoEntry(1, { change: "insert", placements: [] })

type Props = {
  cellIds?: string[]
  selectedCellId?: string
  drawerOnCellId?: string
  maximizedCellId?: string
  onPaste?: (afterCellId: string | undefined) => void
  onUndo?: () => HistoryStep
}

const FakeNotebook: React.FC<Props> = ({
  cellIds = ["a", "b"],
  selectedCellId,
  drawerOnCellId,
  maximizedCellId,
  onPaste,
  onUndo = nothingToStep,
}) => {
  const [cells, setCells] = useState(() => cellIds.map(cell))
  const [focusedCellId, setFocusedCellId] = useState<string | null>(
    selectedCellId ?? null,
  )
  const cellsRef = useRef(cells)

  notebook.actions = useMemo<Partial<NotebookActions>>(
    () => ({
      getCellsSnapshot: () => cellsRef.current,
      getSettings: () => ({}),
      deleteCell: (cellId) => {
        setCells((previous) => previous.filter((c) => c.id !== cellId))
        recordUndoEntry(1, { change: "remove", placements: [] })
      },
      duplicateCell: (cellId) => {
        const copyId = `${cellId}-copy`
        setCells((previous) =>
          previous.flatMap((c) => (c.id === cellId ? [c, cell(copyId)] : [c])),
        )
        return Promise.resolve(copyId)
      },
      pasteCells: (afterCellId, pastedCells) => {
        notebook.pasted.push(pastedCells.map(({ cell: c }) => c.value))
        onPaste?.(afterCellId)
        return []
      },
      undo: onUndo,
      redo: nothingToStep,
      canEditStructure,
      setFocusedCell: setFocusedCellId,
      getMaximizedCellId: () => maximizedCellId ?? null,
    }),
    [onPaste, onUndo, maximizedCellId],
  )
  notebook.enterNotebook = useCellShortcuts(focusedCellId).enterNotebook

  useEffect(() => {
    cellsRef.current = cells
  }, [cells])

  return (
    <div data-notebook-root>
      <textarea aria-label="SQL editor" />

      {cells.map(({ id }) => (
        <div key={id} data-notebook-cell data-cell-id={id} tabIndex={-1}>
          <CellMenu cellId={id} />
          {drawerOnCellId === id && (
            <div role="dialog" aria-modal="true" aria-label="Chart settings" />
          )}
        </div>
      ))}
      <AddCellBottom />
    </div>
  )
}

// The browser pastes into the focused sink; jsdom has no clipboard.
const nextFrame = () =>
  act(
    () =>
      new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
  )

const pasteFromSystemClipboard = (cellsData: string) => {
  const sink = document.querySelector("[data-clipboard-paste-sink]")
  if (!sink) return
  const event = new Event("paste", { bubbles: true, cancelable: true })
  Object.defineProperty(event, "clipboardData", {
    value: {
      getData: (type: string) =>
        type === CELL_CLIPBOARD_MIME ? cellsData : "",
    },
  })
  sink.dispatchEvent(event)
}

const pasteCopiedCells = () => {
  const copied = getCopiedCells()
  if (copied) pasteFromSystemClipboard(serializeCellClipboardPayload(copied))
}

// A user paste, given the cell data on the system clipboard.
type Paste = (systemClipboard: string) => void | Promise<void>

// The clipboard data of a cell copied in another console tab or on another
// origin.
const copiedElsewhere = (id: string) =>
  serializeCellClipboardPayload({ cells: [{ cell: cell(id) }] })

beforeEach(() => {
  __resetNotebookUndoHistoryForTests()
  // react-toastify queues a toast made while no container is mounted and
  // shows it in the next one, so an earlier test's toasts would show here.
  toast.dismiss()
  notebook.preview = false
  notebook.mode = "edit"
  notebook.pasted = []
  // Each notebook here is one the user opened from its tab.
  __resetUserOpenedNotebookForTests()
  noteUserOpenedNotebook(1)
  // jsdom has no layout, so no scrolling.
  Element.prototype.scrollIntoView = () => undefined
  Object.defineProperty(document, "execCommand", {
    value: vi.fn(() => true),
    configurable: true,
  })
})

describe("useCellShortcuts", () => {
  it("pastes with the shortcut right after a cut from the cell menu", async () => {
    // Given a cell cut from its menu, which lives outside the notebook
    const onPaste = vi.fn()
    renderComponent(<FakeNotebook onPaste={onPaste} />)
    await userEvent.click(screen.getByText("More actions a"))
    await userEvent.click(screen.getByRole("menuitem", { name: /^Cut cell/ }))
    await nextFrame()

    // When the user presses Cmd+V without clicking anywhere
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "v",
      metaKey: true,
    })
    pasteCopiedCells()

    // Then the cut cell is pasted after the cell that took its place
    expect(onPaste).toHaveBeenCalledWith("b")
  })

  it("pastes below the cell whose menu is open", async () => {
    // Given cell "b" copied, and the menu of cell "a" open
    const onPaste = vi.fn()
    renderComponent(<FakeNotebook selectedCellId="b" onPaste={onPaste} />)
    fireEvent.keyDown(document.body, { key: "c", metaKey: true })
    await userEvent.click(screen.getByText("More actions a"))

    // When the user presses Cmd+V in the menu
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "v",
      metaKey: true,
    })

    // Then the copied cell goes below "a", and the menu closes
    expect(onPaste).toHaveBeenCalledWith("a")
    expect(screen.queryByRole("menu")).toBeNull()
  })

  it("duplicates the selected cell with Cmd+D and selects the copy", async () => {
    // Given cell "a" selected
    renderComponent(<FakeNotebook selectedCellId="a" />)

    // When the user presses Cmd+D
    const notHandled = fireEvent.keyDown(document.body, {
      key: "d",
      metaKey: true,
    })
    await nextFrame()

    // Then the copy sits below "a" and has focus, and the browser does not
    // bookmark the page
    const cellIds = Array.from(
      document.querySelectorAll<HTMLElement>("[data-notebook-cell]"),
      (node) => node.dataset.cellId,
    )
    expect(cellIds).toEqual(["a", "a-copy", "b"])
    expect(document.activeElement).toHaveAttribute("data-cell-id", "a-copy")
    expect(notHandled).toBe(false)
  })

  it("duplicates the cell whose menu is open with Cmd+D", async () => {
    // Given the menu of cell "b" open
    renderComponent(<FakeNotebook selectedCellId="a" />)
    await userEvent.click(screen.getByText("More actions b"))

    // When the user presses Cmd+D in the menu
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "d",
      metaKey: true,
    })
    await nextFrame()

    // Then "b" is duplicated, not the selected "a", and the menu closes
    expect(screen.getByText("More actions b-copy")).toBeInTheDocument()
    expect(screen.queryByText("More actions a-copy")).toBeNull()
    expect(screen.queryByRole("menu")).toBeNull()
  })

  it("runs a shortcut on the cell whose menu is open", async () => {
    // Given cell "a" selected and the menu of cell "b" open
    renderComponent(<FakeNotebook selectedCellId="a" />)
    await userEvent.click(screen.getByText("More actions b"))

    // When the user presses Cmd+Backspace in the menu
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Backspace",
      metaKey: true,
    })

    // Then the menu's cell is deleted, not the selected one, and the menu closes
    expect(screen.queryByText("More actions b")).toBeNull()
    expect(screen.getByText("More actions a")).toBeInTheDocument()
    expect(screen.queryByRole("menu")).toBeNull()
  })

  it("undoes with Cmd+Z and selects the cell that came back", async () => {
    // Given a notebook whose last change can be undone
    const onUndo = vi.fn(
      (): HistoryStep => ({ kind: "inserted", cellIds: ["b"] }),
    )
    recordUndoableChange()
    renderComponent(<FakeNotebook onUndo={onUndo} />)

    // When the user presses Cmd+Z with no field focused
    fireEvent.keyDown(document.body, { key: "z", metaKey: true })
    await nextFrame()

    // Then the notebook undoes, and the restored cell has focus
    expect(onUndo).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toHaveAttribute("data-cell-id", "b")
  })

  it("brings a moved cell into view after an undo", async () => {
    // Given a notebook whose last change moved cell "b"
    const scrollIntoView = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoView
    const onUndo = vi.fn(
      (): HistoryStep => ({
        kind: "arranged",
        cellIds: ["b"],
        arrangement: { order: ["a", "b"] },
      }),
    )
    recordUndoableChange()
    renderComponent(<FakeNotebook onUndo={onUndo} />)

    // When the user presses Cmd+Z
    fireEvent.keyDown(document.body, { key: "z", metaKey: true })
    await nextFrame()

    // Then "b" is selected and scrolled into view
    expect(document.activeElement).toHaveAttribute("data-cell-id", "b")
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" })
  })

  it("brings the cell that takes a removed cell's place into view after an undo", async () => {
    // Given cell "a" selected, and a notebook whose last change added a cell
    // before "b", e.g. one far below the visible cells
    const scrollIntoView = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoView
    const onUndo = vi.fn(
      (): HistoryStep => ({ kind: "removed", cellIds: ["added"] }),
    )
    recordUndoableChange()
    renderComponent(
      <FakeNotebook
        cellIds={["a", "added", "b"]}
        selectedCellId="a"
        onUndo={onUndo}
      />,
    )

    // When the user presses Cmd+Z and the undo removes the added cell
    fireEvent.keyDown(document.body, { key: "z", metaKey: true })
    await nextFrame()

    // Then the cell in its place is selected and scrolled into view
    expect(document.activeElement).toHaveAttribute("data-cell-id", "b")
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" })
  })

  it("keeps the selection when the undone cell is not on screen", async () => {
    // Given cell "a" selected, and an undo that changes a cell not rendered
    // (a maximized cell stops undo before it gets here)
    const onUndo = vi.fn(
      (): HistoryStep => ({
        kind: "arranged",
        cellIds: ["hidden"],
        arrangement: { order: ["a", "b", "hidden"] },
      }),
    )
    recordUndoableChange()
    renderComponent(<FakeNotebook selectedCellId="a" onUndo={onUndo} />)
    fireEvent.keyDown(document.body, { key: "z", metaKey: true })
    await nextFrame()
    expect(onUndo).toHaveBeenCalledTimes(1)

    // When the user presses Delete
    fireEvent.keyDown(document.body, { key: "Delete" })

    // Then the selected cell is deleted, not one the user cannot see
    expect(screen.queryByText("More actions a")).toBeNull()
  })

  it("leaves Cmd+Z to a focused text field", () => {
    // Given focus in an editor inside the notebook
    const onUndo = vi.fn(nothingToStep)
    renderComponent(<FakeNotebook onUndo={onUndo} />)
    const editor = screen.getByLabelText("SQL editor")
    editor.focus()

    // When the user presses Cmd+Z
    fireEvent.keyDown(editor, { key: "z", metaKey: true })

    // Then the field undoes its own text, not the notebook
    expect(onUndo).not.toHaveBeenCalled()
  })

  it.each([
    ["undoes the delete from its toast", false, 1],
    ["closes the toast after a later change", true, 0],
  ])("%s", async (_, laterChange, undoCalls) => {
    // Given a deleted cell and its undo toast
    const dismiss = vi.spyOn(toast, "dismiss")
    const warning = vi.spyOn(toast, "warning")
    const onUndo = vi.fn(nothingToStep)
    renderComponent(
      <>
        <FakeNotebook selectedCellId="a" onUndo={onUndo} />
        <ToastContainer />
      </>,
    )
    fireEvent.keyDown(document.body, { key: "Delete" })
    const undoButton = await screen.findByRole("button", { name: "Undo" })
    dismiss.mockClear()
    if (laterChange) {
      act(() => recordUndoEntry(1, { change: "insert", placements: [] }))
    }

    // When the user clicks Undo on the toast, after a later change as it
    // slides out (jsdom never ends the exit animation, so the node stays)
    await userEvent.click(undoButton)

    // Then only the delete's own toast undoes it, and a later change closes
    // it without a warning
    expect(onUndo).toHaveBeenCalledTimes(undoCalls)
    if (laterChange) expect(dismiss).toHaveBeenCalledTimes(1)
    expect(warning).not.toHaveBeenCalled()
    dismiss.mockRestore()
    warning.mockRestore()
  })

  it("closes the undo toast when the history is cleared", async () => {
    // Given a deleted cell and its undo toast
    const dismiss = vi.spyOn(toast, "dismiss")
    renderComponent(
      <>
        <FakeNotebook selectedCellId="a" onUndo={vi.fn(nothingToStep)} />
        <ToastContainer />
      </>,
    )
    fireEvent.keyDown(document.body, { key: "Delete" })
    await screen.findByRole("button", { name: "Undo" })
    dismiss.mockClear()

    // When an agent edit clears the notebook's undo history
    act(() => clearNotebookUndoHistory(1))

    // Then the toast is dismissed, so its Undo cannot silently do nothing.
    // (jsdom never ends the exit animation, so the node itself stays.)
    expect(dismiss).toHaveBeenCalledTimes(1)
    dismiss.mockRestore()
  })

  it("ignores the keys after the user works outside the notebook", () => {
    // Given a selected cell, and a click in another panel, e.g. Search
    renderComponent(
      <>
        <FakeNotebook selectedCellId="a" />
        <Button>Search result</Button>
      </>,
    )
    const outside = screen.getByRole("button", { name: "Search result" })
    fireEvent.pointerDown(outside)
    outside.focus()

    // When the user presses Delete there
    fireEvent.keyDown(outside, { key: "Delete" })

    // Then the notebook keeps the cell
    expect(screen.getByText("More actions a")).toBeInTheDocument()
  })

  it("acts on a picked search result although focus stays in the Search panel", () => {
    // Given a click on a search result in another panel, which selects its
    // cell in the notebook and keeps keyboard focus in the panel
    renderComponent(
      <>
        <FakeNotebook selectedCellId="a" />
        <Button>Search result</Button>
      </>,
    )
    const outside = screen.getByRole("button", { name: "Search result" })
    fireEvent.pointerDown(outside)
    outside.focus()
    act(() => notebook.enterNotebook?.())

    // When the user presses Delete
    fireEvent.keyDown(outside, { key: "Delete" })

    // Then the picked cell is deleted, as if the user had clicked it
    expect(screen.queryByText("More actions a")).not.toBeInTheDocument()
  })

  it("keeps the cells on Delete while the cell's settings drawer is open", () => {
    // Given cell "a" selected under its open settings drawer, with focus
    // outside the drawer, e.g. after a click on its backdrop, and a change
    // to undo
    const onUndo = vi.fn(nothingToStep)
    recordUndoableChange()
    renderComponent(
      <FakeNotebook selectedCellId="a" drawerOnCellId="a" onUndo={onUndo} />,
    )

    // When the user presses Delete
    fireEvent.keyDown(document.body, { key: "Delete" })

    // Then the notebook does nothing behind the drawer
    expect(screen.getByText("More actions a")).toBeInTheDocument()
    expect(onUndo).not.toHaveBeenCalled()
  })

  it("does not undo on Cmd+Z on any cell while a drawer is open", () => {
    // Given cell "b" selected while cell "a" has its settings drawer open,
    // and a change to undo
    const onUndo = vi.fn(nothingToStep)
    recordUndoableChange()
    renderComponent(
      <FakeNotebook selectedCellId="b" drawerOnCellId="a" onUndo={onUndo} />,
    )

    // When the user presses Cmd+Z
    fireEvent.keyDown(document.body, { key: "z", metaKey: true })

    // Then nothing is undone, as an undo can remove the cell under the drawer
    expect(onUndo).not.toHaveBeenCalled()
  })

  it("keeps the shortcuts of other cells while one has its drawer open", () => {
    // Given cell "b" selected while cell "a" has its settings drawer open
    renderComponent(<FakeNotebook selectedCellId="b" drawerOnCellId="a" />)

    // When the user presses Cmd+C
    fireEvent.keyDown(document.body, { key: "c", metaKey: true })

    // Then cell "b" is copied
    expect(getCopiedCells()?.cells[0].cell.id).toBe("b")
  })

  describe("on every paste entry", () => {
    // The ways to paste a cell. Each gets the cell data of the system
    // clipboard, which only a browser paste event carries.
    const PASTE_ENTRIES: [string, Paste][] = [
      [
        "Cmd+V with the menu closed",
        (systemClipboard) => {
          fireEvent.keyDown(document.body, { key: "v", metaKey: true })
          pasteFromSystemClipboard(systemClipboard)
        },
      ],
      [
        "Cmd+V in the cell menu",
        async () => {
          await userEvent.click(screen.getByText("More actions a"))
          fireEvent.keyDown(document.activeElement ?? document.body, {
            key: "v",
            metaKey: true,
          })
        },
      ],
      [
        "Paste cell below",
        async () => {
          await userEvent.click(screen.getByText("More actions a"))
          await userEvent.click(
            screen.getByRole("menuitem", { name: /^Paste cell below/ }),
          )
        },
      ],
      [
        "the Paste Cell button",
        async () => {
          await userEvent.click(
            screen.getByRole("button", { name: "Paste Cell" }),
          )
        },
      ],
    ]
    let otherTab: FakeBroadcastChannel

    beforeEach(() => {
      otherTab = new FakeBroadcastChannel(COPIED_CELLS_CHANNEL)
    })

    afterEach(() => otherTab.close())

    const pastesLastCopyOfAnyTab = async (_: string, paste: Paste) => {
      // Given cell "b" copied in this tab, then cell "c" copied in another
      // console tab, which also put it on the system clipboard
      renderComponent(<FakeNotebook selectedCellId="b" />)
      fireEvent.keyDown(document.body, { key: "c", metaKey: true })
      act(() => otherTab.postMessage(copiedElsewhere("c")))

      // When the user pastes
      await paste(copiedElsewhere("c"))

      // Then cell "c" is pasted
      expect(notebook.pasted).toEqual([["SELECT 'c'"]])
    }

    const pastesTabCopyOverOtherOrigin = async (_: string, paste: Paste) => {
      // Given cell "b" copied in this tab, then cell "c" copied in a console
      // on another origin, which reaches the system clipboard only
      renderComponent(<FakeNotebook selectedCellId="b" />)
      fireEvent.keyDown(document.body, { key: "c", metaKey: true })

      // When the user pastes
      await paste(copiedElsewhere("c"))

      // Then this tab's cell "b" is pasted
      expect(notebook.pasted).toEqual([["SELECT 'b'"]])
    }

    it.each(PASTE_ENTRIES)(
      "%s pastes the cell copied last in any console tab",
      pastesLastCopyOfAnyTab,
    )
    it.each(PASTE_ENTRIES)(
      "%s pastes this tab's copy over cells copied on another origin",
      pastesTabCopyOverOtherOrigin,
    )

    it("pastes the system clipboard's cells on Cmd+V while this tab holds no copy", () => {
      // Given no copy in this tab, as after a sign-out, and cell "c" copied
      // in a console on another origin
      act(() => authSessionState.endSession())
      renderComponent(<FakeNotebook selectedCellId="a" />)

      // When the user presses Cmd+V
      fireEvent.keyDown(document.body, { key: "v", metaKey: true })
      pasteFromSystemClipboard(copiedElsewhere("c"))

      // Then cell "c" is pasted
      expect(notebook.pasted).toEqual([["SELECT 'c'"]])
    })
  })

  describe("duplicate, cut and paste in a maximized cell", () => {
    type Edit = "duplicate" | "cut" | "paste"

    const openMenuOfA = () =>
      userEvent.click(screen.getByText("More actions a"))
    const pressInMenu = (key: string) =>
      fireEvent.keyDown(document.activeElement ?? document.body, {
        key,
        metaKey: true,
      })

    // Every way to duplicate, cut or paste with cell a selected. The cell menu
    // and the Paste Cell button are not shown in a maximized cell; they are
    // here to show that the rule covers them too.
    const ENTRIES: [string, Edit, () => unknown][] = [
      [
        "Cmd+D",
        "duplicate",
        () => fireEvent.keyDown(document.body, { key: "d", metaKey: true }),
      ],
      [
        "Duplicate in the cell menu",
        "duplicate",
        async () => {
          await openMenuOfA()
          await userEvent.click(
            screen.getByRole("menuitem", { name: /^Duplicate/ }),
          )
        },
      ],
      [
        "Cmd+D in the cell menu",
        "duplicate",
        async () => {
          await openMenuOfA()
          pressInMenu("d")
        },
      ],
      [
        "Cmd+X",
        "cut",
        () => fireEvent.keyDown(document.body, { key: "x", metaKey: true }),
      ],
      [
        "Cut cell in the cell menu",
        "cut",
        async () => {
          await openMenuOfA()
          await userEvent.click(
            screen.getByRole("menuitem", { name: /^Cut cell/ }),
          )
        },
      ],
      [
        "Cmd+X in the cell menu",
        "cut",
        async () => {
          await openMenuOfA()
          pressInMenu("x")
        },
      ],
      [
        "Cmd+V with this tab's copy",
        "paste",
        () => fireEvent.keyDown(document.body, { key: "v", metaKey: true }),
      ],
      [
        "Cmd+V with the system clipboard's cells only",
        "paste",
        () => {
          act(() => authSessionState.endSession())
          fireEvent.keyDown(document.body, { key: "v", metaKey: true })
          pasteFromSystemClipboard(copiedElsewhere("c"))
        },
      ],
      [
        "Paste cell below",
        "paste",
        async () => {
          await openMenuOfA()
          await userEvent.click(
            screen.getByRole("menuitem", { name: /^Paste cell below/ }),
          )
        },
      ],
      [
        "Cmd+V in the cell menu",
        "paste",
        async () => {
          await openMenuOfA()
          pressInMenu("v")
        },
      ],
      [
        "the Paste Cell button",
        "paste",
        () =>
          userEvent.click(screen.getByRole("button", { name: "Paste Cell" })),
      ],
    ]

    const cellIdsShown = () =>
      Array.from(
        document.querySelectorAll<HTMLElement>("[data-notebook-cell]"),
        (node) => node.dataset.cellId,
      )

    // What each edit leaves in the whole notebook, where it runs.
    const EDIT_DONE: Record<Edit, () => void> = {
      duplicate: () => expect(cellIdsShown()).toEqual(["a", "a-copy", "b"]),
      cut: () => {
        expect(cellIdsShown()).toEqual(["b"])
        expect(getCopiedCells()?.cells[0].cell.id).toBe("a")
      },
      paste: () => expect(notebook.pasted).toHaveLength(1),
    }

    const editsInWholeNotebook = async (
      _: string,
      edit: Edit,
      run: () => unknown,
    ) => {
      // Given cell a selected in the whole notebook, and cell b copied
      const warning = vi.spyOn(toast, "warning")
      setCopiedCells({ cells: [{ cell: cell("b") }] })
      renderComponent(<FakeNotebook selectedCellId="a" />)

      // When the user runs the entry
      await run()
      await nextFrame()

      // Then the edit is done, with no warning
      EDIT_DONE[edit]()
      expect(warning).not.toHaveBeenCalled()
      warning.mockRestore()
    }

    const refusesInMaximizedCell = async (
      _: string,
      edit: Edit,
      run: () => unknown,
    ) => {
      // Given cell a maximized and selected, and cell b copied
      const warning = vi.spyOn(toast, "warning")
      const copied = { cells: [{ cell: cell("b") }] }
      setCopiedCells(copied)
      renderComponent(<FakeNotebook selectedCellId="a" maximizedCellId="a" />)

      // When the user runs the entry
      await run()
      await nextFrame()

      // Then nothing changes behind the maximized cell, and the user learns
      // to restore it first, as for undo
      expect(cellIdsShown()).toEqual(["a", "b"])
      expect(notebook.pasted).toEqual([])
      if (edit === "cut") expect(getCopiedCells()).toBe(copied)
      expect(warning).toHaveBeenCalledWith(
        `Restore the maximized cell to ${edit}.`,
        expect.anything(),
      )
      warning.mockRestore()
    }

    it.each(ENTRIES)("%s runs in the whole notebook", editsInWholeNotebook)
    it.each(ENTRIES)(
      "%s does nothing in a maximized cell and says to restore it",
      refusesInMaximizedCell,
    )

    it("says to restore the cell for each edit pressed while a warning is up", async () => {
      // Given cell a maximized and selected, and cell b copied
      setCopiedCells({ cells: [{ cell: cell("b") }] })
      renderComponent(
        <>
          <FakeNotebook selectedCellId="a" maximizedCellId="a" />
          <ToastContainer />
        </>,
      )

      // When the user presses Cmd+D, Cmd+X and Cmd+V in a row
      for (const key of ["d", "x", "v"]) {
        fireEvent.keyDown(document.body, { key, metaKey: true })
      }

      // Then each key's warning shows, not only the first one's
      for (const edit of ["duplicate", "cut", "paste"]) {
        expect(
          await screen.findByText(`Restore the maximized cell to ${edit}.`),
        ).toBeInTheDocument()
      }
    })
  })

  describe("in the preview of an archived notebook", () => {
    beforeEach(() => {
      notebook.preview = true
    })

    it.each([
      ["Delete", { key: "Delete" }],
      ["Cmd+Backspace", { key: "Backspace", metaKey: true }],
      ["Cmd+X", { key: "x", metaKey: true }],
    ])(
      "keeps the selected cell on %s, as nothing there is saved",
      (_, init) => {
        // Given a preview with cell "a" selected
        renderComponent(<FakeNotebook selectedCellId="a" />)

        // When the user presses the key
        const notHandled = fireEvent.keyDown(document.body, init)

        // Then the preview keeps the cell and leaves the key alone
        expect(screen.getByText("More actions a")).toBeInTheDocument()
        expect(notHandled).toBe(true)
      },
    )

    it("neither duplicates, pastes nor undoes", () => {
      // Given a preview with cell "a" selected, an existing clipboard and a
      // change on the history
      const onPaste = vi.fn()
      const onUndo = vi.fn(nothingToStep)
      setCopiedCells({ cells: [{ cell: cell("previous") }] })
      recordUndoableChange()
      renderComponent(
        <FakeNotebook selectedCellId="a" onPaste={onPaste} onUndo={onUndo} />,
      )

      // When the user presses Cmd+D, Cmd+V and Cmd+Z
      fireEvent.keyDown(document.body, { key: "d", metaKey: true })
      fireEvent.keyDown(document.body, { key: "v", metaKey: true })
      fireEvent.keyDown(document.body, { key: "z", metaKey: true })

      // Then the cells stay as they are
      expect(screen.queryByText("More actions a-copy")).toBeNull()
      expect(document.querySelector("[data-clipboard-paste-sink]")).toBeNull()
      expect(onPaste).not.toHaveBeenCalled()
      expect(onUndo).not.toHaveBeenCalled()
    })

    it("leaves the clipboard alone even when the saved cell has focus", () => {
      const existing = { cells: [{ cell: cell("already-copied") }] }
      setCopiedCells(existing)
      renderComponent(<FakeNotebook selectedCellId="b" />)

      const notHandled = fireEvent.keyDown(document.body, {
        key: "c",
        metaKey: true,
      })

      expect(notHandled).toBe(true)
      expect(getCopiedCells()).toBe(existing)
    })
  })

  describe("in Preview", () => {
    beforeEach(() => {
      notebook.mode = "preview"
    })

    it.each([
      ["Delete", { key: "Delete" }],
      ["Cmd+Backspace", { key: "Backspace", metaKey: true }],
      ["Cmd+X", { key: "x", metaKey: true }],
      ["Cmd+D", { key: "d", metaKey: true }],
      ["Cmd+C", { key: "c", metaKey: true }],
      ["Cmd+V", { key: "v", metaKey: true }],
      ["Cmd+Z", { key: "z", metaKey: true }],
      ["Cmd+Shift+Z", { key: "z", metaKey: true, shiftKey: true }],
    ])(
      "leaves the cells, the clipboard and the history alone on %s",
      (_, init) => {
        // Given a presented notebook with cell "a" selected after a click on
        // it, a cell copied earlier and a change on the history
        const onPaste = vi.fn()
        const onUndo = vi.fn(nothingToStep)
        const existing = { cells: [{ cell: cell("already-copied") }] }
        setCopiedCells(existing)
        recordUndoableChange()
        renderComponent(
          <FakeNotebook selectedCellId="a" onPaste={onPaste} onUndo={onUndo} />,
        )
        fireEvent.pointerDown(screen.getByText("More actions a"))

        // When the user presses the key
        const notHandled = fireEvent.keyDown(document.body, init)

        // Then nothing changes, and the browser keeps the key
        expect(notHandled).toBe(true)
        expect(screen.getByText("More actions a")).toBeInTheDocument()
        expect(screen.queryByText("More actions a-copy")).toBeNull()
        expect(document.querySelector("[data-clipboard-paste-sink]")).toBeNull()
        expect(getCopiedCells()).toBe(existing)
        expect(onPaste).not.toHaveBeenCalled()
        expect(onUndo).not.toHaveBeenCalled()
      },
    )

    it("pastes nothing from the system clipboard once the notebook left Edit", () => {
      // Given Cmd+V pressed in Edit with cells only on the system clipboard,
      // as after a sign-out
      act(() => authSessionState.endSession())
      notebook.mode = "edit"
      const onPaste = vi.fn()
      renderComponent(<FakeNotebook selectedCellId="a" onPaste={onPaste} />)
      fireEvent.keyDown(document.body, { key: "v", metaKey: true })

      // When the notebook switches to Preview before the browser pastes
      notebook.mode = "preview"
      pasteFromSystemClipboard(copiedElsewhere("elsewhere"))

      // Then nothing is pasted
      expect(onPaste).not.toHaveBeenCalled()
      expect(notebook.pasted).toEqual([])
    })
  })

  describe("on a notebook the user did not open", () => {
    beforeEach(() => {
      __resetUserOpenedNotebookForTests()
    })

    it("leaves the selected cell alone until the user interacts with the notebook", () => {
      // Given a notebook brought on screen for the user, e.g. by a transfer,
      // with its stored selection
      renderComponent(<FakeNotebook selectedCellId="a" />)

      // When the user presses Delete with focus on the page
      const notHandled = fireEvent.keyDown(document.body, { key: "Delete" })

      // Then the cell stays
      expect(notHandled).toBe(true)
      expect(screen.getByText("More actions a")).toBeInTheDocument()

      // And when the user clicks into the notebook and presses Delete
      fireEvent.pointerDown(screen.getByText("More actions b"))
      fireEvent.keyDown(document.body, { key: "Delete" })

      // Then the selected cell goes
      expect(screen.queryByText("More actions a")).not.toBeInTheDocument()
    })

    it("does not count a tab opening the user moved on from before the mount", () => {
      // Given the notebook's tab opened by the user, then a click elsewhere
      // while the notebook was not on screen yet
      const elsewhere = document.createElement("button")
      document.body.append(elsewhere)
      noteUserOpenedNotebook(1)
      fireEvent.pointerDown(elsewhere)
      renderComponent(<FakeNotebook selectedCellId="a" />)

      // When the user presses Delete
      fireEvent.keyDown(document.body, { key: "Delete" })

      // Then the cell stays
      expect(screen.getByText("More actions a")).toBeInTheDocument()
      elsewhere.remove()
    })

    it("counts the tab the user opened when nothing happened before the mount", () => {
      // Given the notebook's tab opened by the user
      noteUserOpenedNotebook(1)
      renderComponent(<FakeNotebook selectedCellId="a" />)

      // When the user presses Delete
      fireEvent.keyDown(document.body, { key: "Delete" })

      // Then the selected cell goes
      expect(screen.queryByText("More actions a")).not.toBeInTheDocument()
    })
  })
})
