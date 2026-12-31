import { afterEach, expect, it, vi } from "vitest"
import { createFakeAgentBridge } from "../../test/fakeAgentBridge"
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
  vi.restoreAllMocks()
})

const connectAgent = (canRead = false) => {
  const bridge = createFakeAgentBridge()
  const onNotebookRead = vi.fn()
  channel = new LocalAgentChannel(bridge.client, {
    info: { id: "claude", label: "Claude Code", cwd: "/tmp/workspace" },
    canRead: () => canRead,
    onNotebookRead,
  })
  registerLocalAgentChannel(channel)
  const answer = async (modelName?: string) => {
    await vi.waitFor(() => expect(bridge.prompts()).toHaveLength(1))
    bridge.update({ kind: "dispatched" })
    bridge.endTurn({
      outcome: "completed",
      stopReason: "end_turn",
      usage: null,
      modelName,
    })
  }
  return { ...bridge, onNotebookRead, answer }
}

// A chat's first message, and what the flow does with it, in order.
const firstMessage = ({
  saved = true,
  ...message
}: {
  saved?: boolean
  userMessage?: string
  notebookContext?: NotebookFlowContext
  agentCommand?: boolean
  images?: { mimeType: string; data: string }[]
} = {}) => {
  const events: string[] = []
  const finishDigest = vi.fn<[boolean], void>()
  const callbacks = {
    addMessage: vi.fn<Parameters<AIFlowCallbacks["addMessage"]>, void>(
      ({ role, id }) => {
        if (role === "user") events.push(`added ${id}`)
      },
    ),
    updateMessage: vi.fn<Parameters<AIFlowCallbacks["updateMessage"]>, void>(),
    setStatus: () => undefined,
    setIsStreaming: () => undefined,
    persistMessages: vi.fn(() => Promise.resolve()),
    onUserMessageAccepted: () => events.push("accepted"),
    captureUserActionDigest: vi.fn(() => ({
      digest: { ...createEmptyDigest(), edited: new Set(["cell-1"]) },
      finish: finishDigest,
    })),
    saveBeforeSend: (_: string, { id }: { id: string }) => {
      events.push(`saved ${id}`)
      return Promise.resolve(saved)
    },
  }
  const flow = executeAIFlow(
    createChatFlowConfig({
      conversationId: "notebook-chat",
      userMessage: "Chart trades by hour",
      conversationHistory: [],
      isFirstMessage: true,
      settings: { model: LOCAL_AGENT_MODEL, apiKey: "" },
      localAgentChannel: channel,
      questClient: {} as never,
      hasSchemaAccess: false,
      ...message,
    }),
    callbacks,
  )
  const added = (role: "user" | "assistant") =>
    callbacks.addMessage.mock.calls.find(([msg]) => msg.role === role)?.[0]
  return { flow, events, finishDigest, callbacks, added }
}

it("adds a notebook chat's first message once it is saved, then acknowledges it and sends it to the agent", async () => {
  // Given
  const agent = connectAgent()

  // When
  const { flow, events } = firstMessage()
  await agent.answer()
  const result = await flow

  // Then
  expect(result.success).toBe(true)
  expect(agent.lastPrompt().conversationId).toBe("notebook-chat")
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
    const { flow } = firstMessage({ notebookContext: { snapshot, readSeq: 1 } })
    await agent.answer()
    await flow

    // Then a digest alone never counts as reading the new revision
    const [block] = agent.lastPrompt().prompt
    const text = block.type === "text" ? block.text : ""
    expect(text).toContain("edited: [cell-1]")
    expect(text.includes("<notebook_context>")).toBe(included)
    expect(agent.onNotebookRead.mock.calls).toEqual(
      included ? [["notebook-chat", { bufferId: 7, readSeq: 1 }]] : [],
    )
  },
)

it("adds and sends nothing when a notebook chat's first message cannot be saved, and keeps the user's actions for the next message", async () => {
  // Given
  const agent = connectAgent()

  // When
  const { flow, events, finishDigest } = firstMessage({ saved: false })
  const result = await flow

  // Then
  expect(result).toEqual({ success: false })
  expect(events).toEqual([expect.stringMatching(/^saved /)])
  expect(agent.prompts()).toEqual([])
  expect(finishDigest.mock.calls).toEqual([[false]])
})

it("stores the model that answered and the elapsed turn time on the anchor before persisting the reply", async () => {
  // Given
  const agent = connectAgent()
  const now = vi.spyOn(performance, "now").mockReturnValue(1_000)
  const { flow, callbacks, added } = firstMessage()
  const { updateMessage, persistMessages } = callbacks
  await vi.waitFor(() => expect(agent.prompts()).toHaveLength(1))

  // When the agent answers 20 seconds later
  now.mockReturnValue(21_000)
  await agent.answer("Opus")
  await flow

  // Then
  expect(updateMessage).toHaveBeenCalledWith(
    "notebook-chat",
    added("assistant")?.id,
    { model: "Opus · Claude Code" },
  )
  expect(updateMessage).toHaveBeenLastCalledWith(
    "notebook-chat",
    added("assistant")?.id,
    { turnDurationMs: 20_000 },
  )
  expect(updateMessage.mock.invocationCallOrder.at(-1)).toBeLessThan(
    persistMessages.mock.invocationCallOrder[0],
  )
})

it("keeps empty display text when sending only an image", async () => {
  // Given
  const agent = connectAgent()
  const image = { mimeType: "image/png", data: "iVBORw0KGgo=" }

  // When
  const { flow, added } = firstMessage({ userMessage: "", images: [image] })
  await agent.answer()
  await flow

  // Then
  expect(agent.lastPrompt().prompt).toContainEqual({ type: "image", ...image })
  expect(added("user")).toMatchObject({
    content: expect.stringContaining("edited: [cell-1]") as string,
    displayUserMessage: "",
    images: [image],
  })
})

it.each([
  { message: "/review", agentCommand: true },
  { message: "Show me the trades", agentCommand: false },
])(
  "saves $message as an agent command, which takes no user actions along: $agentCommand",
  async ({ message, agentCommand }) => {
    // Given
    const agent = connectAgent()

    // When
    const { flow, added, callbacks } = firstMessage({
      userMessage: message,
      agentCommand,
    })
    await agent.answer()
    await flow

    // Then a retry sends it as a command again, and the actions stay for the
    // next message
    expect(added("user")?.agentCommand).toBe(agentCommand || undefined)
    expect(callbacks.captureUserActionDigest).toHaveBeenCalledTimes(
      agentCommand ? 0 : 1,
    )
  },
)
