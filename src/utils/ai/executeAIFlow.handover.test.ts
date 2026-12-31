import { afterEach, expect, it, vi } from "vitest"
import type { MCPBridgeClient } from "../mcp/MCPBridgeClient"
import type {
  AgentConfig,
  AgentInboundMessage,
  AgentOutboundMessage,
  AgentPromptImage,
  AgentPromptMessage,
  AgentTurnResult,
} from "../localAgent/protocol"
import {
  LocalAgentChannel,
  registerLocalAgentChannel,
  unregisterLocalAgentChannel,
} from "../localAgent/localAgentChannel"
import {
  agentConfigFor,
  LOCAL_AGENT_MODEL,
} from "../localAgent/localAgentModel"
import {
  priorConversationFor,
  withReceipt,
  MAX_HISTORY_CHARS,
} from "../localAgent/priorConversation"
import { toApiMessages } from "./contextCompaction"
import { latestContextUsage } from "./tokenCount"
import type { ConversationMessage } from "../../providers/AIConversationProvider/types"
import { createEmptyDigest } from "../../providers/AIConversationProvider/userActionDigest"
import { STEERED_ABORT_REASON } from "../../providers/AIStatusProvider"
import { READ_DETAILS_WITHHELD } from "../tools/agentReadPolicy"
import {
  type AIFlowCallbacks,
  type AIFlowConfig,
  createChatFlowConfig,
  createFixFlowConfig,
  createHealthIssueFlowConfig,
  createSchemaExplainFlowConfig,
  executeAIFlow,
} from "./executeAIFlow"

vi.mock("../../modules/ConsoleEventTracker", () => ({
  trackEvent: () => Promise.resolve(),
}))

const CONVERSATION_ID = "conversation-1"

// Turns another model answered: the agent has not read them.
const apiTurns: ConversationMessage[] = [
  {
    id: "api-question",
    role: "user",
    content: "Which tables hold trades?",
    timestamp: 1,
  },
  {
    id: "api-answer",
    role: "assistant",
    content: "The trades table.",
    timestamp: 2,
  },
]
const priorText = (...args: Parameters<typeof priorConversationFor>) =>
  priorConversationFor(...args).text
const HANDED_OVER =
  "The user talked to another assistant in this chat before switching to you. Earlier messages, oldest first:"
const UNDELIVERED =
  "Earlier messages in this chat that did not reach you, oldest first:"
const earlier = (...lines: string[]) =>
  ["<earlier_conversation>", ...lines, "</earlier_conversation>"].join("\n")
const apiHandOver = [
  HANDED_OVER,
  "User: Which tables hold trades?",
  "Assistant: The trades table.",
]

let channel: LocalAgentChannel | null = null

afterEach(() => {
  if (channel) {
    unregisterLocalAgentChannel(channel)
    channel.dispose()
  }
  channel = null
  vi.unstubAllGlobals()
})

const promptText = (agent: ReturnType<typeof connectAgent>) =>
  agent
    .lastPrompt()
    .prompt.map((block) => (block.type === "text" ? block.text : ""))
    .join("")

// The bridge: it records what the console writes, and fails to write a prompt
// once `dropPrompts` is set.
const connectAgent = (read = true, cwd = "/tmp/workspace") => {
  const sent: AgentInboundMessage[] = []
  let deliver: (msg: AgentOutboundMessage) => void = () => undefined
  const bridge = { dropPrompts: false, read, schema: true }
  const client = {
    canSendAgentMessage: () => true,
    on: (_event: "agentMessage", handler: typeof deliver) => {
      deliver = handler
      return () => undefined
    },
    sendAgentMessage: (msg: AgentInboundMessage) => {
      if (msg.type === "agent_prompt" && bridge.dropPrompts) return false
      sent.push(msg)
      return true
    },
  } as unknown as MCPBridgeClient
  const agentChannel = new LocalAgentChannel(client, {
    info: { id: "claude", label: "Claude Code", cwd },
    canRead: () => bridge.read,
    canAccessSchema: () => bridge.schema,
    onNotebookRead: vi.fn(),
  })
  channel = agentChannel
  registerLocalAgentChannel(agentChannel)
  const lastPrompt = () => {
    const prompt = sent.findLast((msg) => msg.type === "agent_prompt")
    if (prompt?.type !== "agent_prompt") throw new Error("Expected a prompt")
    return prompt
  }
  // The agent has the message now.
  const dispatch = ({ conversationId, turnId }: AgentPromptMessage) =>
    deliver({
      v: "0.6.0",
      type: "agent_update",
      conversationId,
      turnId,
      update: { kind: "dispatched" },
    })
  const end = (
    prompt: AgentPromptMessage,
    result: AgentTurnResult,
    reply?: string,
  ) => {
    if (result.outcome === "completed" && result.dispatched !== false)
      dispatch(prompt)
    if (reply)
      deliver({
        v: "0.6.0",
        type: "agent_update",
        conversationId: prompt.conversationId,
        turnId: prompt.turnId,
        update: { kind: "message_chunk", messageId: "reply", text: reply },
      })
    deliver({
      v: "0.6.0",
      type: "agent_turn_end",
      conversationId: prompt.conversationId,
      turnId: prompt.turnId,
      result,
    })
  }
  const reportImages = (acceptsImages: boolean) =>
    deliver({
      v: "0.6.0",
      type: "agent_status",
      state: "ready",
      config: null,
      error: null,
      acceptsImages,
    })
  const reportStatus = (
    config: AgentConfig | null,
    conversationConfigs?: Record<string, AgentConfig>,
  ) =>
    deliver({
      v: "0.6.0",
      type: "agent_status",
      state: "ready",
      config,
      conversationConfigs,
      error: null,
    })
  return {
    channel: agentChannel,
    bridge,
    sent,
    lastPrompt,
    dispatch,
    end,
    reportImages,
    reportStatus,
  }
}

type Agent = ReturnType<typeof connectAgent>

// A page that connects again to the same agent session.
const reload = (agent: Agent) => {
  unregisterLocalAgentChannel(agent.channel)
  agent.channel.dispose()
  return connectAgent(agent.bridge.read)
}

const COMPLETED: AgentTurnResult = {
  outcome: "completed",
  stopReason: "end_turn",
  usage: null,
}
const CANCELLED: AgentTurnResult = {
  outcome: "completed",
  stopReason: "cancelled",
  usage: null,
}
const STOPPED_BEFORE: AgentTurnResult = { ...CANCELLED, dispatched: false }

// The chat's transcript, kept as the conversation provider keeps it.
const chatOf = (history: ConversationMessage[]) => {
  const messages = [...history]
  const patch = (id: string, updates: Partial<ConversationMessage>) => {
    const index = messages.findIndex((message) => message.id === id)
    if (index >= 0) messages[index] = { ...messages[index], ...updates }
  }
  const callbacks: AIFlowCallbacks = {
    addMessage: (message) => {
      messages.push({ ...message, id: message.id ?? crypto.randomUUID() })
    },
    updateMessage: (_, id, updates) => patch(id, updates),
    markReceived: (_, receipt) => {
      messages.splice(0, messages.length, ...withReceipt(messages, receipt))
    },
    setStatus: () => undefined,
    setIsStreaming: () => undefined,
    persistMessages: () => Promise.resolve(),
  }
  return { messages, callbacks }
}

type Chat = ReturnType<typeof chatOf>

const chatTurn = (
  chat: Chat,
  request: string,
  {
    signal,
    ...message
  }: {
    signal?: AbortSignal
    agentCommand?: boolean
    images?: AgentPromptImage[]
    currentSQL?: string
    isFirstMessage?: boolean
  },
): AIFlowConfig =>
  createChatFlowConfig({
    conversationId: CONVERSATION_ID,
    userMessage: request,
    conversationHistory: [...chat.messages],
    isFirstMessage: false,
    ...message,
    settings: { model: LOCAL_AGENT_MODEL, apiKey: "" },
    localAgentChannel: channel,
    questClient: {} as never,
    hasSchemaAccess: false,
    abortSignal: signal,
  })

const schemaExplanation = (chat: Chat): AIFlowConfig => ({
  ...createSchemaExplainFlowConfig({
    conversationId: CONVERSATION_ID,
    settings: { model: LOCAL_AGENT_MODEL, apiKey: "" },
    localAgentChannel: channel,
    questClient: {} as never,
    hasSchemaAccess: true,
    tableName: "trades",
    schema: "CREATE TABLE trades (price DOUBLE);",
    kindLabel: "table",
    schemaDisplayData: { tableName: "trades", kind: "table" },
  }),
  conversationHistory: [...chat.messages],
})

// Sends a turn, then lets the bridge reply with `result`.
const answered = async (
  agent: Agent,
  chat: Chat,
  config: AIFlowConfig,
  result: AgentTurnResult,
) => {
  const flow = executeAIFlow(config, chat.callbacks)
  agent.end(agent.lastPrompt(), result)
  await flow
}

// The user stops a turn before the agent's first update.
const stopped = async (
  agent: Agent,
  chat: Chat,
  request: string,
  reply: (prompt: AgentPromptMessage) => void,
) => {
  const abort = new AbortController()
  const flow = executeAIFlow(
    chatTurn(chat, request, { signal: abort.signal }),
    chat.callbacks,
  )
  const prompt = agent.lastPrompt()
  abort.abort()
  reply(prompt)
  await flow
}

it.each<{
  name: string
  run: (agent: Agent, chat: Chat) => Promise<void>
  readHistory: boolean
  undelivered?: string[]
}>([
  {
    name: "a turn the bridge accepted",
    run: (agent, chat) =>
      answered(agent, chat, chatTurn(chat, "Count trades", {}), COMPLETED),
    readHistory: true,
  },
  {
    name: "a turn stopped before its first update, which the agent had",
    run: (agent, chat) =>
      stopped(agent, chat, "Count trades", (prompt) =>
        agent.end(prompt, CANCELLED),
      ),
    readHistory: true,
  },
  {
    name: "a turn stopped before its first update, which the agent has not ended",
    run: (agent, chat) => stopped(agent, chat, "Count trades", agent.dispatch),
    readHistory: true,
  },
  {
    name: "a turn stopped before the agent got it",
    run: (agent, chat) =>
      stopped(agent, chat, "Count trades", (prompt) =>
        agent.end(prompt, STOPPED_BEFORE),
      ),
    readHistory: false,
    undelivered: ["User: Count trades"],
  },
  {
    name: "a turn stopped while it waited for the one before it",
    run: async (agent, chat) => {
      await stopped(agent, chat, "Count trades", agent.dispatch)
      await stopped(agent, chat, "Chart trades", (prompt) =>
        agent.end(prompt, STOPPED_BEFORE),
      )
    },
    readHistory: true,
    undelivered: ["User: Chart trades"],
  },
  {
    name: "a turn that failed once the agent had it",
    run: async (agent, chat) => {
      const flow = executeAIFlow(
        chatTurn(chat, "Count trades", {}),
        chat.callbacks,
      )
      agent.dispatch(agent.lastPrompt())
      agent.end(agent.lastPrompt(), {
        outcome: "failed",
        error: "Prompt is too long",
      })
      await flow
    },
    readHistory: true,
  },
  {
    name: "a turn whose prompt could not be written",
    run: async (agent, chat) => {
      agent.bridge.dropPrompts = true
      await executeAIFlow(chatTurn(chat, "Count trades", {}), chat.callbacks)
    },
    readHistory: false,
    undelivered: ["User: Count trades"],
  },
  {
    name: "an agent command",
    run: (agent, chat) =>
      answered(
        agent,
        chat,
        chatTurn(chat, "/review", { agentCommand: true }),
        COMPLETED,
      ),
    readHistory: false,
  },
  {
    name: "a schema explanation",
    run: (agent, chat) =>
      answered(agent, chat, schemaExplanation(chat), COMPLETED),
    readHistory: false,
  },
])(
  "hands the agent's next prompt the earlier history only until it read it, and its own turn only if it did not get it, after $name",
  async ({ run, readHistory, undelivered = [] }) => {
    // Given a chat another model answered, and a turn addressed to the agent
    const agent = connectAgent()
    const chat = chatOf(apiTurns)

    // When the turn ends
    await run(agent, chat)

    // Then the agent's next prompt carries the earlier history while the
    // agent has not read it, and the turns that did not reach the agent
    expect(
      priorText(chat.messages, agent.channel.sessionId, agent.channel),
    ).toBe(
      readHistory && undelivered.length === 0
        ? null
        : earlier(
            ...(readHistory ? [UNDELIVERED] : apiHandOver),
            ...undelivered,
          ),
    )
  },
)

// A bridge that lost the agent's session refuses the prompt and asks for the
// history the session had.
const answeredByNewSession = async (
  agent: Agent,
  chat: Chat,
  config: AIFlowConfig,
) => {
  const flow = executeAIFlow(config, chat.callbacks)
  const refused = agent.lastPrompt()
  agent.end(refused, {
    outcome: "failed",
    needsHistory: true,
    error: "The agent started a new session.",
  })
  await vi.waitFor(() => expect(agent.lastPrompt()).not.toBe(refused))
  agent.end(agent.lastPrompt(), COMPLETED)
  await flow
  return refused
}

it("gives a new agent session the earlier chat with a quick action, and only once", async () => {
  // Given a chat with the agent
  const agent = connectAgent()
  const chat = chatOf([])
  await answered(
    agent,
    chat,
    chatTurn(chat, "Call this report Cobalt", {}),
    COMPLETED,
  )

  // When a quick action is the first prompt after its session is lost
  const refused = await answeredByNewSession(
    agent,
    chat,
    schemaExplanation(chat),
  )

  // Then the quick action alone carries no history, and the resent one does
  const textOf = ({ prompt }: AgentPromptMessage) => JSON.stringify(prompt)
  expect(refused.continuesSession).toBe(true)
  expect(textOf(refused)).not.toContain("Cobalt")
  expect(promptText(agent)).toContain("User: Call this report Cobalt")
  expect(promptText(agent)).toContain("CREATE TABLE trades")

  // And the next message does not repeat it
  await answered(
    agent,
    chat,
    chatTurn(chat, "What is it called?", {}),
    COMPLETED,
  )
  expect(promptText(agent)).not.toContain("Cobalt")
})

it.each([
  { message: "did not get", replacedAt: "setup", handedOver: true },
  { message: "was never sent", replacedAt: "waiting", handedOver: true },
  { message: "already has", replacedAt: "running", handedOver: false },
])(
  "hands the agent a message it $message, replaced by the next one, exactly once",
  async ({ replacedAt, handedOver }) => {
    // Given a chat with the agent, and in one case a turn that is stopping
    const agent = connectAgent()
    const chat = chatOf([])
    await answered(agent, chat, chatTurn(chat, "Hello", {}), COMPLETED)
    const send = (request: string) => {
      const abort = new AbortController()
      const config = chatTurn(chat, request, { signal: abort.signal })
      return { abort, flow: executeAIFlow(config, chat.callbacks) }
    }
    const stopping = replacedAt === "waiting" ? send("List all tables") : null
    stopping?.abort.abort()

    // When the user replaces a message, and the agent then ends the turn that
    // was sent to it
    const replaced = send("Only use the trades table")
    const sentBefore = agent.lastPrompt()
    replaced.abort.abort(STEERED_ABORT_REASON)
    const next = send("Group by symbol")
    agent.end(sentBefore, {
      ...CANCELLED,
      ...(handedOver && { dispatched: false }),
    })
    await vi.waitFor(() => expect(agent.lastPrompt()).not.toBe(sentBefore))

    // Then the next prompt has the replaced message, and the stopped one
    // before it, only if the agent lacks them
    const lacking = earlier(
      UNDELIVERED,
      ...(stopping ? ["User: List all tables"] : []),
      "User: Only use the trades table",
    )
    expect(promptText(agent)).toBe(
      handedOver ? `${lacking}\n\nGroup by symbol` : "Group by symbol",
    )
    agent.end(agent.lastPrompt(), COMPLETED)
    await Promise.all([stopping?.flow, replaced.flow, next.flow])

    // And a later one repeats it only to a session that lost the chat
    const later = await answeredByNewSession(
      agent,
      chat,
      chatTurn(chat, "Chart it", {}),
    )
    expect(later.prompt).toEqual([{ type: "text", text: "Chart it" }])
    expect(promptText(agent)).toContain("User: Only use the trades table")
    expect(promptText(agent).includes("List all tables")).toBe(!!stopping)
  },
)

const NOT_STARTED: AgentTurnResult = {
  outcome: "failed",
  error: "Open Claude Code in your terminal and sign in, then try again.",
}
const LONG_TEXT = `${"log line ".repeat(400)}Exclude the TEST venue.`
const LONG_SQL = `SELECT ${"x".repeat(12_000)}`
const image = (name: string) => ({ mimeType: "image/png", data: name })
const images = (...names: string[]) => names.map(image)

// Messages the agent never got, the lines the next message takes along, and
// the images.
it.each<{
  name: string
  run: (agent: Agent, chat: Chat) => Promise<unknown>
  next?: Parameters<typeof chatTurn>[2]
  lines: string[]
  withImages?: string[]
}>([
  {
    name: "long, with an image, stopped before it arrived",
    run: (agent, chat) => {
      agent.reportImages(true)
      const config = chatTurn(chat, LONG_TEXT, { images: images("chart") })
      return answered(agent, chat, config, STOPPED_BEFORE)
    },
    next: { images: images("own") },
    lines: [
      UNDELIVERED,
      "User: [The user attached an image here: image 1 of this prompt.]",
      LONG_TEXT,
    ],
    withImages: ["chart", "own"],
  },
  {
    name: "with an image the agent no longer reads",
    run: (agent, chat) => {
      agent.reportImages(false)
      const config = chatTurn(chat, "Read it", { images: images("chart") })
      return answered(agent, chat, config, NOT_STARTED)
    },
    lines: [
      UNDELIVERED,
      "User: [The user attached an image here. Not included.]",
      "Read it",
    ],
  },
  {
    name: "with more images than one prompt takes",
    run: async (agent, chat) => {
      agent.reportImages(true)
      for (const [text, ...names] of [
        ["Old", "1", "2"],
        ["New", "3", "4"],
      ]) {
        const config = chatTurn(chat, text, { images: images(...names) })
        await answered(agent, chat, config, NOT_STARTED)
      }
    },
    next: { images: images("own") },
    lines: [
      UNDELIVERED,
      "User: [The user attached 2 images here: image 3 of this prompt. 1 not included.]",
      "Old",
      "User: [The user attached 2 images here: image 1, 2 of this prompt.]",
      "New",
    ],
    withImages: ["3", "4", "1", "own"],
  },
  {
    name: "about a very long query",
    run: (agent, chat) => {
      const config = chatTurn(chat, "Only the last hour", {
        currentSQL: LONG_SQL,
        isFirstMessage: true,
      })
      return answered(agent, chat, config, NOT_STARTED)
    },
    next: { currentSQL: LONG_SQL },
    lines: [
      UNDELIVERED,
      "User: Only the last hour",
      "Attached SQL:",
      LONG_SQL,
      `Current canonical SQL (use this version, not historical SQL above):\n${LONG_SQL}`,
    ],
  },
  {
    name: "a command and a quick action, that did not run",
    run: async (agent, chat) => {
      agent.reportImages(true)
      const command = chatTurn(chat, "/review style", {
        agentCommand: true,
        images: images("mockup"),
      })
      await answered(agent, chat, command, STOPPED_BEFORE)
      await answered(
        agent,
        chat,
        {
          ...schemaExplanation(chat),
          ...diagnosticActions[0].config(),
          // The next prompt tells these again.
          notebookContext: {
            snapshot: null,
            workspace: { tabs: [] },
            digest: { ...createEmptyDigest(), deleted: new Set(["cell-A"]) },
          },
        },
        NOT_STARTED,
      )
    },
    lines: [
      UNDELIVERED,
      "User: [The user attached an image here: image 1 of this prompt.]",
      "(sent the command /review style, which did not run)",
      "User: Fix this SQL query that has an error:",
      "",
      "```sql\nSELECT pric FROM trades\n```",
      "",
      "Error: Invalid column: pric",
      "",
      "Propose the fixed query with the suggest_query tool, so that the user can accept or reject it.",
    ],
    withImages: ["mockup"],
  },
  {
    name: "saved without its answer by a reload",
    run: async (agent, chat) => {
      await answered(agent, chat, chatTurn(chat, "First", {}), STOPPED_BEFORE)
      chat.messages.pop()
    },
    lines: [UNDELIVERED, "User: First"],
  },
  {
    name: "followed by an API model's turn, 20 messages back",
    run: async (agent, chat) => {
      const config = chatTurn(chat, LONG_TEXT, {})
      await answered(agent, chat, config, NOT_STARTED)
      for (let i = 0; i < 10; i++)
        chat.messages.push(
          ...apiTurns.map((turn) => ({ ...turn, id: `${turn.id}${i}` })),
        )
    },
    lines: [
      HANDED_OVER,
      `User: ${LONG_TEXT}`,
      ...Array.from({ length: 10 }, () => apiHandOver.slice(1)).flat(),
    ],
  },
  {
    name: "sent to another agent",
    run: async (agent, chat) => {
      const other = connectAgent(true, "/tmp/other")
      await answered(other, chat, chatTurn(chat, LONG_TEXT, {}), NOT_STARTED)
      unregisterLocalAgentChannel(other.channel)
      other.channel.dispose()
      channel = agent.channel
      registerLocalAgentChannel(agent.channel)
    },
    lines: [HANDED_OVER, `User: ${LONG_TEXT}`],
  },
  {
    name: "sent to it, but which only another agent got",
    run: async (agent, chat) => {
      await answered(agent, chat, chatTurn(chat, LONG_TEXT, {}), NOT_STARTED)
      const other = connectAgent(true, "/tmp/other")
      await answered(other, chat, chatTurn(chat, "Hi", {}), COMPLETED)
      unregisterLocalAgentChannel(other.channel)
      other.channel.dispose()
      channel = agent.channel
      registerLocalAgentChannel(agent.channel)
    },
    lines: [HANDED_OVER, `User: ${LONG_TEXT}`, "User: Hi"],
  },
])(
  "takes a message no agent got along with the next one, whole and once: $name",
  async ({ run, next = {}, lines, withImages = [] }) => {
    // Given a chat with a message that did not arrive
    let agent = connectAgent()
    const chat = chatOf([])
    await run(agent, chat)

    // When the user sends the next message
    await answered(agent, chat, chatTurn(chat, "Next", next), COMPLETED)

    // Then it takes the lost one along
    const [text, ...attached] = agent.lastPrompt().prompt
    expect(text).toEqual({
      type: "text",
      text: `${earlier(...lines)}\n\nNext`,
    })
    expect(attached).toEqual(
      images(...withImages).map((block) => ({ type: "image", ...block })),
    )

    // And later ones do not repeat it, also after a reload
    for (const reloaded of [false, true]) {
      if (reloaded) agent = reload(agent)
      await answered(agent, chat, chatTurn(chat, "Later", {}), COMPLETED)
      expect(promptText(agent)).toBe("Later")
    }
  },
)

it("sends a re-typed prompt once after reloading before dispatch and records receipt for both", async () => {
  // Given a prompt saved before dispatch and reloaded without its assistant anchor
  let agent = connectAgent()
  const chat = chatOf([])
  await answered(
    agent,
    chat,
    chatTurn(chat, "Analyze trades", {}),
    STOPPED_BEFORE,
  )
  chat.messages.pop()
  agent = reload(agent)

  // When the user re-types the identical prompt
  await answered(agent, chat, chatTurn(chat, "Analyze trades", {}), COMPLETED)

  // Then the prompt is sent once without an earlier_conversation duplicate
  expect(promptText(agent)).toBe("Analyze trades")
  expect(chat.messages[0].receivedBy).toEqual([agent.channel.sessionId])

  // And a subsequent turn does not replay the original undelivered message
  await answered(agent, chat, chatTurn(chat, "Next", {}), COMPLETED)
  expect(promptText(agent)).toBe("Next")
})

const grantedApiTurns = apiTurns.map((turn) => ({
  ...turn,
  readAccess: "granted" as const,
}))
const WITHHELD =
  "Earlier conversation context was withheld because Read permission is off."

it.each(
  [
    {
      turns: "another model's turns",
      history: grantedApiTurns,
      withoutRead: answered,
      carried: apiHandOver,
    },
    {
      turns: "its lost session's turns",
      history: [],
      withoutRead: answeredByNewSession,
      carried: [UNDELIVERED, "User: Find the top price"],
    },
  ].flatMap((state) =>
    [false, true].map((reloaded) => ({ ...state, reloaded })),
  ),
)(
  "gives the agent $turns, withheld without Read, once Read is on (after a reload: $reloaded)",
  async ({ history, withoutRead, carried, reloaded }) => {
    // Given a chat whose turns need Read, and a prompt sent without it
    let agent = connectAgent()
    const chat = chatOf(history)
    if (!history.length)
      await answered(
        agent,
        chat,
        chatTurn(chat, "Find the top price", {}),
        COMPLETED,
      )
    agent.bridge.read = false
    await withoutRead(agent, chat, chatTurn(chat, "Add a title", {}), COMPLETED)
    expect(promptText(agent)).toBe(`${WITHHELD}\n\nAdd a title`)
    if (reloaded) agent = reload(agent)

    // When the user goes on without Read, then turns it on
    const sent: string[] = []
    for (const [request, read] of [
      ["Still off", false],
      ["Now on", true],
      ["Later", true],
    ] as const) {
      agent.bridge.read = read
      await answered(agent, chat, chatTurn(chat, request, {}), COMPLETED)
      sent.push(promptText(agent))
    }

    // Then the agent gets them with the first prompt that may carry them
    expect(sent).toEqual([
      `${WITHHELD}\n\nStill off`,
      `${earlier(...carried)}\n\nNow on`,
      "Later",
    ])
  },
)

const RESTORED = "Your earlier conversation in this chat, oldest first:"
const COMMAND = "User: (sent the previous agent's command /review)"

it.each(
  [
    {
      state: "a chat's first message",
      before: async () => {},
      continuesSession: undefined,
      missing: null,
      restored: [RESTORED, COMMAND],
    },
    {
      state: "after messages the session has",
      before: (agent: Agent, chat: Chat) =>
        answered(agent, chat, chatTurn(chat, "Hello", {}), COMPLETED),
      continuesSession: true,
      missing: null,
      restored: [RESTORED, "User: Hello", COMMAND],
    },
    {
      state: "after another model's messages",
      history: apiTurns,
      before: async () => {},
      continuesSession: undefined,
      missing: apiHandOver,
      restored: [RESTORED, ...apiHandOver.slice(1), COMMAND],
    },
    {
      state: "after another model's messages that Read withheld",
      history: grantedApiTurns,
      before: (agent: Agent, chat: Chat) => {
        agent.bridge.read = false
        return answered(agent, chat, chatTurn(chat, "Hello", {}), COMPLETED)
      },
      continuesSession: true,
      missing: apiHandOver,
      restored: [RESTORED, ...apiHandOver.slice(1), "User: Hello", COMMAND],
    },
  ].flatMap((state) =>
    [false, true].map((sessionLost) => ({ ...state, sessionLost })),
  ),
)(
  "says whether a command continues the session, and hands over what is missing with the next message (session lost: $sessionLost): $state",
  async ({
    history = [],
    before,
    continuesSession,
    missing,
    restored,
    sessionLost,
  }) => {
    // Given a chat
    const agent = connectAgent()
    const chat = chatOf(history)
    await before(agent, chat)

    // When the user sends a command, then messages with Read on
    const command = chatTurn(chat, "/review", { agentCommand: true })
    await answered(agent, chat, command, COMPLETED)

    // Then only the field says that the command leaves history out
    expect(promptText(agent)).toBe("/review")
    expect(agent.lastPrompt().continuesSession).toBe(continuesSession)

    // And the next message has what the session lacks, or all if it is new
    agent.bridge.read = true
    const next = chatTurn(chat, "Next", {})
    if (sessionLost) await answeredByNewSession(agent, chat, next)
    else await answered(agent, chat, next, COMPLETED)
    const carried = sessionLost ? restored : missing
    expect(promptText(agent)).toBe(
      carried ? `${earlier(...carried)}\n\nNext` : "Next",
    )
    await answered(agent, chat, chatTurn(chat, "Later", {}), COMPLETED)
    expect(promptText(agent)).toBe("Later")
  },
)

// What each answer after the first `from` messages says it lacks of the chat.
const noticesOf = (chat: Chat, from = 0) =>
  chat.messages
    .slice(from)
    .filter(({ role }) => role === "assistant")
    .map(({ operationHistory = [] }) =>
      operationHistory.flatMap(({ transcriptBlock: block }) =>
        block?.kind === "notice"
          ? `${block.notice.title}. ${block.notice.description}`
          : [],
      ),
    )
const LACKS_ALL = "Claude Code can't see your earlier conversation."
const LACKS_PART = "Claude Code can't see all of your earlier conversation."
const READ_OFF =
  "Its Read permission is off. You can turn it on in Assistant settings."
const TOO_LONG =
  "It is too long to hand over in full. Repeat what matters in your next message."
// Another model's chat of 30 messages, of which one hand-over takes 20.
const longChat = () =>
  Array.from({ length: 30 }, (_, i) => ({
    ...apiTurns[i % 2],
    id: `api-${i}`,
    content: `Message ${i}.${"x".repeat(MAX_HISTORY_CHARS / 20 - 50)}`,
  }))

it("does not hand a long chat over in pieces, and tells the user once", async () => {
  // Given 30 messages of another model's chat
  let agent = connectAgent()
  const chat = chatOf(longChat())

  // When the user sends the agent three messages, the last after a reload
  const carried: string[][] = []
  for (const request of ["First", "Second", "Third"]) {
    if (request === "Third") agent = reload(agent)
    await answered(agent, chat, chatTurn(chat, request, {}), COMPLETED)
    carried.push(promptText(agent).match(/Message \d+|\d+ earlier.*/g) ?? [])
  }

  // Then the first has the newest and says how many are missing, and that is all
  const numbered = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, i) => `Message ${from + i}`)
  expect(carried).toEqual([
    ["10 earlier messages are not included.", ...numbered(10, 30)],
    [],
    [],
  ])
  expect(noticesOf(chat, 30)).toEqual([[`${LACKS_PART} ${TOO_LONG}`], [], []])
})

it("tells the user once what the agent lacks when its session is lost as well", async () => {
  // Given turns the agent and then another model answered with Read, now off
  const agent = connectAgent()
  const chat = chatOf([])
  await answered(agent, chat, chatTurn(chat, "Top price?", {}), COMPLETED)
  chat.messages.push(...grantedApiTurns)
  agent.bridge.read = false

  // When a new session answers the next message
  await answeredByNewSession(agent, chat, chatTurn(chat, "Next", {}))

  // Then the answer has one notice, for the prompt that ran
  expect(noticesOf(chat, 4)).toEqual([[`${LACKS_ALL} ${READ_OFF}`]])
})

it.each(["Retry", "a reload", "a mark that was not saved"] as const)(
  "tells the user again what an agent lacks when the answer that said so is gone: %s",
  async (cause) => {
    // Given a long chat handed over to an agent, whose answer did not stay
    let agent = connectAgent()
    const chat = chatOf(longChat())
    if (cause === "a mark that was not saved")
      chat.callbacks.markReceived = undefined
    await answered(agent, chat, chatTurn(chat, "First", {}), COMPLETED)
    chat.messages.splice(cause === "Retry" ? 30 : 31)
    if (cause === "a reload") agent = reload(agent)

    // When the user sends the message again, or two others
    await answered(agent, chat, chatTurn(chat, "Next", {}), COMPLETED)
    expect(promptText(agent)).toBe("Next")
    await answered(agent, chat, chatTurn(chat, "Later", {}), COMPLETED)

    // Then the first answer that stays says it, once
    expect(noticesOf(chat, 30)).toEqual([[`${LACKS_PART} ${TOO_LONG}`], []])
  },
)

it("tells the user nothing about a quick action or a command, which take no history along", async () => {
  // Given a long chat of another model
  const agent = connectAgent()
  const chat = chatOf(longChat())

  // When the user sends both, and then the session is lost
  await answered(agent, chat, schemaExplanation(chat), COMPLETED)
  const command = chatTurn(chat, "/review", { agentCommand: true })
  await answered(agent, chat, command, COMPLETED)
  expect(noticesOf(chat, 30)).toEqual([[], []])
  await answeredByNewSession(agent, chat, schemaExplanation(chat))

  // Then only the action that restored the chat says what was left out
  expect(noticesOf(chat, 30)).toEqual([[], [], [`${LACKS_PART} ${TOO_LONG}`]])
})

it.each(["the restored prompt runs", "the user stops it before"] as const)(
  "forgets how full a lost session was as soon as the bridge says so: %s",
  async (end) => {
    // Given a chat that nearly filled its agent session
    let agent = connectAgent()
    const { sessionId } = agent.channel
    const chat = chatOf([])
    await answered(agent, chat, chatTurn(chat, "Count trades", {}), COMPLETED)
    chat.messages[1].contextUsage = { used: 90, size: 100, sessionId }
    const shown = () => latestContextUsage(chat.messages, sessionId)
    expect(shown()).toMatchObject({ used: 90 })

    // When the bridge answers the next message from a new session
    const abort = new AbortController()
    const config = chatTurn(chat, "Chart them", { signal: abort.signal })
    const flow = executeAIFlow(config, chat.callbacks)
    const refused = agent.lastPrompt()
    if (end !== "the restored prompt runs") abort.abort()
    expect(shown()).toMatchObject({ used: 90 })
    agent.end(refused, {
      outcome: "failed",
      needsHistory: true,
      error: "The agent started a new session.",
    })

    // Then its level is not known, before anything else happens
    expect(shown()).toBeNull()
    if (end === "the restored prompt runs") {
      await vi.waitFor(() => expect(agent.lastPrompt()).not.toBe(refused))
      agent.end(agent.lastPrompt(), COMPLETED)
    }
    await flow
    expect(shown()).toBeNull()

    // And after a reload the next message still gives a new session the chat
    agent = reload(agent)
    await answeredByNewSession(agent, chat, chatTurn(chat, "Next", {}))
    expect(promptText(agent)).toContain(`${RESTORED}\nUser: Count trades`)
    expect(shown()).toBeNull()
  },
)

it.each([
  "stopped before needsHistory arrives",
  "restore retry fails before dispatch",
] as const)(
  "clears channel receipts on session replacement so default model and effort stay available when %s",
  async (mode) => {
    // Given a paired agent reporting default model and effort after a completed turn
    const defaultConfig: AgentConfig = {
      model: {
        id: "model",
        current: "claude-opus-5-5",
        choices: [
          {
            value: "claude-opus-5-5",
            name: "Claude Opus 5.5",
            description: null,
            group: null,
          },
        ],
      },
      effort: {
        id: "effort",
        current: "high",
        choices: [
          { value: "high", name: "High", description: null, group: null },
        ],
      },
    }
    const agent = connectAgent()
    agent.reportStatus(defaultConfig, { [CONVERSATION_ID]: defaultConfig })
    const chat = chatOf([])
    await answered(agent, chat, chatTurn(chat, "Count trades", {}), COMPLETED)

    // When the session is replaced and no restored prompt is accepted
    const abort = new AbortController()
    const flow = executeAIFlow(
      chatTurn(chat, "Chart them", { signal: abort.signal }),
      chat.callbacks,
    )
    const refused = agent.lastPrompt()
    if (mode === "stopped before needsHistory arrives") abort.abort()
    agent.end(refused, {
      outcome: "failed",
      needsHistory: true,
      error: "The agent started a new session.",
    })
    if (mode === "restore retry fails before dispatch") {
      await vi.waitFor(() => expect(agent.lastPrompt()).not.toBe(refused))
      agent.end(agent.lastPrompt(), {
        outcome: "failed",
        error: "Agent failed to start",
      })
    }
    await flow

    // And the bridge clears conversationConfigs while staying connected
    agent.reportStatus(defaultConfig, {})

    // Then the channel has no stale receipts and agentConfigFor resolves default config
    expect(agent.channel.receivedMessages(CONVERSATION_ID)).toBeUndefined()
    expect(
      agentConfigFor(agent.channel, CONVERSATION_ID, chat.messages),
    ).toEqual(defaultConfig)
  },
)

it("does not repeat what it saw the agent receive when that could not be saved", async () => {
  // Given a chat whose storage takes no marks
  const agent = connectAgent()
  const chat = chatOf(apiTurns)
  chat.callbacks.markReceived = undefined
  await answered(agent, chat, chatTurn(chat, "Count trades", {}), COMPLETED)

  // When the user sends the next message
  await answered(agent, chat, chatTurn(chat, "Chart them", {}), COMPLETED)

  // Then
  expect(promptText(agent)).toBe("Chart them")
})

// Every reader of a chat's history after an agent's reply: an API model, and
// another agent's hand-over.
const readers = [
  {
    reader: "an API model",
    replay: (history: ConversationMessage[]) =>
      toApiMessages(history).at(-1)?.content,
  },
  {
    reader: "another agent",
    replay: (history: ConversationMessage[]) =>
      priorText(history, "another session", {
        canRead: true,
        canAccessSchema: true,
      }),
  },
]

it.each(readers)(
  "tells $reader that the user attached images it does not get",
  ({ replay }) => {
    const question: ConversationMessage = {
      id: "question",
      role: "user",
      content: "",
      displayUserMessage: "",
      images: [{ mimeType: "image/png", data: "AAAA" }],
      timestamp: 1,
    }
    expect(replay([question])).toContain(
      "[The user attached an image here. Not included.]",
    )
    expect(
      replay([
        {
          ...question,
          content: "Which is odd?",
          displayUserMessage: "Which is odd?",
          images: [...question.images!, ...question.images!],
        },
      ]),
    ).toMatch(
      /(?=[\s\S]*Which is odd\?)[\s\S]*\[The user attached 2 images here\. Not included\.\]/,
    )
  },
)

const suggestingReply: ConversationMessage = {
  id: "reply",
  role: "assistant",
  content: "Here is a query.",
  sql: "SELECT 42;",
  timestamp: 1,
}

it.each(
  readers.flatMap(({ reader, replay }) =>
    [
      { outcome: "did not decide on", label: "Suggested SQL" },
      {
        outcome: "rejected",
        decision: { isRejected: true },
        label: "Suggested SQL (the user rejected it)",
      },
      {
        outcome: "rejected, quoted in the reply",
        decision: { isRejected: true, content: "Try SELECT 42." },
        label: "Suggested SQL (the user rejected it)",
      },
      {
        outcome: "rejected, in a reply without text",
        decision: { isRejected: true, content: null },
        label: "Suggested SQL (the user rejected it)",
      },
    ].map((row) => ({ reader, replay, ...row })),
  ),
)(
  "gives $reader the query that an agent suggested and the user $outcome",
  ({ replay, decision, label }) => {
    expect(replay([{ ...suggestingReply, ...decision }])).toContain(
      `${label}:\nSELECT 42;`,
    )
  },
)

it("gives an API model an undecided query once when the reply quotes it", () => {
  const reply = { ...suggestingReply, content: "Try SELECT 42;" }
  expect(toApiMessages([reply])).toMatchObject([{ content: "Try SELECT 42;" }])
})

it("gives an API model the user's Markdown as written, and an agent's images as placeholders", () => {
  const src = "data:image/png;base64,iVBORw0KGgo="
  const history = (["user", "assistant"] as const).map((role) => ({
    id: role,
    role,
    content: `Explain ![dot](${src})`,
    timestamp: 1,
  }))
  expect(toApiMessages(history).map(({ content }) => content)).toEqual([
    `Explain ![dot](${src})`,
    "Explain [image: dot]",
  ])
})

it.each(readers)(
  "tells $reader that an agent reply cut off at its output limit is unfinished",
  async ({ replay }) => {
    // Given an agent reply that stopped at the agent's output limit
    vi.stubGlobal("requestAnimationFrame", () => 1)
    vi.stubGlobal("cancelAnimationFrame", () => undefined)
    const agent = connectAgent()
    const chat = chatOf([])
    const flow = executeAIFlow(
      chatTurn(chat, "List every symbol", {}),
      chat.callbacks,
    )
    agent.end(
      agent.lastPrompt(),
      { outcome: "completed", stopReason: "max_tokens", usage: null },
      "BTC-USD, ETH-USD, SOL",
    )
    await flow

    // When the next assistant reads the chat
    const replayed = replay(chat.messages)

    // Then the reply ends with a note that it was cut off
    expect(replayed).toMatch(
      /BTC-USD, ETH-USD, SOL\n+\(This reply was cut off before it finished\.\)$/m,
    )
  },
)

it.each([
  { grant: "read", marker: "readAccess" },
  { grant: "schema", marker: "schemaAccess" },
] as const)(
  "withholds later answers when the agent can remember earlier $grant context",
  async ({ grant, marker }) => {
    // Given an agent that has already had this access
    const agent = connectAgent(grant === "read")
    const chat = chatOf([])
    await answered(
      agent,
      chat,
      chatTurn(chat, "Describe trades", {}),
      COMPLETED,
    )

    // When the user revokes it and asks a follow-up
    agent.bridge[grant] = false
    await answered(
      agent,
      chat,
      chatTurn(chat, "Explain that answer", {}),
      COMPLETED,
    )

    // Then the follow-up still requires the earlier grant for replay
    expect(chat.messages.slice(-2).map((message) => message[marker])).toEqual([
      "granted",
      "granted",
    ])
    expect(
      priorText(chat.messages, "another session", agent.channel),
    ).not.toContain("Explain that answer")
  },
)

it.each([
  { asking: "the agent that gave it", reused: true },
  { asking: "an agent in another workspace", cwd: "/tmp/other", reused: false },
  { asking: "about another warning", warning: "WAL is slow", reused: false },
])(
  "shows an answer given with Read again, once Read is off, to $asking: $reused",
  async ({ cwd, warning, reused }) => {
    // Given an answer in a chat where the agent had Read, which is now off
    let agent = connectAgent()
    const chat = chatOf([])
    const ask = (issueMessage?: string): AIFlowConfig => ({
      ...(issueMessage
        ? createHealthIssueFlowConfig({
            conversationId: CONVERSATION_ID,
            settings: { model: LOCAL_AGENT_MODEL, apiKey: "" },
            localAgentChannel: channel,
            questClient: {} as never,
            hasSchemaAccess: true,
            tableName: "trades",
            issue: {
              id: "R1",
              field: "wal",
              message: issueMessage,
              severity: "warning",
            },
            tableDetails: "",
            monitoringDocs: "",
          })
        : schemaExplanation(chat)),
      conversationHistory: [...chat.messages],
      useLastMessage: true,
    })
    await answered(agent, chat, chatTurn(chat, "Hello", {}), COMPLETED)
    if (cwd === undefined) agent.bridge.read = false
    await answered(agent, chat, ask(warning && "WAL is suspended"), COMPLETED)
    if (cwd !== undefined) {
      unregisterLocalAgentChannel(agent.channel)
      agent.channel.dispose()
      agent = connectAgent(false, cwd)
    }

    // When the user runs the quick action again
    const prompts = () =>
      agent.sent.filter((frame) => frame.type === "agent_prompt").length
    const before = prompts()
    const flow = executeAIFlow(ask(warning), {
      ...chat.callbacks,
      getLastRoundMessages: () =>
        Promise.resolve({
          lastUserMessage: chat.messages.at(-2),
          lastAssistantMessage: chat.messages.at(-1),
        }),
    })
    await new Promise((resolve) => setTimeout(resolve))
    const asked = prompts() - before
    if (asked) agent.end(agent.lastPrompt(), COMPLETED)

    // Then only the same question to the same agent is not asked again
    expect((await flow).cached ?? false).toBe(reused)
    expect(asked).toBe(reused ? 0 : 1)
  },
)

it("does not send a privileged prompt if Read is revoked during preparation", async () => {
  const agent = connectAgent()
  const chat = chatOf(apiTurns)
  const result = await executeAIFlow(chatTurn(chat, "Count trades", {}), {
    ...chat.callbacks,
    saveBeforeSend: () => {
      agent.bridge.read = false
      return Promise.resolve(true)
    },
  })

  expect(result.success).toBe(false)
  expect(agent.sent).toEqual([])
  expect(chat.messages.at(-1)?.error).toContain("Read permission changed")
})

it.each<{
  moment: string
  settle: (agent: Agent, prompt: AgentPromptMessage) => void
  received: boolean
  answer?: string
}>([
  {
    moment: "does not have it",
    settle: (agent, prompt) => agent.end(prompt, STOPPED_BEFORE),
    received: false,
  },
  {
    moment: "gets it at that moment, and stops",
    settle: (agent, prompt) => agent.end(prompt, CANCELLED),
    received: true,
  },
  {
    moment: "answers it at that moment",
    settle: (agent, prompt) => agent.end(prompt, COMPLETED, "42 trades"),
    received: true,
    answer: "42 trades",
  },
])(
  "takes back a prompt that waits at the bridge when Read is revoked, and shows how it ended: the agent $moment",
  async ({ settle, received, answer }) => {
    // Given a prompt with another model's answer that the agent does not have
    vi.stubGlobal("requestAnimationFrame", () => 1)
    vi.stubGlobal("cancelAnimationFrame", () => undefined)
    const agent = connectAgent()
    const chat = chatOf(apiTurns)
    const flow = executeAIFlow(
      chatTurn(chat, "Count trades", {}),
      chat.callbacks,
    )
    const prompt = agent.lastPrompt()

    // When the user turns Read off, and changes a permission again
    agent.bridge.read = false
    agent.channel.withdrawRevokedPrompts()
    agent.channel.withdrawRevokedPrompts()

    // Then it is cancelled once, and the chat waits for how it ended
    expect(
      agent.sent.filter((msg) => msg.type === "agent_cancel"),
    ).toMatchObject([{ turnId: prompt.turnId }])
    expect(chat.messages.at(-1)?.error).toBeUndefined()
    settle(agent, prompt)
    expect((await flow).success).toBe(answer !== undefined)
    const [asked, reply] = chat.messages.slice(-2)
    expect(reply.error).toBe(
      answer
        ? undefined
        : "Read permission changed. Retry to send without the earlier context.",
    )
    if (answer) expect(reply.content).toBe(answer)
    expect(asked.receivedBy).toEqual(received ? [agent.channel.sessionId] : [])
  },
)

it("leaves a prompt that the agent has when Read is revoked", async () => {
  // Given a prompt the agent answers
  const agent = connectAgent()
  const chat = chatOf(apiTurns)
  const flow = executeAIFlow(chatTurn(chat, "Count trades", {}), chat.callbacks)
  agent.dispatch(agent.lastPrompt())

  // When
  agent.bridge.read = false
  agent.channel.withdrawRevokedPrompts()

  // Then the answer goes on
  expect(agent.sent.map(({ type }) => type)).toEqual(["agent_prompt"])
  agent.end(agent.lastPrompt(), COMPLETED)
  expect((await flow).success).toBe(true)
})

it("rechecks schema access after preparing a schema explanation without Read", async () => {
  // Given a schema-only agent and an existing chat
  const agent = connectAgent(false)
  const chat = chatOf([])
  const config = createSchemaExplainFlowConfig({
    conversationId: CONVERSATION_ID,
    settings: { model: LOCAL_AGENT_MODEL, apiKey: "" },
    localAgentChannel: channel,
    questClient: {} as never,
    hasSchemaAccess: true,
    tableName: "trades",
    schema: "CREATE TABLE trades (price DOUBLE)",
    kindLabel: "table",
    schemaDisplayData: { tableName: "trades", kind: "table" },
    useLastMessage: true,
  })

  // When the grant changes during the cache lookup
  const result = await executeAIFlow(config, {
    ...chat.callbacks,
    getLastRoundMessages: () => {
      agent.bridge.schema = false
      return Promise.resolve({})
    },
  })

  // Then the prepared prompt is refused, with an error the user can retry
  expect(result.success).toBe(false)
  expect(agent.sent).toEqual([])
  expect(chat.messages.at(-1)?.error).toBe(
    "Schema access changed. Enable schema access to retry.",
  )
})

it("blames schema access when Read and Schema access are both revoked on a schema explanation", async () => {
  // Given a local agent with both Read and Schema access preparing a schema explanation
  const agent = connectAgent(true)
  const chat = chatOf([])
  const config = createSchemaExplainFlowConfig({
    conversationId: CONVERSATION_ID,
    settings: { model: LOCAL_AGENT_MODEL, apiKey: "" },
    localAgentChannel: channel,
    questClient: {} as never,
    hasSchemaAccess: true,
    tableName: "trades",
    schema: "CREATE TABLE trades (price DOUBLE)",
    kindLabel: "table",
    schemaDisplayData: { tableName: "trades", kind: "table" },
    useLastMessage: true,
  })

  // When the user lowers permissions from Read to None before the prompt is dispatched
  const result = await executeAIFlow(config, {
    ...chat.callbacks,
    getLastRoundMessages: () => {
      agent.bridge.read = false
      agent.bridge.schema = false
      return Promise.resolve({})
    },
  })

  // Then the failure tells the user to re-enable schema access instead of blaming Read
  expect(result.success).toBe(false)
  expect(agent.sent).toEqual([])
  expect(chat.messages.at(-1)?.error).toBe(
    "Schema access changed. Enable schema access to retry.",
  )
})

// The quick actions whose prompt carries what only Read shows: the error of a
// failed query, and a table's health readings.
const diagnosticActions = [
  {
    action: "Fix query",
    diagnostic: "Invalid column: pric",
    config: () =>
      createFixFlowConfig({
        conversationId: CONVERSATION_ID,
        settings: { model: LOCAL_AGENT_MODEL, apiKey: "" },
        localAgentChannel: channel,
        questClient: {} as never,
        hasSchemaAccess: true,
        queryText: "SELECT pric FROM trades",
        errorMessage: "Invalid column: pric",
      }),
  },
  {
    action: "Ask AI about a table health issue",
    diagnostic: "Small transactions",
    config: () =>
      createHealthIssueFlowConfig({
        conversationId: CONVERSATION_ID,
        settings: { model: LOCAL_AGENT_MODEL, apiKey: "" },
        localAgentChannel: channel,
        questClient: {} as never,
        hasSchemaAccess: true,
        tableName: "trades",
        issue: {
          id: "small-transactions",
          field: "wal_tx_size_p90",
          message: "Small transactions",
          currentValue: "50",
          severity: "warning",
        },
        tableDetails: "wal_tx_size_p90: 50",
        monitoringDocs: "Batch rows to increase transaction size.",
      }),
  },
]

it.each(
  diagnosticActions.flatMap((quickAction) =>
    (
      [
        { read: true, readAccess: "granted" },
        { read: false, readAccess: "restricted" },
      ] as const
    ).map((permission) => ({ ...quickAction, ...permission })),
  ),
)(
  "sends an agent the diagnostics of $action only with its own Read permission (Read: $read), whatever an API provider is allowed",
  async ({ config, diagnostic, read, readAccess }) => {
    // Given no API provider with Read, and the agent's own Read permission
    const agent = connectAgent(read)
    const chat = chatOf([])

    // When the user starts the quick action on the agent
    await answered(agent, chat, config(), COMPLETED)

    // Then the prompt carries the diagnostics only with Read, and the turn is
    // marked with the permission it ran under
    expect(promptText(agent).includes(diagnostic)).toBe(read)
    if (!read) {
      const handoff = priorText(chat.messages, "another session", agent.channel)
      expect(handoff).toContain("User:")
      expect(handoff).not.toContain(diagnostic)
    }
    expect(promptText(agent).includes(READ_DETAILS_WITHHELD)).toBe(!read)
    expect(chat.messages.map((message) => message.readAccess)).toEqual([
      readAccess,
      readAccess,
    ])
  },
)
