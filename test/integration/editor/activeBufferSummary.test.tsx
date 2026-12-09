// @vitest-environment jsdom
import React from "react"
import { act, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../src/test/component"
import {
  EditorProvider,
  useActiveBufferSummary,
  useEditor,
  type EditorContext,
} from "../../../src/providers/EditorProvider"
import { db } from "../../../src/store/db"
import { bufferStore, makeBuffer } from "../../../src/store/buffers"
import { useMonitoringDashboard } from "../../../src/hooks/useMonitoringDashboard"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { rootReducer } from "../../../src/store"
import { Dexie } from "dexie"
import { monitoringTemplateId } from "../../../src/utils/monitoring/identity"
import { trackEvent } from "../../../src/modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../src/modules/ConsoleEventTracker/events"

vi.mock("@monaco-editor/react", () => ({
  loader: { config: () => {}, init: () => new Promise(() => {}) },
}))
vi.mock(
  "../../../src/scenes/Editor/Monaco/questdb-sql/useSchemaCompletionProvider",
  () => ({ useSchemaCompletionProvider: () => {} }),
)
vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

let editor!: EditorContext
let summaryRenders = 0

// Memoized, so it renders only when the summary context value changes.
const SummaryProbe = React.memo(() => {
  const { id, isNotebook } = useActiveBufferSummary()
  summaryRenders++
  return (
    <span data-testid="summary">
      {id}:{String(isNotebook)}
    </span>
  )
})

const mount = async () => {
  const Harness = () => {
    editor = useEditor()
    return null
  }
  renderComponent(
    <EditorProvider>
      <Harness />
      <SummaryProbe />
    </EditorProvider>,
  )
  await waitFor(() =>
    expect(screen.getByTestId("summary")).toHaveTextContent("1:false"),
  )
}

beforeEach(async () => {
  summaryRenders = 0
  await db.buffers.clear()
  await db.editor_settings.clear()
  await db.buffers.bulkPut([
    { id: 1, ...makeBuffer({ label: "SQL", value: "select 1", position: 0 }) },
    {
      id: 2,
      ...makeBuffer({
        label: "Notebook",
        position: 1,
        notebookViewState: { cells: [] },
      }),
    },
  ])
  await db.editor_settings.add({ key: "activeBufferId", value: 1 })
})

describe("active buffer summary", () => {
  it("does not change while the active SQL buffer is edited", async () => {
    await mount()
    const before = summaryRenders
    // Each keystroke in the SQL editor persists the buffer value.
    for (const value of ["select 1 ", "select 1 f", "select 1 fr"]) {
      await act(async () => {
        await editor.updateBuffer(1, { value })
      })
    }
    await waitFor(async () =>
      expect((await db.buffers.get(1))?.value).toBe("select 1 fr"),
    )
    expect(summaryRenders).toBe(before)
  })

  it("follows the active tab and its kind", async () => {
    await mount()
    const notebook = (await db.buffers.get(2))!
    await act(async () => {
      await editor.setActiveBuffer(notebook)
    })
    await waitFor(() =>
      expect(screen.getByTestId("summary")).toHaveTextContent("2:true"),
    )
  })
})

it("keeps the SQL editor active when a script starts during a monitoring tab handoff", async () => {
  await db.buffers.update(2, {
    templateId: monitoringTemplateId("table"),
    monitoring: { target: { kind: "table", name: "trades" } },
  })

  let monitor!: ReturnType<typeof useMonitoringDashboard>
  const Harness = () => {
    editor = useEditor()
    monitor = useMonitoringDashboard()
    return null
  }
  renderComponent(
    <Provider store={createStore(rootReducer)}>
      <EditorProvider>
        <Harness />
        <SummaryProbe />
      </EditorProvider>
    </Provider>,
  )
  await waitFor(() =>
    expect(screen.getByTestId("summary")).toHaveTextContent("1:false"),
  )
  let finishRead!: () => void
  const read = vi.spyOn(bufferStore, "getActiveId").mockImplementationOnce(
    () =>
      new Dexie.Promise((resolve) => {
        finishRead = () => resolve({ key: "activeBufferId", value: 1 })
      }),
  )
  let opening!: Promise<void>
  act(() => {
    opening = monitor.open(
      { target: { kind: "table", name: "trades" }, telemetryEnabled: false },
      () => true,
    )
  })
  await waitFor(() => expect(read).toHaveBeenCalledOnce())
  act(() => editor.setTabsDisabled(true))
  await act(async () => {
    finishRead()
    await opening
  })
  expect(editor.activeBuffer.id).toBe(1)
  expect(trackEvent).not.toHaveBeenCalledWith(
    ConsoleEvent.MONITORING_DASHBOARD_OPEN,
    expect.anything(),
  )
  expect(await db.buffers.count()).toBe(2)
  expect((await bufferStore.getActiveId())?.value).toBe(1)
  read.mockRestore()
})
