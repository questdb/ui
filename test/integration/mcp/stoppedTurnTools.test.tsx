// @vitest-environment jsdom
import React from "react"
import { act, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import {
  chatServer,
  confirmAgentReconsent,
  editorAdapter,
  fixtures,
  gate,
  renderChat,
  settingsWithRead,
} from "../ai/support/chatHarness"
import { executeAIFlow } from "../../../src/utils/ai/executeAIFlow"
import type { StatusCallback } from "../../../src/utils/ai/aiAssistant"
import Dexie from "dexie"
import { NotebookWorkspaceBridge } from "../../../src/scenes/Editor/Notebook/NotebookWorkspaceBridge"
import { bufferStore, type Buffer } from "../../../src/store/buffers"
import { Button } from "../../../src/components/Button"
import type { AiAssistantSettings } from "../../../src/providers/LocalStorageProvider/types"
import { useMCPBridge } from "../../../src/providers/MCPBridgeProvider"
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
import {
  emitUserAction,
  getBufferActionSeq,
  signalUserEdit,
} from "../../../src/utils/notebooks/notebookAIBridge"
import { questClient } from "../../../src/utils/questdb/queryClient"
import { db } from "../../../src/store/db"
import { bridgeTools } from "../../../src/utils/tools/tools"
import { dispatchMCPTool } from "../../../src/utils/mcp/dispatchMCPTool"
import {
  STATE_NOT_FETCHED_MESSAGE,
  STATE_STALE_MESSAGE,
} from "../../../src/utils/notebooks/notebookToolMessages"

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
    mutate: (transition, options) => {
      try {
        if (options?.signal?.aborted) {
          return Promise.reject(new DOMException("Aborted", "AbortError"))
        }
        const out = transition(state.parts)
        if (out.parts !== state.parts) {
          state.parts = out.parts
          options?.onMutated?.()
        }
        return Promise.resolve(out.result)
      } catch (error) {
        return Promise.reject(error)
      }
    },
    mutateWithResultStatus: (transition, options) =>
      controller.mutate(
        (parts) => transition(parts, () => "unrequested"),
        options,
      ),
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
    waitForVariableOptions: () => Promise.resolve([]),
    flushChartSnapshots: () => Promise.resolve(),
  }
  registerController(controller)
  return {
    value: () => state.parts.cells[0].value,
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
  sockets.length = 0
  vi.stubGlobal("WebSocket", MemorySocket)
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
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
  const settings = JSON.parse(
    fixtures.getOpenAIConfiguredSettings()["ai.assistant.settings"],
  ) as AiAssistantSettings
  renderChat(
    "openai",
    <>
      {withWorkspace && <NotebookWorkspaceBridge />}
      <Probe />
    </>,
    { ...settings, selectedModel: LOCAL_AGENT_MODEL },
    { bridge: true, withEditor: withWorkspace },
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

it("drops the edit a stopped local-agent turn has in flight, and commits the next turn's", async () => {
  // Given a local-agent turn that edits a live notebook
  const socket = await connectLocalAgent()
  const live = mountLive()
  try {
    const turn = startStoppableTurn(socket, {
      bufferId: BUFFER,
      readSeq: getBufferActionSeq(BUFFER),
    })

    // When the user stops it with an edit pending
    act(() => {
      socket.receive(toolCall("before-stop", "BEFORE-STOP"))
      turn.stop()
    })
    await act(flush)

    // Then the edit does not land
    expect(socket.frames.some((f) => f.type === "agent_cancel")).toBe(true)
    expect(resultOf(socket, "before-stop")).toBeUndefined()
    expect(live.value()).toBe("ORIGINAL")

    // And once the agent ends the stopped turn, the next turn's edits commit again
    turn.end()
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

it("cancels the running query of a stopped local-agent turn", async () => {
  // Given a local-agent turn whose query is still running
  const query = stubQueries().mockImplementation((() => ({
    promise: new Promise(() => undefined),
    queryId: 41,
  })) as unknown as typeof questClient.queryRaw)
  const abortQuery = vi.spyOn(questClient, "abort").mockImplementation(() => {})
  const socket = await connectLocalAgent()
  const turn = startStoppableTurn(socket)
  act(() => {
    socket.receive(runQueryCall("running", "SELECT * FROM trades"))
  })
  await act(flush)
  expect(query).toHaveBeenCalledOnce()
  expect(abortQuery).not.toHaveBeenCalled()

  // When
  act(() => turn.stop())

  // Then
  expect(abortQuery).toHaveBeenCalledWith(41)
})

it("keeps the user's actions for the next result when a stopped turn's call is in flight", async () => {
  // Given the user added a cell to chat 1's notebook while chat 1's and
  // chat 2's local-agent turns run
  stubQueries()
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
  const turn = startStoppableTurn(socket)
  const other = startStoppableTurn(socket, null, "conv-2")
  emitUserAction({ kind: "user_added_cell", bufferId: BUFFER, cellId: "c2" })
  await other.run("run_query", "other-chat", { sql: "SELECT 3", limit: null })

  // When the stopped turn's call gets no result with the actions, and the
  // agent then asks again
  act(() => {
    socket.receive(runQueryCall("stopped", "SELECT 1"))
    turn.stop()
  })
  await act(flush)
  turn.end()
  startStoppableTurn(socket)
  act(() => {
    socket.receive(runQueryCall("delivered", "SELECT 2"))
  })
  await act(flush)

  // Then the delivered result still tells chat 1's agent about the new
  // cell, once, and chat 2's agent never hears of it
  expect(resultOf(socket, "stopped")).toBeUndefined()
  expect(resultOf(socket, "delivered")?.content[0].text).toContain(
    "added: [c2]",
  )
  act(() => socket.receive(runQueryCall("again", "SELECT 4")))
  await act(flush)
  for (const requestId of ["again", "other-chat"]) {
    expect(resultOf(socket, requestId)?.isError).toBe(false)
    expect(resultOf(socket, requestId)?.content[0].text).not.toContain("c2")
  }
})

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
  const end = () =>
    act(() => {
      socket.receive({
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

const tabRemovals = ["archive_tab", "delete_tab"]

it.each(tabRemovals)(
  "keeps the tab when the user stops %s while it looks the tab up",
  async (tool) => {
    // Given an agent that removes a saved tab
    const tab = { id: 2, label: "Disposable", value: "SELECT 2", position: 1 }
    const socket = await connectWithTab(tab)
    const turn = startStoppableTurn(socket)
    const { getById } = bufferStore
    vi.spyOn(bufferStore, "getById").mockImplementationOnce((id) =>
      getById(id).then((row) => {
        turn.stop()
        return row
      }),
    )

    // When the user stops it during the lookup
    await turn.run(tool, "stopped", { buffer_id: tab.id })
    turn.end()

    // Then the tab stays
    expect(resultOf(socket, "stopped")).toBeUndefined()
    expect(await db.buffers.get(tab.id)).toEqual(tab)

    // And a later turn can still remove it
    await startStoppableTurn(socket).run(tool, "retry", { buffer_id: tab.id })
    expect(resultOf(socket, "retry")?.isError).toBe(false)
    const row = await db.buffers.get(tab.id)
    expect(!row || row.archived).toBe(true)
  },
)

it.each([
  ["initial_read", false],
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

    // When Stop precedes release of the initial or commit transaction lookup,
    // interrupts update's own read, or lands when the transaction commits
    const { getById, update } = bufferStore
    let transactionalReads = 0
    vi.spyOn(bufferStore, "getById").mockImplementation((id) => {
      const tx = Dexie.currentTransaction
      const pending = getById(id)
      if (id !== target.buffer_id || !tx) return pending
      transactionalReads += 1
      if (stage === "committed" && transactionalReads === 1) {
        tx.on("complete", turn.stop)
      }
      const shouldStop =
        (stage === "initial_read" && transactionalReads === 1) ||
        (stage === "transaction" && transactionalReads === 2)
      if (!shouldStop) return pending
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
    if (stage === "initial_read" || stage === "transaction")
      expect(write).not.toHaveBeenCalled()
    const row = await db.buffers.get(target.buffer_id)
    expect(row?.notebookViewState?.cells.map((c) => c.value)).toEqual(
      saved ? ["Keep", "Added"] : ["Keep"],
    )
    expect(edit).toHaveBeenCalledTimes(saved ? 1 : 0)
  },
)

it("treats a turn stopped inside storeChange as aborted rather than persist_failed", async () => {
  // Given an agent that has read a background notebook
  const socket = await connectWithTab(backgroundNotebook)
  const failedSteps: string[] = []
  const turn = startStoppableTurn(socket, null, "conv-1", (_, args) => {
    if (args?.failed !== undefined) failedSteps.push(args.failed)
  })
  const target = { buffer_id: backgroundNotebook.id }
  await turn.run("get_notebook_state", "read", target)
  expect(resultOf(socket, "read")?.isError).toBe(false)

  // When Stop aborts the turn inside storeChange's transaction during update
  const { update } = bufferStore
  vi.spyOn(bufferStore, "update").mockImplementationOnce((...args) => {
    const pending = update(...args)
    turn.stop()
    return pending
  })
  const dispatch = vi.mocked(dispatchMCPTool)
  const nextResultIndex = dispatch.mock.calls.length
  await turn.run("apply_notebook_state", "apply-stopped", {
    ...target,
    cells: [{ id: "note", type: "markdown", value: "Should not persist" }],
  })
  const payload = await (dispatch.mock.results[nextResultIndex]
    ?.value as ReturnType<typeof dispatchMCPTool>)

  // Then the tool reports a clean abort (not persist_failed) and leaves storage intact
  expect(resultOf(socket, "apply-stopped")).toBeUndefined()
  expect(payload.isError).toBe(true)
  expect(payload.content[0].type).toBe("text")
  const text = payload.content[0].type === "text" ? payload.content[0].text : ""
  expect(text).not.toContain("persist_failed")
  expect(text).not.toContain("local storage")
  expect(JSON.parse(text.split("\n\n")[0])).toMatchObject({
    error_code: "aborted",
  })
  expect(failedSteps).toEqual([])
  const row = await db.buffers.get(target.buffer_id)
  expect(row?.notebookViewState?.cells.map((c) => c.value)).toEqual(["Keep"])
})

it.each(
  bridgeTools
    .filter(
      ({ name, mutatesWorkspace }) =>
        mutatesWorkspace && !tabRemovals.includes(name),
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

it.each(["local", "API"])(
  "requires a fresh read before one chat can overwrite another chat's saved edit (%s writer)",
  async (writer) => {
    // Given chat A read a background notebook before chat B edited it
    const socket = await connectWithTab(backgroundNotebook)
    const target = { buffer_id: backgroundNotebook.id }
    const cell = { ...target, cell_id: "note" }
    const saved = async () =>
      (await db.buffers.get(target.buffer_id))?.notebookViewState?.cells.map(
        (c) => c.value,
      )
    const first = startStoppableTurn(socket)
    await first.run("get_notebook_state", "read-a", target)
    expect(resultOf(socket, "read-a")?.content[0].text).toContain("Keep")
    first.end()
    const edit = { ...cell, value: "From B" }
    if (writer === "local") {
      const other = startStoppableTurn(socket, null, "conv-2")
      await other.run("get_notebook_state", "read-b", target)
      await other.run("update_cell", "edit-b", edit)
      expect(resultOf(socket, "edit-b")?.isError).toBe(false)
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
    expect(await saved()).toEqual(["From B"])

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
    expect(await saved()).toEqual(["From B"])
    await resumed.run("get_notebook_state", "fresh", target)
    expect(resultOf(socket, "fresh")?.content[0].text).toContain("From B")
    for (const value of ["First change", "Second change"]) {
      await resumed.run("update_cell", value, { ...cell, value })
      expect(resultOf(socket, value)?.isError).toBe(false)
      expect(await saved()).toEqual([value])
    }
    resumed.end()
  },
)

it("requires a new read after its result was replayed on a new connection", async () => {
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
  startStoppableTurn(socket)
  act(() => socket.receive(callOf("get_notebook_state", "original")))
  await waitFor(() => expect(resultOf(socket, "original")?.isError).toBe(false))
  signalUserEdit(BUFFER)
  await save("USER-EDIT")

  // When a refresh completes offline and the same bridge reconnects
  act(() => {
    socket.receive(callOf("get_notebook_state", "refresh"))
    socket.close(1006)
  })
  const refresh = vi.mocked(dispatchMCPTool).mock.results.at(-1)
    ?.value as ReturnType<typeof dispatchMCPTool>
  await act(() => refresh)
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"))
  })
  const resumed = sockets[1]
  openBridge(resumed, { resumed: true })
  await act(flush)
  act(() => resumed.receive(toolCall("edit", "AGENT-FROM-ORIGINAL")))
  await waitFor(() => expect(resultOf(resumed, "edit")).toBeDefined())

  // Then the replay, which the agent may not have, does not vouch for it
  expect(resultOf(resumed, "edit")?.isError).toBe(true)
  expect(resultOf(resumed, "edit")?.content[0].text).toContain(
    STATE_STALE_MESSAGE,
  )
  expect(await savedCell()).toBe("USER-EDIT")
  expect(resultOf(resumed, "refresh")?.content[0].text).toContain("USER-EDIT")

  // An uninterrupted fetch on the resumed connection permits the edit
  act(() => resumed.receive(callOf("get_notebook_state", "fresh")))
  await waitFor(() => expect(resultOf(resumed, "fresh")?.isError).toBe(false))
  act(() => resumed.receive(toolCall("retry", "UPDATED")))
  await waitFor(() => expect(resultOf(resumed, "retry")?.isError).toBe(false))
  expect(await savedCell()).toBe("UPDATED")
})

it.each(["nothing", "Read revoked", "Stop", "another workspace"] as const)(
  "sends a result that waits for a reconnect only while its call is live (%s)",
  async (change) => {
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
      await dispatched
    })

    // When something ends or limits the call before the bridge is back
    if (change === "Read revoked")
      await userEvent.click(screen.getByRole("button", { name: "Revoke read" }))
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
              change === "Read revoked"
                ? /^PERMISSION_REVOKED: /
                : /Sample notebook/,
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
  userLabel: "Schema access",
}
const READ_AND_WRITE_CALLS = [
  {
    name: "run_query",
    args: { sql: "SELECT 1", limit: null },
    refusal:
      "PERMISSION_DENIED: this SQL needs the 'read' permission to execute.",
    permission: "read",
    userLabel: "Read",
  },
  {
    name: "get_cell_image",
    args: { buffer_id: BUFFER, cell_id: "c" },
    refusal:
      "PERMISSION_DENIED: a picture of a chart shows query results, so get_cell_image needs the 'read' permission.",
    permission: "read",
    userLabel: "Read",
  },
  {
    name: "run_cell",
    args: { buffer_id: BUFFER, cell_id: "c" },
    refusal:
      "PERMISSION_DENIED: This cell contains a write statement and requires the 'write' permission.",
    permission: "write",
    userLabel: "Write",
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
        steps: calls.map(
          ({ userLabel }) => `Not allowed: ${userLabel} permission is off.`,
        ),
      })
      expect(after).toEqual({
        agent: calls.map(
          ({ refusal, permission }) =>
            `${refusal} The '${permission}' permission is granted, but it starts with the user's next message.`,
        ),
        steps: calls.map(
          ({ userLabel }) =>
            `Not allowed in this turn: ${userLabel} permission starts with your next message.`,
        ),
      })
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

it.each([
  { cutOff: "the user stops a chat turn", terminal: false },
  { cutOff: "the bridge cancels a terminal agent's call", terminal: true },
])(
  "leaves the permission notice for the next result when $cutOff",
  async ({ terminal }) => {
    // Given the user granted write while an agent works
    stubQueries()
    const socket = await connectLocalAgent(false, { terminal })
    const turn = terminal ? null : startStoppableTurn(socket)
    await userEvent.click(screen.getByRole("button", { name: "Grant write" }))
    // An agent working from the terminal names no conversation.
    const call = (requestId: string) => {
      const { conversationId, ...unbound } = runQueryCall(requestId, "SELECT 1")
      return terminal ? unbound : { ...unbound, conversationId }
    }

    // When its call is cut off, and it calls again
    act(() => {
      socket.receive(call("cut-off"))
      if (turn) turn.stop()
      else socket.receive({ v, type: "cancel", requestId: "cut-off" })
    })
    await act(flush)
    if (turn) {
      turn.end()
      startStoppableTurn(socket)
    }
    act(() => socket.receive(call("delivered")))
    await act(flush)

    // Then the first call gets no result, and the next one carries the notice
    expect(resultOf(socket, "cut-off")).toBeUndefined()
    expect(resultOf(socket, "delivered")?.content[0].text).toMatch(
      PERMISSIONS_NOTICE,
    )
  },
)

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
    // The chat harness already fakes Date, and Vitest keeps the first
    // fake-timer setup, so faking the timeouts needs the real timers back.
    vi.useRealTimers()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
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
  // Given a chat-mode bridge with None permissions, and zero active turns
  const query = stubQueries()
  writePermissions({ grantSchemaAccess: false, read: false, write: false })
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

  // Then both fail closed without dispatching
  expect(resultOf(socket, "unclaimed-delete")).toEqual({
    ...NO_ACTIVE_TURN_CALL_RESULT,
    requestId: "unclaimed-delete",
  })
  expect(resultOf(socket, "idle-delete")).toEqual({
    ...NO_ACTIVE_TURN_CALL_RESULT,
    requestId: "idle-delete",
  })
  expect(dispatchMCPTool).not.toHaveBeenCalled()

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
