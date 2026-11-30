// @vitest-environment jsdom
import React, { useState } from "react"
import { act, fireEvent, screen, within } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import type { NotebookCell } from "../../../../store/notebook"
import {
  NotebookProvider,
  useNotebookActions,
  useNotebookState,
  type NotebookActions,
} from "../NotebookProvider"
import { NotebookToolbar } from "../NotebookToolbar"
import {
  __resetNotebookUndoHistoryForTests,
  peekRedoEntry,
  peekUndoEntry,
} from "../undo/notebookUndoHistory"
import { useCellResizeOrchestration } from "../cells/useCellResizeOrchestration"
import { dismissUndoToast } from "./undoToast"
import { useCellEditActions } from "./useCellEditActions"
import { useCellShortcuts } from "./useCellShortcuts"

// Every undo and redo entry (the toolbar buttons, the shortcuts and the
// delete toast's Undo) in every view of the notebook, with the real
// provider, history, edit actions, shortcuts and toolbar.

// The success toasts on screen, by id: shown until dismissed.
const toast = vi.hoisted(() => {
  const shown = new Map<string, React.ReactNode>()
  let created = 0
  return {
    shown,
    success: vi.fn((content: React.ReactNode) => {
      created += 1
      const toastId = `toast-${created}`
      shown.set(toastId, content)
      return toastId
    }),
    warning: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    dismiss: vi.fn((toastId: string) => void shown.delete(toastId)),
  }
})
vi.mock("../../../../components/Toast", () => ({ toast }))
vi.mock("../../../../store/notebookResults", () => ({
  loadSnapshotCellIds: () => Promise.resolve([]),
  deleteCellSnapshot: () => Promise.resolve(),
  loadCellSnapshot: () => Promise.resolve(undefined),
  copyNotebookSnapshots: () => Promise.resolve(0),
  pinNotebookSnapshots: vi.fn(),
  pruneToRecentNotebooks: () => Promise.resolve(),
}))
vi.mock("../useNotebookPersistence", () => ({
  useNotebookPersistence: () => ({
    persistCells: () => Promise.resolve(),
    persistImmediately: () => Promise.resolve(),
    persistDebounced: () => undefined,
  }),
}))
// The toolbar's other controls read app-wide providers; they play no part in
// the history buttons.
vi.mock("../../../../providers/EditorProvider", () => ({
  useEditor: () => ({
    activeBuffer: { id: 81, label: "Notebook" },
    buffers: [],
    duplicateNotebook: vi.fn(),
    updateBuffer: vi.fn(),
  }),
}))
vi.mock("../../../../providers/AIConversationProvider", () => ({
  useAIConversationActions: () => ({ openNotebookChat: vi.fn() }),
}))
vi.mock("../../../../providers/AIStatusProvider", () => ({
  useAIStatus: () => ({ canUse: false, status: "idle" }),
  isBlockingAIStatus: () => false,
}))
vi.mock("../globals/VariablesPopover", () => ({ VariablesPopover: () => null }))
vi.mock("../NotebookRefreshControl", () => ({
  NotebookRefreshControl: () => null,
}))
vi.mock("../NotebookViewToggle", () => ({ NotebookLayoutToggle: () => null }))

const BUFFER_ID = 81

const cell = (id: string, sizes: Partial<NotebookCell> = {}): NotebookCell => ({
  id,
  position: 0,
  value: `SELECT '${id}'`,
  ...sizes,
})

const notebook: {
  actions?: NotebookActions
  edits?: ReturnType<typeof useCellEditActions>
  cells: NotebookCell[]
  cellIds: string[]
  openDrawer?: (cellId: string | null) => void
  panesOfC?: ReturnType<typeof useCellResizeOrchestration>
} = { cells: [], cellIds: [] }

// jsdom has no layout: cell c's editor and result panes are 200 px each.
const paneOf = (height: number) => ({
  current: { getBoundingClientRect: () => ({ height }) } as HTMLDivElement,
})
const EDITOR_PANE = paneOf(200)
const RESULT_PANE = paneOf(200)

// The pane resizes of cell c, as Cell.tsx wires them.
const PanesOfC: React.FC<{ cell: NotebookCell; isMaximized: boolean }> = ({
  cell: c,
  isMaximized,
}) => {
  notebook.panesOfC = useCellResizeOrchestration({
    cell: c,
    layoutMode: "list",
    isMaximized,
    isSplit: true,
    showBottomSlot: true,
    expectingResult: false,
    editorContainerRef: EDITOR_PANE,
    resultRef: RESULT_PANE,
    getEditorContentHeight: () => null,
  })
  return null
}

// Stands in for NotebookContent in index.tsx: the shortcuts are mounted above
// the views, a maximized cell is the only one shown, and a settings drawer is
// a modal dialog in its cell. The toolbar stays here in the maximized view,
// which hides it, so the table shows that the rule covers it too.
const Notebook: React.FC = () => {
  notebook.actions = useNotebookActions()
  notebook.edits = useCellEditActions()
  const { cells, focusedCellId, maximizedCellId } = useNotebookState()
  notebook.cells = cells
  notebook.cellIds = cells.map(({ id }) => id)
  useCellShortcuts(focusedCellId)
  const [drawerCellId, setDrawerCellId] = useState<string | null>(null)
  notebook.openDrawer = setDrawerCellId
  const shown = maximizedCellId
    ? cells.filter(({ id }) => id === maximizedCellId)
    : cells
  return (
    <div data-notebook-root>
      <NotebookToolbar />
      {shown.map((c) => (
        <div key={c.id} data-notebook-cell data-cell-id={c.id} tabIndex={-1}>
          {c.id === drawerCellId && (
            <div role="dialog" aria-modal="true" aria-label="Chart settings" />
          )}
          {c.id === "c" && (
            <PanesOfC cell={c} isMaximized={maximizedCellId === "c"} />
          )}
        </div>
      ))}
    </div>
  )
}

const nextFrame = () =>
  act(
    () =>
      new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
  )

// Stands for the cell a change added, whose id the notebook generates.
const ADDED = "<added>"

type Change = {
  name: string
  make: () => void
  // The cell each step selects: the one it changed or the one in its place.
  undoSelects: string
  redoSelects: string
  // Only a delete or a cut offers an Undo on its toast.
  offersToastUndo?: true
}

const CHANGES: Change[] = [
  {
    name: "an added cell",
    make: () => notebook.actions?.addCell("a"),
    undoSelects: "b",
    redoSelects: ADDED,
  },
  {
    name: "a deleted cell",
    make: () => notebook.edits?.deleteCell("b", "menu"),
    undoSelects: "b",
    redoSelects: "c",
    offersToastUndo: true,
  },
  {
    name: "a moved cell",
    make: () => notebook.actions?.moveCellDown("a"),
    undoSelects: "a",
    redoSelects: "a",
  },
  {
    name: "a pasted cell",
    make: () =>
      notebook.edits?.pasteCells(
        { cells: [{ cell: cell("copied") }] },
        "a",
        "button",
      ),
    undoSelects: "b",
    redoSelects: ADDED,
  },
]

type Direction = "undo" | "redo"

type Entry = {
  name: string
  direction: Direction
  onToast?: true
  step: () => void
}

const historyButton = (name: "Undo" | "Redo") =>
  within(screen.getByRole("group", { name: "Notebook history" })).getByRole(
    "button",
    { name },
  )

const ENTRIES: Entry[] = [
  {
    name: "the toolbar Undo",
    direction: "undo",
    step: () => fireEvent.click(historyButton("Undo")),
  },
  {
    name: "the toolbar Redo",
    direction: "redo",
    step: () => fireEvent.click(historyButton("Redo")),
  },
  {
    name: "Cmd+Z",
    direction: "undo",
    step: () => fireEvent.keyDown(document.body, { key: "z", metaKey: true }),
  },
  {
    name: "Cmd+Shift+Z",
    direction: "redo",
    step: () =>
      fireEvent.keyDown(document.body, {
        key: "z",
        metaKey: true,
        shiftKey: true,
      }),
  },
  {
    name: "the delete toast's Undo",
    direction: "undo",
    onToast: true,
    step: () => {
      const content = [...toast.shown.values()].at(-1)
      expect(content).toBeDefined()
      const shown = renderComponent(<>{content}</>)
      fireEvent.click(within(shown.container).getByText("Undo"))
    },
  },
]

type View = {
  name: string
  enter: () => void
  // A view where a step does not act: what the step says instead, and how
  // the user leaves the view, after which the same entry acts.
  blocked?: { says: (direction: Direction) => string; leave: () => void }
}

// Cell "c" is never the changed cell, so it can be maximized or carry the
// drawer while the step targets another one.
const VIEWS: View[] = [
  { name: "the whole notebook", enter: () => undefined },
  {
    name: "a maximized cell",
    enter: () => notebook.actions?.setMaximizedCellId("c"),
    blocked: {
      says: (direction) => `Restore the maximized cell to ${direction}.`,
      leave: () => notebook.actions?.setMaximizedCellId(null),
    },
  },
  {
    name: "an open settings drawer",
    enter: () => notebook.openDrawer?.("c"),
    blocked: {
      says: (direction) => `Close the settings drawer to ${direction}.`,
      leave: () => notebook.openDrawer?.(null),
    },
  },
]

const CASES = CHANGES.flatMap((change) =>
  ENTRIES.filter((entry) => !entry.onToast || change.offersToastUndo).flatMap(
    (entry) =>
      VIEWS.map((view) => [
        `${entry.name} on ${change.name} in ${view.name}`,
        change,
        entry,
        view,
      ]),
  ),
) as [string, Change, Entry, View][]

beforeEach(() => {
  dismissUndoToast(BUFFER_ID)
  toast.shown.clear()
  vi.clearAllMocks()
  __resetNotebookUndoHistoryForTests()
  // jsdom has no layout, so no scrolling.
  Element.prototype.scrollIntoView = () => undefined
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
  }))
})

// The change the next step in the direction would act on.
const pendingEntry = (direction: Direction) =>
  direction === "undo" ? peekUndoEntry(BUFFER_ID) : peekRedoEntry(BUFFER_ID)

const mountNotebook = (cells = [cell("a"), cell("b"), cell("c")]) =>
  renderComponent(
    <NotebookProvider bufferId={BUFFER_ID} initialState={{ cells }}>
      <Notebook />
    </NotebookProvider>,
  )

describe("undo and redo entries", () => {
  it.each(CASES)("%s", async (_, change, entry, view) => {
    // Given the user's change, undone first when the entry redoes it, and the
    // notebook in the view
    mountNotebook()
    const original = notebook.cellIds
    act(() => change.make())
    const changed = notebook.cellIds
    const added = changed.find((id) => !original.includes(id))
    if (entry.direction === "redo") {
      act(() => void notebook.edits?.undo("button"))
    }
    await nextFrame()
    const beforeStep = notebook.cellIds
    const pending = pendingEntry(entry.direction)
    const toastsUp = [...toast.shown.keys()]
    act(() => view.enter())
    toast.warning.mockClear()

    // When the user steps the history from the entry
    act(() => entry.step())
    await nextFrame()

    // Then the step acts, selects the cell it changed and leaves no undo
    // toast up; or it does nothing, keeps the toast and says what to do
    // first, and once the user has left the view the same entry acts
    if (view.blocked) {
      expect(notebook.cellIds).toEqual(beforeStep)
      expect(pendingEntry(entry.direction)).toBe(pending)
      expect([...toast.shown.keys()]).toEqual(toastsUp)
      expect(toast.warning).toHaveBeenCalledWith(
        view.blocked.says(entry.direction),
        expect.anything(),
      )
      act(() => view.blocked?.leave())
      toast.warning.mockClear()
      act(() => entry.step())
      await nextFrame()
    }
    const selects =
      entry.direction === "undo" ? change.undoSelects : change.redoSelects
    expect(notebook.cellIds).toEqual(
      entry.direction === "undo" ? original : changed,
    )
    expect(document.activeElement).toHaveAttribute(
      "data-cell-id",
      selects === ADDED ? added : selects,
    )
    expect(toast.shown.size).toBe(0)
    expect(toast.warning).not.toHaveBeenCalled()
  })

  const BLOCKING_VIEWS = VIEWS.filter((view) => view.blocked).map(
    (view): [string, View] => [view.name, view],
  )

  it.each(BLOCKING_VIEWS)(
    "says nothing on Cmd+Z in %s when there is nothing to undo",
    (_, view) => {
      // Given a notebook with no change to undo, in the view
      mountNotebook()
      act(() => view.enter())

      // When the user presses Cmd+Z
      fireEvent.keyDown(document.body, { key: "z", metaKey: true })

      // Then no warning sends the user to leave the view for nothing
      expect(notebook.cellIds).toEqual(["a", "b", "c"])
      expect(toast.warning).not.toHaveBeenCalled()
    },
  )
})

// Every pane resize a maximized cell takes, and the editor share of its
// split it leaves. The split shows only in the maximized view, where undo
// does not run, so like maximizing it stays off the history.
const MAXIMIZED_PANE_CHANGES: [string, () => void, number | undefined][] = [
  // The editor dragged to 100 px of the 400 px the panes fill.
  ["a split drag", () => notebook.panesOfC?.splitResizeEnd(100), 0.25],
  ["a split reset", () => notebook.panesOfC?.resetSplit(), undefined],
  ["a size reset", () => notebook.panesOfC?.resetBottomArea(), undefined],
]

describe("pane changes in a maximized cell", () => {
  it.each(MAXIMIZED_PANE_CHANGES)(
    "%s is not an undo step after Restore",
    async (_, change, editorShare) => {
      // Given an added cell, and cell c maximized with 40% of it the editor
      mountNotebook([
        cell("a"),
        cell("b"),
        cell("c", { spotlightEditorRatio: 0.4 }),
      ])
      const original = notebook.cellIds
      act(() => void notebook.actions?.addCell("a"))
      const addition = peekUndoEntry(BUFFER_ID)
      act(() => notebook.actions?.setMaximizedCellId("c"))

      // When the user changes the panes of c, restores it and presses Cmd+Z
      act(() => change())
      const historyTop = peekUndoEntry(BUFFER_ID)
      act(() => notebook.actions?.setMaximizedCellId(null))
      act(() => {
        fireEvent.keyDown(document.body, { key: "z", metaKey: true })
      })
      await nextFrame()

      // Then the pane change is not on the history, that one press undoes the
      // add, and c keeps the split the user set
      expect(historyTop).toBe(addition)
      expect(notebook.cellIds).toEqual(original)
      expect(
        notebook.cells.find(({ id }) => id === "c")?.spotlightEditorRatio,
      ).toBe(editorShare)
      expect(toast.warning).not.toHaveBeenCalled()
    },
  )
})
