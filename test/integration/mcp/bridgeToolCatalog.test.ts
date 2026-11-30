import "../../../src/test/stubBrowserGlobals"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  dispatchMCPTool,
  type DispatchContext,
} from "../../../src/utils/mcp/dispatchMCPTool"
import { createNotebookFreshness } from "../../../src/utils/notebooks/notebookFreshness"
import { db } from "../../../src/store/db"
import { EXPECTED_MCP_VERSION } from "../../../src/utils/mcp/protocolVersion"
import { createModelToolsClient } from "../../../src/utils/ai/aiAssistant"
import type { Client } from "../../../src/utils/questdb/client"
import type { Permissions } from "../../../src/utils/tools/permissions"
import type { ToolCallMessage } from "../../../src/utils/mcp/types"
import {
  NOTEBOOK_TOOL_ERROR_CODES,
  NotebookToolError,
  type NotebookToolErrorCode,
} from "../../../src/utils/notebooks/notebookToolError"
import { notebookErrorHint } from "../../../src/utils/notebooks/notebookToolMessages"
import { mcpToolCallEvent } from "../../../src/modules/ConsoleEventTracker/mcpToolEvents"
import {
  ALL_DEFINITIONS,
  RETIRED_MCP_TOOL_REPLACEMENTS,
  aiTools,
  mcpTools,
} from "../../../src/utils/tools/tools"
import {
  __resetNotebookAIBridgeForTests,
  getBufferActionSeq,
  registerWorkspace,
  unregisterWorkspace,
} from "../../../src/utils/notebooks/notebookAIBridge"

// The tools @questdb/mcp-server-questdb@0.5.0 lists in tools/list: the entries
// of its bundled dist/consts/shared-definitions.json whose surfaces include
// "mcp". The bridge forwards a call to any of them to this console.
const BRIDGE_0_5_0_TOOL_NAMES = [
  "get_tables",
  "get_table_schema",
  "get_table_details",
  "validate_query",
  "get_questdb_toc",
  "get_questdb_documentation",
  "create_notebook",
  "activate_notebook",
  "duplicate_notebook",
  "delete_notebook",
  "list_cells",
  "get_cell",
  "get_notebook_state",
  "add_cell",
  "update_cell",
  "delete_cell",
  "move_cell_up",
  "move_cell_down",
  "duplicate_cell",
  "run_cell",
  "set_layout_mode",
  "set_cell_layout",
  "set_cell_dimensions",
  "set_cell_mode",
  "set_cell_chart_config",
  "set_cell_highlight_config",
  "set_cell_autorefresh",
  "set_notebook_autorefresh",
  "set_cell_name",
  "apply_notebook_state",
  "set_cell_maximized",
  "run_query",
  "get_workspace_state",
  "get_recent_user_actions",
]

// dispatchTool attaches notebookErrorHint(error_code) to every
// NotebookToolError, for the console agent and for MCP calls alike, so a hint
// may tell the agent to call a tool only if both of them offer it.
const TOOLS_OF_EVERY_HINT_SURFACE = aiTools
  .map((tool) => tool.name)
  .filter((name) => BRIDGE_0_5_0_TOOL_NAMES.includes(name))

const KNOWN_TOOL_NAMES = [
  ...new Set([
    ...ALL_DEFINITIONS.map((tool) => tool.name),
    ...BRIDGE_0_5_0_TOOL_NAMES,
  ]),
]

// The tools a hint names that one of its surfaces lacks, unless the hint names
// the tool as one to call only "if you have it".
const toolsNamedThatASurfaceLacks = (hint: string): string[] =>
  KNOWN_TOOL_NAMES.filter(
    (tool) =>
      !TOOLS_OF_EVERY_HINT_SURFACE.includes(tool) &&
      new RegExp(`\\b${tool}\\b(?! if you have it)`).test(hint),
  )

const NOTEBOOK_ID = 1
const SQL_TAB_ID = 2

const PERMISSION_LEVELS: Array<[string, Permissions]> = [
  ["none", { grantSchemaAccess: false, read: false, write: false }],
  ["schema", { grantSchemaAccess: true, read: false, write: false }],
  ["read", { grantSchemaAccess: true, read: true, write: false }],
  ["write", { grantSchemaAccess: true, read: true, write: true }],
]
const ALL_GRANTED = PERMISSION_LEVELS[3][1]

const makeWorkspace = () => ({
  createNotebook: vi.fn(() =>
    Promise.resolve({ bufferId: 3, label: "Notebook" }),
  ),
  duplicateNotebook: vi.fn(() =>
    Promise.resolve({ bufferId: 3, label: "n1 (copy)" }),
  ),
  archiveTab: vi.fn(() => Promise.resolve()),
  restoreTab: vi.fn(() => Promise.resolve()),
  activateTab: vi.fn(() => Promise.resolve()),
  renameTab: vi.fn(() => Promise.resolve()),
  deleteTab: vi.fn(() => Promise.resolve()),
  activateNotebook: vi.fn(() => Promise.resolve(true)),
  listNotebookBuffers: () => [],
})

let workspace: ReturnType<typeof makeWorkspace>

// A bridge frame stamped with the bridge's version.
const bridgeCall = (
  name: string,
  args: Record<string, unknown>,
): ToolCallMessage => ({
  v: "0.5.0",
  type: "tool_call",
  requestId: "r-" + name,
  name,
  arguments: args,
  deadlineMs: 15_000,
})

// The network client is the boundary: every QuestDB request fails, so a tool
// that reaches it reports an execution error instead of reaching the server.
const ctx = (permissions: Permissions): DispatchContext => {
  const freshness = createNotebookFreshness()
  freshness.recordRead(NOTEBOOK_ID, getBufferActionSeq(NOTEBOOK_ID))
  return {
    modelToolsClient: createModelToolsClient({} as unknown as Client),
    freshness,
    metaToolContext: {
      getActiveBufferId: () => null,
      getWorkspace: () => null,
      getDigest: () => null,
    },
    permissions: { get: () => permissions, consumeDirty: () => false },
    validateSql: () =>
      Promise.resolve({ query: "", columns: [], timestamp: -1 }),
  }
}

beforeEach(async () => {
  __resetNotebookAIBridgeForTests()
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.reject(new Error("network disabled in tests"))),
  )
  workspace = makeWorkspace()
  registerWorkspace(workspace)
  await db.buffers.clear()
  await db.buffers.bulkPut([
    {
      id: NOTEBOOK_ID,
      label: "n1",
      value: "",
      position: 0,
      notebookViewState: {
        cells: [{ id: "c1", position: 0, value: "SELECT 1" }],
        settings: { layoutMode: "list" },
      },
    },
    { id: SQL_TAB_ID, label: "Query 1", value: "SELECT 1", position: 1 },
  ])
})

afterEach(() => {
  unregisterWorkspace()
  __resetNotebookAIBridgeForTests()
  vi.unstubAllGlobals()
})

describe("MCP bridge 0.5.0 tool catalog", () => {
  it("is the catalog of the bridge version this console expects", () => {
    // Given the recorded catalog of bridge 0.5.0
    // When the console's expected bridge version is read
    // Then it is still 0.5.0: refresh BRIDGE_0_5_0_TOOL_NAMES from the new
    // bridge's tarball when EXPECTED_MCP_VERSION moves
    expect(EXPECTED_MCP_VERSION).toBe("0.5.0")
  })

  it.each(BRIDGE_0_5_0_TOOL_NAMES)(
    "%s forwarded by the bridge reaches a console handler",
    async (name) => {
      // Given a bridge 0.5.0 call to a tool it advertises
      const call = bridgeCall(name, { buffer_id: NOTEBOOK_ID })

      // When the console dispatches it with every permission granted
      const result = await dispatchMCPTool(call, ctx(ALL_GRANTED))

      // Then a handler answers it: the console knows the tool
      expect(result.content[0].text).not.toMatch(/^Unknown tool:/)
    },
  )

  it.each(BRIDGE_0_5_0_TOOL_NAMES)(
    "%s forwarded by the bridge is logged as a known tool call",
    (name) => {
      // Given a bridge 0.5.0 call to a tool it advertises
      // When the console maps the call to its analytics event
      const event = mcpToolCallEvent(name)

      // Then it is the event of the registered tool that answers the call, so
      // its outcome and duration are logged instead of an unknown tool
      expect(event).toBe(
        `mcp.${RETIRED_MCP_TOOL_REPLACEMENTS.get(name) ?? name}`,
      )
    },
  )

  it("keeps a retired tool only while the bridge still lists it", () => {
    // Given the tools this console retired for a replacement
    const retired = [...RETIRED_MCP_TOOL_REPLACEMENTS]

    // When each is checked against the bridge catalog and the registry
    const stale = retired.filter(
      ([name, replacement]) =>
        !BRIDGE_0_5_0_TOOL_NAMES.includes(name) ||
        !mcpTools.some((tool) => tool.name === replacement),
    )

    // Then every retired tool is still offered by the bridge and maps to a
    // tool the console registers
    expect(stale).toEqual([])
  })
})

// The hints that still name restore_tab, delete_tab or get_workspace_state as
// if every agent had them.
const HINTS_NAMING_A_MISSING_TOOL: NotebookToolErrorCode[] = [
  "deleted",
  "archived",
  "tab_limit",
]

const expectHintToNameOnlySharedTools = (code: NotebookToolErrorCode) => {
  // Given the hint the console agent and a bridge 0.5.0 client both receive
  const hint = notebookErrorHint(code)

  // When the tools it names are checked against both tool lists
  const lacking = toolsNamedThatASurfaceLacks(hint)

  // Then every tool it names is offered by both, or named as one to call only
  // if the agent has it
  expect(lacking).toEqual([])
}

describe("NotebookToolError hints for the console agent and bridge 0.5.0", () => {
  it.each(
    NOTEBOOK_TOOL_ERROR_CODES.filter(
      (code) => !HINTS_NAMING_A_MISSING_TOOL.includes(code),
    ),
  )(
    "the %s hint names a tool one surface lacks only as optional",
    expectHintToNameOnlySharedTools,
  )

  it.fails.each(HINTS_NAMING_A_MISSING_TOOL)(
    "the %s hint names a tool one surface lacks only as optional",
    expectHintToNameOnlySharedTools,
  )

  it.fails(
    "tells a bridge 0.5.0 client how to reopen a closed notebook without restore_tab",
    async () => {
      // Given notebook n1 is closed
      await db.buffers.update(NOTEBOOK_ID, { archived: true })
      const call = bridgeCall("add_cell", {
        buffer_id: NOTEBOOK_ID,
        sql: "SELECT 2",
      })

      // When a bridge 0.5.0 client adds a cell to it
      const result = await dispatchMCPTool(call, ctx(ALL_GRANTED))

      // Then the hint leads to reopening the tab, by restore_tab or by the user
      expect(result.isError).toBe(true)
      expect(JSON.parse(result.content[0].text)).toEqual({
        error_code: "archived",
        message: 'Notebook "n1" is archived.',
        hint: "The tab is closed. Ask the user whether to reopen it; if they agree, call restore_tab if you have it (otherwise ask them to reopen it from the Tabs panel), then retry.",
      })
    },
  )

  it.fails(
    "tells a bridge 0.5.0 client how to free a tab without delete_tab",
    async () => {
      // Given a workspace at its tab limit
      workspace.createNotebook.mockRejectedValueOnce(
        new NotebookToolError(
          "tab_limit",
          "Could not create the notebook: the tab limit (100) is reached.",
        ),
      )
      const call = bridgeCall("create_notebook", { label: "N" })

      // When a bridge 0.5.0 client creates a notebook
      const result = await dispatchMCPTool(call, ctx(ALL_GRANTED))

      // Then the hint leads to deleting closed tabs the user picks, by
      // delete_tab or by the user
      expect(result.isError).toBe(true)
      expect(JSON.parse(result.content[0].text)).toEqual({
        error_code: "tab_limit",
        message:
          "Could not create the notebook: the tab limit (100) is reached.",
        hint: "The tab limit is reached. Tell the user and offer to delete closed tabs (archived: true in <workspace>). Delete only the tabs the user explicitly agrees to remove: call delete_tab if you have it, otherwise ask them to delete those tabs from the Tabs panel. Then retry.",
      })
    },
  )
})

describe("delete_notebook from MCP bridge 0.5.0", () => {
  it.each(PERMISSION_LEVELS)(
    "closes the notebook tab into history with %s permissions",
    async (_level, permissions) => {
      // Given a bridge 0.5.0 client asking to close notebook n1
      const call = bridgeCall("delete_notebook", { buffer_id: NOTEBOOK_ID })

      // When the console dispatches the call
      const result = await dispatchMCPTool(call, ctx(permissions))

      // Then the notebook tab is archived, as bridge 0.5.0 documents
      expect(result).toEqual({
        content: [{ type: "text", text: "{}" }],
        isError: false,
      })
      expect(workspace.archiveTab).toHaveBeenCalledTimes(1)
      expect(workspace.archiveTab).toHaveBeenCalledWith(NOTEBOOK_ID)
      expect(workspace.deleteTab).not.toHaveBeenCalled()
    },
  )

  it("refuses a SQL tab, since bridge 0.5.0 closes only notebooks with it", async () => {
    // Given a bridge 0.5.0 client pointing delete_notebook at a SQL tab
    const call = bridgeCall("delete_notebook", { buffer_id: SQL_TAB_ID })

    // When the console dispatches the call
    const result = await dispatchMCPTool(call, ctx(ALL_GRANTED))

    // Then the tab stays open and the agent learns it is not a notebook
    expect(result.isError).toBe(true)
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      error_code: "not_a_notebook",
    })
    expect(workspace.archiveTab).not.toHaveBeenCalled()
  })

  it("reports the archive_tab guard when the notebook is the only open tab", async () => {
    // Given a workspace that refuses to close its only open tab
    workspace.archiveTab.mockRejectedValueOnce(
      new NotebookToolError("last_tab", "Cannot close the only open tab."),
    )
    const call = bridgeCall("delete_notebook", { buffer_id: NOTEBOOK_ID })

    // When the console dispatches the call
    const result = await dispatchMCPTool(call, ctx(ALL_GRANTED))

    // Then the agent receives the guard's error code and message
    expect(result.isError).toBe(true)
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      error_code: "last_tab",
      message: "Cannot close the only open tab.",
    })
  })
})
