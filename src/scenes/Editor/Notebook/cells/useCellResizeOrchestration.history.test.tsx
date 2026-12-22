// @vitest-environment jsdom
import "fake-indexeddb/auto"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { rootReducer } from "../../../../store"
import { db } from "../../../../store/db"
import React, { createRef } from "react"
import { act } from "@testing-library/react"
import { beforeEach, describe, expect, it } from "vitest"
import { renderComponent } from "../../../../test/component"
import type { NotebookCell } from "../../../../store/notebook"
import { eventBus } from "../../../../modules/EventBus"
import { EventType } from "../../../../modules/EventBus/types"
import {
  NotebookProvider,
  useNotebookActions,
  type NotebookActions,
} from "../NotebookProvider"
import { useNotebookState } from "../../../../test/notebookState"
import {
  __resetNotebookUndoHistoryForTests,
  peekUndoEntry,
} from "../undo/notebookUndoHistory"
import { useCellResizeOrchestration } from "./useCellResizeOrchestration"

// Every pane resize of a SQL cell, as Cell.tsx wires its handles, with the
// real provider and undo history. A maximized cell's split stays off the
// history (useCellEditActions.history.test.tsx).

const BUFFER_ID = 64

// A cell whose editor and result panes the user has pinned before.
const sqlCell: NotebookCell = {
  id: "s",
  position: 0,
  value: "SELECT 1",
  paneView: "editor_result",
  topHeight: 120,
  topResized: true,
  bottomHeight: 240,
  bottomResized: true,
}

// The editor's content height, which a reset of the editor pane takes.
const EDITOR_CONTENT_HEIGHT = 96

type Panes = ReturnType<typeof useCellResizeOrchestration>

const probe: {
  actions?: NotebookActions
  cells?: NotebookCell[]
  panes?: Panes
} = {}

type CellView = {
  layoutMode: "list" | "grid"
  // The cell shows its result pane below a split handle.
  withResult: boolean
}

const PanesOfCell: React.FC<{ cell: NotebookCell } & CellView> = ({
  cell,
  layoutMode,
  withResult,
}) => {
  probe.panes = useCellResizeOrchestration({
    cell,
    layoutMode,
    isMaximized: false,
    isSplit: withResult,
    showBottomSlot: withResult,
    expectingResult: false,
    editorContainerRef: createRef(),
    resultRef: createRef(),
    getEditorContentHeight: () => EDITOR_CONTENT_HEIGHT,
  })
  return null
}

const Notebook: React.FC<CellView> = (view) => {
  probe.actions = useNotebookActions()
  const { cells } = useNotebookState()
  probe.cells = cells
  return (
    <>
      {cells.map((cell) => (
        <PanesOfCell key={cell.id} cell={cell} {...view} />
      ))}
    </>
  )
}

const panesOfCell = () => {
  const cell = probe.cells?.find(({ id }) => id === sqlCell.id)
  return {
    topHeight: cell?.topHeight,
    topResized: cell?.topResized,
    bottomHeight: cell?.bottomHeight,
    bottomResized: cell?.bottomResized,
  }
}

const PINNED_PANES = {
  topHeight: sqlCell.topHeight,
  topResized: true,
  bottomHeight: sqlCell.bottomHeight,
  bottomResized: true,
}

type PaneChange = {
  gesture: string
  view: CellView
  // Each step is one event of the gesture, after the render of the one before.
  steps: ((panes: Panes) => void)[]
  after: Partial<NotebookCell>
}

const LIST_WITH_RESULT: CellView = { layoutMode: "list", withResult: true }
const LIST_EDITOR_ONLY: CellView = { layoutMode: "list", withResult: false }
const GRID_WITH_RESULT: CellView = { layoutMode: "grid", withResult: true }

const PANE_CHANGES: PaneChange[] = [
  {
    gesture: "a drag of the split handle",
    view: LIST_WITH_RESULT,
    steps: [
      (panes) => panes.splitResizeLive(280),
      (panes) => panes.splitResizeEnd(300),
    ],
    after: { ...PINNED_PANES, topHeight: 300 },
  },
  {
    gesture: "a double-click on the split handle",
    view: LIST_WITH_RESULT,
    steps: [(panes) => panes.resetSplit()],
    after: {
      ...PINNED_PANES,
      topHeight: EDITOR_CONTENT_HEIGHT,
      topResized: false,
    },
  },
  {
    gesture: "a drag of the result pane's bottom handle",
    view: LIST_WITH_RESULT,
    steps: [
      (panes) => panes.bottomResize.resizeLive(300),
      (panes) => panes.bottomResize.resizeEnd(320),
    ],
    after: { ...PINNED_PANES, bottomHeight: 320 },
  },
  {
    gesture: "a double-click on the result pane's bottom handle",
    view: LIST_WITH_RESULT,
    steps: [(panes) => panes.resetBottomArea()],
    after: { ...PINNED_PANES, bottomHeight: undefined, bottomResized: false },
  },
  {
    gesture: "a drag of the editor-only cell's bottom handle",
    view: LIST_EDITOR_ONLY,
    steps: [
      (panes) => panes.topResize.resizeLive(150),
      (panes) => panes.topResize.resizeEnd(160),
    ],
    after: { ...PINNED_PANES, topHeight: 160 },
  },
  {
    gesture: "a double-click on the editor-only cell's bottom handle",
    view: LIST_EDITOR_ONLY,
    steps: [(panes) => panes.resetBottomArea()],
    after: {
      ...PINNED_PANES,
      topHeight: EDITOR_CONTENT_HEIGHT,
      topResized: false,
    },
  },
  {
    // The editor grows past its grid rows, so the drag writes the store
    // before it ends.
    gesture: "a drag of the split handle in the grid",
    view: GRID_WITH_RESULT,
    steps: [
      (panes) => panes.splitResizeLive(600),
      (panes) => panes.splitResizeEnd(620),
    ],
    after: { ...PINNED_PANES, topHeight: 620 },
  },
  {
    gesture: "a double-click on the cell's bottom edge in the grid",
    view: GRID_WITH_RESULT,
    steps: [
      () =>
        eventBus.publish(EventType.NOTEBOOK_CELL_RESET_SIZE, {
          cellId: sqlCell.id,
        }),
    ],
    after: { ...PINNED_PANES, bottomHeight: undefined, bottomResized: false },
  },
]

beforeEach(async () => {
  await db.open()
  __resetNotebookUndoHistoryForTests()
})

describe("useCellResizeOrchestration on the undo history", () => {
  it.each(PANE_CHANGES)(
    "puts $gesture on the undo history, and undo gives the panes their heights back",
    ({ view, steps, after }) => {
      // Given a notebook with a SQL cell whose panes the user has pinned
      renderComponent(
        <Provider store={createStore(rootReducer)}>
          <NotebookProvider
            bufferId={BUFFER_ID}
            initialState={{
              cells: [sqlCell],
              settings: { layoutMode: view.layoutMode },
            }}
          >
            <Notebook {...view} />
          </NotebookProvider>
        </Provider>,
      )

      // When the user resizes a pane or resets it
      steps.forEach((step) =>
        act(() => {
          step(probe.panes!)
        }),
      )

      // Then the panes have their new heights, as one undoable change of the
      // cell
      expect(panesOfCell()).toEqual(after)
      expect(peekUndoEntry(BUFFER_ID)).toMatchObject({
        change: "arrange",
        cellIds: [sqlCell.id],
      })

      // And when the user undoes it
      act(() => {
        probe.actions?.undo()
      })

      // Then the panes are as the user pinned them before, and nothing older
      // is left to undo
      expect(panesOfCell()).toEqual(PINNED_PANES)
      expect(peekUndoEntry(BUFFER_ID)).toBeUndefined()
    },
  )
})
