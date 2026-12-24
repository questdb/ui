// @vitest-environment jsdom
import React, { useContext, useLayoutEffect } from "react"
import { act } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import type { NotebookCell } from "../../../../store/notebook"
import { ResultTrendProvider } from "./ResultTrendContext"
import { createResultTrendStore } from "./resultTrendStore"
import { CellViewportScope, NotebookViewportScope } from "./CellViewportScope"
import {
  ResultGridViewportContext,
  type ResultGridViewportStore,
} from "./resultGridViewportStore"
import { CellBottomContent } from "../cells/CellBottomContent"
import { PreviewCell } from "../cells/PreviewCell"

type Viewport = { scrollTop: number; scrollLeft: number }

vi.hoisted(() =>
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null),
)

const notebook = vi.hoisted(() => ({ mode: "edit" as "edit" | "preview" }))
// The grid as the cell sees it: the viewport it is restored to, and the
// callback that saves where the user scrolled.
const grid = vi.hoisted(() => ({
  initialViewport: undefined as Viewport | null | undefined,
  save: (_viewport: Viewport) => undefined as void,
}))

vi.mock("../../../../modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))
vi.mock("../../../../components/ResultGrid", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../../components/ResultGrid")>()
  const ResultGrid = React.forwardRef(
    (
      props: {
        initialViewport?: Viewport | null
        onViewportSave: (viewport: Viewport) => void
      },
      _ref,
    ) => {
      grid.initialViewport = props.initialViewport
      grid.save = props.onViewportSave
      return null
    },
  )
  return { ...actual, ResultGrid }
})
vi.mock("../NotebookProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../NotebookProvider")>()),
  useNotebookMode: () => notebook.mode,
  useNotebookCellsState: () => ({ batchRun: null }),
  useNotebookActions: () =>
    new Proxy({}, { get: () => () => undefined }) as never,
  useNotebookBufferId: () => 1,
}))

const sql = "SELECT x FROM long_sequence(500)"
const cell = {
  id: "c1",
  position: 0,
  value: sql,
  result: {
    results: [
      {
        type: "dql",
        query: sql,
        columns: [{ name: "x", type: "LONG" }],
        dataset: Array.from({ length: 500 }, (_, i) => [i]),
        count: 500,
        fetchedAt: 1,
      },
    ],
    activeResultIndex: 0,
    timestamp: 7,
  },
} as NotebookCell

// The Edit cell renders the same result content under another component.
const EditCell = () => (
  <CellBottomContent
    cell={cell}
    contentMode="full"
    expectingResult
    isFocused={false}
    isRunning={false}
    refreshIntervalMs={undefined}
    onSettingsChange={() => undefined}
    onRetryUnmountWhileFocused={() => undefined}
    onYieldFocus={() => undefined}
  />
)

const trend = createResultTrendStore()
const tree = () => (
  <ResultTrendProvider value={trend}>
    <CellViewportScope cellId={cell.id}>
      {notebook.mode === "preview" ? (
        <PreviewCell
          cell={cell}
          layoutMode="list"
          autoRefreshDefault={undefined}
          isFocused={false}
          isMaximized={false}
          isRunning={false}
        />
      ) : (
        <EditCell />
      )}
    </CellViewportScope>
  </ResultTrendProvider>
)

describe("CellViewportScope", () => {
  it("keeps the grid where the user scrolled it when the mode switches", () => {
    // Given a grid scrolled in Edit
    notebook.mode = "edit"
    const view = renderComponent(tree())
    act(() => grid.save({ scrollTop: 4000, scrollLeft: 300 }))

    // When the notebook switches to Preview
    notebook.mode = "preview"
    view.rerender(tree())

    // Then the grid opens where it was
    expect(grid.initialViewport).toEqual({ scrollTop: 4000, scrollLeft: 300 })

    // When the user scrolls in Preview and goes back to Edit
    act(() => grid.save({ scrollTop: 2000, scrollLeft: 100 }))
    notebook.mode = "edit"
    view.rerender(tree())

    // Then the grid opens where they left it
    expect(grid.initialViewport).toEqual({ scrollTop: 2000, scrollLeft: 100 })
  })
})

it.each(["cell", "notebook"])(
  "clears a hidden cell's grid offsets when its %s is removed",
  (removal) => {
    // Given a result grid that saved its scroll and whose view then disappeared.
    const cells = [{ id: "hidden" }, { id: "other" }]
    const capture = vi.fn<[ResultGridViewportStore | null], void>()
    const SaveOffset = () => {
      const store = useContext(ResultGridViewportContext)
      useLayoutEffect(() => {
        store?.save("select", 1, { scrollTop: 180, scrollLeft: 60 })
        capture(store)
      }, [store])
      return null
    }
    const view = renderComponent(
      <NotebookViewportScope cells={cells}>
        <CellViewportScope cellId="hidden">
          <SaveOffset />
        </CellViewportScope>
      </NotebookViewportScope>,
    )
    const store = capture.mock.calls[0][0]
    if (!store) throw new Error("Missing viewport store")
    view.rerender(<NotebookViewportScope cells={cells} />)
    expect(store.load("select", 1)).toEqual({ scrollTop: 180, scrollLeft: 60 })

    // When the notebook actually drops the hidden cell, or unmounts entirely.
    if (removal === "cell")
      view.rerender(<NotebookViewportScope cells={cells.slice(1)} />)
    else view.unmount()

    // Then the previous view's saved offset is gone.
    expect(store.load("select", 1)).toBeNull()
  },
)
