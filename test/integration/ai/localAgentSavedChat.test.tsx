// @vitest-environment jsdom
import React from "react"
import { act, cleanup, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { decompressSync, strFromU8 } from "fflate"
import { expect, it, vi } from "vitest"
import {
  chatServer,
  editorAdapter,
  fixtures,
  getAllByHook,
  getByHook,
  installFakeSqlEditor,
  openChat,
  queryByHook,
  renderChat,
  seedChat,
  sendMessage,
  settingsWithRead,
  waitForAgentPrompt,
} from "./support/chatHarness"
import { dispatchedFirst } from "./support/dispatchedFirst"
import { useAIConversationActions } from "../../../src/providers/AIConversationProvider"
import { REJECTION_NOTE } from "../../../src/providers/AIConversationProvider/utils"
import {
  useEditor,
  type EditorContext,
} from "../../../src/providers/EditorProvider"
import { bufferStore } from "../../../src/store/buffers"
import { LocalAgentChatLauncher } from "../../../src/scenes/Layout/LocalAgentChatLauncher"
import Editor from "../../../src/scenes/Editor"
import { createQueryKey } from "../../../src/scenes/Editor/Monaco/utils"
import { aiConversationStore } from "../../../src/store/aiConversations"
import { emitLocalAgentPairedViaLink } from "../../../src/utils/localAgent/localAgentPairing"
import type { AiAssistantSettings } from "../../../src/providers/LocalStorageProvider/types"
import type { ConversationMessage } from "../../../src/providers/AIConversationProvider/types"
import { AIOperationStatus } from "../../../src/providers/AIStatusProvider"
import { db } from "../../../src/store/db"
import {
  LocalAgentChannel,
  registerLocalAgentChannel,
  unregisterLocalAgentChannel,
} from "../../../src/utils/localAgent/localAgentChannel"
import { priorConversationFor } from "../../../src/utils/localAgent/priorConversation"
import type {
  AgentInboundMessage,
  AgentOutboundMessage,
  AgentUpdate,
} from "../../../src/utils/localAgent/protocol"
import type { MCPBridgeClient } from "../../../src/utils/mcp/MCPBridgeClient"
import { EXPECTED_MCP_VERSION } from "../../../src/utils/mcp/protocolVersion"

// The editor's chart library reads the pixel ratio at import time.
vi.hoisted(() => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }))
})
const bridge = vi.hoisted(() => ({ channel: null as LocalAgentChannel | null }))
vi.mock("../../../src/utils/localAgent/LocalAgentContext", async (load) => ({
  ...(await load<
    typeof import("../../../src/utils/localAgent/LocalAgentContext")
  >()),
  useLocalAgent: () => bridge.channel?.getSnapshot() ?? null,
  useLocalAgentChannel: () => bridge.channel,
  useLocalAgentTransportReady: () =>
    bridge.channel?.isTransportReady() ?? false,
}))

const localAgentSettings = {
  ...(JSON.parse(
    fixtures.getOpenAIConfiguredSettings()["ai.assistant.settings"],
  ) as AiAssistantSettings),
  selectedModel: "local-agent",
}

const mockAgent = (
  access?: Partial<{ canRead: boolean; canAccessSchema: boolean }>,
  id = "claude",
) => {
  const sent: AgentInboundMessage[] = []
  let deliver!: (message: AgentOutboundMessage) => void
  const client = {
    canSendAgentMessage: () => true,
    on: (event: string, handler: typeof deliver) => {
      if (event === "agentMessage") deliver = handler
      return () => undefined
    },
    sendAgentMessage: (message: AgentInboundMessage) => {
      sent.push(message)
      return true
    },
  } as unknown as MCPBridgeClient
  const channel = new LocalAgentChannel(client, {
    info: { id, label: "Mock local agent", cwd: "/tmp" },
    ...(access?.canRead !== undefined && { canRead: () => access.canRead! }),
    ...(access?.canAccessSchema !== undefined && {
      canAccessSchema: () => access.canAccessSchema!,
    }),
    onNotebookRead: vi.fn(),
  })
  bridge.channel = channel
  registerLocalAgentChannel(channel)
  deliver({
    v: EXPECTED_MCP_VERSION,
    type: "agent_status",
    state: "ready",
    config: null,
    error: null,
  })
  return {
    sent,
    deliver: dispatchedFirst(deliver),
    sessionId: channel.sessionId,
    tool: (id: string) => channel.captureToolRequest(client, id),
    dispose: () => {
      unregisterLocalAgentChannel(channel)
      bridge.channel = null
      channel.dispose()
    },
  }
}

const lines = (name: string) =>
  Array.from({ length: 40 }, (_, line) => `${name} line ${line}`).join("\n")
const OUTPUT = lines("app.log")
const OLD_TEXT = lines("old app.ts")
const NEW_TEXT = lines("new app.ts")
const IMAGE = `iVBORw0KGgo${"QUJD".repeat(256)}`
const REPLY_TEXT = "Here is the chart of the trades:"
const REPLY = `${REPLY_TEXT}\n\n![chart](data:image/png;base64,${IMAGE})`

// The chat's compressed transcript, as IndexedDB holds it.
const savedTranscript = async (conversationId: string) => {
  const row = await db.ai_conversation_messages.get(conversationId)
  return row ? strFromU8(decompressSync(row.data)) : ""
}
const occurrences = (text: string, part: string) =>
  text.split(JSON.stringify(part).slice(1, -1)).length - 1

it.each(["before dispatch", "during the reply"])(
  "delivers a paired tab's earlier turn once when saved %s",
  async (timing) => {
    // Given a chat open in both tabs and a pending API exchange in the other tab
    const chat = await seedChat("Trees")
    const base = await aiConversationStore.openMessages(chat.id)
    const saveExchange = () =>
      aiConversationStore.saveMessages(
        chat.id,
        [
          ...base,
          {
            id: "q",
            role: "user",
            content: "Name the tree.",
            timestamp: 2,
            readAccess: "restricted",
            schemaAccess: "restricted",
          },
          {
            id: "a",
            role: "assistant",
            content: "Juniper 723",
            timestamp: 3,
            readAccess: "restricted",
            schemaAccess: "restricted",
          },
        ],
        { basedOn: base },
      )
    const agent = mockAgent()
    try {
      renderChat("openai", undefined, localAgentSettings)
      await openChat()
      await screen.findByText("Question about Trees")
      if (timing === "before dispatch")
        await act(async () => {
          await saveExchange()
        })

      // When the agent answers, the paired exchange may be merged ahead of its reply
      const prompts = () => agent.sent.filter((m) => m.type === "agent_prompt")
      for (let i = 0; i < 3; i++) {
        await sendMessage("Continue " + i)
        await waitFor(() => expect(prompts()).toHaveLength(i + 1))
        if (i === 0 && timing === "during the reply")
          await act(async () => {
            await saveExchange()
          })
        const { v, turnId, conversationId } = prompts()[i]
        act(() =>
          agent.deliver({
            v,
            turnId,
            conversationId,
            type: "agent_turn_end",
            result: {
              outcome: "completed",
              stopReason: "end_turn",
              usage: null,
            },
          }),
        )
        await waitFor(() =>
          expect(getByHook("chat-window-history")).toBeEnabled(),
        )
      }

      // Then the next eligible prompt includes the new exchange, without replaying it
      expect(
        prompts().map((m) => JSON.stringify(m.prompt).includes("Juniper 723")),
      ).toEqual(
        timing === "before dispatch"
          ? [true, false, false]
          : [false, true, false],
      )
    } finally {
      agent.dispose()
    }
  },
)

it.each(["clean", "dirty"])(
  "keeps a paired tab's saved turn when the original %s chat reopens and switches away",
  async (state) => {
    // Given the original tab keeps the latest chat selected behind its closed drawer
    chatServer("openai", [
      fixtures.createFinalResponse("openai", "Three trades."),
    ])
    let original!: ReturnType<typeof useAIConversationActions>
    const Capture = () => {
      original = useAIConversationActions()
      return null
    }
    const first = renderChat("openai", <Capture />)
    await openChat()
    await sendMessage("Count the trades")
    await waitFor(async () =>
      expect(await aiConversationStore.getAllMetas()).toHaveLength(1),
    )
    const [chat] = await aiConversationStore.getAllMetas()
    await waitFor(async () =>
      expect(await savedTranscript(chat.id)).toContain("Three trades."),
    )
    await userEvent.click(getByHook("chat-window-close"))
    const local: ConversationMessage = {
      id: "local",
      role: "user",
      content: "Another question",
      timestamp: Date.now(),
      images: [{ mimeType: "image/png", data: "iVBORw0KGgo=" }],
    }
    if (state === "dirty") act(() => original.addMessage(local))

    // When a link automatically opens that chat in another tab and the agent answers
    const agent = mockAgent()
    const second = renderChat("openai", <LocalAgentChatLauncher />)
    try {
      act(emitLocalAgentPairedViaLink)
      await screen.findByText("Three trades.")
      await sendMessage("Plot the trades")
      const prompt = await waitForAgentPrompt(agent.sent)
      const { v, conversationId, turnId } = prompt
      expect(conversationId).toBe(chat.id)
      act(() => {
        agent.deliver({
          v,
          conversationId,
          turnId,
          type: "agent_update",
          update: { kind: "message_chunk", messageId: "reply", text: REPLY },
        })
        agent.deliver({
          v,
          conversationId,
          turnId,
          type: "agent_turn_end",
          result: { outcome: "completed", stopReason: "end_turn", usage: null },
        })
      })
      await waitFor(async () =>
        expect(
          (await aiConversationStore.getMessages(chat.id)).at(-1)?.content,
        ).toBe(REPLY),
      )
    } finally {
      second.unmount()
      agent.dispose()
    }

    // Then reopening refreshes only a clean view, and leaving keeps both tabs' work
    const saved = await aiConversationStore.getMessages(chat.id)
    expect(
      saved.map((message) => message.displayUserMessage ?? message.content),
    ).toEqual(["Count the trades", "Three trades.", "Plot the trades", REPLY])
    const meta = await aiConversationStore.getMeta(chat.id)
    await openChat()
    if (state === "clean") {
      expect(await screen.findByRole("img", { name: "chart" })).toHaveAttribute(
        "src",
        `data:image/png;base64,${IMAGE}`,
      )
    } else {
      expect(screen.getByText("Another question")).toBeVisible()
    }
    await userEvent.click(screen.getByRole("button", { name: "New chat" }))
    await waitFor(() => expect(getByHook("chat-blank-state")).toBeVisible())
    first.unmount()
    db.close()
    await db.open()
    expect(await aiConversationStore.getMessages(chat.id)).toEqual(
      state === "clean" ? saved : [...saved, local],
    )
    if (state === "clean")
      expect(await aiConversationStore.getMeta(chat.id)).toEqual(meta)
  },
)

const checkCanonicalSQL = async (
  agent: ReturnType<typeof mockAgent>,
  conversationId: string,
  currentSQL: string,
) => {
  await sendMessage("Which query should I use?")
  const prompt = await waitForAgentPrompt(agent.sent)
  const [block] = prompt.prompt
  expect(block.type === "text" && block.text).toMatch(
    new RegExp(`Current canonical SQL.*\n${currentSQL}\n`),
  )
  act(() =>
    agent.deliver({
      v: prompt.v,
      conversationId,
      turnId: prompt.turnId,
      type: "agent_turn_end",
      result: { outcome: "completed", stopReason: "end_turn", usage: null },
    }),
  )
  await waitFor(() => expect(getByHook("chat-window-history")).toBeEnabled())
}

it.each(["bound", "unbound"])(
  "rejects a later proposal without reverting the %s chat's canonical SQL",
  async (binding) => {
    // Given two alternatives based on the same original query
    const bound = binding === "bound"
    const buffer = { id: 42, label: "Query", value: "SELECT 1", position: 0 }
    editorAdapter.overrides = {
      buffers: [buffer],
      activeBuffer: buffer,
      applyAISQLChange: ({ newSQL }) => {
        buffer.value = newSQL
        return { success: true, finalQueryKey: createQueryKey(newSQL, 0) }
      },
    }
    const chat = await seedChat("Alternatives", {
      ...(bound && {
        bufferId: buffer.id,
        queryKey: createQueryKey(buffer.value, 0),
      }),
      currentSQL: "SELECT 3",
      messages: [2, 3].flatMap((n) => [
        {
          id: `q${n}`,
          role: "user" as const,
          content: `Select ${n}`,
          timestamp: n * 2,
        },
        {
          id: `a${n}`,
          role: "assistant" as const,
          content: `Suggestion ${n}`,
          timestamp: n * 2 + 1,
          sql: `SELECT ${n}`,
          previousSQL: buffer.value,
        },
      ]),
    })
    const agent = mockAgent({ canRead: true, canAccessSchema: true })
    try {
      renderChat("openai", undefined, localAgentSettings)
      await openChat()
      await waitFor(() =>
        expect(getByHook("message-action-reject")).toBeEnabled(),
      )

      // When the bound chat applies the first proposal before rejecting the second
      if (bound) {
        await userEvent.click(getByHook("message-action-apply"))
        await waitFor(() =>
          expect(getByHook("diff-status-accepted")).toBeVisible(),
        )
      }
      await userEvent.click(getByHook("message-action-reject"))
      await waitFor(() =>
        expect(getByHook("diff-status-rejected")).toBeVisible(),
      )

      // Then the key, badge and next prompt agree, but the diff keeps its baseline
      const currentSQL = bound ? "SELECT 2" : "SELECT 1"
      const meta = await aiConversationStore.getMeta(chat.id)
      expect(meta?.queryKey).toBe(
        bound ? createQueryKey(currentSQL, 0) : undefined,
      )
      if (bound)
        expect(getByHook("chat-context-badge")).toHaveTextContent(currentSQL)
      expect((await aiConversationStore.getMessages(chat.id))[3]).toMatchObject(
        { previousSQL: "SELECT 1", isRejected: true },
      )
      await checkCanonicalSQL(agent, chat.id, currentSQL)
      expect(meta?.currentSQL).toBe(currentSQL)
    } finally {
      agent.dispose()
    }
  },
)

it.each([
  ["accept", "reject", "Accepted", "SELECT 42"],
  ["accept", "Escape", "Accepted", "SELECT 42"],
  ["reject", "accept", "Rejected", "SELECT 10"],
  ["accept", "concurrent accept", "Accepted", "SELECT 42"],
] as const)(
  "keeps the first %s over a competing %s in the editor, drawer and next agent prompt",
  async (first, stale, status, currentSQL) => {
    // Given two drawers with the same pending SQL suggestion
    const buffer = { id: 42, label: "Query", value: "SELECT 10", position: 0 }
    await db.buffers.put(buffer)
    await bufferStore.setActiveId(buffer.id)
    const mount = async (preview = false) => {
      let editor!: EditorContext
      let actions!: ReturnType<typeof useAIConversationActions>
      const Capture = () => {
        editor = useEditor()
        actions = useAIConversationActions()
        return preview ? <Editor /> : null
      }
      const drawer = renderChat("openai", <Capture />, undefined, {
        withEditor: true,
      })
      await waitFor(() =>
        expect(editor?.activeBuffer.id).toBe(preview ? 43 : buffer.id),
      )
      const model = installFakeSqlEditor(editor, {
        shownText: buffer.value,
        tabOf: () => buffer.label,
      })
      await openChat()
      return {
        ...drawer,
        ...model,
        actions: () => actions,
        editorRef: editor.editorRef,
      }
    }
    const chat = await seedChat("SQL refinement", {
      bufferId: buffer.id,
      queryKey: createQueryKey(buffer.value, 0),
      currentSQL: buffer.value,
      messages: [],
    })
    chatServer("openai", [
      fixtures.createToolCallResponse("openai", "suggest_query", {
        query: "SELECT 42",
      }),
      fixtures.createFinalResponse("openai", "Try this."),
    ])
    const original = await mount()
    await sendMessage("Select 42")
    await waitFor(async () =>
      expect(
        (await aiConversationStore.getMessages(chat.id)).at(-1)?.content,
      ).toBe("Try this."),
    )
    if (stale === "Escape") {
      editorAdapter.wrap = ({ editorRef }) =>
        editorRef === original.editorRef
          ? {}
          : {
              activeBuffer: {
                ...buffer,
                id: 43,
                isPreviewBuffer: true,
                previewContent: {
                  type: "diff",
                  original: buffer.value,
                  modified: "SELECT 42;",
                  conversationId: chat.id,
                },
              },
            }
    }
    const other = await mount(stale === "Escape")
    await waitFor(() => {
      expect(getAllByHook("message-action-reject")).toHaveLength(2)
      expect(other.actions().getConversationMeta(chat.id)?.bufferId).toBe(
        buffer.id,
      )
    })

    const pending = await aiConversationStore.getMessages(chat.id)
    const params = {
      conversationId: chat.id,
      messageId: pending.find(
        (message) => message.role === "assistant" && message.sql,
      )!.id,
    }
    // Both a missing editor and a newer edit must leave the decision available.
    if (stale === "reject") {
      const editor = other.editorRef.current!
      other.editorRef.current = null
      await act(async () => {
        expect(await other.actions().acceptSuggestion(params)).toBe(false)
        other.editorRef.current = editor
        const accepting = other.actions().acceptSuggestion(params)
        editor.executeEdits("typing", [
          {
            range: {
              startLineNumber: 1,
              startColumn: 10,
              endLineNumber: 1,
              endColumn: 10,
            },
            text: "0",
          },
        ])
        expect(await accepting).toBe(false)
      })
      expect(await aiConversationStore.getMessages(chat.id)).toEqual(pending)
    }

    // When another drawer tries the same suggestion during or after the first save
    if (stale === "concurrent accept") {
      await act(async () => {
        expect(
          await Promise.all([
            original.actions().acceptSuggestion(params),
            other.actions().acceptSuggestion(params),
          ]),
        ).toEqual([true, false])
      })
    } else {
      await userEvent.click(getAllByHook(`message-action-${first}`)[0])
    }
    await waitFor(async () =>
      expect(
        (await aiConversationStore.getMessages(chat.id)).at(-1)?.content,
      ).toContain(`User ${first}ed`),
    )
    const winner = await aiConversationStore.getMeta(chat.id)
    const messages = await aiConversationStore.getMessages(chat.id)
    if (stale === "Escape") {
      act(() => getByHook("diff-reject-button").focus())
      await userEvent.keyboard("{Escape}")
    } else if (stale !== "concurrent accept") {
      await userEvent.click(getByHook(`message-action-${stale}`))
    }

    // Then the stale drawer refreshes and a fresh session sees the same SQL
    await waitFor(async () => {
      expect(await aiConversationStore.getMeta(chat.id)).toEqual(winner)
      expect(getAllByHook("inline-diff-container")[1]).toHaveTextContent(status)
    })
    expect(original.shownText()).toBe(
      first === "accept" ? "SELECT 42;" : buffer.value,
    )
    expect(messages).toHaveLength(pending.length + 1)
    expect(other.shownText()).toBe(
      stale === "reject" ? "SELECT 100" : buffer.value,
    )
    expect(other.changes).toEqual(stale === "reject" ? ["edit Query"] : [])
    other.unmount()
    original.unmount()
    db.close()
    await db.open()
    expect(await aiConversationStore.getMeta(chat.id)).toEqual(winner)
    expect(winner).toMatchObject({
      currentSQL,
      queryKey: createQueryKey(currentSQL, 0),
    })
    expect(await aiConversationStore.getMessages(chat.id)).toEqual(messages)
    const agent = mockAgent({ canRead: true, canAccessSchema: true })
    try {
      renderChat("openai", undefined, localAgentSettings)
      await openChat()
      expect(getByHook("inline-diff-container")).toHaveTextContent(status)
      await checkCanonicalSQL(agent, chat.id, currentSQL)
    } finally {
      agent.dispose()
    }
  },
)

it("keeps Retry and marks only the cut query as not finished after Stop and reload", async () => {
  // Given two queries in one activity group, only the first completed
  const agent = mockAgent()
  try {
    const mounted = renderChat("openai", undefined, localAgentSettings)
    await openChat()
    await sendMessage("Run two queries")
    const prompt = await waitForAgentPrompt(agent.sent)
    const { v, conversationId, turnId } = prompt
    const first = agent.tool(conversationId)
    const second = agent.tool(conversationId)
    if (!first || first.stopped || !second || second.stopped)
      throw new Error("Expected live tools")
    const query = AIOperationStatus.RunningQuery
    act(() => {
      first.setStatus(query, { content: "SELECT 1" })
      first.setStatus(query, { content: "SELECT 1", ended: true })
      second.setStatus(query, { content: "SELECT 2" })
    })

    // When the user stops the agent
    await userEvent.click(getByHook("chat-stop-button"))
    const checkStopped = async () => {
      expect(getByHook("chat-message-error")).toHaveTextContent(
        "Operation has been cancelled",
      )
      expect(getByHook("retry-button")).toBeEnabled()
      await userEvent.click(getByHook("assistant-mode-processing-collapsed"))
      const group = getByHook("assistant-mode-running-query")
      expect(group.querySelector("[data-state]")).toHaveAttribute(
        "data-state",
        "open",
      )
      await userEvent.click(group)
      expect(screen.getByText("SELECT 1").parentElement).not.toHaveTextContent(
        "Not finished",
      )
      expect(screen.getByText("SELECT 2").parentElement).toHaveTextContent(
        "Not finished",
      )
    }

    // Then the unfinished call stays open, including after reopening the saved chat
    await checkStopped()
    act(() =>
      agent.deliver({
        v,
        conversationId,
        turnId,
        type: "agent_turn_end",
        result: { outcome: "completed", stopReason: "cancelled", usage: null },
      }),
    )
    await waitFor(async () =>
      expect(await savedTranscript(conversationId)).toContain(
        '"interrupted":"cancelled"',
      ),
    )
    mounted.unmount()
    renderChat("openai", undefined, localAgentSettings)
    await openChat()
    await checkStopped()
  } finally {
    agent.dispose()
  }
})

it("keeps an agent turn's image, tool output and diff out of the saved transcript, with its reply once, and reopens the chat with them", async () => {
  const { sent, deliver, dispose } = mockAgent()
  try {
    // Given
    const mounted = renderChat("openai", undefined, localAgentSettings)
    await openChat()
    await sendMessage("Chart the trades")
    const prompt = await waitForAgentPrompt(sent)
    const { v, conversationId, turnId } = prompt
    const update = (agentUpdate: AgentUpdate) =>
      deliver({
        v,
        conversationId,
        turnId,
        type: "agent_update",
        update: agentUpdate,
      })

    // When
    await act(async () => {
      await Promise.resolve()
      update({
        kind: "tool_call",
        toolCallId: "run",
        title: "cat app.log",
        name: "Bash",
        toolKind: "execute",
        status: "in_progress",
        content: [{ type: "text", text: OUTPUT }],
      })
      update({
        kind: "tool_call_update",
        toolCallId: "run",
        title: null,
        status: "completed",
        error: null,
        content: null,
      })
      update({
        kind: "tool_call",
        toolCallId: "edit",
        title: "Edit src/app.ts",
        name: "Edit",
        toolKind: "edit",
        status: "in_progress",
        content: [
          {
            type: "diff",
            path: "src/app.ts",
            oldText: OLD_TEXT,
            newText: NEW_TEXT,
          },
        ],
      })
      update({
        kind: "tool_call_update",
        toolCallId: "edit",
        title: null,
        status: "completed",
        error: null,
        content: null,
      })
      update({ kind: "message_chunk", messageId: "reply", text: REPLY })
    })
    act(() => {
      deliver({
        v,
        conversationId,
        turnId,
        type: "agent_turn_end",
        result: { outcome: "completed", stopReason: "end_turn", usage: null },
      })
    })

    // Then
    await waitFor(async () =>
      expect(await savedTranscript(conversationId)).toContain(REPLY_TEXT),
    )
    const transcript = await savedTranscript(conversationId)
    for (const payload of [OUTPUT, OLD_TEXT, NEW_TEXT, IMAGE])
      expect(occurrences(transcript, payload)).toBe(0)
    expect(occurrences(transcript, REPLY_TEXT)).toBe(1)
    const answer = (JSON.parse(transcript) as ConversationMessage[]).find(
      (message) => message.role === "assistant",
    )
    const responseSteps = answer?.operationHistory?.filter(
      (step) => step.type === AIOperationStatus.GeneratingResponse,
    )
    expect(responseSteps).toEqual([
      expect.objectContaining({
        contentSlices: [{ messageId: answer?.id, start: 0, end: REPLY.length }],
      }),
    ])
    expect(responseSteps?.[0]).not.toHaveProperty("content")

    // When
    mounted.unmount()
    renderChat("openai", undefined, localAgentSettings)
    await openChat()

    // Then
    const image = await screen.findByRole("img", { name: "chart" })
    expect(image).toHaveAttribute("src", `data:image/png;base64,${IMAGE}`)
    expect(getByHook("chat-response-content")).toHaveTextContent(REPLY_TEXT)
    await userEvent.click(
      screen.getByRole("button", { name: "Show what cat app.log did" }),
    )
    expect(getByHook("agent-tool-output").textContent).toBe(OUTPUT)
    await userEvent.click(
      screen.getByRole("button", { name: "Show what Edit src/app.ts did" }),
    )
    const diff = getByHook("agent-tool-diff")
    expect(diff).toHaveTextContent("app.ts")
    expect(
      Array.from(diff.querySelectorAll("pre"), (pre) => pre.textContent),
    ).toEqual([OLD_TEXT, NEW_TEXT])
  } finally {
    dispose()
  }
})

it("sends nothing from an existing chat until the agent's access is stored, and keeps what the user typed", async () => {
  // Given a chat with a failed question, and no storage left
  const { id } = await seedChat("Trades", {
    messages: [
      { id: "q", role: "user", content: "Count trades", timestamp: 1 },
      {
        id: "a",
        role: "assistant",
        content: null,
        error: "Connection lost",
        timestamp: 2,
      },
    ],
  })
  const agent = mockAgent({ canRead: true, canAccessSchema: true })
  const prompts = () => agent.sent.filter(({ type }) => type === "agent_prompt")
  try {
    renderChat("openai", undefined, localAgentSettings)
    await openChat()
    await waitFor(() => expect(getByHook("retry-button")).toBeEnabled())
    const storage = vi
      .spyOn(IDBObjectStore.prototype, "put")
      .mockImplementation(() => {
        throw new DOMException("Quota exceeded", "QuotaExceededError")
      })

    // When the user retries it, then types another message
    await userEvent.click(getByHook("retry-button"))
    expect(
      await screen.findByText(
        "Browser storage is full. The latest changes in this chat could not be saved.",
      ),
    ).toBeVisible()
    expect(getByHook("chat-message-error")).toHaveTextContent("Connection lost")
    await sendMessage("Plot trades")

    // Then the message waits for the user, and the agent received neither
    await waitFor(() =>
      expect(getByHook("chat-queued-message")).toHaveTextContent(
        "Plot tradesEditQueued message held. Choose Edit to restore it",
      ),
    )
    expect(prompts()).toEqual([])

    // And once storage has room, the access is stored before the prompt goes out
    storage.mockRestore()
    await userEvent.click(getByHook("retry-button"))
    await waitForAgentPrompt(agent.sent)
    expect(await aiConversationStore.getMeta(id)).toMatchObject({
      localAgentHadReadAccess: true,
      localAgentHadSchemaAccess: true,
    })
  } finally {
    agent.dispose()
  }
})

it.each([
  { replaced: "the agent already has", dispatched: true },
  { replaced: "goes along with the next one", dispatched: false },
])(
  "saves that a replaced message arrived before the next answer ends, when it $replaced",
  async ({ dispatched }) => {
    // Given a message the user replaces before the agent's first update
    const agent = mockAgent()
    try {
      renderChat("openai", undefined, localAgentSettings)
      await openChat()
      await sendMessage("Delete the old cells")
      const replaced = await waitForAgentPrompt(agent.sent)
      const { v, conversationId } = replaced
      await sendMessage("Keep them, list the tables")
      await userEvent.click(getByHook("chat-queued-send-now"))
      await waitFor(() =>
        expect(agent.sent).toContainEqual(
          expect.objectContaining({ type: "agent_cancel" }),
        ),
      )

      // When the agent ends that turn and starts on the next message
      act(() =>
        agent.deliver({
          v,
          conversationId,
          turnId: replaced.turnId,
          type: "agent_turn_end",
          result: {
            outcome: "completed",
            stopReason: "cancelled",
            usage: null,
            ...(!dispatched && { dispatched }),
          },
        }),
      )
      const prompts = () =>
        agent.sent.filter((frame) => frame.type === "agent_prompt")
      await waitFor(() => expect(prompts()).toHaveLength(2))
      const next = prompts()[1]
      expect(JSON.stringify(next)).toContain("Keep them")
      expect(JSON.stringify(next).includes("Delete the old cells")).toBe(
        !dispatched,
      )
      act(() =>
        agent.deliver({
          v,
          conversationId,
          turnId: next.turnId,
          type: "agent_update",
          update: { kind: "thought_chunk", text: "Listing." },
        }),
      )

      // Then a page reloaded now has the message, and does not send it again
      await waitFor(async () => {
        const saved = await aiConversationStore.getMessages(conversationId)
        expect(saved.map(({ content }) => content)).toEqual([
          expect.stringContaining("Delete the old cells"),
          null,
          expect.stringContaining("Keep them, list the tables"),
        ])
        expect(
          priorConversationFor(saved, agent.sessionId, {
            canRead: true,
            canAccessSchema: true,
          }).text,
        ).toBeNull()
      })
    } finally {
      agent.dispose()
    }
  },
)

const reloadStates = [
  { state: "before the agent got it", received: false },
  { state: "while the agent has it, without any output yet", received: true },
]

it.each(
  ["first", "later", "retried"].flatMap((kind) =>
    reloadStates.map((state) => ({ kind, ...state })),
  ),
)(
  "gives the agent a chat's $kind message once when the page reloads $state",
  async ({ kind, received }) => {
    // Given a page that reloads while a message of the chat has no answer yet
    const page = mockAgent()
    const view = renderChat("openai", undefined, localAgentSettings)
    await openChat()
    const prompts = () =>
      page.sent.filter((frame) => frame.type === "agent_prompt")
    const earlier = kind === "later" ? ["Hello", null] : []
    if (kind !== "first") {
      await sendMessage(earlier[0] ?? "Use the sample table")
      const { v, conversationId, turnId } = await waitForAgentPrompt(page.sent)
      act(() =>
        page.deliver({
          v,
          conversationId,
          turnId,
          type: "agent_turn_end",
          result:
            kind === "later"
              ? { outcome: "completed", stopReason: "end_turn", usage: null }
              : { outcome: "failed", error: "Agent could not start." },
        }),
      )
      await waitFor(() =>
        expect(getByHook("chat-window-history")).toBeEnabled(),
      )
    }
    if (kind === "retried") await userEvent.click(getByHook("retry-button"))
    else await sendMessage("Use the sample table")
    await waitFor(() =>
      expect(prompts()).toHaveLength(kind === "first" ? 1 : 2),
    )
    const { v, conversationId, turnId } = prompts().at(-1)!
    if (received)
      act(() =>
        page.deliver({
          v,
          conversationId,
          turnId,
          type: "agent_update",
          update: { kind: "dispatched" },
        }),
      )
    const row = await waitFor(async () => {
      const saved = await aiConversationStore.getMessages(conversationId)
      expect(saved.map((m) => m.displayUserMessage ?? m.error ?? null)).toEqual(
        [
          ...earlier,
          "Use the sample table",
          ...(kind === "retried" ? ["Agent could not start."] : []),
        ],
      )
      const question = saved.findLast(({ role }) => role === "user")
      expect(question?.receivedBy).toEqual(received ? [page.sessionId] : [])
      return (await db.ai_conversation_messages.get(conversationId))!
    })
    view.unmount()
    page.dispose()
    await waitFor(async () =>
      expect(
        await aiConversationStore.getMessages(conversationId),
      ).toHaveLength(earlier.length + 2),
    )
    await db.ai_conversation_messages.put(row)

    // When the user sends the next message
    const agent = mockAgent()
    try {
      renderChat("openai", undefined, localAgentSettings)
      await openChat()
      await waitFor(() =>
        expect(getAllByHook("chat-message-user").at(-1)).toHaveTextContent(
          "Use the sample table",
        ),
      )
      expect(queryByHook("retry-button") !== null).toBe(kind === "retried")
      // The replaced answer says itself how it ended
      expect(queryByHook("assistant-interrupted") !== null).toBe(
        received && kind !== "retried",
      )
      await sendMessage("Which table did I name?")
      const prompt = await waitForAgentPrompt(agent.sent)

      // Then the mark is gone, and the agent has the first one exactly once
      expect(queryByHook("assistant-interrupted")).not.toBeInTheDocument()
      expect(JSON.stringify(prompt).split("Use the sample table")).toHaveLength(
        received ? 1 : 2,
      )
      expect(JSON.stringify(prompt).includes("did not reach you")).toBe(
        !received,
      )
      expect(prompt.continuesSession ?? false).toBe(
        received || kind === "later",
      )
      act(() =>
        agent.deliver({
          v,
          conversationId,
          turnId: prompt.turnId,
          type: "agent_turn_end",
          result: { outcome: "completed", stopReason: "end_turn", usage: null },
        }),
      )
      await waitFor(() =>
        expect(getByHook("chat-window-history")).toBeEnabled(),
      )
    } finally {
      agent.dispose()
    }
  },
)

it("does not say that an answer was cut off once another tab saved it", async () => {
  // Given a chat whose question the agent received, open without its answer
  const chat = await seedChat("Trades", {
    messages: [
      {
        id: "q",
        role: "user",
        content: "Create a chart",
        timestamp: 1,
        receivedBy: ["agent-session:1"],
      },
    ],
  })
  renderChat()
  await openChat()
  await waitFor(() =>
    expect(getByHook("assistant-interrupted")).toBeInTheDocument(),
  )

  // When another tab renames the chat
  await act(() =>
    aiConversationStore.updateMeta(chat.id, { conversationName: "Charts" }),
  )

  // Then the answer still counts as cut off
  await waitFor(() =>
    expect(getByHook("ai-chat-window")).toHaveTextContent("Charts"),
  )
  expect(getByHook("assistant-interrupted")).toBeInTheDocument()

  // When the other tab saves the answer
  const question = await aiConversationStore.openMessages(chat.id)
  await act(() =>
    aiConversationStore.saveMessages(
      chat.id,
      [
        ...question,
        { id: "a", role: "assistant", content: "The chart.", timestamp: 2 },
      ],
      { basedOn: question },
    ),
  )

  // Then this one no longer says so
  await waitFor(() =>
    expect(queryByHook("assistant-interrupted")).not.toBeInTheDocument(),
  )
})

it.each([
  { retries: "a retry", steps: [{ to: "claude", arrives: false }] },
  {
    retries: "a retry and a reload",
    steps: [{ to: "claude", arrives: false }],
    reload: true,
  },
  {
    retries: "a retry with another agent",
    steps: [{ to: "codex", arrives: false }],
  },
  {
    retries: "retries with another agent and with it",
    steps: [
      { to: "codex", arrives: true },
      { to: "claude", arrives: false },
    ],
  },
])(
  "does not repeat a question the agent has after $retries that did not arrive",
  async ({ steps, reload }) => {
    // Given a question that the agent received before its turn failed
    let page = { to: "", close: () => {} }
    let agent!: ReturnType<typeof mockAgent>
    const openWith = async (to: string) => {
      page.close()
      agent = mockAgent(undefined, to)
      const { dispose } = agent
      const view = renderChat("openai", undefined, localAgentSettings)
      page = {
        to,
        close: () => {
          view.unmount()
          dispose()
        },
      }
      await openChat()
    }
    const prompts = () =>
      agent.sent.filter((frame) => frame.type === "agent_prompt")
    const nextPrompt = async (send: () => Promise<unknown>) => {
      const before = prompts().length
      await send()
      await waitFor(() => expect(prompts()).toHaveLength(before + 1))
      return prompts().at(-1)!
    }
    const failTurn = async (send: () => Promise<unknown>, arrives: boolean) => {
      const { v, conversationId, turnId } = await nextPrompt(send)
      const turn = { v, conversationId, turnId }
      act(() => {
        if (arrives)
          agent.deliver({
            ...turn,
            type: "agent_update",
            update: { kind: "dispatched" },
          })
        agent.deliver({
          ...turn,
          type: "agent_turn_end",
          result: { outcome: "failed", error: "The agent stopped." },
        })
      })
      await waitFor(() => expect(getByHook("retry-button")).toBeEnabled())
    }
    try {
      await openWith("claude")
      await failTurn(() => sendMessage("Delete the old cells"), true)

      // When the user retries it, and the last retry does not arrive
      for (const { to, arrives } of steps) {
        if (to !== page.to) await openWith(to)
        await failTurn(
          () => userEvent.click(getByHook("retry-button")),
          arrives,
        )
      }

      // Then the next message to that agent goes without the question
      if (reload || page.to !== "claude") await openWith("claude")
      const { prompt } = await nextPrompt(() => sendMessage("List the tables"))
      expect(JSON.stringify(prompt)).not.toContain("Delete the old cells")
    } finally {
      page.close()
    }
  },
)

it.each([{ retried: false }, { retried: true }])(
  "does not tell the agent that a saved chat without a record of what it received did not reach it (retried first: $retried)",
  async ({ retried }) => {
    // Given a saved chat with the agent that does not say what it received
    const agent = mockAgent({ canRead: true, canAccessSchema: true })
    act(() =>
      agent.deliver({
        v: EXPECTED_MCP_VERSION,
        type: "agent_status",
        state: "ready",
        config: null,
        error: null,
        acceptsImages: true,
      }),
    )
    const toAgent = { addressedToLocalAgentSessionId: agent.sessionId }
    const longQuestion = `Drop the old tables. ${"x".repeat(3_000)}`
    await seedChat("Trades", {
      messages: [
        {
          id: "q1",
          role: "user",
          content: "Delete the test rows",
          timestamp: 1,
          ...toAgent,
        },
        {
          id: "a1",
          role: "assistant",
          content: "Deleted 40 rows.",
          timestamp: 2,
          ...toAgent,
        },
        {
          id: "q2",
          role: "user",
          content: longQuestion,
          images: [{ mimeType: "image/png", data: IMAGE }],
          timestamp: 3,
          ...toAgent,
        },
        {
          id: "a2",
          role: "assistant",
          content: null,
          error: "The agent stopped.",
          timestamp: 4,
          ...toAgent,
        },
      ],
    })
    const prompts = () =>
      agent.sent.filter((frame) => frame.type === "agent_prompt")
    const answerLast = (
      result: Extract<
        AgentOutboundMessage,
        { type: "agent_turn_end" }
      >["result"],
    ) => {
      const { v, conversationId, turnId } = prompts().at(-1)!
      act(() =>
        agent.deliver({
          v,
          conversationId,
          turnId,
          type: "agent_turn_end",
          result,
        }),
      )
    }
    try {
      renderChat("openai", undefined, localAgentSettings)
      await openChat()
      expect(await screen.findByText("Deleted 40 rows.")).toBeVisible()
      if (retried) {
        await userEvent.click(getByHook("retry-button"))
        await waitFor(() => expect(prompts()).toHaveLength(1))
        answerLast({ outcome: "failed", error: "Agent could not start." })
        await screen.findByText("Agent could not start.")
        await waitFor(() => expect(getByHook("retry-button")).toBeEnabled())
      }

      // When the user sends two messages
      const sent: ReturnType<typeof prompts> = []
      for (const request of ["How many are left?", "Which symbols?"]) {
        const before = prompts().length
        await sendMessage(request)
        await waitFor(() => expect(prompts()).toHaveLength(before + 1))
        sent.push(prompts().at(-1)!)
        answerLast({
          outcome: "completed",
          stopReason: "end_turn",
          usage: null,
        })
        await waitFor(() =>
          expect(getByHook("chat-window-history")).toBeEnabled(),
        )
      }

      // Then the first has the chat as earlier conversation, shortened and
      // without images, and the second has nothing of it
      const last = `[The user attached an image here. Not included.]\n${longQuestion}`
      const texts = sent.map(({ prompt }) =>
        prompt.map((block) =>
          block.type === "text" ? block.text : block.type,
        ),
      )
      expect(texts).toEqual([[expect.any(String)], [expect.any(String)]])
      expect(texts[0][0]).toContain(
        [
          "<earlier_conversation>",
          "The user talked to another assistant in this chat before switching to you. Earlier messages, oldest first:",
          "User: Delete the test rows",
          "Assistant: Deleted 40 rows.",
          `User: ${last.slice(0, 2_000)}…`,
          "There is no current canonical SQL query.",
          "</earlier_conversation>",
        ].join("\n"),
      )
      expect(texts[1][0]).not.toContain("<earlier_conversation>")
    } finally {
      agent.dispose()
    }
  },
)

it("gives the agent an answer that Read withheld when Read is on after a reload", async () => {
  // Given a chat an API model answered with Read, and an agent without it
  await seedChat("Trades", {
    messages: [
      { id: "q", role: "user", content: "Top symbol?", timestamp: 1 },
      { id: "a", role: "assistant", content: "It is BTC-USD.", timestamp: 2 },
    ],
  })
  const promptAfterReload = async (canRead: boolean, request: string) => {
    const agent = mockAgent({ canRead, canAccessSchema: true })
    const view = renderChat("openai", undefined, localAgentSettings)
    try {
      await openChat()
      expect(await screen.findByText("It is BTC-USD.")).toBeVisible()
      await sendMessage(request)
      const { v, conversationId, turnId, prompt } = await waitForAgentPrompt(
        agent.sent,
      )
      act(() =>
        agent.deliver({
          v,
          conversationId,
          turnId,
          type: "agent_turn_end",
          result: { outcome: "completed", stopReason: "end_turn", usage: null },
        }),
      )
      await waitFor(() =>
        expect(getByHook("chat-window-history")).toBeEnabled(),
      )
      return JSON.stringify(prompt)
    } finally {
      view.unmount()
      agent.dispose()
    }
  }

  // When the user sends a message without Read, then two with it, each after a
  // reload of the page
  const prompts = [
    await promptAfterReload(false, "Hello"),
    await promptAfterReload(true, "Chart that symbol"),
    await promptAfterReload(true, "Now by hour"),
  ]

  // Then the agent gets the answer once, with the first message that may have it
  expect(prompts.map((prompt) => prompt.includes("BTC-USD"))).toEqual([
    false,
    true,
    false,
  ])
})

it("sends an API model the chat's query once after an agent's command", async () => {
  // Given a chat about a query that has only a command to an agent
  const sql = "SELECT price FROM trades"
  const agentTurn = {
    addressedToLocalAgentSessionId: "agent",
    readAccess: "restricted",
    schemaAccess: "restricted",
  } as const
  await seedChat("Trades", {
    currentSQL: sql,
    currentSQLReadAccess: "restricted",
    currentSQLSchemaAccess: "restricted",
    messages: [
      {
        id: "q",
        role: "user",
        content: "/review",
        displayUserMessage: "/review",
        agentCommand: true,
        timestamp: 1,
        ...agentTurn,
      },
      {
        id: "a",
        role: "assistant",
        content: "Looks fine.",
        timestamp: 2,
        ...agentTurn,
      },
    ],
  })
  const server = chatServer("openai", [
    fixtures.createFinalResponse("openai", "First answer."),
    fixtures.createFinalResponse("openai", "Second answer."),
  ])
  renderChat("openai")
  await openChat()
  await screen.findByText("Looks fine.")

  // When the user goes on with an API model
  await sendMessage("Make it faster")
  await screen.findByText("First answer.")
  await waitFor(() => expect(getByHook("chat-window-history")).toBeEnabled())
  vi.setSystemTime(Date.now() + 3000)
  await sendMessage("Now sort it")
  await screen.findByText("Second answer.")
  await waitFor(() => expect(getByHook("chat-window-history")).toBeEnabled())

  // Then each request has the query once, and the chat shows only the messages
  expect(
    server.requests.map(({ body }) => occurrences(JSON.stringify(body), sql)),
  ).toEqual([1, 1])
  expect(
    getAllByHook("chat-message-user").map((bubble) => bubble.textContent),
  ).toEqual(["/review", "Make it faster", "Now sort it"])
})

it("withholds canonical SQL from a privileged suggest_query turn when handing over to a restricted agent", async () => {
  // Given a blank chat where a privileged API turn suggests SQL without acceptance
  const secretSql = "SELECT 'LIVE_SUGGEST_QUERY_SECRET_777' FROM vault"
  chatServer("openai", [
    fixtures.createToolCallResponse("openai", "suggest_query", {
      query: secretSql,
    }),
    fixtures.createFinalResponse("openai", "Suggested a vault query."),
  ])
  const apiMount = renderChat("openai")
  await openChat()
  await sendMessage("Query the vault")
  await screen.findByText("Suggested a vault query.")
  const [chat] = await aiConversationStore.getAllMetas()
  expect(chat.currentSQL).toContain("LIVE_SUGGEST_QUERY_SECRET_777")
  apiMount.unmount()

  // When switching to a restricted local agent (schema & read off) and continuing
  const restricted = mockAgent({ canRead: false, canAccessSchema: false })
  let restrictedMount!: ReturnType<typeof renderChat>
  try {
    restrictedMount = renderChat("openai", undefined, localAgentSettings)
    await openChat()
    await sendMessage("continue")
    const prompt = await waitForAgentPrompt(restricted.sent)
    const text = prompt.prompt
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("")

    // Then the handover withholds both the privileged turn and its canonical SQL
    expect(text).toContain(
      "Earlier conversation context was withheld because schema access is off.",
    )
    expect(text).not.toContain("LIVE_SUGGEST_QUERY_SECRET_777")
    expect(text).not.toContain("Current canonical SQL")
    act(() =>
      restricted.deliver({
        v: prompt.v,
        conversationId: chat.id,
        turnId: prompt.turnId,
        type: "agent_turn_end",
        result: { outcome: "completed", stopReason: "end_turn", usage: null },
      }),
    )
    await waitFor(() => expect(getByHook("chat-window-history")).toBeEnabled())
  } finally {
    restrictedMount?.unmount()
    restricted.dispose()
  }

  // And a privileged agent still receives the canonical SQL on handover
  const privileged = mockAgent({ canRead: true, canAccessSchema: true })
  try {
    renderChat("openai", undefined, localAgentSettings)
    await openChat()
    await sendMessage("refine it")
    const prompt = await waitForAgentPrompt(privileged.sent)
    const text = prompt.prompt
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("")
    expect(text).toContain("Current canonical SQL")
    expect(text).toContain("LIVE_SUGGEST_QUERY_SECRET_777")
    act(() =>
      privileged.deliver({
        v: prompt.v,
        conversationId: chat.id,
        turnId: prompt.turnId,
        type: "agent_turn_end",
        result: { outcome: "completed", stopReason: "end_turn", usage: null },
      }),
    )
    await waitFor(() => expect(getByHook("chat-window-history")).toBeEnabled())
  } finally {
    privileged.dispose()
  }
})

const PRICES = "SELECT avg(price) FROM trades"
const suggestQuery = (
  agent: ReturnType<typeof mockAgent>,
  conversationId: string,
  sql: string,
) => {
  const call = agent.tool(conversationId)
  if (!call || call.stopped) throw new Error("Expected a live turn")
  act(() => call.onSuggestedQuery?.(sql))
}
const agentPrompts = (agent: ReturnType<typeof mockAgent>) =>
  agent.sent.filter((frame) => frame.type === "agent_prompt")
const nextAgentPrompt = async (
  agent: ReturnType<typeof mockAgent>,
  send: () => Promise<void>,
) => {
  const before = agentPrompts(agent).length
  await send()
  await waitFor(() => expect(agentPrompts(agent)).toHaveLength(before + 1))
  const prompt = agentPrompts(agent).at(-1)!
  const { v, conversationId, turnId } = prompt
  const turn = { v, conversationId, turnId }
  return {
    conversationId,
    text: prompt.prompt
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("\n"),
    says: (text: string) =>
      act(() =>
        agent.deliver({
          ...turn,
          type: "agent_update",
          update: { kind: "message_chunk", messageId: turnId, text },
        }),
      ),
    ends: (
      result: Extract<
        AgentOutboundMessage,
        { type: "agent_turn_end" }
      >["result"] = {
        outcome: "completed",
        stopReason: "end_turn",
        usage: null,
      },
    ) => act(() => agent.deliver({ ...turn, type: "agent_turn_end", result })),
  }
}
const chatIsIdle = () =>
  waitFor(() => expect(getByHook("chat-window-history")).toBeEnabled())

type RunningTurn = Awaited<ReturnType<typeof nextAgentPrompt>>
const CANCELLED = {
  outcome: "completed",
  stopReason: "cancelled",
  usage: null,
} as const

it.each<{
  ending: string
  text: string | null
  end: (
    turn: RunningTurn,
    agent: ReturnType<typeof mockAgent>,
  ) => void | Promise<void>
}>([
  { ending: "ends", text: "Averaged.", end: (turn) => turn.ends() },
  { ending: "ends without any text", text: null, end: (turn) => turn.ends() },
  {
    ending: "reaches a limit",
    text: "Averaged.",
    end: (turn) =>
      turn.ends({
        outcome: "completed",
        stopReason: "max_tokens",
        usage: null,
      }),
  },
  {
    ending: "is stopped",
    text: "Averaged.",
    end: async (turn) => {
      await userEvent.click(getByHook("chat-stop-button"))
      turn.ends(CANCELLED)
    },
  },
  {
    ending: "is stopped without any text",
    text: null,
    end: async (turn) => {
      await userEvent.click(getByHook("chat-stop-button"))
      turn.ends(CANCELLED)
    },
  },
  {
    ending: "fails",
    text: "Averaged.",
    end: (turn) => turn.ends({ outcome: "failed", error: "Rate limit." }),
  },
  {
    ending: "loses its agent",
    text: "Averaged.",
    end: (_turn, agent) => act(() => agent.dispose()),
  },
])(
  "keeps the query the agent suggested last when the reply $ending",
  async ({ text, end }) => {
    // Given an agent that suggested two queries and goes on
    let agent = mockAgent({ canRead: true, canAccessSchema: true })
    try {
      const mounted = renderChat("openai", undefined, localAgentSettings)
      await openChat()
      const turn = await nextAgentPrompt(agent, () => sendMessage("Average it"))
      suggestQuery(agent, turn.conversationId, "SELECT 1")
      suggestQuery(agent, turn.conversationId, PRICES)
      if (text) {
        turn.says(text)
        await screen.findByText(text)
      }
      expect(queryByHook("inline-diff-container")).toBeNull()

      // When
      await end(turn, agent)

      // Then the reply shows the last one with Accept and Reject, also in the
      // saved chat
      const showsSuggestion = async () => {
        await waitFor(() =>
          expect(getByHook("message-action-accept")).toBeEnabled(),
        )
        expect(getByHook("message-action-reject")).toBeEnabled()
        expect(getByHook("inline-diff-container")).toHaveTextContent(
          /avg\(price\)/,
        )
        expect(getByHook("ai-chat-window")).not.toHaveTextContent("SELECT 1")
        if (text) expect(screen.getByText(text)).toBeVisible()
      }
      await showsSuggestion()
      await waitFor(async () =>
        expect(await savedTranscript(turn.conversationId)).toContain(
          "avg(price)",
        ),
      )
      mounted.unmount()
      agent.dispose()
      agent = mockAgent({ canRead: true, canAccessSchema: true })
      renderChat("openai", undefined, localAgentSettings)
      await openChat()
      await showsSuggestion()

      // And it is the query the next message is about
      const next = await nextAgentPrompt(agent, () => sendMessage("Add volume"))
      expect(next.text).toMatch(
        /Current canonical SQL.*\nSELECT avg\(price\)\nFROM trades/,
      )
      expect(getByHook("diff-status-followed-up")).toBeVisible()
      next.ends()
      await chatIsIdle()
    } finally {
      agent.dispose()
    }
  },
)

it("keeps the query of a reply that Send now replaced", async () => {
  // Given an agent that suggested a query and goes on, and a queued message
  const agent = mockAgent({ canRead: true, canAccessSchema: true })
  try {
    renderChat("openai", undefined, localAgentSettings)
    await openChat()
    const turn = await nextAgentPrompt(agent, () => sendMessage("Average it"))
    suggestQuery(agent, turn.conversationId, PRICES)
    turn.says("Next, ")
    await sendMessage("Add volume")

    // When
    const next = await nextAgentPrompt(agent, async () => {
      await userEvent.click(
        await screen.findByRole("button", { name: "Send now" }),
      )
      turn.ends(CANCELLED)
    })

    // Then the replaced reply shows it, and the next prompt is about it
    expect(getByHook("inline-diff-container")).toHaveTextContent("Followed up")
    expect(screen.getByText("Interrupted")).toBeVisible()
    expect(next.text).toMatch(
      /Current canonical SQL.*\nSELECT avg\(price\)\nFROM trades/,
    )
    next.ends()
    await chatIsIdle()
    const saved = await aiConversationStore.getMessages(turn.conversationId)
    expect(saved[1]).toMatchObject({
      interrupted: "replaced",
      sql: expect.stringContaining("avg(price)") as string,
    })
  } finally {
    agent.dispose()
  }
})

it.each(
  [
    {
      chat: "a chat without a query",
      queryKey: undefined,
      messages: [],
      before: null,
    },
    {
      chat: "a chat with an earlier suggestion",
      queryKey: undefined,
      messages: [
        { id: "q", role: "user" as const, content: "Select 1", timestamp: 1 },
        {
          id: "a",
          role: "assistant" as const,
          content: "Try this.",
          sql: "SELECT 1",
          previousSQL: "",
          timestamp: 2,
        },
      ],
      before: "SELECT 1",
    },
    {
      chat: "a chat where the user accepted a query again after a newer suggestion",
      queryKey: createQueryKey("SELECT 1", 0),
      messages: [1, 2].flatMap((n) => [
        {
          id: `q${n}`,
          role: "user" as const,
          content: `Select ${n}`,
          timestamp: n * 2,
        },
        {
          id: `a${n}`,
          role: "assistant" as const,
          content: "Try this.",
          sql: `SELECT ${n}`,
          previousSQL: n === 1 ? "SELECT 0" : "SELECT 1",
          ...(n === 1 && { isAccepted: true }),
          timestamp: n * 2 + 1,
        },
      ]),
      before: "SELECT 1",
    },
  ].flatMap((row) => [
    { ...row, decision: "undecided" },
    { ...row, decision: "rejected" },
  ]),
)(
  "goes back to the query before a stopped reply when Retry replaces it: $chat, $decision",
  async ({ messages, before, queryKey, decision }) => {
    // Given a stopped reply with a suggestion, open in a second tab too
    const agent = mockAgent({ canRead: true, canAccessSchema: true })
    const chat = await seedChat("Trades", {
      messages,
      ...(queryKey && { queryKey }),
      currentSQL: before ?? "",
    })
    const canonical = before
      ? `Current canonical SQL (use this version, not historical SQL above):\n${before}\n`
      : "There is no current canonical SQL query."
    try {
      renderChat("openai", undefined, localAgentSettings)
      await openChat()
      const suggestAndStop = async (send: () => Promise<void>) => {
        const stopped = await nextAgentPrompt(agent, send)
        suggestQuery(agent, stopped.conversationId, PRICES)
        await userEvent.click(getByHook("chat-stop-button"))
        stopped.ends(CANCELLED)
        if (decision === "rejected") {
          await waitFor(() =>
            expect(getByHook("message-action-reject")).toBeEnabled(),
          )
          await userEvent.click(getByHook("message-action-reject"))
          await waitFor(() =>
            expect(getByHook("diff-status-rejected")).toBeVisible(),
          )
          // Reject returns to the message box a moment later. Both tabs share
          // one page here, so it would take what is typed in the second one.
          await waitFor(() =>
            expect(getByHook("chat-input-textarea")).toHaveFocus(),
          )
        }
        await waitFor(() => expect(getByHook("retry-button")).toBeEnabled())
      }
      await suggestAndStop(() => sendMessage("Average it"))
      await suggestAndStop(() => userEvent.click(getByHook("retry-button")))
      renderChat("openai", undefined, localAgentSettings)
      await openChat()
      await waitFor(() => expect(getAllByHook("retry-button")).toHaveLength(2))

      // When a second Retry gives a reply that suggests nothing
      const retried = await nextAgentPrompt(agent, () =>
        userEvent.click(getAllByHook("retry-button")[0]),
      )
      expect(retried.text).not.toContain("avg(price)")
      if (before) expect(retried.text).toContain(canonical)
      expect(
        getAllByHook("chat-message-user")[messages.length / 2],
      ).toHaveTextContent(/^Average it$/)
      retried.says("There are no trades.")
      retried.ends()
      await waitFor(async () =>
        expect(await savedTranscript(chat.id)).toContain(
          "There are no trades.",
        ),
      )

      // Then the second tab goes on without the removed query as well
      const next = await nextAgentPrompt(agent, async () => {
        await userEvent.type(getAllByHook("chat-input-textarea")[1], "And now?")
        await userEvent.click(getAllByHook("chat-send-button")[1])
      })
      expect(next.text).toContain(canonical)
      expect(next.text).not.toContain("avg(price)")
      next.ends()
      await chatIsIdle()
      expect(document.body).not.toHaveTextContent(/avg\(price\)/)
    } finally {
      agent.dispose()
    }
  },
)

it.each([
  { decision: "accepted", when: "as the agent suggests it", base: "SELECT 1" },
  { decision: "accepted", when: "in another tab", base: "SELECT 1" },
  { decision: "rejected", when: "as the agent suggests it", base: "SELECT 0" },
])(
  "keeps a running reply's query current, compared with the accepted one, when an earlier suggestion is $decision $when",
  async ({ decision, when, base }) => {
    // Given an undecided suggestion for the editor's query, and a running reply
    const buffer = { id: 42, label: "Query", value: "SELECT 0", position: 0 }
    editorAdapter.overrides = {
      buffers: [buffer],
      activeBuffer: buffer,
      applyAISQLChange: ({ newSQL }) => ({
        success: true,
        finalQueryKey: createQueryKey(newSQL, 0),
      }),
    }
    const agent = mockAgent({ canRead: true, canAccessSchema: true })
    const tabs: ReturnType<typeof useAIConversationActions>[] = []
    const Capture = ({ tab }: { tab: number }) => {
      tabs[tab] = useAIConversationActions()
      return null
    }
    const chat = await seedChat("Trades", {
      bufferId: buffer.id,
      queryKey: createQueryKey(buffer.value, 0),
      currentSQL: "SELECT 1",
      messages: [
        {
          id: "earlier",
          role: "assistant",
          content: "Try this.",
          sql: "SELECT 1",
          previousSQL: buffer.value,
          timestamp: 1,
        },
      ],
    })
    try {
      renderChat("openai", <Capture tab={0} />, localAgentSettings)
      await openChat()
      const inAnotherTab = when === "in another tab"
      if (inAnotherTab) {
        renderChat("openai", <Capture tab={1} />, localAgentSettings)
        await openChat()
        await waitFor(() =>
          expect(getAllByHook("message-action-accept")).toHaveLength(2),
        )
      }
      const turn = await nextAgentPrompt(agent, () => sendMessage("Average it"))
      const decide = async () => {
        const { acceptSuggestion, rejectSuggestion } = tabs.at(-1)!
        if (decision === "rejected") return rejectSuggestion(chat.id, "earlier")
        await acceptSuggestion({
          conversationId: chat.id,
          messageId: "earlier",
          reapply: inAnotherTab,
        })
      }

      // When the user decides on the earlier one while the agent suggests
      if (inAnotherTab) {
        suggestQuery(agent, turn.conversationId, PRICES)
        await act(decide)
      } else {
        await act(async () => {
          const deciding = decide()
          suggestQuery(agent, turn.conversationId, PRICES)
          await deciding
        })
      }
      await waitFor(async () =>
        expect(await savedTranscript(chat.id)).toContain(
          `User ${inAnotherTab ? "replaced" : decision}`,
        ),
      )
      turn.ends()
      await chatIsIdle()

      // Then the newer one is current, and its diff starts at the accepted one
      expect(
        (await aiConversationStore.getMeta(chat.id))?.currentSQL,
      ).toContain("avg(price)")
      expect(
        (await aiConversationStore.getMessages(chat.id)).find(({ sql }) =>
          sql?.includes("avg(price)"),
        )?.previousSQL,
      ).toBe(base)
    } finally {
      agent.dispose()
    }
  },
)

it("leaves the note about a rejected suggestion out when Retry replaces its reply", async () => {
  // Given an accepted, a rejected and a failed suggestion, which the user
  // rejected too
  const accepted =
    "User accepted your SQL change. Now the query is:\n\n```sql\nSELECT 1\n```"
  const suggestion = (id: string, sql: string, timestamp: number) => ({
    id,
    role: "assistant" as const,
    content: `Reply ${id}.`,
    sql,
    previousSQL: "SELECT 1",
    timestamp,
  })
  const note = (id: string, content: string, timestamp: number) => ({
    id,
    role: "user" as const,
    content,
    hideFromUI: true,
    timestamp,
  })
  const chat = await seedChat("Trades", {
    queryKey: createQueryKey("SELECT 1", 0),
    currentSQL: "SELECT 1",
    messages: [
      { ...suggestion("a1", "SELECT 1", 1), isAccepted: true },
      note("n1", accepted, 2),
      { ...suggestion("a2", "SELECT 2", 3), isRejected: true },
      note("n2", REJECTION_NOTE, 4),
      { id: "q3", role: "user", content: "Average it", timestamp: 5 },
      {
        ...suggestion("a3", "SELECT 3", 6),
        isRejected: true,
        incomplete: true,
        error: "Rate limit.",
      },
      note("n3", REJECTION_NOTE, 7),
    ],
  })
  const server = chatServer("openai", [
    fixtures.createFinalResponse("openai", "Averaged."),
  ])
  renderChat("openai", undefined, settingsWithRead())
  await openChat()

  // When
  await waitFor(() => expect(getByHook("retry-button")).toBeEnabled())
  await userEvent.click(getByHook("retry-button"))
  await screen.findByText("Averaged.")
  await chatIsIdle()

  // Then the request and the saved chat keep only the notes about the others
  const input = JSON.stringify(server.requests[0].body.input)
  expect(input).not.toContain("SELECT 3")
  expect(occurrences(input, REJECTION_NOTE)).toBe(1)
  expect(input.indexOf(REJECTION_NOTE)).toBeLessThan(
    input.indexOf("Average it"),
  )
  expect(
    (await aiConversationStore.getMessages(chat.id))
      .filter(({ hideFromUI }) => hideFromUI)
      .map(({ id }) => id),
  ).toEqual(["n1", "n2"])
})

// Two tabs with one editor query and a stopped reply that suggested another.
const openStoppedSuggestion = async (agent: ReturnType<typeof mockAgent>) => {
  const buffer = { id: 42, label: "Query", value: "SELECT 0", position: 0 }
  const applied: string[] = []
  const closePreviewBuffer = vi.fn(() => Promise.resolve())
  editorAdapter.overrides = {
    buffers: [buffer],
    activeBuffer: buffer,
    closePreviewBuffer,
    applyAISQLChange: ({ newSQL }) => {
      applied.push(newSQL)
      return { success: true, finalQueryKey: createQueryKey(newSQL, 0) }
    },
  }
  const chat = await seedChat("Trades", {
    bufferId: buffer.id,
    queryKey: createQueryKey(buffer.value, 0),
    currentSQL: buffer.value,
    messages: [],
  })
  renderChat("openai", undefined, localAgentSettings)
  await openChat()
  const stopped = await nextAgentPrompt(agent, () => sendMessage("Average it"))
  suggestQuery(agent, stopped.conversationId, "SELECT 5")
  await userEvent.click(getByHook("chat-stop-button"))
  stopped.ends(CANCELLED)
  await waitFor(() => expect(getByHook("retry-button")).toBeEnabled())
  await waitFor(async () =>
    expect(await savedTranscript(chat.id)).toContain("SELECT 5"),
  )
  renderChat("openai", undefined, localAgentSettings)
  await openChat()
  await waitFor(() => expect(getAllByHook("retry-button")).toHaveLength(2))
  return { chat, applied, closePreviewBuffer }
}
const retryInFirstTab = (agent: ReturnType<typeof mockAgent>) =>
  nextAgentPrompt(agent, () => userEvent.click(getAllByHook("retry-button")[0]))

it.each([
  { decision: "accept", when: "while it runs" },
  { decision: "reject", when: "while it runs" },
  { decision: "accept", when: "while it is saved" },
  { decision: "reject", when: "while it is saved" },
  { decision: "accept", when: "after it is saved" },
  { decision: "reject", when: "after it is saved" },
])(
  "keeps the answer of a Retry when another tab clicks $decision on the replaced reply $when",
  async ({ decision, when }) => {
    // Given a Retry that runs in one of two tabs
    const agent = mockAgent({ canRead: true, canAccessSchema: true })
    try {
      const { chat, applied } = await openStoppedSuggestion(agent)
      const retried = await retryInFirstTab(agent)
      retried.says("The second answer.")
      suggestQuery(agent, chat.id, PRICES)
      const button = getAllByHook(`message-action-${decision}`).at(-1)!
      const isSaved = async () => {
        await waitFor(async () =>
          expect(await savedTranscript(chat.id)).toContain(
            "The second answer.",
          ),
        )
        await chatIsIdle()
      }

      // When
      if (when === "while it runs") {
        await userEvent.click(button)
        await waitFor(() =>
          expect(getByHook(`diff-status-${decision}ed`)).toBeVisible(),
        )
        retried.ends()
      } else if (when === "while it is saved") {
        act(() => {
          button.click()
        })
        retried.ends()
      } else {
        retried.ends()
        await isSaved()
        await userEvent.click(button)
      }
      await isSaved()

      // Then the first tab and the saved chat have only the new answer
      const [firstTab] = getAllByHook("ai-chat-window")
      await waitFor(() =>
        expect(firstTab).toHaveTextContent("The second answer."),
      )
      expect(firstTab).not.toHaveTextContent("Operation has been cancelled")
      const messages = await aiConversationStore.getMessages(chat.id)
      const accepted = decision === "accept" && when !== "after it is saved"
      expect(messages.map(({ content }) => content)).toEqual([
        ...(accepted
          ? [
              expect.stringContaining(
                "User accepted your SQL change.",
              ) as string,
            ]
          : []),
        expect.stringContaining("Average it"),
        "The second answer.",
      ])

      // And its suggestion is current. An accepted query stays accepted
      const meta = await aiConversationStore.getMeta(chat.id)
      expect(meta?.currentSQL).toContain("avg(price)")
      expect(applied).toEqual(accepted ? ["SELECT 5"] : [])
      expect(meta?.queryKey).toBe(
        createQueryKey(accepted ? "SELECT 5" : "SELECT 0", 0),
      )
      expect(messages.at(-1)?.previousSQL).toBe(
        accepted ? "SELECT 5" : "SELECT 0",
      )

      // And the second tab goes on from there
      if (when === "after it is saved")
        await waitFor(() =>
          expect(getAllByHook("ai-chat-window")[1]).toHaveTextContent(
            "The second answer.",
          ),
        )
      const next = await nextAgentPrompt(agent, async () => {
        await userEvent.type(getAllByHook("chat-input-textarea")[1], "And now?")
        await userEvent.click(getAllByHook("chat-send-button")[1])
      })
      expect(next.text).toMatch(/Current canonical SQL.*\nSELECT avg\(price\)/)
      expect(getAllByHook("ai-chat-window")[1]).toHaveTextContent(
        "The second answer.",
      )
      next.ends()
      await chatIsIdle()
    } finally {
      agent.dispose()
    }
  },
)

it("offers no Retry of a stopped reply once its query is accepted", async () => {
  // Given a stopped reply with a suggestion, open in two tabs
  const agent = mockAgent({ canRead: true, canAccessSchema: true })
  try {
    await openStoppedSuggestion(agent)

    // When the user accepts it in the second tab
    await userEvent.click(getAllByHook("message-action-accept")[1])
    await waitFor(() => expect(getByHook("diff-status-accepted")).toBeVisible())

    // Then that tab offers no Retry, and the first one drops its own
    expect(getAllByHook("retry-button")).toHaveLength(1)
    expect(getAllByHook("chat-message-error")).toHaveLength(2)
    await userEvent.click(getByHook("retry-button"))
    await waitFor(() => expect(queryByHook("retry-button")).toBeNull())
    expect(getAllByHook("diff-status-accepted")).toHaveLength(2)
    expect(agentPrompts(agent)).toHaveLength(1)
    cleanup()
    renderChat("openai", undefined, localAgentSettings)
    await openChat()
    expect(getByHook("diff-status-accepted")).toBeVisible()
    expect(queryByHook("retry-button")).toBeNull()
  } finally {
    agent.dispose()
  }
})

it.each([{ suggestsToo: true }, { suggestsToo: false }])(
  "asks a second Retry about the query that another tab accepted during the first one (which suggested one: $suggestsToo)",
  async ({ suggestsToo }) => {
    // Given a Retry that fails after another tab accepted the replaced query
    const agent = mockAgent({ canRead: true, canAccessSchema: true })
    try {
      await openStoppedSuggestion(agent)
      const failed = await retryInFirstTab(agent)
      if (suggestsToo) suggestQuery(agent, failed.conversationId, PRICES)
      await userEvent.click(getAllByHook("message-action-accept").at(-1)!)
      await waitFor(() =>
        expect(getByHook("diff-status-accepted")).toBeVisible(),
      )
      failed.ends({ outcome: "failed", error: "Rate limit." })
      await screen.findByText("Rate limit.")
      await waitFor(() => expect(getByHook("retry-button")).toBeEnabled())

      // When the user retries again, and that reply suggests nothing
      const retried = await retryInFirstTab(agent)
      retried.ends()
      await chatIsIdle()
      const next = await nextAgentPrompt(agent, () => sendMessage("And now?"))
      next.ends()
      await chatIsIdle()

      // Then both prompts are about the accepted query
      expect(retried.text).toContain("Current SQL query:\n```sql\nSELECT 5\n")
      expect(next.text).toMatch(/Current canonical SQL.*\nSELECT 5\n/)
    } finally {
      agent.dispose()
    }
  },
)

it("closes the preview of the suggestion that Retry removes, and of no other", async () => {
  // Given a stopped reply with a suggestion
  const agent = mockAgent({ canRead: true, canAccessSchema: true })
  try {
    const { closePreviewBuffer } = await openStoppedSuggestion(agent)

    // When Retry replaces it with a reply that suggests a query
    const retried = await retryInFirstTab(agent)
    expect(closePreviewBuffer).toHaveBeenCalledOnce()
    suggestQuery(agent, retried.conversationId, PRICES)
    retried.ends()
    await waitFor(() =>
      expect(getAllByHook("ai-chat-window")[0]).toHaveTextContent("avg(price)"),
    )
    await chatIsIdle()

    // And a later question fails
    const failed = await nextAgentPrompt(agent, () => sendMessage("And now?"))
    failed.ends({ outcome: "failed", error: "Rate limit." })
    await screen.findByText("Rate limit.")
    // The second tab still shows the first Retry
    await waitFor(() => expect(getAllByHook("retry-button")).toHaveLength(2))
    closePreviewBuffer.mockClear()

    // Then its Retry leaves the preview of the suggestion that stays
    const last = await retryInFirstTab(agent)
    expect(closePreviewBuffer).not.toHaveBeenCalled()
    last.ends()
    await chatIsIdle()
  } finally {
    agent.dispose()
  }
})

it.each([
  { name: "AI Assistant", then: "Plot the trades" },
  { name: "Count the trades", then: "Count the trades" },
])(
  "calls a chat named $name '$then' when a reload lost its first answer",
  async ({ name, then }) => {
    // Given a chat whose only message has no answer
    await seedChat("Trades", {
      conversationName: name,
      messages: [
        {
          id: "q",
          role: "user",
          content: "Count the trades",
          timestamp: 1,
          receivedBy: ["agent-session:1"],
        },
      ],
    })
    const agent = mockAgent()
    try {
      renderChat("openai", undefined, localAgentSettings)
      await openChat()

      // When the user sends the next message
      await sendMessage("Plot the trades")
      const { v, conversationId, turnId } = await waitForAgentPrompt(agent.sent)
      act(() =>
        agent.deliver({
          v,
          conversationId,
          turnId,
          type: "agent_turn_end",
          result: { outcome: "completed", stopReason: "end_turn", usage: null },
        }),
      )
      await waitFor(() =>
        expect(getByHook("chat-window-history")).toBeEnabled(),
      )

      // Then only a chat without a name of its own gets one
      await waitFor(() =>
        expect(getByHook("chat-window-title")).toHaveTextContent(then),
      )
      expect(
        (await aiConversationStore.getMeta(conversationId))?.conversationName,
      ).toBe(then)
    } finally {
      agent.dispose()
    }
  },
)
