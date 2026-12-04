// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { expect, it, vi } from "vitest"
import { renderComponent, requestUrl } from "../../../src/test/component"
import type { NotebookViewState } from "../../../src/store/notebook"
import { db } from "../../../src/store/db"
import { eventBus } from "../../../src/modules/EventBus"
import { EventType } from "../../../src/modules/EventBus/types"
import { DrawCanvas } from "../../../src/scenes/Editor/Notebook/DrawCanvas"
import { Button } from "../../../src/components/Button"
import {
  NotebookProvider,
  useNotebookActions,
  useNotebookState,
} from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import {
  captureReadSeq,
  createNotebookFreshness,
} from "../../../src/utils/notebooks/notebookFreshness"

const updateBuffer = vi.fn(
  (_id: number, _patch: { notebookViewState: NotebookViewState }) =>
    Promise.resolve(),
)
vi.mock("../../../src/providers/EditorProvider", () => ({
  useEditor: () => ({ updateBuffer }),
}))

const Selection = () => {
  const { setVariableValues } = useNotebookActions()
  const { settings } = useNotebookState()
  return (
    <>
      <output>{settings.variables?.[0]?.value}</output>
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
  renderComponent(
    <NotebookProvider
      bufferId={bufferId}
      initialState={{
        cells: [],
        settings: {
          variables: [
            { name: "station", value: "'east'", valueAuthored: true },
          ],
        },
      }}
    >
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
  expect(screen.getByRole("status")).toHaveTextContent("'west'")
  expect(freshness.assertFresh(bufferId)).toBe("stale")
  // The selected expression is saved locally with its authored marker cleared.
  await waitFor(() =>
    expect(
      updateBuffer.mock.lastCall?.[1].notebookViewState.settings?.variables,
    ).toEqual([{ name: "station", value: "'west'" }]),
  )
})

it("neither saves nor re-queries when a selection sets the value it already has", async () => {
  await db.open()
  // Given a notebook with station set to east
  renderComponent(
    <NotebookProvider
      bufferId={92}
      initialState={{
        cells: [],
        settings: { variables: [{ name: "station", value: "'east'" }] },
      }}
    >
      <Selection />
    </NotebookProvider>,
  )
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
  updateBuffer.mockClear()

  // When the user selects east again
  fireEvent.click(screen.getByRole("button", { name: "East" }))
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)))

  // Then nothing is written
  expect(updateBuffer).not.toHaveBeenCalled()

  // When the user selects west, then the new value is saved
  fireEvent.click(screen.getByRole("button", { name: "West" }))
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
  expect(updateBuffer).toHaveBeenCalled()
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
  renderComponent(
    <NotebookProvider
      bufferId={93}
      initialState={{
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

  // When the author declares @desk in the chart's click binding and saves
  await userEvent.click(drawer.getByRole("tab", { name: "Interactions" }))
  await userEvent.click(drawer.getByRole("checkbox", { name: /A click sets/ }))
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
  await userEvent.click(drawer.getByRole("button", { name: "Save" }))

  // Then the same saved notebook contains both the binding and the authored value
  await waitFor(() => {
    const saved = updateBuffer.mock.lastCall?.[1].notebookViewState
    expect(saved?.cells[0].interactions?.click).toEqual({ variable: "desk" })
    expect(saved?.settings?.variables).toEqual([
      { name: "desk", value: "'rates'", valueAuthored: true },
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
