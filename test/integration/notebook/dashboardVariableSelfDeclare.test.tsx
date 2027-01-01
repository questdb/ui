// @vitest-environment jsdom
// A click that sets a new value re-runs the cells that read the variable,
// except a cell that declares the variable itself: its rows already match.
import { heldValues } from "../../../src/scenes/Editor/Notebook/variables/variableSelection"
import React from "react"
import { Button } from "../../../src/components/Button"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { renderWithRedux } from "../../../src/test/renderWithRedux"
import { clickChartMark } from "../../../src/scenes/Editor/Notebook/DrawCanvas/chartTestHarness"
import { seedNotebookBuffer } from "./support/seedNotebookBuffer"
import type { NotebookViewState } from "../../../src/store/notebook"
import { Type } from "../../../src/utils/questdb/types"
import { QuestContext } from "../../../src/providers/QuestProvider"
import { QueryExecutionManager } from "../../../src/utils/questdb"
import { NotebookProvider } from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import { useNotebookState } from "../../../src/test/notebookState"
import { expressions } from "../../../src/test/variables"
import { VariablesDialog } from "../../../src/scenes/Editor/Notebook/variables/editor/VariablesDialog"
import { CellBottomContent } from "../../../src/scenes/Editor/Notebook/cells/CellBottomContent"
import { useCellRefresh } from "../../../src/scenes/Editor/Notebook/cellRefresh/CellRefreshContext"
import { useCellVirtualizationEngine } from "../../../src/scenes/Editor/Notebook/cellVirtualization/CellVirtualizationContext"
import { persistCellSnapshot } from "../../../src/scenes/Editor/Notebook/persistCellSnapshot"
import {
  effectiveQueryOf,
  renderVariablesParameter,
} from "../../../src/scenes/Editor/Notebook/declareUtils"
import { echarts } from "../../../src/scenes/Editor/Notebook/CellChart/echartsSetup"

// The values the chart's first series draws; each point also carries the
// rows it was drawn from, for clicks.
const drawnValues = (chart: { getOption(): unknown }) =>
  (
    (chart.getOption() as { series: { data: { value: unknown }[] }[] })
      .series[0]?.data ?? []
  ).map((point) => point.value)

vi.mock("../../../src/providers/EditorProvider", () => ({
  useEditor: () => ({
    updateBuffer: () => Promise.resolve(),
    takeNotebookBatch: () => undefined,
  }),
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
const initialVars = expressions({ station: "'east'" })
const sourceSql =
  "select 'east' as station, 4 as reading union all select 'west', 9 union all select 'north', 6"
let dependentSql = "select @station as station"
const stationCol = { name: "station", type: "STRING" }
const sourceColumns = [stationCol, { name: "reading", type: "INT" }]
const sourceData = [
  ["east", 4],
  ["west", 9],
  ["north", 6],
]
const initialFor = (): NotebookViewState => ({
  settings: { variables: initialVars, autoRefreshDefault: false },
  cells: [
    {
      id: "area",
      position: 0,
      value: sourceSql,
      mode: "draw",
      autoRefresh: false,
      chartConfig: {
        xColumn: "station",
        queries: [{ type: "area", yColumns: ["reading"] }],
      },
      interactions: { click: { variable: "station" } },
    },
    {
      id: "dependent",
      position: 1,
      value: dependentSql,
      autoRefresh: false,
      lastRunStatus: "success",
    },
  ],
})

const MountedCells = () => {
  const { cells, settings } = useNotebookState()
  const refresh = useCellRefresh()!
  const virtualization = useCellVirtualizationEngine()!
  const reveal = (ids: string[]) => () => {
    for (const id of ids) {
      refresh.setVisible(id, true)
      virtualization.reportMountBand(id, true, 0)
      virtualization.reportRetainBand(id, true)
    }
  }
  return (
    <>
      <Button onClick={reveal(["area", "dependent"])}>Reveal cells</Button>
      <Button onClick={reveal(["area"])}>Reveal chart</Button>
      <Button onClick={reveal(["dependent"])}>Reveal dependent</Button>
      <VariablesDialog />
      <output data-testid="binding">
        {heldValues(settings.variables?.[0])[0]}
      </output>
      {cells.map((cell) => (
        <CellBottomContent
          key={cell.id}
          cell={cell}
          contentMode="full"
          expectingResult
          isFocused
          isRunning={false}
          refreshIntervalMs={100}
          onSettingsChange={noop}
          onRetryUnmountWhileFocused={noop}
          onYieldFocus={noop}
        />
      ))}
    </>
  )
}

const setup = async (bufferId: number, revealDependent = true) => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 700, 400),
  )
  for (const p of ["clientWidth", "offsetWidth"] as const)
    vi.spyOn(HTMLElement.prototype, p, "get").mockReturnValue(700)
  for (const p of ["clientHeight", "offsetHeight"] as const)
    vi.spyOn(HTMLElement.prototype, p, "get").mockReturnValue(400)
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    function (this: HTMLCanvasElement) {
      return new Proxy(
        {
          canvas: this,
          measureText: (text: string) => ({ width: text.length * 7 }),
          createLinearGradient: () => ({ addColorStop: noop }),
        },
        { get: (target, key): unknown => Reflect.get(target, key) ?? noop },
      ) as unknown as CanvasRenderingContext2D
    } as unknown as typeof HTMLCanvasElement.prototype.getContext,
  )
  const initial = initialFor()
  await seedNotebookBuffer(bufferId, initial)
  expect(
    await persistCellSnapshot({
      bufferId,
      cellId: "dependent",
      savedAt: Date.now(),
      results: [
        {
          type: "dql",
          query: dependentSql,
          effectiveQuery: effectiveQueryOf(
            dependentSql,
            renderVariablesParameter(initialVars),
          ),
          columns: [stationCol],
          dataset: [["east"]],
          count: 1,
        },
      ],
    }),
  ).toBe(true)
  let n = 0
  const abort = () => undefined
  const echoStation = (query: string) =>
    /@station := '(\w+)'(?![\s\S]*@station :=)/.exec(query)?.[1] ?? "?"
  const queryRaw = vi.fn(
    (query: string, { variables = "" }: { variables?: string }) => {
      const source = query.includes("as reading")
      return {
        queryId: `q-${++n}`,
        promise: Promise.resolve({
          type: Type.DQL,
          columns: source ? sourceColumns : [stationCol],
          dataset: source
            ? sourceData
            : [
                [
                  echoStation(
                    query.includes("@station :=") ? query : variables,
                  ),
                ],
              ],
          count: source ? sourceData.length : 1,
        }),
      }
    },
  )
  const validateQuery = vi.fn((query: string) =>
    Promise.resolve({
      query,
      columns: query.includes("as reading") ? sourceColumns : [stationCol],
      timestamp: 0,
    }),
  )
  const context = {
    questExecution: new QueryExecutionManager(),
    quest: { queryRaw, validateQuery, abort },
  } as unknown as React.ContextType<typeof QuestContext>
  const { container } = renderWithRedux(
    <QuestContext.Provider value={context}>
      <NotebookProvider bufferId={bufferId} initialState={initial}>
        <MountedCells />
      </NotebookProvider>
    </QuestContext.Provider>,
  )
  fireEvent.click(
    screen.getByRole("button", {
      name: revealDependent ? "Reveal cells" : "Reveal chart",
    }),
  )
  // The chart has drawn the source rows.
  await waitFor(
    () => {
      const host = container.querySelector<HTMLElement>("[_echarts_instance_]")
      expect(host).not.toBeNull()
      const chart = echarts.getInstanceByDom(host!)!
      expect(drawnValues(chart)).toEqual([4, 9, 6])
      // The chart code loads lazily: the first test in a busy run waits longer.
    },
    { timeout: 10_000 },
  )
  if (revealDependent)
    expect(await screen.findByRole("gridcell")).toHaveTextContent(/^east$/)
  const dependentCalls = () =>
    queryRaw.mock.calls.filter(([q]) => q.includes(dependentSql)).length
  const observation = () => ({
    binding: screen.getByTestId("binding").textContent,
    dependent: screen.queryByRole("gridcell")?.textContent ?? null,
    queries: dependentCalls(),
  })
  const settle = () =>
    act(() => new Promise((resolve) => setTimeout(resolve, 400)))
  // The chart can be drawn again on a new instance (its code loads lazily, a
  // remount): click the live one, once it can place the mark.
  const clickMark = (name: string, value: number) =>
    clickChartMark(container, name, value)

  return { observation, settle, clickMark }
}

it("does not re-run a cell that declares the clicked variable itself", async () => {
  // Given a dependent cell that declares its own @station
  dependentSql = "DECLARE @station := 'south' select @station as station"
  const { observation, settle, clickMark } = await setup(9921)

  // When the user clicks west, a new value
  await clickMark("west", 9)
  await settle()

  // Then the binding changes but the cell, whose rows cannot change, does not run
  expect(observation()).toEqual({
    binding: "'west'",
    dependent: "east",
    queries: 0,
  })
})

it("re-runs a dependent cell whose stored result was not loaded yet", async () => {
  // Given a dependent cell kept off screen, its stored rows not loaded
  dependentSql = "select @station as station"
  const { observation, settle, clickMark } = await setup(9922, false)

  // When the user clicks west, then scrolls to the cell
  await clickMark("west", 9)
  await settle()
  fireEvent.click(screen.getByRole("button", { name: "Reveal dependent" }))

  // Then the cell runs with the new value
  await waitFor(() =>
    expect(observation()).toEqual({
      binding: "'west'",
      dependent: "west",
      queries: 1,
    }),
  )
})
