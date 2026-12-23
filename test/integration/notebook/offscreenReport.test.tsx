// @vitest-environment jsdom
import React, { useEffect, useState } from "react"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { renderWithRedux } from "../../../src/test/renderWithRedux"
import { Button } from "../../../src/components/Button"
import { db } from "../../../src/store/db"
import { bufferStore } from "../../../src/store/buffers"
import type { NotebookViewState } from "../../../src/store/notebook"
import { Type } from "../../../src/utils/questdb/types"
import { QuestContext } from "../../../src/providers/QuestProvider"
import { QueryExecutionManager } from "../../../src/utils/questdb"
import { dispatchTool } from "../../../src/utils/tools/dispatch"
import {
  NotebookProvider,
  useNotebookActions,
} from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import { useNotebookState } from "../../../src/test/notebookState"
import { CellBottomContent } from "../../../src/scenes/Editor/Notebook/cells/CellBottomContent"
import { useCellRefresh } from "../../../src/scenes/Editor/Notebook/cellRefresh/CellRefreshContext"
import {
  useCellContentMode,
  useCellVirtualizationEngine,
} from "../../../src/scenes/Editor/Notebook/cellVirtualization/CellVirtualizationContext"
import { getRenderReport } from "../../../src/scenes/Editor/Notebook/renderReports"
import { getController } from "../../../src/utils/notebooks/notebookController"
import { seedNotebookBuffer } from "./support/seedNotebookBuffer"
import { expressions } from "../../../src/test/variables"

vi.mock("../../../src/providers/EditorProvider", () => ({
  useEditor: () => ({
    updateBuffer: bufferStore.update,
    takeNotebookBatch: () => undefined,
  }),
}))
vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))
let rejectChartLoad: (error: Error) => void
vi.mock(
  "../../../src/scenes/Editor/Notebook/CellChart/lazyCharts",
  async (original) => ({
    ...(await original<
      typeof import("../../../src/scenes/Editor/Notebook/CellChart/lazyCharts")
    >()),
    preloadChartCode: () => undefined,
    LazyChartRenderer: React.lazy(
      () =>
        new Promise((_resolve, reject) => {
          rejectChartLoad = reject
        }),
    ),
  }),
)
vi.hoisted(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: () => null,
  })
})

const noop = () => undefined
const startSql = "select value from metrics where value > @cutoff"
const nextSql = "select 99 as value"
const cellId = "stat"

const Viewport = () => {
  const [visible, setVisible] = useState(false)
  const { cells, settings } = useNotebookState()
  const { setVariableValues, applyVariables } = useNotebookActions()
  const refresh = useCellRefresh()!
  const virtualization = useCellVirtualizationEngine()!
  const contentMode = useCellContentMode(cellId)
  useEffect(() => {
    refresh.setVisible(cellId, visible)
    virtualization.reportMountBand(cellId, visible, 0)
    virtualization.reportRetainBand(cellId, visible)
  }, [refresh, virtualization, visible])
  return (
    <>
      <Button onClick={() => setVisible(false)}>Hide cell</Button>
      <Button onClick={() => setVisible(true)}>Show cell</Button>
      <Button onClick={() => setVariableValues({ cutoff: "3" })}>Filter</Button>
      <Button
        onClick={() =>
          void applyVariables(
            expressions({ cutoff: "3" }),
            [],
            {
              localVariables: settings.variables ?? [],
              timeRange: settings.timeRange,
              globalRevision: 0,
            },
            new AbortController().signal,
            noop,
          )
        }
      >
        Apply variables
      </Button>
      <div data-notebook-cell="" data-cell-id={cellId}>
        <CellBottomContent
          cell={cells[0]}
          contentMode={contentMode}
          expectingResult
          isFocused={false}
          isRunning={false}
          refreshIntervalMs={undefined}
          onSettingsChange={noop}
          onRetryUnmountWhileFocused={noop}
          onYieldFocus={noop}
        />
      </div>
    </>
  )
}

it.each(["SQL", "binding", "held binding"])(
  "reports the right Stat frame after a %s edit",
  async (edit) => {
    // Given a drawn two-row Stat outside the viewport
    await db.open()
    const bufferId = edit === "SQL" ? 8021 : edit === "binding" ? 8022 : 8023
    // A variable change is written to the stored notebook before it applies.
    const variables = expressions({ cutoff: "0" })
    const initialState: NotebookViewState = {
      cells: [
        {
          id: cellId,
          position: 0,
          value: startSql,
          mode: "draw",
          chartConfig: {
            xColumn: null,
            queries: [],
            visual: { type: "stat", columns: { value: "value" } },
          },
        },
      ],
      settings: { variables },
    }
    await seedNotebookBuffer(bufferId, initialState)
    const cutoffIs3 = () =>
      waitFor(async () => {
        const view = await getController(bufferId)?.readView()
        expect(view?.settings?.variables?.[0]).toMatchObject({ value: "3" })
      })
    const columns = [{ name: "value", type: "INT" }]
    const validateQuery = (query: string) =>
      Promise.resolve({ query, columns, timestamp: 0 })
    const queryRaw = vi.fn((sql: string, opts: { variables?: string }) => {
      const data =
        sql === nextSql
          ? [[99]]
          : opts.variables?.includes(":= 3")
            ? [[4]]
            : [[2], [4]]
      return {
        queryId: "read",
        promise: Promise.resolve({
          type: Type.DQL,
          columns,
          dataset: data,
          count: data.length,
        }),
      }
    })
    const context = {
      questExecution: new QueryExecutionManager(),
      quest: { queryRaw, validateQuery, abort: noop },
    } as unknown as React.ContextType<typeof QuestContext>
    renderWithRedux(
      <QuestContext.Provider value={context}>
        <NotebookProvider bufferId={bufferId} initialState={initialState}>
          <Viewport />
        </NotebookProvider>
      </QuestContext.Provider>,
    )
    const call = (name: string, args = {}) =>
      dispatchTool(
        name,
        { buffer_id: bufferId, cell_id: cellId, ...args },
        {} as Parameters<typeof dispatchTool>[2],
        noop,
        { grantSchemaAccess: true, read: true, write: false },
        validateQuery,
      )
    fireEvent.click(screen.getByRole("button", { name: "Show cell" }))
    await waitFor(
      () => expect(getRenderReport(bufferId, cellId)?.drawn.tiles).toBe(2),
      { timeout: 4000 },
    )
    if (edit === "held binding") {
      // When Variables Apply changes the binding and keeps the drawn rows
      const queryCount = queryRaw.mock.calls.length
      fireEvent.click(screen.getByRole("button", { name: "Apply variables" }))
      await cutoffIs3()

      // Then both tools identify the same held frame without a new read
      for (const tool of ["get_cell", "get_cell_image"]) {
        expect(JSON.parse((await call(tool)).content)).toMatchObject({
          render_report: { status: "drawn", stale: true, drawn: { tiles: 2 } },
        })
      }
      expect(queryRaw).toHaveBeenCalledTimes(queryCount)
      return
    }
    fireEvent.click(screen.getByRole("button", { name: "Hide cell" }))
    await waitFor(async () => {
      const view = await getController(bufferId)?.readView()
      expect(view?.cells[0]).toBeDefined()
      expect(view?.cells[0].result).toBeUndefined()
      expect(screen.queryByRole("status")).toBeNull()
    })
    // jsdom has no scrolling or intersection observer to remount the cell.
    const reveal = vi.fn(() =>
      fireEvent.click(screen.getByRole("button", { name: "Show cell" })),
    )
    const target = document.querySelector<HTMLElement>("[data-notebook-cell]")!
    target.scrollIntoView = reveal
    vi.stubGlobal("CSS", { ...globalThis.CSS, escape: (s: string) => s })

    // When an authorized reader asks for the unchanged report, then no reveal is needed
    const cached = await call("get_cell_image")
    expect(JSON.parse(cached.content)).toMatchObject({
      render_report: { drawn: { tiles: 2 } },
    })
    expect(JSON.parse((await call("get_cell")).content)).toMatchObject({
      render_report: { status: "drawn", drawn: { tiles: 2 } },
    })
    expect(reveal).not.toHaveBeenCalled()

    // When the SQL or a referenced variable changes while the cell is hidden
    if (edit === "SQL")
      await act(async () => {
        const update = await call("update_cell", { value: nextSql, run: false })
        expect(update.is_error).toBeFalsy()
      })
    else {
      fireEvent.click(screen.getByRole("button", { name: "Filter" }))
      await cutoffIs3()
    }
    const queryCount = queryRaw.mock.calls.length
    expect(JSON.parse((await call("get_cell")).content)).toMatchObject({
      render_report: { status: "waiting", drawn: {} },
    })
    expect(reveal).not.toHaveBeenCalled()
    expect(queryRaw).toHaveBeenCalledTimes(queryCount)
    const request = call("get_cell_image")
    await waitFor(() =>
      expect(getRenderReport(bufferId, cellId)?.drawn.tiles).toBe(1),
    )
    const inspected = await request

    // Then the report describes the newly executed query
    expect(JSON.parse(inspected.content)).toMatchObject({
      picture: false,
      render_report: { status: "drawn", drawn: { type: "stat", tiles: 1 } },
    })
    expect(reveal).toHaveBeenCalledOnce()
    const [sent, options] = queryRaw.mock.lastCall!
    expect(sent).toBe(edit === "SQL" ? nextSql : startSql)
    expect(options.variables).toBe(edit === "SQL" ? undefined : "@cutoff := 3")
    await act(async () => {
      expect(
        (await call("set_cell_mode", { mode: "run" })).is_error,
      ).toBeFalsy()
    })
    const table = JSON.parse((await call("get_cell")).content) as {
      mode?: string
    }
    expect(table.mode).toBe("run")
    expect(table).not.toHaveProperty("render_report")
  },
)

it("keeps inspection waiting for the renderer and reports a chart code download failure", async () => {
  // Given a settled Line query and a chart renderer whose module is still downloading.
  await db.open()
  const bufferId = 8079
  const sql = "select ts, value from metrics"
  const columns = [
    { name: "ts", type: "TIMESTAMP" },
    { name: "value", type: "DOUBLE" },
  ]
  const validateQuery = (query: string) =>
    Promise.resolve({ query, columns, timestamp: 0 })
  const queryRaw = () => ({
    queryId: "read",
    promise: Promise.resolve({
      type: Type.DQL,
      columns,
      dataset: [["2026-01-01T00:00:00.000000Z", 7]],
      count: 1,
    }),
  })
  const context = {
    questExecution: new QueryExecutionManager(),
    quest: { queryRaw, validateQuery, abort: noop },
  } as unknown as React.ContextType<typeof QuestContext>
  renderWithRedux(
    <QuestContext.Provider value={context}>
      <NotebookProvider
        bufferId={bufferId}
        initialState={{
          cells: [
            {
              id: cellId,
              position: 0,
              value: sql,
              mode: "draw",
              chartConfig: {
                xColumn: "ts",
                queries: [{ type: "line", yColumns: ["value"] }],
              },
            },
          ],
          settings: {},
        }}
      >
        <Viewport />
      </NotebookProvider>
    </QuestContext.Provider>,
  )
  const inspect = async () => {
    const result = await dispatchTool(
      "get_cell",
      { buffer_id: bufferId, cell_id: cellId },
      {} as Parameters<typeof dispatchTool>[2],
      noop,
      { grantSchemaAccess: true, read: true, write: false },
      validateQuery,
    )
    expect(result.is_error).toBeFalsy()
    return JSON.parse(result.content) as unknown
  }
  fireEvent.click(screen.getByRole("button", { name: "Show cell" }))
  await waitFor(() => expect(rejectChartLoad).toBeTypeOf("function"))
  const pending = await inspect()

  // When the module import rejects.
  const reportError = vi.spyOn(console, "error").mockImplementation(noop)
  try {
    await act(() =>
      Promise.resolve().then(() => {
        rejectChartLoad(
          new TypeError(
            "Failed to fetch dynamically imported module: /assets/chart.js",
          ),
        )
      }),
    )
  } finally {
    reportError.mockRestore()
  }

  // Then the pane and the tool describe the failure, with no drawn points.
  expect(
    await screen.findByText("Could not load the chart code."),
  ).toBeVisible()
  expect(await inspect()).toMatchObject({
    render_report: {
      status: "failed",
      drawn: {},
      problems: [
        { message: "Could not load the chart code.", severity: "error" },
      ],
    },
  })
  expect(pending).toMatchObject({
    render_report: { status: "waiting", drawn: {} },
  })
})
