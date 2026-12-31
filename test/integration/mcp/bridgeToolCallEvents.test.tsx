// @vitest-environment jsdom
import { connect, mountBridge, win } from "./support/bridgeHarness"
import { act, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { trackEvent } from "../../../src/modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../src/modules/ConsoleEventTracker/events"
import { db } from "../../../src/store/db"
import {
  __resetNotebookAIBridgeForTests,
  registerWorkspace,
} from "../../../src/utils/notebooks/notebookAIBridge"
import { signalNotebookMutation } from "../../../src/utils/notebooks/notebookFreshness"

vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const NOTEBOOK_ID = 1
const SQL_TAB_ID = 2

const makeWorkspace = () => ({
  createNotebook: vi.fn(() =>
    Promise.resolve({ bufferId: 3, label: "Notebook" }),
  ),
  duplicateNotebook: vi.fn(() =>
    Promise.resolve({ bufferId: 3, label: "n1 (copy)" }),
  ),
  archiveTab: vi.fn((_bufferId: number) => Promise.resolve()),
  restoreTab: vi.fn(() => Promise.resolve()),
  activateTab: vi.fn(() => Promise.resolve()),
  renameTab: vi.fn(() => Promise.resolve()),
  deleteTab: vi.fn(() => Promise.resolve()),
  activateNotebook: vi.fn(() => Promise.resolve(true)),
})

let workspace: ReturnType<typeof makeWorkspace>

const trackedPayloadsOf = (event: ConsoleEvent) =>
  vi
    .mocked(trackEvent)
    .mock.calls.filter(([name]) => name === event)
    .map(([, payload]) => payload)

beforeEach(async () => {
  vi.mocked(trackEvent).mockClear()
  __resetNotebookAIBridgeForTests()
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
  __resetNotebookAIBridgeForTests()
})

describe("MCP bridge tool call events", () => {
  it.each([["archive_tab", NOTEBOOK_ID, "ok", [NOTEBOOK_ID]]] as const)(
    "logs %s of buffer %i as mcp.archive_tab with outcome %s and its duration",
    async (name, bufferId, outcome, archived) => {
      // Given a paired bridge
      await mountBridge()
      await connect()

      // When the bridge forwards the call to close a tab
      act(() => {
        win.__mcpFakeWS.toolCall(name, { buffer_id: bufferId }, "close")
      })

      // Then the call is answered, the tab is closed only when it may be, and
      // the call is logged as a tab close with the tab it names, its outcome
      // and its duration
      await waitFor(() =>
        expect(win.__mcpFakeWS.framesOfType("tool_result")).toEqual([
          expect.objectContaining({
            requestId: "close",
            isError: outcome !== "ok",
          }),
        ]),
      )
      expect(workspace.archiveTab.mock.calls.map(([id]) => id)).toEqual(
        archived,
      )
      expect(trackedPayloadsOf(ConsoleEvent.MCP_ARCHIVE_TAB)).toEqual([
        {
          notebookId: bufferId,
          outcome,
          durationMs: expect.any(Number) as unknown as number,
        },
      ])
      expect(trackedPayloadsOf(ConsoleEvent.MCP_UNKNOWN_TOOL)).toEqual([])
    },
  )

  it("keeps terminal MCP freshness across repeated own edits and rejects blind writes after another writer edits", async () => {
    // Given a paired bridge reading notebook 1
    await mountBridge()
    await connect()

    const callTool = async (
      name: string,
      args: Record<string, unknown>,
      requestId: string,
    ) => {
      act(() => {
        win.__mcpFakeWS.toolCall(name, args, requestId)
      })
      let result: Record<string, unknown> | undefined
      await waitFor(() => {
        result = win.__mcpFakeWS
          .framesOfType("tool_result")
          .find((frame) => frame.requestId === requestId)
        expect(result).toBeDefined()
      })
      return result!
    }

    const read = await callTool(
      "get_notebook_state",
      { buffer_id: NOTEBOOK_ID },
      "r-1",
    )
    expect(read.isError).toBe(false)

    // When the terminal makes two consecutive cell edits without re-reading
    const edit1 = await callTool(
      "update_cell",
      { buffer_id: NOTEBOOK_ID, cell_id: "c1", value: "SELECT 2" },
      "u-1",
    )
    const edit2 = await callTool(
      "update_cell",
      { buffer_id: NOTEBOOK_ID, cell_id: "c1", value: "SELECT 3" },
      "u-2",
    )

    // Then both succeed because MCPBridgeProvider tracks its own terminal writer identity
    expect(edit1.isError).toBe(false)
    expect(edit2.isError).toBe(false)

    // When another writer (even an anonymous undefined writer) mutates notebook 1
    signalNotebookMutation(NOTEBOOK_ID, undefined)
    const blocked = await callTool(
      "update_cell",
      { buffer_id: NOTEBOOK_ID, cell_id: "c1", value: "SELECT 4" },
      "u-3",
    )

    // Then the mounted bridge refuses the stale terminal write (protecting MCP_TERMINAL_WRITER wiring)
    expect(blocked.isError).toBe(true)
    expect(
      (await db.buffers.get(NOTEBOOK_ID))?.notebookViewState?.cells[0].value,
    ).toBe("SELECT 3")
  })
})
