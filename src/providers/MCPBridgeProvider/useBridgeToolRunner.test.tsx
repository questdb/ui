// @vitest-environment jsdom
import React from "react"
import { act, waitFor } from "@testing-library/react"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { findHook, renderComponent } from "../../test/component"
import rootReducer from "../../store/reducers"
import { db } from "../../store/db"
import { bufferStore, makeBuffer, type Buffer } from "../../store/buffers"
import { NotebookWorkspaceBridge } from "../../scenes/Editor/Notebook/NotebookWorkspaceBridge"
import { createModelToolsClient } from "../../utils/ai/aiAssistant"
import { dispatchTool } from "../../utils/tools/dispatch"
import { dispatchMCPTool } from "../../utils/mcp/dispatchMCPTool"
import type { MetaToolContext } from "../../utils/mcp/metaResolvers"
import { createNotebookFreshness } from "../../utils/notebooks/notebookFreshness"
import type { Permissions } from "../../utils/tools/permissions"
import type { Client } from "../../utils/questdb/client"
import {
  EditorProvider,
  useEditor,
  type EditorContext,
} from "../EditorProvider"
import { useBridgeToolRunner } from "./useBridgeToolRunner"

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

// The latest render's editor and MCP meta tool context, the one
// MCPBridgeProvider hands to every tool call.
let editor: EditorContext
let meta: MetaToolContext
const noDigest = () => null
const Probe = () => {
  editor = useEditor()
  meta = useBridgeToolRunner(noDigest, noDigest).metaToolContext
  return <div data-hook="editor-ready" />
}

const renderBridge = () =>
  renderComponent(
    <Provider store={createStore(rootReducer)}>
      <EditorProvider>
        <NotebookWorkspaceBridge />
        <Probe />
      </EditorProvider>
    </Provider>,
  )

const seed = async (rows: Array<Partial<Buffer>>) => {
  await db.buffers.clear()
  const ids: number[] = []
  for (const [position, row] of rows.entries()) {
    ids.push(
      await db.buffers.add(
        makeBuffer({ label: `Tab ${position}`, position, ...row }),
      ),
    )
  }
  await bufferStore.setActiveId(ids[0])
  return ids
}

const allGranted: Permissions = {
  grantSchemaAccess: true,
  read: true,
  write: true,
}
const dqlValidator = () =>
  Promise.resolve({ query: "", columns: [], timestamp: 0 })

const mcp = async (name: string, args: Record<string, unknown>) => {
  const out = await dispatchMCPTool(
    {
      v: "0.5.0",
      type: "tool_call",
      requestId: `r-${name}`,
      name,
      arguments: args,
      deadlineMs: 15_000,
    },
    {
      modelToolsClient: createModelToolsClient({} as Client),
      freshness: createNotebookFreshness(),
      metaToolContext: meta,
      permissions: { get: () => allGranted, consumeDirty: () => false },
      validateSql: dqlValidator,
    },
  )
  return out.content.map((part) => part.text).join("\n")
}

// Every way the stored row of the tab on screen is renamed. None activates
// the tab again, so the editor's activeBuffer keeps the old name.
const RENAMES: Array<{
  by: string
  rename: (bufferId: number, label: string) => Promise<unknown>
}> = [
  {
    by: "the agent's rename_tab over MCP",
    rename: (bufferId, label) =>
      mcp("rename_tab", { buffer_id: bufferId, label }),
  },
  {
    by: "the agent's rename_tab in the AI chat",
    rename: (bufferId, label) =>
      dispatchTool(
        "rename_tab",
        { buffer_id: bufferId, label },
        createModelToolsClient({} as Client),
        () => undefined,
        allGranted,
        dqlValidator,
      ),
  },
  {
    by: "the user's rename in the tab bar or the notebook toolbar",
    rename: (bufferId, label) => editor.updateBuffer(bufferId, { label }),
  },
  {
    by: "a rename in another console window",
    rename: (bufferId, label) => bufferStore.update(bufferId, { label }),
  },
]

type Kind = "sql" | "notebook"
// Every MCP result that names the tab on screen, by the line naming it.
const SURFACES: Array<{
  surface: string
  read: (bufferId: number) => Promise<string>
  line: (bufferId: number, label: string, kind: Kind) => string
}> = [
  {
    surface: "get_workspace_state",
    read: () => mcp("get_workspace_state", {}),
    line: (bufferId, label, kind) =>
      `  active: { buffer_id: ${bufferId}, label: "${label}", kind: ${kind} }`,
  },
  {
    surface: "<since_last_check> of the next tool call",
    read: (bufferId) => mcp("activate_tab", { buffer_id: bufferId }),
    line: (bufferId, label, kind) =>
      `  active_buffer: { id: ${bufferId}, label: "${label}", kind: ${kind} }`,
  },
]

beforeEach(async () => {
  await db.open()
  if (!(await bufferStore.getActiveId())) {
    await db.editor_settings.add({ key: "activeBufferId", value: 0 })
  }
})

describe("useBridgeToolRunner: the tab on screen after a rename", () => {
  it.each(RENAMES)(
    "names the tab by its new label after $by",
    async ({ rename }) => {
      // Given a SQL tab and a notebook, each in turn on screen
      const [sql, notebook] = await seed([
        { label: "Alpha", value: "select 1" },
        { label: "Beta", notebookViewState: { cells: [] } },
      ])
      renderBridge()
      await findHook("editor-ready")
      const tabs: Array<[number, Kind]> = [
        [sql, "sql"],
        [notebook, "notebook"],
      ]
      for (const [bufferId, kind] of tabs) {
        await act(() =>
          editor.setActiveBuffer(
            editor.buffers.find((b) => b.id === bufferId) as Buffer,
          ),
        )
        const label = `Renamed ${kind}`

        // When it is renamed
        await act(async () => {
          await rename(bufferId, label)
        })
        await waitFor(() =>
          expect(editor.buffers.find((b) => b.id === bufferId)?.label).toBe(
            label,
          ),
        )

        // Then every MCP result names it by its new label, as the tab list
        // does
        for (const { surface, read, line } of SURFACES) {
          const text = await read(bufferId)
          expect(text.split("\n"), surface).toContain(
            line(bufferId, label, kind),
          )
        }
        const state = await mcp("get_workspace_state", {})
        expect(state.split("\n")).toContain(
          `    - { buffer_id: ${bufferId}, label: "${label}", kind: ${kind} }`,
        )
        // A notebook on screen comes with its content, under the new label
        expect(
          state.includes(
            `<notebook_context>\n  buffer_id: ${bufferId}\n  label: "${label}"`,
          ),
        ).toBe(kind === "notebook")
      }
    },
  )
})
