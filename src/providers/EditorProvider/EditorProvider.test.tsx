import { textOf } from "../../utils/mcp/types"
// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react"
import { Provider } from "react-redux"
import { createStore } from "redux"
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import { findHook, queryHook, renderComponent } from "../../test/component"
import { db } from "../../store/db"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"
import {
  BufferType,
  bufferStore,
  makeBuffer,
  type Buffer,
  type Metric,
} from "../../store/buffers"
import { MetricType } from "../../scenes/Editor/Metrics/utils"
import type { NotebookViewState } from "../../store/notebook"
import { buildMonitoringDashboard } from "../../utils/monitoring/dashboard"
import {
  enqueueBufferTask,
  bufferQueueDepth,
} from "../../utils/notebooks/notebookBufferQueue"
import {
  registerController,
  unregisterController,
} from "../../utils/notebooks/notebookController"
import * as notebookControllers from "../../utils/notebooks/notebookController"
import { NotebookToolError } from "../../utils/notebooks/notebookToolError"
import { notebookErrorHint } from "../../utils/notebooks/notebookToolMessages"
import { SettingContext } from "../SettingsProvider/context"
import type { ConsoleConfig, ExampleDashboard } from "../SettingsProvider/types"
import { ExampleList } from "../../scenes/TabsPanel/ExampleList"
import { TabGroupList } from "../../scenes/TabsPanel/TabGroupList"
import { Tabs } from "../../scenes/Editor/Monaco/tabs"
import rootReducer from "../../store/reducers"
import { StoreKey } from "../../utils/localStorage/types"
import { monitoringTemplateId } from "../../utils/monitoring/identity"
import type { MonitoringTarget } from "../../utils/monitoring/types"
import type { ExampleStartup } from "../../utils/examples/exampleLink"
import {
  getBufferActionSeq,
  getWorkspace,
  on,
  requireWorkspace,
  type NotebookWorkspaceController,
  type UserActionEvent,
} from "../../utils/notebooks/notebookAIBridge"
import {
  emitAgentEdit,
  onAgentEdit,
  type AgentEdit,
} from "../../utils/notebooks/agentActivity"
import {
  useAgentChanges,
  type AgentChanges,
} from "../../scenes/Footer/MCPBridgeStatus/useAgentChanges"
import { NotebookWorkspaceBridge } from "../../scenes/Editor/Notebook/NotebookWorkspaceBridge"
import { createModelToolsClient } from "../../utils/ai/aiAssistant"
import type { Client } from "../../utils/questdb/client"
import { dispatchTool } from "../../utils/tools/dispatch"
import { dispatchMCPTool } from "../../utils/mcp/dispatchMCPTool"
import { createNotebookFreshness } from "../../utils/notebooks/notebookFreshness"
import type { ToolSurface } from "../../utils/ai/types"
import {
  ALL_DEFINITIONS,
  RETIRED_MCP_TOOL_REPLACEMENTS,
} from "../../utils/tools/tools"
import type { Permissions } from "../../utils/tools/permissions"
import {
  loadSnapshotCellIds,
  MAX_PERSISTED_PASSIVE_NOTEBOOKS,
  pruneToRecentNotebooks,
  saveCellSnapshot,
} from "../../store/notebookResults"
import { persistCellSnapshot } from "../../scenes/Editor/Notebook/persistCellSnapshot"
import { createQueryKey } from "../../scenes/Editor/Monaco/utils"
import {
  EditorProvider,
  MAX_TABS,
  useEditor,
  type EditorContext,
} from "./index"

vi.mock("@monaco-editor/react", () => ({
  loader: { init: () => new Promise(() => undefined), config: () => undefined },
}))
vi.mock(
  "../../scenes/Editor/Monaco/questdb-sql/useSchemaCompletionProvider",
  () => ({ useSchemaCompletionProvider: () => undefined }),
)
vi.mock("../../modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(() => Promise.resolve()),
}))

const toastError = vi.hoisted(() => vi.fn())
const toastInfo = vi.hoisted(() =>
  vi.fn<[content: unknown, options?: unknown], void>(),
)
vi.mock("../../components/Toast", () => ({
  toast: { error: toastError, success: vi.fn(), info: toastInfo },
}))

// The latest context value, read after every provider render.
let editor: EditorContext
const Probe = () => {
  editor = useEditor()
  return (
    <>
      <div data-hook="editor-ready">{editor.activeBuffer.label}</div>
      {editor.pendingDashboardTitle === undefined && (
        <div data-hook="editor-content">{editor.activeBuffer.label}</div>
      )}
    </>
  )
}

// A console tab export holding one notebook, at the console's database version.
const exampleFile = (label: string) => ({
  formatName: "dexie",
  data: {
    databaseVersion: db.verno,
    data: [
      {
        tableName: "buffers",
        rows: [
          {
            label,
            value: "",
            position: 0,
            notebookViewState: {
              cells: [{ id: "c1", position: 0, value: "select 1" }],
            },
          },
        ],
      },
    ],
  },
})

// The Tabs panel's example rows, marked active the way TabLists marks them.
const ExampleRows = ({ examples }: { examples: ExampleDashboard[] }) => {
  const { buffers, activeBuffer } = useEditor()
  return (
    <ExampleList
      examples={examples}
      activeTemplateId={
        buffers.find((buffer) => buffer.id === activeBuffer.id)?.templateId
      }
    />
  )
}

// Whether the latest renderProvider mounted the workspace bridge.
let workspaceBridgeMounted = false

const renderProvider = (
  consoleConfig: ConsoleConfig = {},
  withWorkspace = false,
  panel?: React.ReactNode,
) => {
  workspaceBridgeMounted = withWorkspace
  return renderComponent(
    <SettingContext.Provider
      value={{
        settings: {},
        preferences: {},
        consoleConfig,
        warnings: [],
        refreshSettingsAndPreferences: () =>
          Promise.resolve({ settings: {}, preferences: {} }),
      }}
    >
      <EditorProvider>
        {withWorkspace && <NotebookWorkspaceBridge />}
        {panel}
        <Probe />
      </EditorProvider>
    </SettingContext.Provider>,
  )
}

const seed = async (rows: Array<Partial<Buffer>>, activeIndex = 0) => {
  await db.buffers.clear()
  const ids: number[] = []
  for (const [position, row] of rows.entries()) {
    ids.push(
      await db.buffers.add(
        makeBuffer({ label: `Tab ${position}`, position, ...row }),
      ),
    )
  }
  await bufferStore.setActiveId(ids[activeIndex])
  return ids
}

const activeId = async () => (await bufferStore.getActiveId())?.value

const fakeModel = (value: string) => ({
  getValue: () => value,
  getFullModelRange: () => ({}),
  dispose: () => undefined,
})

// The provider has rendered its children, and a mounted workspace bridge has
// registered the workspace: it does so in an effect, which React 19 may run
// after the render has reached the DOM.
const waitForReady = async () => {
  await findHook("editor-ready")
  if (workspaceBridgeMounted) {
    await waitFor(() => expect(getWorkspace()).toBeDefined())
  }
}

const openPositions = async () =>
  (await db.buffers.toArray())
    .filter((buffer) => !buffer.archived)
    .sort((left, right) => left.position - right.position)
    .map((buffer) => [buffer.label, buffer.position])

// An agent tool call through the dispatcher, with every permission granted.
const allGranted: Permissions = {
  grantSchemaAccess: true,
  read: true,
  write: true,
}
const dqlValidator = () =>
  Promise.resolve({ query: "", columns: [], timestamp: 0 })
const callTool = (tool: string, args: Record<string, unknown>) =>
  dispatchTool(
    tool,
    args,
    createModelToolsClient({} as Client),
    () => undefined,
    allGranted,
    dqlValidator,
  )
type ToolResult = Awaited<ReturnType<typeof dispatchTool>>
const expectSucceeded = (result: ToolResult | undefined) =>
  expect(result, result?.content).toEqual({
    content: expect.any(String) as string,
  })

// Example files are parsed with importTabs, loaded on demand; a cold import
// takes seconds, so load it once up front.
beforeAll(async () => {
  await import("../../scenes/Editor/Monaco/importTabs")
}, 30_000)

beforeEach(async () => {
  toastError.mockReset()
  toastInfo.mockReset()
  vi.mocked(trackEvent).mockClear()
  vi.stubGlobal(
    "matchMedia",
    () =>
      ({
        matches: false,
        addListener: () => undefined,
        removeListener: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList,
  )
  await db.open()
  if (!(await bufferStore.getActiveId())) {
    await db.editor_settings.add({ key: "activeBufferId", value: 0 })
  }
})

describe("EditorProvider: next active tab", () => {
  it.each(["closeBuffer", "deleteBuffer"] as const)(
    "returns to the startup tab after switching and calling %s",
    async (remove) => {
      // Given tabs B, C, A with A restored as the active tab
      const [b, , a] = await seed(
        [
          { label: "B", value: "select 1" },
          { label: "C", value: "select 2" },
          { label: "A", value: "select 3" },
        ],
        2,
      )
      renderProvider()
      await waitForReady()
      expect(editor.activeBuffer.id).toBe(a)

      // When the user switches to B and then removes B
      await act(async () => {
        await editor.setActiveBuffer(
          editor.buffers.find((x) => x.id === b) as Buffer,
        )
      })
      await act(() => editor[remove](b))

      // Then the startup tab A becomes active instead of the neighbour C
      expect(editor.activeBuffer.id).toBe(a)
      expect(await activeId()).toBe(a)
    },
  )

  it("keeps earlier visits in order when a tab is revisited or activated again", async () => {
    // Given D at startup, followed by visits to A, B and A again
    const [a, b, , d] = await seed(
      [
        { label: "A", value: "select 1" },
        { label: "B", value: "select 2" },
        { label: "C", value: "select 3" },
        { label: "D", value: "select 4" },
      ],
      3,
    )
    renderProvider()
    await waitForReady()
    for (const id of [a, b, a, a]) {
      await act(async () => {
        await editor.setActiveBuffer(
          editor.buffers.find((x) => x.id === id) as Buffer,
        )
      })
    }

    // When the revisited A is closed, followed by B
    await act(() => editor.closeBuffer(a))
    expect(editor.activeBuffer.id).toBe(b)
    await act(() => editor.closeBuffer(b))

    // Then the earlier startup visit to D wins over the unvisited neighbour C
    expect(editor.activeBuffer.id).toBe(d)
  })

  it("records the visible startup tab when the stored active tab is closed", async () => {
    // Given a closed stored active tab and A selected as the startup fallback
    const [a, b] = await seed(
      [
        { label: "A", position: 2, value: "select 1" },
        { label: "B", position: 0, value: "select 2" },
        { label: "C", position: 1, value: "select 3" },
        { archived: true, position: -1, value: "select 4" },
      ],
      3,
    )
    renderProvider()
    await waitForReady()
    expect(editor.activeBuffer.id).toBe(a)

    // When the user switches to B and closes it
    await act(async () => {
      await editor.setActiveBuffer(
        editor.buffers.find((x) => x.id === b) as Buffer,
      )
    })
    await act(() => editor.closeBuffer(b))

    // Then A was the actual outgoing tab and becomes active again
    expect(editor.activeBuffer.id).toBe(a)
  })

  it("records each outgoing tab when switch requests overlap", async () => {
    // Given A at startup and two requests to switch to B and then C
    const [b, c, a] = await seed(
      [
        { label: "B", value: "select 1" },
        { label: "C", value: "select 2" },
        { label: "A", value: "select 3" },
      ],
      2,
    )
    renderProvider()
    await waitForReady()
    const originalEditor = editor

    // When the requests overlap and the user then closes C
    await act(async () => {
      await Promise.all(
        [b, c].map((id) =>
          originalEditor.setActiveBuffer(
            originalEditor.buffers.find((x) => x.id === id) as Buffer,
          ),
        ),
      )
    })
    expect(editor.activeBuffer.id).toBe(c)
    await act(() => editor.closeBuffer(c))

    // Then B was the last tab left and becomes active before A
    expect(editor.activeBuffer.id).toBe(b)
    await act(() => editor.closeBuffer(b))
    expect(editor.activeBuffer.id).toBe(a)
  })

  it("does not record a closed tab again when activating its replacement", async () => {
    // Given A at startup, then a visit to B
    const [c, a, b] = await seed(
      [
        { label: "C", value: "select 1" },
        { label: "A", value: "select 2" },
        { label: "B", value: "select 3" },
      ],
      1,
    )
    renderProvider({}, true)
    await waitForReady()
    await act(async () => {
      await editor.setActiveBuffer(
        editor.buffers.find((x) => x.id === b) as Buffer,
      )
    })

    // When B is closed and an agent reopens it in the background
    await act(() => editor.closeBuffer(b))
    expect(editor.activeBuffer.id).toBe(a)
    await waitFor(() =>
      expect(editor.buffers.find((x) => x.id === b)?.archived).toBe(true),
    )
    await act(() => requireWorkspace().restoreTab(b))
    await waitFor(() =>
      expect(editor.buffers.find((x) => x.id === b)?.archived).toBe(false),
    )
    await act(() => editor.closeBuffer(a))

    // Then the neighbour C wins because B has no remaining visit in history
    expect(editor.activeBuffer.id).toBe(c)
  })

  it("does not record a closed-tab preview as an open-tab visit", async () => {
    // Given A at startup, a closed tab and an unvisited C
    const [a, closed, c] = await seed([
      { label: "A", value: "select 1" },
      { archived: true, position: -1, value: "select 2" },
      { label: "C", value: "select 3" },
    ])
    renderProvider({}, true)
    await waitForReady()

    // When the user previews the closed tab, switches to C and reopens the preview in the background
    await act(() => editor.previewBuffer(closed))
    await act(async () => {
      await editor.setActiveBuffer(
        editor.buffers.find((x) => x.id === c) as Buffer,
      )
    })
    await act(() => requireWorkspace().restoreTab(closed))
    await waitFor(() =>
      expect(editor.buffers.find((x) => x.id === closed)?.archived).toBe(false),
    )
    await act(() => editor.closeBuffer(c))

    // Then the earlier visit to A wins over the reopened preview
    expect(editor.activeBuffer.id).toBe(a)
  })

  it("activates the most recently used tab, not the left neighbour", async () => {
    // Given four open tabs, of which B and then D were used last
    const [, b, , d] = await seed(
      [{ value: "a" }, { value: "b" }, { value: "c" }, { value: "d" }],
      0,
    )
    renderProvider()
    await waitForReady()
    await act(async () => {
      await editor.setActiveBuffer(
        editor.buffers.find((x) => x.id === b) as Buffer,
      )
    })
    await act(async () => {
      await editor.setActiveBuffer(
        editor.buffers.find((x) => x.id === d) as Buffer,
      )
    })

    // When the active tab D is closed
    await act(() => editor.closeBuffer(d))

    // Then B, the last one used, becomes active (the left neighbour is C)
    await waitFor(async () => expect(await activeId()).toBe(b))
    expect(editor.activeBuffer.id).toBe(b)
  })

  it("seeds the next tab from storage, not from a stale render", async () => {
    // Given a caller holding the context from an earlier render (an editor
    // action registered at mount, say)
    const [a, b] = await seed([{ value: "old a" }, { value: "b" }], 1)
    renderProvider()
    await waitForReady()
    const staleEditor = editor

    // When A's content changes in storage, then the stale caller deletes B
    await db.buffers.update(a, { value: "new a" })
    await waitFor(() =>
      expect(editor.buffers.find((x) => x.id === a)?.value).toBe("new a"),
    )
    await act(() => staleEditor.deleteBuffer(b))

    // Then A opens with its saved content, not the stale snapshot
    await waitFor(() => expect(editor.activeBuffer.id).toBe(a))
    expect(editor.activeBuffer.value).toBe("new a")
  })
})

describe("EditorProvider: workspace activation", () => {
  it.each([
    { label: "SQL", value: "select 2" },
    { label: "Metrics", metricsViewState: { metrics: [] } },
    { label: "Notebook", notebookViewState: { cells: [] } },
  ])(
    "activates a restored $label tab without waiting for a render",
    async (tab) => {
      // Given a closed tab and the agent's workspace controller
      const [, closed] = await seed([
        { label: "Open", value: "select 1" },
        { ...tab, archived: true, archivedAt: 1, position: -1 },
      ])
      renderProvider({}, true)
      await waitForReady()

      // When the agent restores and activates it in the same tool batch
      await act(async () => {
        const workspace = requireWorkspace()
        await workspace.restoreTab(closed)
        await workspace.activateTab(closed)
      })

      // Then the restored tab becomes active with its saved content
      expect(await activeId()).toBe(closed)
      expect(editor.activeBuffer).toMatchObject({ ...tab, archived: false })
    },
  )

  it.each<[string, (target: number) => Promise<unknown>, unknown]>([
    [
      "the agent's activate_notebook with an error",
      (id) => callTool("activate_notebook", { buffer_id: id }),
      {
        is_error: true,
        content: expect.stringContaining('"activation_failed"') as string,
      },
    ],
    [
      "the user's View without one",
      (id) => requireWorkspace().activateNotebook(id, null, "user"),
      true,
    ],
  ])(
    "answers %s when the user leaves a dashboard while it opens",
    async (_, activate, answer) => {
      // Given an SQL tab, and an example dashboard whose file is still fetched
      const example = { id: "trades", title: "Trades", path: "t.json" }
      const [sql, dashboard] = await seed([
        { label: "A", value: "select 1" },
        {
          label: "Trades",
          templateId: example.id,
          notebookViewState: { cells: [] },
        },
      ])
      const file = Promise.withResolvers<Response>()
      vi.stubGlobal("fetch", () => file.promise)
      localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
      renderProvider({ exampleDashboards: [example] }, true)
      await waitForReady()
      const sqlTab = editor.activeBuffer
      expect(sqlTab.id).toBe(sql)

      // When it is activated, and the user goes back to the SQL tab meanwhile
      let activated: Promise<unknown> | undefined
      act(() => void (activated = activate(dashboard)))
      await waitFor(() => expect(editor.activeBuffer.id).toBe(dashboard))
      await act(() => editor.setActiveBuffer(sqlTab))
      file.resolve(new Response(JSON.stringify(exampleFile("Trades"))))

      // Then only the agent is told that the dashboard is not on screen
      await act(async () => expect(await activated).toEqual(answer))
      expect(editor.activeBuffer.id).toBe(sql)
    },
  )
})

describe("EditorProvider: agent tab tools in one batch", () => {
  type Workspace = ReturnType<typeof requireWorkspace>
  type Call = (
    workspace: Workspace,
    ids: Record<string, number>,
  ) => Promise<unknown>

  const open = (label: string) => ({ label, value: `select '${label}'` })
  const closed = (label: string) => ({
    label,
    archived: true,
    archivedAt: 1,
    position: -1,
  })

  const outcome = (call: Promise<unknown>) =>
    call.then(
      () => "resolved",
      (error: unknown) =>
        error instanceof NotebookToolError ? error.code : String(error),
    )

  // Each batch runs a tool on a tab that an earlier call of the same batch has
  // just changed, before the provider re-renders the tab list.
  it.each<{
    batch: string
    tabs: Array<Partial<Buffer> & { label: string }>
    calls: Call[]
    outcomes: string[]
    openTabs: Array<[string, number]>
  }>([
    {
      batch: "restore_tab E, then restore_tab D",
      tabs: [open("A"), closed("D"), closed("E")],
      calls: [
        (ws, ids) => ws.restoreTab(ids.E),
        (ws, ids) => ws.restoreTab(ids.D),
      ],
      outcomes: ["resolved", "resolved"],
      openTabs: [
        ["A", 0],
        ["E", 1],
        ["D", 2],
      ],
    },
    {
      batch: "restore_tab D, then archive_tab D",
      tabs: [open("A"), closed("D")],
      calls: [
        (ws, ids) => ws.restoreTab(ids.D),
        (ws, ids) => ws.archiveTab(ids.D),
      ],
      outcomes: ["resolved", "resolved"],
      openTabs: [["A", 0]],
    },
    {
      batch: "restore_tab D, then archive_tab A",
      tabs: [open("A"), closed("D")],
      calls: [
        (ws, ids) => ws.restoreTab(ids.D),
        (ws, ids) => ws.archiveTab(ids.A),
      ],
      outcomes: ["resolved", "resolved"],
      openTabs: [["D", 0]],
    },
    {
      batch: "restore_tab D, then delete_tab A",
      tabs: [open("A"), closed("D")],
      calls: [
        (ws, ids) => ws.restoreTab(ids.D),
        (ws, ids) => ws.deleteTab(ids.A),
      ],
      outcomes: ["resolved", "resolved"],
      openTabs: [["D", 0]],
    },
    {
      batch: "create_notebook N, then rename_tab N",
      tabs: [open("A")],
      calls: [
        async (ws, ids) => {
          ids.N = (await ws.createNotebook({ label: "N" })).bufferId
        },
        (ws, ids) => ws.renameTab(ids.N, "Renamed"),
      ],
      outcomes: ["resolved", "resolved"],
      openTabs: [
        ["A", 0],
        ["Renamed", 1],
      ],
    },
  ])(
    "acts on the stored tabs for $batch",
    async ({ tabs, calls, outcomes, openTabs }) => {
      // Given the tabs, with the first one active
      const seeded = await seed(tabs)
      const ids = Object.fromEntries(
        tabs.map((tab, index): [string, number] => [tab.label, seeded[index]]),
      )
      renderProvider({}, true)
      await waitForReady()
      const workspace = requireWorkspace()
      const results: string[] = []

      // When the agent sends the calls in one tool batch
      await act(async () => {
        for (const call of calls) {
          results.push(await outcome(call(workspace, ids)))
        }
      })

      // Then each call sees what the earlier ones did
      expect(results).toEqual(outcomes)
      expect(await openPositions()).toEqual(openTabs)
    },
  )

  const notebookView: NotebookViewState = {
    cells: [{ id: "c1", position: 0, value: "select 1" }],
  }
  const notebook = (label: string, fields: Partial<Buffer> = {}) => ({
    label,
    notebookViewState: notebookView,
    ...fields,
  })

  // The stored tabs by label, and the tab the editor shows.
  const workspaceTabs = async () => {
    const rows = await db.buffers.toArray()
    const active = await activeId()
    return {
      open: rows
        .filter((row) => !row.archived)
        .sort((left, right) => left.position - right.position)
        .map((row) => row.label),
      closed: rows.filter((row) => row.archived).map((row) => row.label),
      active: rows.find((row) => row.id === active)?.label,
      shown: editor.activeBuffer.label,
    }
  }

  // Each earlier call leaves notebook N open after the active tab A and
  // resolves N's id.
  const earlierCalls: Array<{
    earlier: string
    tabs: Array<Partial<Buffer> & { label: string }>
    run: (ids: Record<string, number>) => Promise<number>
  }> = [
    {
      earlier: "restore_tab N",
      tabs: [open("A"), notebook("N", closed("N"))],
      run: async (ids) => {
        expectSucceeded(await callTool("restore_tab", { buffer_id: ids.N }))
        return ids.N
      },
    },
    {
      earlier: "create_notebook N",
      tabs: [open("A")],
      run: async () => {
        const created = await callTool("create_notebook", { label: "N" })
        expectSucceeded(created)
        return (JSON.parse(created.content) as { bufferId: number }).bufferId
      },
    },
    {
      earlier: "rename_tab Old to N",
      tabs: [open("A"), notebook("Old")],
      run: async (ids) => {
        expectSucceeded(
          await callTool("rename_tab", { buffer_id: ids.Old, label: "N" }),
        )
        return ids.Old
      },
    },
  ]

  // One agent tool per workspace operation, called on N, and the tabs it
  // leaves.
  const toolOnN: Record<
    keyof NotebookWorkspaceController,
    {
      tool: string
      args: (target: number) => Record<string, unknown>
      after: { open: string[]; closed: string[]; active: string }
    }
  > = {
    createNotebook: {
      tool: "create_notebook",
      args: () => ({ label: "M" }),
      after: { open: ["A", "N", "M"], closed: [], active: "A" },
    },
    duplicateNotebook: {
      tool: "duplicate_notebook",
      args: (target) => ({ buffer_id: target }),
      after: { open: ["A", "N", "N (copy)"], closed: [], active: "A" },
    },
    archiveTab: {
      tool: "archive_tab",
      args: (target) => ({ buffer_id: target }),
      after: { open: ["A"], closed: ["N"], active: "A" },
    },
    restoreTab: {
      tool: "restore_tab",
      args: (target) => ({ buffer_id: target }),
      after: { open: ["A", "N"], closed: [], active: "A" },
    },
    activateTab: {
      tool: "activate_tab",
      args: (target) => ({ buffer_id: target }),
      after: { open: ["A", "N"], closed: [], active: "N" },
    },
    renameTab: {
      tool: "rename_tab",
      args: (target) => ({ buffer_id: target, label: "M" }),
      after: { open: ["A", "M"], closed: [], active: "A" },
    },
    deleteTab: {
      tool: "delete_tab",
      args: (target) => ({ buffer_id: target }),
      after: { open: ["A"], closed: [], active: "A" },
    },
    activateNotebook: {
      tool: "activate_notebook",
      args: (target) => ({ buffer_id: target }),
      after: { open: ["A", "N"], closed: [], active: "N" },
    },
  }

  const toolCases = earlierCalls.flatMap((earlierCall) =>
    Object.entries(toolOnN).map(([operation, toolCall]) => ({
      ...earlierCall,
      ...toolCall,
      operation,
    })),
  )

  it("has a tool case for every workspace operation", async () => {
    // Given the mounted workspace
    await seed([open("A")])
    renderProvider({}, true)
    await waitForReady()

    // When its operations are listed
    const operations = Object.keys(requireWorkspace()).sort()

    // Then each one has a tool case
    expect(operations).toEqual(Object.keys(toolOnN).sort())
  })

  const runToolAfterEarlierCall = async ({
    tabs,
    run,
    tool,
    args,
    after,
  }: (typeof toolCases)[number]) => {
    // Given tab A, active, and the tabs the earlier call changes
    const seeded = await seed(tabs)
    const ids = Object.fromEntries(
      tabs.map((tab, index): [string, number] => [tab.label, seeded[index]]),
    )
    renderProvider({}, true)
    await waitForReady()
    let result: ToolResult | undefined

    // When one tool batch changes N and calls the tool on N before the tab
    // list re-renders
    await act(async () => {
      const target = await run(ids)
      result = await callTool(tool, args(target))
    })

    // Then the tool acts on N as the earlier call left it
    expectSucceeded(result)
    expect(await workspaceTabs()).toEqual({ ...after, shown: after.active })
  }

  it.each(toolCases)("$tool after $earlier", runToolAfterEarlierCall)

  it("activates a still-mounted notebook under the name an earlier call gave it", async () => {
    // Given notebook N, mounted and active, next to tab A
    const [a, n] = await seed([open("A"), notebook("N")], 1)
    renderProvider({}, true)
    await waitForReady()
    registerController({
      bufferId: n,
      kind: "live",
      readView: () => Promise.resolve(notebookView),
      mutate: vi.fn(),
      mutateWithResultStatus: vi.fn(),
      waitForVariableOptions: vi.fn(),
      runCell: vi.fn(),
    })
    const results: ToolResult[] = []

    // When one tool batch switches to A, renames N and activates N again
    // while N's notebook still holds its live claim (released on unmount)
    try {
      await act(async () => {
        results.push(
          await callTool("activate_tab", { buffer_id: a }),
          await callTool("rename_tab", { buffer_id: n, label: "M" }),
          await callTool("activate_notebook", { buffer_id: n }),
        )
      })
    } finally {
      unregisterController(n)
    }

    // Then N is active and shown under its new name
    results.forEach(expectSucceeded)
    expect(await workspaceTabs()).toEqual({
      open: ["A", "M"],
      closed: [],
      active: "M",
      shown: "M",
    })
  })

  it.each(["activate_tab", "activate_notebook"])(
    "%s brings back the notebook an earlier call of the batch switched away from",
    async (tool) => {
      // Given notebook N, mounted and active, next to tab A
      const [a, n] = await seed([open("A"), notebook("N")], 1)
      renderProvider({}, true)
      await waitForReady()
      registerController({
        bufferId: n,
        kind: "live",
        readView: () => Promise.resolve(notebookView),
        mutate: vi.fn(),
        mutateWithResultStatus: vi.fn(),
        waitForVariableOptions: vi.fn(),
        runCell: vi.fn(),
      })
      const results: ToolResult[] = []

      // When one tool batch switches to A and back to N before the tab list
      // re-renders, while N's notebook still holds its live claim
      try {
        await act(async () => {
          results.push(
            await callTool("activate_tab", { buffer_id: a }),
            await callTool(tool, { buffer_id: n }),
          )
        })
      } finally {
        unregisterController(n)
      }

      // Then N is active and shown again
      results.forEach(expectSucceeded)
      expect(await workspaceTabs()).toEqual({
        open: ["A", "N"],
        closed: [],
        active: "N",
        shown: "N",
      })
    },
  )
})

describe("EditorProvider: agent tab tools and keyboard focus", () => {
  type BackgroundToolCall = {
    tool: string
    tab: string
    fields: Partial<Buffer>
    args: (target: number) => Record<string, unknown>
  }

  const closedTab = { archived: true, archivedAt: 1, position: -1 }
  const notebookTab = {
    notebookViewState: {
      cells: [{ id: "c1", position: 0, value: "select 1" }],
    },
  }
  const onTarget = (target: number) => ({ buffer_id: target })

  // Every agent tool of each workspace operation, called on tab T while SQL
  // tab A is on screen.
  const backgroundCalls: Record<
    keyof NotebookWorkspaceController,
    BackgroundToolCall[]
  > = {
    createNotebook: [
      {
        tool: "create_notebook",
        tab: "SQL tab",
        fields: { value: "select 2" },
        args: () => ({ label: "M" }),
      },
    ],
    duplicateNotebook: [
      {
        tool: "duplicate_notebook",
        tab: "notebook",
        fields: notebookTab,
        args: onTarget,
      },
    ],
    archiveTab: [
      {
        tool: "archive_tab",
        tab: "SQL tab",
        fields: { value: "select 2" },
        args: onTarget,
      },
    ],
    restoreTab: [
      {
        tool: "restore_tab",
        tab: "closed SQL tab",
        fields: { value: "select 2", ...closedTab },
        args: onTarget,
      },
    ],
    renameTab: [
      {
        tool: "rename_tab",
        tab: "SQL tab",
        fields: { value: "select 2" },
        args: (target) => ({ buffer_id: target, label: "M" }),
      },
    ],
    deleteTab: [
      {
        tool: "delete_tab",
        tab: "SQL tab",
        fields: { value: "select 2" },
        args: onTarget,
      },
      {
        tool: "delete_tab",
        tab: "closed SQL tab",
        fields: { value: "select 2", ...closedTab },
        args: onTarget,
      },
    ],
    // The activations bring T on screen, the same way the user's View click
    // on an agent change does: they are not background actions.
    activateTab: [],
    activateNotebook: [],
  }

  const backgroundCases = Object.entries(backgroundCalls).flatMap(
    ([operation, calls]) => calls.map((call) => ({ ...call, operation })),
  )

  it("lists the agent tools of every workspace operation", async () => {
    // Given the mounted workspace
    await seed([{ label: "A", value: "select 1" }])
    renderProvider({}, true)
    await waitForReady()

    // When its operations are listed
    const operations = Object.keys(requireWorkspace()).sort()

    // Then each one lists its tools, or none for an activation
    expect(operations).toEqual(Object.keys(backgroundCalls).sort())
  })

  const runOnBackgroundTab = async ({
    tool,
    fields,
    args,
  }: (typeof backgroundCases)[number]) => {
    // Given SQL tab A in the editor, tab T behind it, and the user typing in a
    // field outside the editor
    const [, t] = await seed([
      { label: "A", value: "select 1" },
      { label: "T", ...fields },
    ])
    renderProvider(
      {},
      true,
      <>
        <input aria-label="Tables filter" />
        <textarea aria-label="SQL editor" />
      </>,
    )
    await waitForReady()
    // Monaco takes keyboard focus into its hidden textarea
    editor.editorRef.current = {
      focus: () => screen.getByRole("textbox", { name: "SQL editor" }).focus(),
    } as unknown as NonNullable<EditorContext["editorRef"]["current"]>
    const field = screen.getByRole("textbox", { name: "Tables filter" })
    field.focus()
    let result: ToolResult | undefined

    // When the agent calls the tool on T
    await act(async () => {
      result = await callTool(tool, args(t))
    })

    // Then the tool succeeds, A stays on screen and the keystrokes still go
    // to the field
    expectSucceeded(result)
    expect(editor.activeBuffer.label).toBe("A")
    expect(document.activeElement).toBe(field)
  }

  it.each(backgroundCases)(
    "$tool on a background $tab leaves keyboard focus where the user is typing",
    runOnBackgroundTab,
  )
})

// The console agent's call, with the tool context its chat providers pass,
// and an MCP bridge's call, each answering as its client sees it. `freshness`
// is the reads the caller has made: a tool that changes a notebook is refused
// until its notebook was read.
const surfaces: Record<
  ToolSurface,
  (
    tool: string,
    args: Record<string, unknown>,
    freshness?: ReturnType<typeof createNotebookFreshness>,
  ) => Promise<{ isError: boolean; text: string }>
> = {
  ai: async (tool, args, freshness = createNotebookFreshness()) => {
    const out = await dispatchTool(
      tool,
      args,
      createModelToolsClient({} as Client),
      () => undefined,
      allGranted,
      dqlValidator,
      undefined,
      { notebookFreshness: freshness },
    )
    return { isError: out.is_error === true, text: out.content }
  },
  mcp: async (tool, args, freshness = createNotebookFreshness()) => {
    const out = await dispatchMCPTool(
      {
        v: "0.5.0",
        type: "tool_call",
        requestId: `r-${tool}`,
        name: tool,
        arguments: args,
        deadlineMs: 15_000,
      },
      {
        modelToolsClient: createModelToolsClient({} as Client),
        freshness,
        metaToolContext: {
          getActiveBufferId: () => null,
          getWorkspace: () => null,
          getDigest: () => null,
        },
        permissions: { get: () => allGranted, consumeDirty: () => false },
        validateSql: dqlValidator,
      },
    )
    return { isError: out.isError === true, text: textOf(out.content[0]) }
  },
}

// Each tool on the surfaces that offer it; a retired tool only reaches the
// console from a bridge.
const surfacesOf = (tool: string): ToolSurface[] =>
  RETIRED_MCP_TOOL_REPLACEMENTS.has(tool)
    ? ["mcp"]
    : (ALL_DEFINITIONS.find((definition) => definition.name === tool)
        ?.surfaces ?? [])

describe("EditorProvider: malformed agent tab tool calls", () => {
  const missingBufferId = "buffer_id is required: a number."

  const malformedCalls: Array<{
    call: string
    tool: string
    args: (notebook: number) => Record<string, unknown>
    message: (notebook: number) => string
  }> = [
    {
      call: "rename_tab without a label",
      tool: "rename_tab",
      args: (notebook) => ({ buffer_id: notebook }),
      message: () => "label is required: a string of 1 to 100 characters.",
    },
    {
      call: "rename_tab with a numeric label",
      tool: "rename_tab",
      args: (notebook) => ({ buffer_id: notebook, label: 5 }),
      message: () => "label must be a string of 1 to 100 characters; got 5.",
    },
    {
      call: "rename_tab without a buffer_id",
      tool: "rename_tab",
      args: () => ({ label: "x" }),
      message: () => missingBufferId,
    },
    ...["archive_tab", "restore_tab", "activate_tab", "delete_tab"].map(
      (tool) => ({
        call: `${tool} without a buffer_id`,
        tool,
        args: () => ({}),
        message: () => missingBufferId,
      }),
    ),
    {
      call: "archive_tab with a buffer_id string",
      tool: "archive_tab",
      args: (notebook) => ({ buffer_id: String(notebook) }),
      message: (notebook) => `buffer_id must be a number; got "${notebook}".`,
    },
  ]

  it.each(
    malformedCalls.flatMap((malformed) =>
      surfacesOf(malformed.tool).map((surface) => ({ ...malformed, surface })),
    ),
  )(
    "answers $call on the $surface surface with a validation error and changes no tab",
    async ({ surface, tool, args, message }) => {
      // Given SQL tab A, active, and notebook N
      const [a, notebook] = await seed([
        { label: "A", value: "select 1" },
        {
          label: "N",
          notebookViewState: {
            cells: [{ id: "c1", position: 0, value: "select 1" }],
          },
        },
      ])
      renderProvider({}, true)
      await waitForReady()
      const before = await db.buffers.toArray()

      // When the agent makes the malformed call
      let result: { isError: boolean; text: string } | undefined
      await act(async () => {
        result = await surfaces[surface](tool, args(notebook))
      })

      // Then it gets a validation error naming the argument, with a hint
      expect(result?.isError).toBe(true)
      expect(JSON.parse(result?.text ?? "")).toEqual({
        error_code: "validation",
        message: `VALIDATION_ERROR: ${message(notebook)}`,
        hint: notebookErrorHint("validation"),
      })
      // And every tab, and the active one, stay as they were
      expect(await db.buffers.toArray()).toEqual(before)
      expect(await activeId()).toBe(a)
    },
  )
})

describe("EditorProvider: agent tab tools while a script runs", () => {
  // While a script runs, the tab on screen is the one running it: no agent
  // tool takes it off screen. A tool that would switch tabs is refused the
  // way activate_tab is, one that would remove the running tab is refused, and
  // every other tool works as usual and leaves the running tab on screen.
  const refusal = (message: string) => ({
    error_code: "tabs_locked",
    message,
    hint: notebookErrorHint("tabs_locked"),
  })
  const SWITCH_REFUSED = refusal(
    "Cannot switch tabs while a script is running. Wait for it to finish, then retry.",
  )
  const CLOSE_REFUSED = refusal(
    "Cannot close the tab while its script is running. Wait for it to finish, then retry.",
  )
  const DELETE_REFUSED = refusal(
    "Cannot delete the tab while its script is running. Wait for it to finish, then retry.",
  )

  const notebookTab: Partial<Buffer> = {
    notebookViewState: {
      cells: [
        { id: "c1", position: 0, value: "select 1" },
        { id: "c2", position: 1, value: "select 2" },
      ],
    },
  }
  const sqlTab: Partial<Buffer> = { value: "select 'T'" }
  const closedTab: Partial<Buffer> = {
    value: "select 'T'",
    archived: true,
    archivedAt: 1,
    position: -1,
  }
  const onTarget = (target: number) => ({ buffer_id: target })

  type LockedCall = {
    call: string
    tool: string
    // Tab T, behind the running tab A.
    t: Partial<Buffer>
    // The tab the call names: the running tab A, or T.
    target: "A" | "T"
    args: (target: number) => Record<string, unknown>
    // T's notebook is still mounted (the console has just left it).
    mounted?: boolean
    // What the agent is told, or nothing when the tool works.
    refused?: ReturnType<typeof refusal>
  }

  // Every agent tool of each workspace operation. A new operation fails to
  // compile here until its tools are listed.
  const LOCKED_CALLS: Record<keyof NotebookWorkspaceController, LockedCall[]> =
    {
      activateTab: [
        {
          call: "activate_tab on an SQL tab",
          tool: "activate_tab",
          t: sqlTab,
          target: "T",
          args: onTarget,
          refused: SWITCH_REFUSED,
        },
        {
          call: "activate_tab on a notebook",
          tool: "activate_tab",
          t: notebookTab,
          target: "T",
          args: onTarget,
          refused: SWITCH_REFUSED,
        },
      ],
      activateNotebook: [
        {
          call: "activate_notebook",
          tool: "activate_notebook",
          t: notebookTab,
          target: "T",
          args: onTarget,
          refused: SWITCH_REFUSED,
        },
        {
          call: "activate_notebook focusing a cell",
          tool: "activate_notebook",
          t: notebookTab,
          target: "T",
          args: (target) => ({ buffer_id: target, cell_to_focus: "c2" }),
          refused: SWITCH_REFUSED,
        },
        {
          call: "activate_notebook on a notebook still mounted",
          tool: "activate_notebook",
          t: notebookTab,
          target: "T",
          args: (target) => ({ buffer_id: target, cell_to_focus: "c2" }),
          mounted: true,
          refused: SWITCH_REFUSED,
        },
      ],
      archiveTab: [
        {
          call: "archive_tab on the running tab",
          tool: "archive_tab",
          t: sqlTab,
          target: "A",
          args: onTarget,
          refused: CLOSE_REFUSED,
        },
        {
          call: "archive_tab on another tab",
          tool: "archive_tab",
          t: sqlTab,
          target: "T",
          args: onTarget,
        },
      ],
      deleteTab: [
        {
          call: "delete_tab on the running tab",
          tool: "delete_tab",
          t: sqlTab,
          target: "A",
          args: onTarget,
          refused: DELETE_REFUSED,
        },
        {
          call: "delete_tab on another tab",
          tool: "delete_tab",
          t: sqlTab,
          target: "T",
          args: onTarget,
        },
      ],
      createNotebook: [
        {
          call: "create_notebook",
          tool: "create_notebook",
          t: sqlTab,
          target: "T",
          args: () => ({ label: "M" }),
        },
      ],
      duplicateNotebook: [
        {
          call: "duplicate_notebook",
          tool: "duplicate_notebook",
          t: notebookTab,
          target: "T",
          args: onTarget,
        },
      ],
      restoreTab: [
        {
          call: "restore_tab",
          tool: "restore_tab",
          t: closedTab,
          target: "T",
          args: onTarget,
        },
      ],
      renameTab: [
        {
          call: "rename_tab",
          tool: "rename_tab",
          t: sqlTab,
          target: "T",
          args: (target) => ({ buffer_id: target, label: "M" }),
        },
      ],
    }

  it("lists the agent tools of every workspace operation", async () => {
    // Given the mounted workspace
    await seed([{ label: "A", value: "select 1" }])
    renderProvider({}, true)
    await waitForReady()

    // When its operations are listed
    const operations = Object.keys(requireWorkspace()).sort()

    // Then each one lists its tools
    expect(operations).toEqual(Object.keys(LOCKED_CALLS).sort())
  })

  // When the agent's call comes: once the script's lock has rendered, or
  // right after the script started, before React renders the lock.
  const LOCK_TIMINGS = ["after the lock renders", "before the lock renders"]
  const cases = Object.values(LOCKED_CALLS)
    .flat()
    .flatMap((call) =>
      surfacesOf(call.tool).flatMap((surface) =>
        LOCK_TIMINGS.map((timing) => ({ ...call, surface, timing })),
      ),
    )

  it.each(cases)(
    "$call from the $surface surface $timing leaves the running tab on screen",
    async ({ tool, t, target, args, mounted, refused, surface, timing }) => {
      // Given SQL tab A running a script, which locks the tabs, and tab T
      // behind it, read by the agent; the script starts before the agent's
      // call, or in the same task as it
      const lockRendered = timing === "after the lock renders"
      const [a, tId] = await seed([
        { label: "A", value: "select 1;\nselect 2;" },
        { label: "T", ...t },
      ])
      renderProvider({}, true)
      await waitForReady()
      if (mounted) {
        registerController({
          bufferId: tId,
          kind: "live",
          readView: () =>
            Promise.resolve(t.notebookViewState as NotebookViewState),
          mutate: vi.fn(),
          mutateWithResultStatus: vi.fn(),
          waitForVariableOptions: vi.fn(),
          runCell: vi.fn(),
        })
      }
      if (lockRendered) act(() => editor.setTabsDisabled(true))
      const freshness = createNotebookFreshness()
      freshness.recordRead(tId, getBufferActionSeq(tId))
      const before = await db.buffers.toArray()

      // When the agent calls the tool (act holds React's renders until the
      // call has finished)
      let result: { isError: boolean; text: string } | undefined
      try {
        await act(async () => {
          if (!lockRendered) editor.setTabsDisabled(true)
          result = await surfaces[surface](
            tool,
            args(target === "A" ? a : tId),
            freshness,
          )
        })
      } finally {
        if (mounted) unregisterController(tId)
      }

      // Then a refused tool is told so and changes no tab; any other works
      if (refused) {
        expect(result?.isError).toBe(true)
        expect(JSON.parse(result?.text ?? "")).toEqual(refused)
        expect(await db.buffers.toArray()).toEqual(before)
      } else {
        expect(result?.isError, result?.text).toBe(false)
      }
      // And the running tab stays on screen
      expect(await activeId()).toBe(a)
      expect(editor.activeBuffer.id).toBe(a)
    },
  )

  it.each(["activate_tab", "activate_notebook"])(
    "%s switches to the notebook once the script ends",
    async (tool) => {
      // Given a notebook the agent could not switch to while a script ran
      const [a, notebook] = await seed([
        { label: "A", value: "select 1;\nselect 2;" },
        { label: "T", ...notebookTab },
      ])
      renderProvider({}, true)
      await waitForReady()
      act(() => editor.setTabsDisabled(true))
      let refused: ToolResult | undefined
      await act(async () => {
        refused = await callTool(tool, onTarget(notebook))
      })
      expect(refused?.is_error).toBe(true)
      expect(await activeId()).toBe(a)

      // When the script ends and the agent retries
      act(() => editor.setTabsDisabled(false))
      let retried: ToolResult | undefined
      await act(async () => {
        retried = await callTool(tool, onTarget(notebook))
      })

      // Then the notebook is on screen
      expectSucceeded(retried)
      expect(await activeId()).toBe(notebook)
      expect(editor.activeBuffer.id).toBe(notebook)
    },
  )

  // The footer's notice of the agent's changes, whose View the user clicks.
  let agentChanges: AgentChanges
  const AgentChangesProbe = () => {
    agentChanges = useAgentChanges()
    return null
  }

  it("refuses the user's View on an agent's change like activate_notebook, then opens the notebook once the script ends", async () => {
    // Given SQL tab A running a script, and the footer's notice of the
    // agent's change to notebook T behind it
    const [a, notebook] = await seed([
      { label: "A", value: "select 1;\nselect 2;" },
      { label: "T", ...notebookTab },
    ])
    renderProvider({}, true, <AgentChangesProbe />)
    await waitForReady()
    act(() => editor.setTabsDisabled(true))
    act(() => emitAgentEdit({ bufferId: notebook, cellId: "c2" }))
    await waitFor(() => expect(agentChanges.hasUnseen).toBe(true))
    const before = await db.buffers.toArray()

    // When the user clicks View
    await act(() => agentChanges.view())

    // Then no tab changes and the running tab stays on screen, the user gets
    // the script lock's notice, and the agent's change is still to be seen
    expect(await db.buffers.toArray()).toEqual(before)
    expect(await activeId()).toBe(a)
    expect(editor.activeBuffer.id).toBe(a)
    expect(toastInfo.mock.calls.map(([content]) => content)).toEqual([
      "A script is running. View the agent's changes once it finishes.",
    ])
    expect(toastError).not.toHaveBeenCalled()
    expect(agentChanges.hasUnseen).toBe(true)

    // When the script ends and the user clicks View again
    act(() => editor.setTabsDisabled(false))
    await act(() => agentChanges.view())

    // Then the notebook is on screen and the notice is gone
    expect(await activeId()).toBe(notebook)
    expect(editor.activeBuffer.id).toBe(notebook)
    expect(agentChanges.hasUnseen).toBe(false)
  })
})

describe("EditorProvider: archive_tab and the user's X", () => {
  const archiveTabDescription =
    ALL_DEFINITIONS.find((tool) => tool.name === "archive_tab")?.description ??
    ""
  const historyPromise =
    /moves to the closed-tabs history with its content intact/
  const comparisonWithTheX = /\bthe X\b/

  const example = { id: "trades", title: "Trades", path: "t.json" }
  const cells = [{ id: "c1", position: 0, value: "select 1" }]
  const metric: Metric = {
    tableId: 1,
    metricType: MetricType.WAL_ROW_THROUGHPUT,
    position: 0,
    color: "#ff0000",
    removed: false,
  }
  // Each tab kind with and without content. A new kind fails to compile here
  // until it has both cases.
  const contentByKind: Record<
    BufferType,
    Record<"with content" | "empty", Partial<Buffer>>
  > = {
    [BufferType.SQL]: {
      "with content": { value: "select 1" },
      empty: { value: "" },
    },
    [BufferType.METRICS]: {
      "with content": { metricsViewState: { metrics: [metric] } },
      empty: { metricsViewState: { metrics: [] } },
    },
    [BufferType.NOTEBOOK]: {
      "with content": { notebookViewState: { cells } },
      empty: { notebookViewState: { cells: [] } },
    },
  }
  // The tab as seeded, and the content a close into the history keeps.
  const tabCases: Array<{
    tab: string
    fields: Partial<Buffer>
    content: Partial<Buffer>
  }> = [
    ...Object.entries(contentByKind).flatMap(([kind, variants]) =>
      Object.entries(variants).map(([variant, content]) => ({
        tab: `${kind} tab, ${variant}`,
        fields: content,
        content,
      })),
    ),
    {
      tab: "example dashboard the user has not edited",
      fields: { templateId: example.id, notebookViewState: { cells } },
      content: { notebookViewState: { cells } },
    },
  ]

  // Where a close leaves the tab.
  const fateOf = (row: Buffer | undefined) =>
    row === undefined
      ? "deleted"
      : row.archived
        ? "closed-tabs history"
        : "open"

  // Seeds tab T after the active tab A, closes T the given way, and returns
  // what is stored of T.
  const closeTab = async (
    fields: Partial<Buffer>,
    close: (t: number) => Promise<void>,
  ) => {
    const [, t] = await seed([
      { label: "A", value: "select 'A'" },
      { label: "T", ...fields },
    ])
    localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
    const { unmount } = renderProvider({ exampleDashboards: [example] }, true)
    await waitForReady()
    await act(() => close(t))
    unmount()
    return db.buffers.get(t)
  }

  it.each(tabCases)(
    "archive_tab does what its description says with a $tab",
    async ({ fields, content }) => {
      // Given tab T next to the active tab A
      // When the user closes T with its X, and in a fresh workspace the agent
      // closes the same T with archive_tab
      const byX = await closeTab(fields, (t) => editor.closeBuffer(t))
      const byAgent = await closeTab(fields, (t) =>
        requireWorkspace().archiveTab(t),
      )

      // Then T is in the closed-tabs history with its content, as the
      // description says
      expect(archiveTabDescription).toMatch(historyPromise)
      expect(byAgent).toMatchObject({ archived: true, ...content })
      // and the description promises no other fate: it likens archive_tab to
      // the X only where the X also leaves T in the history
      const promised = new Set([
        "closed-tabs history",
        ...(comparisonWithTheX.test(archiveTabDescription)
          ? [fateOf(byX)]
          : []),
      ])
      expect([...promised]).toEqual([fateOf(byAgent)])
    },
  )
})

describe("EditorProvider: SQL editor position of a background tab", () => {
  const viewStateAt = (lineNumber: number) => ({
    cursorState: [
      {
        inSelectionMode: false,
        selectionStart: { lineNumber, column: 1 },
        position: { lineNumber, column: 1 },
      },
    ],
    contributionsState: {},
    viewState: {
      scrollLeft: 0,
      firstPosition: { lineNumber, column: 1 },
      firstPositionDeltaTop: 0,
    },
  })

  // The one SQL editor every SQL tab shares: it holds the active tab's model
  // and that tab's cursor and scroll.
  const showInEditor = (viewState: ReturnType<typeof viewStateAt>) => {
    let shown: ReturnType<typeof viewStateAt> | null = viewState
    let model = fakeModel("")
    editor.editorRef.current = {
      getModel: () => model,
      setModel: (next: typeof model) => {
        model = next
        shown = null
      },
      saveViewState: () => shown,
      restoreViewState: (next: ReturnType<typeof viewStateAt>) => {
        shown = next
      },
      focus: () => undefined,
    } as unknown as NonNullable<EditorContext["editorRef"]["current"]>
    editor.monacoRef.current = {
      editor: { createModel: fakeModel, setModelMarkers: () => undefined },
    } as unknown as NonNullable<EditorContext["monacoRef"]["current"]>
  }

  const closed = { archived: true, archivedAt: 1, position: -1 }

  it.each([
    {
      action: "renamed by the agent",
      fields: {},
      run: (b: number) => requireWorkspace().renameTab(b, "Renamed"),
    },
    {
      action: "closed by the agent",
      fields: {},
      run: (b: number) => requireWorkspace().archiveTab(b),
    },
    {
      action: "reopened by the agent",
      fields: closed,
      run: (b: number) => requireWorkspace().restoreTab(b),
    },
    {
      action: "renamed from the tab bar",
      fields: {},
      run: (b: number) => editor.updateBuffer(b, { label: "Renamed" }),
    },
    {
      action: "closed from the tab bar or the Tabs panel",
      fields: {},
      run: (b: number) => editor.closeBuffer(b),
    },
    {
      action: "reopened from the Tabs panel",
      fields: closed,
      run: (b: number) => editor.restoreBuffer(b),
    },
  ])("keeps its own position when it is $action", async ({ fields, run }) => {
    // Given SQL tab A in the editor with its cursor on line 1, and SQL tab B
    // whose cursor was saved on line 200
    const [, b] = await seed([
      { label: "A", value: "select 1" },
      {
        label: "B",
        value: "select 2",
        editorViewState: viewStateAt(200),
        ...fields,
      },
    ])
    renderProvider({}, true)
    await waitForReady()
    showInEditor(viewStateAt(1))

    // When B is changed while A is in the editor
    await act(() => run(b))

    // Then B keeps its own cursor, the one it reopens at
    expect((await db.buffers.get(b))?.editorViewState).toEqual(viewStateAt(200))
  })

  it("saves the active tab's own position with its edits", async () => {
    // Given SQL tab A in the editor with its cursor on line 40
    const [a] = await seed([
      { label: "A", value: "select 1", editorViewState: viewStateAt(1) },
      { label: "B", value: "select 2" },
    ])
    renderProvider()
    await waitForReady()
    showInEditor(viewStateAt(40))

    // When A's text changes
    await act(() => editor.updateBuffer(a, { value: "select 10" }))

    // Then A is saved with the cursor on line 40
    expect(await db.buffers.get(a)).toMatchObject({
      value: "select 10",
      editorViewState: viewStateAt(40),
    })
  })
})

describe("EditorProvider: adding tabs", () => {
  it("assigns distinct positions and default names to concurrent creations", async () => {
    // Given one open tab and the same creation callback for both requests
    await seed([{ label: "Initial" }])
    renderProvider()
    await waitForReady()
    const addBuffer = editor.addBuffer

    // When two tabs are created before the live query refreshes
    await act(async () => {
      await Promise.all([
        addBuffer(undefined, { activate: false }),
        addBuffer(undefined, { activate: false }),
      ])
    })

    // Then both names and positions are distinct
    expect(await openPositions()).toEqual([
      ["Initial", 0],
      ["SQL 1", 1],
      ["SQL 2", 2],
    ])
  })

  it("inserts concurrent tabs after an anchor without overlapping positions", async () => {
    // Given two tabs and the same insertion anchor for both requests
    const [anchor] = await seed([{ label: "A" }, { label: "B" }])
    renderProvider()
    await waitForReady()
    const addBuffer = editor.addBuffer

    // When both requests insert after A
    await act(async () => {
      await Promise.all([
        addBuffer(
          { label: "First" },
          { afterBufferId: anchor, activate: false },
        ),
        addBuffer(
          { label: "Second" },
          { afterBufferId: anchor, activate: false },
        ),
      ])
    })

    // Then each insertion shifts the current stored tabs
    expect(await openPositions()).toEqual([
      ["A", 0],
      ["Second", 1],
      ["First", 2],
      ["B", 3],
    ])
  })

  it("puts the new tab's text in the editor before it resolves", async () => {
    // Given an open SQL tab shown in the editor
    await seed([{ label: "Initial", value: "select 1" }])
    renderProvider()
    await waitForReady()
    let model = fakeModel("select 1")
    let selected = false
    editor.editorRef.current = {
      getModel: () => model,
      setModel: (next: typeof model) => {
        model = next
      },
      setSelection: () => {
        selected = true
      },
      saveViewState: () => null,
      restoreViewState: () => undefined,
      focus: () => undefined,
    } as unknown as NonNullable<EditorContext["editorRef"]["current"]>
    editor.monacoRef.current = {
      editor: { createModel: fakeModel, setModelMarkers: () => undefined },
    } as unknown as NonNullable<EditorContext["monacoRef"]["current"]>

    // When a query is opened in a new tab (a query sent during a preview)
    let created: Buffer | undefined
    await act(async () => {
      created = await editor.addBuffer(
        { value: "select 7" },
        { shouldSelectAll: true },
      )
    })

    // Then the new tab is active and the editor already holds its selected
    // text, so a run started right after targets it
    expect(editor.activeBuffer.id).toBe(created?.id)
    expect(model.getValue()).toBe("select 7")
    expect(selected).toBe(true)
  })

  it("enforces the tab limit across concurrent creations", async () => {
    // Given one remaining slot and two requests using the same callback
    await seed(Array.from({ length: MAX_TABS - 1 }, () => ({})))
    renderProvider()
    await waitForReady()
    const addBuffer = editor.addBuffer
    let created: Array<Buffer | undefined> = []

    // When both requests try to use the final slot
    await act(async () => {
      created = await Promise.all([
        addBuffer({ label: "First" }, { activate: false }),
        addBuffer({ label: "Second" }, { activate: false }),
      ])
    })

    // Then only one request creates a tab
    expect(created.filter(Boolean)).toHaveLength(1)
    expect(await db.buffers.count()).toBe(MAX_TABS)
    expect(toastError).toHaveBeenCalledWith(
      `Tab limit reached (${MAX_TABS}). Delete closed tabs from Tab history or the Tabs panel (Include closed tabs) to free up space.`,
    )
  })
})

describe("EditorProvider: closed-tab preview", () => {
  it("does not write content into the previewed tab until it is kept open", async () => {
    // Given a closed metrics tab next to an open SQL tab
    const metricsViewState = { metrics: [], refreshRate: "auto" }
    const [, closed] = await seed([
      { value: "select 1" },
      {
        label: "Closed metrics",
        metricsViewState: metricsViewState as Buffer["metricsViewState"],
        archived: true,
        archivedAt: 1,
        position: -1,
      },
    ])
    renderProvider()
    await waitForReady()

    // When it is previewed and the metrics view writes back a change
    await act(() => editor.previewBuffer(closed))
    await waitFor(() => expect(editor.activeBuffer.id).toBe(closed))
    await act(() =>
      editor.updateBuffer(closed, {
        metricsViewState: {
          ...metricsViewState,
          refreshRate: "1m",
        } as Buffer["metricsViewState"],
      }),
    )

    // Then the stored row is unchanged
    expect((await db.buffers.get(closed))?.metricsViewState).toEqual(
      metricsViewState,
    )

    // When the user keeps it open and changes it again
    await act(() => editor.keepBufferOpen(closed))
    await act(() =>
      editor.updateBuffer(closed, {
        metricsViewState: {
          ...metricsViewState,
          refreshRate: "1m",
        } as Buffer["metricsViewState"],
      }),
    )

    // Then the change is saved
    expect((await db.buffers.get(closed))?.metricsViewState?.refreshRate).toBe(
      "1m",
    )
  })
})

describe("EditorProvider: AI preview and highlight while a script runs", () => {
  const SCRIPT = "select 1;\nselect 2;"
  const OTHER = "select 'other'"
  const diff = (modified: string) => ({
    type: "diff" as const,
    original: "select 1",
    modified,
  })
  const code = (value: string) => ({ type: "code" as const, value })

  // The one SQL editor every SQL tab shares, showing the script tab. It
  // records each change to what is on screen: the tab shown, its cursor and
  // scroll, the AI highlight and the keyboard focus.
  const showScriptInEditor = () => {
    const changes: string[] = []
    const model = (tab: string) => ({
      tab,
      getValue: () => "",
      getFullModelRange: () => ({}),
      getPositionAt: (offset: number) => ({
        lineNumber: 1,
        column: offset + 1,
      }),
      deltaDecorations: (_old: string[], next: unknown[]) => {
        if (next.length > 0) changes.push(`highlight ${tab}`)
        return ["ai-highlight"]
      },
      isDisposed: () => false,
      dispose: () => undefined,
    })
    let shown = model("script")
    editor.editorRef.current = {
      getModel: () => shown,
      setModel: (next: typeof shown) => {
        changes.push(`show ${next.tab}`)
        shown = next
      },
      setPosition: () => changes.push(`cursor ${shown.tab}`),
      revealPositionNearTop: () => changes.push(`scroll ${shown.tab}`),
      saveViewState: () => null,
      restoreViewState: () => undefined,
      setSelection: () => undefined,
      focus: () => changes.push(`focus ${shown.tab}`),
    } as unknown as NonNullable<EditorContext["editorRef"]["current"]>
    editor.monacoRef.current = {
      editor: {
        createModel: (value: string) =>
          model(value === OTHER ? "other" : "preview"),
        setModelMarkers: () => undefined,
      },
    } as unknown as NonNullable<EditorContext["monacoRef"]["current"]>
    return changes
  }

  type Tabs = { script: number; other: number }
  // Every AI chat entry that shows something in the editor, through the
  // provider call it makes: "Diff preview" (a diff in the AI preview tab), a
  // code preview, and "Open in editor" or the context badge on a query that
  // is still in its tab (highlightQuery). `previewOpen` seeds an AI preview
  // tab from an earlier click.
  const ENTRIES: Array<{
    entry: string
    previewOpen: boolean
    // What the user does before the entry's last click, once the console has
    // rendered it: outside the click's act, which holds React's renders.
    prepare?: () => Promise<void>
    show: (tabs: Tabs) => Promise<unknown>
    // What the entry shows once the tabs are free: the AI preview tab with
    // this label, or the query's tab.
    shows: { preview: string } | { tab: keyof Tabs }
  }> = [
    {
      entry: "Diff preview, first click",
      previewOpen: false,
      show: () => editor.showPreviewBuffer(diff("select 3")),
      shows: { preview: "AI Suggestion" },
    },
    {
      entry: "Diff preview with an AI preview tab open",
      previewOpen: true,
      show: () => editor.showPreviewBuffer(diff("select 3")),
      shows: { preview: "AI Suggestion" },
    },
    {
      entry: "Diff preview clicked twice",
      previewOpen: false,
      prepare: async () => {
        await act(() => editor.showPreviewBuffer(diff("select 2")))
        // The user clicks again once the console lists the first preview.
        await waitFor(() =>
          expect(editor.buffers.some((b) => b.isPreviewBuffer)).toBe(true),
        )
      },
      show: () => editor.showPreviewBuffer(diff("select 3")),
      shows: { preview: "AI Suggestion" },
    },
    {
      entry: "Diff preview clicked twice before the tab list updates",
      previewOpen: false,
      show: () =>
        Promise.all([
          editor.showPreviewBuffer(diff("select 2")),
          editor.showPreviewBuffer(diff("select 3")),
        ]),
      shows: { preview: "AI Suggestion" },
    },
    {
      entry: "code preview, first",
      previewOpen: false,
      show: () => editor.showPreviewBuffer(code("select 3")),
      shows: { preview: "Preview" },
    },
    {
      entry: "code preview with an AI preview tab open",
      previewOpen: true,
      show: () => editor.showPreviewBuffer(code("select 3")),
      shows: { preview: "Preview" },
    },
    {
      entry: "Open in editor on a query of the script tab",
      previewOpen: false,
      show: (tabs) =>
        editor.highlightQuery(createQueryKey("select 1", 0), tabs.script),
      shows: { tab: "script" },
    },
    {
      entry: "Open in editor on a query of another tab",
      previewOpen: false,
      show: (tabs) =>
        editor.highlightQuery(createQueryKey(OTHER, 0), tabs.other),
      shows: { tab: "other" },
    },
  ]

  const openScriptTab = async (previewOpen: boolean) => {
    const [script, other] = await seed([
      { label: "Script", value: SCRIPT },
      { label: "Other", value: OTHER },
      ...(previewOpen
        ? [
            {
              label: "AI Suggestion",
              isPreviewBuffer: true,
              previewContent: {
                type: "diff" as const,
                original: "select 1",
                modified: "select 0",
              },
            },
          ]
        : []),
    ])
    renderProvider()
    await waitForReady()
    return { script, other }
  }
  const previewTabs = async () =>
    (await db.buffers.toArray()).filter((buffer) => buffer.isPreviewBuffer)
  const previewTab = async () => (await previewTabs())[0]

  it.each(ENTRIES)(
    "$entry leaves the running script's editor as it is",
    async ({ previewOpen, prepare, show, shows }) => {
      // Given a script running in the active SQL tab, which locks the tabs
      const tabs = await openScriptTab(previewOpen)
      const changes = showScriptInEditor()
      act(() => editor.setTabsDisabled(true))

      // When the user opens the AI chat's entry
      await prepare?.()
      let found: unknown
      await act(async () => {
        found = await show(tabs)
      })

      // Then the script tab stays on screen, untouched; a preview is kept in
      // the background with the newest content, and a query is still found
      expect(editor.activeBuffer.id).toBe(tabs.script)
      expect(await activeId()).toBe(tabs.script)
      expect(changes).toEqual([])
      if ("preview" in shows) {
        expect(await previewTabs()).toEqual([
          expect.objectContaining({
            label: shows.preview,
            previewContent: expect.objectContaining({
              [shows.preview === "Preview" ? "value" : "modified"]: "select 3",
            }) as unknown,
          }),
        ])
      } else {
        expect(found).toBe(true)
      }

      // When the script finishes and the user opens the entry again
      act(() => editor.setTabsDisabled(false))
      await prepare?.()
      await act(async () => {
        found = await show(tabs)
      })

      // Then it is shown: the preview tab is activated, or the
      // query's tab is shown with the query highlighted
      if ("preview" in shows) {
        const preview = await previewTab()
        expect(await previewTabs()).toHaveLength(1)
        expect(editor.activeBuffer.id).toBe(preview?.id)
        expect(await activeId()).toBe(preview?.id)
      } else {
        expect(found).toBe(true)
        expect(editor.activeBuffer.id).toBe(tabs[shows.tab])
        expect(changes).toContain(`highlight ${shows.tab}`)
        expect(changes).toContain(`cursor ${shows.tab}`)
      }
    },
  )

  it("leaves a script started while Open in editor switches tabs to run untouched", async () => {
    // Given Open in editor on a query of another tab, which has just brought
    // that tab on screen
    const tabs = await openScriptTab(false)
    const changes = showScriptInEditor()
    let highlight: Promise<boolean> = Promise.resolve(false)
    act(() => {
      highlight = editor.highlightQuery(createQueryKey(OTHER, 0), tabs.other)
    })
    await waitFor(() => expect(editor.activeBuffer.id).toBe(tabs.other))

    // When the user starts a script in that tab before the highlight lands
    act(() => editor.setTabsDisabled(true))
    let found: boolean | undefined
    await act(async () => {
      found = await highlight
    })

    // Then the query is found, but the running editor's cursor, scroll and
    // decorations are left as they are
    expect(found).toBe(true)
    expect(changes).toEqual(["show other", "focus other"])
  })

  it("opens one AI preview tab for two Diff preview clicks before the tab list updates, with the tabs free", async () => {
    // Given no script running and no AI preview tab
    await openScriptTab(false)
    const changes = showScriptInEditor()

    // When the user clicks Diff preview twice before the console lists the
    // first preview
    await act(async () => {
      await Promise.all([
        editor.showPreviewBuffer(diff("select 2")),
        editor.showPreviewBuffer(diff("select 3")),
      ])
    })

    // Then one AI preview tab holds the second suggestion and is on screen
    const previews = await previewTabs()
    expect(previews).toEqual([
      expect.objectContaining({
        label: "AI Suggestion",
        previewContent: expect.objectContaining({
          modified: "select 3",
        }) as unknown,
      }),
    ])
    expect(editor.activeBuffer.id).toBe(previews[0].id)
    expect(await activeId()).toBe(previews[0].id)
    expect(changes).toEqual(["show preview", "focus preview"])
  })

  it("reuses one of the AI preview tabs an older build left, and closes them all", async () => {
    // Given two AI preview tabs, which an older build created for two quick
    // Diff preview clicks
    const stale = {
      label: "AI Suggestion",
      isPreviewBuffer: true,
      previewContent: {
        type: "diff" as const,
        original: "select 1",
        modified: "select 0",
      },
    }
    const [, first, second] = await seed([
      { label: "Script", value: SCRIPT },
      stale,
      stale,
    ])
    renderProvider()
    await waitForReady()

    // When the user clicks Diff preview
    await act(() => editor.showPreviewBuffer(diff("select 3")))

    // Then no third preview tab opens: one of them shows the suggestion
    const previews = await previewTabs()
    expect(previews.map((preview) => preview.id).sort()).toEqual(
      [first, second].sort(),
    )
    expect(
      previews.map(
        (preview) =>
          preview.previewContent?.type === "diff" &&
          preview.previewContent.modified,
      ),
    ).toContain("select 3")

    // When the suggestion is accepted or rejected, which closes the preview
    await act(() => editor.closePreviewBuffer())

    // Then no AI preview tab is left
    expect(await previewTabs()).toEqual([])
  })
})

describe("EditorProvider: closing the AI preview tab twice at once", () => {
  let seen: UserActionEvent[] = []
  let off: () => void = () => undefined
  beforeEach(() => {
    seen = []
    off = on("user-action", (event) => seen.push(event))
  })
  afterEach(() => off())

  // Every way the console closes the AI preview tab: the AI chat's Accept,
  // Reject and Send close it with closePreviewBuffer, the tab's X with
  // closeBuffer.
  const CLOSERS: Record<string, (preview: number) => Promise<void>> = {
    "Accept, Reject or Send": () => editor.closePreviewBuffer(),
    "the preview tab's X": (preview) => editor.closeBuffer(preview),
  }
  // Where the preview is: on screen, or behind a running script's tab.
  const SETUPS = [
    { setup: "on screen", locked: false },
    { setup: "behind a running script", locked: true },
  ]
  const cases = SETUPS.flatMap((setup) =>
    Object.keys(CLOSERS).flatMap((first) =>
      Object.keys(CLOSERS).map((second) => ({ ...setup, first, second })),
    ),
  )

  it.each(cases)(
    "closes the preview $setup once when $first and $second land together",
    async ({ locked, first, second }) => {
      // Given SQL tab A and the AI preview tab, on screen unless a script
      // runs in A
      const [a, preview] = await seed(
        [
          { label: "A", value: "select 1;\nselect 2;" },
          {
            label: "AI Suggestion",
            isPreviewBuffer: true,
            previewContent: {
              type: "diff",
              original: "select 1",
              modified: "select 2",
            },
          },
        ],
        locked ? 0 : 1,
      )
      renderProvider()
      await waitForReady()
      act(() => editor.setTabsDisabled(locked))

      // When both close the preview before either has finished
      let outcomes: Array<PromiseSettledResult<void>> = []
      await act(async () => {
        outcomes = await Promise.allSettled([
          CLOSERS[first](preview),
          CLOSERS[second](preview),
        ])
      })

      // Then both succeed: the preview is gone, A is on screen, and no user
      // deletion is reported
      expect(outcomes).toEqual([
        { status: "fulfilled", value: undefined },
        { status: "fulfilled", value: undefined },
      ])
      expect(
        (await db.buffers.toArray()).map((buffer) => buffer.label),
      ).toEqual(["A"])
      expect(editor.activeBuffer.id).toBe(a)
      expect(await activeId()).toBe(a)
      expect(seen).toEqual([])
    },
  )
})

describe("EditorProvider: reload during a preview", () => {
  it("shows the closed tab's own content when it is previewed again", async () => {
    // Given a page reloaded while closed tab P was previewed, so the stored
    // active id still points at P while the console opens tab X
    const [open, closed] = await seed(
      [
        { label: "X", value: "select X" },
        {
          label: "P",
          value: "select P",
          archived: true,
          archivedAt: 1,
          position: -1,
        },
      ],
      1,
    )
    renderProvider()
    await waitForReady()
    expect(editor.activeBuffer.id).toBe(open)
    await waitFor(async () => expect(await activeId()).toBe(open))

    // And the SQL editor holds X's text
    let model = { getValue: () => "select X", dispose: () => undefined }
    editor.editorRef.current = {
      getModel: () => model,
      setModel: (next: typeof model) => {
        model = next
      },
      saveViewState: () => null,
      restoreViewState: () => undefined,
      focus: () => undefined,
    } as unknown as NonNullable<EditorContext["editorRef"]["current"]>
    editor.monacoRef.current = {
      editor: {
        createModel: (value: string) => ({
          getValue: () => value,
          dispose: () => undefined,
        }),
        setModelMarkers: () => undefined,
      },
    } as unknown as NonNullable<EditorContext["monacoRef"]["current"]>

    // When P is previewed again and kept open
    await act(() => editor.previewBuffer(closed))
    await act(() => editor.keepBufferOpen(closed))

    // Then the editor shows P's own text, so typing cannot save X's into P
    expect(editor.activeBuffer.id).toBe(closed)
    expect(model.getValue()).toBe("select P")
  })
})

describe("EditorProvider: selecting a closed tab's preview", () => {
  it("reselects the visible preview from the tab bar without reopening the stored tab", async () => {
    // Given a closed SQL tab opened as a preview from the Tabs panel
    const [, closed] = await seed([
      { label: "Pinned SQL", value: "select 1" },
      {
        label: "Closed SQL",
        value: "select 2",
        archived: true,
        archivedAt: 1,
        position: -1,
      },
    ])
    // jsdom does not draw the tab bar's decorative canvas.
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
    const TabLists = () => {
      const { buffers } = useEditor()
      return (
        <>
          <Tabs />
          <TabGroupList rows={buffers.filter((buffer) => buffer.archived)} />
        </>
      )
    }
    renderProvider(
      {},
      false,
      <Provider store={createStore(rootReducer)}>
        <TabLists />
      </Provider>,
    )
    fireEvent.click(await screen.findByRole("treeitem", { name: "Closed SQL" }))
    await screen.findByRole("tab", { name: "Closed SQL", selected: true })
    expect(await db.buffers.get(closed)).toMatchObject({ archived: true })
    expect((await db.buffers.get(closed))?.isTemporary).toBeUndefined()

    const select = (name: string) => {
      const handle = within(screen.getByRole("tab", { name })).getByRole(
        "presentation",
      )
      // The drag handle selects on primary pointer down, not click.
      fireEvent(
        handle,
        new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
      )
      fireEvent(
        document,
        new MouseEvent("pointerup", { bubbles: true, button: 0 }),
      )
    }

    // When the user switches to the pinned tab, then back to the visible preview
    select("Pinned SQL")
    await screen.findByRole("tab", { name: "Pinned SQL", selected: true })
    expect(
      screen.getByRole("tab", { name: "Closed SQL", selected: false }),
    ).toBeVisible()
    select("Closed SQL")

    // Then the closed SQL is shown as a preview and the stored row stays closed
    await screen.findByRole("tab", { name: "Closed SQL", selected: true })
    expect(editor.activeBuffer).toMatchObject({
      id: closed,
      value: "select 2",
      isTemporary: true,
    })
    expect(await db.buffers.get(closed)).toMatchObject({ archived: true })
    expect((await db.buffers.get(closed))?.isTemporary).toBeUndefined()
  })
})

describe("EditorProvider: closing the previewed tab", () => {
  it.each([1, 2])(
    "ends the preview and keeps the closed tab next to %i open tab(s)",
    async (openCount) => {
      // Given a closed SQL tab previewed next to the open tabs
      const ids = await seed([
        ...Array.from({ length: openCount }, (_, index) => ({
          label: `Open ${index}`,
          value: `select ${index}`,
        })),
        {
          label: "Closed",
          value: "select closed",
          archived: true,
          archivedAt: 1,
          position: -1,
        },
      ])
      const closed = ids[openCount]
      renderProvider()
      await waitForReady()
      await act(() => editor.previewBuffer(closed))
      await waitFor(() => expect(editor.activeBuffer.id).toBe(closed))

      // When the user closes the preview from its tab
      await act(() => editor.closeBuffer(closed))

      // Then an open tab is active and the closed tab is still in history
      await waitFor(() => expect(editor.activeBuffer.id).toBe(ids[0]))
      const stored = await db.buffers.get(closed)
      expect(stored?.archived).toBe(true)
      expect(stored?.value).toBe("select closed")
      expect(editor.buffers.find((b) => b.id === closed)?.isTemporary).toBe(
        false,
      )
    },
  )
})

describe("EditorProvider: reopening the previewed tab", () => {
  it("makes it a regular, editable tab", async () => {
    // Given a closed SQL tab that is being previewed
    const [, closed] = await seed([
      { value: "select 1" },
      {
        label: "Closed",
        value: "select 2",
        archived: true,
        archivedAt: 1,
        position: -1,
      },
    ])
    renderProvider()
    await waitForReady()
    await act(() => editor.previewBuffer(closed))
    await waitFor(() => expect(editor.activeBuffer.id).toBe(closed))

    // When it is reopened from the Tabs panel or the tab history
    await act(() => editor.restoreBuffer(closed))

    // Then it is open, no longer a preview, and edits are saved
    await waitFor(() => expect(editor.activeBuffer.isTemporary).toBeFalsy())
    expect((await db.buffers.get(closed))?.archived).toBe(false)
    await act(() => editor.updateBuffer(closed, { value: "select 3" }))
    expect((await db.buffers.get(closed))?.value).toBe("select 3")
  })
})

describe("EditorProvider: removing a tab", () => {
  it.each([
    ["archiveTab", "archiveTab"],
    ["archiveTab", "deleteTab"],
    ["deleteTab", "archiveTab"],
    ["deleteTab", "deleteTab"],
  ] as const)(
    "serializes %s followed by %s and rejects removal of the last open tab",
    async (first, second) => {
      // Given two open SQL tabs and the agent's workspace controller
      const [a, b] = await seed([
        { label: "A", value: "select 1" },
        { label: "B", value: "select 2" },
      ])
      renderProvider({}, true)
      await waitForReady()
      const workspace = requireWorkspace()
      let outcomes: PromiseSettledResult<void>[] = []

      // When two removal requests arrive before either finishes
      await act(async () => {
        outcomes = await Promise.allSettled([
          workspace[first](a),
          workspace[second](b),
        ])
      })

      // Then the first completes and the second preserves the last open tab
      expect(outcomes[0]).toEqual({ status: "fulfilled", value: undefined })
      expect(outcomes[1]).toMatchObject({
        status: "rejected",
        reason: { code: "last_tab" },
      })
      expect(await openPositions()).toEqual([["B", 0]])
      expect((await db.buffers.get(b))?.value).toBe("select 2")
      expect(editor.activeBuffer.id).toBe(b)
      expect(queryHook("editor-ready")).not.toBeNull()
      if (first === "archiveTab") {
        expect((await db.buffers.get(a))?.archived).toBe(true)
      } else {
        expect(await db.buffers.get(a)).toBeUndefined()
      }

      // When another tab is created after the rejected request
      await act(async () => {
        await editor.addBuffer({ label: "C", value: "select 3" })
      })
      await act(() => editor.deleteBuffer(b, { initiator: "agent" }))

      // Then the rejection has not blocked later removals
      expect(await openPositions()).toEqual([["C", 0]])
    },
  )

  it("preserves the last open tab when user removals overlap", async () => {
    // Given two open tabs and a caller holding the current provider callbacks
    const [a, b] = await seed([
      { label: "A", value: "select 1" },
      { label: "B", value: "select 2" },
    ])
    renderProvider()
    await waitForReady()
    const originalEditor = editor

    // When a user closes one tab and deletes the other before either finishes
    await act(async () => {
      await Promise.all([
        originalEditor.closeBuffer(a),
        originalEditor.deleteBuffer(b),
      ])
    })

    // Then the last open tab survives and the user sees why deletion stopped
    expect(await openPositions()).toEqual([["B", 0]])
    expect(toastError).toHaveBeenCalledWith(
      "Cannot close or delete the only open tab. Create another tab first.",
    )
  })

  it("allows deleting history and the AI diff beside the last open tab", async () => {
    // Given one open user tab, a closed tab and the internal AI diff
    const [, closed, diff] = await seed([
      { label: "A", value: "select 1" },
      { archived: true, position: -1, value: "select 2" },
      { isPreviewBuffer: true },
    ])
    renderProvider()
    await waitForReady()

    // When the closed tab and internal diff are deleted
    await act(async () => {
      await Promise.all([
        editor.deleteBuffer(closed),
        editor.deleteBuffer(diff, { initiator: "agent" }),
      ])
    })

    // Then only the user's open tab remains
    expect(await openPositions()).toEqual([["A", 0]])
    expect(await db.buffers.count()).toBe(1)
  })

  it("closes the gap in the open tabs' positions", async () => {
    // Given three open tabs
    const [, b] = await seed([
      { label: "A", value: "a" },
      { label: "B", value: "b" },
      { label: "C", value: "c" },
    ])
    renderProvider()
    await waitForReady()

    // When the middle tab is closed by an agent
    await act(() => editor.archiveBuffer(b, { initiator: "agent" }))

    // Then the remaining tabs keep consecutive positions
    expect(await openPositions()).toEqual([
      ["A", 0],
      ["C", 1],
    ])
  })
})

describe("EditorProvider: deleting the open notebook", () => {
  const example = { id: "trades", title: "Trades", path: "t.json" }
  const cells = [{ id: "c1", position: 0, value: "select 1" }]
  const frame = [
    {
      type: "dql" as const,
      query: "select 1",
      columns: [{ name: "x", type: "INT" }],
      dataset: [[1]],
      count: 1,
    },
  ]
  const unmountSaves: Promise<boolean>[] = []

  // The active notebook's teardown saves the frame its refresh throttle held
  // back (cellRefreshEngine's destroy), after the tab is already deleted.
  const MountedNotebook = () => {
    const { activeBuffer } = useEditor()
    const bufferId = activeBuffer.notebookViewState
      ? activeBuffer.id
      : undefined
    React.useEffect(
      () => () => {
        if (typeof bufferId !== "number") return
        unmountSaves.push(
          persistCellSnapshot({
            bufferId,
            cellId: "held-frame",
            results: frame,
            savedAt: Date.now(),
          }),
        )
      },
      [bufferId],
    )
    return null
  }

  const deletePaths = [
    {
      path: "the X of an unedited example",
      templateId: example.id,
      remove: (id: number) => editor.closeBuffer(id),
    },
    {
      path: "Delete in the Tabs panel",
      templateId: undefined,
      remove: (id: number) => editor.deleteBuffer(id, { focus: false }),
    },
    {
      path: "the agent tool delete_tab",
      templateId: undefined,
      remove: (id: number) => requireWorkspace().deleteTab(id),
    },
  ]

  it.each(deletePaths)(
    "leaves no results of a notebook deleted by $path to take a closed notebook's place",
    async ({ templateId, remove }) => {
      // Given an open notebook in front of a SQL tab, and as many closed
      // notebooks with older saved results as the recency budget keeps
      unmountSaves.length = 0
      const [, notebook, ...closed] = await seed(
        [
          { label: "A", value: "select 1" },
          { label: "Trades", templateId, notebookViewState: { cells } },
          ...Array.from({ length: MAX_PERSISTED_PASSIVE_NOTEBOOKS }, () => ({
            archived: true,
            position: -1,
            notebookViewState: { cells },
          })),
        ],
        1,
      )
      await db.notebook_results.clear()
      for (const [index, id] of closed.entries()) {
        await saveCellSnapshot({
          bufferId: id,
          cellId: "c1",
          results: frame,
          savedAt: index + 1,
        })
      }
      await saveCellSnapshot({
        bufferId: notebook,
        cellId: "c1",
        results: frame,
        savedAt: Date.now(),
      })
      localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
      renderProvider(
        { exampleDashboards: [example] },
        true,
        <MountedNotebook />,
      )
      await waitForReady()
      expect(editor.activeBuffer.id).toBe(notebook)

      // When the open notebook is deleted, its unmount saves the held frame,
      // and the next notebook open prunes the saved results
      await act(() => remove(notebook))
      expect(await db.buffers.get(notebook)).toBeUndefined()
      await waitFor(() => expect(unmountSaves).toHaveLength(1))
      await Promise.all(unmountSaves)
      await pruneToRecentNotebooks()

      // Then no results of the deleted notebook remain, and every closed
      // notebook keeps its own
      expect(await loadSnapshotCellIds(notebook)).toEqual([])
      const owners = new Set(
        (await db.notebook_results.toArray()).map((row) => row.bufferId),
      )
      expect([...owners].sort((a, b) => a - b)).toEqual(closed)
    },
  )
})

describe("EditorProvider: user actions", () => {
  let seen: UserActionEvent[] = []
  let off: () => void = () => undefined

  beforeEach(() => {
    seen = []
    off = on("user-action", (event) => seen.push(event))
  })

  afterEach(() => off())

  const tabEvents = () =>
    seen.filter(
      (event) =>
        event.kind === "user_archived_tab" || event.kind === "user_deleted_tab",
    )

  it("reports the user's closes and deletes of any tab kind", async () => {
    // Given two SQL tabs next to the active one
    const [, a, b] = await seed([
      { value: "x" },
      { label: "A", value: "a" },
      { label: "B", value: "b" },
    ])
    renderProvider()
    await waitForReady()

    // When the user closes one and deletes the other
    await act(() => editor.closeBuffer(a))
    await act(() => editor.deleteBuffer(b))

    // Then both are reported, with their kind and label
    expect(tabEvents()).toEqual([
      { kind: "user_archived_tab", bufferId: a, tabKind: "sql", label: "A" },
      { kind: "user_deleted_tab", bufferId: b, tabKind: "sql", label: "B" },
    ])
  })

  it("does not report the agent's own closes and deletes", async () => {
    // Given two SQL tabs next to the active one
    const [, a, b] = await seed([
      { value: "x" },
      { label: "A", value: "a" },
      { label: "B", value: "b" },
    ])
    renderProvider()
    await waitForReady()

    // When an agent closes one and deletes the other
    await act(() => editor.archiveBuffer(a, { initiator: "agent" }))
    await act(() => editor.deleteBuffer(b, { initiator: "agent" }))

    // Then nothing is reported back as a user action
    expect(tabEvents()).toEqual([])
  })

  it("does not report a failed notebook close, but reports a successful retry", async () => {
    // Given an open notebook whose first archive write fails
    const [notebook, other] = await seed([
      { label: "Notes", notebookViewState: { cells: [] } },
      { value: "select 1" },
    ])
    renderProvider()
    await waitForReady()
    const before = await bufferStore.getById(notebook)
    const failed = new Error("Could not write archive")
    vi.spyOn(db.buffers, "update").mockRejectedValueOnce(failed)

    // When the user tries to close it
    await act(async () => {
      await expect(editor.closeBuffer(notebook)).rejects.toThrow(failed.message)
    })

    // Then the tab remains open and no close is reported to the assistant
    expect(await bufferStore.getById(notebook)).toEqual(before)
    expect(editor.activeBuffer.id).toBe(notebook)
    expect(tabEvents()).toEqual([])

    // A successful retry produces one completed event and selects the other tab
    await act(() => editor.closeBuffer(notebook))
    expect((await bufferStore.getById(notebook))?.archived).toBe(true)
    expect(editor.activeBuffer.id).toBe(other)
    expect(tabEvents()).toEqual([
      {
        kind: "user_archived_tab",
        bufferId: notebook,
        tabKind: "notebook",
        label: "Notes",
      },
    ])
  })

  it("reports a close after saving the archive and before switching the active tab", async () => {
    // Given an active SQL tab whose archive write is held before storage
    const [a, b] = await seed([
      { label: "A", value: "a" },
      { label: "B", value: "b" },
    ])
    renderProvider()
    await waitForReady()
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const update = bufferStore.update
    const write = vi
      .spyOn(bufferStore, "update")
      .mockImplementationOnce(async (id, payload) => {
        await released
        return update(id, payload)
      })
    const activeWhenReported: Array<number | undefined> = []
    const unsubscribe = on("user-action", (event) => {
      if (event.kind === "user_archived_tab") {
        activeWhenReported.push(editor.getActiveBufferId())
      }
    })

    // When the user closes the tab
    let closing = Promise.resolve()
    act(() => {
      closing = editor.closeBuffer(a)
    })
    try {
      await waitFor(() => expect(write).toHaveBeenCalledTimes(1))

      // Then no completion is reported while the write is pending
      expect(tabEvents()).toEqual([])
    } finally {
      await act(async () => {
        release()
        await closing
      })
      unsubscribe()
    }
    expect((await bufferStore.getById(a))?.archived).toBe(true)
    expect(tabEvents()).toEqual([
      { kind: "user_archived_tab", bufferId: a, tabKind: "sql", label: "A" },
    ])
    expect(activeWhenReported).toEqual([a])
    expect(editor.activeBuffer.id).toBe(b)
  })

  it("reports the user's delete by the time the tab leaves the tab list", async () => {
    // Given a SQL tab next to the active one and a delayed deletion result
    const [, a] = await seed([{ value: "x" }, { label: "A", value: "a" }])
    renderProvider()
    await waitForReady()
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const remove = bufferStore.delete
    vi.spyOn(bufferStore, "delete").mockImplementationOnce((id) =>
      remove(id).then(() => released),
    )
    // When the user deletes it
    let removing = Promise.resolve()
    act(() => {
      removing = editor.deleteBuffer(a)
    })
    try {
      // Then the deletion is reported once the tab has left the list
      await waitFor(() =>
        expect(editor.buffers.some((buffer) => buffer.id === a)).toBe(false),
      )
      expect(tabEvents()).toEqual([
        { kind: "user_deleted_tab", bufferId: a, tabKind: "sql", label: "A" },
      ])
    } finally {
      await act(async () => {
        release()
        await removing
      })
    }
  })
})

describe("EditorProvider: example dashboards", () => {
  const example = { id: "trades", title: "Trades", path: "t.json" }
  const initial: NotebookViewState = {
    cells: [{ id: "c1", position: 0, value: "select 1" }],
  }
  const openExample = async () => {
    const [, notebook] = await seed(
      [
        { value: "select 1" },
        { label: "Trades", templateId: example.id, notebookViewState: initial },
      ],
      1,
    )
    localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
    renderProvider({ exampleDashboards: [example] })
    await waitForReady()
    return notebook
  }
  const withLiveView = async (
    notebook: number,
    readView: () => Promise<NotebookViewState>,
    run: () => Promise<void>,
  ) => {
    registerController({
      bufferId: notebook,
      kind: "live",
      readView,
      mutate: vi.fn(),
      mutateWithResultStatus: vi.fn(),
      waitForVariableOptions: vi.fn(),
      runCell: vi.fn(),
    })
    try {
      await run()
    } finally {
      unregisterController(notebook)
    }
  }

  it.each(["menu", "startup", "link"] as const)(
    "uses the autoRun guard when opening an example from %s",
    async (source) => {
      // Given a new example and an observable notebook execution boundary
      await seed(source === "startup" ? [{}] : [{ value: "select 42" }])
      if (source !== "startup")
        localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
      if (source === "link")
        history.replaceState(null, "", "/?templateId=trades")
      vi.stubGlobal(
        "fetch",
        vi.fn(() =>
          Promise.resolve(new Response(JSON.stringify(exampleFile("Trades")))),
        ),
      )
      const runCell = vi.fn(() =>
        Promise.resolve({ success: true, queryCount: 1, results: ["OK"] }),
      )
      const bound = vi
        .spyOn(notebookControllers, "withBoundNotebook")
        .mockImplementation(async (bufferId, run) =>
          run({
            bufferId,
            kind: "live",
            readView: () => Promise.resolve(initial),
            mutate: vi.fn(),
            mutateWithResultStatus: vi.fn(),
            waitForVariableOptions: vi.fn(),
            runCell,
          }),
        )
      try {
        // When the menu or startup flow opens the example
        renderProvider({ exampleDashboards: [example] })
        await waitForReady()
        if (source === "menu")
          await act(() => editor.openExampleDashboard(example))

        // Then automatic execution cannot fall back to manual-run semantics
        await waitFor(() =>
          expect(runCell).toHaveBeenCalledWith("c1", undefined, undefined, {
            kind: "autoRun",
            initiator: "user",
          }),
        )
        expect(runCell).toHaveBeenCalledTimes(1)
      } finally {
        bound.mockRestore()
      }
    },
  )

  it("deletes an unchanged example on close and opens a fresh linked copy from the menu", async () => {
    const notebook = await openExample()
    await act(() => editor.closeBuffer(notebook))
    expect(await db.buffers.get(notebook)).toBeUndefined()
    expect(editor.activeBuffer.id).not.toBe(notebook)
    expect(trackEvent).not.toHaveBeenCalledWith(
      ConsoleEvent.TAB_ARCHIVE,
      expect.anything(),
    )

    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(new Response(JSON.stringify(exampleFile("Trades")))),
      ),
    )
    await act(() => editor.openExampleDashboard(example))
    const copies = (await bufferStore.getAll()).filter(
      (b) => b.templateId === example.id,
    )
    expect(copies).toHaveLength(1)
    expect(copies[0].id).not.toBe(notebook)
    expect(copies[0].archived).toBeFalsy()
    expect(editor.activeBuffer.id).toBe(copies[0].id)
    expect(editor.activeBuffer.templateId).toBe(example.id)
  })

  it("archives a personal copy after editing and restores its content", async () => {
    const notebook = await openExample()
    await act(() => editor.updateBuffer(notebook, { label: "My trades" }))
    await act(() => editor.closeBuffer(notebook))
    expect(await db.buffers.get(notebook)).toMatchObject({
      archived: true,
      label: "My trades",
    })
    expect((await db.buffers.get(notebook))?.templateId).toBeUndefined()
    await act(() => editor.keepBufferOpen(notebook))
    expect(editor.activeBuffer.label).toBe("My trades")
    expect(editor.activeBuffer.archived).toBe(false)
  })

  it("preserves a live edit closed before the persistence debounce fires", async () => {
    const notebook = await openExample()
    const edited: NotebookViewState = {
      cells: [
        {
          ...initial.cells[0],
          value: "select 42",
          result: { results: [], activeResultIndex: 0, timestamp: 123 },
        },
      ],
    }
    await withLiveView(
      notebook,
      () => Promise.resolve(edited),
      async () => {
        await act(() => editor.closeBuffer(notebook))
      },
    )
    const stored = await db.buffers.get(notebook)
    expect(stored?.archived).toBe(true)
    expect(stored?.templateId).toBeUndefined()
    expect(stored?.notebookViewState?.cells[0].value).toBe("select 42")
    expect(stored?.notebookViewState?.cells[0].result).toBeUndefined()
  })

  it("deletes an example after execution-only changes", async () => {
    const notebook = await openExample()
    const executed: NotebookViewState = {
      cells: [
        {
          ...initial.cells[0],
          lastRunStatus: "success",
          result: { results: [], activeResultIndex: 0, timestamp: 123 },
        },
      ],
      focusedCellId: "c1",
    }
    await withLiveView(
      notebook,
      () => Promise.resolve(executed),
      async () => {
        await act(() => editor.closeBuffer(notebook))
      },
    )
    expect(await db.buffers.get(notebook)).toBeUndefined()
  })

  it("waits for queued document edits before deciding whether to delete", async () => {
    const notebook = await openExample()
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const write = enqueueBufferTask(notebook, async () => {
      await gate
      await bufferStore.update(notebook, {
        notebookViewState: {
          cells: [{ ...initial.cells[0], value: "select 42" }],
        },
      })
    })
    await act(async () => {
      const closing = editor.closeBuffer(notebook)
      try {
        await waitFor(() => expect(bufferQueueDepth(notebook)).toBe(2))
      } finally {
        release()
        await Promise.all([write, closing])
      }
    })
    const stored = await db.buffers.get(notebook)
    expect(stored?.archived).toBe(true)
    expect(stored?.templateId).toBeUndefined()
    expect(stored?.notebookViewState?.cells[0].value).toBe("select 42")
  })

  it("keeps an example recoverable if its live document cannot be read", async () => {
    const notebook = await openExample()
    await withLiveView(
      notebook,
      () => Promise.reject(new Error("Unavailable")),
      async () => {
        await act(() => editor.closeBuffer(notebook))
      },
    )
    expect((await db.buffers.get(notebook))?.archived).toBe(true)
  })

  it("keeps the last open tab even when it is an unchanged example", async () => {
    const [notebook] = await seed([
      { label: "Trades", templateId: example.id, notebookViewState: initial },
    ])
    localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
    renderProvider({ exampleDashboards: [example] })
    await waitForReady()
    await act(() => editor.closeBuffer(notebook))
    expect((await db.buffers.get(notebook))?.templateId).toBe(example.id)
    expect(editor.activeBuffer.id).toBe(notebook)
  })

  it("keeps explicit archive operations reversible for examples", async () => {
    const notebook = await openExample()
    await act(() => editor.archiveBuffer(notebook, { initiator: "agent" }))
    expect((await db.buffers.get(notebook))?.archived).toBe(true)
    expect((await db.buffers.get(notebook))?.templateId).toBeUndefined()
  })

  it("detaches an edited example through the shared store but leaves result writes linked", async () => {
    const initial = { cells: [{ id: "c1", position: 0, value: "select 1" }] }
    const [, notebook] = await seed([
      { value: "select 1" },
      { label: "Example", templateId: "trades", notebookViewState: initial },
    ])
    await bufferStore.update(notebook, {
      notebookViewState: {
        cells: [{ ...initial.cells[0], lastRunStatus: "success" }],
      },
    })
    expect((await db.buffers.get(notebook))?.templateId).toBe("trades")
    await bufferStore.update(notebook, {
      notebookViewState: {
        cells: [{ ...initial.cells[0], value: "select 42" }],
      },
    })
    expect((await db.buffers.get(notebook))?.templateId).toBeUndefined()
    expect(trackEvent).toHaveBeenCalledWith(
      ConsoleEvent.NOTEBOOK_EXAMPLE_PERSONALIZE,
      {
        templateId: "trades",
        reason: "content",
      },
    )
    await db.transaction("rw", db.buffers, () =>
      bufferStore.update(notebook, { label: "Personal notebook" }),
    )
    expect(
      vi
        .mocked(trackEvent)
        .mock.calls.filter(
          ([name]) => name === ConsoleEvent.NOTEBOOK_EXAMPLE_PERSONALIZE,
        ),
    ).toHaveLength(1)
  })

  it("turns a notebook whose example was removed into a regular notebook", async () => {
    // Given an open notebook linked to an example that is no longer configured
    const [, notebook] = await seed([
      { value: "select 1" },
      {
        label: "Old example",
        notebookViewState: { cells: [] },
        templateId: "removed",
      },
    ])
    renderProvider({
      exampleDashboards: [{ id: "other", title: "Other", path: "x.json" }],
    })
    await waitForReady()

    // Then the link is dropped
    await waitFor(async () =>
      expect((await db.buffers.get(notebook))?.templateId).toBeUndefined(),
    )

    // And closing it keeps it in history instead of deleting it
    await act(() => editor.closeBuffer(notebook))
    const stored = await db.buffers.get(notebook)
    expect(stored?.archived).toBe(true)
  })

  it("keeps the link of a notebook whose example is still configured", async () => {
    const [, notebook] = await seed([
      { value: "select 1" },
      {
        label: "Trades",
        notebookViewState: { cells: [] },
        templateId: "trades",
      },
    ])
    localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
    renderProvider({
      exampleDashboards: [{ id: "trades", title: "Trades", path: "t.json" }],
    })
    await waitForReady()
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))

    expect((await db.buffers.get(notebook))?.templateId).toBe("trades")
  })

  it("opens one copy of an example however often it is activated while loading", async () => {
    // Given an example whose file is still being fetched
    await seed([{ value: "select 1" }])
    localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
    let respond: (response: Response) => void = () => undefined
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve
        }),
    )
    vi.stubGlobal("fetch", fetchMock)
    const example = { id: "trades", title: "Trades", path: "t.json" }
    renderProvider({ exampleDashboards: [example] })
    await waitForReady()

    // When it is activated twice before the file arrives
    let first: Promise<void> = Promise.resolve()
    let second: Promise<void> = Promise.resolve()
    act(() => {
      first = editor.openExampleDashboard(example)
    })
    act(() => {
      second = editor.openExampleDashboard(example)
    })

    // Then it is reported as loading and fetched once
    expect(editor.openingExampleIds).toEqual(["trades"])
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // And once the file arrives, one notebook exists
    respond(new Response(JSON.stringify(exampleFile("Trades"))))
    await act(async () => {
      await Promise.all([first, second])
    })
    const copies = (await bufferStore.getAll()).filter(
      (b) => b.templateId === "trades",
    )
    expect(copies).toHaveLength(1)
    expect(editor.openingExampleIds).toEqual([])
  })

  it("opens a configured example separately from a monitoring template with the same id", async () => {
    const example = {
      id: "monitoring:table",
      title: "Showcase",
      path: "t.json",
    }
    const [, monitoringId] = await seed([
      { value: "select 1" },
      {
        label: "Live monitoring",
        templateId: example.id,
        notebookViewState: initial,
        monitoring: { target: { name: "trades", kind: "table" } },
      },
    ])
    localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
    const fetchExample = vi.fn(() =>
      Promise.resolve(new Response(JSON.stringify(exampleFile(example.title)))),
    )
    vi.stubGlobal("fetch", fetchExample)
    renderProvider({ exampleDashboards: [example] })
    await waitForReady()

    await act(() => editor.openExampleDashboard(example))
    expect(fetchExample).toHaveBeenCalledTimes(1)
    const exampleId = editor.activeBuffer.id
    expect(editor.activeBuffer.label).toBe(example.title)
    expect(exampleId).not.toBe(monitoringId)

    await act(() => editor.openExampleDashboard(example))
    expect(fetchExample).toHaveBeenCalledTimes(1)
    expect(editor.activeBuffer.id).toBe(exampleId)
    expect((await bufferStore.getById(monitoringId))?.monitoring).toEqual({
      target: { name: "trades", kind: "table" },
    })
  })

  it("loads a delayed example in the background when a script locks tabs", async () => {
    // Given an example starts loading while the SQL tab is active
    const [scriptId] = await seed([
      { label: "Script", value: "select 1; select 2;" },
    ])
    localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
    let respond: (response: Response) => void = () => undefined
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => (respond = resolve))),
    )
    const example = { id: "trades", title: "Trades", path: "t.json" }
    renderProvider({ exampleDashboards: [example] })
    await waitForReady()
    let opening = Promise.resolve()
    act(() => {
      opening = editor.openExampleDashboard(example)
    })

    // When the file arrives after a script locks tab changes
    act(() => editor.setTabsDisabled(true))
    await act(async () => {
      respond(new Response(JSON.stringify(exampleFile("Trades"))))
      await opening
    })

    // Then the example loads without replacing the running SQL tab
    const examples = (await bufferStore.getAll()).filter(
      (buffer) => buffer.templateId === example.id,
    )
    expect(examples).toHaveLength(1)
    expect(editor.tabsDisabled).toBe(true)
    expect(editor.activeBuffer.id).toBe(scriptId)
    expect(await activeId()).toBe(scriptId)
    expect(editor.openingExampleIds).toEqual([])

    expect(trackEvent).toHaveBeenCalledWith(
      ConsoleEvent.TAB_PANEL_EXAMPLE_OPEN,
      {
        id: example.id,
        source: "manual",
        reused: false,
      },
    )
    expect(trackEvent).toHaveBeenCalledWith(
      ConsoleEvent.NOTEBOOK_EXAMPLE_LOAD,
      {
        templateId: example.id,
        source: "manual",
        outcome: "success",
      },
    )
    // And the user can activate the loaded example after the script finishes
    act(() => editor.setTabsDisabled(false))
    await act(() => editor.openExampleDashboard(example))
    expect(editor.activeBuffer.id).toBe(examples[0].id)
    expect(trackEvent).toHaveBeenCalledWith(
      ConsoleEvent.TAB_PANEL_EXAMPLE_OPEN,
      {
        id: example.id,
        source: "manual",
        reused: true,
      },
    )
  })

  it("places a delayed example after tabs created while its file loads", async () => {
    // Given an example whose file is still being fetched
    await seed([{ label: "Initial", value: "select 1" }])
    localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
    let respond: (response: Response) => void = () => undefined
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => (respond = resolve))),
    )
    const example = { id: "trades", title: "Trades", path: "t.json" }
    renderProvider({ exampleDashboards: [example] })
    await waitForReady()
    let opening = Promise.resolve()
    act(() => {
      opening = editor.openExampleDashboard(example)
    })

    // When two other tabs open before the response arrives
    await act(async () => {
      await editor.addBuffer({ label: "First" })
    })
    await act(async () => {
      await editor.addBuffer({ label: "Second" })
    })
    await act(async () => {
      respond(new Response(JSON.stringify(exampleFile("Trades"))))
      await opening
    })

    // Then the example receives the next free position
    expect(await openPositions()).toEqual([
      ["Initial", 0],
      ["First", 1],
      ["Second", 2],
      ["Trades", 3],
    ])
  })

  it("opens a delayed example in the background once the user has moved to another tab", async () => {
    // Given an example whose file is still being fetched while tab A is active
    const [, other] = await seed([
      { label: "A", value: "select 1" },
      { label: "B", value: "select 2" },
    ])
    localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
    let respond: (response: Response) => void = () => undefined
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => (respond = resolve))),
    )
    const example = { id: "trades", title: "Trades", path: "t.json" }
    renderProvider({ exampleDashboards: [example] })
    await waitForReady()
    let opening = Promise.resolve()
    act(() => {
      opening = editor.openExampleDashboard(example)
    })

    // When the user activates tab B before the file arrives
    await act(async () => {
      await editor.setActiveBuffer(editor.buffers[1])
    })
    await act(async () => {
      respond(new Response(JSON.stringify(exampleFile("Trades"))))
      await opening
    })

    // Then the example exists, and the user stays on tab B
    const examples = (await bufferStore.getAll()).filter(
      (buffer) => buffer.templateId === example.id,
    )
    expect(examples).toHaveLength(1)
    expect(editor.activeBuffer.id).toBe(other)
    expect(await activeId()).toBe(other)
  })

  it("opens a delayed example asked for while the tab on screen was closing", async () => {
    // Given tab B on screen and an example whose file is still being fetched
    const [first] = await seed(
      [
        { label: "A", value: "select 1" },
        { label: "B", value: "select 2" },
      ],
      1,
    )
    localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
    let respond: (response: Response) => void = () => undefined
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => (respond = resolve))),
    )
    const example = { id: "trades", title: "Trades", path: "t.json" }
    renderProvider({ exampleDashboards: [example] })
    await waitForReady()

    // When the user closes B and asks for the example before the next tab is
    // on screen, and the file arrives once the console has put A there
    let closing = Promise.resolve()
    let opening = Promise.resolve()
    act(() => {
      closing = editor.closeBuffer(editor.activeBuffer.id as number)
      opening = editor.openExampleDashboard(example)
    })
    await act(async () => {
      await closing
    })
    expect(editor.activeBuffer.id).toBe(first)
    await act(async () => {
      respond(new Response(JSON.stringify(exampleFile("Trades"))))
      await opening
    })

    // Then the example opens on screen: the console moved the user to A, they
    // did not move away from their request
    expect(editor.activeBuffer.templateId).toBe(example.id)
    expect(await activeId()).toBe(editor.activeBuffer.id)
  })

  it("keeps an example opened while the closed tab's replacement was being chosen", async () => {
    // Given tab B on screen, A visited before it, and B closed by the user:
    // the close has stored B as closed and read that B is the active tab, and
    // has not switched to A yet
    await seed([
      { label: "A", value: "select 1" },
      { label: "B", value: "select 2" },
    ])
    localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(new Response(JSON.stringify(exampleFile("Trades")))),
      ),
    )
    const example = { id: "trades", title: "Trades", path: "t.json" }
    renderProvider({ exampleDashboards: [example] })
    await waitForReady()
    await act(async () => {
      await editor.setActiveBuffer(editor.buffers[1])
    })
    const update = bufferStore.update
    const getActiveId = bufferStore.getActiveId
    let readAfterArchive = false
    let activeIdRead: () => void = () => undefined
    const activeIdWasRead = new Promise<void>((resolve) => {
      activeIdRead = resolve
    })
    let release: () => void = () => undefined
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const updateSpy = vi
      .spyOn(bufferStore, "update")
      .mockImplementation(async (id, payload) => {
        const result = await update(id, payload)
        if (payload.archived) readAfterArchive = true
        return result
      })
    const getActiveIdSpy = vi
      .spyOn(bufferStore, "getActiveId")
      .mockImplementation(() => {
        if (!readAfterArchive) return getActiveId()
        readAfterArchive = false
        return getActiveId().then(async (value) => {
          activeIdRead()
          await released
          return value
        })
      })
    try {
      let closing = Promise.resolve()
      act(() => {
        closing = editor.closeBuffer(editor.activeBuffer.id as number)
      })
      await activeIdWasRead

      // When the user opens the example meanwhile, and the close goes on
      await act(() => editor.openExampleDashboard(example))
      expect(editor.activeBuffer.templateId).toBe(example.id)
      await act(async () => {
        release()
        await closing
      })

      // Then the example stays on screen
      expect(editor.activeBuffer.templateId).toBe(example.id)
      expect(await activeId()).toBe(editor.activeBuffer.id)
    } finally {
      updateSpy.mockRestore()
      getActiveIdSpy.mockRestore()
    }
  })

  it.each([
    { clicks: ["x", "y"], arrivals: ["x", "y"], active: "y" },
    { clicks: ["x", "y"], arrivals: ["y", "x"], active: "y" },
    { clicks: ["x", "y", "x"], arrivals: ["y", "x"], active: "x" },
  ])(
    "opens the last-clicked example when clicks $clicks load as $arrivals",
    async ({ clicks, arrivals, active }) => {
      // Given examples clicked one after another while tab A is active, before
      // any file has loaded
      await seed([{ label: "A", value: "select 1" }])
      localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
      const respond = new Map<string, (response: Response) => void>()
      vi.stubGlobal(
        "fetch",
        vi.fn(
          (path: string) =>
            new Promise<Response>((resolve) => respond.set(path, resolve)),
        ),
      )
      const examples = [
        { id: "x", title: "X", path: "x.json" },
        { id: "y", title: "Y", path: "y.json" },
      ]
      const exampleOf = (id: string) =>
        examples.find((example) => example.id === id) ?? examples[0]
      renderProvider({ exampleDashboards: examples })
      await waitForReady()
      const opening = new Map<string, Promise<void>>()
      for (const id of clicks) {
        act(() => {
          opening.set(id, editor.openExampleDashboard(exampleOf(id)))
        })
      }
      await waitFor(() => expect(respond.size).toBe(2))

      // When their files arrive in this order
      for (const id of arrivals) {
        const { title, path } = exampleOf(id)
        await act(async () => {
          respond.get(path)?.(new Response(JSON.stringify(exampleFile(title))))
          await opening.get(id)
        })
      }

      // Then each example opened once, and the last-clicked one is active
      const stored = await bufferStore.getAll()
      const opened = (id: string) =>
        stored.filter((buffer) => buffer.templateId === id)
      expect(opened("x")).toHaveLength(1)
      expect(opened("y")).toHaveLength(1)
      expect(editor.activeBuffer.id).toBe(opened(active)[0].id)
      expect(await activeId()).toBe(opened(active)[0].id)
    },
  )

  // "click <id>" clicks the example's row and "press <id>" activates it with
  // Enter; "arrive <id>" delivers its file; "switch" moves the user to tab
  // Other. `active` is the label of the tab active at the end.
  it.each([
    { steps: "click x, click y, arrive x, arrive y", active: "Y" },
    { steps: "click x, click y, arrive y, arrive x", active: "Y" },
    { steps: "click x, click y, click x, arrive x, arrive y", active: "X" },
    { steps: "click x, click y, click x, arrive y, arrive x", active: "X" },
    { steps: "press x, press y, press x, arrive y, arrive x", active: "X" },
    { steps: "click x, click y, arrive y, click x, arrive x", active: "X" },
    { steps: "click x, switch, arrive x", active: "Other" },
    { steps: "click x, click y, switch, arrive y, arrive x", active: "Other" },
    { steps: "click x, switch, click x, arrive x", active: "X" },
  ])(
    "shows tab $active after the example row steps $steps",
    async ({ steps, active }) => {
      // Given the Tabs panel's example rows while tab Start is active, and
      // example files that load only when released
      const [, other] = await seed([
        { label: "Start", value: "select 1" },
        { label: "Other", value: "select 2" },
      ])
      localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
      const respond = new Map<string, (response: Response) => void>()
      vi.stubGlobal(
        "fetch",
        vi.fn(
          (path: string) =>
            new Promise<Response>((resolve) => respond.set(path, resolve)),
        ),
      )
      const examples = [
        { id: "x", title: "X", path: "x.json" },
        { id: "y", title: "Y", path: "y.json" },
      ]
      const exampleOf = (id: string) =>
        examples.find((example) => example.id === id) ?? examples[0]
      renderProvider(
        { exampleDashboards: examples },
        false,
        <ExampleRows examples={examples} />,
      )
      await waitForReady()
      const row = (id: string) =>
        screen.getByRole("treeitem", { name: exampleOf(id).title })

      // When the user and the network take these steps
      for (const step of steps.split(", ")) {
        const [action, id] = step.split(" ")
        if (action === "click") {
          act(() => {
            fireEvent.click(row(id))
          })
        } else if (action === "press") {
          act(() => {
            fireEvent.keyDown(row(id), { key: "Enter" })
          })
        } else if (action === "switch") {
          await act(() =>
            editor.setActiveBuffer(
              editor.buffers.find((buffer) => buffer.id === other) as Buffer,
            ),
          )
        } else {
          const { title, path } = exampleOf(id)
          await waitFor(() => expect(respond.has(path)).toBe(true))
          act(() => {
            respond.get(path)?.(
              new Response(JSON.stringify(exampleFile(title))),
            )
          })
          await waitFor(() => expect(row(id)).not.toHaveAttribute("aria-busy"))
        }
      }

      // Then each example asked for opened once, the expected tab is active,
      // and only its row is marked active
      const stored = await bufferStore.getAll()
      const asked = new Set(steps.split(", ").map((step) => step.split(" ")[1]))
      for (const { id } of examples) {
        expect(
          stored.filter((buffer) => buffer.templateId === id),
        ).toHaveLength(asked.has(id) ? 1 : 0)
      }
      const expected = stored.find((buffer) => buffer.label === active)
      expect(editor.activeBuffer.id).toBe(expected?.id)
      expect(await activeId()).toBe(expected?.id)
      expect(
        examples
          .filter(({ id }) => row(id).getAttribute("aria-current") === "page")
          .map(({ title }) => title),
      ).toEqual(active === "Other" ? [] : [active])
    },
  )

  it("shows a spinner while a first visitor's example loads", async () => {
    // Given a fresh workspace on a showcase deployment, with a slow file
    await seed([{ value: "" }])
    let respond: (response: Response) => void = () => undefined
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            respond = resolve
          }),
      ),
    )
    renderProvider({
      exampleDashboards: [{ id: "trades", title: "Trades", path: "t.json" }],
    })

    // Then a spinner stands in for the console
    expect(await findHook("example-dashboard-loading")).toBeTruthy()
    expect(queryHook("editor-ready")).toBeNull()

    // When the file arrives, the example opens as the active tab
    respond(new Response(JSON.stringify(exampleFile("Trades"))))
    await waitFor(() => expect(editor.activeBuffer.templateId).toBe("trades"))
    expect(trackEvent).toHaveBeenCalledWith(
      ConsoleEvent.TAB_PANEL_EXAMPLE_OPEN,
      {
        id: "trades",
        source: "automatic",
        reused: false,
      },
    )
    await waitFor(() =>
      expect(queryHook("example-dashboard-loading")).toBeNull(),
    )
  })

  it.each(["missing", "timed out"] as const)(
    "retries the first visitor's example on reload when the file was %s",
    async (failure) => {
      // Given a fresh workspace whose first download will fail.
      const [sqlId] = await seed([{ label: "SQL", value: "" }])
      const config = {
        exampleDashboards: [{ id: "trades", title: "Trades", path: "t.json" }],
      }
      const key = StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED
      const timeout = new AbortController()
      vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(timeout.signal)
      const fetch = vi
        .fn<[url: string, init?: RequestInit], Promise<Response>>()
        .mockImplementationOnce((_url, init) =>
          failure === "missing"
            ? Promise.resolve(new Response(null, { status: 404 }))
            : new Promise<Response>((_resolve, reject) => {
                const signal = init!.signal!
                signal.addEventListener("abort", () => reject(signal.reason), {
                  once: true,
                })
              }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify(exampleFile("Trades"))),
        )
      vi.stubGlobal("fetch", fetch)

      // When that download fails, the SQL tab opens and the error is reported.
      const firstVisit = renderProvider(config)
      if (failure === "timed out") {
        await findHook("example-dashboard-loading")
        act(() => timeout.abort(new DOMException("Timed out", "TimeoutError")))
      }
      await waitForReady()
      expect(editor.activeBuffer.id).toBe(sqlId)
      const openFailures = toastError.mock.calls.filter(([message]) =>
        String(message).includes(
          'Could not open the example dashboard "Trades"',
        ),
      )
      expect(openFailures).toHaveLength(1)
      expect(localStorage.getItem(key)).toBeNull()

      // Then a fresh provider retries and marks auto-open done only on success.
      firstVisit.unmount()
      renderProvider(config)
      await waitForReady()
      expect(fetch).toHaveBeenCalledTimes(2)
      expect(editor.activeBuffer.templateId).toBe("trades")
      expect(await activeId()).toBe(editor.activeBuffer.id)
      expect(localStorage.getItem(key)).toBe("true")
    },
  )
})

describe("EditorProvider: schema Query", () => {
  // The query Query reads "trades" with, designated timestamp "ts".
  const TABLE_QUERY = "SELECT * FROM trades ORDER BY ts DESC"

  // When the script starts: before Query is clicked, once its lock has
  // rendered, or before React renders the lock.
  const QUERY_LOCK_CASES = [false, true].flatMap((existing) =>
    ["after the lock renders", "before the lock renders"].map((timing) => ({
      existing,
      timing,
    })),
  )

  it.each(QUERY_LOCK_CASES)(
    "preserves the running tab when Query targets a notebook (existing: $existing) $timing",
    async ({ existing, timing }) => {
      // Given a script locks tab changes, with or without a matching notebook
      const lockRendered = timing === "after the lock renders"
      const [scriptId] = await seed([
        { label: "Script", value: "select 1; select 2;" },
        ...(existing
          ? [
              {
                label: "trades",
                notebookViewState: {
                  cells: [{ id: "analysis", position: 0, value: "select 99" }],
                },
              },
            ]
          : []),
      ])
      renderProvider()
      await waitForReady()
      if (lockRendered) act(() => editor.setTabsDisabled(true))
      const stored = await bufferStore.getAll()

      // When the schema requests a table notebook (act holds React's renders
      // until the request has finished)
      await act(async () => {
        if (!lockRendered) editor.setTabsDisabled(true)
        await editor.openTableNotebook({
          name: "trades",
          designatedTimestamp: "ts",
        })
      })

      // Then neither the active tab nor the stored tabs change
      expect(editor.activeBuffer.id).toBe(scriptId)
      expect(await activeId()).toBe(scriptId)
      expect(await bufferStore.getAll()).toEqual(stored)
    },
  )

  it.each([
    { notebook: "holds the table's query", value: TABLE_QUERY },
    { notebook: "holds another query", value: "select 99" },
  ])(
    "keeps the running tab on screen when a script starts as Query opens a notebook that $notebook",
    async ({ value }) => {
      // Given the script tab in front of the notebook named after the table
      const [scriptId] = await seed([
        { label: "Script", value: "select 1; select 2;" },
        {
          label: "trades",
          notebookViewState: {
            cells: [{ id: "existing", position: 0, value }],
          },
        },
      ])
      renderProvider()
      await waitForReady()

      // When the user clicks Query and the script starts while Query reads
      // the stored tabs
      await act(async () => {
        const opening = editor.openTableNotebook({
          name: "trades",
          designatedTimestamp: "ts",
        })
        editor.setTabsDisabled(true)
        await opening
      })

      // Then the script's tab stays on screen and stays the stored active tab
      expect(editor.activeBuffer.id).toBe(scriptId)
      expect(await activeId()).toBe(scriptId)
    },
  )

  it("creates one notebook for a table however often Query is clicked", async () => {
    await seed([{ value: "select 1" }])
    renderProvider()
    await waitForReady()

    // When Query is clicked twice before the first notebook exists
    await act(async () => {
      await Promise.all([
        editor.openTableNotebook({ name: "trades", designatedTimestamp: "ts" }),
        editor.openTableNotebook({ name: "trades", designatedTimestamp: "ts" }),
      ])
    })

    // Then one notebook is created
    const notebooks = (await bufferStore.getAll()).filter(
      (b) => b.label === "trades" && b.notebookViewState,
    )
    expect(notebooks).toHaveLength(1)
  })

  it("adds the query to a same-named notebook in the background as the user's cell, not an agent change", async () => {
    // Given a SQL tab in front of the user's notebook named after the table,
    // which holds another query
    const [, notebookId] = await seed([
      { label: "A", value: "select 1" },
      {
        label: "trades",
        notebookViewState: {
          cells: [{ id: "analysis", position: 0, value: "select 99" }],
        },
      },
    ])
    renderProvider()
    await waitForReady()
    const agentEdits: AgentEdit[] = []
    const offAgentEdits = onAgentEdit((edit) => agentEdits.push(edit))
    const addedCells: UserActionEvent[] = []
    const offUserActions = on("user-action", (event) => {
      if (event.kind === "user_added_cell") addedCells.push(event)
    })

    // When the schema's Query opens the table
    try {
      await act(() =>
        editor.openTableNotebook({
          name: "trades",
          designatedTimestamp: "ts",
        }),
      )
    } finally {
      offAgentEdits()
      offUserActions()
    }

    // Then the query is appended to that notebook, which comes to the front,
    // and the new cell is reported as the user's, not as an agent change
    const cells =
      (await db.buffers.get(notebookId))?.notebookViewState?.cells ?? []
    expect(cells.map((cell) => cell.value)).toEqual([
      "select 99",
      "SELECT * FROM trades ORDER BY ts DESC",
    ])
    expect(editor.activeBuffer.id).toBe(notebookId)
    expect(addedCells).toEqual([
      { kind: "user_added_cell", bufferId: notebookId, cellId: cells[1].id },
    ])
    expect(agentEdits).toEqual([])
  })
})

describe("EditorProvider: monitoring definitions", () => {
  it.each([
    "older table",
    "older view",
    "unchanged view",
    "personal view",
  ] as const)(
    "restores the stored %s without fetching a definition",
    async (scenario) => {
      // Given a stored monitoring notebook with the original refresh window.
      const kind = scenario === "older table" ? "table" : "matview"
      const view = buildMonitoringDashboard({
        name: "trades",
        kind,
        telemetryEnabled: true,
        refreshSchedule: {
          refresh_type: "timer",
          timer_interval: 1,
          timer_interval_unit: "HOUR",
        },
      })
      const health = view.cells[0]
      view.fullscreen = true
      view.focusedCellId = health.id
      health.lastRunStatus = "success"
      if (scenario.startsWith("older")) {
        view.cells.push({
          id: "old-intro",
          position: view.cells.length,
          type: "markdown",
          value: "Old intro",
        })
        health.bottomHeight = 176
      }
      const personal = scenario === "personal view"
      if (personal) health.value = "select 42"
      const [id] = await seed([
        {
          label: "trades · monitoring",
          templateId: personal ? undefined : `monitoring:${kind}:v1`,
          monitoring: { target: { kind, name: "trades" } },
          notebookViewState: view,
        },
      ])
      const fetch = vi.fn()
      vi.stubGlobal("fetch", fetch)

      // When the stored tab opens without an example configured.
      renderProvider()
      expect(await findHook("editor-content")).toHaveTextContent(
        "trades · monitoring",
      )

      // Then only stale linked definitions are replaced in the same tab.
      expect(fetch).not.toHaveBeenCalled()
      expect(editor.activeBuffer.id).toBe(id)
      expect(await db.buffers.count()).toBe(1)
      const restored = editor.activeBuffer.notebookViewState!
      if (scenario.startsWith("older")) {
        expect(restored.cells.some((cell) => cell.id === "old-intro")).toBe(
          false,
        )
        expect(restored.cells[0]).toMatchObject({
          id: health.id,
          bottomHeight: 106,
        })
        expect(restored.settings?.variables).toEqual(view.settings?.variables)
        expect(restored.fullscreen).toBe(true)
      } else {
        expect(restored).toEqual(view)
      }
    },
  )
})

describe("EditorProvider: example links", () => {
  const examples = [
    { id: "default", title: "Default", path: "default.json" },
    { id: "linked", title: "Linked", path: "linked.json" },
  ]

  it.each(["updated", "unchanged", "offline", "timed out", "adopted"] as const)(
    "restores the active example at startup when the definition is %s",
    async (outcome) => {
      // Given a linked active example and another example in the background.
      const [example, inactive] = examples
      const [id] = await seed([
        {
          label: example.title,
          templateId: example.id,
          notebookViewState: {
            notebookMode: "preview",
            fullscreen: true,
            focusedCellId: "c1",
            cells: [
              {
                id: "c1",
                position: 0,
                value: outcome === "unchanged" ? "select 1" : "select 42",
                lastRunStatus: "success",
              },
            ],
          },
        },
        {
          label: inactive.title,
          templateId: inactive.id,
          notebookViewState: {
            cells: [{ id: "c2", position: 0, value: "select 99" }],
          },
        },
      ])
      const original = await db.buffers.get(id)
      localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
      const deadline = new AbortController()
      const timeout = vi
        .spyOn(AbortSignal, "timeout")
        .mockReturnValueOnce(deadline.signal)
      let respond!: (response: Response) => void
      const fetch = vi.fn(
        (_path: string, init?: RequestInit) =>
          new Promise<Response>((resolve, reject) => {
            respond = resolve
            const signal = init?.signal
            signal?.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            })
          }),
      )
      vi.stubGlobal("fetch", fetch)

      // The shell opens on the same tab, but not its old notebook content.
      renderProvider({ exampleDashboards: examples })
      expect(await findHook("editor-ready")).toHaveTextContent(example.title)
      expect(editor.pendingDashboardTitle).toBe(example.title)
      expect(editor.activeBuffer.id).toBe(id)
      expect(queryHook("editor-content")).toBeNull()
      expect(queryHook("example-dashboard-loading")).toBeNull()
      // The check reads the stored tab after the startup sweep of deleted
      // cells' stored rows, which holds the tabs while it runs.
      await waitFor(() => expect(timeout).toHaveBeenCalledWith(3000))
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(fetch).toHaveBeenCalledWith(example.path, {
        cache: "no-cache",
        signal: deadline.signal,
      })
      if (outcome === "adopted") {
        const stored = (await db.buffers.get(id))!
        await bufferStore.update(id, {
          notebookViewState: {
            ...stored.notebookViewState!,
            notebookMode: "edit",
          },
        })
      }
      if (outcome === "timed out") {
        act(() => deadline.abort(new DOMException("Timed out", "TimeoutError")))
      } else {
        respond(
          outcome === "offline"
            ? new Response(null, { status: 503 })
            : new Response(JSON.stringify(exampleFile(example.title))),
        )
      }
      expect(await findHook("editor-content")).toHaveTextContent(example.title)

      // Then the same tab is restored and only a successful linked update replaces its definition.
      expect(editor.activeBuffer.id).toBe(id)
      expect(await db.buffers.count()).toBe(2)
      const stored = (await db.buffers.get(id))!
      expect(stored.templateId).toBe(
        outcome === "adopted" ? undefined : example.id,
      )
      expect(stored.notebookViewState?.fullscreen).toBe(true)
      expect(stored.notebookViewState?.cells[0].value).toBe(
        outcome === "updated" || outcome === "unchanged"
          ? "select 1"
          : "select 42",
      )
      if (
        outcome === "unchanged" ||
        outcome === "offline" ||
        outcome === "timed out"
      )
        expect(stored).toEqual(original)
      if (outcome === "adopted")
        expect(editor.activeBuffer.templateId).toBeUndefined()
    },
  )

  it("can leave and revisit a stored example while its definition is loading", async () => {
    const [example] = examples
    const [sqlId, id] = await seed([
      { label: "SQL draft", value: "select 42" },
      {
        label: example.title,
        templateId: example.id,
        notebookViewState: {
          cells: [{ id: "c1", position: 0, value: "select 99" }],
        },
      },
    ])
    localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
    let respond!: (response: Response) => void
    const fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve
        }),
    )
    vi.stubGlobal("fetch", fetch)
    renderProvider({ exampleDashboards: examples })
    await waitForReady()
    const tab = (bufferId: number) =>
      editor.buffers.find((buffer) => buffer.id === bufferId)!
    const open = () => {
      void editor.setActiveBuffer(tab(id))
    }
    const showSql = async () => {
      await act(() => editor.setActiveBuffer(tab(sqlId)))
      expect(await findHook("editor-content")).toHaveTextContent("SQL draft")
    }

    // The requested tab is visible with its pane held until the definition arrives.
    act(open)
    await waitFor(() =>
      expect(editor.pendingDashboardTitle).toBe(example.title),
    )
    expect(editor.activeBuffer.id).toBe(id)
    expect(queryHook("editor-content")).toBeNull()

    // Switching away is immediate; revisiting joins the same fetch.
    await showSql()
    act(open)
    await waitFor(() =>
      expect(editor.pendingDashboardTitle).toBe(example.title),
    )
    expect(fetch).toHaveBeenCalledTimes(1)
    await showSql()
    act(() => respond(new Response(JSON.stringify(exampleFile(example.title)))))
    await waitFor(async () =>
      expect(
        (await db.buffers.get(id))?.notebookViewState?.cells[0].value,
      ).toBe("select 1"),
    )
    expect(editor.activeBuffer.id).toBe(sqlId)
    expect(await activeId()).toBe(sqlId)
    expect(queryHook("editor-content")).toHaveTextContent("SQL draft")
  })

  it("mounts a regular console when the example list is not an array", async () => {
    // Given a configuration whose exampleDashboards is malformed
    const [id] = await seed([{ value: "select 42" }])
    history.replaceState(null, "", "/")
    // When the console loads
    renderProvider({
      exampleDashboards: {} as unknown as ConsoleConfig["exampleDashboards"],
    })
    await waitForReady()
    // Then the stored tab opens
    expect(editor.activeBuffer.id).toBe(id)
  })

  it("opens the requested example in an existing workspace and consumes only its parameters", async () => {
    // Given an existing SQL tab and a link to a non-default example
    const [sqlId] = await seed([{ label: "My SQL", value: "select 42" }])
    localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
    history.replaceState(null, "", "/?a=1&templateId=linked&keep=yes#anchor")
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(new Response(JSON.stringify(exampleFile("Linked")))),
      ),
    )
    // When startup resolves the link
    renderProvider({ exampleDashboards: examples })
    await waitForReady()
    // Then the requested notebook opens without replacing the user's tab
    expect(editor.activeBuffer.templateId).toBe("linked")
    expect(await bufferStore.getById(sqlId)).toMatchObject({
      value: "select 42",
    })
    expect(location.search + location.hash).toBe("?a=1&keep=yes#anchor")
  })

  it.each([
    { link: "templateId=linked", fullscreen: undefined },
    { link: "templateId=linked&fullscreen=true", fullscreen: true },
  ])(
    "reuses an open example and honors Fullscreen for $link",
    async ({ link, fullscreen }) => {
      // Given an open example without Fullscreen and a separate active SQL tab
      const [sqlId, notebookId] = await seed([
        { value: "select 42" },
        {
          label: "Linked",
          templateId: "linked",
          notebookViewState: {
            cells: [{ id: "c1", position: 0, value: "select 1" }],
          },
        },
      ])
      vi.stubGlobal(
        "fetch",
        vi.fn(() =>
          Promise.resolve(new Response(JSON.stringify(exampleFile("Linked")))),
        ),
      )

      // When the link opens
      history.replaceState(null, "", `/?${link}`)
      renderProvider({ exampleDashboards: examples })
      await waitForReady()

      // Then the existing notebook is selected, its stored Fullscreen state
      // matches the request, and no tab is added or removed
      expect(editor.activeBuffer.id).toBe(notebookId)
      await waitFor(async () => {
        expect(await activeId()).toBe(notebookId)
        expect(
          (await db.buffers.get(notebookId))?.notebookViewState?.fullscreen,
        ).toBe(fullscreen)
      })
      expect(await db.buffers.toCollection().primaryKeys()).toEqual([
        sqlId,
        notebookId,
      ])
      expect(location.search).toBe("")
    },
  )

  it.each(["?keep=yes", "?templateId=missing", "?templateId="])(
    "preserves the workspace for %s",
    async (search) => {
      // Given an existing workspace and an incomplete or invalid link
      const [id] = await seed([{ value: "select 42" }])
      history.replaceState(null, "", search)
      vi.stubGlobal(
        "fetch",
        vi.fn(() =>
          Promise.resolve(new Response(JSON.stringify(exampleFile("Default")))),
        ),
      )
      // When startup handles the parameters
      renderProvider({ exampleDashboards: examples })
      await waitForReady()
      // Then the existing tab remains active
      expect(editor.activeBuffer.id).toBe(id)
      expect(await db.buffers.count()).toBe(1)
      expect(location.search).toBe(search === "?keep=yes" ? search : "")
    },
  )

  it("gives SQL share links priority and skips the default example fetch", async () => {
    // Given a fresh workspace with both a query and a template link
    await seed([{}])
    history.replaceState(
      null,
      "",
      "/?templateId=linked&keep=yes&query=select+7&executeQuery=true",
    )
    const fetch = vi.fn()
    vi.stubGlobal("fetch", fetch)
    // When startup handles the link
    renderProvider({ exampleDashboards: examples })
    await waitForReady()
    // Then Monaco can consume the query without a competing example opening
    expect(editor.activeBuffer.notebookViewState).toBeUndefined()
    expect(fetch).not.toHaveBeenCalled()
    expect(location.search).toBe("?keep=yes&query=select+7&executeQuery=true")
  })

  it("falls back to the stored tab when the linked export fails to load", async () => {
    // Given a broken example file
    const [id] = await seed([{ value: "select 42" }])
    history.replaceState(null, "", "/?templateId=linked&keep=yes")
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("missing", { status: 404 }))),
    )
    // When startup opens the link
    renderProvider({ exampleDashboards: examples })
    await waitForReady()
    // Then the user keeps their workspace and sees the load error
    expect(editor.activeBuffer.id).toBe(id)
    expect(toastError).toHaveBeenCalled()
    expect(location.search).toBe("?keep=yes")
  })
})

// Each console tab's context, by its index among console tabs (browser tabs)
// rendered together on one IndexedDB and localStorage.
const consoleTabs: EditorContext[] = []
const ConsoleTabProbe = ({ index }: { index: number }) => {
  consoleTabs[index] = useEditor()
  return <div data-hook={`console-tab-ready-${index}`} />
}

describe("EditorProvider: one example opened by two console tabs at once", () => {
  const example = { id: "trades", title: "Trades", path: "t.json" }
  const view: NotebookViewState = {
    cells: [{ id: "c1", position: 0, value: "select 1" }],
  }
  // Every way a console tab opens an example, named as the open is tracked:
  // at startup (a first visit on a showcase deployment, or a `?templateId=`
  // link), and by a click on the example's row in the Tabs panel. A new
  // startup source fails to compile here until it is given a case.
  type ExampleOpenSource =
    | Extract<ExampleStartup, { kind: "open" }>["source"]
    | "manual"
  const exampleOpenSources: Record<ExampleOpenSource, ExampleOpenSource> = {
    automatic: "automatic",
    link: "link",
    manual: "manual",
  }
  // Each source in two console tabs, and the pairs one visitor can make: a
  // first visit beside a link, and a link beside a click in an open console.
  const sourcePairs: Array<[ExampleOpenSource, ExampleOpenSource]> = [
    ...Object.values(exampleOpenSources).map(
      (source): [ExampleOpenSource, ExampleOpenSource] => [source, source],
    ),
    ["automatic", "link"],
    ["link", "manual"],
  ]

  it.each(sourcePairs.map((sources) => ({ sources })))(
    "leaves one copy of the example, run once, for $sources",
    async ({ sources }) => {
      // Given a fresh workspace and an example file that loads only when
      // released
      consoleTabs.length = 0
      await seed([{ value: "" }])
      if (sources.includes("manual")) {
        localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
      }
      const timeout = vi.spyOn(AbortSignal, "timeout")
      const respond: Array<(response: Response) => void> = []
      vi.stubGlobal(
        "fetch",
        vi.fn(() => new Promise<Response>((resolve) => respond.push(resolve))),
      )
      const runCell = vi.fn(() =>
        Promise.resolve({ success: true, queryCount: 1, results: ["OK"] }),
      )
      vi.spyOn(notebookControllers, "withBoundNotebook").mockImplementation(
        async (bufferId, run) =>
          run({
            bufferId,
            kind: "live",
            readView: () => Promise.resolve(view),
            mutate: vi.fn(),
            mutateWithResultStatus: vi.fn(),
            waitForVariableOptions: vi.fn(),
            runCell,
          }),
      )

      // When two console tabs ask for it before either file arrives
      for (const [index, source] of sources.entries()) {
        history.replaceState(
          null,
          "",
          source === "link" ? `/?templateId=${example.id}` : "/",
        )
        renderProvider(
          { exampleDashboards: [example] },
          false,
          <ConsoleTabProbe index={index} />,
        )
      }
      // A console tab opening the example at startup shows its spinner once it
      // has read the stored tabs
      await waitFor(() =>
        expect(
          document.querySelectorAll('[data-hook="example-dashboard-loading"]'),
        ).toHaveLength(sources.filter((source) => source !== "manual").length),
      )
      const opening: Array<Promise<void>> = []
      for (const [index, source] of sources.entries()) {
        if (source !== "manual") continue
        await findHook(`console-tab-ready-${index}`)
        act(() => {
          opening.push(consoleTabs[index].openExampleDashboard(example))
        })
      }
      await waitFor(() => expect(respond).toHaveLength(2))
      // Each new open waits longer than a stored example's freshness check.
      expect(timeout.mock.calls).toEqual([[30_000], [30_000]])
      await act(async () => {
        for (const release of respond) {
          release(new Response(JSON.stringify(exampleFile("Trades"))))
        }
        await Promise.all(opening)
      })

      // Then one copy exists, both console tabs show it, and its cell ran once
      await waitFor(() =>
        expect(consoleTabs.map((tab) => tab.activeBuffer.templateId)).toEqual([
          example.id,
          example.id,
        ]),
      )
      const copies = (await bufferStore.getAll()).filter(
        (buffer) => buffer.templateId === example.id,
      )
      expect(copies).toHaveLength(1)
      expect(copies[0].archived).toBeFalsy()
      expect(consoleTabs.map((tab) => tab.activeBuffer.id)).toEqual([
        copies[0].id,
        copies[0].id,
      ])
      await waitFor(() => expect(runCell).toHaveBeenCalled())
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
      expect(runCell).toHaveBeenCalledTimes(1)
      expect(toastError).not.toHaveBeenCalled()
    },
  )
})

describe("EditorProvider: monitoring dashboards opened by two console tabs at once", () => {
  const dashboardTab = (target: MonitoringTarget): Partial<Buffer> => ({
    label: `${target.name} · monitoring`,
    templateId: monitoringTemplateId(target.kind),
    monitoring: { target },
    notebookViewState: {
      cells: [{ id: "c1", position: 0, value: "select 1" }],
    },
  })
  const TRADES: MonitoringTarget = { kind: "table", name: "trades" }
  // The second console tab's target, beside the first one's trades table.
  const CASES: Array<{
    other: string
    target: MonitoringTarget
    tabs: number
  }> = [
    { other: "the same table", target: TRADES, tabs: 1 },
    {
      other: "another table",
      target: { kind: "table", name: "quotes" },
      tabs: 2,
    },
    {
      other: "the same name of another kind",
      target: { kind: "matview", name: "trades" },
      tabs: 2,
    },
    {
      other: "the same name in another case",
      target: { kind: "table", name: "TRADES" },
      tabs: 2,
    },
  ]

  it.each(CASES)(
    "leaves $tabs dashboard tab(s) for trades and $other",
    async ({ target, tabs }) => {
      // Given two console tabs on one workspace
      consoleTabs.length = 0
      await seed([{ value: "" }])
      for (const index of [0, 1]) {
        renderProvider({}, false, <ConsoleTabProbe index={index} />)
      }
      await findHook("console-tab-ready-0")
      await findHook("console-tab-ready-1")

      // When both add a dashboard at once, each in the background
      let added: Awaited<ReturnType<EditorContext["addOrReuseBuffer"]>>[] = []
      await act(async () => {
        added = await Promise.all([
          consoleTabs[0].addOrReuseBuffer(dashboardTab(TRADES), {
            activate: false,
          }),
          consoleTabs[1].addOrReuseBuffer(dashboardTab(target), {
            activate: false,
          }),
        ])
      })

      // Then the same table's dashboard is added once and the other console
      // tab gets that open copy; any other target gets its own tab
      const dashboards = (await bufferStore.getAll()).filter(
        (buffer) => buffer.monitoring !== undefined,
      )
      expect(dashboards).toHaveLength(tabs)
      expect(added.filter((result) => result?.reused)).toHaveLength(2 - tabs)
      expect(new Set(added.map((result) => result?.buffer.id)).size).toBe(tabs)
    },
  )
})
