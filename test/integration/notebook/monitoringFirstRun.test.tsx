// @vitest-environment jsdom
import React from "react"
import { fireEvent, screen, waitFor } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { renderComponent, requestUrl } from "../../../src/test/component"
import { ToastContainer } from "../../../src/components/Toast"
import { trackEvent } from "../../../src/modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../src/modules/ConsoleEventTracker/events"
import {
  EditorProvider,
  useEditor,
} from "../../../src/providers/EditorProvider"
import { rootReducer } from "../../../src/store"
import { makeBuffer } from "../../../src/store/buffers"
import { db } from "../../../src/store/db"
import { loadCellSnapshot } from "../../../src/store/notebookResults"
import { MonitoringDashboardAction } from "../../../src/scenes/Schema/TableDetailsDrawer/MonitoringDashboardAction"
import { getQueriesFromText } from "../../../src/scenes/Editor/Monaco/utils"
import { NotebookWorkspaceBridge } from "../../../src/scenes/Editor/Notebook/NotebookWorkspaceBridge"
import { buildMonitoringDashboard } from "../../../src/utils/monitoring/dashboard"

vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const target = "trades"
const panel = "Live table health"
const label = `${target} · monitoring`

const DashboardAction = () => {
  const { activeBuffer } = useEditor()
  return (
    <>
      <div role="status" aria-label="Active tab">
        {activeBuffer.label}
      </div>
      <MonitoringDashboardAction
        kind="table"
        name={target}
        tablesUnavailable={false}
        isCurrentTarget={(name, kind) => name === target && kind === "table"}
      />
    </>
  )
}

it("directs users to Edit and Run cell after a validation failure in Preview", async () => {
  // Given an idle editor and a one-off connection failure validating the
  // live health query, with subsequent requests succeeding.
  await db.buffers.clear()
  await db.editor_settings.clear()
  const start = await db.buffers.add(
    makeBuffer({ label: "Seed editor", position: 0 }),
  )
  await db.editor_settings.add({ key: "activeBufferId", value: start })
  const template = buildMonitoringDashboard({
    name: target,
    kind: "table",
    telemetryEnabled: false,
  })
  const [healthQuery] = getQueriesFromText(
    template.cells.find(({ name }) => name === panel)!.value,
  )
  const validateHealth = vi
    .fn()
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
  const executeHealth = vi.fn()
  const columns = [{ name: "Table", type: "STRING" }]
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = requestUrl(input)
    const query = url.searchParams.get("query")
    if (url.pathname === "/api/v1/sql/validate") {
      if (query === healthQuery) await validateHealth()
      return Response.json({ query, columns, timestamp: -1 })
    }
    if (url.pathname === "/exec") {
      if (query === healthQuery) executeHealth()
      return Response.json({ query, columns, dataset: [[target]], count: 1 })
    }
    throw new Error(`Unexpected fetch: ${url.pathname}`)
  })

  try {
    renderComponent(
      <Provider store={createStore(rootReducer)}>
        <EditorProvider>
          <NotebookWorkspaceBridge />
          <DashboardAction />
          <ToastContainer autoClose={false} />
        </EditorProvider>
      </Provider>,
    )
    const activeTab = await screen.findByRole("status", { name: "Active tab" })
    await waitFor(() => expect(activeTab).toHaveTextContent("Seed editor"))

    // When the user creates the dashboard and the first runs finish
    fireEvent.click(
      screen.getByRole("button", { name: "Create monitoring dashboard" }),
    )
    await waitFor(() => expect(activeTab).toHaveTextContent(label))

    // Then the health cell has no diagnostic to inspect. The dashboard's one
    // toast directs the user to reconnect and leave Preview to run the cell.
    // Telemetry still records the failure without the SQL or transport error.
    const dashboard = (await db.buffers.toArray()).find(
      (buffer) => buffer.label === label,
    )!
    expect(dashboard.notebookViewState?.notebookMode).toBe("preview")
    const cell = dashboard.notebookViewState!.cells.find(
      ({ name }) => name === panel,
    )!
    expect(validateHealth).toHaveBeenCalledTimes(1)
    expect(executeHealth).not.toHaveBeenCalled()
    expect(cell.lastRunError).toBeUndefined()
    expect(cell.lastRunStatus).toBeUndefined()
    expect(await loadCellSnapshot(dashboard.id!, cell.id)).toBeUndefined()
    expect(trackEvent).toHaveBeenCalledWith(
      ConsoleEvent.MONITORING_DASHBOARD_FAILED,
      {
        notebookId: dashboard.id,
        kind: "table",
        stage: "initial_query",
        reason: "validation_failed",
        cellId: cell.id,
        mode: "grid",
      },
    )
    expect(screen.getByRole("alert").textContent).toBe(
      "1 monitoring cell could not run. Check your connection to QuestDB, then use Edit → Run cell in the notebook to retry.",
    )
  } finally {
    vi.unstubAllGlobals()
  }
})
