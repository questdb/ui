// @vitest-environment jsdom
import React, { useEffect, useState } from "react"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { renderComponent } from "../../../src/test/component"
import { Button } from "../../../src/components/Button"
import { db } from "../../../src/store/db"
import { Type } from "../../../src/utils/questdb/types"
import { QuestContext } from "../../../src/providers/QuestProvider"
import { dispatchTool } from "../../../src/utils/tools/dispatch"
import {
  NotebookProvider,
  useNotebookActions,
  useNotebookState,
} from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import { CellBottomContent } from "../../../src/scenes/Editor/Notebook/cells/CellBottomContent"
import { useCellRefresh } from "../../../src/scenes/Editor/Notebook/cellRefresh/CellRefreshContext"
import {
  useCellContentMode,
  useCellVirtualizationEngine,
} from "../../../src/scenes/Editor/Notebook/cellVirtualization/CellVirtualizationContext"
import { getRenderReport } from "../../../src/scenes/Editor/Notebook/renderReports"
import { getController } from "../../../src/utils/notebooks/notebookController"

vi.mock("../../../src/providers/EditorProvider", () => ({
  useEditor: () => ({ updateBuffer: () => Promise.resolve() }),
}))
vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))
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
  const { cells } = useNotebookState()
  const { setVariableValues } = useNotebookActions()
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

it.each(["SQL", "binding"])(
  "inspects the new Stat result after an offscreen %s edit",
  async (edit) => {
    // Given a drawn two-row Stat outside the viewport
    await db.open()
    const bufferId = edit === "SQL" ? 8021 : 8022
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
      quest: { queryRaw, validateQuery, abort: noop },
    } as unknown as React.ContextType<typeof QuestContext>
    renderComponent(
      <QuestContext.Provider value={context}>
        <NotebookProvider
          bufferId={bufferId}
          initialState={{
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
            settings: { variables: [{ name: "cutoff", value: "0" }] },
          }}
        >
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
    await waitFor(() =>
      expect(getRenderReport(bufferId, cellId)?.drawn.tiles).toBe(2),
    )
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
    else fireEvent.click(screen.getByRole("button", { name: "Filter" }))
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
    expect(queryRaw).toHaveBeenLastCalledWith(
      edit === "SQL" ? nextSql : startSql,
      expect.objectContaining({
        variables: edit === "SQL" ? "@cutoff := 0" : "@cutoff := 3",
      }),
    )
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
