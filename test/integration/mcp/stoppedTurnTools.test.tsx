// @vitest-environment jsdom
import React from "react"
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { ThemeProvider } from "styled-components"
import {
  chatServer,
  confirmAgentReconsent,
  editorAdapter,
  fixtures,
  gate,
  settingsWithRead,
} from "../ai/support/chatHarness"
import {
  buildUserMessage,
  executeAIFlow,
} from "../../../src/utils/ai/executeAIFlow"
import type { StatusCallback } from "../../../src/utils/ai/aiAssistant"
import Dexie from "dexie"
import { EditorProvider } from "../../../src/providers/EditorProvider"
import { NotebookWorkspaceBridge } from "../../../src/scenes/Editor/Notebook/NotebookWorkspaceBridge"
import { bufferStore, type Buffer } from "../../../src/store/buffers"
import { darkTheme } from "../../../src/theme"
import { Button } from "../../../src/components/Button"
import { TooltipProvider } from "../../../src/components/Tooltip"
import rootReducer from "../../../src/store/reducers"
import { LocalStorageProvider } from "../../../src/providers/LocalStorageProvider"
import { AIConversationProvider } from "../../../src/providers/AIConversationProvider"
import { AIStatusProvider } from "../../../src/providers/AIStatusProvider"
import {
  MCPBridgeProvider,
  useMCPBridge,
} from "../../../src/providers/MCPBridgeProvider"
import {
  getLocalAgentChannel,
  type NotebookRead,
} from "../../../src/utils/localAgent/localAgentChannel"
import { LOCAL_AGENT_MODEL } from "../../../src/utils/localAgent/localAgentModel"
import { writePermissions } from "../../../src/utils/mcp/mcpBridgeStorage"
import { EXPECTED_MCP_VERSION as v } from "../../../src/utils/mcp/protocolVersion"
import {
  registerController,
  unregisterController,
  type NotebookController,
} from "../../../src/utils/notebooks/notebookController"
import type { ViewParts } from "../../../src/utils/notebooks/notebookDexieView"
import { onAgentEdit } from "../../../src/utils/notebooks/agentActivity"
import { notebookGeneration } from "../../../src/utils/notebooks/notebookFreshness"
import {
  emitUserAction,
  getBufferActionSeq,
} from "../../../src/utils/notebooks/notebookAIBridge"
import { questClient } from "../../../src/utils/questdb/queryClient"
import { db } from "../../../src/store/db"
import { bridgeTools } from "../../../src/utils/tools/tools"
import { dispatchMCPTool } from "../../../src/utils/mcp/dispatchMCPTool"
import {
  STATE_NOT_FETCHED_MESSAGE,
  STATE_STALE_MESSAGE,
} from "../../../src/utils/notebooks/notebookToolMessages"
import {
  registerWorkspace,
  signalUserEdit,
  unregisterWorkspace,
} from "../../../src/utils/notebooks/notebookAIBridge"

// Observes whether a call reaches the dispatcher; it still runs for real.
vi.mock("../../../src/utils/mcp/dispatchMCPTool", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../../src/utils/mcp/dispatchMCPTool")
    >()
  return { ...actual, dispatchMCPTool: vi.fn(actual.dispatchMCPTool) }
})

// The answer to a call of a turn the user stopped.
const STOPPED_CALL_RESULT = {
  v,
  type: "tool_result",
  content: [
    {
      type: "text",
      text: "CANCELLED: the user stopped this turn, so the call did not run.",
    },
  ],
  isError: true,
}

const sockets: MemorySocket[] = []
class MemorySocket extends EventTarget {
  static OPEN = 1
  readyState = 0
  frames: Array<Record<string, unknown> & { type: string }> = []
  constructor() {
    super()
    sockets.push(this)
  }
  open() {
    this.readyState = MemorySocket.OPEN
    this.dispatchEvent(new Event("open"))
  }
  send(data: string) {
    this.frames.push(
      JSON.parse(data) as Record<string, unknown> & { type: string },
    )
  }
  close(code = 1000, reason = "") {
    this.readyState = 3
    this.dispatchEvent(new CloseEvent("close", { code, reason }))
  }
  receive(frame: object) {
    this.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(frame) }),
    )
  }
}

const BUFFER = 9101
const mountLive = (runCell?: NotebookController["runCell"]) => {
  const state: { parts: ViewParts } = {
    parts: {
      cells: [{ id: "c", position: 0, value: "ORIGINAL" }],
      settings: {},
      maximizedCellId: null,
      focusedCellId: null,
      notebookMode: "edit",
      fullscreen: false,
    },
  }
  const controller: NotebookController = {
    bufferId: BUFFER,
    kind: "live",
    mutate: (transition) => {
      try {
        const out = transition(state.parts)
        state.parts = out.parts
        return Promise.resolve(out.result)
      } catch (error) {
        return Promise.reject(error)
      }
    },
    mutateWithResultStatus: (transition) =>
      controller.mutate((parts) => transition(parts, () => "unrequested")),
    readView: () =>
      Promise.resolve({
        cells: state.parts.cells,
        settings: state.parts.settings,
        maximizedCellId: state.parts.maximizedCellId ?? undefined,
      }),
    runCell:
      runCell ??
      (() =>
        Promise.resolve({
          success: true,
          queryCount: 1,
          results: ["success"],
        })),
    flushChartSnapshots: () => Promise.resolve(),
  } as NotebookController
  registerController(controller)
  return {
    value: () => state.parts.cells[0].value,
    // The user types in the cell, which stales the agent's earlier reads.
    userEdit: (value: string) => {
      state.parts = {
        ...state.parts,
        cells: [{ ...state.parts.cells[0], value }],
      }
      signalUserEdit(BUFFER)
    },
    release: () => unregisterController(BUFFER),
  }
}

// The agent has the turn's message now.
const dispatched = (turnId: unknown, conversationId = "conv-1") => ({
  v,
  type: "agent_update",
  conversationId,
  turnId,
  update: { kind: "dispatched" },
})

const toolCall = (requestId: string, value: string) => ({
  v,
  type: "tool_call",
  requestId,
  name: "update_cell",
  arguments: { buffer_id: BUFFER, cell_id: "c", value },
  deadlineMs: null,
  conversationId: "conv-1",
})

const runQueryCall = (requestId: string, sql: string) => ({
  v,
  type: "tool_call",
  requestId,
  name: "run_query",
  arguments: { sql, limit: null },
  deadlineMs: null,
  conversationId: "conv-1",
})

const callOf = (
  name: string,
  requestId: string,
  args: Record<string, unknown> = { buffer_id: BUFFER },
) => ({
  v,
  type: "tool_call",
  requestId,
  name,
  arguments: args,
  deadlineMs: null,
  conversationId: "conv-1",
})

const resultOf = (socket: MemorySocket, requestId: string) =>
  socket.frames.find(
    (f) => f.type === "tool_result" && f.requestId === requestId,
  ) as { isError: boolean; content: Array<{ text: string }> } | undefined

const flush = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve()
}

// The chat harness already fakes Date, and Vitest keeps the first fake-timer
// setup, so faking the timeouts needs the real timers back first.
const fakeTimeouts = ({ withDate = false } = {}) => {
  vi.useRealTimers()
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      ...(withDate ? ["Date" as const] : []),
    ],
  })
}

const PERMISSION_CHANGES = [
  ["Grant write", { grantSchemaAccess: true, read: true, write: true }],
  ["Grant read", { grantSchemaAccess: true, read: true, write: false }],
  ["Revoke read", { grantSchemaAccess: true, read: false, write: false }],
  ["Revoke schema", { grantSchemaAccess: false, read: false, write: false }],
] as const

const connectLocalAgent = async (
  withWorkspace = false,
  { terminal = false } = {},
) => {
  const Workspace = withWorkspace ? EditorProvider : React.Fragment
  sockets.length = 0
  vi.stubGlobal("WebSocket", MemorySocket)
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
  localStorage.setItem(
    "ai.assistant.settings",
    JSON.stringify({
      ...JSON.parse(
        fixtures.getOpenAIConfiguredSettings()["ai.assistant.settings"],
      ),
      selectedModel: LOCAL_AGENT_MODEL,
    }),
  )
  const Probe = () => {
    const { connect, disconnect, setPermissions } = useMCPBridge()
    return (
      <>
        <Button onClick={() => connect("ws://mock.invalid", "mock-token")}>
          Connect fake bridge
        </Button>
        <Button onClick={disconnect}>Disconnect fake bridge</Button>
        {PERMISSION_CHANGES.map(([name, permissions]) => (
          <Button key={name} onClick={() => setPermissions(permissions)}>
            {name}
          </Button>
        ))}
      </>
    )
  }
  render(
    <ThemeProvider theme={darkTheme}>
      <TooltipProvider>
        <Provider store={createStore(rootReducer)}>
          <LocalStorageProvider>
            <Workspace>
              {withWorkspace && <NotebookWorkspaceBridge />}
              <AIConversationProvider>
                <MCPBridgeProvider>
                  <AIStatusProvider>
                    <Probe />
                  </AIStatusProvider>
                </MCPBridgeProvider>
              </AIConversationProvider>
            </Workspace>
          </LocalStorageProvider>
        </Provider>
      </TooltipProvider>
    </ThemeProvider>,
  )
  await userEvent.click(
    await screen.findByRole("button", { name: "Connect fake bridge" }),
  )
  const [socket] = sockets
  openBridge(socket, { terminal })
  if (!terminal) await confirmAgentReconsent()
  return socket
}

const openBridge = (
  socket: MemorySocket,
  { resumed = false, terminal = false, cwd = "/tmp/mock" } = {},
) =>
  act(() => {
    socket.open()
    socket.receive({
      v,
      type: "hello_ack",
      sessionId: "memory-session",
      seenToolCount: 0,
      resumed,
      ...(terminal
        ? { mcpClient: { name: "claude-code" } }
        : {
            agent: {
              id: "mock-local",
              label: "Mock local agent",
              cwd,
            },
          }),
    })
    if (!terminal) {
      socket.receive({
        v,
        type: "agent_status",
        state: "ready",
        config: null,
        error: null,
      })
    }
  })

it("keeps notebook tool calls of a stopped local-agent turn from changing the notebook", async () => {
  // Given a local-agent turn that edits a live notebook
  const socket = await connectLocalAgent()
  const live = mountLive()
  try {
    const stop = new AbortController()
    void getLocalAgentChannel()!.prompt({
      conversationId: "conv-1",
      text: "edit the cell",
      notebookRead: { bufferId: BUFFER, readSeq: getBufferActionSeq(BUFFER) },
      signal: stop.signal,
      onUpdate: () => undefined,
      onToolStatus: () => undefined,
    })

    // When the user stops it with one edit pending and the agent sends another
    act(() => {
      socket.receive(toolCall("before-stop", "BEFORE-STOP"))
      stop.abort()
    })
    act(() => {
      socket.receive(toolCall("while-stopping", "WHILE-STOPPING"))
    })
    await act(flush)

    // Then neither edit lands: the one in flight is dropped, and the late one
    // is answered as cancelled
    expect(socket.frames.some((f) => f.type === "agent_cancel")).toBe(true)
    expect(resultOf(socket, "before-stop")).toBeUndefined()
    expect(resultOf(socket, "while-stopping")).toEqual({
      ...STOPPED_CALL_RESULT,
      requestId: "while-stopping",
    })
    expect(live.value()).toBe("ORIGINAL")

    // And once the agent ends the stopped turn, the next turn's edits commit again
    const prompt = socket.frames.find((f) => f.type === "agent_prompt")
    act(() => {
      socket.receive(dispatched(prompt?.turnId))
      socket.receive({
        v,
        type: "agent_turn_end",
        conversationId: "conv-1",
        turnId: prompt?.turnId,
        result: { outcome: "completed", stopReason: "cancelled", usage: null },
      })
    })
    startStoppableTurn(socket)
    act(() => {
      socket.receive(toolCall("after-end", "AFTER-END"))
    })
    await act(flush)
    expect(resultOf(socket, "after-end")?.isError).toBe(false)
    expect(live.value()).toBe("AFTER-END")
  } finally {
    live.release()
  }
})

it("stops the queries of a stopped local-agent turn", async () => {
  // Given a local-agent turn whose first query is still running
  vi.spyOn(questClient, "validateQuery").mockResolvedValue({
    query: "",
    columns: [],
    timestamp: -1,
  })
  const executedSql: string[] = []
  vi.spyOn(questClient, "queryRaw").mockImplementation(((sql: string) => {
    executedSql.push(sql)
    return { promise: new Promise(() => undefined), queryId: 41 }
  }) as unknown as typeof questClient.queryRaw)
  const abortQuery = vi.spyOn(questClient, "abort").mockImplementation(() => {})
  const socket = await connectLocalAgent()
  fakeTimeouts()
  const stop = new AbortController()
  void getLocalAgentChannel()!.prompt({
    conversationId: "conv-1",
    text: "inspect trades",
    notebookRead: null,
    signal: stop.signal,
    onUpdate: () => undefined,
    onToolStatus: () => undefined,
  })
  act(() => {
    socket.receive(runQueryCall("running", "SELECT * FROM trades"))
  })
  await act(flush)
  expect(executedSql).toEqual(["SELECT * FROM trades"])

  // When the user stops the turn, and the agent sends more queries, also
  // much later without having ended it
  act(() => stop.abort())
  act(() => {
    socket.receive(runQueryCall("late", "SELECT count() FROM trades"))
  })
  await act(flush)
  await act(() => vi.advanceTimersByTimeAsync(5000))
  act(() => {
    socket.receive(runQueryCall("later", "SELECT max(price) FROM trades"))
  })
  await act(flush)
  vi.useRealTimers()

  // Then the running query is cancelled and the late ones never run
  expect(abortQuery).toHaveBeenCalledWith(41)
  expect(executedSql).toEqual(["SELECT * FROM trades"])
})

it.each([
  ["before the bridge answers it", false],
  ["after it failed", true],
])(
  "keeps a stopped turn's late edits and queries out of the next message's turn %s",
  async (_, nextFails) => {
    // Given a stopped local-agent turn that the agent has not ended
    vi.spyOn(questClient, "validateQuery").mockResolvedValue({
      query: "",
      columns: [],
      timestamp: -1,
    })
    const executedSql: string[] = []
    vi.spyOn(questClient, "queryRaw").mockImplementation(((sql: string) => {
      executedSql.push(sql)
      return { promise: new Promise(() => undefined), queryId: 43 }
    }) as unknown as typeof questClient.queryRaw)
    const socket = await connectLocalAgent()
    const live = mountLive()
    fakeTimeouts()
    try {
      const channel = getLocalAgentChannel()!
      const stop = new AbortController()
      const stopped = channel.prompt({
        conversationId: "conv-1",
        text: "edit the cell",
        notebookRead: {
          bufferId: BUFFER,
          readSeq: getBufferActionSeq(BUFFER),
        },
        signal: stop.signal,
        onUpdate: () => undefined,
        onToolStatus: () => undefined,
      })
      const [{ turnId }] = socket.frames.filter(
        (f) => f.type === "agent_prompt",
      )
      act(() => {
        socket.receive(dispatched(turnId))
        stop.abort()
      })
      await expect(stopped).resolves.toMatchObject({ stopReason: "cancelled" })

      // When the user sends the next message, and the stopped turn's agent
      // still edits the cell and runs a query
      void channel.prompt({
        conversationId: "conv-1",
        text: "next message",
        notebookRead: null,
        onUpdate: () => undefined,
        onToolStatus: () => undefined,
      })
      const [stoppedPrompt, nextPrompt] = socket.frames.filter(
        (f) => f.type === "agent_prompt",
      )
      expect(nextPrompt).toBeDefined()
      act(() => {
        if (nextFails) {
          socket.receive({
            v,
            type: "agent_turn_end",
            conversationId: "conv-1",
            turnId: nextPrompt.turnId,
            result: {
              outcome: "failed",
              error: "The reply expired while the Console was disconnected.",
            },
          })
        }
        socket.receive(toolCall("stopped-edit", "STOPPED-TURN-EDIT"))
        socket.receive(
          runQueryCall("stopped-query", "SELECT count() FROM trades"),
        )
      })
      await act(flush)

      // Then neither the edit nor the query runs, and both are answered as
      // cancelled
      expect(resultOf(socket, "stopped-edit")).toEqual({
        ...STOPPED_CALL_RESULT,
        requestId: "stopped-edit",
      })
      expect(resultOf(socket, "stopped-query")).toEqual({
        ...STOPPED_CALL_RESULT,
        requestId: "stopped-query",
      })
      expect(live.value()).toBe("ORIGINAL")
      expect(executedSql).toEqual([])

      // And once the agent ends the stopped turn, edits commit again in a live turn
      act(() => {
        socket.receive({
          v,
          type: "agent_turn_end",
          conversationId: "conv-1",
          turnId: stoppedPrompt.turnId,
          result: {
            outcome: "completed",
            stopReason: "cancelled",
            usage: null,
          },
        })
      })
      if (nextFails) startStoppableTurn(socket)
      act(() => {
        socket.receive(toolCall("after-end", "AFTER-END"))
      })
      await act(flush)
      expect(resultOf(socket, "after-end")?.isError).toBe(false)
      expect(live.value()).toBe("AFTER-END")
    } finally {
      vi.useRealTimers()
      live.release()
    }
  },
)

it.each([
  ["arrives after Stop", STOPPED_CALL_RESULT],
  ["is in flight at Stop", undefined],
])(
  "keeps the user's actions for the next result when a stopped turn's call %s",
  async (when, stoppedResult) => {
    // Given the user added a cell to chat 1's notebook while chat 1's and
    // chat 2's local-agent turns run
    vi.spyOn(questClient, "validateQuery").mockResolvedValue({
      query: "",
      columns: [],
      timestamp: -1,
    })
    vi.spyOn(questClient, "queryRaw").mockImplementation((() => ({
      promise: Promise.resolve({
        type: "dql",
        columns: [],
        dataset: [],
        count: 0,
      }),
      queryId: 42,
    })) as unknown as typeof questClient.queryRaw)
    await db.ai_conversations.bulkPut(
      [
        ["conv-1", BUFFER],
        ["conv-2", BUFFER + 1],
      ].map(([id, notebookBufferId]) => ({
        id,
        conversationName: "Notebook chat",
        createdAt: 1,
        updatedAt: 1,
        notebookBufferId,
        hasMessages: true,
      })) as never,
    )
    const socket = await connectLocalAgent()
    const stop = new AbortController()
    void getLocalAgentChannel()!.prompt({
      conversationId: "conv-1",
      text: "inspect trades",
      notebookRead: null,
      signal: stop.signal,
      onUpdate: () => undefined,
      onToolStatus: () => undefined,
    })
    const other = startStoppableTurn(socket, null, "conv-2")
    emitUserAction({ kind: "user_added_cell", bufferId: BUFFER, cellId: "c2" })
    await other.run("run_query", "other-chat", { sql: "SELECT 3", limit: null })

    // When the stopped turn's call gets no result with the actions, and the
    // agent then asks again
    const call = () => socket.receive(runQueryCall("stopped", "SELECT 1"))
    act(() => {
      if (when === "arrives after Stop") {
        stop.abort()
        call()
      } else {
        call()
        stop.abort()
      }
    })
    await act(flush)
    const prompt = socket.frames.find((f) => f.type === "agent_prompt")
    act(() => {
      socket.receive({
        v,
        type: "agent_turn_end",
        conversationId: "conv-1",
        turnId: prompt?.turnId,
        result: { outcome: "completed", stopReason: "cancelled", usage: null },
      })
    })
    startStoppableTurn(socket)
    act(() => {
      socket.receive(runQueryCall("delivered", "SELECT 2"))
    })
    await act(flush)

    // Then the delivered result still tells chat 1's agent about the new
    // cell, once, and chat 2's agent never hears of it
    expect(resultOf(socket, "stopped")).toEqual(
      stoppedResult && { ...stoppedResult, requestId: "stopped" },
    )
    expect(resultOf(socket, "delivered")?.content[0].text).toContain(
      "added: [c2]",
    )
    act(() => socket.receive(runQueryCall("again", "SELECT 4")))
    await act(flush)
    for (const requestId of ["again", "other-chat"]) {
      expect(resultOf(socket, requestId)?.isError).toBe(false)
      expect(resultOf(socket, requestId)?.content[0].text).not.toContain("c2")
    }
  },
)

// Starts a local-agent turn that the user can stop.
const startStoppableTurn = (
  socket: MemorySocket,
  notebookRead: NotebookRead | null = null,
  conversationId = "conv-1",
  onToolStatus: StatusCallback = () => undefined,
) => {
  const stop = new AbortController()
  void getLocalAgentChannel()!.prompt({
    conversationId,
    text: "work on the notebook",
    notebookRead,
    signal: stop.signal,
    onUpdate: () => undefined,
    onToolStatus,
  })
  const prompt = socket.frames.filter((f) => f.type === "agent_prompt").at(-1)
  // The bridge forwards a turn's calls only once the agent has its message.
  act(() => socket.receive(dispatched(prompt?.turnId, conversationId)))
  const end = (activeSocket = socket) =>
    act(() => {
      activeSocket.receive({
        v,
        type: "agent_turn_end",
        conversationId,
        turnId: prompt?.turnId,
        result: {
          outcome: "completed",
          stopReason: stop.signal.aborted ? "cancelled" : "end_turn",
          usage: null,
        },
      })
    })
  // A stopped call sends no result. Wait for the dispatch itself to settle.
  const run = (
    name: string,
    requestId: string,
    args: Record<string, unknown>,
  ) =>
    act(async () => {
      const dispatch = vi.mocked(dispatchMCPTool)
      const next = dispatch.mock.calls.length
      socket.receive({ ...callOf(name, requestId, args), conversationId })
      const call = dispatch.mock.results[next]
      if (call?.type !== "return") throw new Error(`${name} did not dispatch`)
      await call.value
    })
  return { stop: () => stop.abort(), end, run }
}

describe.each(bridgeTools.map(({ name }) => name))(
  "a stopped turn's %s call",
  (name) => {
    it("is answered as cancelled and never dispatched", async () => {
      // Given a turn the user stopped, which the agent has not ended yet
      const socket = await connectLocalAgent()
      const turn = startStoppableTurn(socket, {
        bufferId: BUFFER,
        readSeq: getBufferActionSeq(BUFFER),
      })
      act(() => turn.stop())
      vi.mocked(dispatchMCPTool).mockClear()

      // When the agent still calls the tool
      act(() => socket.receive(callOf(name, "late")))
      await act(flush)

      // Then the call is answered as cancelled, and nothing of it runs
      expect(resultOf(socket, "late")).toEqual({
        ...STOPPED_CALL_RESULT,
        requestId: "late",
      })
      expect(dispatchMCPTool).not.toHaveBeenCalled()
    })
  },
)

it.each([
  ["delete_tab", "deleteTab"],
  ["activate_notebook", "activateNotebook"],
] as const)(
  "keeps a stopped turn's %s from changing the workspace",
  async (name, method) => {
    // Given a turn the user stopped, which read the notebook it works on
    const workspace = {
      createNotebook: vi.fn(),
      duplicateNotebook: vi.fn(),
      archiveTab: vi.fn(),
      restoreTab: vi.fn(),
      activateTab: vi.fn(),
      renameTab: vi.fn(),
      deleteTab: vi.fn(() => Promise.resolve()),
      activateNotebook: vi.fn(() => Promise.resolve(true)),
    }
    registerWorkspace(workspace)
    try {
      const socket = await connectLocalAgent()
      const turn = startStoppableTurn(socket, {
        bufferId: BUFFER,
        readSeq: getBufferActionSeq(BUFFER),
      })
      act(() => turn.stop())

      // When the agent still calls the tool, then ends the stopped turn and starts a new one
      act(() => socket.receive(callOf(name, "late")))
      await act(flush)
      const calledBeforeEnd = workspace[method].mock.calls.length
      turn.end()
      startStoppableTurn(socket)
      act(() => socket.receive(callOf(name, "after-end")))
      await act(flush)

      // Then only the call after the end reaches the workspace
      expect(calledBeforeEnd).toBe(0)
      expect(workspace[method]).toHaveBeenCalledOnce()
      expect(resultOf(socket, "after-end")?.isError).toBe(false)
    } finally {
      unregisterWorkspace()
    }
  },
)

const tabRemovals = [
  ["archive_tab", "archiveBuffer"],
  ["delete_tab", "deleteBuffer"],
] as const

it.each(tabRemovals)(
  "keeps tabs when %s is queued or still looking up the target at Stop",
  async (tool, method) => {
    // Given a turn removing the active tab and two other saved tabs
    const archivedAt = Date.UTC(2026, 0, 1)
    vi.setSystemTime(archivedAt)
    const tabs = ["Script", "Queued", "Looking up", "Committed"].map(
      (label, position) => ({
        id: position + 1,
        label,
        position,
        value: `SELECT ${position + 1}`,
      }),
    )
    await db.buffers.clear()
    await db.buffers.bulkAdd(tabs)
    await bufferStore.setActiveId(4)
    const enqueued: number[] = []
    editorAdapter.wrap = (editor) => {
      const enqueue: typeof editor.archiveBuffer = (id, options) => {
        const pending = editor[method](id, options)
        enqueued.push(id)
        return pending
      }
      return { [method]: enqueue }
    }
    const socket = await connectLocalAgent(true)
    const turn = startStoppableTurn(socket)
    const remove = (id: number, requestId: string) => {
      act(() => socket.receive(callOf(tool, requestId, { buffer_id: id })))
      const call = vi.mocked(dispatchMCPTool).mock.results.at(-1)
      if (call?.type !== "return") throw new Error(`${tool} did not dispatch`)
      return call.value
    }
    act(() => socket.receive(callOf("get_workspace_state", "tabs", {})))
    await waitFor(() =>
      expect(resultOf(socket, "tabs")?.content[0].text).toContain("Queued"),
    )

    // When the first write has committed but still holds the removal queue,
    // the second is queued and the third has just started its IndexedDB lookup
    const hold = gate()
    const afterRemoval = (id: number) =>
      tool === "delete_tab"
        ? undefined
        : {
            ...tabs[id - 1],
            archived: true,
            archivedAt,
            position: -1,
          }
    const update = bufferStore.update
    if (tool === "archive_tab") {
      vi.spyOn(bufferStore, "update").mockImplementationOnce(
        async (...args) => {
          const result = await update(...args)
          await hold.promise
          return result
        },
      )
    } else {
      const removeStored = bufferStore.delete
      vi.spyOn(bufferStore, "delete").mockImplementationOnce((id) =>
        removeStored(id).then(() => hold.promise),
      )
    }
    const committed = afterRemoval(4)
    const pending = [remove(4, "committed")]
    try {
      await waitFor(async () =>
        expect(await db.buffers.get(4)).toEqual(committed),
      )
      pending.push(remove(2, "queued"))
      await waitFor(() => expect(enqueued).toEqual([4, 2]))
      const lookup = vi.spyOn(bufferStore, "getById")
      pending.push(remove(3, "reading"))
      expect(lookup).toHaveBeenCalledWith(3)
      act(() => turn.stop())
    } finally {
      await hold.release()
    }
    await act(() => Promise.all(pending))
    turn.end()

    // Then only the committed removal lands and finishes switching tabs
    expect(socket.frames.some((f) => f.type === "agent_cancel")).toBe(true)
    expect(await db.buffers.toArray()).toEqual([
      ...tabs.slice(0, 3),
      ...(committed ? [committed] : []),
    ])
    expect((await bufferStore.getActiveId())?.value).toBe(3)
    expect(enqueued).toEqual([4, 2])

    // An archive still has to read the row inside its write transaction.
    if (tool === "archive_tab") {
      const preparing = startStoppableTurn(socket)
      vi.mocked(bufferStore.update).mockImplementationOnce((...args) => {
        const pending = update(...args)
        preparing.stop()
        return pending
      })
      await act(() => remove(2, "preparing"))
      preparing.end()
      expect(enqueued).toEqual([4, 2, 2])
      expect(await db.buffers.get(2)).toEqual(tabs[1])
    }

    // A later turn can still remove a tab
    startStoppableTurn(socket)
    await act(() => remove(2, "retry"))
    expect(resultOf(socket, "retry")?.isError).toBe(false)
    expect(await db.buffers.get(2)).toEqual(afterRemoval(2))
  },
)

const backgroundNotebook = {
  id: 2,
  label: "Background",
  value: "",
  position: 1,
  notebookViewState: {
    cells: [
      { id: "note", position: 0, type: "markdown" as const, value: "Keep" },
    ],
  },
}

const connectWithTab = async (target: Buffer) => {
  await db.buffers.clear()
  await db.buffers.bulkAdd([
    { id: 1, label: "Script", value: "SELECT 1", position: 0 },
    target,
  ])
  await bufferStore.setActiveId(1)
  return connectLocalAgent(true)
}

it.each([
  ["lookup", false],
  ["transaction", false],
  ["preparing", false],
  ["committed", true],
  ["uninterrupted", true],
] as const)(
  "only saves and announces a background add_cell that beats Stop (%s)",
  async (stage, saved) => {
    // Given an agent that has read a background notebook
    const socket = await connectWithTab(backgroundNotebook)
    const turn = startStoppableTurn(socket)
    const target = { buffer_id: backgroundNotebook.id }
    await turn.run("get_notebook_state", "read", target)
    expect(resultOf(socket, "read")?.isError).toBe(false)

    // When Stop precedes release of the initial or transaction lookup,
    // interrupts update's own read, or lands when the transaction commits
    const { getById, update } = bufferStore
    vi.spyOn(bufferStore, "getById").mockImplementation((id) => {
      const tx = Dexie.currentTransaction
      const pending = getById(id)
      if (id !== target.buffer_id) return pending
      if (stage === "committed") tx?.on("complete", turn.stop)
      if (stage !== (tx ? "transaction" : "lookup")) return pending
      return pending.then((row) => {
        turn.stop()
        return row
      })
    })
    const write = vi.spyOn(bufferStore, "update")
    if (stage === "preparing") {
      write.mockImplementationOnce((...args) => {
        const pending = update(...args)
        turn.stop()
        return pending
      })
    }
    const edit = vi.fn()
    const off = onAgentEdit(edit)
    try {
      await turn.run("add_cell", "add", {
        ...target,
        sql: "Added",
        type: "markdown",
        run: false,
      })
    } finally {
      off()
    }

    // Then even a stopped call finishes bookkeeping once its write commits
    const interrupted = stage !== "uninterrupted"
    expect(socket.frames.some((f) => f.type === "agent_cancel")).toBe(
      interrupted,
    )
    if (interrupted) expect(resultOf(socket, "add")).toBeUndefined()
    else expect(resultOf(socket, "add")?.isError).toBe(false)
    if (stage === "lookup" || stage === "transaction")
      expect(write).not.toHaveBeenCalled()
    const row = await db.buffers.get(target.buffer_id)
    expect(row?.notebookViewState?.cells.map((c) => c.value)).toEqual(
      saved ? ["Keep", "Added"] : ["Keep"],
    )
    expect(edit).toHaveBeenCalledTimes(saved ? 1 : 0)
  },
)

it.each(
  bridgeTools
    .filter(
      ({ name, mutatesWorkspace }) =>
        mutatesWorkspace && !tabRemovals.some(([tool]) => name === tool),
    )
    .flatMap(({ name }) =>
      (name === "activate_notebook" ? [null, "note"] : [null]).map((focus) => ({
        tool: name,
        focus,
      })),
    ),
)(
  "stops $tool (focus: $focus) during lookup and write preparation but finishes a committed change",
  async ({ tool, focus }) => {
    // Given another saved tab that the agent can switch to, reopen or rename
    const activates = tool === "activate_tab" || tool === "activate_notebook"
    const target =
      tool === "activate_notebook"
        ? backgroundNotebook
        : {
            id: 2,
            label: "Disposable",
            value: "SELECT 2",
            position: 1,
            ...(tool === "restore_tab" && {
              archived: true,
              archivedAt: 123,
              position: -1,
            }),
          }
    let activeId: () => number | undefined = () => undefined
    editorAdapter.wrap = (editor) => {
      activeId = editor.getActiveBufferId
      return {}
    }
    const socket = await connectWithTab(target)
    const { getById, setActiveId, update } = bufferStore
    const args = {
      buffer_id: 2,
      ...(tool === "rename_tab" && { label: "New label" }),
      ...(tool === "activate_notebook" && { cell_to_focus: focus }),
    }

    // When Stop beats the target lookup, the optional focus write or the
    // final transaction's read, then arrives after the final write commits
    const stages = [
      "lookup",
      ...(focus ? ["focus"] : []),
      "preparing",
      "committed",
    ]
    for (const stage of stages) {
      const turn = startStoppableTurn(socket)
      if (tool === "activate_notebook" && stage === "lookup") {
        await turn.run("get_notebook_state", "read", { buffer_id: 2 })
        expect(resultOf(socket, "read")?.isError).toBe(false)
      }
      const afterWrite = (count: number) => {
        if (stage === "committed") turn.stop()
        return count
      }
      if (stage === "lookup") {
        vi.spyOn(bufferStore, "getById").mockImplementationOnce((id) =>
          getById(id).then((row) => {
            turn.stop()
            return row
          }),
        )
      } else if (activates && stage !== "focus") {
        vi.spyOn(bufferStore, "setActiveId").mockImplementationOnce(
          (...args) => {
            const pending = setActiveId(...args)
            if (stage === "preparing") turn.stop()
            return pending.then(afterWrite)
          },
        )
      } else {
        vi.spyOn(bufferStore, "update").mockImplementationOnce((...args) => {
          const pending = update(...args)
          if (stage !== "committed") turn.stop()
          return pending.then(afterWrite)
        })
      }
      await turn.run(tool, stage, args)
      turn.end()

      // Then only the committed change lands, both on screen and in storage
      expect(resultOf(socket, stage)).toBeUndefined()
      const committed = stage === "committed"
      const active = committed && activates ? 2 : 1
      const [storedId, storedTarget] = await act(() =>
        Promise.all([bufferStore.getActiveId(), db.buffers.get(2)]),
      )
      expect(storedId?.value).toBe(active)
      expect(activeId()).toBe(active)
      expect(storedTarget).toEqual({
        ...target,
        // Focusing is a separate write that can commit before the switch.
        ...(focus &&
          (stage === "preparing" || committed) && {
            notebookViewState: {
              ...backgroundNotebook.notebookViewState,
              focusedCellId: focus,
            },
          }),
        ...(committed && tool === "rename_tab" && { label: "New label" }),
        ...(committed &&
          tool === "restore_tab" && {
            archived: false,
            archivedAt: undefined,
            position: 1,
          }),
      })
    }
    expect(
      socket.frames.filter((frame) => frame.type === "agent_cancel"),
    ).toHaveLength(focus ? 4 : 3)
  },
)

// What chat A saw of the notebook before chat B's edit, as AIChatWindow
// prepares a prompt: the generation first, then the action seq and snapshot.
const preparedNotebookRead = (notebook: typeof backgroundNotebook) =>
  buildUserMessage(
    {
      type: "chat",
      conversationId: "conv-1",
      userMessage: "Tidy up the notebook",
      conversationHistory: [],
      isFirstMessage: false,
      settings: { model: LOCAL_AGENT_MODEL, apiKey: "" },
      questClient,
      hasSchemaAccess: true,
      notebookContext: {
        generation: notebookGeneration(),
        readSeq: getBufferActionSeq(notebook.id),
        snapshot: {
          status: "ok",
          buffer_id: notebook.id,
          label: notebook.label,
          layout_mode: "list",
          maximized_cell_id: null,
          notebook_mode: "edit",
          fullscreen: false,
          cells: [],
        },
      },
    },
    true,
  ).notebookRead

it.each(
  [
    "tool read",
    "late prompt acknowledgement",
    "prompt prepared before the edit",
  ].flatMap((source) =>
    ["local", "API", "stopped local add_cell"].map((writer) => ({
      source,
      writer,
    })),
  ),
)(
  "requires a fresh read before one chat can overwrite another chat's saved edit ($source, $writer writer)",
  async ({ source, writer }) => {
    // Given chat A read a background notebook before chat B edited it
    const socket = await connectWithTab(backgroundNotebook)
    const target = { buffer_id: backgroundNotebook.id }
    const cell = { ...target, cell_id: "note" }
    const saved = async () =>
      (await db.buffers.get(target.buffer_id))?.notebookViewState?.cells.map(
        (c) => c.value,
      )
    const prepared =
      source === "prompt prepared before the edit"
        ? preparedNotebookRead(backgroundNotebook)
        : null
    if (source === "prompt prepared before the edit")
      expect(prepared).toMatchObject({ bufferId: target.buffer_id })
    const first =
      source === "prompt prepared before the edit"
        ? null
        : startStoppableTurn(
            socket,
            source === "tool read"
              ? null
              : {
                  bufferId: target.buffer_id,
                  readSeq: getBufferActionSeq(target.buffer_id),
                  generation: notebookGeneration(),
                },
          )
    if (first && source === "tool read") {
      await first.run("get_notebook_state", "read-a", target)
      expect(resultOf(socket, "read-a")?.content[0].text).toContain("Keep")
      first.end()
    }
    const edit = { ...cell, value: "From B" }
    const afterB =
      writer === "stopped local add_cell" ? ["Keep", "From B"] : ["From B"]
    if (writer === "local") {
      const other = startStoppableTurn(socket, null, "conv-2")
      await other.run("get_notebook_state", "read-b", target)
      await other.run("update_cell", "edit-b", edit)
      expect(resultOf(socket, "edit-b")?.isError).toBe(false)
      other.end()
    } else if (writer === "stopped local add_cell") {
      // The user stops B's turn once the added cell is saved, before its run.
      const other = startStoppableTurn(socket, null, "conv-2")
      await other.run("get_notebook_state", "read-b", target)
      const off = onAgentEdit(other.stop)
      try {
        await other.run("add_cell", "add-b", {
          ...target,
          sql: "From B",
          run: true,
        })
      } finally {
        off()
      }
      expect(resultOf(socket, "add-b")).toBeUndefined()
      other.end()
    } else {
      const settings = settingsWithRead()
      localStorage.setItem("ai.assistant.settings", JSON.stringify(settings))
      chatServer("openai", [
        fixtures.createToolCallResponse("openai", "get_notebook_state", target),
        fixtures.createToolCallResponse("openai", "update_cell", edit),
        fixtures.createFinalResponse("openai", "Notebook updated."),
      ])
      const result = await act(() =>
        executeAIFlow(
          {
            type: "chat",
            conversationId: "conv-2",
            userMessage: "Update the background notebook",
            conversationHistory: [],
            isFirstMessage: true,
            settings: { model: "openai:gpt-5-mini", apiKey: "test-openai-key" },
            aiAssistantSettings: settings,
            questClient,
            hasSchemaAccess: true,
          },
          {
            addMessage: vi.fn(),
            updateMessage: vi.fn(),
            setStatus: vi.fn(),
            setIsStreaming: vi.fn(),
            persistMessages: () => Promise.resolve(),
          },
        ),
      )
      expect(result).toMatchObject({ success: true })
    }
    expect(await saved()).toEqual(afterB)
    if (source === "late prompt acknowledgement") first?.end()
    if (prepared) startStoppableTurn(socket, prepared).end()

    // When A resumes and applies the notebook as it saw it
    const resumed = startStoppableTurn(socket)
    await resumed.run("apply_notebook_state", "blind", {
      ...target,
      cells: [{ id: "note", value: "From A" }],
    })

    // Then B's edit survives until A reads it, and A can keep editing this turn
    expect(resultOf(socket, "blind")?.isError).toBe(true)
    expect(resultOf(socket, "blind")?.content[0].text).toContain(
      STATE_NOT_FETCHED_MESSAGE,
    )
    expect(await saved()).toEqual(afterB)
    await resumed.run("get_notebook_state", "fresh", target)
    expect(resultOf(socket, "fresh")?.content[0].text).toContain("From B")
    for (const value of ["First change", "Second change"]) {
      await resumed.run("update_cell", value, { ...cell, value })
      expect(resultOf(socket, value)?.isError).toBe(false)
      expect(await saved()).toEqual([value, ...afterB.slice(1)])
    }
    resumed.end()
  },
)

it("keeps a read in flight at Stop from vouching for the next turn's edit", async () => {
  // Given the agent read a notebook its chat is not bound to, and the user
  // then edited the cell
  await db.buffers.put({
    id: BUFFER,
    label: "Sample notebook",
    value: "",
    position: 0,
    notebookViewState: { cells: [{ id: "c", position: 0, value: "ORIGINAL" }] },
  })
  const socket = await connectLocalAgent()
  const live = mountLive()
  try {
    const turn = startStoppableTurn(socket)
    act(() => socket.receive(callOf("get_notebook_state", "read")))
    await waitFor(() => expect(resultOf(socket, "read")?.isError).toBe(false))
    live.userEdit("USER-EDIT")

    // When the agent reads it again as the user stops the turn, and edits the
    // cell in the next turn without reading it
    act(() => {
      socket.receive(callOf("get_notebook_state", "stopped-read"))
      turn.stop()
    })
    const stoppedRead = vi.mocked(dispatchMCPTool).mock.results.at(-1)
      ?.value as ReturnType<typeof dispatchMCPTool>
    await act(() => stoppedRead)
    turn.end()
    startStoppableTurn(socket)
    act(() => socket.receive(toolCall("edit", "AGENT-FROM-ORIGINAL")))
    await act(flush)

    // Then the read never reached the agent, the edit is refused as stale, and
    // the user's edit stays
    expect(resultOf(socket, "stopped-read")).toBeUndefined()
    expect(resultOf(socket, "edit")).toMatchObject({ isError: true })
    expect(resultOf(socket, "edit")?.content[0].text).toContain(
      STATE_STALE_MESSAGE,
    )
    expect(live.value()).toBe("USER-EDIT")
  } finally {
    live.release()
  }
})

it.each(["Stop while reading", "Stop while queued", "replayed result"])(
  "requires a new read after interrupted delivery (%s)",
  async (delivery) => {
    // Given an unbound chat that read a notebook before the user's saved edit
    const save = (value: string) =>
      db.buffers.put({
        id: BUFFER,
        label: "Sample notebook",
        value: "",
        position: 0,
        notebookViewState: { cells: [{ id: "c", position: 0, value }] },
      })
    const savedCell = async () =>
      (await db.buffers.get(BUFFER))?.notebookViewState?.cells[0].value
    await save("ORIGINAL")
    const socket = await connectLocalAgent()
    const turn = startStoppableTurn(socket)
    act(() => socket.receive(callOf("get_notebook_state", "original")))
    await waitFor(() =>
      expect(resultOf(socket, "original")?.isError).toBe(false),
    )
    signalUserEdit(BUFFER)
    await save("USER-EDIT")

    // When a refresh completes offline and the same bridge reconnects
    act(() => {
      socket.receive(callOf("get_notebook_state", "refresh"))
      socket.close(1006)
      if (delivery === "Stop while reading") turn.stop()
    })
    const refresh = vi.mocked(dispatchMCPTool).mock.results.at(-1)
      ?.value as ReturnType<typeof dispatchMCPTool>
    await act(() => refresh)
    act(() => {
      if (delivery === "Stop while queued") turn.stop()
      document.dispatchEvent(new Event("visibilitychange"))
    })
    const resumed = sockets[1]
    openBridge(resumed, { resumed: true })
    await act(flush)
    if (delivery !== "replayed result") {
      expect(resumed.frames.some((f) => f.type === "agent_cancel")).toBe(true)
      turn.end(resumed)
      startStoppableTurn(resumed)
    }
    act(() => resumed.receive(toolCall("edit", "AGENT-FROM-ORIGINAL")))
    await waitFor(() => expect(resultOf(resumed, "edit")).toBeDefined())

    // Then neither a cancelled read nor an unacknowledged replay vouches for it
    expect(resultOf(resumed, "edit")?.isError).toBe(true)
    expect(resultOf(resumed, "edit")?.content[0].text).toContain(
      STATE_STALE_MESSAGE,
    )
    expect(await savedCell()).toBe("USER-EDIT")
    if (delivery === "replayed result") {
      expect(resultOf(resumed, "refresh")?.content[0].text).toContain(
        "USER-EDIT",
      )
    } else {
      expect(resultOf(resumed, "refresh")).toBeUndefined()
    }

    // An uninterrupted fetch on the resumed connection permits the edit
    act(() => resumed.receive(callOf("get_notebook_state", "fresh")))
    await waitFor(() => expect(resultOf(resumed, "fresh")?.isError).toBe(false))
    act(() => resumed.receive(toolCall("retry", "UPDATED")))
    await waitFor(() => expect(resultOf(resumed, "retry")?.isError).toBe(false))
    expect(await savedCell()).toBe("UPDATED")
  },
)

const DELIVERED = {
  "a result": /Sample notebook/,
  "a thrown error": /^dispatch_error: storage read failed$/,
  "a revoked result": /^PERMISSION_REVOKED: /,
} as const

it.each(
  (Object.keys(DELIVERED) as Array<keyof typeof DELIVERED>).flatMap((outcome) =>
    (["nothing", "Read revoked", "Stop", "another workspace"] as const).map(
      (change) => ({ outcome, change }),
    ),
  ),
)(
  "sends $outcome that waits for a reconnect only while its call is live ($change)",
  async ({ outcome, change }) => {
    // Given a call whose answer is ready while the bridge reconnects
    await db.buffers.clear()
    await db.buffers.add({
      id: 1,
      label: "Sample notebook",
      value: "",
      position: 0,
      notebookViewState: {
        cells: [{ id: "c", position: 0, value: "SELECT 1" }],
      },
    })
    await bufferStore.setActiveId(1)
    const socket = await connectLocalAgent(true)
    const turn = startStoppableTurn(socket)
    const hold = gate()
    const { getById } = bufferStore
    vi.spyOn(bufferStore, "getById").mockImplementation((id) =>
      getById(id).then(async (row) => {
        await hold.promise
        if (outcome === "a thrown error") throw new Error("storage read failed")
        return row
      }),
    )
    act(() => {
      socket.receive(callOf("get_workspace_state", "waiting", {}))
      socket.close(1006)
    })
    const dispatched = vi.mocked(dispatchMCPTool).mock.results.at(-1)
      ?.value as ReturnType<typeof dispatchMCPTool>
    await act(async () => {
      await hold.release()
      await dispatched.catch(() => undefined)
    })
    const revokeRead = () =>
      userEvent.click(screen.getByRole("button", { name: "Revoke read" }))
    if (outcome === "a revoked result") await revokeRead()

    // When something ends or limits the call before the bridge is back
    if (change === "Read revoked") await revokeRead()
    if (change === "Stop") act(() => turn.stop())
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
    const next = sockets[1]
    const changesWorkspace = change === "another workspace"
    openBridge(next, {
      resumed: !changesWorkspace,
      ...(changesWorkspace && { cwd: "/tmp/other" }),
    })
    await act(flush)

    // Then only the answer the call may still give reaches the agent, and
    // confirming another workspace releases nothing of the earlier session
    const answers = () =>
      next.frames
        .filter((f) => f.type === "tool_result")
        .map((f) => (f.content as Array<{ text: string }>)[0].text)
    const expected =
      change === "Stop" || changesWorkspace
        ? []
        : [
            expect.stringMatching(
              DELIVERED[
                change === "Read revoked" ? "a revoked result" : outcome
              ],
            ),
          ]
    expect(answers()).toEqual(expected)
    if (changesWorkspace) {
      await confirmAgentReconsent()
      expect(getLocalAgentChannel()?.info.cwd).toBe("/tmp/other")
      expect(answers()).toEqual([])
    }
  },
)

const PERMISSIONS_NOTICE =
  /^\[Permissions updated since last call: grantSchemaAccess=true, read=true, write=true\./

const stubQueries = () => {
  vi.spyOn(questClient, "validateQuery").mockResolvedValue({
    query: "",
    columns: [],
    timestamp: -1,
  })
  return vi.spyOn(questClient, "queryRaw").mockImplementation((() => ({
    promise: Promise.resolve({
      type: "dql",
      columns: [],
      dataset: [],
      count: 0,
    }),
    queryId: 44,
  })) as unknown as typeof questClient.queryRaw)
}

const ASK_FOR_GRANT =
  "Ask the user to grant it in the QuestDB Web Console (for an agent: click the agent status at the bottom of the screen, then Permissions; for an API model: AI Assistant settings → the model's provider → Permissions)."

const SCHEMA_CALL = {
  name: "get_tables",
  args: {},
  refusal:
    "PERMISSION_DENIED: tool 'get_tables' requires the 'grantSchemaAccess' permission.",
  permission: "grantSchemaAccess",
}
const READ_AND_WRITE_CALLS = [
  {
    name: "run_query",
    args: { sql: "SELECT 1", limit: null },
    refusal:
      "PERMISSION_DENIED: this SQL needs the 'read' permission to execute.",
    permission: "read",
  },
  {
    name: "get_cell_image",
    args: { buffer_id: BUFFER, cell_id: "c" },
    refusal:
      "PERMISSION_DENIED: a picture of a chart shows query results, so get_cell_image needs the 'read' permission.",
    permission: "read",
  },
  {
    name: "run_cell",
    args: { buffer_id: BUFFER, cell_id: "c" },
    refusal:
      "PERMISSION_DENIED: This cell contains a write statement and requires the 'write' permission.",
    permission: "write",
  },
]

it.each([
  {
    from: "no access",
    start: { grantSchemaAccess: false, read: false, write: false },
    calls: [SCHEMA_CALL, ...READ_AND_WRITE_CALLS],
  },
  {
    from: "Schema access",
    start: { grantSchemaAccess: true, read: false, write: false },
    calls: READ_AND_WRITE_CALLS,
  },
])(
  "applies a new Read grant to the next agent turn, not the one already running, and says so (from $from)",
  async ({ start, calls }) => {
    // Given a running turn that started without Read, and a cell that writes
    const query = stubQueries()
    writePermissions(start)
    await db.buffers.put({
      id: BUFFER,
      label: "Sample notebook",
      value: "",
      position: 0,
      notebookViewState: {
        cells: [{ id: "c", position: 0, value: "ORIGINAL" }],
      },
    })
    const socket = await connectLocalAgent()
    const live = mountLive(() =>
      Promise.resolve({
        success: false,
        queryCount: 0,
        results: [],
        denied: "Hidden without Read",
        deniedCode: "permission",
      }),
    )
    try {
      const steps: Array<string | undefined> = []
      const turn = startStoppableTurn(socket, null, "conv-1", (_, args) => {
        if (args?.failed !== undefined) steps.push(args.failed)
      })
      await turn.run("get_notebook_state", "read", { buffer_id: BUFFER })
      const refusals = async (when: string) => {
        steps.length = 0
        const agent: Array<string | undefined> = []
        for (const { name, args } of calls) {
          await turn.run(name, `${when}-${name}`, args)
          const result = resultOf(socket, `${when}-${name}`)
          expect(result?.isError).toBe(true)
          agent.push(result?.content[0].text.split("\n\n")[0])
        }
        return { agent, steps: [...steps] }
      }

      // When its calls are refused before and after the user grants Write
      const before = await refusals("before")
      await userEvent.click(screen.getByRole("button", { name: "Grant write" }))
      const after = await refusals("after")

      // Then only the later refusals say, to the agent and in the step, that
      // the grant starts with the next message
      expect(before).toEqual({
        agent: calls.map(({ refusal }) => `${refusal} ${ASK_FOR_GRANT}`),
        steps: calls.map(({ refusal }) => refusal),
      })
      const granted = calls.map(
        ({ refusal, permission }) =>
          `${refusal} The '${permission}' permission is granted, but it starts with the user's next message.`,
      )
      expect(after).toEqual({ agent: granted, steps: granted })
      expect(query).not.toHaveBeenCalled()

      // And the next turn has the grant
      turn.end()
      startStoppableTurn(socket)
      act(() => socket.receive(runQueryCall("granted", "SELECT 1")))
      await act(flush)
      expect(resultOf(socket, "granted")?.isError).toBe(false)
      expect(query).toHaveBeenCalledTimes(1)
    } finally {
      live.release()
    }
  },
)

it("refuses a running turn's next schema call once the user takes Schema access back", async () => {
  // Given a running turn that started with Schema access only and used it
  writePermissions({ grantSchemaAccess: true, read: false, write: false })
  const socket = await connectLocalAgent()
  const turn = startStoppableTurn(socket)
  await turn.run(SCHEMA_CALL.name, "before", SCHEMA_CALL.args)
  expect(resultOf(socket, "before")?.isError).toBe(false)

  // When the user takes Schema access back and the turn calls the tool again
  await userEvent.click(screen.getByRole("button", { name: "Revoke schema" }))
  await turn.run(SCHEMA_CALL.name, "after", SCHEMA_CALL.args)

  // Then the call is refused without waiting for the next message
  const after = resultOf(socket, "after")
  expect(after?.isError).toBe(true)
  expect(after?.content[0].text.split("\n\n")[0]).toBe(
    `${SCHEMA_CALL.refusal} ${ASK_FOR_GRANT}`,
  )
})

describe.each(bridgeTools.map(({ name }) => name))(
  "a %s call in flight when the user stops its turn",
  (name) => {
    it("leaves the permission notice for the next result that is sent", async () => {
      // Given the user granted write while a turn runs
      stubQueries()
      const socket = await connectLocalAgent()
      const turn = startStoppableTurn(socket)
      await userEvent.click(screen.getByRole("button", { name: "Grant write" }))

      // When a call of the turn is in flight as the user stops it, and the
      // next turn calls a tool
      act(() => {
        socket.receive(callOf(name, "in-flight"))
        turn.stop()
      })
      await act(flush)
      turn.end()
      startStoppableTurn(socket)
      act(() => socket.receive(runQueryCall("delivered", "SELECT 2")))
      await act(flush)

      // Then the stopped call gets no result, and the next one tells the
      // agent about the change
      expect(resultOf(socket, "in-flight")).toBeUndefined()
      expect(resultOf(socket, "delivered")?.content[0].text).toMatch(
        PERMISSIONS_NOTICE,
      )
    })
  },
)

it("leaves the permission notice for the next result when the bridge cancels a call", async () => {
  // Given the user granted write while the terminal agent's call runs
  stubQueries()
  const socket = await connectLocalAgent(false, { terminal: true })
  await userEvent.click(screen.getByRole("button", { name: "Grant write" }))
  // An agent working from the terminal names no conversation.
  const terminalCall = (requestId: string, sql: string) => {
    const { conversationId: _, ...call } = runQueryCall(requestId, sql)
    return call
  }

  // When the bridge cancels that call, and the agent calls again
  act(() => {
    socket.receive(terminalCall("cancelled", "SELECT 1"))
    socket.receive({ v, type: "cancel", requestId: "cancelled" })
  })
  await act(flush)
  act(() => socket.receive(terminalCall("delivered", "SELECT 2")))
  await act(flush)

  // Then the cancelled call gets no result, and the next one carries the notice
  expect(resultOf(socket, "cancelled")).toBeUndefined()
  expect(resultOf(socket, "delivered")?.content[0].text).toMatch(
    PERMISSIONS_NOTICE,
  )
})

it.each([
  ["the console's timer fires first", 15_000, "Timed out."],
  ["the bridge's timer fires first", 14_990, "Timed out."],
  ["the agent cancels it earlier", 10_000, "Cancelled."],
])(
  "names why a call was cut off when %s",
  async (_, cancelledAfterMs, outcome) => {
    // Given a call with a deadline that waits for the server
    vi.spyOn(questClient, "validateQuery").mockReturnValue(
      new Promise(() => undefined),
    )
    const socket = await connectLocalAgent()
    fakeTimeouts({ withDate: true })
    try {
      const ended: Array<string | undefined> = []
      startStoppableTurn(socket, null, "conv-1", (_, args) => {
        const reason = args?.failed ?? args?.cancelled
        if (reason !== undefined) ended.push(reason)
      })
      act(() =>
        socket.receive({
          ...callOf("validate_query", "slow", { query: "SELECT 1" }),
          deadlineMs: 15_000,
        }),
      )
      await act(flush)

      // When its time runs out, or the agent gives up on it
      await act(() => vi.advanceTimersByTimeAsync(cancelledAfterMs))
      act(() => socket.receive({ v, type: "cancel", requestId: "slow" }))
      await act(() => vi.advanceTimersByTimeAsync(15_000))

      // Then its step says so once, and the agent gets no late result
      expect(ended).toEqual([outcome])
      expect(resultOf(socket, "slow")).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  },
)

const NO_ACTIVE_TURN_CALL_RESULT = {
  v,
  type: "tool_result",
  content: [
    {
      type: "text",
      text: "NO_ACTIVE_TURN: tool calls in agent chat require an active turn; nothing ran.",
    },
  ],
  isError: true,
}

it("rejects chat-mode tool calls without an active turn or conversation binding without dispatching them", async () => {
  // Given a chat-mode bridge with None permissions, zero active turns, and a workspace
  const workspace = {
    createNotebook: vi.fn(),
    duplicateNotebook: vi.fn(),
    archiveTab: vi.fn(),
    restoreTab: vi.fn(),
    activateTab: vi.fn(),
    renameTab: vi.fn(),
    deleteTab: vi.fn(() => Promise.resolve()),
    activateNotebook: vi.fn(() => Promise.resolve(true)),
  }
  registerWorkspace(workspace)
  const query = stubQueries()
  writePermissions({ grantSchemaAccess: false, read: false, write: false })
  try {
    const socket = await connectLocalAgent()
    vi.mocked(dispatchMCPTool).mockClear()

    // When tool calls arrive on an unclaimed route (no conversationId) or an idle chat
    act(() => {
      socket.receive({
        v,
        type: "tool_call",
        requestId: "unclaimed-delete",
        name: "delete_tab",
        arguments: { buffer_id: 77 },
        deadlineMs: null,
      })
      socket.receive(callOf("delete_tab", "idle-delete", { buffer_id: 77 }))
    })
    await act(flush)

    // Then both fail closed without dispatching or mutating the workspace
    expect(resultOf(socket, "unclaimed-delete")).toEqual({
      ...NO_ACTIVE_TURN_CALL_RESULT,
      requestId: "unclaimed-delete",
    })
    expect(resultOf(socket, "idle-delete")).toEqual({
      ...NO_ACTIVE_TURN_CALL_RESULT,
      requestId: "idle-delete",
    })
    expect(dispatchMCPTool).not.toHaveBeenCalled()
    expect(workspace.deleteTab).not.toHaveBeenCalled()

    // And an unclaimed-route query during a restricted turn cannot bypass limitToTurn
    startStoppableTurn(socket)
    await userEvent.click(screen.getByRole("button", { name: "Grant write" }))
    act(() => {
      socket.receive({
        v,
        type: "tool_call",
        requestId: "unclaimed-query",
        name: "run_query",
        arguments: { sql: "SELECT 1", limit: null },
        deadlineMs: null,
      })
    })
    await act(flush)
    expect(resultOf(socket, "unclaimed-query")).toEqual({
      ...NO_ACTIVE_TURN_CALL_RESULT,
      requestId: "unclaimed-query",
    })
    expect(query).not.toHaveBeenCalled()
  } finally {
    unregisterWorkspace()
  }
})

describe.each(["chat", "terminal"])("a %s agent", (mode) => {
  it.each([
    ["write", "read", "INSERT INTO trades VALUES (1)", true],
    ["read", "schema", "SELECT 1", true],
    ["read", "schema", "SELECT 1", false],
    ["write", "schema", "SELECT 1", false],
    ["read", "none", "SELECT 1", false],
  ] as const)(
    "hears that %s is back after a call was refused with %s only (%s, called before: %s)",
    async (level, lowered, sql, calledBefore) => {
      // Given an agent connected with a permission
      stubQueries()
      vi.mocked(questClient).validateQuery.mockImplementation((query) =>
        Promise.resolve(
          query.startsWith("INSERT")
            ? { queryType: "INSERT" }
            : { query, columns: [], timestamp: -1 },
        ),
      )
      const permissions = {
        write: { grantSchemaAccess: true, read: true, write: true },
        read: { grantSchemaAccess: true, read: true, write: false },
        schema: { grantSchemaAccess: true, read: false, write: false },
        none: { grantSchemaAccess: false, read: false, write: false },
      }
      const button = {
        write: "Grant write",
        read: "Grant read",
        schema: "Revoke read",
        none: "Revoke schema",
      }
      const noticeOf = (name: typeof level | typeof lowered) => {
        const { grantSchemaAccess, read, write } = permissions[name]
        return `[Permissions updated since last call: grantSchemaAccess=${grantSchemaAccess}, read=${read}, write=${write}.]`
      }
      writePermissions(permissions[level])
      const terminal = mode === "terminal"
      const socket = await connectLocalAgent(false, { terminal })
      const query = async (requestId: string, sql: string) => {
        const { conversationId, ...call } = runQueryCall(requestId, sql)
        const turn = terminal ? null : startStoppableTurn(socket)
        act(() => socket.receive(terminal ? call : { ...call, conversationId }))
        await act(flush)
        turn?.end()
        return resultOf(socket, requestId)!.content[0].text
      }
      if (calledBefore) await query("first", "SELECT 1")

      // When the user lowers it, a call is refused, and the user grants it
      // again
      await userEvent.click(
        screen.getByRole("button", { name: button[lowered] }),
      )
      const refused = await query("refused", sql)
      await userEvent.click(screen.getByRole("button", { name: button[level] }))
      const granted = await query("granted", "SELECT 2")
      const later = await query("later", "SELECT 3")

      // Then both changes reach the agent, each once
      expect(refused).toMatch(/^PERMISSION_DENIED/)
      expect(refused).toContain(noticeOf(lowered))
      expect(granted.startsWith(noticeOf(level))).toBe(true)
      expect(later).not.toContain("Permissions updated")
    },
  )
})

it("resets the permission-change notice baseline on disconnect and new connection", async () => {
  // Given a terminal bridge paired with Read that already executed a call
  stubQueries()
  writePermissions({ grantSchemaAccess: true, read: true, write: false })
  const first = await connectLocalAgent(false, { terminal: true })
  const terminalQuery = (requestId: string, sql: string) => {
    const { conversationId: _, ...call } = runQueryCall(requestId, sql)
    return call
  }
  act(() => first.receive(terminalQuery("first-call", "SELECT 1")))
  await act(flush)
  expect(resultOf(first, "first-call")?.isError).toBe(false)

  // When the user disconnects, lowers permissions to Schema-only, connects a new
  // bridge (whose hello announces read=false), and restores Read before its first call
  await userEvent.click(
    screen.getByRole("button", { name: "Disconnect fake bridge" }),
  )
  await userEvent.click(screen.getByRole("button", { name: "Revoke read" }))
  await userEvent.click(
    screen.getByRole("button", { name: "Connect fake bridge" }),
  )
  const second = sockets.at(-1)!
  openBridge(second, { terminal: true })
  await userEvent.click(screen.getByRole("button", { name: "Grant read" }))

  act(() => second.receive(terminalQuery("reconnected-call", "SELECT 2")))
  await act(flush)

  // Then the new connection sees the permission change from its own hello baseline
  expect(resultOf(second, "reconnected-call")?.isError).toBe(false)
  expect(resultOf(second, "reconnected-call")?.content[0].text).toMatch(
    /^\[Permissions updated since last call: grantSchemaAccess=true, read=true, write=false\./,
  )
})
