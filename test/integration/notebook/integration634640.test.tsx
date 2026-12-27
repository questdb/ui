import { textOf } from "../../../src/utils/mcp/types"
// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, expect, it, vi } from "vitest"
import { renderComponent } from "../../../src/test/component"
import { QueryExecutionConfirmDialog } from "../../../src/components/QueryExecutionConfirmDialog"
import { useNotebookTransfer } from "../../../src/hooks/useNotebookTransfer"
import { authSessionState } from "../../../src/modules/OAuth2/authSessionState"
import { AIConversationProvider } from "../../../src/providers/AIConversationProvider"
import { AIStatusProvider } from "../../../src/providers/AIStatusProvider"
import {
  EditorProvider,
  useEditor,
} from "../../../src/providers/EditorProvider"
import { LocalStorageProvider } from "../../../src/providers/LocalStorageProvider"
import {
  SettingContext,
  useSettings,
} from "../../../src/providers/SettingsProvider/context"
import type { ExampleDashboard } from "../../../src/providers/SettingsProvider/types"
import {
  sanitizeBuffer,
  validateBufferSchema,
} from "../../../src/scenes/Editor/Monaco/importTabs"
import { Notebook } from "../../../src/scenes/Editor/Notebook"
import { createValidateWithGlobals } from "../../../src/scenes/Editor/Notebook/declareUtils"
import { NotebookToolbar } from "../../../src/scenes/Editor/Notebook/NotebookToolbar"
import { NotebookWorkspaceBridge } from "../../../src/scenes/Editor/Notebook/NotebookWorkspaceBridge"
import { useSharedNotebookLink } from "../../../src/scenes/Editor/useSharedNotebookLink"
import { bufferStore, makeBuffer } from "../../../src/store/buffers"
import { db } from "../../../src/store/db"
import { loadCellSnapshot } from "../../../src/store/notebookResults"
import { createModelToolsClient } from "../../../src/utils/ai/aiAssistant"
import { buildWorkspaceInfo } from "../../../src/utils/ai/workspaceInfo"
import { StoreKey } from "../../../src/utils/localStorage/types"
import {
  dispatchMCPTool,
  type DispatchContext,
} from "../../../src/utils/mcp/dispatchMCPTool"
import { EXPECTED_MCP_VERSION } from "../../../src/utils/mcp/protocolVersion"
import type { ToolResultPayload } from "../../../src/utils/mcp/types"
import { enqueueBufferTask } from "../../../src/utils/notebooks/notebookBufferQueue"
import { createNotebookFreshness } from "../../../src/utils/notebooks/notebookFreshness"
import { cellsShowingResults } from "../../../src/utils/notebooks/importRunPlan"
import { requestImportedNotebookRuns } from "../../../src/utils/notebooks/importRunRequests"
import { toTransferResult } from "../../../src/utils/notebooks/notebookTransfer"
import { runConsoleCells } from "../../../src/utils/notebooks/runConsoleCells"
import { getController } from "../../../src/utils/notebooks/notebookController"
import { Type } from "../../../src/utils/questdb/types"
import { dispatchTool } from "../../../src/utils/tools/dispatch"
import { clearStatementClassCache } from "../../../src/utils/tools/permissions"
import {
  holdServer,
  OpenNotebook,
  openNotebookActions,
  ServerConnection,
} from "./support/openNotebook"
import { stubVisibleCells } from "./support/stubVisibleCells"

vi.mock("@monaco-editor/react", async (original) => ({
  ...(await original<typeof import("@monaco-editor/react")>()),
  loader: { init: () => new Promise(() => undefined), config: () => undefined },
}))
vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(() => Promise.resolve()),
}))

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
})

const READ_A = "select 71 as x"
const READ_B = "select 92 as x"
const WRITE = "create table demo_batch (x int)"
const SCRIPT = `${READ_A};\n${READ_B}`

// Keep the existing held-request/abort server; each response has its own value
// so the test detects both cell swaps and accidental reuse of stale results.
const resultServer = () => {
  const rows = new Map<number, number[][]>()
  const server = holdServer((result, index) => {
    if (result.type !== Type.DQL) return result
    if (result.query === WRITE) return { type: Type.DDL, query: result.query }
    const dataset = rows.get(index) ?? [[-1]]
    return { ...result, dataset, count: dataset.length }
  })
  const validate = server.quest.validateQuery.bind(server.quest)
  const validateQuery = vi
    .spyOn(server.quest, "validateQuery")
    .mockImplementation((sql, signal, variables) =>
      sql === WRITE
        ? Promise.resolve({ queryType: "CREATE_TABLE" })
        : validate(sql, signal, variables),
    )
  return {
    ...server,
    validateQuery,
    abortedQueryIds: () =>
      vi.mocked(server.quest).abort.mock.calls.map(([id]) => id),
    complete: (index: number, dataset: number[][] = [], error?: string) =>
      act(async () => {
        rows.set(index, dataset)
        server.completeQuery(index, error)
        await Promise.resolve()
      }),
  }
}

let editor: ReturnType<typeof useEditor>
let transfer: ReturnType<typeof useNotebookTransfer>["transfer"]
const Probe = () => {
  editor = useEditor()
  transfer = useNotebookTransfer().transfer
  return null
}

const SharedLink = () => {
  useSharedNotebookLink()
  return null
}

const seedEditor = async (value = SCRIPT) => {
  const id = await db.buffers.add(
    makeBuffer({ label: "Script", position: 0, value }),
  )
  await db.editor_settings.add({ key: "activeBufferId", value: id })
  return id
}

const ActiveNotebook = () => {
  const { activeBuffer } = useEditor()
  return activeBuffer.notebookViewState ? (
    <Notebook key={activeBuffer.id} />
  ) : null
}

const ExampleSettings = ({
  children,
  examples,
}: React.PropsWithChildren<{ examples?: ExampleDashboard[] }>) => {
  const settings = useSettings()
  if (!examples) return children
  return (
    <SettingContext.Provider
      value={{ ...settings, consoleConfig: { exampleDashboards: examples } }}
    >
      {children}
    </SettingContext.Provider>
  )
}

const mount = (
  server: ReturnType<typeof resultServer>,
  {
    fullNotebook = false,
    shared = false,
    examples,
  }: {
    fullNotebook?: boolean
    shared?: boolean
    examples?: ExampleDashboard[]
  } = {},
) =>
  renderComponent(
    <ServerConnection quest={server.quest}>
      <LocalStorageProvider>
        <ExampleSettings examples={examples}>
          <EditorProvider>
            <AIConversationProvider>
              <AIStatusProvider>
                <Probe />
                <NotebookWorkspaceBridge />
                {shared && <SharedLink />}
                {fullNotebook ? (
                  <>
                    <ActiveNotebook />
                    <QueryExecutionConfirmDialog />
                  </>
                ) : (
                  <OpenNotebook>
                    <NotebookToolbar />
                  </OpenNotebook>
                )}
              </AIStatusProvider>
            </AIConversationProvider>
          </EditorProvider>
        </ExampleSettings>
      </LocalStorageProvider>
    </ServerConnection>,
  )

const active = () => editor.getActiveBufferId()
const ready = (id: number) => waitFor(() => expect(active()).toBe(id))
const select = (id: number) =>
  act(async () => {
    const buffer = await bufferStore.getById(id)
    if (!buffer) throw new Error(`Test tab ${id} is missing`)
    expect(await editor.setActiveBuffer(buffer)).toBe(true)
  })
const view = async (id: number) => {
  const stored = (await db.buffers.get(id))?.notebookViewState
  if (!stored) throw new Error(`Notebook ${id} is missing`)
  return stored
}
const snapshot = async (id: number, index: number) =>
  loadCellSnapshot(id, (await view(id)).cells[index].id)
const expectRows = (
  id: number,
  index: number,
  query: string,
  dataset: number[][],
) =>
  waitFor(async () =>
    expect((await snapshot(id, index))?.results).toMatchObject([
      { type: "dql", query, dataset },
    ]),
  )
const button = (name: string) => screen.queryByRole("button", { name })

// On #634 the display controls are absent. Record a real UI failure, then
// finish the run and assert the independent #634 transport/storage outcomes.
const switchDisplay = (name: string) => {
  const control = button(name)
  expect
    .soft(
      control !== null && !control.hasAttribute("disabled"),
      `Notebook toolbar exposes ${name}`,
    )
    .toBe(true)
  if (control) fireEvent.click(control)
  return control !== null
}

beforeEach(async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
  authSessionState.markNonSSOAuthenticated()
  clearStatementClassCache()
  localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
  await db.open()
  await db.buffers.clear()
  await db.notebook_results.clear()
  await db.editor_settings.clear()
})

it("runs eligible automatic cells together and retries only authoritative results lost at the mount", async () => {
  // Given two reads and a write, with the notebook still in the background
  const source = await seedEditor()
  const notebook = await db.buffers.add(
    makeBuffer({
      label: "First runs",
      position: 1,
      notebookViewState: {
        cells: [READ_A, READ_B, WRITE].map((value, position) => ({
          id: `c${position}`,
          position,
          value,
        })),
      },
    }),
  )
  const server = resultServer()
  server.answerValidations()
  mount(server)
  await ready(source)

  // When both reads have started before either returns, the notebook mounts,
  // then the user stops just one of the two mounted retry requests
  const run = runConsoleCells(notebook, ["c0", "c1", "c2"])
  await waitFor(() =>
    expect([...server.queries].sort()).toEqual([READ_A, READ_B]),
  )
  await select(notebook)
  await screen.findByRole("button", { name: "Duplicate notebook" })
  await server.complete(0, [[101]])
  await server.complete(1, [[102]])
  await waitFor(() =>
    expect(server.queries.slice(2).sort()).toEqual([READ_A, READ_B]),
  )
  const writeChecks = server.validateQuery.mock.calls.filter(
    ([sql]) => sql === WRITE,
  )
  expect(writeChecks).toHaveLength(1)
  act(() => openNotebookActions.current!.cancelCell("c1"))
  await server.complete(server.queries.lastIndexOf(READ_A), [[711], [713]])
  const outcomes = await run

  // Then only the mounted response is authoritative; Stop and the denied
  // write do not cause a second retry or an unattended execution.
  expect(outcomes.map(({ cellId }) => cellId)).toEqual(["c0", "c1", "c2"])
  expect(outcomes[1]).toMatchObject({ summary: { success: false } })
  expect(server.abortedQueryIds()).toContain(
    server.queries.lastIndexOf(READ_B) + 1,
  )
  await expectRows(notebook, 0, READ_A, [[711], [713]])
  expect((await snapshot(notebook, 1))?.results).toMatchObject([
    { type: "error", error: "Cancelled by user" },
  ])
  expect(await snapshot(notebook, 2)).toBeUndefined()
  expect([...server.queries].sort()).toEqual([READ_A, READ_A, READ_B, READ_B])
})

it("transfers a captured grid, keeps its rows in read-only Preview and reloads without a query", async () => {
  // Given a visible cell and a captured query result, not a cell ready to rerun
  stubVisibleCells()
  const source = await seedEditor(READ_A)
  const server = resultServer()
  const mounted = mount(server, { fullNotebook: true })
  await ready(source)
  const request = server.quest.queryRaw(READ_A, { cancellable: true })
  await server.complete(0, [[711], [713]])
  const result = await request.promise
  if (result.type !== Type.DQL) throw new Error("Expected a result grid")
  await act(() =>
    transfer({
      source: "result_grid",
      sourceBufferId: source,
      queries: [{ sql: READ_A, result: toTransferResult(result, Date.now()) }],
    }),
  )
  const notebook = active()!
  expect(notebook).not.toBe(source)
  await screen.findByRole("button", { name: "Rename notebook" })
  await expectRows(notebook, 0, READ_A, [[711], [713]])
  expect(await screen.findByRole("grid")).toHaveAttribute("aria-rowcount", "3")

  // When switching Edit → Preview → Edit → Preview, and reloading from disk
  switchDisplay("Preview")
  expect.soft(button("Rename notebook")).not.toBeInTheDocument()
  switchDisplay("Edit")
  expect(button("Rename notebook")).toBeEnabled()
  switchDisplay("Preview")
  // On #634 no mode can persist; still finish verifying the stored frame.
  if (button("Edit"))
    await waitFor(async () =>
      expect(await view(notebook)).toHaveProperty("notebookMode", "preview"),
    )
  expect.soft(await view(notebook)).toHaveProperty("notebookMode", "preview")
  mounted.unmount()
  mount(server, { fullNotebook: true })
  await ready(notebook)
  await screen.findByRole("button", { name: "Duplicate notebook" })

  // Then Preview remains selected and the captured frame was not re-executed.
  expect.soft(button("Edit")).toBeEnabled()
  expect.soft(button("Rename notebook")).not.toBeInTheDocument()
  expect(await screen.findByRole("grid")).toHaveAttribute("aria-rowcount", "3")
  await expectRows(notebook, 0, READ_A, [[711], [713]])
  expect(server.queries).toEqual([READ_A])
})

it.each([
  { gesture: "Run cell", phase: "query" },
  { gesture: "Draw", phase: "validation" },
] as const)(
  "restores the cell's first-run Stop after Preview during $phase",
  async ({ gesture, phase }) => {
    // Given a first query (or Draw's validation) held at the server in Edit
    const notebook = await db.buffers.add(
      makeBuffer({
        label: "Pending first run",
        position: 0,
        notebookViewState: {
          cells: [{ id: "c1", position: 0, value: READ_A }],
        },
      }),
    )
    await db.editor_settings.add({ key: "activeBufferId", value: notebook })
    const server = resultServer()
    mount(server, { fullNotebook: true })
    fireEvent.click(await screen.findByRole("button", { name: gesture }))
    const requests = phase === "query" ? server.queries : server.validations
    await waitFor(() => expect(requests).toEqual([READ_A]))
    expect(button("Stop run")).toBeEnabled()
    if (phase === "query") expect(button("Stop")).toBeEnabled()

    // When Preview replaces the Edit cell, the work stays in flight without
    // exposing either manual Stop control in Preview.
    const switchMode = (name: "Preview" | "Edit") =>
      act(async () => {
        fireEvent.click(screen.getByRole("button", { name }))
        await enqueueBufferTask(notebook, () => undefined)
      })
    await switchMode("Preview")
    expect(button("Stop run")).not.toBeInTheDocument()
    expect(button("Stop")).not.toBeInTheDocument()
    expect(button("View table")).not.toBeInTheDocument()
    expect(server.abortedQueryIds()).toEqual([])
    await switchMode("Edit")

    // Then the restored cell-level Stop ends that same first run.
    const stop = screen.getByRole("button", { name: "Stop run" })
    if (phase === "query") expect(button("Stop")).toBeEnabled()
    fireEvent.click(stop)
    await waitFor(() => expect(button("Stop run")).not.toBeInTheDocument())
    expect(requests).toEqual([READ_A])
    if (phase === "query") {
      expect(server.abortedQueryIds()).toEqual([1])
      await waitFor(async () =>
        expect((await snapshot(notebook, 0))?.results).toMatchObject([
          { type: "error", error: "Cancelled by user" },
        ]),
      )
    } else {
      expect(server.validateQuery.mock.calls[0][1]?.aborted).toBe(true)
      expect(server.queries).toEqual([])
      expect(button("Draw")).toHaveAttribute("aria-pressed", "false")
    }
  },
)

it.each([
  { kind: "first read", statements: [READ_A], settled: false },
  { kind: "first script", statements: [READ_A, READ_B], settled: false },
  { kind: "rerun", statements: [READ_A], settled: true },
])(
  "keeps the $kind presentation when replacing a pending run",
  async ({ statements, settled }) => {
    // Given a mounted cell, with or without a settled result before its run.
    const notebook = await db.buffers.add(
      makeBuffer({
        label: "Replace a pending read",
        position: 0,
        notebookViewState: {
          cells: [{ id: "c1", position: 0, value: statements.join(";\n") }],
        },
      }),
    )
    await db.editor_settings.add({ key: "activeBufferId", value: notebook })
    const server = resultServer()
    const script = statements.length > 1
    if (script) {
      for (const query of statements) {
        server.validateQuery.mockResolvedValueOnce({
          query,
          columns: [{ name: "x", type: "INT" }],
          timestamp: -1,
        })
      }
    }
    mount(server, { fullNotebook: true })
    fireEvent.click(await screen.findByRole("button", { name: "Run cell" }))
    await waitFor(() => expect(server.queries).toEqual(statements))
    const runFromHeader = (control: HTMLElement) => {
      act(() => control.focus())
      fireEvent.keyDown(control, {
        key: "Enter",
        ctrlKey: true,
        shiftKey: true,
      })
    }
    if (settled) {
      await server.complete(0, [[711]])
      await expectRows(notebook, 0, READ_A, [[711]])
      runFromHeader(screen.getByRole("button", { name: "Maximize" }))
      await waitFor(() => expect(server.queries).toEqual([READ_A, READ_A]))
    }
    const oldIndex = settled ? 1 : 0
    const oldId = oldIndex + 1
    const abort = vi.mocked(server.quest.abort).getMockImplementation()!
    vi.mocked(server.quest.abort).mockImplementation((id) => {
      if (id !== oldId) abort(id)
    })
    if (script) {
      // Force the script's normal cache-miss path for replacement validation.
      clearStatementClassCache()
      await server.complete(1, [[921]])
    }
    const assertHeader = () => {
      if (settled) expect(button("Stop run")).not.toBeInTheDocument()
      else expect(button("Stop run")).toBeEnabled()
    }
    assertHeader()
    expect(button("Stop")).toBeEnabled()

    // When the real confirmation replaces the run, the old transport records
    // the abort but does not settle until the test lets it.
    runFromHeader(
      screen.getByRole("button", { name: settled ? "Maximize" : "Stop run" }),
    )
    fireEvent.click(
      await screen.findByRole("button", { name: "Cancel current query" }),
    )
    if (script) {
      await waitFor(() => expect(server.validations).toEqual(statements))
      expect(server.abortedQueryIds()).toContain(oldId)
      expect(server.queries).toEqual(statements)
      assertHeader()
      await server.complete(oldIndex, [], "Aborted")
      // A retired request settling during validation cannot remove its replacement's Stop.
      assertHeader()
      act(() => server.answerValidations())
    }
    await waitFor(() =>
      expect(server.queries).toEqual([
        ...(settled ? [READ_A] : []),
        ...statements,
        ...statements,
      ]),
    )
    expect(server.abortedQueryIds()).toContain(oldId)
    assertHeader()
    expect(button("Stop")).toBeEnabled()
    if (!script) await server.complete(oldIndex, [], "Aborted")

    // Then both applicable controls still target the replacement, not the old
    // request. A rerun of a settled grid keeps its statement-only Stop.
    assertHeader()
    expect(button("Stop")).toBeEnabled()
    fireEvent.click(
      screen.getByRole("button", { name: settled ? "Stop" : "Stop run" }),
    )
    await waitFor(() => expect(button("Stop")).not.toBeInTheDocument())
    expect(button("Stop run")).not.toBeInTheDocument()
    const replacementIds = statements.map(
      (_, index) => server.queries.length - statements.length + index + 1,
    )
    expect(server.abortedQueryIds()).toEqual(
      expect.arrayContaining([oldId, ...replacementIds]),
    )
  },
)

it.each([
  { before: "edit", after: "preview", button: "Preview" },
  { before: "preview", after: "edit", button: "Edit" },
] as const)(
  "protects a saved switch to $after from a stale agent apply",
  async ({ before, after, button }) => {
    // Given an agent that has read a mounted notebook in its original mode
    const notebook = await db.buffers.add(
      makeBuffer({
        label: "Notes",
        position: 0,
        notebookViewState: {
          notebookMode: before === "preview" ? before : undefined,
          cells: [
            { id: "notes", position: 0, type: "markdown", value: "# Original" },
          ],
        },
      }),
    )
    await db.editor_settings.add({ key: "activeBufferId", value: notebook })
    const server = resultServer()
    mount(server)
    const modeButton = await screen.findByRole("button", { name: button })
    const context = { notebookFreshness: createNotebookFreshness() }
    const client = createModelToolsClient(server.quest)
    const dispatch = (tool: string, args: object = {}) =>
      dispatchTool(
        tool,
        { buffer_id: notebook, ...args },
        client,
        () => undefined,
        { grantSchemaAccess: true, read: true, write: true },
        (sql) => server.quest.validateQuery(sql),
        undefined,
        context,
      )
    const read = async (mode: "edit" | "preview") => {
      const result = await dispatch("get_notebook_state")
      expect(result.is_error).toBeFalsy()
      expect(JSON.parse(result.content)).toMatchObject({ notebook_mode: mode })
    }
    await read(before)

    // When the user changes the saved mode, then the agent sends a Markdown
    // edit carrying the explicit mode from the earlier read
    await act(async () => {
      fireEvent.click(modeButton)
      await enqueueBufferTask(notebook, () => undefined)
    })
    expect((await view(notebook)).notebookMode ?? "edit").toBe(after)
    const apply = () =>
      dispatch("apply_notebook_state", {
        notebook_mode: before,
        cells: [{ id: "notes", value: "# Agent update" }],
      })
    const stale = await act(apply)

    // Then neither the Markdown nor the user's mode is overwritten
    expect(stale.is_error).toBe(true)
    expect(JSON.parse(stale.content)).toMatchObject({ error_code: "stale" })
    expect((await view(notebook)).notebookMode ?? "edit").toBe(after)
    expect((await view(notebook)).cells[0].value).toBe("# Original")

    // A fresh read still lets the agent intentionally change the mode.
    await read(after)
    expect((await act(apply)).is_error).toBeFalsy()
    expect((await view(notebook)).notebookMode ?? "edit").toBe(before)
    expect((await view(notebook)).cells[0].value).toBe("# Agent update")
    expect(context.notebookFreshness.assertFresh(notebook)).toBe("fresh")
    expect(server.queries).toEqual([])

    // A mode request that passes the initial freshness check must still lose
    // to a user switch while the agent is binding the live controller.
    const late = await act(async () => {
      const pending = dispatch("set_notebook_mode", { mode: before })
      fireEvent.click(screen.getByRole("button", { name: button }))
      await enqueueBufferTask(notebook, () => undefined)
      return pending
    })
    expect(late.is_error).toBe(true)
    expect(JSON.parse(late.content)).toMatchObject({ error_code: "stale" })
    expect((await view(notebook)).notebookMode ?? "edit").toBe(after)
  },
)

it("lets MCP recover a stale apply by reading the target without leaving the new active notebook", async () => {
  // Given MCP has read A in Edit while both A and B are open
  const seedNotebook = (label: string, position: number, value: string) =>
    db.buffers.add(
      makeBuffer({
        label,
        position,
        notebookViewState: {
          cells: [{ id: "notes", position: 0, type: "markdown", value }],
        },
      }),
    )
  const a = await seedNotebook("Notes A", 0, "# Original")
  const b = await seedNotebook("Notes B", 1, "# Other notes")
  await db.editor_settings.add({ key: "activeBufferId", value: a })
  const server = resultServer()
  mount(server)
  const preview = await screen.findByRole("button", { name: "Preview" })
  const context: DispatchContext = {
    modelToolsClient: createModelToolsClient(server.quest),
    freshness: createNotebookFreshness(),
    permissions: {
      get: () => ({ grantSchemaAccess: true, read: true, write: true }),
      consumeDirty: () => false,
    },
    validateSql: (sql) => server.quest.validateQuery(sql),
    metaToolContext: {
      getActiveBufferId: () => active() ?? null,
      getWorkspace: () =>
        buildWorkspaceInfo(editor.buffers, editor.getActiveBuffer()) ?? null,
      getDigest: () => null,
    },
  }
  const dispatch = (name: string, args: Record<string, unknown>) =>
    dispatchMCPTool(
      {
        v: EXPECTED_MCP_VERSION,
        type: "tool_call",
        requestId: name,
        name,
        arguments: args,
        deadlineMs: null,
      },
      context,
    )
  const payload = (result: ToolResultPayload) =>
    JSON.parse(
      textOf(result.content[0]).split("\n\n<since_last_check>")[0],
    ) as unknown
  const read = () => dispatch("get_notebook_state", { buffer_id: a })
  const initial = await read()
  expect(initial.isError).toBe(false)
  expect(payload(initial)).toMatchObject({ notebook_mode: "edit" })

  // When the user puts A in Preview and switches to B while apply validates
  const apply = (mode: "edit" | "preview") =>
    dispatch("apply_notebook_state", {
      buffer_id: a,
      notebook_mode: mode,
      variables: [{ name: "base", value: "10" }],
      cells: [{ id: "notes", value: "# Agent update" }],
    })
  const pending = apply("edit")
  await waitFor(() =>
    expect(server.validations).toEqual(["DECLARE\n  @base := 10\nSELECT 1"]),
  )
  await act(async () => {
    fireEvent.click(preview)
    await enqueueBufferTask(a, () => undefined)
  })
  await select(b)
  const stale = await act(() => {
    server.answerValidations()
    return pending
  })

  // Then A stays intact, and the suggested read refreshes A, not active B
  expect(stale.isError).toBe(true)
  expect(await view(a)).toMatchObject({
    notebookMode: "preview",
    cells: [{ id: "notes", value: "# Original" }],
  })
  expect(payload(stale)).toEqual({
    error_code: "stale",
    message:
      "STATE_STALE: The user changed the notebook while applying. " +
      `Call get_notebook_state for buffer_id ${a} to re-sync, then retry. ` +
      "When retrying apply_notebook_state, set preserve_value:true for every cell " +
      "you are not changing; re-read cells you will rewrite with " +
      "get_cell (get_full_content: true) first so the user's edits survive.",
  })
  expect(context.freshness.assertFresh(a)).toBe("stale")
  expect(active()).toBe(b)
  const refreshed = await read()
  expect(refreshed.isError).toBe(false)
  expect(payload(refreshed)).toMatchObject({ notebook_mode: "preview" })
  expect(context.freshness.assertFresh(a)).toBe("fresh")
  expect(context.freshness.assertFresh(b)).toBe("not_fetched")
  expect(active()).toBe(b)
  const cell = await dispatch("get_cell", {
    buffer_id: a,
    cell_id: "notes",
    get_full_content: true,
  })
  expect(cell.isError).toBe(false)

  // The retry uses A's current mode and succeeds without activating A
  expect((await act(() => apply("preview"))).isError).toBe(false)
  expect(await view(a)).toMatchObject({
    notebookMode: "preview",
    cells: [{ id: "notes", value: "# Agent update" }],
  })
  expect((await view(b)).cells[0].value).toBe("# Other notes")
  expect(active()).toBe(b)
  expect(server.queries).toEqual([])
})

it("pauses a focused rename without saving it when the agent enters Preview", async () => {
  // Given a focused title edit with an unsaved draft and an agent that read Edit
  const notebook = await db.buffers.add(
    makeBuffer({
      label: "Notes",
      position: 0,
      notebookViewState: {
        cells: [
          { id: "notes", position: 0, type: "markdown", value: "# Original" },
        ],
      },
    }),
  )
  await db.editor_settings.add({ key: "activeBufferId", value: notebook })
  const server = resultServer()
  mount(server, { fullNotebook: true })
  const user = userEvent.setup()
  const context = { notebookFreshness: createNotebookFreshness() }
  const client = createModelToolsClient(server.quest)
  const dispatch = (tool: string, args: object = {}) =>
    dispatchTool(
      tool,
      { buffer_id: notebook, ...args },
      client,
      () => undefined,
      { grantSchemaAccess: true, read: true, write: true },
      (sql) => server.quest.validateQuery(sql),
      undefined,
      context,
    )
  const rename = await screen.findByRole("button", { name: "Rename notebook" })
  const read = await act(() => dispatch("get_notebook_state"))
  expect(read.is_error).toBeFalsy()
  expect(JSON.parse(read.content)).toMatchObject({ notebook_mode: "edit" })
  await user.click(rename)
  const field = screen.getByRole("textbox", { name: "Notebook name" })
  expect(field).toHaveFocus()
  await user.keyboard("Draft title")
  expect(field).toHaveValue("Draft title")

  // When the agent switches modes without a click to blur the input first
  const result = await act(() =>
    dispatch("set_notebook_mode", { mode: "preview" }),
  )
  expect(result.is_error).toBeFalsy()

  // Then Preview shows the saved title and offers no rename control
  expect((await view(notebook)).notebookMode).toBe("preview")
  expect((await db.buffers.get(notebook))?.label).toBe("Notes")
  expect(field).not.toBeInTheDocument()
  expect(screen.queryByRole("textbox", { name: "Notebook name" })).toBeNull()
  expect(button("Rename notebook")).not.toBeInTheDocument()
  expect(screen.getByText("Notes", { selector: "[title]" })).toBeVisible()

  // Returning to Edit resumes the draft; only submitting it saves the title.
  await user.click(screen.getByRole("button", { name: "Edit" }))
  const resumed = screen.getByRole("textbox", { name: "Notebook name" })
  expect(resumed).toHaveFocus()
  expect(resumed).toHaveValue("Draft title")
  expect((await db.buffers.get(notebook))?.label).toBe("Notes")
  await user.keyboard("{End} updated{Enter}")
  await waitFor(async () =>
    expect((await db.buffers.get(notebook))?.label).toBe("Draft title updated"),
  )
  expect(screen.queryByRole("textbox", { name: "Notebook name" })).toBeNull()
})

it("reuses a Run All notebook and keeps its retained frame while Preview and Fullscreen change during the next batch", async () => {
  // Given a completed Run All with two different frames
  const source = await seedEditor()
  const server = resultServer()
  mount(server, { fullNotebook: true })
  await ready(source)
  const runAll = () =>
    act(() =>
      transfer({
        source: "editor_run",
        sourceBufferId: source,
        runAllScript: SCRIPT,
        queries: [READ_A, READ_B].map((sql) => ({ sql })),
        runBatch: { stopAfterFailure: true },
      }),
    )
  await runAll()
  const notebook = active()!
  expect(notebook).not.toBe(source)
  await waitFor(() => expect(server.queries).toEqual([READ_A]))
  await server.complete(0, [[71]])
  await waitFor(() => expect(server.queries).toEqual([READ_A, READ_B]))
  await server.complete(1, [[92]])
  await waitFor(() => expect(editor.getTabsDisabled()).toBe(false))
  await expectRows(notebook, 0, READ_A, [[71]])
  await expectRows(notebook, 1, READ_B, [[92]])
  await select(source)

  // When the same script runs again and the first request is still held
  await runAll()
  expect(active()).toBe(notebook)
  await waitFor(() => expect(server.queries).toEqual([READ_A, READ_B, READ_A]))
  await screen.findByRole("button", { name: "Stop run" })
  switchDisplay("Preview")
  switchDisplay("Fullscreen")
  expect(button("Stop run")).toBeEnabled()
  expect(editor.getTabsDisabled()).toBe(true)
  await expectRows(notebook, 1, READ_B, [[92]])
  expect(server.queries).toEqual([READ_A, READ_B, READ_A])
  await server.complete(2, [[710]])
  await waitFor(() =>
    expect(server.queries).toEqual([READ_A, READ_B, READ_A, READ_B]),
  )
  await server.complete(3, [[920]])

  // Then the queued request owns its turn, and changes neither its owner
  // nor its final rows; display state has its own persistence.
  await waitFor(() => expect(editor.getTabsDisabled()).toBe(false))
  await expectRows(notebook, 0, READ_A, [[710]])
  await expectRows(notebook, 1, READ_B, [[920]])
  expect(
    (await view(notebook)).cells.map(
      ({ reserveResultPane }) => reserveResultPane,
    ),
  ).toEqual([true, true])
  expect(await db.buffers.count()).toBe(2)
  const stored = await view(notebook)
  expect
    .soft(stored)
    .toMatchObject({ notebookMode: "preview", fullscreen: true })
  expect(server.queries).toEqual([READ_A, READ_B, READ_A, READ_B])
})

const sharedUrl = (script: string) =>
  history.replaceState(
    null,
    "",
    `/?query=${encodeURIComponent(script)}&executeQuery=true`,
  )

it("keeps shared reads independent across a display switch, even when the earlier read fails", async () => {
  // Given an executable shared link and a server holding its responses
  await seedEditor(SCRIPT)
  sharedUrl(SCRIPT)
  const server = resultServer()
  server.answerValidations()
  mount(server, { fullNotebook: true, shared: true })
  await waitFor(() =>
    expect([...server.queries].sort()).toEqual([READ_A, READ_B]),
  )
  const notebook = active()!
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

  // When the later read returns first and the user switches display modes
  await server.complete(server.queries.indexOf(READ_B), [[929]])
  await expectRows(notebook, 1, READ_B, [[929]])
  switchDisplay("Preview")
  expect(button("Stop run")).toBeEnabled()
  await server.complete(
    server.queries.indexOf(READ_A),
    [],
    "Fixture read failed",
  )

  // Then the outcome of one cell cannot replace the other's frame or status.
  await waitFor(() => expect(editor.getTabsDisabled()).toBe(false))
  expect((await snapshot(notebook, 0))?.results).toMatchObject([
    { query: READ_A, type: "error", error: "Fixture read failed" },
  ])
  await expectRows(notebook, 1, READ_B, [[929]])
  expect([...server.queries].sort()).toEqual([READ_A, READ_B])
})

it("keeps a shared write behind confirmation and its following read behind the write in Preview", async () => {
  // Given an executable shared link containing one sandbox write and one read
  const script = `${WRITE};\n${READ_B}`
  await seedEditor(script)
  sharedUrl(script)
  const server = resultServer()
  mount(server, { fullNotebook: true, shared: true })
  await waitFor(() => expect(server.validations).toContain(READ_B))

  // When Preview is selected while validation is pending
  switchDisplay("Preview")
  act(() => server.answerValidations())
  const dialog = await screen.findByRole("dialog", {
    name: "Run shared queries?",
  })
  expect(dialog).toHaveTextContent("a write statement")
  expect(server.queries).toEqual([])
  fireEvent.click(within(dialog).getByRole("button", { name: "Run queries" }))
  await waitFor(() => expect(server.queries).toEqual([WRITE]))
  await server.complete(0)
  await waitFor(() => expect(server.queries).toEqual([WRITE, READ_B]))
  await server.complete(1, [[924]])

  // Then confirmation was still required, and both outcomes attach to the
  // original cells, independent of whether the result panes are in Edit.
  await waitFor(() => expect(editor.getTabsDisabled()).toBe(false))
  const notebook = active()!
  expect((await snapshot(notebook, 0))?.results).toMatchObject([
    { query: WRITE, type: "ddl" },
  ])
  await expectRows(notebook, 1, READ_B, [[924]])
  expect(server.queries).toEqual([WRITE, READ_B])
})

it("imports Preview but not Fullscreen, runs marked reads once on live open, and copies reserved panes into Edit", async () => {
  // Given an exported notebook whose last visible frames need regeneration
  const source = await seedEditor()
  const server = resultServer()
  server.answerValidations()
  mount(server, { fullNotebook: true })
  await ready(source)
  const raw = {
    label: "Imported",
    value: "",
    position: 1,
    notebookViewState: {
      notebookMode: "preview",
      fullscreen: true,
      cells: [READ_A, READ_B, WRITE].map((value, position) => ({
        id: `import${position}`,
        position,
        value,
        reserveResultPane: true,
        lastRunStatus: "success",
      })),
    },
  }
  expect(validateBufferSchema([raw])).toBe(true)
  const imported = sanitizeBuffer(raw)
  const id = await db.buffers.add(imported)
  await act(() =>
    requestImportedNotebookRuns([{ ...imported, id }], {
      candidatesOf: () => cellsShowingResults(raw.notebookViewState.cells),
      validateFor: (variables) =>
        createValidateWithGlobals(server.quest, () => variables),
      run: editor.runImportedNotebookCells,
    }),
  )
  expect(server.queries).toEqual([])

  // When first opened, both read-only cells start before either returns
  await select(id)
  await waitFor(() =>
    expect([...server.queries].sort()).toEqual([READ_A, READ_B]),
  )
  await server.complete(server.queries.indexOf(READ_A), [[715]])
  await server.complete(server.queries.indexOf(READ_B), [[925]])
  await expectRows(id, 0, READ_A, [[715]])
  await expectRows(id, 1, READ_B, [[925]])
  const importedView = await view(id)
  expect.soft(importedView).toHaveProperty("notebookMode", "preview")
  expect(importedView).not.toHaveProperty("fullscreen", true)
  expect(await snapshot(id, 2)).toBeUndefined()
  await screen.findByRole("button", { name: "Duplicate notebook" })
  expect.soft(button("Edit")).toBeEnabled()

  // Then copying does not carry presentation state, but carries reserved
  // panes and remapped snapshots. Returning to the original starts no run.
  fireEvent.click(button("Duplicate notebook")!)
  await waitFor(() => expect(active()).not.toBe(id))
  const copyId = active()!
  const copied = await view(copyId)
  expect(copied).not.toHaveProperty("notebookMode", "preview")
  expect(copied).not.toHaveProperty("fullscreen", true)
  expect(
    copied.cells.map(({ reserveResultPane }) => reserveResultPane),
  ).toEqual([true, true, true])
  expect(copied.cells[0].id).not.toBe(importedView.cells[0].id)
  await expectRows(copyId, 0, READ_A, [[715]])
  await expectRows(copyId, 1, READ_B, [[925]])
  await screen.findByRole("button", { name: "Rename notebook" })
  expect.soft(button("Preview") !== null, "Duplicate opens in Edit").toBe(true)
  await select(id)
  await expectRows(id, 0, READ_A, [[715]])
  expect([...server.queries].sort()).toEqual([READ_A, READ_B])

  // Previewing that notebook from closed tabs is a temporary tab, not its
  // saved presentation. It must not register a live controller or overwrite
  // the imported mode while reading the notebook's result.
  await act(() => editor.archiveBuffer(id))
  await waitFor(() =>
    expect(editor.buffers.find((tab) => tab.id === id)?.archived).toBe(true),
  )
  const beforeClosedPreview = await view(id)
  await act(() => editor.previewBuffer(id))
  await ready(id)
  await screen.findByRole("button", { name: "Duplicate notebook" })
  expect(editor.getActiveBuffer()).toMatchObject({
    archived: true,
    isTemporary: true,
  })
  expect(getController(id)).toBeUndefined()
  expect(button("Edit")).not.toBeInTheDocument()
  expect(button("Fullscreen")).not.toBeInTheDocument()
  expect(await view(id)).toEqual(beforeClosedPreview)
  await expectRows(id, 0, READ_A, [[715]])
  expect([...server.queries].sort()).toEqual([READ_A, READ_B])
})

it("keeps a personal copy when the user enters Edit on an example", async () => {
  // Given a dashboard linked to a configured example, opened in Preview.
  const source = await seedEditor()
  const example = {
    id: "example",
    title: "Example",
    path: "assets/example.json",
  }
  const notebook = await db.buffers.add(
    makeBuffer({
      label: example.title,
      position: 1,
      templateId: example.id,
      notebookViewState: {
        notebookMode: "preview",
        cells: [{ id: "c1", position: 0, value: READ_A }],
      },
    }),
  )
  mount(resultServer(), { examples: [example] })
  await ready(source)
  await select(notebook)
  expect((await db.buffers.get(notebook))?.templateId).toBe(example.id)

  // When the user enters Edit and returns to Preview before either write lands.
  const edit = await screen.findByRole("button", { name: "Edit" })
  let unblock!: () => void
  const blocked = new Promise<void>((resolve) => (unblock = resolve))
  void enqueueBufferTask(notebook, () => blocked)
  try {
    fireEvent.click(edit)
    fireEvent.click(screen.getByRole("button", { name: "Preview" }))
  } finally {
    unblock()
  }

  // Then even that brief visit to Edit keeps a personal copy on close.
  await act(() => editor.closeBuffer(notebook))
  const stored = await db.buffers.get(notebook)
  expect(stored?.archived).toBe(true)
  expect(stored?.templateId).toBeUndefined()
  expect(stored?.notebookViewState).toMatchObject({
    notebookMode: "preview",
    cells: [{ id: "c1", value: READ_A }],
  })
})

it("does not detach a monitoring copy or mark it customized when changing its presentation", async () => {
  // Given the stored identity of an unedited monitoring copy
  const source = await seedEditor()
  const notebook = await db.buffers.add(
    makeBuffer({
      label: "demo_batch · monitoring",
      position: 1,
      templateId: "monitoring:table:v1",
      monitoring: { target: { kind: "table", name: "demo_batch" } },
      notebookViewState: { cells: [{ id: "c1", position: 0, value: READ_A }] },
    }),
  )
  const server = resultServer()
  mount(server)
  await ready(source)
  await select(notebook)
  await screen.findByRole("button", { name: "Rename notebook" })
  const original = await view(notebook)

  // When changing Preview and Fullscreen without touching the document
  const preview = switchDisplay("Preview")
  const fullscreen = switchDisplay("Fullscreen")
  if (preview && fullscreen) {
    await waitFor(async () =>
      expect(await view(notebook)).toMatchObject({
        notebookMode: "preview",
        fullscreen: true,
      }),
    )
  }

  // Then the template still belongs to the same table, and its SQL/layout
  // have not become user customizations.
  expect(await db.buffers.get(notebook)).toMatchObject({
    templateId: "monitoring:table:v1",
    monitoring: { target: { kind: "table", name: "demo_batch" } },
  })
  const presented = await view(notebook)
  expect(presented.cells.map(({ id, value }) => ({ id, value }))).toEqual(
    original.cells.map(({ id, value }) => ({ id, value })),
  )
  expect(presented.settings?.layout).toEqual(original.settings?.layout)
  expect
    .soft(presented)
    .toMatchObject({ notebookMode: "preview", fullscreen: true })
  expect(server.queries).toEqual([])
})
