// @vitest-environment jsdom
import "fake-indexeddb/auto"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { rootReducer } from "../../../store"
import { db } from "../../../store/db"
import React from "react"
import { act } from "@testing-library/react"
import type { LayoutItem } from "react-grid-layout"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../test/component"
import type { CellLayoutItem, NotebookCell } from "../../../store/notebook"
import { eventBus } from "../../../modules/EventBus"
import { EventType } from "../../../modules/EventBus/types"
import {
  NotebookProvider,
  useNotebookActions,
  type NotebookActions,
} from "./NotebookProvider"
import { useNotebookState } from "../../../test/notebookState"
import {
  __resetNotebookUndoHistoryForTests,
  peekUndoEntry,
} from "./undo/notebookUndoHistory"
import {
  CELL_BASE_CHROME_PX,
  NOTEBOOK_GRID_COLS,
  NOTEBOOK_GRID_MARGIN_Y,
  NOTEBOOK_GRID_ROW_HEIGHT,
} from "./cellSizing"
import { useGridLayoutGestures } from "./useGridLayoutGestures"
import { trackEvent } from "../../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../modules/ConsoleEventTracker/events"

vi.mock("../../../modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(() => Promise.resolve()),
}))

const BUFFER_ID = 52

// Two editor-only SQL cells side by side on the grid.
const sqlCell = (id: string): NotebookCell => ({
  id,
  position: 0,
  value: `SELECT '${id}'`,
  topHeight: 120,
  topResized: true,
})

const START_LAYOUT: CellLayoutItem[] = [
  { i: "a", x: 0, y: 0, w: 6, h: 7 },
  { i: "b", x: 6, y: 0, w: 6, h: 7 },
]

const probe: {
  actions?: NotebookActions
  cells?: NotebookCell[]
  layout?: CellLayoutItem[]
  gestures?: ReturnType<typeof useGridLayoutGestures>
} = {}

// Stands in for GridLayout: react-grid-layout gets the grid layout and calls
// the stop handlers when a drag or resize ends.
const GridProbe = () => {
  const { cells, settings } = useNotebookState()
  probe.actions = useNotebookActions()
  probe.cells = cells
  probe.layout = settings.layout
  probe.gestures = useGridLayoutGestures(settings.layout ?? [], () => undefined)
  return null
}

const mountGrid = (layout = START_LAYOUT) =>
  renderComponent(
    <Provider store={createStore(rootReducer)}>
      <NotebookProvider
        bufferId={BUFFER_ID}
        initialState={{
          cells: [sqlCell("a"), sqlCell("b")],
          settings: { layoutMode: "grid", layout },
        }}
      >
        <GridProbe />
      </NotebookProvider>
    </Provider>,
  )

const itemOf = (layout: CellLayoutItem[], cellId: string): LayoutItem =>
  layout.find((item) => item.i === cellId) as LayoutItem

// What react-grid-layout passes to onDragStop / onResizeStop when cell "a"
// ends at `end`.
const stopArgs = (end: CellLayoutItem[]) =>
  [
    end,
    itemOf(START_LAYOUT, "a"),
    itemOf(end, "a"),
    null,
    new MouseEvent("mouseup"),
    null,
  ] as const

const topHeightOf = (cellId: string) =>
  probe.cells?.find((cell) => cell.id === cellId)?.topHeight

// Rendered px of an h-row grid item: rows plus the margins between them.
const editorHeightForRows = (rows: number) =>
  rows * NOTEBOOK_GRID_ROW_HEIGHT +
  (rows - 1) * NOTEBOOK_GRID_MARGIN_Y -
  CELL_BASE_CHROME_PX

beforeEach(async () => {
  await db.open()
  __resetNotebookUndoHistoryForTests()
  vi.mocked(trackEvent).mockClear()
})

describe("useGridLayoutGestures", () => {
  it.each<{
    gesture: string
    perform: (gestures: ReturnType<typeof useGridLayoutGestures>) => void
    layout: CellLayoutItem[]
    topHeight: number
  }>([
    {
      gesture: "a drag that moves the cell below its neighbour",
      perform: (gestures) =>
        gestures.handleDragStop(
          ...stopArgs([
            { i: "a", x: 0, y: 7, w: 6, h: 7 },
            { i: "b", x: 6, y: 0, w: 6, h: 7 },
          ]),
        ),
      layout: [
        { i: "a", x: 0, y: 7, w: 6, h: 7 },
        { i: "b", x: 6, y: 0, w: 6, h: 7 },
      ],
      topHeight: 120,
    },
    {
      gesture: "a resize that narrows the cell",
      perform: (gestures) =>
        gestures.handleResizeStop(
          ...stopArgs([
            { i: "a", x: 0, y: 0, w: 4, h: 7 },
            { i: "b", x: 6, y: 0, w: 6, h: 7 },
          ]),
        ),
      layout: [
        { i: "a", x: 0, y: 0, w: 4, h: 7 },
        { i: "b", x: 6, y: 0, w: 6, h: 7 },
      ],
      topHeight: 120,
    },
    {
      gesture: "a resize that makes the cell 20 rows tall",
      perform: (gestures) =>
        gestures.handleResizeStop(
          ...stopArgs([
            { i: "a", x: 0, y: 0, w: 6, h: 20 },
            { i: "b", x: 6, y: 0, w: 6, h: 7 },
          ]),
        ),
      layout: [
        { i: "a", x: 0, y: 0, w: 6, h: 20 },
        { i: "b", x: 6, y: 0, w: 6, h: 7 },
      ],
      topHeight: editorHeightForRows(20),
    },
    {
      gesture: "an expand to the full width",
      perform: () =>
        eventBus.publish(EventType.NOTEBOOK_CELL_EXPAND_WIDTH, {
          cellId: "a",
          kind: "full",
        }),
      layout: [
        { i: "a", x: 0, y: 0, w: NOTEBOOK_GRID_COLS, h: 7 },
        { i: "b", x: 6, y: 0, w: 6, h: 7 },
      ],
      topHeight: 120,
    },
  ])(
    "puts $gesture on the undo history, and undo puts the cell back",
    ({ perform, layout, topHeight }) => {
      // Given a grid notebook with two cells side by side
      mountGrid()

      // When the user makes the gesture on cell "a"
      act(() => perform(probe.gestures!))

      // Then the layout and the cell's editor height are saved, as one
      // undoable change of cell "a"
      expect(probe.layout).toEqual(layout)
      expect(topHeightOf("a")).toBe(topHeight)
      expect(peekUndoEntry(BUFFER_ID)).toMatchObject({
        change: "arrange",
        cellIds: ["a"],
      })

      // And when the user undoes it
      act(() => {
        probe.actions?.undo()
      })

      // Then the layout and the editor height are as before the gesture,
      // and nothing older is left to undo
      expect(probe.layout).toEqual(START_LAYOUT)
      expect(topHeightOf("a")).toBe(120)
      expect(peekUndoEntry(BUFFER_ID)).toBeUndefined()
    },
  )

  it("keeps the grid item of a cell pasted and typed into when an earlier drag is undone", () => {
    // Given cell "a" dragged below "b", then a cell pasted below "b" at half
    // width and typed into
    mountGrid()
    const dragged: CellLayoutItem[] = [
      { i: "a", x: 0, y: 7, w: 6, h: 7 },
      { i: "b", x: 6, y: 0, w: 6, h: 7 },
    ]
    act(() => probe.gestures!.handleDragStop(...stopArgs(dragged)))
    let pasted = ""
    act(() => {
      ;[pasted] = probe.actions!.pasteCells("b", [
        { cell: sqlCell("copied"), gridWidth: 6 },
      ])
    })
    const pastedItem = { i: pasted, x: 6, y: 1, w: 6, h: 7 }
    expect(probe.layout).toEqual([...dragged, pastedItem])
    act(() => probe.actions!.updateCell(pasted, { value: "SELECT 'typed'" }))

    // When the user undoes twice: the first undo keeps the typed cell
    act(() => {
      probe.actions?.undo()
    })
    act(() => {
      probe.actions?.undo()
    })

    // Then "a" is back beside "b", and the pasted cell keeps its SQL and its
    // place below "b"
    expect(probe.layout).toEqual([...START_LAYOUT, pastedItem])
    expect(probe.cells?.find((cell) => cell.id === pasted)?.value).toBe(
      "SELECT 'typed'",
    )

    // When the user redoes
    act(() => {
      probe.actions?.redo()
    })

    // Then "a" is below "b" again, and the pasted cell stays in its place
    expect(probe.layout).toEqual([...dragged, pastedItem])
  })

  it.each<{
    gesture: string
    perform: (gestures: ReturnType<typeof useGridLayoutGestures>) => void
  }>([
    {
      gesture: "a drag stop",
      perform: (gestures) =>
        gestures.handleDragStop(
          ...stopArgs([
            { i: "a", x: 0, y: 0, w: 6, h: 7 },
            { i: "b", x: 6, y: 0, w: 6, h: 7 },
          ]),
        ),
    },
    {
      gesture: "a resize stop",
      perform: (gestures) =>
        gestures.handleResizeStop(
          ...stopArgs([
            { i: "a", x: 0, y: 0, w: 6, h: 7 },
            { i: "b", x: 6, y: 0, w: 6, h: 7 },
          ]),
        ),
    },
  ])(
    "records nothing for $gesture that leaves the cell where it was",
    ({ perform }) => {
      // Given a grid notebook whose saved row counts are out of date:
      // react-grid-layout reports the 7 rows the cells render at
      mountGrid(START_LAYOUT.map((item) => ({ ...item, h: 30 })))

      // When a click on the cell's header or edge handle ends a drag or a
      // resize without moving the cell
      act(() => perform(probe.gestures!))

      // Then the reported layout is saved, and the undo history stays empty
      expect(probe.layout).toEqual(START_LAYOUT)
      expect(peekUndoEntry(BUFFER_ID)).toBeUndefined()
    },
  )

  it.each<{
    gesture: string
    perform: (gestures: ReturnType<typeof useGridLayoutGestures>) => void
    event: ConsoleEvent
    payload: Record<string, unknown>
  }>([
    {
      gesture: "a drag",
      perform: (gestures) =>
        gestures.handleDragStop(
          ...stopArgs([
            { i: "a", x: 0, y: 7, w: 6, h: 7 },
            { i: "b", x: 6, y: 0, w: 6, h: 7 },
          ]),
        ),
      event: ConsoleEvent.NOTEBOOK_CELL_MOVE,
      payload: { method: "drag" },
    },
    {
      gesture: "a resize",
      perform: (gestures) => {
        const [layout, oldItem, newItem, placeholder, mouseUp] = stopArgs([
          { i: "a", x: 0, y: 0, w: 4, h: 7 },
          { i: "b", x: 6, y: 0, w: 6, h: 7 },
        ])
        const handle = document.createElement("span")
        handle.dataset.axis = "x"
        gestures.handleResizeStop(
          layout,
          oldItem,
          newItem,
          placeholder,
          mouseUp,
          handle,
        )
      },
      event: ConsoleEvent.NOTEBOOK_CELL_RESIZE,
      payload: { region: "x" },
    },
    {
      gesture: "an expand to the full width",
      perform: () =>
        eventBus.publish(EventType.NOTEBOOK_CELL_EXPAND_WIDTH, {
          cellId: "a",
          kind: "full",
        }),
      event: ConsoleEvent.NOTEBOOK_CELL_EXPAND_WIDTH,
      payload: { kind: "full" },
    },
  ])(
    "reports $gesture for the cell in its own notebook",
    ({ perform, event, payload }) => {
      // Given a grid notebook with two cells side by side
      mountGrid()

      // When the user makes the gesture on cell "a"
      act(() => perform(probe.gestures!))

      // Then the event names the cell and the notebook it belongs to
      expect(trackEvent).toHaveBeenCalledWith(event, {
        ...payload,
        cellId: "a",
        notebookId: BUFFER_ID,
      })
    },
  )
})
