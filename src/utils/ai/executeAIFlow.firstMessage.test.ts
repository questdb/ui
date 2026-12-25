import { afterEach, expect, it, vi } from "vitest"
import type { MCPBridgeClient } from "../mcp/MCPBridgeClient"
import type {
  AgentInboundMessage,
  AgentOutboundMessage,
} from "../localAgent/protocol"
import {
  LocalAgentChannel,
  registerLocalAgentChannel,
  unregisterLocalAgentChannel,
} from "../localAgent/localAgentChannel"
import { LOCAL_AGENT_MODEL } from "../localAgent/localAgentModel"
import { createEmptyDigest } from "../../providers/AIConversationProvider/userActionDigest"
import {
  createChatFlowConfig,
  executeAIFlow,
  type AIFlowCallbacks,
  type NotebookFlowContext,
} from "./executeAIFlow"

vi.mock("../../modules/ConsoleEventTracker", () => ({
  trackEvent: () => Promise.resolve(),
}))

let channel: LocalAgentChannel | null = null

afterEach(() => {
  if (channel) {
    unregisterLocalAgentChannel(channel)
    channel.dispose()
  }
  channel = null
})

const connectAgent = (canRead = false) => {
  const prompts: string[] = []
  const promptTexts: string[] = []
  const onNotebookRead = vi.fn()
  let deliver: (msg: AgentOutboundMessage) => void = () => undefined
  const turns = new Map<string, string>()
  const client = {
    canSendAgentMessage: () => true,
    on: (_event: "agentMessage", handler: typeof deliver) => {
      deliver = handler
      return () => undefined
    },
    sendAgentMessage: (msg: AgentInboundMessage) => {
      if (msg.type === "agent_prompt") {
        prompts.push(msg.conversationId)
        const [block] = msg.prompt
        if (block.type === "text") promptTexts.push(block.text)
        turns.set(msg.conversationId, msg.turnId)
      }
      return true
    },
  } as unknown as MCPBridgeClient
  channel = new LocalAgentChannel(client, {
    info: { id: "claude", label: "Claude Code", cwd: "/tmp/workspace" },
    canRead: () => canRead,
    onNotebookRead,
  })
  registerLocalAgentChannel(channel)
  const endTurn = (conversationId: string) => {
    const turnId = turns.get(conversationId) ?? "none"
    const turn = { v: "0.6.0", conversationId, turnId }
    deliver({ ...turn, type: "agent_update", update: { kind: "dispatched" } })
    deliver({
      ...turn,
      type: "agent_turn_end",
      result: { outcome: "completed", stopReason: "end_turn", usage: null },
    })
  }
  return { prompts, promptTexts, onNotebookRead, endTurn }
}

// A chat's first message, and what the flow does with it, in order.
const firstMessage = (
  conversationId: string,
  saves: "saved" | "refused" | "not a notebook chat",
  notebookContext?: NotebookFlowContext,
) => {
  const events: string[] = []
  const finishDigest = vi.fn<[boolean], void>()
  const setStatus = vi.fn<Parameters<AIFlowCallbacks["setStatus"]>, void>()
  const callbacks: AIFlowCallbacks = {
    addMessage: (message) => {
      if (message.role === "user") events.push(`added ${message.id}`)
    },
    updateMessage: () => undefined,
    setStatus,
    setIsStreaming: () => undefined,
    persistMessages: () => Promise.resolve(),
    onUserMessageAccepted: () => events.push("accepted"),
    captureUserActionDigest: () => ({
      digest: { ...createEmptyDigest(), edited: new Set(["cell-1"]) },
      finish: finishDigest,
    }),
    ...(saves !== "not a notebook chat" && {
      saveBeforeSend: (_, message) => {
        events.push(`saved ${message.id}`)
        return Promise.resolve(saves === "saved")
      },
    }),
  }
  const flow = executeAIFlow(
    createChatFlowConfig({
      conversationId,
      notebookContext,
      userMessage: "Chart trades by hour",
      conversationHistory: [],
      isFirstMessage: true,
      settings: { model: LOCAL_AGENT_MODEL, apiKey: "" },
      localAgentChannel: channel,
      questClient: {} as never,
      hasSchemaAccess: false,
    }),
    callbacks,
  )
  return { flow, events, finishDigest, setStatus }
}

it("adds a notebook chat's first message once it is saved, then acknowledges it and sends it to the agent", async () => {
  // Given
  const agent = connectAgent()

  // When
  const { flow, events } = firstMessage("notebook-chat", "saved")
  await vi.waitFor(() => expect(agent.prompts).toEqual(["notebook-chat"]))
  agent.endTurn("notebook-chat")
  const result = await flow

  // Then
  expect(result.success).toBe(true)
  expect(events).toHaveLength(3)
  const [saved, added, accepted] = events
  expect(saved).toMatch(/^saved /)
  expect(added).toBe(saved.replace("saved", "added"))
  expect(accepted).toBe("accepted")
})

it.each([
  { preparedWithRead: true, canRead: true, included: true },
  { preparedWithRead: true, canRead: false, included: false },
  { preparedWithRead: false, canRead: false, included: true },
])(
  "only credits the snapshot sent to the agent (prepared with Read: $preparedWithRead, live Read: $canRead)",
  async ({ preparedWithRead, canRead, included }) => {
    // Given a snapshot prepared before the live permission check
    const snapshot: NotebookFlowContext["snapshot"] = {
      status: "ok",
      buffer_id: 7,
      label: "Trades",
      layout_mode: "list",
      maximized_cell_id: null,
      notebook_mode: "edit",
      fullscreen: false,
      cells: [],
      ...(!preparedWithRead && { read_withheld: "Read required" }),
    }
    const agent = connectAgent(canRead)

    // When the prepared message is dispatched with a pending digest
    const { flow } = firstMessage("notebook-chat", "saved", {
      snapshot,
      readSeq: 1,
    })
    await vi.waitFor(() => expect(agent.prompts).toEqual(["notebook-chat"]))
    agent.endTurn("notebook-chat")
    await flow

    // Then a digest alone never counts as reading the new revision
    expect(agent.promptTexts[0]).toContain("edited: [cell-1]")
    expect(agent.promptTexts[0].includes("<notebook_context>")).toBe(included)
    expect(agent.onNotebookRead.mock.calls).toEqual(
      included ? [["notebook-chat", { bufferId: 7, readSeq: 1 }]] : [],
    )
  },
)

it("adds and sends nothing when a notebook chat's first message cannot be saved, and keeps the user's actions for the next message", async () => {
  // Given
  const agent = connectAgent()

  // When
  const { flow, events, finishDigest } = firstMessage(
    "notebook-chat",
    "refused",
  )
  const result = await flow

  // Then
  expect(result).toEqual({ success: false })
  expect(events).toEqual([expect.stringMatching(/^saved /)])
  expect(agent.prompts).toEqual([])
  expect(finishDigest.mock.calls).toEqual([[false]])
})

it("leaves a running answer its status when another chat's first message cannot be saved", async () => {
  // Given an answer that is running
  const agent = connectAgent()
  const running = firstMessage("running-chat", "not a notebook chat")
  await vi.waitFor(() => expect(agent.prompts).toEqual(["running-chat"]))

  // When another chat's first message is refused, and the answer then ends
  await firstMessage("notebook-chat", "refused").flow
  agent.endTurn("running-chat")
  await running.flow

  // Then the answer ends its own status
  expect(running.setStatus.mock.lastCall).toEqual([null])
})
