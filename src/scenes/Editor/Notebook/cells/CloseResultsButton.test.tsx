// @vitest-environment jsdom
import React, { useState } from "react"
import { act, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import { Button } from "../../../../components"
import { EventType } from "../../../../modules/EventBus/types"
import type { NotebookCell } from "../../../../store/notebook"
import type { CellContentMode } from "../cellVirtualization/cellVirtualizationEngine"
import type { CellResultStatus } from "../resultHydration/cellResultHydration"
import {
  discardCellResult,
  isExpectingResult,
  resolveCellPaneLayout,
} from "../cellSizing"
import { resolveCellView } from "../notebookUtils"
import { CloseResultsButton } from "./CloseResultsButton"

const publish = vi.hoisted(() => vi.fn())

vi.mock("../../../../modules/EventBus", () => ({
  eventBus: { publish },
}))
vi.mock("../../../../modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const actions = vi.hoisted(() => ({
  setCellPaneView: vi.fn(),
  setCellMode: vi.fn(),
  clearCellResult: vi.fn(),
}))

vi.mock("../NotebookProvider", () => ({
  useNotebookActions: () => actions,
  useNotebookBufferId: () => 1,
}))

const tableCell: NotebookCell = {
  id: "a",
  position: 0,
  value: "select 1",
  lastRunStatus: "success",
  result: { results: [], activeResultIndex: 0, timestamp: 1 },
}
const chartCell: NotebookCell = {
  id: "a",
  position: 0,
  value: "select 1",
  mode: "draw",
}
// A ran cell whose result is stored but not in memory.
const storedResultCell: NotebookCell = {
  id: "a",
  position: 0,
  value: "insert into t values (1)",
  lastRunStatus: "success",
}
const neverRunCell: NotebookCell = { id: "a", position: 0, value: "select 1" }

// The cell around the button: it derives what it shows as Cell does and
// always places the button, which decides itself whether to show. Clearing
// discards the result and the draw toggle leaves chart mode, as the notebook
// does, and the cell's toolbar takes the focus the button hands back.
const ResultArea = ({
  initialCell,
  resultStatus = "loaded",
  contentMode = "full",
  busy = false,
}: {
  initialCell: NotebookCell
  resultStatus?: CellResultStatus
  contentMode?: CellContentMode
  busy?: boolean
}) => {
  const [cell, setCell] = useState(initialCell)
  actions.clearCellResult.mockImplementation(() => setCell(discardCellResult))
  publish.mockImplementation((type: EventType) => {
    if (type === EventType.NOTEBOOK_CELL_DRAW) setCell(discardCellResult)
  })
  const expectingResult = isExpectingResult(cell, resultStatus)

  return (
    <div>
      <Button>More actions</Button>
      <CloseResultsButton
        cellId={cell.id}
        view={resolveCellView(cell)}
        paneLayout={resolveCellPaneLayout(cell, expectingResult)}
        contentMode={contentMode}
        isCellBusy={busy}
        onClosedWhileFocused={() =>
          screen.getByRole("button", { name: "More actions" }).focus()
        }
      />
    </div>
  )
}

const closeButton = () => screen.getByRole("button", { name: "Close results" })
const queryCloseButton = () =>
  screen.queryByRole("button", { name: "Close results" })

// A stored result keeps its pane, a shimmer or the failed-to-load message,
// until its load finds nothing to restore.
const storedResultCloses: Record<CellResultStatus, boolean> = {
  unrequested: true,
  loading: true,
  loaded: true,
  failed: true,
  missing: false,
}

describe("CloseResultsButton", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each([
    { state: "a table", cell: tableCell, shows: true },
    { state: "a chart", cell: chartCell, shows: true },
    { state: "a cell never run", cell: neverRunCell, shows: false },
  ])("shows for $state: $shows", ({ cell, shows }) => {
    // Given a cell in this state
    // When it renders
    renderComponent(<ResultArea initialCell={cell} />)

    // Then Close results shows only over a result pane
    expect(queryCloseButton() !== null).toBe(shows)
  })

  it.each(Object.entries(storedResultCloses) as [CellResultStatus, boolean][])(
    "shows for a stored result whose load is %s: %s",
    (resultStatus, shows) => {
      // Given a ran cell whose result is not in memory, in this load state
      // When it renders
      renderComponent(
        <ResultArea
          initialCell={storedResultCell}
          resultStatus={resultStatus}
        />,
      )

      // Then Close results shows while the cell keeps the result's pane
      expect(queryCloseButton() !== null).toBe(shows)
    },
  )

  it("does not show while the cell's content is unloaded off screen", () => {
    // Given a cell with a table whose content is a placeholder
    // When it renders
    renderComponent(
      <ResultArea initialCell={tableCell} contentMode="placeholder" />,
    )

    // Then there is no Close results
    expect(queryCloseButton()).toBeNull()
  })

  it("clears a table result on click", async () => {
    // Given a cell that shows its table
    renderComponent(<ResultArea initialCell={tableCell} />)

    // When the user clicks Close results
    await userEvent.click(closeButton())

    // Then the result is cleared and the button goes with it
    expect(actions.clearCellResult).toHaveBeenCalledWith("a")
    expect(queryCloseButton()).toBeNull()
  })

  it("leaves draw mode to close a chart", async () => {
    // Given a cell that shows its chart
    renderComponent(<ResultArea initialCell={chartCell} />)

    // When the user clicks Close results
    await userEvent.click(closeButton())

    // Then the draw toggle closes the chart, without clearing directly
    expect(publish).toHaveBeenCalledWith(EventType.NOTEBOOK_CELL_DRAW, {
      cellId: "a",
    })
    expect(actions.clearCellResult).not.toHaveBeenCalled()
    expect(queryCloseButton()).toBeNull()
  })

  it("closes a stored result that failed to load without running the cell", async () => {
    // Given a ran cell whose stored result failed to load
    renderComponent(
      <ResultArea initialCell={storedResultCell} resultStatus="failed" />,
    )

    // When the user clicks Close results
    await userEvent.click(closeButton())

    // Then the stored result is cleared, the cell's SQL does not run again,
    // and the button goes with the pane
    expect(actions.clearCellResult).toHaveBeenCalledWith("a")
    expect(publish).not.toHaveBeenCalled()
    expect(queryCloseButton()).toBeNull()
  })

  it("keeps keyboard focus in the cell after closing with Enter", async () => {
    // Given keyboard focus on Close results over a table
    renderComponent(<ResultArea initialCell={tableCell} />)
    act(() => closeButton().focus())

    // When the user presses Enter
    await userEvent.keyboard("{Enter}")

    // Then the results close, and focus moves to the cell's toolbar instead
    // of falling to the page body
    expect(actions.clearCellResult).toHaveBeenCalledWith("a")
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "More actions" }),
    )
  })

  it("does nothing while the cell is busy", async () => {
    // Given a busy cell with focus on Close results
    renderComponent(<ResultArea initialCell={tableCell} busy />)
    act(() => closeButton().focus())

    // When the user presses Enter
    await userEvent.keyboard("{Enter}")

    // Then the results stay and focus stays on the button
    expect(actions.clearCellResult).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(closeButton())
  })
})
