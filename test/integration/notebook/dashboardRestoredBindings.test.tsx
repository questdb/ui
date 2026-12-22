// @vitest-environment jsdom
import React from "react"
import { fireEvent, screen, waitFor } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { renderWithRedux } from "../../../src/test/renderWithRedux"
import { Button } from "../../../src/components/Button"
import { seedNotebookBuffer } from "./support/seedNotebookBuffer"
import type { NotebookViewState } from "../../../src/store/notebook"
import { Type } from "../../../src/utils/questdb/types"
import { QuestContext } from "../../../src/providers/QuestProvider"
import { QueryExecutionManager } from "../../../src/utils/questdb"
import { NotebookProvider } from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import { useNotebookState } from "../../../src/test/notebookState"
import { expressions } from "../../../src/test/variables"
import { db } from "../../../src/store/db"
import { buildDeclareEntries } from "../../../src/scenes/Editor/Notebook/variables/declareEntries"
import { applyInVariablesDialog } from "./support/variablesDialog"
import { VariablesDialog } from "../../../src/scenes/Editor/Notebook/variables/editor/VariablesDialog"
import { CellBottomContent } from "../../../src/scenes/Editor/Notebook/cells/CellBottomContent"
import { useCellRefresh } from "../../../src/scenes/Editor/Notebook/cellRefresh/CellRefreshContext"
import { useCellVirtualizationEngine } from "../../../src/scenes/Editor/Notebook/cellVirtualization/CellVirtualizationContext"
import { persistCellSnapshot } from "../../../src/scenes/Editor/Notebook/persistCellSnapshot"
import { renderVariablesParameter } from "../../../src/scenes/Editor/Notebook/declareUtils"

const updateBuffer = vi.fn(
  (_id: number, _patch: { notebookViewState: NotebookViewState }) =>
    Promise.resolve(),
)
vi.mock("../../../src/providers/EditorProvider", () => ({
  useEditor: () => ({ updateBuffer, takeNotebookBatch: () => undefined }),
}))
vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))
// No chart/editor/browser layout needed to observe the actual Run grid.
vi.mock("../../../src/scenes/Editor/Notebook/DrawCanvas", () => ({
  DrawCanvas: () => null,
}))

vi.hoisted(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: () => null,
  })
})

const sql = "select @station as station"
const columns = [{ name: "station", type: "STRING" }]
const cellId = "restore-run"
const noop = () => undefined

const RunGrid = () => {
  const { cells } = useNotebookState()
  const refresh = useCellRefresh()!
  const virtualization = useCellVirtualizationEngine()!
  return (
    <>
      <Button
        onClick={() => {
          // NotebookContent's near/far observer callbacks, with geometry omitted.
          refresh.setVisible(cellId, true)
          virtualization.reportMountBand(cellId, true, 0)
          virtualization.reportRetainBand(cellId, true)
        }}
      >
        Reveal Run
      </Button>
      <CellBottomContent
        cell={cells[0]}
        contentMode="full"
        expectingResult
        isFocused={false}
        isRunning={false}
        refreshIntervalMs={undefined}
        onSettingsChange={noop}
        onRetryUnmountWhileFocused={noop}
        onYieldFocus={noop}
      />
    </>
  )
}

it.each([true, false])(
  "on reopen: changed variable is referenced = %s",
  async (referenced) => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800)
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600)
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 800, 600),
    )
    updateBuffer.mockClear()
    const bufferId = referenced ? 94 : 95
    const variables = expressions({ station: "'east'", unused: "'north'" })
    const initial: NotebookViewState = {
      cells: [
        {
          id: cellId,
          position: 0,
          value: sql,
          autoRefresh: false,
          lastRunStatus: "success",
        },
      ],
      settings: { variables },
    }
    await seedNotebookBuffer(bufferId, initial)
    expect(
      await persistCellSnapshot({
        bufferId,
        cellId,
        savedAt: Date.now(),
        results: [
          {
            type: "dql",
            query: sql,
            // A snapshot from the client that merged DECLARE into the SQL.
            effectiveQuery: `DECLARE\n  @station := 'east',\n  @unused := 'north'\n${sql}`,
            columns,
            dataset: [["east"]],
            count: 1,
          },
        ],
      }),
    ).toBe(true)

    let finish!: () => void
    const held = new Promise<void>((resolve) => {
      finish = resolve
    })
    const queryRaw = vi.fn(
      (_query: string, { variables = "" }: { variables?: string }) => ({
        queryId: "probe",
        promise: held.then(() => ({
          type: Type.DQL,
          columns,
          dataset: [
            [variables.includes("@station := 'west'") ? "west" : "east"],
          ],
          count: 1,
        })),
      }),
    )
    const validateQuery = vi.fn((query: string) =>
      Promise.resolve({
        query,
        columns,
        timestamp: 0,
      }),
    )
    const context = {
      questExecution: new QueryExecutionManager(),
      quest: { queryRaw, validateQuery, abort: noop },
    } as unknown as React.ContextType<typeof QuestContext>
    const mount = (state: NotebookViewState, grid = false) =>
      renderWithRedux(
        <QuestContext.Provider value={context}>
          <NotebookProvider bufferId={bufferId} initialState={state}>
            {grid ? <RunGrid /> : <VariablesDialog />}
          </NotebookProvider>
        </QuestContext.Provider>,
      )
    const editing = mount(initial)
    await applyInVariablesDialog(referenced ? "station" : "unused", "'west'")
    const saved = (await db.buffers.get(bufferId))!.notebookViewState!
    expect(saved.settings?.variables?.[referenced ? 0 : 1]).toMatchObject({
      value: "'west'",
    })
    expect(saved.cells[0].value).toBe(sql)
    expect(saved.cells[0].result).toBeUndefined()
    expect(queryRaw).not.toHaveBeenCalled()
    editing.unmount()
    validateQuery.mockClear()

    mount(saved, true)
    fireEvent.click(screen.getByRole("button", { name: "Reveal Run" }))
    expect(await screen.findByRole("gridcell")).toHaveTextContent(/^east$/)
    // Restore is observable before allowing the DB boundary stub to settle.
    finish()
    const rows = () => screen.getAllByRole("gridcell").map((e) => e.textContent)
    const observe = () => ({
      rows: rows(),
      refreshes: queryRaw.mock.calls.length,
    })
    if (referenced) {
      await waitFor(() =>
        expect(observe()).toEqual({ rows: ["west"], refreshes: 1 }),
      )
      expect(queryRaw).toHaveBeenCalledWith(
        sql,
        expect.objectContaining({
          background: true,
          variables: renderVariablesParameter(
            buildDeclareEntries(saved.settings!),
          )?.text,
        }),
      )
    } else {
      expect(observe()).toEqual({ rows: ["east"], refreshes: 0 })
    }
  },
)
