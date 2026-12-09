// @vitest-environment jsdom
import React from "react"
import { act, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../src/test/component"
import {
  EditorProvider,
  useEditor,
  type EditorContext,
} from "../../../src/providers/EditorProvider"
import { NotebookToolbar } from "../../../src/scenes/Editor/Notebook/NotebookToolbar"
import { db } from "../../../src/store/db"
import { bufferStore, makeBuffer } from "../../../src/store/buffers"
import { trackEvent } from "../../../src/modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../src/modules/ConsoleEventTracker/events"
import { buildMonitoringDashboard } from "../../../src/utils/monitoring/dashboard"
import { monitoringTemplateId } from "../../../src/utils/monitoring/identity"
import { markTemplateColumnsCustomized } from "../../../src/store/templateColumns"
import { readdirSync, readFileSync } from "node:fs"

vi.mock("../../../src/providers/AIConversationProvider", () => ({
  useAIConversationActions: () => ({ openNotebookChat: () => {} }),
}))
vi.mock("../../../src/providers/AIStatusProvider", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../src/providers/AIStatusProvider")
  >()),
  useAIStatus: () => ({ canUse: false, status: null }),
}))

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
vi.mock("../../../src/components/Toast", () => ({ toast: { error: vi.fn() } }))
// Toolbar decoration is outside this contract. The toolbar's duplicate handler,
// EditorProvider operations and IndexedDB writes remain real.
vi.mock("../../../src/scenes/Editor/Notebook/globals/VariablesPopover", () => ({
  VariablesPopover: () => null,
}))
vi.mock("../../../src/scenes/Editor/Notebook/NotebookRefreshControl", () => ({
  NotebookRefreshControl: () => null,
}))

vi.mock("../../../src/scenes/Editor/Notebook/NotebookViewToggle", () => ({
  NotebookLayoutToggle: () => null,
}))

const events = (event: ConsoleEvent) =>
  vi.mocked(trackEvent).mock.calls.filter(([name]) => name === event)
let editor!: EditorContext
const mount = async () => {
  const Harness = () => {
    editor = useEditor()
    return (
      <>
        <span data-testid="active">{editor.activeBuffer.id}</span>
        <NotebookToolbar />
      </>
    )
  }
  renderComponent(
    <EditorProvider>
      <Harness />
    </EditorProvider>,
  )
  await waitFor(() =>
    expect(screen.getByTestId("active")).toHaveTextContent("41"),
  )
}
beforeEach(async () => {
  vi.clearAllMocks()
  await db.buffers.clear()
  await db.editor_settings.clear()
  await db.notebook_results.clear()
  await db.buffers.bulkPut([
    {
      id: 41,
      ...makeBuffer({
        label: "Source",
        position: 0,
        notebookViewState: {
          cells: [{ id: "source-cell", position: 0, value: "select 1" }],
        },
      }),
    },
    {
      id: 99,
      ...makeBuffer({
        label: "Other",
        position: 1,
        notebookViewState: { cells: [] },
      }),
    },
  ])
  await db.editor_settings.add({ key: "activeBufferId", value: 41 })
})

describe("UI notebook lifecycle telemetry", () => {
  it("links a toolbar duplicate to its source and the newly persisted notebook, once", async () => {
    await mount()
    await userEvent.click(
      screen.getByRole("button", { name: "Duplicate notebook" }),
    )
    await waitFor(() =>
      expect(events(ConsoleEvent.NOTEBOOK_DUPLICATE)).toHaveLength(1),
    )
    const copy = (await db.buffers.toArray()).find(
      (buffer) => buffer.id !== 41 && buffer.id !== 99,
    )!
    expect(copy).toBeDefined()
    expect(copy.notebookViewState?.cells[0].value).toBe("select 1")
    expect(events(ConsoleEvent.NOTEBOOK_DUPLICATE)[0][1]).toMatchObject({
      sourceNotebookId: 41,
      notebookId: copy.id,
      outcome: "success",
    })
    expect(copy.id).not.toBe(41)
    expect(screen.getByTestId("active")).toHaveTextContent(String(copy.id))
  })

  it("reports a failed duplicate without inventing a destination ID", async () => {
    await mount()
    vi.spyOn(db.buffers, "add").mockRejectedValueOnce(
      new DOMException("private content", "QuotaExceededError"),
    )
    await userEvent.click(
      screen.getByRole("button", { name: "Duplicate notebook" }),
    )
    await waitFor(() =>
      expect(events(ConsoleEvent.NOTEBOOK_DUPLICATE)).toHaveLength(1),
    )
    expect(events(ConsoleEvent.NOTEBOOK_DUPLICATE)[0][1]).toEqual({
      sourceNotebookId: 41,
      outcome: "error",
      reason: "storage_quota",
    })
    expect(await db.buffers.count()).toBe(2)
  })

  it("reports the tab-limit duplicate as not_created without a new ID", async () => {
    await db.buffers.bulkAdd(
      Array.from({ length: 98 }, (_, index) =>
        makeBuffer({ label: `Extra ${index}`, position: index + 2 }),
      ),
    )
    await mount()
    await userEvent.click(
      screen.getByRole("button", { name: "Duplicate notebook" }),
    )
    await waitFor(() =>
      expect(events(ConsoleEvent.NOTEBOOK_DUPLICATE)).toHaveLength(1),
    )
    expect(events(ConsoleEvent.NOTEBOOK_DUPLICATE)[0][1]).toMatchObject({
      sourceNotebookId: 41,
      outcome: "not_created",
    })
    expect(
      events(ConsoleEvent.NOTEBOOK_DUPLICATE)[0][1]?.notebookId,
    ).toBeUndefined()
    expect(await db.buffers.count()).toBe(100)
  })

  const seedDashboard = () =>
    db.buffers.update(41, {
      notebookViewState: buildMonitoringDashboard({
        name: "trades",
        kind: "table",
        telemetryEnabled: false,
      }),
      templateId: monitoringTemplateId("table"),
      monitoring: {
        target: { kind: "table", name: "trades" },
      },
    })

  it("discards an unmodified monitoring dashboard the user closes", async () => {
    await seedDashboard()
    await mount()
    await act(async () => {
      await editor.closeBuffer(41)
    })
    expect(await db.buffers.get(41)).toBeUndefined()
  })

  it("archives an unmodified dashboard an agent closes instead of deleting it", async () => {
    await seedDashboard()
    await mount()
    await act(async () => {
      await editor.archiveBuffer(41, { initiator: "agent" })
    })
    const archived = await db.buffers.get(41)
    expect(archived?.archived).toBe(true)
    expect(archived).not.toHaveProperty("templateId")
  })

  it("detaches a dashboard the user archives, keeping it as a personal notebook", async () => {
    await seedDashboard()
    // An AI chat about it keeps it: a user close archives it.
    await db.ai_conversations.put({
      id: "chat",
      conversationName: "About trades",
      createdAt: 1,
      updatedAt: 1,
      notebookBufferId: 41,
      hasMessages: true,
    } as never)
    try {
      await mount()
      await act(async () => {
        await editor.closeBuffer(41)
      })
      const archived = await db.buffers.get(41)
      expect(archived?.archived).toBe(true)
      expect(archived).not.toHaveProperty("templateId")
    } finally {
      await db.ai_conversations.clear()
    }
  })

  it("deletes an unedited dashboard whose AI chat has no messages", async () => {
    await seedDashboard()
    // Opening the notebook chat saves an empty conversation right away.
    await db.ai_conversations.put({
      id: "chat",
      conversationName: "About trades",
      createdAt: 1,
      updatedAt: 1,
      notebookBufferId: 41,
      hasMessages: false,
    } as never)
    try {
      await mount()
      await act(async () => {
        await editor.closeBuffer(41)
      })
      expect(await db.buffers.get(41)).toBeUndefined()
    } finally {
      await db.ai_conversations.clear()
    }
  })

  it("does not archive when persistence fails", async () => {
    await mount()
    const error = new Error("disk unavailable")
    vi.spyOn(bufferStore, "update").mockRejectedValueOnce(error)
    await act(async () => {
      await expect(editor.archiveBuffer(41)).rejects.toBe(error)
    })
    expect((await db.buffers.get(41))?.archived).not.toBe(true)
  })
})

// Every console event whose payload carries a template id, by module, in
// source order. NOTEBOOK_EXAMPLE_LOAD sends a configured example's id;
// NOTEBOOK_EXAMPLE_COPY and NOTEBOOK_EXAMPLE_PERSONALIZE send a stored tab's
// `templateId`, which for a monitoring dashboard names its kind and template
// version, never its table. A new event sending a template id fails here
// until it is listed and, if it reads a stored tab's, covered below.
const TEMPLATE_ID_EVENTS: Record<string, string[]> = {
  "src/providers/EditorProvider/index.tsx": [
    "NOTEBOOK_EXAMPLE_LOAD", // Startup success
    "NOTEBOOK_EXAMPLE_LOAD", // Shared startup error handler
    "NOTEBOOK_EXAMPLE_COPY",
  ],
  "src/providers/EditorProvider/notebookOpeners.ts": [
    "NOTEBOOK_EXAMPLE_LOAD",
    "NOTEBOOK_EXAMPLE_LOAD",
  ],
  "src/store/buffers.ts": ["NOTEBOOK_EXAMPLE_PERSONALIZE"],
  "src/store/templateColumns.ts": ["NOTEBOOK_EXAMPLE_PERSONALIZE"],
}

describe("template telemetry of a monitoring dashboard", () => {
  it("lists every event that sends a template id", () => {
    // Given every source module
    const modules = readdirSync("src", { encoding: "utf8", recursive: true })
      .map((path) => `src/${path}`)
      .filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path))

    // When the events whose payload names a template id are listed
    const events = Object.fromEntries(
      modules.flatMap((path) => {
        const sent = [
          ...readFileSync(path, "utf8").matchAll(
            /trackEvent\(\s*ConsoleEvent\.(\w+),\s*\{([^}]*)\}/g,
          ),
        ]
          .filter(([, , payload]) => /\btemplateId\b/.test(payload))
          .map(([, event]) => event)
        return sent.length > 0 ? [[path, sent]] : []
      }),
    )

    // Then they are exactly the cataloged ones
    expect(events).toEqual(TEMPLATE_ID_EVENTS)
  })

  const TABLE = "desk_secret_trades"
  const seedSecretDashboard = () =>
    db.buffers.update(41, {
      label: `${TABLE} · monitoring`,
      notebookViewState: buildMonitoringDashboard({
        name: TABLE,
        kind: "table",
        telemetryEnabled: false,
      }),
      templateId: monitoringTemplateId("table"),
      monitoring: { target: { kind: "table", name: TABLE } },
    })

  // Each way a stored dashboard's template id is sent, and the event's
  // payload.
  const SENDS: Array<{
    action: string
    event: ConsoleEvent
    run: () => Promise<void>
    payload: Record<string, unknown>
  }> = [
    {
      action: "a duplicate",
      event: ConsoleEvent.NOTEBOOK_EXAMPLE_COPY,
      run: () =>
        userEvent.click(
          screen.getByRole("button", { name: "Duplicate notebook" }),
        ),
      payload: {},
    },
    {
      action: "a rename",
      event: ConsoleEvent.NOTEBOOK_EXAMPLE_PERSONALIZE,
      run: async () => {
        await bufferStore.update(41, { label: "My investigation" })
      },
      payload: { reason: "rename" },
    },
    {
      action: "a content edit",
      event: ConsoleEvent.NOTEBOOK_EXAMPLE_PERSONALIZE,
      run: async () => {
        const view = (await db.buffers.get(41))!.notebookViewState!
        await bufferStore.update(41, {
          notebookViewState: {
            ...view,
            cells: view.cells.map((cell, index) =>
              index === 0 ? { ...cell, value: "select 42" } : cell,
            ),
          },
        })
      },
      payload: { reason: "content" },
    },
    {
      action: "a column arrangement",
      event: ConsoleEvent.NOTEBOOK_EXAMPLE_PERSONALIZE,
      run: () => markTemplateColumnsCustomized(41),
      payload: { reason: "columns" },
    },
  ]

  it.each(SENDS)(
    "sends the template id without the table name on $action",
    async ({ event, run, payload }) => {
      // Given an unedited dashboard of a table on screen
      await seedSecretDashboard()
      await mount()

      // When the user acts on it
      await act(run)

      // Then the event names the dashboard's template and version only, and
      // no event carries the table name
      await waitFor(() => expect(events(event)).toHaveLength(1))
      expect(events(event)[0][1]).toEqual({
        templateId: monitoringTemplateId("table"),
        ...payload,
      })
      expect(JSON.stringify(vi.mocked(trackEvent).mock.calls)).not.toContain(
        TABLE,
      )
    },
  )
})
