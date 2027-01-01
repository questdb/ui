// @vitest-environment jsdom
import "fake-indexeddb/auto"
import "../../../../test/fakeBroadcastChannel"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { rootReducer } from "../../../../store"
import { db } from "../../../../store/db"
import React from "react"
import { act, fireEvent, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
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
import { MIN_MARKDOWN_HEIGHT_PX } from "../cellSizing"
import { MarkdownCell } from "./MarkdownCell"

const BUFFER_ID = 63

// A note the user has already pinned to 200 px.
const note: NotebookCell = {
  id: "md",
  position: 0,
  type: "markdown",
  value: "# Notes",
  topHeight: 200,
  topResized: true,
}

const probe: { actions?: NotebookActions; cells?: NotebookCell[] } = {}

const Notebook: React.FC<{ layoutMode: "list" | "grid" }> = ({
  layoutMode,
}) => {
  probe.actions = useNotebookActions()
  const { cells } = useNotebookState()
  probe.cells = cells
  return (
    <div data-notebook-root>
      {cells.map((cell, index) => (
        <MarkdownCell
          key={cell.id}
          cell={cell}
          index={index}
          totalCells={cells.length}
          layoutMode={layoutMode}
          isFocused={false}
          isMaximized={false}
        />
      ))}
    </div>
  )
}

const heightOfNote = () => {
  const cell = probe.cells?.find(({ id }) => id === note.id)
  return { topHeight: cell?.topHeight, topResized: cell?.topResized }
}

const resizeHandle = () =>
  screen.getByRole("separator", { name: "Resize markdown pane" })

// The content height a reset measures is 0 in jsdom, so a reset snaps the
// note to the markdown floor.
const RESET_HEIGHT = {
  topHeight: MIN_MARKDOWN_HEIGHT_PX,
  topResized: false,
}

type HeightChange = {
  gesture: string
  layoutMode: "list" | "grid"
  perform: () => void
  height: { topHeight: number; topResized: boolean }
}

// Every way the user resizes a markdown cell, or resets its height.
const HEIGHT_CHANGES: HeightChange[] = [
  {
    gesture: "a drag of its bottom handle 80 px down",
    layoutMode: "list",
    perform: () => {
      fireEvent.mouseDown(resizeHandle(), { clientY: 100, button: 0 })
      fireEvent.mouseMove(document, { clientY: 180 })
      fireEvent.mouseUp(document, { clientY: 180 })
    },
    height: { topHeight: 280, topResized: true },
  },
  {
    gesture: "an Arrow Down press on its bottom handle",
    layoutMode: "list",
    perform: () => {
      fireEvent.keyDown(resizeHandle(), { key: "ArrowDown" })
      fireEvent.keyUp(resizeHandle(), { key: "ArrowDown" })
    },
    height: { topHeight: 210, topResized: true },
  },
  {
    gesture: "a double-click on its bottom handle",
    layoutMode: "list",
    perform: () => fireEvent.doubleClick(resizeHandle()),
    height: RESET_HEIGHT,
  },
  {
    gesture: "Enter on its bottom handle",
    layoutMode: "list",
    perform: () => fireEvent.keyDown(resizeHandle(), { key: "Enter" }),
    height: RESET_HEIGHT,
  },
  {
    gesture: "a double-click on its bottom edge in the grid",
    layoutMode: "grid",
    perform: () =>
      eventBus.publish(EventType.NOTEBOOK_CELL_RESET_SIZE, { cellId: note.id }),
    height: RESET_HEIGHT,
  },
]

beforeEach(async () => {
  await db.open()
  __resetNotebookUndoHistoryForTests()
  // jsdom has no layout: an element is as tall as its inline height.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      return { height: parseFloat(this.style.height) || 0 } as DOMRect
    },
  )
})

describe("MarkdownCell", () => {
  it.each(HEIGHT_CHANGES)(
    "puts $gesture on the undo history, and undo gives the note its height back",
    ({ layoutMode, perform, height }) => {
      // Given a notebook with a note pinned to 200 px
      renderComponent(
        <Provider store={createStore(rootReducer)}>
          <NotebookProvider
            bufferId={BUFFER_ID}
            initialState={{ cells: [note], settings: { layoutMode } }}
          >
            <Notebook layoutMode={layoutMode} />
          </NotebookProvider>
        </Provider>,
      )

      // When the user resizes the note or resets its height
      act(() => {
        perform()
      })

      // Then the note has its new height, as one undoable change of the note
      expect(heightOfNote()).toEqual(height)
      expect(peekUndoEntry(BUFFER_ID)).toMatchObject({
        change: "arrange",
        cellIds: [note.id],
      })

      // And when the user undoes it
      act(() => {
        probe.actions?.undo()
      })

      // Then the note is 200 px and pinned again, and nothing older is left
      // to undo
      expect(heightOfNote()).toEqual({ topHeight: 200, topResized: true })
      expect(peekUndoEntry(BUFFER_ID)).toBeUndefined()
    },
  )
})
