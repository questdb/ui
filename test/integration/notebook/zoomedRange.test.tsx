// @vitest-environment jsdom
// What another time range does to the zoom of a notebook's charts, whoever sets
// it. The charts are real; the server has a row per minute of what it is asked.
import "fake-indexeddb/auto"
import React, { useState } from "react"
import { act, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { renderWithRedux } from "../../../src/test/renderWithRedux"
import { useNotebookState } from "../../../src/test/notebookState"
import { expressions } from "../../../src/test/variables"
import { db } from "../../../src/store/db"
import { bufferStore, type Buffer } from "../../../src/store/buffers"
import type {
  ChartSync,
  NotebookCell,
  TimeRange,
} from "../../../src/store/notebook"
import { QuestContext } from "../../../src/providers/QuestProvider"
import { QueryExecutionManager } from "../../../src/utils/questdb"
import { Type } from "../../../src/utils/questdb/types"
import type { Client } from "../../../src/utils/questdb/client"
import {
  NotebookProvider,
  useNotebookActions,
  type NotebookActions,
} from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import type { CellRefreshEngine } from "../../../src/scenes/Editor/Notebook/cellRefresh/cellRefreshEngine"
import { useCellRefresh } from "../../../src/scenes/Editor/Notebook/cellRefresh/CellRefreshContext"
import { useCellVirtualizationEngine } from "../../../src/scenes/Editor/Notebook/cellVirtualization/CellVirtualizationContext"
import { setChartSync } from "../../../src/scenes/Editor/Notebook/cellVirtualization/chartZoomStore"
import { primaryXControls } from "../../../src/scenes/Editor/Notebook/CellChart/liveZoom"
import { DrawCanvas } from "../../../src/scenes/Editor/Notebook/DrawCanvas"
import {
  instanceIn,
  stubChartLayout,
} from "../../../src/scenes/Editor/Notebook/DrawCanvas/chartTestHarness"
import { GlobalVariablesProvider } from "../../../src/scenes/Editor/Notebook/variables/globals/GlobalVariablesProvider"
import { registerNotebookAgentDeps } from "../../../src/utils/notebooks/notebookAIBridge"
import { dispatchTool } from "../../../src/utils/tools/dispatch"
import { seedNotebookBuffer } from "./support/seedNotebookBuffer"

vi.mock("../../../src/providers/EditorProvider", () => ({
  useEditor: () => ({
    updateBuffer: (id: number, patch: Partial<Buffer>) =>
      bufferStore.update(id, patch),
    takeNotebookBatch: () => undefined,
  }),
}))
vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const MINUTE = 60_000
const ROWS = 240
const on = (day: string) => ({
  from: `2025-03-${day}T00:00:00.000Z`,
  to: `2025-03-${day}T04:00:00.000Z`,
})
const TODAY = on("10")
const YESTERDAY = on("09")
const LAST_WEEK = on("03")
const LAST_HOURS = { from: "now-4h", to: "now" }
const NO_TIME = {
  timeRange: undefined,
  timeShift: undefined,
}

const chart = (id: string, where = ""): NotebookCell => ({
  id,
  position: 0,
  value: `SELECT ts, v, '${id}' FROM m${where}`,
  mode: "draw",
})
const CELLS: NotebookCell[] = [
  chart("direct", " WHERE ts IN @timeFilter AND side = @side"),
  chart("variable", " WHERE ts > @start"),
  { ...chart("own", " WHERE ts IN @timeFilter"), timeRange: LAST_WEEK },
  chart("fixed", " WHERE side = @side"),
]
const variables = expressions({ start: "@timeFrom", side: "'BUY'" })

// ── The server ────────────────────────────────────────────────────────────

let now = 0
let error: string | undefined
let held: (() => void)[] | null = null
const reads: string[] = []
const startOf = (sent: string) => {
  const [, shift = 0, from] =
    /@timeFrom := (?:dateadd\('d', (-?\d+), )?'([^']+)'/.exec(sent) ?? []
  if (from) return Date.parse(from) + Number(shift) * 1440 * MINUTE
  return sent.includes("@timeFrom") ? now : Date.parse(TODAY.from)
}
const columns = [
  { name: "ts", type: "TIMESTAMP" },
  { name: "v", type: "DOUBLE" },
]
const quest = {
  validateQuery: (query: string) =>
    Promise.resolve({ query, columns, timestamp: 0 }),
  queryRaw: (query: string, { variables: sent = "" } = {}) => {
    reads.push(query)
    const start = startOf(sent)
    const dataset = Array.from({ length: ROWS }, (_, i) => [
      new Date(start + i * MINUTE).toISOString(),
      i % 7,
    ])
    const answer = error
      ? { type: Type.ERROR, query, error, position: 0 }
      : { type: Type.DQL, query, columns, dataset, count: ROWS, timestamp: 0 }
    const promise = new Promise((resolve) => {
      if (held) held.push(() => resolve(answer))
      else resolve(answer)
    })
    return { queryId: `q${reads.length}`, promise }
  },
  abort: () => undefined,
} as unknown as Client
const release = () => {
  held?.forEach((resolve) => resolve())
  held = null
}

// ── The notebook ──────────────────────────────────────────────────────────

let ID = 9_600
let actions: NotebookActions
let engine: CellRefreshEngine
// Scrolls to these cells: the others are not drawn.
let show: (ids: string[]) => void
const Charts = () => {
  actions = useNotebookActions()
  engine = useCellRefresh()!
  const bands = useCellVirtualizationEngine()!
  const [shown, setShown] = useState<string[]>([])
  show = (ids) => {
    setShown(ids)
    for (const id of ids) {
      engine.setVisible(id, true)
      bands.reportMountBand(id, true, 0)
      bands.reportRetainBand(id, true)
    }
  }
  return useNotebookState()
    .cells.filter(({ id, mode }) => shown.includes(id) && mode === "draw")
    .map((cell) => (
      <div key={cell.id} data-testid={cell.id}>
        <DrawCanvas
          cell={cell}
          isFocused={false}
          refreshIntervalMs={undefined}
          onSettingsChange={() => undefined}
          onRetryUnmountWhileFocused={() => undefined}
        />
      </div>
    ))
}

/** The time from the left edge of a chart to its right one. */
const windowOf = (id: string) => {
  const instance = instanceIn(screen.getByTestId(id))
  return (
    instance &&
    primaryXControls(instance)[0]
      ?.getValueRange()
      ?.map((at) => new Date(at).toISOString())
  )
}
const minutes = (start: number, from: number, to: number) =>
  [from, to].map((i) => new Date(start + i * MINUTE).toISOString())
const allFrom = (start: number) => minutes(start, 0, ROWS - 1)
const zoomFrom = (start: number) => minutes(start, 60, 120)
const showsAll = (id: string, start: number) =>
  waitFor(() =>
    expect({ [id]: windowOf(id) }).toEqual({ [id]: allFrom(start) }),
  )

const startIn = (id: string) =>
  Date.parse((id === "own" ? LAST_WEEK : TODAY).from)

const zoom = (id: string, start: number) => {
  const instance = instanceIn(screen.getByTestId(id))!
  const [startValue, endValue] = zoomFrom(start).map(Date.parse)
  const { componentIndex } = primaryXControls(instance)[0]
  act(() =>
    instance.dispatchAction({
      type: "dataZoom",
      dataZoomIndex: componentIndex,
      startValue,
      endValue,
    }),
  )
  expect(windowOf(id)).toEqual(zoomFrom(start))
}

const open = async ({
  cells = CELLS,
  timeRange = TODAY,
  chartSync,
}: {
  cells?: NotebookCell[]
  timeRange?: TimeRange
  chartSync?: ChartSync
} = {}) => {
  ID += 1
  const initialState = { cells, settings: { variables, timeRange, chartSync } }
  await seedNotebookBuffer(ID, initialState)
  setChartSync(ID, chartSync)
  const context = {
    questExecution: new QueryExecutionManager(),
    quest,
  } as unknown as React.ContextType<typeof QuestContext>
  renderWithRedux(
    <QuestContext.Provider value={context}>
      <GlobalVariablesProvider>
        <NotebookProvider bufferId={ID} initialState={initialState}>
          <Charts />
        </NotebookProvider>
      </GlobalVariablesProvider>
    </QuestContext.Provider>,
  )
}

/** A notebook whose charts are all zoomed. */
const openZoomed = async (timeRange?: TimeRange) => {
  await open({ timeRange })
  act(() => show(CELLS.map(({ id }) => id)))
  for (const { id } of CELLS) await showsAll(id, startIn(id))
  for (const { id } of CELLS) zoom(id, startIn(id))
  reads.length = 0
}

const callAgent = async (tool: string, input: object) => {
  const { is_error } = await dispatchTool(
    tool,
    { buffer_id: ID, ...input },
    {} as Parameters<typeof dispatchTool>[2],
    () => undefined,
    { grantSchemaAccess: true, read: true, write: false },
    (query) => quest.validateQuery(query),
  )
  expect(is_error).toBeUndefined()
}

// Requests that a failed test leaves held would take the place of later ones.
afterEach(release)
beforeEach(async () => {
  stubChartLayout()
  now = Date.parse(TODAY.from)
  error = undefined
  reads.length = 0
  registerNotebookAgentDeps({ getQuest: () => quest })
  await db.open()
  await Promise.all([db.buffers.clear(), db.notebook_globals.clear()])
})

type Way = {
  way: string
  change: () => unknown
  // The cells that read another range now, and which.
  moved: Record<string, TimeRange>
  // How their rows come. By default the server takes a while.
  rows?: "at once" | "after an error" | "after a Stop"
}
const control = {
  change: () => actions.setTimeRange(YESTERDAY),
  moved: { direct: YESTERDAY, variable: YESTERDAY },
}
const WAYS: Way[] = [
  { way: "set in the notebook's control", ...control },
  { way: "set and read at once", ...control, rows: "at once" },
  { way: "set and read after an error", ...control, rows: "after an error" },
  { way: "set and read after a Stop", ...control, rows: "after a Stop" },
  {
    way: "set for one cell",
    change: () =>
      actions.setCellTime("direct", { ...NO_TIME, timeRange: YESTERDAY }),
    moved: { direct: YESTERDAY },
  },
  {
    way: "shifted for one cell",
    change: () =>
      actions.setCellTime("variable", { ...NO_TIME, timeShift: "-1d" }),
    moved: { variable: YESTERDAY },
  },
  {
    way: "cleared for one cell",
    change: () => actions.setCellTime("own", NO_TIME),
    moved: { own: TODAY },
  },
  {
    way: "set by an agent for the notebook",
    change: () =>
      callAgent("apply_notebook_state", {
        time_range: YESTERDAY,
        cells: CELLS.map(({ id }) => ({
          id,
          preserve_value: true,
          mode: "draw",
        })),
      }),
    moved: control.moved,
  },
  {
    way: "set by an agent for one cell",
    change: () =>
      callAgent("set_cell_time_range", {
        cell_id: "direct",
        time_range: YESTERDAY,
      }),
    moved: { direct: YESTERDAY },
  },
]

it.each(WAYS)(
  "resets the zoom of the charts whose time range is $way",
  async ({ change, moved, rows }) => {
    // Given a notebook whose charts are zoomed
    await openZoomed()
    const ids = Object.keys(moved)
    if (rows !== "at once") held = []
    if (rows === "after an error") error = "table is locked"

    // When the range changes
    await act(async () => {
      await change()
    })

    // Then a chart that reads it shows all its rows, also while the new ones
    // are still to come, and all the new ones
    if (rows !== "at once") {
      await waitFor(() => expect(held).toHaveLength(ids.length))
      for (const id of ids) await showsAll(id, startIn(id))
      if (rows === "after a Stop")
        act(() => ids.forEach((id) => engine.cancelChartFetch(id)))
      await act(async () => {
        release()
        await Promise.resolve()
      })
      error = undefined
      if (rows)
        await act(() => Promise.all(ids.map((id) => engine.refresh(id))))
    }
    for (const id of ids) await showsAll(id, Date.parse(moved[id].from))

    // And the others keep their zoom
    for (const { id } of CELLS)
      if (!(id in moved)) expect(windowOf(id)).toEqual(zoomFrom(startIn(id)))
  },
)

it.each<[string, () => unknown, string[], TimeRange?]>([
  ["the same range is set again", () => actions.setTimeRange({ ...TODAY }), []],
  [
    "a cell gets the range that it has from the notebook",
    () => actions.setCellTime("direct", { ...NO_TIME, timeRange: TODAY }),
    [],
  ],
  [
    "only a value changes",
    () =>
      actions.updateVariable("side", (side) => ({ ...side, value: "'SELL'" })),
    ["direct", "fixed"],
  ],
  [
    "time goes on in a range up to now",
    () => {
      now += 5 * MINUTE
      return Promise.all(CELLS.map(({ id }) => engine.refresh(id)))
    },
    CELLS.map(({ id }) => id),
    LAST_HOURS,
  ],
])("keeps the zoom when %s", async (_, change, readAgain, timeRange) => {
  // Given a notebook whose charts are zoomed
  await openZoomed(timeRange)

  // When what the charts read changes, but not their range
  await act(async () => {
    await change()
    await new Promise((r) => setTimeout(r, 50))
  })

  // Then every chart still shows its window, on the rows that were read again
  expect(reads).toHaveLength(readAgain.length)
  for (const id of readAgain)
    expect(reads).toContain(CELLS.find((cell) => cell.id === id)?.value)
  for (const { id } of CELLS)
    expect({ [id]: windowOf(id) }).toEqual({ [id]: zoomFrom(startIn(id)) })
})

it("leaves the linked zoom to the charts that do not read the new range", async () => {
  // Given charts that zoom together, one of them further down and one deleted
  const today = Date.parse(TODAY.from)
  const reader = (id: string) => chart(id, " WHERE ts IN @timeFilter")
  await open({
    cells: [reader("zoomed"), chart("fixed"), reader("below"), reader("gone")],
    chartSync: { crosshair: "off", zoom: true },
  })
  act(() => show(["zoomed", "fixed"]))
  await showsAll("zoomed", today)
  await showsAll("fixed", today)
  zoom("zoomed", today)
  expect(windowOf("fixed")).toEqual(zoomFrom(today))
  act(() => actions.deleteCell("gone"))

  // When the range changes, the delete is undone and the user scrolls down
  await act(() => actions.setTimeRange(YESTERDAY))
  act(() => void actions.undo())
  act(() => show(["zoomed", "fixed", "below", "gone"]))

  // Then only the chart without the range is still zoomed
  for (const id of ["zoomed", "below", "gone"])
    await showsAll(id, Date.parse(YESTERDAY.from))
  expect(windowOf("fixed")).toEqual(zoomFrom(today))
})

it.each([
  ["time range", { ...NO_TIME, timeRange: YESTERDAY }],
  ["time shift", { ...NO_TIME, timeShift: "-1d" }],
])(
  "does not copy a linked zoom into an unmounted chart given its own %s before unlinking",
  async (_, ownTime) => {
    // Given two drawn time charts that zoom together
    const today = Date.parse(TODAY.from)
    const yesterday = Date.parse(YESTERDAY.from)
    const reader = (id: string) => chart(id, " WHERE ts IN @timeFilter")
    await open({
      cells: [reader("a"), reader("b")],
      chartSync: { crosshair: "off", zoom: true },
    })
    act(() => show(["a", "b"]))
    await showsAll("a", today)
    await showsAll("b", today)

    // When B switches to Run mode, gets its own time, A zooms, linked zoom
    // turns off, and B returns to Draw mode
    act(() => actions.setCellMode("b", "run"))
    await waitFor(() => expect(screen.queryByTestId("b")).toBeNull())
    act(() => actions.setCellTime("b", ownTime))
    zoom("a", today)
    act(() =>
      actions.updateSettings({ chartSync: { crosshair: "off", zoom: false } }),
    )
    act(() => actions.setCellMode("b", "draw"))

    // Then A keeps its zoom and B opens on all of its own rows
    await showsAll("b", yesterday)
    expect(windowOf("a")).toEqual(zoomFrom(today))
  },
)
