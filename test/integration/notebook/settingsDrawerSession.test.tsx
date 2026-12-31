// @vitest-environment jsdom
import {
  renderComponent,
  getHook,
  queryHook,
} from "../../../src/test/component"
import React, { useMemo, useState } from "react"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { Button } from "../../../src/components/Button"
import { toast } from "../../../src/components/Toast"
import { eventBus } from "../../../src/modules/EventBus"
import { EventType } from "../../../src/modules/EventBus/types"
import type { HighlightConfig } from "../../../src/components/ResultGrid/highlight"
import { HighlightSettingsDrawer } from "../../../src/scenes/Editor/Notebook/CellHighlight/HighlightSettingsDrawer"
import {
  CellOverlayProvider,
  CellOverlaySlot,
} from "../../../src/scenes/Editor/Notebook/settingsDrawer/CellOverlayContext"
import { useSettingsDrawerSession } from "../../../src/scenes/Editor/Notebook/settingsDrawer/useSettingsDrawerSession"
import { highlightSettingsSessions } from "../../../src/scenes/Editor/Notebook/settingsDrawer/settingsDrawerSessions"
import { CellTimeDialog } from "../../../src/scenes/Editor/Notebook/cells/time/CellTimeDialog"
import { NotebookProvider } from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import { useNotebookState } from "../../../src/test/notebookState"
import { renderWithRedux } from "../../../src/test/renderWithRedux"
import { dispatchTool } from "../../../src/utils/tools/dispatch"
import { bufferStore, type Buffer } from "../../../src/store/buffers"
import { seedNotebookBuffer } from "./support/seedNotebookBuffer"

const { updateBuffer } = vi.hoisted(() => ({
  updateBuffer: (id: number, patch: Partial<Buffer>) =>
    bufferStore.update(id, patch),
}))
vi.mock("../../../src/providers/EditorProvider", () => ({
  useEditor: () => ({
    updateBuffer,
    takeNotebookBatch: () => undefined,
  }),
}))
vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const cellId = "review-cell"
const noOp = () => undefined
const config = (threshold: number): HighlightConfig => ({
  identityColumns: ["k"],
  rules: [
    {
      id: "rule",
      kind: "value",
      enabled: true,
      target: { kind: "column", name: "v" },
      condition: { op: "gt", value: threshold },
      appliesTo: "cell",
      display: "always",
      color: "dataSeries2",
    },
  ],
})
const requestOpen = () =>
  eventBus.publish(EventType.NOTEBOOK_CELL_OPEN_HIGHLIGHT_SETTINGS, {
    cellId,
    mode: "open",
  })
const Fixture = ({ saved }: { saved: HighlightConfig }) => {
  const [overlay, setOverlay] = useState<HTMLDivElement | null>(null)
  const settings = useMemo(() => ({ highlightConfig: saved }), [saved])
  const session = useSettingsDrawerSession({
    sessions: highlightSettingsSessions,
    cellId,
    config: settings,
    openEvent: EventType.NOTEBOOK_CELL_OPEN_HIGHLIGHT_SETTINGS,
    onOpen: noOp,
    onCancel: noOp,
    changedWhileOpenMessage: "Rules changed externally",
  })
  return (
    <>
      <Button onClick={requestOpen}>Open highlight rules</Button>
      <CellOverlaySlot ref={setOverlay} />
      <CellOverlayProvider value={overlay}>
        <HighlightSettingsDrawer
          key={session.generation}
          open={session.open}
          appearInPlace
          initialDraft={session.initialDraft}
          onDraftChange={session.keepDraft}
          columns={[
            { name: "k", type: "STRING" },
            { name: "v", type: "LONG" },
          ]}
          columnRange={() => null}
          config={saved}
          duplicateCountOf={() => 0}
          onSave={noOp}
          onCancel={session.cancel}
        />
      </CellOverlayProvider>
    </>
  )
}
const editRule = () =>
  fireEvent.click(screen.getByRole("button", { name: /^Edit rule/ }))
beforeEach(() => {
  highlightSettingsSessions.clear(cellId)
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({ matches: true })),
  )
})

describe("highlight drawer session integration", () => {
  it("keeps the edited draft when another open request targets the same drawer", () => {
    // Given
    renderComponent(<Fixture saved={config(1)} />)
    fireEvent.click(
      screen.getByRole("button", { name: "Open highlight rules" }),
    )
    editRule()
    fireEvent.change(screen.getByLabelText("Value"), { target: { value: "3" } })
    // When
    act(() => requestOpen())
    // Then
    expect(getHook("highlight-settings-drawer")).toBeVisible()
    expect(screen.getByLabelText("Value")).toHaveValue(3)
    expect(screen.getByRole("button", { name: "Column: v" })).toHaveTextContent(
      "v",
    )
    expect(
      screen.getByRole("button", { name: /^Condition/ }),
    ).toHaveTextContent("> value")
  })

  it("discards an open draft when saved rules change and reopens the new rules", () => {
    // Given
    const notification = vi.spyOn(toast, "info")
    const view = renderComponent(<Fixture saved={config(1)} />)
    fireEvent.click(
      screen.getByRole("button", { name: "Open highlight rules" }),
    )
    editRule()
    fireEvent.change(screen.getByLabelText("Value"), {
      target: { value: "999" },
    })
    // When
    view.rerender(<Fixture saved={config(100)} />)
    // Then
    expect(queryHook("highlight-settings-drawer")).not.toBeInTheDocument()
    expect(notification).toHaveBeenCalledWith("Rules changed externally")
    fireEvent.click(
      screen.getByRole("button", { name: "Open highlight rules" }),
    )
    editRule()
    expect(screen.getByLabelText("Value")).toHaveValue(100)
  })
})

describe("cell time dialog session integration", () => {
  const CellTime = () => {
    const [open, setOpen] = useState(false)
    const [cell] = useNotebookState().cells
    return (
      <>
        <Button onClick={() => setOpen(true)}>Open cell time</Button>
        <output>{JSON.stringify([cell.timeRange, cell.timeShift])}</output>
        {open && <CellTimeDialog cell={cell} onClose={() => setOpen(false)} />}
      </>
    )
  }
  const openWithShift = () => {
    fireEvent.click(screen.getByText("Open cell time"))
    fireEvent.click(screen.getByRole("button", { name: "-1d" }))
  }

  it.each([
    { action: "Apply", saves: [{ from: "now-6h", to: "now" }, "-1d"] },
    { action: "Clear", saves: [null, null] },
  ])(
    "closes before $action can overwrite a range saved while it was open",
    async ({ action, saves }) => {
      // Given a shift picked in the dialog of a cell on the last hour
      const notification = vi.spyOn(toast, "info")
      const hour = { from: "now-1h", to: "now" }
      const six = { from: "now-6h", to: "now" }
      const cells = [
        { id: cellId, position: 0, value: "SELECT 1", timeRange: hour },
      ]
      await seedNotebookBuffer(9720, { cells })
      renderWithRedux(
        <NotebookProvider bufferId={9720} initialState={{ cells }}>
          <CellTime />
        </NotebookProvider>,
      )
      const agentSaves = (time_range: typeof hour) =>
        act(() =>
          dispatchTool(
            "set_cell_time_range",
            { buffer_id: 9720, cell_id: cellId, time_range },
            {} as Parameters<typeof dispatchTool>[2],
            noOp,
            { grantSchemaAccess: true, read: true, write: true },
            (query) => Promise.resolve({ query, columns: [], timestamp: -1 }),
          ),
        )
      openWithShift()

      // When an agent saves the range it already has, the draft stays
      expect((await agentSaves(hour)).is_error).toBeFalsy()
      expect(screen.getByPlaceholderText("-1d")).toHaveValue("-1d")
      expect(notification).not.toHaveBeenCalled()

      // And when it saves another one, the dialog closes and says why
      expect((await agentSaves(six)).is_error).toBeFalsy()
      expect(screen.queryByRole("dialog")).toBeNull()
      expect(notification).toHaveBeenCalledTimes(1)
      expect(screen.getByRole("status")).toHaveTextContent(
        JSON.stringify([six, null]),
      )

      // Then the reopened dialog acts on that range, without another notice
      openWithShift()
      const button = screen.getByRole("button", { name: action })
      await waitFor(() => expect(button).toBeEnabled())
      fireEvent.click(button)
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
      expect(screen.getByRole("status")).toHaveTextContent(
        JSON.stringify(saves),
      )
      expect(notification).toHaveBeenCalledTimes(1)
    },
  )
})
