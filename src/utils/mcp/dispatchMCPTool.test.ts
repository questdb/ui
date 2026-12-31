import "../../test/stubBrowserGlobals"
import { textOf } from "./types"
import { READ_DETAILS_WITHHELD } from "../tools/agentReadPolicy"
import type { Permissions } from "../tools/permissions"
import { TOOL_DEADLINE_REASON } from "../tools/toolStatus"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { dispatchMCPTool, type DispatchContext } from "./dispatchMCPTool"
import { createNotebookFreshness } from "../notebooks/notebookFreshness"
import { db } from "../../store/db"
import { EXPECTED_MCP_VERSION } from "./protocolVersion"
import type { ToolCallMessage } from "./types"
import type { ModelToolsClient } from "../ai/aiAssistant"
import { AIOperationStatus } from "../../providers/AIStatusProvider"
import type { MetaToolContext } from "./metaResolvers"
import type { UserActionDigest } from "../../providers/AIConversationProvider/types"
import {
  __resetNotebookAIBridgeForTests,
  emitUserAction,
  getBufferActionSeq,
  registerWorkspace,
  unregisterWorkspace,
} from "../notebooks/notebookAIBridge"

const emptyDigest = (): UserActionDigest => ({
  added: new Set(),
  deleted: new Set(),
  edited: new Set(),
  ran: new Map(),
  tabChanges: [],
})

const minimalMetaCtx = (): MetaToolContext => ({
  getActiveBufferId: () => 1,
  getWorkspace: () => ({
    tabs: [{ buffer_id: 1, label: "n1", kind: "notebook", archived: false }],
    active: { buffer_id: 1, label: "n1", kind: "notebook" },
  }),
  getDigest: () => emptyDigest(),
})

const minimalWorkspace = () => ({
  createNotebook: () =>
    Promise.resolve({ bufferId: 1, label: "n1", activated: true }),
  duplicateNotebook: () =>
    Promise.resolve({ bufferId: 2, label: "n1 (copy)", activated: true }),
  archiveTab: () => Promise.resolve(),
  restoreTab: () => Promise.resolve(),
  activateTab: () => Promise.resolve(),
  renameTab: () => Promise.resolve(),
  deleteTab: () => Promise.resolve(),
  activateNotebook: () => Promise.resolve(true),
  getBufferMeta: () => ({
    kind: "active" as const,
    label: "n1",
    notebookViewState: {
      cells: [],
      settings: { layoutMode: "list" as const },
    },
  }),
})

const makeCall = (
  name: string,
  args: Record<string, unknown> = {},
): ToolCallMessage => ({
  v: EXPECTED_MCP_VERSION,
  type: "tool_call",
  requestId: "r-" + name,
  name,
  arguments: args,
  deadlineMs: 15_000,
})

// `dispatchTool` is the cross-cutting AI dispatch we want to spy on without
// faking the full ModelToolsClient. We mock the module to capture the call.
vi.mock("../tools/dispatch", async () => {
  const actual =
    await vi.importActual<typeof import("../tools/dispatch")>(
      "../tools/dispatch",
    )
  return {
    ...actual,
    dispatchTool: vi.fn(
      (
        name: string,
        _args: unknown,
      ): Promise<{ content: string; is_error?: boolean }> =>
        Promise.resolve({
          content: JSON.stringify({ ok: true, name }),
          is_error: false,
        }),
    ),
  }
})

import { dispatchTool as mockedDispatchTool } from "../tools/dispatch"

type Freshness = "unfetched" | "fresh" | "stale"

const ALL_GRANTED: Permissions = {
  grantSchemaAccess: true,
  read: true,
  write: true,
}

// Sets up the gate for buffer 1: "unfetched" records nothing; "fresh" records a
// read at the current seq; "stale" records a read and then bumps buffer 1's seq
// via a user edit so the recorded read no longer matches.
const ctx = (
  freshness: Freshness = "fresh",
  meta: MetaToolContext = minimalMetaCtx(),
): DispatchContext => {
  const gate = createNotebookFreshness()
  if (freshness === "fresh" || freshness === "stale") {
    gate.recordRead(1, getBufferActionSeq(1))
  }
  if (freshness === "stale") {
    emitUserAction({ kind: "user_added_cell", bufferId: 1, cellId: "u1" })
  }
  return {
    modelToolsClient: {} as unknown as ModelToolsClient,
    freshness: gate,
    metaToolContext: meta,
    permissions: { get: () => ALL_GRANTED, consumeDirty: () => false },
    validateSql: () =>
      Promise.resolve({ query: "", columns: [], timestamp: 0 }),
  }
}

beforeEach(async () => {
  __resetNotebookAIBridgeForTests()
  vi.mocked(mockedDispatchTool).mockClear()
  registerWorkspace(minimalWorkspace())
  await db.buffers.clear()
  await db.buffers.put({
    id: 1,
    label: "n1",
    value: "",
    position: 0,
    notebookViewState: { cells: [], settings: { layoutMode: "list" } },
  })
})

afterEach(() => {
  __resetNotebookAIBridgeForTests()
  unregisterWorkspace()
})

describe("dispatchMCPTool — envelope shape", () => {
  it.each([
    {
      read: true,
      variable: { name: "lookback", kind: "expression" as const, value: "7" },
    },
    {
      read: false,
      variable: {
        name: "lookback",
        kind: "expression" as const,
        value: "7",
        valueAuthored: true as const,
      },
    },
  ])(
    "includes an available variable expression in workspace context (read=$read)",
    async ({ read, variable }) => {
      // Given a saved notebook with a starting expression and no results
      await db.buffers.update(1, {
        notebookViewState: { cells: [], settings: { variables: [variable] } },
      })
      const context = ctx()
      context.permissions.get = () => ({
        grantSchemaAccess: true,
        read,
        write: false,
      })
      // When the MCP workspace tool reads the active notebook
      const out = await dispatchMCPTool(
        makeCall("get_workspace_state"),
        context,
      )
      // Then the permitted expression appears in the context
      const summary = textOf(out.content[0])
      if (read)
        expect(summary).toContain('current_variable_values: {"lookback":"7"}')
      else expect(summary).toContain('lookback: "7"')
    },
  )

  it("says in the workspace state when a Read grant starts", async () => {
    // Given a turn without Read, with a notebook in the active tab
    const held = { grantSchemaAccess: true, read: false, write: false }
    const stateWith = async (nextTurn: Permissions["nextTurn"]) => {
      const context = ctx()
      context.permissions.get = () => ({ ...held, nextTurn })
      const out = await dispatchMCPTool(
        makeCall("get_workspace_state"),
        context,
      )
      return textOf(out.content[0])
    }
    const withheld =
      "Read permission is required to see query results and result-dependent details."
    const granted =
      "The 'read' permission is granted, but it starts with the user's next message."

    // When it is read before and after the user grants Read
    const before = await stateWith(held)
    const after = await stateWith({ ...held, read: true })

    // Then only the later one says that the grant starts with the next message
    expect(before).toContain(withheld)
    expect(before).not.toContain(granted)
    expect(after).toContain(`${withheld} ${granted}`)
  })

  it("wraps dispatchTool output in the wire ToolResultPayload shape", async () => {
    vi.mocked(mockedDispatchTool).mockResolvedValueOnce({
      content: '{"x":1}',
      is_error: false,
    })
    const out = await dispatchMCPTool(makeCall("list_cells"), ctx("fresh"))
    expect(out.content).toHaveLength(1)
    expect(out.content[0].type).toBe("text")
    // Tool body always comes first; the since_last_check suffix is appended.
    expect(textOf(out.content[0])).toMatch(/^\{"x":1\}/)
    expect(out.isError).toBe(false)
  })

  it("carries a picture after the text, and the since_last_check block after both", async () => {
    // Given a tool that returns a picture (get_cell_image)
    vi.mocked(mockedDispatchTool).mockResolvedValueOnce({
      content: '{"picture":true}',
      images: [{ data: "iVBORw0KGgo=", mimeType: "image/png" }],
    })

    // When
    const out = await dispatchMCPTool(
      makeCall("get_cell_image", { buffer_id: 1, cell_id: "c" }),
      ctx("fresh"),
    )

    // Then the text comes first, then the picture
    expect(textOf(out.content[0])).toMatch(/^\{"picture":true\}/)
    expect(out.content[1]).toEqual({
      type: "image",
      data: "iVBORw0KGgo=",
      mimeType: "image/png",
    })
    expect(out.content.slice(2).every((c) => c.type === "text")).toBe(true)
  })

  it("propagates is_error=true from dispatchTool", async () => {
    vi.mocked(mockedDispatchTool).mockResolvedValueOnce({
      content: "boom",
      is_error: true,
    })
    const out = await dispatchMCPTool(makeCall("list_cells"), ctx("fresh"))
    expect(out.isError).toBe(true)
    // Tool body still leads the payload; the suffix follows.
    expect(textOf(out.content[0])).toMatch(/^boom/)
  })
})

it.each(["get_workspace_state", "get_recent_user_actions"])(
  "says that %s timed out when its deadline ended it",
  async (name) => {
    // Given a read during which the call's deadline passes
    const aborter = new AbortController()
    const setStatus = vi.fn()
    const read = () => {
      aborter.abort(TOOL_DEADLINE_REASON)
      return null
    }

    // When
    await dispatchMCPTool(makeCall(name), {
      ...ctx("fresh", {
        getActiveBufferId: () => null,
        getWorkspace: read,
        getDigest: read,
      }),
      signal: aborter.signal,
      setStatus,
    })

    // Then
    expect(setStatus).toHaveBeenLastCalledWith(
      AIOperationStatus.InspectingNotebook,
      expect.objectContaining({ failed: "Timed out." }),
    )
  },
)

it.each(
  ["get_workspace_state", "get_recent_user_actions"].flatMap((name) => [
    { name, ending: "completes", outcome: { ended: true } },
    {
      name,
      ending: "fails",
      outcome: { failed: "Notebook inspection failed." },
    },
    {
      name,
      ending: "is cancelled",
      outcome: { cancelled: "Notebook inspection cancelled." },
    },
  ]),
)(
  "ends the step of $name with its outcome when it $ending",
  async ({ name, ending, outcome }) => {
    // Given a read that ends this way
    const aborter = new AbortController()
    const setStatus = vi.fn<
      Parameters<NonNullable<DispatchContext["setStatus"]>>,
      void
    >()
    const error = new Error("Workspace unavailable")
    const read = () => {
      if (ending === "fails") throw error
      if (ending === "is cancelled") aborter.abort()
      return null
    }

    // When
    const result = dispatchMCPTool(makeCall(name), {
      ...ctx("fresh", {
        getActiveBufferId: () => null,
        getWorkspace: read,
        getDigest: read,
      }),
      signal: aborter.signal,
      setStatus,
    })
    if (ending === "fails") await expect(result).rejects.toBe(error)
    else await result

    // Then the step that started is the one that ends
    const callId = setStatus.mock.calls[0][1]?.callId
    expect(callId).toBeTypeOf("string")
    expect(setStatus.mock.calls).toEqual([
      [AIOperationStatus.InspectingNotebook, { callId }],
      [AIOperationStatus.InspectingNotebook, { callId, ...outcome }],
    ])
  },
)

it("withholds a workspace read when the user turns Read off while it runs", async () => {
  // Given a read during which the user turns Read off
  let live = ALL_GRANTED
  const context = ctx("fresh", {
    ...minimalMetaCtx(),
    getWorkspace: () => {
      live = { ...ALL_GRANTED, read: false }
      return minimalMetaCtx().getWorkspace()
    },
  })
  context.permissions.get = () => live

  // When
  const result = await dispatchMCPTool(makeCall("get_workspace_state"), context)

  // Then nothing of it goes to the agent
  expect(result.isError).toBe(true)
  expect(textOf(result.content[0])).toContain(READ_DETAILS_WITHHELD)
  expect(JSON.stringify(result)).not.toContain("n1")
})

describe("notebook telemetry before response decoration", () => {
  it("extracts the created ID before adding permission notices and the workspace digest", async () => {
    vi.mocked(mockedDispatchTool).mockResolvedValueOnce({
      content: JSON.stringify({ bufferId: 23, label: "private name" }),
    })
    const context = ctx()
    context.permissions.consumeDirty = () => true
    const onNotebookTelemetry = vi.fn()
    const response = await dispatchMCPTool(
      makeCall("create_notebook", { label: "private name" }),
      { ...context, onNotebookTelemetry },
    )
    expect(onNotebookTelemetry).toHaveBeenCalledWith({ notebookId: 23 })
    expect(textOf(response.content[0])).toContain("Permissions updated")
    expect(textOf(response.content[0])).toContain("since_last_check")
  })
  it("keeps the notebook target but not the unresolved cell when denied", async () => {
    const onNotebookTelemetry = vi.fn()
    await dispatchMCPTool(
      makeCall("update_cell", { buffer_id: 99, cell_id: "c" }),
      { ...ctx("unfetched"), onNotebookTelemetry },
    )
    expect(onNotebookTelemetry).toHaveBeenCalledWith({ notebookId: 99 })
  })
})
