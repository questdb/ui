// @vitest-environment jsdom
import { heldValues } from "../../../src/scenes/Editor/Notebook/variables/variableSelection"
import React from "react"
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { expect, it, vi } from "vitest"
import { requestUrl } from "../../../src/test/component"
import { renderWithRedux } from "../../../src/test/renderWithRedux"
import type {
  NotebookCell,
  NotebookViewState,
} from "../../../src/store/notebook"
import { seedNotebookBuffer } from "./support/seedNotebookBuffer"
import { db } from "../../../src/store/db"
import { bufferStore } from "../../../src/store/buffers"
import { eventBus } from "../../../src/modules/EventBus"
import { EventType } from "../../../src/modules/EventBus/types"
import { DrawCanvas } from "../../../src/scenes/Editor/Notebook/DrawCanvas"
import {
  instanceIn,
  resultOf,
  stubChartLayout,
  type Statement,
} from "../../../src/scenes/Editor/Notebook/DrawCanvas/chartTestHarness"
import { Button } from "../../../src/components/Button"
import {
  NotebookProvider,
  useNotebookActions,
} from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import { useNotebookState } from "../../../src/test/notebookState"
import { expressions } from "../../../src/test/variables"
import {
  captureReadSeq,
  createNotebookFreshness,
} from "../../../src/utils/notebooks/notebookFreshness"

const updateBuffer = vi.fn(
  (id: number, patch: { notebookViewState: NotebookViewState }) =>
    bufferStore.update(id, patch).then(() => undefined),
)
vi.mock("../../../src/providers/EditorProvider", () => ({
  useEditor: () => ({ updateBuffer, takeNotebookBatch: () => undefined }),
}))

const storedVariables = async (bufferId: number) =>
  (await db.buffers.get(bufferId))?.notebookViewState?.settings?.variables

const Selection = () => {
  const { setVariableValues } = useNotebookActions()
  const { settings } = useNotebookState()
  return (
    <>
      <output>{heldValues(settings.variables?.[0])[0]}</output>
      <Button onClick={() => setVariableValues({ station: "'east'" })}>
        East
      </Button>
      <Button onClick={() => setVariableValues({ station: "'west'" })}>
        West
      </Button>
    </>
  )
}

it("invalidates an agent's earlier notebook read only when a selection changes its variables", async () => {
  await db.open()
  // Given an agent baselined the notebook with station set to east
  const bufferId = 91
  const initialState: NotebookViewState = {
    cells: [],
    settings: {
      variables: [
        {
          name: "station",
          kind: "expression",
          value: "'east'",
          valueAuthored: true,
        },
      ],
    },
  }
  await seedNotebookBuffer(bufferId, initialState)
  renderWithRedux(
    <NotebookProvider bufferId={bufferId} initialState={initialState}>
      <Selection />
    </NotebookProvider>,
  )
  const freshness = createNotebookFreshness([
    [bufferId, captureReadSeq(bufferId)],
  ])

  // When choosing the same value, then the previous read remains valid
  fireEvent.click(screen.getByRole("button", { name: "East" }))
  expect(freshness.assertFresh(bufferId)).toBe("fresh")

  // When choosing another value, then the old variables cannot be replayed
  fireEvent.click(screen.getByRole("button", { name: "West" }))
  await waitFor(() =>
    expect(screen.getByRole("status")).toHaveTextContent("'west'"),
  )
  expect(freshness.assertFresh(bufferId)).toBe("stale")
  // The selected expression is saved locally with its authored marker cleared.
  await waitFor(async () =>
    expect(await storedVariables(bufferId)).toEqual(
      expressions({ station: "'west'" }),
    ),
  )
})

it("neither saves nor re-queries when a selection sets the value it already has", async () => {
  await db.open()
  // Given a notebook with station set to east
  const initialState: NotebookViewState = {
    cells: [],
    settings: {
      variables: [{ name: "station", kind: "expression", value: "'east'" }],
    },
  }
  await seedNotebookBuffer(92, initialState)
  renderWithRedux(
    <NotebookProvider bufferId={92} initialState={initialState}>
      <Selection />
    </NotebookProvider>,
  )
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
  updateBuffer.mockClear()
  const written = vi.fn()
  db.buffers.hook("updating", written)

  // When the user selects east again
  fireEvent.click(screen.getByRole("button", { name: "East" }))
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)))

  // Then nothing is written
  expect(updateBuffer).not.toHaveBeenCalled()
  expect(written).not.toHaveBeenCalled()
  db.buffers.hook("updating").unsubscribe(written)

  // When the user selects west, then the new value is saved
  fireEvent.click(screen.getByRole("button", { name: "West" }))
  await waitFor(async () =>
    expect(await storedVariables(92)).toEqual(
      expressions({ station: "'west'" }),
    ),
  )
})

const ChartAndDependentCell = () => {
  const { cells } = useNotebookState()
  const { setCellSettings, runCell } = useNotebookActions()
  const [chart, dependent] = cells
  return (
    <>
      <DrawCanvas
        cell={chart}
        isFocused={false}
        refreshIntervalMs={undefined}
        onSettingsChange={(patch) => setCellSettings(chart.id, patch)}
        onRetryUnmountWhileFocused={() => undefined}
      />
      <Button onClick={() => void runCell(dependent.id)}>
        Run dependent cell
      </Button>
    </>
  )
}

const openChartSettings = async (
  bufferId: number,
  source: Statement,
  config: Pick<NotebookCell, "chartConfig" | "interactions">,
  settings?: NotebookViewState["settings"],
) => {
  await db.open()
  stubChartLayout()
  vi.stubGlobal("matchMedia", () => ({ matches: false }))
  const { container } = renderWithRedux(
    <NotebookProvider
      bufferId={bufferId}
      initialState={{
        settings,
        cells: [
          {
            id: "chart",
            position: 0,
            value: source.query,
            mode: "draw",
            autoRefresh: false,
            ...config,
            result: resultOf([source]),
          },
          { id: "dependent", position: 1, value: "select 1" },
        ],
      }}
    >
      <ChartAndDependentCell />
    </NotebookProvider>,
  )
  act(() =>
    eventBus.publish(EventType.NOTEBOOK_CELL_OPEN_CHART_SETTINGS, {
      cellId: "chart",
    }),
  )
  const drawer = within(
    await screen.findByRole("dialog", { name: "Chart settings" }),
  )
  return { container, drawer }
}

it("saves a guide on the chosen category and draws it at that category's position", async () => {
  // Given a local chart over two plotted categories
  const { container, drawer } = await openChartSettings(
    95,
    {
      query: "select stage, count from jobs",
      columns: [
        { name: "stage", type: "SYMBOL" },
        { name: "count", type: "LONG" },
      ],
      rows: [
        ["Queued", 2],
        ["Done", 5],
      ],
    },
    {
      chartConfig: {
        xColumn: "stage",
        queries: [{ type: "bar", yColumns: ["count"] }],
      },
    },
  )

  // When the author picks the second category as a line guide
  await userEvent.click(drawer.getByRole("tab", { name: "Guides" }))
  await userEvent.click(
    await drawer.findByRole("button", { name: "Add guide" }),
  )
  await userEvent.click(drawer.getByRole("button", { name: /^Value:/ }))
  await userEvent.click(screen.getByRole("menuitemradio", { name: "Done" }))
  await userEvent.click(drawer.getByRole("button", { name: "Save" }))

  // Then the saved guide keeps the exact category identity and draws its slot
  await waitFor(() => {
    expect(
      updateBuffer.mock.lastCall?.[1].notebookViewState.cells[0].chartConfig
        ?.references,
    ).toEqual([
      { type: "line", axis: "x", kind: "category", value: "\u241ffixed:Done" },
    ])
    expect(instanceIn(container)?.getOption().series).toMatchObject([
      { type: "bar" },
      { id: "chart-references-x", markLine: { data: [{ xAxis: 1 }] } },
    ])
  })
})

it("edits the click binding of an older time chart while preserving its variables", async () => {
  // Given a saved time chart with both interactions
  const click = { variable: "picked" }
  const interactions = { click, brush: { from: "start", to: "end" } }
  const variables = expressions({ picked: "0", start: "now()", end: "now()" })
  const { drawer } = await openChartSettings(
    94,
    {
      query: "select ts, price from prices",
      columns: [
        { name: "ts", type: "TIMESTAMP" },
        { name: "price", type: "DOUBLE" },
      ],
      rows: [["2026-01-01T00:00:00Z", 3]],
    },
    {
      chartConfig: {
        xColumn: "ts",
        queries: [{ type: "line", yColumns: ["price"] }],
      },
      interactions,
    },
    { variables },
  )

  // When opening Interactions and changing the click's source column
  await userEvent.click(drawer.getByRole("tab", { name: "Interactions" }))
  const checkbox = drawer.getByRole("checkbox", {
    name: "Set a variable on click",
  })
  expect(drawer.getAllByRole("checkbox")).toEqual([checkbox])
  expect(checkbox).toBeChecked()
  await userEvent.click(
    drawer.getByRole("button", { name: "Set it to: Choose a column" }),
  )
  await userEvent.click(screen.getByRole("menuitemradio", { name: "ts" }))
  await userEvent.click(drawer.getByRole("button", { name: "Save" }))

  // Then the click edit is saved and the existing variable values are preserved
  await waitFor(() => {
    const saved = updateBuffer.mock.lastCall?.[1].notebookViewState
    expect(saved?.cells[0].interactions).toEqual({
      click: { variable: "picked", column: "ts" },
    })
    expect(saved?.settings?.variables).toEqual(variables)
  })
})

it("saves a chart variable's initial expression and sends it to dependent SQL before the first selection", async () => {
  // Given a chart with no notebook variables and a query that reads @desk
  const source = "select 'rates' as desk, 3 as price"
  const dependent = "select @desk as desk"
  const columns = [
    { name: "desk", type: "STRING" },
    { name: "price", type: "INT" },
  ]
  vi.stubGlobal("matchMedia", () => ({ matches: false }))
  const requests: URL[] = []
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = requestUrl(input)
    requests.push(url)
    return Promise.resolve(
      new Response(
        JSON.stringify({
          query: url.searchParams.get("query"),
          columns: [columns[0]],
          timestamp: -1,
          dataset: [["rates"]],
          count: 1,
        }),
      ),
    )
  })
  const initialState: NotebookViewState = {
    cells: [
      {
        id: "chart",
        mode: "draw",
        position: 0,
        value: source,
        autoRefresh: false,
        result: {
          timestamp: 1,
          activeResultIndex: 0,
          results: [
            {
              type: "dql",
              query: source,
              columns,
              dataset: [["rates", 3]],
              count: 1,
            },
          ],
        },
      },
      { id: "dependent", position: 1, value: dependent },
    ],
  }
  await seedNotebookBuffer(93, initialState)
  renderWithRedux(
    <NotebookProvider bufferId={93} initialState={initialState}>
      <ChartAndDependentCell />
    </NotebookProvider>,
  )
  act(() =>
    eventBus.publish(EventType.NOTEBOOK_CELL_OPEN_CHART_SETTINGS, {
      cellId: "chart",
    }),
  )
  const drawer = within(
    await screen.findByRole("dialog", { name: "Chart settings" }),
  )

  // When the author declares @desk in the chart's click binding and saves
  await userEvent.click(drawer.getByRole("tab", { name: "Interactions" }))
  await userEvent.click(
    drawer.getByRole("checkbox", { name: "Set a variable on click" }),
  )
  await userEvent.click(drawer.getByRole("button", { name: /^Variable/ }))
  await userEvent.click(
    screen.getByRole("menuitemradio", { name: "New variable…" }),
  )
  fireEvent.change(drawer.getByPlaceholderText("e.g. symbol"), {
    target: { value: "desk" },
  })
  fireEvent.change(drawer.getByPlaceholderText("e.g. 'BTC'"), {
    target: { value: "'rates'" },
  })
  await userEvent.click(
    drawer.getByRole("button", { name: "Set it to: Choose a column" }),
  )
  await userEvent.click(screen.getByRole("menuitemradio", { name: "desk" }))
  await userEvent.click(drawer.getByRole("button", { name: "Save" }))

  // Then the same saved notebook contains both the binding and the authored value
  await waitFor(async () => {
    const saved = (await db.buffers.get(93))?.notebookViewState
    expect(saved?.cells[0]?.interactions?.click).toEqual({
      variable: "desk",
      column: "desk",
    })
    expect(saved?.settings?.variables).toEqual([
      {
        name: "desk",
        kind: "expression",
        value: "'rates'",
        valueAuthored: true,
      },
    ])
  })

  // And the first dependent read carries the declaration before any mark is clicked
  fireEvent.click(screen.getByRole("button", { name: "Run dependent cell" }))
  await waitFor(() =>
    expect(
      requests
        .filter(
          (r) =>
            r.pathname.endsWith("/exec") &&
            r.searchParams.get("query") === dependent,
        )
        .map((r) => r.searchParams.get("variables")),
    ).toEqual(["@desk := 'rates'"]),
  )
})
