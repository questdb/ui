// @vitest-environment jsdom
import "../../../test/fakeBroadcastChannel"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { rootReducer } from "../../../store"
import React from "react"
import { act, fireEvent, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../test/component"
import type {
  NotebookCell,
  NotebookViewState,
  SingleQueryResult,
} from "../../../store/notebook"
import type { NotebookResultSnapshot } from "../../../store/notebookResults"
import { useCellResultHydrationEngine } from "./resultHydration/CellResultHydrationContext"
import { useCellVirtualizationEngine } from "./cellVirtualization/CellVirtualizationContext"
import type { StoreDocumentOptions } from "./useNotebookPersistence"
import {
  NotebookProvider,
  useNotebookActions,
  type NotebookActions,
} from "./NotebookProvider"
import { useNotebookState } from "../../../test/notebookState"
import { saveNotebookColumnLayout } from "./notebookColumnLayoutStore"
import {
  __resetNotebookUndoHistoryForTests,
  peekRedoEntry,
  peekUndoEntry,
  recordUndoEntry,
} from "./undo/notebookUndoHistory"
import { useCellEditActions } from "./cellEditing/useCellEditActions"
import { getCopiedCells, setCopiedCells } from "./cellEditing/copiedCellsStore"
import { on as onUserAction } from "../../../utils/notebooks/notebookAIBridge"
import type { NotebookMode } from "../../../store/notebook"
import { dismissUndoToast } from "./cellEditing/undoToast"
import { dispatchTool } from "../../../utils/tools/dispatch"
import { appendCellToNotebook } from "../../../utils/notebooks/appendCellToNotebook"
import {
  moveCellDownTransition,
  withBoundNotebook,
} from "../../../utils/notebooks/notebookController"

const toast = vi.hoisted(() => ({
  success: vi.fn((_content: React.ReactNode) => "undo-toast"),
  warning: vi.fn(),
  dismiss: vi.fn(),
}))
vi.mock("../../../components/Toast", () => ({ toast }))

// The provider's own wiring of delete and undo, with storage replaced: the
// snapshot index, the document writes and the column layouts.
const storage = vi.hoisted(() => ({
  snapshotCellIds: [] as string[],
  snapshots: new Map<string, NotebookResultSnapshot>(),
  deleteCellSnapshot: vi.fn(() => Promise.resolve()),
  // Resolves to the number of stored results copied to the new cell ids.
  copyNotebookSnapshots: vi.fn(
    (
      _fromBufferId: number,
      _toBufferId: number,
      _newCellIds: Map<string, string>,
    ): Promise<number> => Promise.resolve(0),
  ),
  removeNotebookCellLayouts: vi.fn(),
  persisted: undefined as Promise<void> | undefined,
}))

vi.mock("../../../store/notebookResults", () => ({
  loadSnapshotCellIds: () => Promise.resolve(storage.snapshotCellIds),
  deleteCellSnapshot: storage.deleteCellSnapshot,
  loadCellSnapshot: (_bufferId: number, cellId: string) =>
    Promise.resolve(storage.snapshots.get(cellId)),
  copyNotebookSnapshots: storage.copyNotebookSnapshots,
  pinNotebookSnapshots: vi.fn(),
  pruneToRecentNotebooks: () => Promise.resolve(),
}))
vi.mock("./useNotebookPersistence", () => ({
  useNotebookPersistence: () => ({
    persistCells: () => Promise.resolve(),
    persistImmediately: () =>
      storage.persisted === undefined ? Promise.resolve() : storage.persisted,
    persistDebounced: () => undefined,
    setVariableSettingsReader: () => undefined,
    storeDocument: async (
      build: () => NotebookViewState,
      { onAccepted }: StoreDocumentOptions,
    ) => {
      build()
      onAccepted?.()
      await storage.persisted
      return { kind: "stored" }
    },
  }),
}))
vi.mock("./notebookColumnLayoutStore", async (importActual) => ({
  ...(await importActual<typeof import("./notebookColumnLayoutStore")>()),
  removeNotebookCellLayouts: storage.removeNotebookCellLayouts,
}))

const BUFFER_ID = 41

const cell = (id: string): NotebookCell => ({
  id,
  position: 0,
  value: `SELECT '${id}'`,
})

const probe: {
  actions?: NotebookActions
  cellIds?: string[]
  cells?: NotebookCell[]
  hydration?: ReturnType<typeof useCellResultHydrationEngine>
  virtualization?: ReturnType<typeof useCellVirtualizationEngine>
  edits?: ReturnType<typeof useCellEditActions>
} = {}

const Probe = () => {
  probe.actions = useNotebookActions()
  probe.edits = useCellEditActions()
  probe.cells = useNotebookState().cells
  probe.cellIds = probe.cells.map((c) => c.id)
  // Stand in for a cell entering the viewport, which loads its result.
  probe.hydration = useCellResultHydrationEngine()
  probe.virtualization = useCellVirtualizationEngine()
  return null
}

const storedRows = (query: string): SingleQueryResult => ({
  type: "dql",
  query,
  columns: [{ name: "x", type: "INT" }],
  dataset: [[42]],
  count: 1,
  fetchedAt: 500,
})

const mountNotebook = (cells: NotebookCell[], preview = false) =>
  renderComponent(
    <Provider store={createStore(rootReducer)}>
      <NotebookProvider
        bufferId={BUFFER_ID}
        initialState={{ cells }}
        preview={preview}
      >
        <Probe />
      </NotebookProvider>
    </Provider>,
  )

// Holds every document write until the returned release is called.
const holdDocumentWrites = () => {
  let release!: () => void
  storage.persisted = new Promise<void>((resolve) => {
    release = resolve
  })
  return () => {
    storage.persisted = undefined
    release()
  }
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

const startAgentMove = async (cellId: string) => {
  let response!: ReturnType<typeof dispatchTool>
  await act(async () => {
    response = dispatchTool(
      "move_cell_down",
      { buffer_id: BUFFER_ID, cell_id: cellId },
      {} as Parameters<typeof dispatchTool>[2],
      () => undefined,
      { grantSchemaAccess: true, read: true, write: true },
      () => Promise.resolve({ query: "", columns: [], timestamp: 0 }),
    )
    await flushMicrotasks()
  })
  return { response }
}

// Every way a user change goes on the undo history, made on cells a, b and
// c. A change may return a promise that settles once it is saved.
type UserChange = (actions: NotebookActions) => unknown

const USER_CHANGES: [string, UserChange][] = [
  ["Add Cell", (actions) => actions.addCell()],
  [
    "Paste cell below",
    (actions) =>
      actions.pasteCells("c", [{ cell: { ...cell("copied"), value: "" } }]),
  ],
  ["Duplicate", (actions) => actions.duplicateCell("c")],
  ["Delete", (actions) => actions.deleteCell("b")],
  ["Move down", (actions) => actions.moveCellDown("b")],
  [
    "Resize",
    (actions) =>
      actions.arrange(["c"], () =>
        actions.updateCell("c", { topHeight: 240, topResized: true }),
      ),
  ],
  ["Query Picker add", () => appendCellToNotebook(BUFFER_ID, "SELECT 42")],
]

const makeUserChange = async (change: UserChange) => {
  let saved: unknown
  await act(async () => {
    saved = change(probe.actions as NotebookActions)
    // A change that awaits before it commits, e.g. Duplicate, commits here.
    await flushMicrotasks()
  })
  return { saved }
}

beforeEach(() => {
  dismissUndoToast(BUFFER_ID)
  vi.clearAllMocks()
  storage.persisted = undefined
  __resetNotebookUndoHistoryForTests()
  localStorage.clear()
  storage.snapshotCellIds = []
  storage.snapshots.clear()
  storage.deleteCellSnapshot.mockClear()
  storage.removeNotebookCellLayouts.mockClear()
})

// Undo order equals commit order: a change goes on the history in the commit
// that makes it, whenever its document write completes.
describe("NotebookProvider undo order across pending writes", () => {
  const clearedByLaterAgentEdit = async (
    _route: string,
    change: UserChange,
  ) => {
    // Given a user change on the undo history whose document write is
    // still pending
    mountNotebook(["a", "b", "c"].map((id) => ({ ...cell(id), value: "" })))
    const releaseWrites = holdDocumentWrites()
    const { saved: userSave } = await makeUserChange(change)
    expect(peekUndoEntry(BUFFER_ID)).toBeDefined()

    // When an agent edit commits before that write completes, and then
    // both writes complete
    const { response: agentEdit } = await startAgentMove("a")
    releaseWrites()
    await act(async () => {
      await userSave
      expect((await agentEdit).is_error).toBeFalsy()
    })
    const afterAgentEdit = probe.cellIds

    // Then Undo has nothing to step back over the agent's edit
    let step: ReturnType<NotebookActions["undo"]> | undefined
    act(() => {
      step = probe.actions?.undo()
    })
    expect(step).toEqual({ kind: "empty" })
    expect(probe.cellIds).toEqual(afterAgentEdit)
  }

  it.each(USER_CHANGES)(
    "clears a %s made before an agent edit while its write is pending",
    clearedByLaterAgentEdit,
  )

  const undoneAfterLaterAddCell = async (
    _route: string,
    change: UserChange,
  ) => {
    // Given a user change whose document write is still pending, then a cell
    // added with Add Cell
    mountNotebook(["a", "b", "c"].map((id) => ({ ...cell(id), value: "" })))
    const releaseWrites = holdDocumentWrites()
    const { saved: userSave } = await makeUserChange(change)
    const afterChange = probe.cellIds
    let added = ""
    act(() => {
      added = probe.actions?.addCell() ?? ""
    })
    releaseWrites()
    await act(async () => {
      await userSave
    })

    // When the user clicks Undo
    let step: ReturnType<NotebookActions["undo"]> | undefined
    act(() => {
      step = probe.actions?.undo()
    })

    // Then the later Add Cell is undone first
    expect(step).toMatchObject({ kind: "removed", cellIds: [added] })
    expect(probe.cellIds).toEqual(afterChange)
  }

  it.each(USER_CHANGES)(
    "undoes an Add Cell made while a %s was saving before it",
    undoneAfterLaterAddCell,
  )
})

// A closed notebook is never saved again, so the undo history, which outlives
// it, takes nothing that reaches it late.
describe("NotebookProvider undo once the notebook closed", () => {
  // A deleted cell d on Undo and an undone Add Cell on Redo. The notebook as
  // saved is a, b and c.
  const mountWithUndoAndRedo = () => {
    const view = mountNotebook([cell("a"), cell("b"), cell("c"), cell("d")])
    act(() => probe.actions?.deleteCell("d"))
    let added = ""
    act(() => {
      added = probe.actions?.addCell() ?? ""
    })
    act(() => {
      probe.actions?.undo()
    })
    return {
      view,
      added,
      undo: peekUndoEntry(BUFFER_ID),
      redo: peekRedoEntry(BUFFER_ID),
    }
  }

  // The user comes back to the notebook as it was saved.
  const reopenSavedNotebook = () =>
    mountNotebook([cell("a"), cell("b"), cell("c")])

  // Closes the notebook before the change commits. The change reaches it
  // through the handlers it took while the notebook was open, as a change that
  // finishes after an await does; a change that first awaits the open
  // notebook, e.g. a Query Picker add, is started before it closes.
  const makeUserChangeOnClosingNotebook = async (
    change: UserChange,
    closeNotebook: () => void,
  ) => {
    let closed = false
    const close = () => {
      if (closed) return
      closed = true
      closeNotebook()
    }
    const openActions = probe.actions as NotebookActions
    const actions = Object.fromEntries(
      Object.entries(openActions).map(([name, action]) => [
        name,
        (...args: unknown[]) => {
          close()
          return (action as (...args: unknown[]) => unknown)(...args)
        },
      ]),
    ) as NotebookActions
    const saved = change(actions)
    close()
    await act(async () => {
      await flushMicrotasks()
      await saved
    })
  }

  // Redo brings the added cell back, then Undo takes it away and the delete.
  const expectUndoAndRedoAsSaved = (added: string) => {
    act(() => {
      probe.actions?.redo()
    })
    expect(probe.cellIds).toEqual(["a", "b", "c", added])
    act(() => {
      probe.actions?.undo()
    })
    act(() => {
      probe.actions?.undo()
    })
    expect(probe.cellIds).toEqual(["a", "b", "c", "d"])
  }

  it.each(USER_CHANGES)(
    "keeps Undo and Redo when the notebook closes before a %s commits",
    async (_route, change) => {
      // Given a delete on Undo and an undone Add Cell on Redo
      const { view, added, undo, redo } = mountWithUndoAndRedo()

      // When the user switches to another tab before the change commits, and
      // comes back
      await makeUserChangeOnClosingNotebook(change, view.unmount)
      reopenSavedNotebook()

      // Then the change is not on the history, which keeps the added cell's
      // stored rows, and Undo and Redo act on the notebook as saved
      expect(peekUndoEntry(BUFFER_ID)).toBe(undo)
      expect(peekRedoEntry(BUFFER_ID)).toBe(redo)
      expect(storage.deleteCellSnapshot).not.toHaveBeenCalledWith(
        BUFFER_ID,
        added,
      )
      expectUndoAndRedoAsSaved(added)
    },
  )

  it("drops a Duplicate whose stored rows finish copying after a tab switch", async () => {
    // Given a delete on Undo, an undone Add Cell on Redo, and a Duplicate of b
    // whose stored rows are being copied
    const { view, added, undo, redo } = mountWithUndoAndRedo()
    let finishCopy!: (copied: number) => void
    storage.copyNotebookSnapshots.mockImplementationOnce(
      () =>
        new Promise<number>((resolve) => {
          finishCopy = resolve
        }),
    )
    let duplicated!: Promise<string>
    await act(async () => {
      duplicated = (probe.actions as NotebookActions).duplicateCell("b")
      await flushMicrotasks()
    })
    const [copyId] = storage.copyNotebookSnapshots.mock.calls[0][2].values()

    // When the user switches to another tab and back before the copy ends
    view.unmount()
    reopenSavedNotebook()
    await act(async () => {
      finishCopy(1)
      await duplicated
    })

    // Then no duplicate is made, its copied rows go, and the history is as
    // it was, so Undo and Redo act on the notebook as saved
    expect(await duplicated).toBe("")
    expect(probe.cellIds).toEqual(["a", "b", "c"])
    expect(storage.deleteCellSnapshot).toHaveBeenCalledWith(BUFFER_ID, copyId)
    expect(peekUndoEntry(BUFFER_ID)).toBe(undo)
    expect(peekRedoEntry(BUFFER_ID)).toBe(redo)
    expect(storage.deleteCellSnapshot).not.toHaveBeenCalledWith(
      BUFFER_ID,
      added,
    )
    expectUndoAndRedoAsSaved(added)
  })

  it("keeps Undo and Redo when an agent edit commits after the notebook closed", async () => {
    // Given a delete on Undo and an undone Add Cell on Redo
    const { view, undo, redo } = mountWithUndoAndRedo()

    // When an agent edit bound to the open notebook commits after the user
    // switched to another tab
    const agentEdit = withBoundNotebook(BUFFER_ID, (controller) =>
      controller.mutate((parts) => ({
        ...moveCellDownTransition(parts, BUFFER_ID, "a"),
        clearUndoHistory: true,
      })),
    )
    view.unmount()
    await act(async () => {
      await agentEdit
    })

    // Then the history is as it was
    expect(peekUndoEntry(BUFFER_ID)).toBe(undo)
    expect(peekRedoEntry(BUFFER_ID)).toBe(redo)
  })

  it("steps nothing when Undo or Redo reaches the notebook after it closed", () => {
    // Given a delete on Undo and an undone Add Cell on Redo
    const { view, undo, redo } = mountWithUndoAndRedo()
    const openActions = probe.actions as NotebookActions

    // When Undo and Redo reach the notebook after the user switched tabs
    view.unmount()
    const steps = [openActions.undo(), openActions.redo()]

    // Then neither steps, and the history is as it was
    expect(steps).toEqual([{ kind: "empty" }, { kind: "empty" }])
    expect(peekUndoEntry(BUFFER_ID)).toBe(undo)
    expect(peekRedoEntry(BUFFER_ID)).toBe(redo)
  })
})

describe("NotebookProvider undo wiring", () => {
  it("keeps earlier user history when the Query Picker appends a cell", async () => {
    mountNotebook([cell("a"), cell("b"), cell("c")])
    act(() => probe.actions?.deleteCell("b"))
    const deletion = peekUndoEntry(BUFFER_ID)
    let added!: string
    await act(async () => {
      added = await appendCellToNotebook(BUFFER_ID, "SELECT 42")
    })
    act(() => {
      probe.actions?.undo()
    })
    expect(probe.cellIds).not.toContain(added)
    expect(peekUndoEntry(BUFFER_ID)).toBe(deletion)
    act(() => {
      probe.actions?.undo()
    })
    expect(probe.cellIds).toEqual(["a", "b", "c"])
  })

  it("restores a Schema-added cell with its presentation on redo", async () => {
    mountNotebook([cell("a")])
    let added!: string
    await act(async () => {
      added = await appendCellToNotebook(BUFFER_ID, "SELECT 42", {
        name: "Trades",
        autoRefresh: "1s",
        paneView: "editor_result",
      })
    })
    expect(probe.cellIds).toEqual(["a", added])
    act(() => {
      probe.actions?.undo()
    })
    expect(probe.cellIds).toEqual(["a"])
    act(() => {
      probe.actions?.redo()
    })
    expect(probe.cells?.[1]).toMatchObject({
      id: added,
      name: "Trades",
      autoRefresh: "1s",
      paneView: "editor_result",
    })
  })

  it("records the grid position of a Query Picker cell, so redo puts it back", async () => {
    // Given an open grid notebook
    renderComponent(
      <Provider store={createStore(rootReducer)}>
        <NotebookProvider
          bufferId={BUFFER_ID}
          initialState={{
            cells: [cell("a")],
            settings: {
              layoutMode: "grid",
              layout: [{ i: "a", x: 0, y: 0, w: 12, h: 10 }],
            },
          }}
        >
          <Probe />
        </NotebookProvider>
      </Provider>,
    )

    // When a query is appended from the Query Picker
    let added!: string
    await act(async () => {
      added = await appendCellToNotebook(BUFFER_ID, "SELECT 1")
    })

    // Then the undo entry carries the new cell's grid item
    const entry = peekUndoEntry(BUFFER_ID)
    expect(entry?.change).toBe("insert")
    expect(
      entry?.change === "insert" ? entry.placements[0].layoutItem?.i : null,
    ).toBe(added)
  })

  it("closes the delete toast once the keyboard undoes the delete", () => {
    // Given a deleted cell and its undo toast
    mountNotebook([cell("a"), cell("b"), cell("c")])
    act(() => probe.edits?.deleteCell("b", "shortcut"))

    // When the user undoes the delete from the keyboard
    act(() => probe.edits?.undo("shortcut"))

    // Then the toast closes
    expect(toast.dismiss).toHaveBeenCalledWith("undo-toast")

    // When the user edits the cell and redoes the delete
    act(() => probe.actions?.updateCell("b", { value: "SELECT 'edited'" }))
    act(() => probe.edits?.redo("shortcut"))

    // Then the redo opens no toast, and the keyboard still undoes the
    // delete with the edited cell
    expect(toast.success).toHaveBeenCalledTimes(1)
    act(() => probe.edits?.undo("shortcut"))
    expect(probe.cellIds).toEqual(["a", "b", "c"])
    expect(probe.cells?.find((cell) => cell.id === "b")?.value).toBe(
      "SELECT 'edited'",
    )
    expect(toast.warning).not.toHaveBeenCalled()
  })

  it("keeps SQL typed into an added cell, and undoes the change before it", () => {
    // Given a deleted cell, then a cell added and typed into
    const typed = "SELECT symbol, avg(price) FROM trades SAMPLE BY 1h"
    mountNotebook([cell("a"), cell("b"), cell("c")])
    act(() => probe.edits?.deleteCell("b", "shortcut"))
    let added = ""
    act(() => {
      added = probe.actions?.addCell("c") ?? ""
    })
    act(() => probe.actions?.updateCell(added, { value: typed }))

    // When the user clicks the toolbar Undo
    act(() => probe.edits?.undo("button"))

    // Then the typed cell stays, and the user is told why nothing changed
    expect(probe.cellIds).toEqual(["a", "c", added])
    expect(probe.cells?.[2].value).toBe(typed)
    expect(toast.warning).toHaveBeenCalledWith(
      "Cannot undo this change.",
      expect.anything(),
    )

    // When the user clicks Undo again, then adds another cell
    act(() => probe.edits?.undo("button"))
    act(() => {
      probe.actions?.addCell(added)
    })

    // Then the deleted cell is back, the typed cell keeps its SQL, and its
    // stored result stays
    expect(probe.cellIds?.slice(0, 4)).toEqual(["a", "b", "c", added])
    expect(probe.cells?.[3].value).toBe(typed)
    expect(storage.deleteCellSnapshot).not.toHaveBeenCalledWith(
      BUFFER_ID,
      added,
    )
  })

  it.each(USER_CHANGES)(
    "closes the delete toast after a later %s, and the delete stays on the history",
    async (_, change) => {
      // Given cell d deleted, and its undo toast
      mountNotebook([cell("a"), cell("b"), cell("c"), cell("d")])
      act(() => probe.edits?.deleteCell("d", "shortcut"))
      const content = toast.success.mock.calls[0][0]

      // When the user makes another change
      await makeUserChange(change)

      // Then the toast closes, and a click as it slides out does nothing
      expect(toast.dismiss).toHaveBeenCalledWith("undo-toast")
      const changed = probe.cellIds
      const closing = renderComponent(<>{content}</>)
      fireEvent.click(closing.getByText("Undo"))
      expect(probe.cellIds).toEqual(changed)
      expect(toast.warning).not.toHaveBeenCalled()

      // And two keyboard undos take back the change, then the delete
      act(() => probe.edits?.undo("shortcut"))
      act(() => probe.edits?.undo("shortcut"))
      expect(probe.cellIds).toEqual(["a", "b", "c", "d"])
    },
  )

  it.each([
    ["move_cell_down", { buffer_id: BUFFER_ID, cell_id: "a" }],
    [
      "apply_notebook_state",
      {
        buffer_id: BUFFER_ID,
        cells: ["b", "a", "c"].map((id) => ({
          id,
          preserve_value: true,
        })),
      },
    ],
  ])(
    "preserves a user delete made while %s is still saving",
    async (tool, input) => {
      // Empty SQL keeps the full-state tool's post-apply auto-run out of
      // this persistence race, without requesting a result discard.
      mountNotebook(["a", "b", "c"].map((id) => ({ ...cell(id), value: "" })))
      act(() => {
        probe.actions?.addCell()
      })
      let finishSave!: () => void
      storage.persisted = new Promise<void>((resolve) => {
        finishSave = resolve
      })
      let pending!: ReturnType<typeof dispatchTool>
      await act(async () => {
        pending = dispatchTool(
          tool,
          input,
          {} as Parameters<typeof dispatchTool>[2],
          () => undefined,
          { grantSchemaAccess: true, read: true, write: true },
          () => Promise.resolve({ query: "", columns: [], timestamp: 0 }),
        )
        await Promise.resolve()
      })
      await waitFor(() =>
        expect(probe.cellIds?.slice(0, 3)).toEqual(["b", "a", "c"]),
      )
      expect(peekUndoEntry(BUFFER_ID)).toBeUndefined()
      act(() => probe.edits?.deleteCell("b", "shortcut"))
      const userEntry = peekUndoEntry(BUFFER_ID)
      const dismissed = toast.dismiss.mock.calls.length
      storage.persisted = undefined
      await act(async () => {
        finishSave()
        expect((await pending).is_error).toBeFalsy()
      })
      expect(peekUndoEntry(BUFFER_ID)).toBe(userEntry)
      expect(toast.dismiss).toHaveBeenCalledTimes(dismissed)
      expect(storage.deleteCellSnapshot).not.toHaveBeenCalledWith(
        BUFFER_ID,
        "b",
      )
      expect(storage.removeNotebookCellLayouts).not.toHaveBeenCalledWith(
        BUFFER_ID,
        "b",
      )
      act(() => probe.edits?.undo("shortcut"))
      expect(probe.cellIds).toContain("b")
    },
  )

  it("brings a deleted cell back with the same id and its stored result", async () => {
    // Given a notebook whose middle cell has run and has stored rows
    const ran: NotebookCell = { ...cell("b"), lastRunStatus: "success" }
    storage.snapshots.set("b", {
      bufferId: BUFFER_ID,
      cellId: "b",
      results: [storedRows(ran.value)],
      savedAt: 1000,
    })
    storage.snapshotCellIds = ["b"]
    mountNotebook([cell("a"), ran, cell("c")])

    // When the user deletes the middle cell
    act(() => probe.actions?.deleteCell("b"))

    // Then it leaves the notebook, but its stored result and column layout
    // stay for the undo
    expect(probe.cellIds).toEqual(["a", "c"])
    expect(storage.deleteCellSnapshot).not.toHaveBeenCalled()
    expect(storage.removeNotebookCellLayouts).not.toHaveBeenCalled()

    // And when the user undoes it
    let step: ReturnType<NotebookActions["undo"]> | undefined
    act(() => {
      step = probe.actions?.undo()
    })

    // Then the same cell is back in its place
    expect(step).toEqual({ kind: "inserted", cellIds: ["b"] })
    expect(probe.cellIds).toEqual(["a", "b", "c"])

    // And once it is on screen, its stored rows load again
    act(() => {
      probe.virtualization?.reportMountBand("b", true, 0)
      probe.virtualization?.reportRetainBand("b", true)
      probe.hydration?.request("b")
    })
    await waitFor(() =>
      expect(probe.cells?.find((c) => c.id === "b")?.result?.results).toEqual([
        expect.objectContaining({ dataset: [[42]] }),
      ]),
    )
  })

  it("keeps the stored results of a cell the undo history holds on mount", async () => {
    // Given a deleted cell "held" that undo can still bring back, and a cell
    // "gone" that nothing refers to, both with stored results
    recordUndoEntry(BUFFER_ID, {
      change: "remove",
      placements: [{ cell: cell("held"), index: 1, afterCellId: "a" }],
    })
    storage.snapshotCellIds = ["a", "held", "gone"]

    // When the notebook mounts and reconciles its stored results
    mountNotebook([cell("a")])

    // Then only the result nothing refers to is deleted
    await waitFor(() =>
      expect(storage.deleteCellSnapshot).toHaveBeenCalledWith(
        BUFFER_ID,
        "gone",
      ),
    )
    expect(storage.deleteCellSnapshot).not.toHaveBeenCalledWith(
      BUFFER_ID,
      "held",
    )
    expect(storage.removeNotebookCellLayouts).not.toHaveBeenCalledWith(
      BUFFER_ID,
      "held",
    )
  })

  it("records nothing in the preview of an archived notebook", () => {
    // Given an archived notebook shown as a preview, which is never saved
    mountNotebook([cell("a"), cell("b"), cell("c")], true)

    // When a cell is deleted and moved there
    act(() => probe.actions?.deleteCell("b"))
    act(() => probe.actions?.moveCellDown("a"))

    // Then the delete is refused, as every cell list command is there, and
    // the undo history stays empty, so nothing carries over to the notebook
    // once it is restored, and undo has nothing to step
    expect(peekUndoEntry(BUFFER_ID)).toBeUndefined()
    let step: ReturnType<NotebookActions["undo"]> | undefined
    act(() => {
      step = probe.actions?.undo()
    })
    expect(step).toEqual({ kind: "empty" })
    expect(probe.cellIds).toEqual(["b", "a", "c"])
  })

  it("keeps the stored results of a cell an outdated undo expects gone", () => {
    // Given an undo entry for the removal of "b", while "b" is in the
    // notebook, e.g. the document changed without the history knowing
    mountNotebook([cell("a"), cell("b")])
    recordUndoEntry(BUFFER_ID, {
      change: "remove",
      placements: [{ cell: cell("b"), index: 1, afterCellId: "a" }],
    })

    // When the user undoes it
    let step: ReturnType<NotebookActions["undo"]> | undefined
    act(() => {
      step = probe.actions?.undo()
    })

    // Then the undo reports it cannot apply, and the live cell keeps its
    // stored result and column layout
    expect(step).toEqual({ kind: "stale" })
    expect(peekUndoEntry(BUFFER_ID)).toBeUndefined()
    expect(probe.cellIds).toEqual(["a", "b"])
    expect(storage.deleteCellSnapshot).not.toHaveBeenCalledWith(BUFFER_ID, "b")
    expect(storage.removeNotebookCellLayouts).not.toHaveBeenCalledWith(
      BUFFER_ID,
      "b",
    )
  })

  it("drops on mount the column layout of a deleted cell without stored results", () => {
    // Given column layouts for a live cell "a", a cell "held" that undo can
    // still bring back, and a cell "gone" deleted before a reload whose
    // results were closed, so it has no stored results
    recordUndoEntry(BUFFER_ID, {
      change: "remove",
      placements: [{ cell: cell("held"), index: 1, afterCellId: "a" }],
    })
    for (const cellId of ["a", "held", "gone"]) {
      saveNotebookColumnLayout(BUFFER_ID, cellId, "q:select", {
        columnSizing: { col_0: 100 },
      })
    }

    // When the notebook mounts
    mountNotebook([cell("a")])

    // Then only the layout nothing refers to is removed
    expect(storage.removeNotebookCellLayouts).toHaveBeenCalledWith(
      BUFFER_ID,
      "gone",
    )
    expect(storage.removeNotebookCellLayouts).toHaveBeenCalledTimes(1)
  })
})

describe("NotebookProvider cell commands in Preview", () => {
  const mountInMode = (cells: NotebookCell[], notebookMode: NotebookMode) =>
    renderComponent(
      <Provider store={createStore(rootReducer)}>
        <NotebookProvider
          bufferId={BUFFER_ID}
          initialState={{ cells, notebookMode }}
        >
          <Probe />
        </NotebookProvider>
      </Provider>,
    )

  it("changes neither the cells, the history nor the clipboard, and Edit gets them back", async () => {
    // Given a cell deleted in Edit, with its toast's Undo, and a cell copied
    mountInMode([cell("a"), cell("b"), cell("c")], "edit")
    act(() => probe.edits?.deleteCell("b", "shortcut"))
    const deletion = peekUndoEntry(BUFFER_ID)
    const toastContent = toast.success.mock.calls[0][0]
    const copied = { cells: [{ cell: cell("copied") }] }
    setCopiedCells(copied)

    // When the notebook is presented, and every cell command is tried there
    act(() => {
      probe.actions?.setNotebookMode("preview")
    })
    await act(async () => {
      probe.edits?.deleteCell("a", "shortcut")
      probe.edits?.cutCell("a", "menu")
      probe.edits?.copyCell("c", "menu")
      probe.edits?.pasteCells(copied, "a", "shortcut")
      probe.edits?.undo("shortcut")
      probe.edits?.redo("button")
      await probe.edits?.duplicateCell("a", "shortcut")
      await flushMicrotasks()
    })
    const shown = renderComponent(<>{toastContent}</>)
    fireEvent.click(shown.getByText("Undo"))

    // Then nothing changed
    expect(probe.cellIds).toEqual(["a", "c"])
    expect(peekUndoEntry(BUFFER_ID)).toBe(deletion)
    expect(getCopiedCells()).toBe(copied)
    expect(storage.copyNotebookSnapshots).not.toHaveBeenCalled()

    // And back in Edit, the same history undoes the delete
    act(() => {
      probe.actions?.setNotebookMode("edit")
    })
    act(() => probe.edits?.undo("shortcut"))
    expect(probe.cellIds).toEqual(["a", "b", "c"])
  })

  it("drops a Duplicate whose stored rows finish copying after the notebook left Edit", async () => {
    // Given a Duplicate in Edit still copying the cell's stored rows
    mountInMode([cell("a"), cell("b")], "edit")
    let finishCopy!: (copied: number) => void
    storage.copyNotebookSnapshots.mockImplementationOnce(
      () =>
        new Promise<number>((resolve) => {
          finishCopy = resolve
        }),
    )
    let duplicated!: Promise<string> | undefined
    await act(async () => {
      duplicated = probe.actions?.duplicateCell("a")
      await flushMicrotasks()
    })

    // When the notebook is presented before the copy ends
    act(() => {
      probe.actions?.setNotebookMode("preview")
    })
    await act(async () => {
      finishCopy(1)
      expect(await duplicated).toBe("")
    })

    // Then no copy is added, and its copied rows go
    expect(probe.cellIds).toEqual(["a", "b"])
    expect(peekUndoEntry(BUFFER_ID)).toBeUndefined()
    expect(storage.deleteCellSnapshot).toHaveBeenCalledTimes(1)
  })

  it("clears the history when the agent edits the presented notebook", async () => {
    // Given a user change on the history, then the notebook presented
    mountInMode([cell("a"), cell("b"), cell("c")], "edit")
    act(() => probe.edits?.deleteCell("c", "shortcut"))
    act(() => {
      probe.actions?.setNotebookMode("preview")
    })
    expect(peekUndoEntry(BUFFER_ID)).toBeDefined()

    // When the agent reorders the cells
    let response!: Awaited<ReturnType<typeof dispatchTool>>
    await act(async () => {
      response = await dispatchTool(
        "apply_notebook_state",
        {
          buffer_id: BUFFER_ID,
          cells: ["b", "a"].map((id) => ({ id, preserve_value: true })),
        },
        {} as Parameters<typeof dispatchTool>[2],
        () => undefined,
        { grantSchemaAccess: true, read: true, write: true },
        () => Promise.resolve({ query: "", columns: [], timestamp: 0 }),
      )
    })

    // Then the earlier history no longer applies
    expect(response.is_error).toBeFalsy()
    expect(probe.cellIds).toEqual(["b", "a"])
    expect(peekUndoEntry(BUFFER_ID)).toBeUndefined()
  })
})

describe("NotebookProvider delete of a cell being typed into", () => {
  it("reports the delete, not the typing that had not settled", () => {
    // Given SQL typed into cell b, its edit report still waiting
    mountNotebook([cell("a"), cell("b"), cell("c")])
    const reported: string[] = []
    const stop = onUserAction("user-action", (event) =>
      reported.push(`${event.kind}`),
    )
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    act(() => {
      probe.actions?.updateCell("b", { value: "SELECT 'typed'" })
      probe.actions?.scheduleSqlEditDigest("b")
    })

    // When the user deletes the cell before the typing settles
    act(() => probe.edits?.deleteCell("b", "shortcut"))
    act(() => {
      vi.advanceTimersByTime(2000)
    })
    stop()

    // Then the agent hears of the delete only
    expect(reported).toEqual(["user_deleted_cell"])

    // And undo brings the cell back with the typed SQL
    act(() => probe.edits?.undo("shortcut"))
    expect(probe.cells?.find((c) => c.id === "b")?.value).toBe("SELECT 'typed'")
  })
})
