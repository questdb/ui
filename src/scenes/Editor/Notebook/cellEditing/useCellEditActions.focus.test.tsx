// @vitest-environment jsdom
import "../../../../test/fakeBroadcastChannel"
import React, { useMemo, useRef, useState } from "react"
import { act, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import { Button, DropdownMenu } from "../../../../components"
import type { NotebookCell, NotebookSettings } from "../../../../store/notebook"
import type { NotebookActions } from "../NotebookProvider"
import type { HistoryStep } from "../undo/stepUndoHistory"
import {
  __resetNotebookUndoHistoryForTests,
  peekUndoEntry,
  recordUndoEntry,
  settleUndo,
} from "../undo/notebookUndoHistory"
import { setCopiedCells } from "./copiedCellsStore"
import { CellEditMenuItems, keepFocusInAnotherCell } from "./CellEditMenuItems"
import { useCellEditActions } from "./useCellEditActions"

// Every edit action that selects a cell once it is done, and where focus is
// then: on that cell, unless the user moved on after it started, e.g. clicked
// into an editor or started a newer action.

const BUFFER_ID = 1

const notebook = vi.hoisted(() => ({
  actions: null as Partial<NotebookActions> | null,
  edits: null as ReturnType<typeof useCellEditActions> | null,
  selectedCellId: null as string | null,
  // How the notebook shows its cells: a list, or a grid and its layout.
  settings: {} as NotebookSettings,
  // What the next undo or redo does.
  historyStep: { kind: "empty" } as HistoryStep,
  // Ends the copy of a duplicated cell's stored rows, which takes as long as
  // the test says.
  finishDuplicate: undefined as (() => Promise<string>) | undefined,
  // Ends that copy as the notebook does when React renders the copy's cell
  // list later: the duplicate is done first, and commit renders the copy.
  finishDuplicateBeforeRender: undefined as (() => () => void) | undefined,
}))

vi.mock("../NotebookProvider", () => ({
  useNotebookActions: () => notebook.actions,
  useNotebookBufferId: () => BUFFER_ID,
  useNotebookPreview: () => false,
  useCanEditStructure: () => true,
}))
vi.mock("../../../../components/Toast", () => ({
  toast: {
    success: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    dismiss: vi.fn(),
  },
}))
vi.mock("../../../../modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const cell = (id: string): NotebookCell => ({
  id,
  position: 0,
  value: `SELECT '${id}'`,
})

const insertAfter = (cellIds: string[], afterCellId: string, newId: string) =>
  cellIds.flatMap((id) => (id === afterCellId ? [id, newId] : [id]))

// The cell's menu, which keeps focus where an action put it on close, as
// CellToolbar's does.
const CellMenu: React.FC<{ cellId: string }> = ({ cellId }) => {
  const [open, setOpen] = useState(false)

  return (
    <DropdownMenu.Root open={open} onOpenChange={setOpen}>
      <DropdownMenu.Trigger asChild>
        <Button>{`More actions ${cellId}`}</Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content onCloseAutoFocus={keepFocusInAnotherCell(cellId)}>
          <CellEditMenuItems
            cellId={cellId}
            showDuplicate
            showCopy
            showCut
            showPaste
            showDelete
            onClose={() => setOpen(false)}
          />
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}

// Cells a, b and c, each with an editor and a menu. Focus landing in a cell
// selects it, as in Cell.tsx.
const FakeNotebook: React.FC = () => {
  const [cellIds, setCellIds] = useState(["a", "b", "c"])
  const [selectedCellId, setSelectedCellId] = useState<string | null>(null)
  const cellIdsRef = useRef(cellIds)
  cellIdsRef.current = cellIds
  notebook.selectedCellId = selectedCellId

  // An undo or redo that removes cells takes them out, as the notebook does.
  const stepHistory = (): HistoryStep => {
    const step = notebook.historyStep
    if (step.kind === "removed") {
      setCellIds((previous) =>
        previous.filter((id) => !step.cellIds.includes(id)),
      )
    }
    return step
  }

  notebook.actions = useMemo<Partial<NotebookActions>>(
    () => ({
      getCellsSnapshot: () => cellIdsRef.current.map(cell),
      getSettings: () => notebook.settings,
      deleteCell: (cellId) => {
        setCellIds((previous) => previous.filter((id) => id !== cellId))
        recordUndoEntry(BUFFER_ID, { change: "remove", placements: [] })
      },
      duplicateCell: (cellId) => {
        const copyId = `${cellId}-copy`
        let resolveCopy: (id: string) => void = () => undefined
        const copied = new Promise<string>((resolve) => {
          resolveCopy = resolve
        })
        const commit = () =>
          setCellIds((previous) => insertAfter(previous, cellId, copyId))
        notebook.finishDuplicate = () => {
          commit()
          resolveCopy(copyId)
          return copied
        }
        notebook.finishDuplicateBeforeRender = () => {
          resolveCopy(copyId)
          return commit
        }
        return copied
      },
      pasteCells: (afterCellId) => {
        setCellIds((previous) =>
          insertAfter(previous, afterCellId ?? "c", "pasted"),
        )
        return ["pasted"]
      },
      undo: stepHistory,
      redo: stepHistory,
      setFocusedCell: setSelectedCellId,
      getMaximizedCellId: () => null,
      canEditStructure: () => true,
    }),
    [],
  )
  notebook.edits = useCellEditActions()

  return (
    <div data-notebook-root>
      {cellIds.map((id) => (
        <div
          key={id}
          data-notebook-cell
          data-cell-id={id}
          tabIndex={-1}
          onFocusCapture={() => setSelectedCellId(id)}
        >
          <textarea aria-label={`Editor ${id}`} />
          <CellMenu cellId={id} />
        </div>
      ))}
    </div>
  )
}

const wrapperOf = (cellId: string) =>
  document.querySelector<HTMLElement>(`[data-cell-id="${cellId}"]`)

// The frames the page asked for. Each runs when the test says, before or
// after a pending timeout such as the menu giving focus back, whatever time
// the renders took; jsdom would run it 16 ms after it was asked for.
let requestedFrames: FrameRequestCallback[] = []

const nextFrame = () =>
  act(() => {
    const frame = requestedFrames
    requestedFrames = []
    frame.forEach((callback) => callback(performance.now()))
  })

const finishPendingDuplicate = () =>
  act(async () => {
    await notebook.finishDuplicate?.()
  })

// Radix gives focus back to the menu's button in a timeout once it closes.
const menuGivesFocusBack = () =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))

// The user's click: a pointer press that puts focus there. No delay, so it
// lands before the frame in which a pending action selects its cell.
const clickInto = (element: Element) =>
  userEvent.setup({ delay: null }).click(element)

// The browser delivers a key to the open menu's document listener outside
// React's event system, so React renders the menu's close only after that
// listener has started the action the key runs. act renders it there too.
const pressInOpenMenu = (init: KeyboardEventInit) => {
  const target = document.activeElement ?? document.body
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        ...init,
      }),
    )
  })
}

const copiedCell = { cells: [{ cell: cell("copied") }] }

// A change on the history, so an undo or a redo has something to step.
const recordChange = (direction: "undo" | "redo", step: HistoryStep) => {
  notebook.historyStep = step
  recordUndoEntry(BUFFER_ID, { change: "insert", placements: [] })
  if (direction === "redo") {
    settleUndo(BUFFER_ID, peekUndoEntry(BUFFER_ID), new Set())
  }
}

type EditActions = ReturnType<typeof useCellEditActions>

type SelectingAction = {
  name: string
  prepare?: () => void
  run: (edits: EditActions) => unknown
  // The cell the action selects when it is done.
  selects: string
  // The action removes cell b, so the cell it selects is the one the user
  // sees take b's place.
  removesB?: true
}

// Every action useCellEditActions returns, with each way it selects a cell.
// Copy selects nothing, and the shortcuts run the actions listed here.
const SELECTING_ACTIONS: Record<keyof EditActions, SelectingAction[]> = {
  copyCell: [],
  runCellShortcut: [],
  duplicateCell: [
    {
      name: "a duplicate of b",
      run: (edits) => edits.duplicateCell("b", "shortcut"),
      selects: "b-copy",
    },
  ],
  deleteCell: [
    {
      name: "a delete of b",
      run: (edits) => edits.deleteCell("b", "shortcut"),
      selects: "c",
      removesB: true,
    },
  ],
  cutCell: [
    {
      name: "a cut of b",
      run: (edits) => edits.cutCell("b", "shortcut"),
      selects: "c",
      removesB: true,
    },
  ],
  pasteCells: [
    {
      name: "a paste below b",
      run: (edits) => edits.pasteCells(copiedCell, "b", "button"),
      selects: "pasted",
    },
  ],
  undo: [
    {
      name: "an undo that brings back b",
      prepare: () => recordChange("undo", { kind: "inserted", cellIds: ["b"] }),
      run: (edits) => edits.undo("button"),
      selects: "b",
    },
    {
      name: "an undo that removes b",
      prepare: () =>
        recordChange("undo", {
          kind: "removed",
          cellIds: ["b"],
        }),
      run: (edits) => edits.undo("button"),
      selects: "c",
      removesB: true,
    },
  ],
  redo: [
    {
      name: "a redo that moves b",
      prepare: () =>
        recordChange("redo", {
          kind: "arranged",
          cellIds: ["b"],
          arrangement: { order: ["a", "b", "c"] },
        }),
      run: (edits) => edits.redo("button"),
      selects: "b",
    },
    {
      name: "a redo that removes b",
      prepare: () =>
        recordChange("redo", {
          kind: "removed",
          cellIds: ["b"],
        }),
      run: (edits) => edits.redo("button"),
      selects: "c",
      removesB: true,
    },
  ],
}

const CASES = Object.values(SELECTING_ACTIONS)
  .flat()
  .map((action): [string, SelectingAction] => [action.name, action])

// Starts the action from cell b, which has focus, and ends it: a duplicate
// once the test lets its copy finish, every other one on the next frame.
const startFromCellB = (action: SelectingAction) => {
  renderComponent(<FakeNotebook />)
  act(() => wrapperOf("b")?.focus())
  action.prepare?.()
  let done: unknown
  act(() => {
    done = action.run(notebook.edits as EditActions)
  })
  return async () => {
    await finishPendingDuplicate()
    await act(async () => {
      await done
    })
    nextFrame()
  }
}

beforeEach(() => {
  requestedFrames = []
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    requestedFrames.push(callback),
  )
  __resetNotebookUndoHistoryForTests()
  notebook.historyStep = { kind: "empty" }
  notebook.settings = {}
  notebook.finishDuplicate = undefined
  notebook.finishDuplicateBeforeRender = undefined
  Element.prototype.scrollIntoView = () => undefined
  Object.defineProperty(document, "execCommand", {
    value: vi.fn(() => true),
    configurable: true,
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("useCellEditActions focus", () => {
  it("lists every action useCellEditActions returns", () => {
    // Given the edit actions of a notebook
    renderComponent(<FakeNotebook />)

    // When the table is checked against them
    const listed = Object.keys(SELECTING_ACTIONS).sort()

    // Then each action has its row, so a new one says how it selects
    expect(Object.keys(notebook.edits ?? {}).sort()).toEqual(listed)
  })

  it.each(CASES)(
    "%s selects its cell and gives it focus",
    async (_, action) => {
      // Given the action started from cell b
      const finish = startFromCellB(action)

      // When it is done, focus still where it was
      await finish()

      // Then the cell it acted on is selected and has focus
      expect(notebook.selectedCellId).toBe(action.selects)
      expect(document.activeElement).toBe(wrapperOf(action.selects))
    },
  )

  it.each(CASES)(
    "%s leaves focus in the editor the user clicked into before it was done",
    async (_, action) => {
      // Given the action started from cell b
      const finish = startFromCellB(action)

      // When the user clicks into the editor of cell a before it is done
      const editor = screen.getByRole("textbox", { name: "Editor a" })
      await clickInto(editor)
      await finish()

      // Then the editor keeps focus and its cell stays selected
      expect(document.activeElement).toBe(editor)
      expect(notebook.selectedCellId).toBe("a")
    },
  )

  // How the notebook shows cells a, b and c, and the cell the user then sees
  // take b's place: the one after it, else the one before. A grid shows the
  // cells where its layout puts them, here c dragged above a and b.
  const REMOVAL_VIEWS: [string, NotebookSettings, string][] = [
    ["a list", { layoutMode: "list" }, "c"],
    [
      "a grid laid out as c, a, b",
      {
        layoutMode: "grid",
        layout: [
          { i: "c", x: 0, y: 0, w: 12, h: 10 },
          { i: "a", x: 0, y: 10, w: 12, h: 10 },
          { i: "b", x: 0, y: 20, w: 12, h: 10 },
        ],
      },
      "a",
    ],
  ]

  const REMOVAL_CASES = CASES.filter(([, action]) => action.removesB).flatMap(
    ([name, action]) =>
      REMOVAL_VIEWS.map(
        ([view, settings, selects]): [
          string,
          string,
          SelectingAction,
          NotebookSettings,
          string,
        ] => [name, view, action, settings, selects],
      ),
  )

  it.each(REMOVAL_CASES)(
    "%s in %s selects the cell the user sees in its place, scrolled into view",
    async (_, __, action, settings, selects) => {
      // Given cells a, b and c shown in the view, and cell b focused
      notebook.settings = settings
      const scrolledIntoView: (string | null)[] = []
      Element.prototype.scrollIntoView = function (this: Element) {
        scrolledIntoView.push(this.getAttribute("data-cell-id"))
      }
      const finish = startFromCellB(action)

      // When the action is done
      await finish()

      // Then the cell the user sees in b's place is selected, has focus and
      // is scrolled into view, so the next shortcut acts on a cell in sight
      expect(notebook.selectedCellId).toBe(selects)
      expect(document.activeElement).toBe(wrapperOf(selects))
      expect(scrolledIntoView).toEqual([selects])
    },
  )

  it("keeps the selection of a paste made while a duplicate copied its rows", async () => {
    // Given a duplicate of cell b started from it
    const finish = startFromCellB(SELECTING_ACTIONS.duplicateCell[0])

    // When the user pastes below cell c before the duplicate is done
    act(() => notebook.edits?.pasteCells(copiedCell, "c", "shortcut"))
    nextFrame()
    await finish()

    // Then the pasted cell, the newer one, keeps selection and focus
    expect(notebook.selectedCellId).toBe("pasted")
    expect(document.activeElement).toBe(wrapperOf("pasted"))
  })

  it("selects the copy of a duplicate that React renders after the next frame", async () => {
    // Given a duplicate of cell b started from it
    renderComponent(<FakeNotebook />)
    act(() => wrapperOf("b")?.focus())
    let done: Promise<void> | undefined
    act(() => {
      done = notebook.edits?.duplicateCell("b", "shortcut")
    })

    // When the duplicate is done, and the next frame comes before React
    // renders the copy
    const renderCopy = notebook.finishDuplicateBeforeRender?.()
    await act(async () => {
      await done
    })
    nextFrame()
    act(() => renderCopy?.())
    nextFrame()

    // Then the copy is selected and has focus, so the next shortcut acts on
    // it and not on cell b
    expect(notebook.selectedCellId).toBe("b-copy")
    expect(document.activeElement).toBe(wrapperOf("b-copy"))
  })

  it("selects the cell of the newer of two actions done in one frame", () => {
    // Given cell b focused
    renderComponent(<FakeNotebook />)
    act(() => wrapperOf("b")?.focus())

    // When the user deletes b and pastes below a before the next frame
    act(() => {
      notebook.edits?.deleteCell("b", "shortcut")
      notebook.edits?.pasteCells(copiedCell, "a", "shortcut")
    })
    nextFrame()

    // Then the pasted cell is selected and has focus, not the one in b's place
    expect(notebook.selectedCellId).toBe("pasted")
    expect(document.activeElement).toBe(wrapperOf("pasted"))
  })

  type MenuAction = {
    item: RegExp
    shortcut: KeyboardEventInit
    // The cell the action selects when it is done.
    selects: string
  }

  // Every item of the cell menu that selects a cell. Copy selects nothing.
  const MENU_ACTIONS: Record<string, MenuAction> = {
    Duplicate: {
      item: /^Duplicate/,
      shortcut: { key: "d", ctrlKey: true },
      selects: "b-copy",
    },
    "Cut cell": {
      item: /^Cut cell/,
      shortcut: { key: "x", ctrlKey: true },
      selects: "c",
    },
    "Paste cell below": {
      item: /^Paste cell below/,
      shortcut: { key: "v", ctrlKey: true },
      selects: "pasted",
    },
    Delete: {
      item: /^Delete/,
      shortcut: { key: "Delete" },
      selects: "c",
    },
  }

  // Each way to run a menu action while the menu is open.
  const MENU_PICKS: Record<
    string,
    (action: MenuAction) => Promise<void> | void
  > = {
    "its item clicked": (action) =>
      userEvent.click(screen.getByRole("menuitem", { name: action.item })),
    "its shortcut pressed": (action) => pressInOpenMenu(action.shortcut),
  }

  const MENU_CASES = Object.entries(MENU_ACTIONS).flatMap(([name, action]) =>
    Object.entries(MENU_PICKS).map(
      ([pick, run]): [string, string, MenuAction, typeof run] => [
        name,
        pick,
        action,
        run,
      ],
    ),
  )

  it("lists every item of the cell menu that selects a cell", async () => {
    // Given the menu of cell b open, and a copied cell
    setCopiedCells(copiedCell)
    renderComponent(<FakeNotebook />)
    await userEvent.click(screen.getByText("More actions b"))

    // When its items are checked against the table
    const unlisted = screen
      .getAllByRole("menuitem")
      .map((item) => item.textContent ?? "")
      .filter(
        (name) =>
          !name.startsWith("Copy cell") &&
          !Object.values(MENU_ACTIONS).some(({ item }) => item.test(name)),
      )

    // Then each one has its row, so a new one says what it selects
    expect(unlisted).toEqual([])
  })

  it.each(MENU_CASES)(
    "%s from the cell menu, %s, gives focus to the cell it selects",
    async (_, __, action, pick) => {
      // Given the menu of cell b open, and a copied cell
      setCopiedCells(copiedCell)
      renderComponent(<FakeNotebook />)
      await userEvent.click(screen.getByText("More actions b"))

      // When the user runs the action, and the menu gives focus back to its
      // button before the action selects its cell
      await pick(action)
      await menuGivesFocusBack()
      await finishPendingDuplicate()
      nextFrame()

      // Then the cell the action selects has focus
      expect(notebook.selectedCellId).toBe(action.selects)
      expect(document.activeElement).toBe(wrapperOf(action.selects))
    },
  )

  it("keeps focus on the cell a paste from the cell menu selected before the menu gave focus back", async () => {
    // Given the menu of cell b open, and a copied cell
    setCopiedCells(copiedCell)
    renderComponent(<FakeNotebook />)
    await userEvent.click(screen.getByText("More actions b"))

    // When the user presses Cmd/Ctrl+V in it, and the paste selects its cell
    // in a frame that comes before the menu gives focus back to its button,
    // as when rendering the pasted cell takes longer than a frame
    pressInOpenMenu(MENU_ACTIONS["Paste cell below"].shortcut)
    nextFrame()
    await menuGivesFocusBack()

    // Then the pasted cell keeps selection and focus
    expect(notebook.selectedCellId).toBe("pasted")
    expect(document.activeElement).toBe(wrapperOf("pasted"))
  })

  it.each(Object.entries(MENU_PICKS))(
    "leaves focus in the editor the user clicked into before a duplicate from the menu, %s, was done",
    async (_, pick) => {
      // Given a duplicate of cell b run from its menu, which gave focus back
      // to its button
      renderComponent(<FakeNotebook />)
      await userEvent.click(screen.getByText("More actions b"))
      await pick(MENU_ACTIONS.Duplicate)
      await menuGivesFocusBack()

      // When the user clicks into the editor of cell a before it is done
      const editor = screen.getByRole("textbox", { name: "Editor a" })
      await clickInto(editor)
      await finishPendingDuplicate()
      nextFrame()

      // Then the editor keeps focus and its cell stays selected
      expect(document.activeElement).toBe(editor)
      expect(notebook.selectedCellId).toBe("a")
    },
  )
})
