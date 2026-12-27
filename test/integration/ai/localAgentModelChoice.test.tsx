// @vitest-environment jsdom
import React from "react"
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { expect, it, vi } from "vitest"
import {
  chatServer,
  confirmAgentReconsent,
  fixtures,
  gate,
  getAllByHook,
  getByHook,
  openChat,
  queryByHook,
  renderChat,
  seedChat,
  sendMessage,
} from "./support/chatHarness"
import Dexie from "dexie"
import { db } from "../../../src/store/db"
import { Button } from "../../../src/components/Button"
import { useAIQuickActions } from "../../../src/hooks/useAIQuickActions"
import { useMCPBridge } from "../../../src/providers/MCPBridgeProvider"
import type { AiAssistantSettings } from "../../../src/providers/LocalStorageProvider/types"
import type {
  AgentCommand,
  AgentConfig,
  AgentConfigChoice,
  AgentPromptMessage,
} from "../../../src/utils/localAgent/protocol"
import { StoreKey } from "../../../src/utils/localStorage/types"
import { LOCAL_AGENT_MODEL } from "../../../src/utils/localAgent/localAgentModel"
import { MAX_HISTORY_CHARS } from "../../../src/utils/localAgent/priorConversation"
import {
  readPermissions,
  writePermissions,
} from "../../../src/utils/mcp/mcpBridgeStorage"
import { READ_CONTEXT_WITHHELD } from "../../../src/utils/tools/agentReadPolicy"
import { EXPECTED_MCP_VERSION as v } from "../../../src/utils/mcp/protocolVersion"
import {
  installFakeWebSocket,
  TEST_BRIDGE_TOKEN,
  TEST_BRIDGE_URL,
  type BridgeTestWindow,
} from "../../e2e/utils/mcpFakeWebSocket"

const win = window as unknown as BridgeTestWindow
const AGENT = { id: "claude-code", label: "Claude Code", cwd: "/tmp/mock" }

const choice = (value: string, name: string): AgentConfigChoice => ({
  value,
  name,
  description: null,
  group: null,
})

// An agent that lists its models and its effort levels, on Opus and medium.
const AGENT_CONFIG: AgentConfig = {
  model: {
    id: "model",
    current: "opus",
    choices: [choice("opus", "Opus"), choice("sonnet", "Sonnet")],
  },
  effort: {
    id: "effort",
    current: "medium",
    choices: [
      choice("low", "low"),
      choice("medium", "medium"),
      choice("high", "high"),
    ],
  },
}

const storedSettings = () =>
  JSON.parse(
    localStorage.getItem("ai.assistant.settings") ?? "{}",
  ) as AiAssistantSettings

// The preferences the console sent the agent, oldest first.
const sentPreferences = () =>
  win.__mcpFakeWS
    .framesOfType("agent_settings")
    .map(({ model, effort }) => ({ model, effort }))

const ConnectBridge = () => {
  const { connect } = useMCPBridge()
  return (
    <Button onClick={() => connect(TEST_BRIDGE_URL, TEST_BRIDGE_TOKEN)}>
      Connect fake bridge
    </Button>
  )
}

const stubBridgeSocket = () => {
  const original = window.WebSocket
  installFakeWebSocket(window)
  const transport = window.WebSocket
  window.WebSocket = original
  vi.stubGlobal("WebSocket", transport)
}

const answerHello = async (config: AgentConfig) => {
  await waitFor(() =>
    expect(win.__mcpFakeWS.framesOfType("hello")).toHaveLength(1),
  )
  act(() => {
    win.__mcpFakeWS.helloAck({ agent: AGENT })
    win.__mcpFakeWS.receive({
      v,
      type: "agent_status",
      state: "ready",
      config,
      error: null,
    })
  })
}

// The chat on the fixture's API model, or the one the settings select, with an
// agent paired and ready, beside the given console actions.
const openChatWithAgent = async (
  config: AgentConfig,
  settings?: AiAssistantSettings,
  actions?: React.ReactNode,
) => {
  stubBridgeSocket()
  renderChat(
    "openai",
    <>
      <ConnectBridge />
      {actions}
    </>,
    settings,
    { bridge: true },
  )
  await userEvent.click(
    screen.getByRole("button", { name: "Connect fake bridge" }),
  )
  await answerHello(config)
  await confirmAgentReconsent()
  await openChat()
}

// The bridge reports the agent's configuration, as it does once it has applied
// the preferences the console sent.
const reportConfig = (
  config: AgentConfig,
  commands?: AgentCommand[],
  conversationConfigs?: Record<string, AgentConfig>,
) =>
  act(() =>
    win.__mcpFakeWS.receive({
      v,
      type: "agent_status",
      state: "ready",
      config,
      conversationConfigs,
      error: null,
      commands,
    }),
  )

const withModel = (config: AgentConfig, current: string): AgentConfig => ({
  ...config,
  model: { ...config.model!, current },
})

const pickFromModelPicker = async (label: string) => {
  await userEvent.click(getByHook("chat-model-picker"))
  await userEvent.type(
    screen.getByRole("combobox", { name: "Search models" }),
    label,
  )
  await userEvent.click(
    getAllByHook("chat-model-picker-option").find(
      (option) =>
        option.querySelector('[data-hook="chat-model-picker-option-label"]')
          ?.textContent === label,
    )!,
  )
}

const pickFromEffortPicker = async (label: string) => {
  await userEvent.click(getByHook("chat-effort-picker"))
  await userEvent.click(
    await screen.findByRole("menuitemradio", { name: label }),
  )
}

const runCommand = async (command: string) => {
  await userEvent.click(getByHook("chat-input-textarea"))
  await userEvent.keyboard(`${command}{Enter}`)
}

it.each([
  {
    route: "the pickers",
    chooseModel: () => pickFromModelPicker("Sonnet"),
    chooseEffort: () => pickFromEffortPicker("Low"),
  },
  {
    route: "/model and /effort",
    chooseModel: () => runCommand("/model sonnet"),
    chooseEffort: () => runCommand("/effort low"),
  },
])(
  "selects the agent and saves its model and effort when chosen through $route",
  async ({ chooseModel, chooseEffort }) => {
    // Given the chat on an API model, with an agent that lists models
    await openChatWithAgent(AGENT_CONFIG)
    const apiProviders = storedSettings().providers
    expect(storedSettings().selectedModel).toBe("openai:gpt-5-mini")
    expect(sentPreferences()).toEqual([{ model: null, effort: null }])

    // When the user chooses one of the agent's models
    await chooseModel()

    // Then the chat goes to the agent, which is told to use that model
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Model: Sonnet · Claude Code" }),
      ).toBeVisible(),
    )
    expect(storedSettings().selectedModel).toBe("local-agent")
    expect(storedSettings().localAgent?.preferences).toEqual({
      [AGENT.id]: { model: "sonnet" },
    })
    expect(sentPreferences()).toEqual([
      { model: null, effort: null },
      { model: "sonnet", effort: null },
    ])

    // And its effort shows once the agent reports it for that model
    reportConfig(withModel(AGENT_CONFIG, "sonnet"))
    expect(getByHook("chat-effort-picker")).toHaveAccessibleName(
      "Effort: Medium",
    )

    // When the user chooses one of the agent's effort levels
    await chooseEffort()

    // Then the agent keeps the model and is told to use that effort, and the
    // API provider's effort stays as it was
    await waitFor(() =>
      expect(getByHook("chat-effort-picker")).toHaveAccessibleName(
        "Effort: Low",
      ),
    )
    expect(storedSettings().localAgent?.preferences).toEqual({
      [AGENT.id]: { model: "sonnet", effort: "low" },
    })
    expect(storedSettings().providers).toEqual(apiProviders)
    expect(sentPreferences()).toEqual([
      { model: null, effort: null },
      { model: "sonnet", effort: null },
      { model: "sonnet", effort: "low" },
    ])
    expect(
      screen.getByRole("button", { name: "Model: Sonnet · Claude Code" }),
    ).toBeVisible()
  },
)

it("shows no effort levels for a new model until the agent reports them", async () => {
  // Given Ultra chosen for a model that offers it
  const model = {
    id: "model",
    current: "deep",
    choices: [choice("deep", "Deep"), choice("quick", "Quick")],
  }
  const levels = (current: string, ...values: string[]) => ({
    id: "effort",
    current,
    choices: values.map((value) => choice(value, value)),
  })
  await openChatWithAgent({ model, effort: levels("low", "low", "ultra") })
  await runCommand("/model deep")
  await runCommand("/effort ultra")
  const effort = getByHook("chat-effort-picker")
  expect(effort).toHaveAccessibleName("Effort: Ultra")

  // When the user picks a model without Ultra
  await runCommand("/model quick")

  // Then neither the picker nor /effort offers the first model's levels, or
  // confirms or refuses one
  const unknown =
    "The agent has not reported this model's effort levels yet. Send a message to get them."
  expect(effort).toHaveAccessibleName("Effort: Pending")
  await runCommand("/effort")
  expect(await screen.findByRole("menu")).toHaveTextContent(unknown)
  expect(screen.queryByText("Ultra")).not.toBeInTheDocument()
  await userEvent.keyboard("{Escape}")
  await runCommand("/effort ultra")
  expect(getByHook("chat-command-error")).toHaveTextContent(unknown)
  expect(getAllByHook("chat-command-done").at(-1)).toHaveTextContent(
    "Model set to Quick",
  )

  // When the agent reports the new model's configuration
  reportConfig({
    model: { ...model, current: "quick" },
    effort: levels("medium", "low", "medium"),
  })

  // Then the effort it really runs at shows, with its own levels
  expect(effort).toHaveAccessibleName("Effort: Medium")
  await userEvent.clear(getByHook("chat-input-textarea"))
  await runCommand("/effort ultra")
  expect(getAllByHook("chat-command-error").at(-1)).toHaveTextContent(
    "No effort level “ultra”. Choose Low or Medium.",
  )
})

it.each([
  ["Recommended", "Models", "Auto (Recommended)", "Auto (Models)"],
  ["Models", "Models", "Auto (auto)", "Auto (agent-auto)"],
  [null, null, "Auto (auto)", "Auto (agent-auto)"],
] as const)(
  "distinguishes models named Auto in groups %s and %s across /model and the picker",
  async (firstGroup, secondGroup, first, second) => {
    // Given two models with the same name and one with a longer name
    await openChatWithAgent({
      model: {
        id: "model",
        current: "agent-auto",
        choices: [
          { ...choice("auto", "Auto"), group: firstGroup },
          { ...choice("agent-auto", "Auto"), group: secondGroup },
          choice("auto-plus", "Auto Plus"),
        ],
      },
      effort: null,
    })

    // When a full ID also matches the shared name
    await runCommand("/model auto")

    // Then that ID wins, and the caption and both rows identify the model
    const trigger = getByHook("chat-model-picker")
    expect(sentPreferences().at(-1)).toEqual({ model: "auto", effort: null })
    expect(trigger).toHaveAccessibleName(`Model: ${first} · Claude Code`)
    expect(trigger).toHaveTextContent(`${first} · Claude Code`)
    expect(getByHook("chat-command-done")).toHaveTextContent(first)
    await userEvent.click(trigger)
    expect(
      screen.getByRole("option", { name: first, selected: true }),
    ).toHaveTextContent(first)
    expect(
      screen.getByRole("option", { name: second, selected: false }),
    ).toHaveTextContent(second)
    expect(screen.getByRole("option", { name: "Auto Plus" })).toBeVisible()

    // When the user searches by the other ID and chooses it
    await userEvent.type(
      screen.getByRole("combobox", { name: "Search models" }),
      "agent-auto",
    )
    expect(screen.getAllByRole("option")).toHaveLength(1)
    await userEvent.click(screen.getByRole("option", { name: second }))

    // Then the selection changes but a genuinely ambiguous command cannot change it
    expect(sentPreferences().at(-1)).toEqual({
      model: "agent-auto",
      effort: null,
    })
    expect(trigger).toHaveAccessibleName(`Model: ${second} · Claude Code`)
    expect(trigger).toHaveTextContent(`${second} · Claude Code`)
    await runCommand("/model Claude Code Auto")
    expect(getByHook("chat-command-error")).toHaveTextContent(
      "“Claude Code Auto” matches several models: auto and agent-auto. Be more specific.",
    )
    expect(trigger).toHaveAccessibleName(`Model: ${second} · Claude Code`)

    // And each name the hint lists picks its model when typed back into
    // /model, in place of the failed command the input keeps
    for (const [listed, label] of [
      ["auto", first],
      ["agent-auto", second],
    ]) {
      await userEvent.clear(getByHook("chat-input-textarea"))
      await runCommand(`/model ${listed}`)
      expect(sentPreferences().at(-1)).toEqual({ model: listed, effort: null })
      expect(trigger).toHaveAccessibleName(`Model: ${label} · Claude Code`)
    }
  },
)

// An agent like Pi: its thinking level is the option the bridge reads as
// the effort, and its own /thinking command sets it.
const PI_CONFIG: AgentConfig = {
  model: AGENT_CONFIG.model,
  effort: { ...AGENT_CONFIG.effort!, id: "thinkingLevel" },
}
const PI_COMMANDS = [
  { name: "compact", description: "Compact the context", hint: "[focus]" },
  { name: "thinking", description: "Set the thinking level", hint: "[level]" },
]

const openChatWithAgentCommands = async () => {
  await openChatWithAgent(PI_CONFIG)
  reportConfig(PI_CONFIG, PI_COMMANDS)
  await runCommand("/model sonnet")
  reportConfig(withModel(PI_CONFIG, "sonnet"), PI_COMMANDS)
}

// Another agent connects in place of the first, listing the given commands.
const connectOtherAgent = async (commands: AgentCommand[]) => {
  await userEvent.click(
    screen.getByRole("button", { name: "Connect fake bridge" }),
  )
  await waitFor(() =>
    expect(win.__mcpFakeWS.framesOfType("hello")).toHaveLength(1),
  )
  act(() => {
    win.__mcpFakeWS.helloAck({ agent: OTHER_AGENT })
    win.__mcpFakeWS.receive({
      v,
      type: "agent_status",
      state: "ready",
      config: PI_CONFIG,
      error: null,
      commands,
    })
  })
  await confirmAgentReconsent()
}

const OTHER_AGENT = { id: "other-agent", label: "Other agent", cwd: "/tmp" }
const COMPACT = PI_COMMANDS[0]

// Where Retry sends a stopped request after the user changes the destination.
// An agent's command goes only to an agent that lists it; text goes anywhere.
it.each([
  {
    destination: "an API model",
    request: "/compact",
    retry: "Retry",
    disabledReason: "Select your agent before retrying this command.",
  },
  {
    destination: "an API model",
    request: "Summarize this chat",
    retry: "Retry with GPT 5 Mini via API",
  },
  {
    destination: "an agent without the command",
    request: "/compact",
    retry: "Retry with Other agent",
    disabledReason: "Other agent has no /compact command.",
  },
  {
    destination: "an agent without the command",
    request: "Summarize this chat",
    retry: "Retry with Other agent",
  },
  {
    destination: "an agent with the command",
    request: "/compact",
    retry: "Retry with Other agent",
  },
  { destination: "the same agent", request: "/compact", retry: "Retry" },
  {
    destination: "the same agent",
    request: "Summarize this chat",
    retry: "Retry",
  },
])(
  "retries $request after stopping it and choosing $destination",
  async ({ destination, request, retry, disabledReason }) => {
    // Given a stopped request that can be retried on the agent
    const server = chatServer("openai", [
      fixtures.createFinalResponse("openai", "API summary."),
    ])
    await openChatWithAgentCommands()
    await sendMessage(request)
    await waitFor(() =>
      expect(win.__mcpFakeWS.framesOfType("agent_prompt")).toHaveLength(1),
    )
    await userEvent.click(getByHook("chat-stop-button"))
    const [{ conversationId, turnId }] =
      win.__mcpFakeWS.framesOfType("agent_prompt")
    act(() =>
      win.__mcpFakeWS.receive({
        v,
        type: "agent_turn_end",
        conversationId,
        turnId,
        result: { outcome: "completed", stopReason: "cancelled", usage: null },
      }),
    )
    expect(await screen.findByRole("button", { name: "Retry" })).toBeEnabled()

    // When the user chooses another destination
    if (destination === "an API model") await pickFromModelPicker("GPT 5 Mini")
    if (destination === "an agent without the command")
      await connectOtherAgent([])
    if (destination === "an agent with the command")
      await connectOtherAgent([COMPACT])
    const button = await screen.findByRole("button", { name: retry })
    const agentSocket = win.__mcpFakeWS
    const sentBefore = agentSocket.framesOfType("agent_prompt").length

    // Then a command explains why it cannot go there, and the rest retries
    if (disabledReason) {
      expect(button).toBeDisabled()
      expect(button).toHaveAttribute("title", disabledReason)
      await userEvent.click(button)
      expect(agentSocket.framesOfType("agent_prompt")).toHaveLength(sentBefore)
      expect(server.requests).toHaveLength(0)
    } else if (destination === "an API model") {
      await userEvent.click(button)
      expect(await screen.findByText("API summary.")).toBeVisible()
      expect(server.requests.map(({ body }) => body.model)).toEqual([
        "gpt-5-mini",
      ])
    } else {
      await userEvent.click(button)
      await waitFor(() =>
        expect(agentSocket.framesOfType("agent_prompt")).toHaveLength(
          sentBefore + 1,
        ),
      )
      const sent = agentSocket.framesOfType("agent_prompt").at(-1)!.prompt
      if (request === "/compact")
        expect(sent).toEqual([{ type: "text", text: "/compact" }])
      else expect(JSON.stringify(sent)).toContain(request)
      expect(server.requests).toHaveLength(0)
    }
  },
)

it("runs the agent's /thinking as /effort, which the console keeps, and offers only /effort", async () => {
  // Given the chat on an agent that lists its own /thinking command
  await openChatWithAgentCommands()
  await waitFor(() =>
    expect(getByHook("chat-effort-picker")).toHaveAccessibleName(
      "Effort: Medium",
    ),
  )

  // When the user types a slash
  await userEvent.click(getByHook("chat-input-textarea"))
  await userEvent.keyboard("/")

  // Then the menu offers the console's /effort, not the agent's /thinking
  expect(
    getAllByHook("chat-command-option").map((option) => option.textContent),
  ).toEqual([
    expect.stringMatching(/^\/model/),
    expect.stringMatching(/^\/effort/),
    expect.stringMatching(/^\/compact/),
  ])

  // When the user sends the agent's /thinking with a level
  await userEvent.keyboard("thinking high{Enter}")

  // Then the console sets that effort and tells the agent, as /effort does,
  // and nothing reaches the agent as a message
  await waitFor(() =>
    expect(getByHook("chat-effort-picker")).toHaveAccessibleName(
      "Effort: High",
    ),
  )
  expect(getAllByHook("chat-command-done").at(-1)).toHaveTextContent(
    "Effort set to High",
  )
  expect(sentPreferences().at(-1)).toEqual({ model: "sonnet", effort: "high" })
  expect(storedSettings().localAgent?.preferences).toEqual({
    [AGENT.id]: { model: "sonnet", effort: "high" },
  })
  expect(win.__mcpFakeWS.framesOfType("agent_prompt")).toHaveLength(0)
})

it("selects an agent that lists no models on its own default model", async () => {
  // Given the chat on an API model, with an agent that lists no models
  await openChatWithAgent({ model: null, effort: null })

  // When the user picks the agent's default model
  await pickFromModelPicker("Default model")

  // Then the chat goes to the agent, named without a model, and no model
  // is saved or sent for it
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Model: Claude Code" }),
    ).toBeVisible(),
  )
  expect(storedSettings().selectedModel).toBe("local-agent")
  expect(storedSettings().localAgent?.preferences).toEqual({ [AGENT.id]: {} })
  expect(sentPreferences()).toEqual([{ model: null, effort: null }])
})

// The OpenAI fixture on GPT 5, its second enabled model.
const gpt5Selected = (): AiAssistantSettings => ({
  ...(JSON.parse(
    fixtures.getOpenAIConfiguredSettings()["ai.assistant.settings"],
  ) as AiAssistantSettings),
  selectedModel: "openai:gpt-5",
})

it("stays on the connected agent when another tab picks an API model", async () => {
  // Given the chat on the agent, with another tab open
  const server = chatServer("openai", [
    fixtures.createFinalResponse("openai", "Answer from GPT 5."),
  ])
  await openChatWithAgent(AGENT_CONFIG, {
    ...gpt5Selected(),
    selectedModel: LOCAL_AGENT_MODEL,
    localAgent: { apiModel: "openai:gpt-5-mini" },
  })

  // When the other tab picks an API model and adds a provider
  const key = StoreKey.AI_ASSISTANT_SETTINGS
  const otherTab = gpt5Selected()
  otherTab.providers.anthropic = {
    apiKey: "test-key",
    enabledModels: ["anthropic:claude-haiku-4-5"],
    grantSchemaAccess: false,
  }
  localStorage.setItem(key, JSON.stringify(otherTab))
  fireEvent(window, new StorageEvent("storage", { key }))

  // Then this tab has the provider, and a setting changed here leaves the
  // other tab's model and this tab's agent selected
  await runCommand("/effort low")
  expect(storedSettings()).toEqual({
    ...otherTab,
    localAgent: { preferences: { [AGENT.id]: { effort: "low" } } },
  })
  const picker = getByHook("chat-model-picker")
  expect(picker).toHaveAccessibleName("Model: Opus · Claude Code")
  await userEvent.click(picker)
  expect(screen.getByText("Anthropic")).toBeVisible()
  await userEvent.keyboard("{Escape}")
  await sendMessage("How many trades are there?")
  await completeAgentTurn("There are 127 trades.")
  expect(server.requests).toHaveLength(0)

  // When the user picks that API model in this tab
  await pickFromModelPicker("GPT 5")

  // Then it answers here too
  expect(picker).toHaveAccessibleName("Model: GPT 5")
  await sendMessage("And yesterday?")
  expect(await screen.findByText("Answer from GPT 5.")).toBeVisible()
  expect(server.requests.map(({ body }) => body.model)).toEqual(["gpt-5"])
})

const saveInOtherTab = (settings: AiAssistantSettings) => {
  const key = StoreKey.AI_ASSISTANT_SETTINGS
  localStorage.setItem(key, JSON.stringify(settings))
  fireEvent(window, new StorageEvent("storage", { key }))
}

// The page is gone and comes back with the storage of its tab, as a
// duplicated tab does, and the agent answers it.
const reloadTab = async () => {
  cleanup()
  stubBridgeSocket()
  renderChat("openai", undefined, storedSettings(), { bridge: true })
  await answerHello(AGENT_CONFIG)
  await openChat()
}

const agentSelected = (apiModel: string): AiAssistantSettings => ({
  ...gpt5Selected(),
  selectedModel: LOCAL_AGENT_MODEL,
  localAgent: { apiModel },
})

const ON_AGENT = "Model: Opus · Claude Code"
const ON_GPT_5 = "Model: GPT 5"
const ON_GPT_5_MINI = "Model: GPT 5 Mini"

it.each([
  {
    tab: "chose the agent",
    before: gpt5Selected(),
    choose: () => pickFromModelPicker("Opus"),
    other: { ...gpt5Selected(), selectedModel: "openai:gpt-5-mini" },
    model: ON_AGENT,
    withoutAgent: ON_GPT_5,
  },
  {
    tab: "chose the agent again",
    before: agentSelected("openai:gpt-5"),
    choose: () => pickFromModelPicker("Opus"),
    other: { ...gpt5Selected(), selectedModel: "openai:gpt-5-mini" },
    model: ON_AGENT,
    withoutAgent: ON_GPT_5,
  },
  {
    tab: "chose an API model",
    before: agentSelected("openai:gpt-5"),
    choose: () => pickFromModelPicker("GPT 5 Mini"),
    other: agentSelected("openai:gpt-5"),
    model: ON_GPT_5_MINI,
    withoutAgent: ON_GPT_5_MINI,
  },
  {
    tab: "chose the API model it already showed",
    before: gpt5Selected(),
    choose: () => pickFromModelPicker("GPT 5"),
    other: { ...gpt5Selected(), selectedModel: "openai:gpt-5-mini" },
    model: ON_GPT_5,
    withoutAgent: ON_GPT_5,
  },
  {
    tab: "opened on the agent without a choice",
    before: agentSelected("openai:gpt-5"),
    other: { ...gpt5Selected(), selectedModel: "openai:gpt-5-mini" },
    model: ON_AGENT,
    withoutAgent: ON_GPT_5_MINI,
  },
  {
    tab: "opened on an API model without a choice",
    before: gpt5Selected(),
    other: agentSelected("openai:gpt-5-mini"),
    model: ON_GPT_5_MINI,
    withoutAgent: ON_GPT_5_MINI,
  },
])(
  "keeps a tab that $tab on it when another tab chooses, also after a reload",
  async ({ before, choose, other, model, withoutAgent }) => {
    // Given a tab with a connected agent
    await openChatWithAgent(AGENT_CONFIG, before)
    await choose?.()

    // When another tab chooses something else
    saveInOtherTab(other)

    // Then this tab talks to the same side as before, also after a reload
    expect(getByHook("chat-model-picker")).toHaveAccessibleName(model)
    await reloadTab()
    await waitFor(() =>
      expect(getByHook("chat-model-picker")).toHaveAccessibleName(model),
    )
    expect(storedSettings()).toEqual(other)

    // And the same API model answers once the agent is offline
    act(() => win.__mcpFakeWS.helloAck({}))
    await waitFor(() =>
      expect(getByHook("chat-model-picker")).toHaveAccessibleName(withoutAgent),
    )
  },
)

it("answers on the shared API model once the one chosen in this tab is removed", async () => {
  // Given GPT 5 chosen in this tab
  const server = chatServer("openai", [
    fixtures.createFinalResponse("openai", "Answer from GPT 5 Mini."),
  ])
  await openChatWithAgent(AGENT_CONFIG)
  await pickFromModelPicker("GPT 5")

  // When another tab removes it and works with GPT 5 Mini
  const other = gpt5Selected()
  other.selectedModel = "openai:gpt-5-mini"
  other.providers.openai!.enabledModels = ["openai:gpt-5-mini"]
  saveInOtherTab(other)

  // Then GPT 5 Mini answers here, not the connected agent
  expect(getByHook("chat-model-picker")).toHaveAccessibleName(ON_GPT_5_MINI)
  await sendMessage("How many trades are there?")
  await waitFor(() =>
    expect(getByHook("chat-response-content")).toHaveTextContent(
      "Answer from GPT 5 Mini.",
    ),
  )
  expect(server.requests.map(({ body }) => body.model)).toEqual(["gpt-5-mini"])
})

it("stays on the shared API model when the removed one is enabled again", async () => {
  // Given GPT 5 chosen in this tab, then removed
  await openChatWithAgent(AGENT_CONFIG)
  await pickFromModelPicker("GPT 5")
  const all = gpt5Selected()
  all.selectedModel = "openai:gpt-5-mini"
  const removed: AiAssistantSettings = {
    ...all,
    providers: {
      openai: {
        ...all.providers.openai!,
        enabledModels: ["openai:gpt-5-mini"],
      },
    },
  }
  saveInOtherTab(removed)
  expect(getByHook("chat-model-picker")).toHaveAccessibleName(ON_GPT_5_MINI)

  // When it is enabled again
  saveInOtherTab(all)

  // Then the chat does not go back to it by itself
  expect(getByHook("chat-model-picker")).toHaveAccessibleName(ON_GPT_5_MINI)
})

const NO_PROVIDERS: AiAssistantSettings = {
  modelValueFormat: 2,
  providers: {},
}
const ONLY_AGENT: AiAssistantSettings = {
  ...NO_PROVIDERS,
  selectedModel: LOCAL_AGENT_MODEL,
}

it("lets the agent answer in a tab that never had an API model once another tab chose one", async () => {
  // Given a tab opened before anything was set up, and an agent accepted in
  // another tab
  await seedChat("Sample chat")
  stubBridgeSocket()
  renderChat("openai", <ConnectBridge />, NO_PROVIDERS, { bridge: true })
  await screen.findByRole("button", { name: "Open AI Assistant" })
  await openChat()
  saveInOtherTab(ONLY_AGENT)

  // When the user connects an agent here
  await userEvent.click(
    screen.getByRole("button", { name: "Connect fake bridge" }),
  )
  await answerHello(AGENT_CONFIG)
  await confirmAgentReconsent()

  // Then it answers here, also after another tab sets up a provider
  await waitFor(() =>
    expect(getByHook("chat-model-picker")).toHaveAccessibleName(ON_AGENT),
  )
  saveInOtherTab(gpt5Selected())
  expect(getByHook("chat-model-picker")).toHaveAccessibleName(ON_AGENT)
})

it("lets the connected agent answer once the API model chosen in this tab and all others are removed", async () => {
  // Given an API model chosen in a tab with a connected agent
  await openChatWithAgent(AGENT_CONFIG)
  await pickFromModelPicker("GPT 5")

  // When another tab removes the last provider and works with its agent
  saveInOtherTab(ONLY_AGENT)

  // Then the agent answers here, also after another tab sets up a provider
  expect(getByHook("chat-model-picker")).toHaveAccessibleName(ON_AGENT)
  saveInOtherTab(gpt5Selected())
  expect(getByHook("chat-model-picker")).toHaveAccessibleName(ON_AGENT)
})

it("sends a message queued for an API model there when another tab chooses its agent", async () => {
  // Given an API model that answers in a tab with a connected agent, and a
  // message queued for it
  const first = gate()
  const server = chatServer("openai", [
    async () => {
      await first.promise
      return fixtures.createFinalResponse("openai", "First answer.")
    },
    fixtures.createFinalResponse("openai", "Second answer."),
  ])
  await openChatWithAgent(AGENT_CONFIG, gpt5Selected())
  try {
    await sendMessage("How many trades are there?")
    await waitFor(() => expect(server.requests).toHaveLength(1))
    await sendMessage("And yesterday?")

    // When another tab chooses its agent before the first answer ends
    saveInOtherTab(agentSelected("openai:gpt-5"))
    expect(getByHook("chat-queued-message")).not.toHaveTextContent("held")
    vi.setSystemTime(Date.now() + 3000)
  } finally {
    await first.release()
  }

  // Then the queued message goes to the API model
  await waitFor(() =>
    expect(server.requests.map(({ body }) => body.model)).toEqual([
      "gpt-5",
      "gpt-5",
    ]),
  )
  await waitFor(() =>
    expect(getAllByHook("chat-response-content").at(-1)).toHaveTextContent(
      "Second answer.",
    ),
  )
  expect(win.__mcpFakeWS.framesOfType("agent_prompt")).toHaveLength(0)
})

it.each([
  {
    route: "the model picker",
    chooseAgent: () => pickFromModelPicker("Sonnet"),
  },
  { route: "/model", chooseAgent: () => runCommand("/model sonnet") },
])(
  "answers on the API model chosen before the agent once the agent chosen through $route is offline",
  async ({ chooseAgent }) => {
    // Given the chat on GPT 5, the second enabled API model, with an agent
    const server = chatServer("openai", [
      fixtures.createFinalResponse("openai", "Answer from GPT 5."),
    ])
    await openChatWithAgent(AGENT_CONFIG, gpt5Selected())
    expect(getByHook("chat-model-picker")).toHaveAccessibleName("Model: GPT 5")

    // When the user chooses the agent, and the bridge then says hello
    // without it, as after the agent stopped
    await chooseAgent()
    await waitFor(() =>
      expect(getByHook("chat-model-picker")).toHaveAccessibleName(
        "Model: Sonnet · Claude Code",
      ),
    )
    act(() => win.__mcpFakeWS.helloAck({}))

    // Then GPT 5 answers in the agent's place
    await waitFor(() =>
      expect(getByHook("chat-model-picker")).toHaveAccessibleName(
        "Model: GPT 5",
      ),
    )
    await sendMessage("How many trades are there?")
    await waitFor(() =>
      expect(getByHook("chat-response-content")).toHaveTextContent(
        "Answer from GPT 5.",
      ),
    )
    expect(server.requests.map(({ body }) => body.model)).toEqual(["gpt-5"])
  },
)

it("names a new chat with the custom model that answers while the selected agent is offline", async () => {
  // Given the agent selected before any API model was chosen, a custom
  // provider's model enabled since, and the agent offline
  const server = chatServer("openai-chat-completions", [
    fixtures.createFinalResponse(
      "openai-chat-completions",
      "Answer from llama3.",
    ),
  ])
  renderChat("openai-chat-completions", undefined, {
    modelValueFormat: 2,
    selectedModel: LOCAL_AGENT_MODEL,
    providers: {},
    customProviders: {
      local: {
        type: "openai-chat-completions",
        name: "Local provider",
        baseURL: "http://localhost:11434/v1",
        contextWindow: 200000,
        models: ["llama3"],
      },
    },
  })
  await openChat()

  // When the user asks the first question of the chat
  await sendMessage("Show me the trades table")

  // Then llama3 answers it and names the chat
  await waitFor(() =>
    expect(getByHook("chat-response-content")).toHaveTextContent(
      "Answer from llama3.",
    ),
  )
  await waitFor(() =>
    expect(getByHook("chat-window-title")).toHaveTextContent("Test Chat"),
  )
  expect(server.requests.map(({ body }) => body.model)).toEqual(["llama3"])
  expect(server.titleRequests.map(({ model }) => model)).toEqual(["llama3"])
})

it("selects the agent from the chat button when no API model can answer, keeping the API model selected before it", async () => {
  // Given GPT 5 selected but its API key removed, with an agent
  const settings = gpt5Selected()
  settings.providers.openai = { ...settings.providers.openai!, apiKey: "" }

  // When the user opens the chat from the chat button
  await openChatWithAgent(AGENT_CONFIG, settings)

  // Then the chat goes to the agent, and GPT 5 stays the API model that
  // answers while the agent is offline
  expect(getByHook("chat-model-picker")).toHaveAccessibleName(
    "Model: Opus · Claude Code",
  )
  expect(storedSettings()).toMatchObject({
    selectedModel: LOCAL_AGENT_MODEL,
    localAgent: { apiModel: "openai:gpt-5" },
  })
})

const completeAgentTurn = async (
  reply: string,
  stopReason = "end_turn",
  promptCount = 1,
) => {
  await waitFor(() =>
    expect(win.__mcpFakeWS.framesOfType("agent_prompt")).toHaveLength(
      promptCount,
    ),
  )
  const { conversationId, turnId, prompt } = win.__mcpFakeWS
    .framesOfType("agent_prompt")
    .at(-1) as unknown as AgentPromptMessage
  act(() => {
    win.__mcpFakeWS.receive({
      v,
      conversationId,
      turnId,
      type: "agent_update",
      update: { kind: "dispatched" },
    })
    win.__mcpFakeWS.receive({
      v,
      conversationId,
      turnId,
      type: "agent_update",
      update: { kind: "message_chunk", messageId: "reply", text: reply },
    })
    win.__mcpFakeWS.receive({
      v,
      conversationId,
      turnId,
      type: "agent_turn_end",
      result: { outcome: "completed", stopReason, usage: null },
    })
  })
  await screen.findByText(reply)
  await waitFor(() => expect(getByHook("chat-model-picker")).toBeEnabled())
  return prompt
}

it("keeps the submitted agent model and effort through the first notebook save", async () => {
  // Given a new notebook chat with explicit agent preferences
  const notebookBufferId = await db.buffers.add({
    label: "Sample notebook",
    position: 0,
    value: "",
    notebookViewState: { cells: [] },
  })
  await seedChat("Sample chat", { notebookBufferId, messages: [] })
  await openChatWithAgent(AGENT_CONFIG)
  await runCommand("/model sonnet")
  reportConfig(withModel(AGENT_CONFIG, "sonnet"))
  await runCommand("/effort low")
  const model = screen.getByRole("button", {
    name: "Model: Sonnet · Claude Code",
  })
  const effort = screen.getByRole("button", { name: "Effort: Low" })
  const write = gate()
  const messages = db.ai_conversation_messages
  const put = messages.put.bind(messages)
  const save = vi
    .spyOn(messages, "put")
    .mockImplementationOnce((...args) =>
      Dexie.Promise.resolve(Dexie.waitFor(write.promise)).then(() =>
        put(...args),
      ),
    )
  try {
    // When the first write is pending, neither picker can change the turn
    await sendMessage("Which model is answering?")
    await waitFor(() => expect(save).toHaveBeenCalledOnce())
    expect(win.__mcpFakeWS.framesOfType("agent_prompt")).toHaveLength(0)
    expect(model).toBeDisabled()
    expect(effort).toBeDisabled()
  } finally {
    await write.release()
  }

  // Then the prompt follows the submitted preferences, and the next turn can change them
  const prompt = await completeAgentTurn("Sonnet answered.")
  expect(JSON.stringify(prompt)).toContain("Which model is answering?")
  expect(sentPreferences().at(-1)).toEqual({ model: "sonnet", effort: "low" })
  await pickFromModelPicker("Opus")
  expect(sentPreferences().at(-1)).toEqual({ model: "opus", effort: "low" })
})

it("shows each chat the model and effort of its own agent session", async () => {
  // Given an agent on Opus, whose session for the first chat is on Sonnet
  await openChatWithAgent(AGENT_CONFIG, {
    ...gpt5Selected(),
    selectedModel: LOCAL_AGENT_MODEL,
  })
  const shown = () =>
    ["chat-model-picker", "chat-effort-picker"].map((hook) =>
      getByHook(hook).getAttribute("aria-label"),
    )
  const onOpus = ["Model: Opus · Claude Code", "Effort: Medium"]
  const onSonnet = ["Model: Sonnet · Claude Code", "Effort: Low"]
  const sonnet = {
    ...withModel(AGENT_CONFIG, "sonnet"),
    effort: { ...AGENT_CONFIG.effort!, current: "low" },
  }
  expect(shown()).toEqual(onOpus)
  await sendMessage("First question")
  await waitFor(() =>
    expect(win.__mcpFakeWS.framesOfType("agent_prompt")).toHaveLength(1),
  )
  const [{ conversationId }] = win.__mcpFakeWS.framesOfType("agent_prompt")
  const first = String(conversationId)
  reportConfig(AGENT_CONFIG, [], { [first]: sonnet })
  await completeAgentTurn("First answer.")
  expect(shown()).toEqual(onSonnet)

  // When the user opens a new chat, then goes back
  await userEvent.click(getByHook("chat-window-new"))
  await waitFor(() => expect(getByHook("chat-blank-state")).toBeVisible())
  expect(shown()).toEqual(onOpus)
  await userEvent.click(getByHook("chat-window-history"))
  await userEvent.click(await screen.findByText("First question"))
  await screen.findByText("First answer.")
  expect(shown()).toEqual(onSonnet)

  // Then once that session is closed, no other chat's model or effort shows
  reportConfig(AGENT_CONFIG)
  const unknown = ["Model: Claude Code", "Effort: Pending"]
  expect(shown()).toEqual(unknown)

  // And an effort set there is confirmed only as far as the console knows
  await runCommand("/effort low")
  expect(getByHook("chat-command-done")).toHaveTextContent(
    "Effort set to Low, if this chat's model has it.",
  )
  expect(shown()).toEqual(unknown)

  // And an answer stopped after the agent reopens it names its own model
  await sendMessage("Second question")
  await waitFor(() =>
    expect(win.__mcpFakeWS.framesOfType("agent_prompt")).toHaveLength(2),
  )
  const { turnId } = win.__mcpFakeWS.framesOfType("agent_prompt")[1]
  reportConfig(AGENT_CONFIG, [], { [first]: sonnet })
  act(() =>
    win.__mcpFakeWS.receive({
      v,
      conversationId: first,
      turnId,
      type: "agent_update",
      update: { kind: "message_chunk", messageId: "2", text: "Second" },
    }),
  )
  await screen.findByText("Second")
  await userEvent.click(getByHook("chat-stop-button"))
  await waitFor(() =>
    expect(getAllByHook("chat-response-metadata").at(-1)).toHaveTextContent(
      "Sonnet · Claude Code",
    ),
  )
})

it("shows no effort picker in a reopened chat of an agent that reports no effort levels, and /effort says why", async () => {
  // Given an answered chat of an agent that lists models but no effort levels
  const config = { ...AGENT_CONFIG, effort: null }
  await openChatWithAgent(config, {
    ...gpt5Selected(),
    selectedModel: LOCAL_AGENT_MODEL,
  })
  await sendMessage("First question")
  await completeAgentTurn("First answer.")

  // When its session is not open, so its model is not known
  reportConfig(config, [], {})
  expect(getByHook("chat-model-picker")).toHaveAccessibleName(
    "Model: Claude Code",
  )

  // Then neither a picker nor the slash menu offers an effort, and a level is
  // refused without saying that the model has none
  const unknown =
    "The agent has not reported this model's effort levels yet. Send a message to get them."
  const picker = () => screen.queryByRole("button", { name: /^Effort/ })
  expect(picker()).not.toBeInTheDocument()
  await userEvent.type(getByHook("chat-input-textarea"), "/")
  expect(
    getAllByHook("chat-command-option").map((option) => option.textContent),
  ).toEqual([expect.stringMatching(/^\/model/)])
  await userEvent.clear(getByHook("chat-input-textarea"))
  await runCommand("/effort high")
  expect(getByHook("chat-command-error")).toHaveTextContent(unknown)

  // And /effort alone opens the same answer, which leaves with its picker
  await userEvent.clear(getByHook("chat-input-textarea"))
  await runCommand("/effort")
  expect(await screen.findByRole("menu")).toHaveTextContent(unknown)
  await userEvent.keyboard("{Escape}")
  await waitFor(() => expect(getByHook("chat-input-textarea")).toHaveFocus())
  expect(screen.queryByRole("menu")).not.toBeInTheDocument()
  expect(picker()).not.toBeInTheDocument()
})

it.each(["the user stops it", "it fails", "the agent exits"])(
  "names an answer without output after the model its session ran on when %s",
  async (end) => {
    // Given a new chat sent while the agent reports Opus for new chats
    await openChatWithAgent(AGENT_CONFIG, {
      ...gpt5Selected(),
      selectedModel: LOCAL_AGENT_MODEL,
    })
    await sendMessage("First question")
    await waitFor(() =>
      expect(win.__mcpFakeWS.framesOfType("agent_prompt")).toHaveLength(1),
    )
    const [{ conversationId, turnId }] =
      win.__mcpFakeWS.framesOfType("agent_prompt")

    // When its session opens on Sonnet, and the answer ends without output
    reportConfig(AGENT_CONFIG, [], {
      [String(conversationId)]: withModel(AGENT_CONFIG, "sonnet"),
    })
    if (end === "the agent exits") reportConfig(AGENT_CONFIG, [], {})
    if (end === "the user stops it") {
      await userEvent.click(getByHook("chat-stop-button"))
    } else {
      act(() =>
        win.__mcpFakeWS.receive({
          v,
          conversationId,
          turnId,
          type: "agent_turn_end",
          result: { outcome: "failed", error: "The agent stopped." },
        }),
      )
    }

    // Then
    await waitFor(() =>
      expect(getByHook("chat-response-metadata")).toHaveTextContent(
        "Sonnet · Claude Code",
      ),
    )
  },
)

const ExplainSchema = () => {
  const { handleExplainSchema } = useAIQuickActions()
  return (
    <Button onClick={() => void handleExplainSchema(1, "test_trades", "table")}>
      Explain schema
    </Button>
  )
}

it("asks again for an unchanged schema after the agent hits its output limit", async () => {
  // Given a partial explanation with a visible stop notice
  writePermissions({ grantSchemaAccess: true, read: false, write: false })
  const server = chatServer("openai", [])
  server.other = () =>
    Response.json({
      columns: [{ name: "ddl", type: "STRING" }],
      dataset: [["CREATE TABLE test_trades (price DOUBLE)"]],
      count: 1,
    })
  await openChatWithAgent(
    { model: null, effort: null },
    { ...gpt5Selected(), selectedModel: LOCAL_AGENT_MODEL },
    <ExplainSchema />,
  )
  const explain = screen.getByRole("button", { name: "Explain schema" })
  await userEvent.click(explain)
  const prompt = await completeAgentTurn("This table has", "max_tokens")
  expect(getByHook("chat-notice")).toHaveTextContent("output limit")

  // When the user repeats the action
  await userEvent.click(explain)

  // Then the same question reaches the agent again
  await waitFor(() =>
    expect(win.__mcpFakeWS.framesOfType("agent_prompt")).toMatchObject([
      { prompt },
      { prompt },
    ]),
  )
})

it("withholds a schema-only agent's request and answer from an API model without schema access", async () => {
  // Given a schema-only agent, and a provider with no database permissions
  writePermissions({ grantSchemaAccess: true, read: false, write: false })
  const settings = gpt5Selected()
  settings.providers.openai = {
    ...settings.providers.openai!,
    grantSchemaAccess: false,
  }
  const server = chatServer("openai", [
    fixtures.createFinalResponse("openai", "I cannot see the schema."),
  ])
  const ddl = "CREATE TABLE test_trades (price DOUBLE)"
  server.other = () =>
    Response.json({
      columns: [{ name: "ddl", type: "STRING" }],
      dataset: [[ddl]],
      count: 1,
    })
  await openChatWithAgent(
    { model: null, effort: null },
    { ...settings, selectedModel: LOCAL_AGENT_MODEL },
    <ExplainSchema />,
  )
  await userEvent.click(screen.getByRole("button", { name: "Explain schema" }))
  const reply = "The price column is a double."
  const prompt = await completeAgentTurn(reply)
  expect(JSON.stringify(prompt)).toContain(ddl)

  // When the user continues on the API model
  await pickFromModelPicker("GPT 5")
  await sendMessage("Continue the discussion")

  // Then neither the hidden prompt nor the answer was replayed
  await waitFor(() => expect(server.requests).toHaveLength(1))
  const request = JSON.stringify(server.requests[0].body)
  expect(request).toContain("Continue the discussion")
  expect(request).not.toContain(ddl)
  expect(request).not.toContain(reply)
})

it("hands the agent the table an API model explained, not its DDL", async () => {
  // Given the chat on an API model with schema access, which explained a
  // table's schema from its DDL
  const ddl =
    "CREATE TABLE test_trades (secret_margin DOUBLE, ts TIMESTAMP) timestamp(ts) PARTITION BY DAY WAL;"
  const server = chatServer("openai", [
    fixtures.createFinalResponse("openai", "This table stores trades."),
  ])
  server.other = () =>
    Response.json({
      columns: [{ name: "ddl", type: "STRING" }],
      dataset: [[ddl]],
      count: 1,
    })
  await openChatWithAgent(
    { model: null, effort: null },
    undefined,
    <ExplainSchema />,
  )
  await userEvent.click(screen.getByRole("button", { name: "Explain schema" }))
  await waitFor(() =>
    expect(getByHook("chat-response-content")).toHaveTextContent(
      "This table stores trades.",
    ),
  )
  expect(JSON.stringify(server.requests[0].body)).toContain(ddl)
  await waitFor(() => expect(getByHook("chat-model-picker")).toBeEnabled())

  // When the user continues the chat on the agent
  await pickFromModelPicker("Default model")
  await sendMessage("Which column is the timestamp?")

  // Then the agent reads the request as the chat showed it, without the DDL
  await waitFor(() =>
    expect(win.__mcpFakeWS.framesOfType("agent_prompt")).toHaveLength(1),
  )
  const [{ prompt }] = win.__mcpFakeWS.framesOfType(
    "agent_prompt",
  ) as unknown as AgentPromptMessage[]
  const text = prompt.map((part) => (part.type === "text" ? part.text : ""))
  expect(text).toHaveLength(1)
  const [handOver, ...rest] = text[0].split("\n\n")
  expect(handOver).toBe(
    [
      "<earlier_conversation>",
      "The user talked to another assistant in this chat before switching to you. Earlier messages, oldest first:",
      "User: Explain the schema of table test_trades: an overview, detailed column descriptions and storage details.",
      "Assistant: This table stores trades.",
      "There is no current canonical SQL query.",
      "</earlier_conversation>",
    ].join("\n"),
  )
  expect(rest.at(-1)).toBe("Which column is the timestamp?")
  expect(text[0]).not.toContain("secret_margin")
})

it("does not replay to an API model without Read what an agent answered with Read, and tells the user once", async () => {
  // Given the chat on an agent the user lets read results, which answered a
  // question, and an API provider that has no Read
  const server = chatServer("openai", [
    fixtures.createFinalResponse("openai", "I cannot see earlier results."),
    fixtures.createFinalResponse("openai", "Still nothing."),
  ])
  await openChatWithAgent(
    { model: null, effort: null },
    { ...gpt5Selected(), selectedModel: LOCAL_AGENT_MODEL },
  )
  expect(readPermissions().read).toBe(true)
  expect(storedSettings().providers.openai?.read).toBeUndefined()
  await sendMessage("How many trades are there?")
  await completeAgentTurn("There are 127 trades.")

  // When the user continues the chat on the API model
  await pickFromModelPicker("GPT 5")
  expect(queryByHook("chat-notice")).not.toBeInTheDocument()
  await sendMessage("And yesterday?")

  // Then the model is told that earlier context was withheld, and gets
  // neither the agent's answer nor the question it answered
  await waitFor(() => expect(server.requests).toHaveLength(1))
  const request = JSON.stringify(server.requests[0].body)
  expect(request).toContain(READ_CONTEXT_WITHHELD)
  expect(request).toContain("And yesterday?")
  expect(request).not.toContain("There are 127 trades.")
  expect(request).not.toContain("How many trades are there?")

  // And the user reads why with that answer, not with the next one, also in
  // the reopened chat; the model never reads it
  const reply = "I cannot see earlier results."
  const expectNotice = () => {
    expect(getAllByHook("chat-notice").map((note) => note.textContent)).toEqual(
      [
        "GPT 5 can't see your earlier conversation" +
          "Its Read permission is off. You can turn it on in Assistant settings.",
      ],
    )
    const answer = getByHook("chat-notice").closest(
      '[data-hook="chat-message-assistant"]',
    )
    expect(answer).toHaveTextContent(reply)
  }
  await screen.findByText(reply)
  await waitFor(() => expect(getByHook("chat-model-picker")).toBeEnabled())
  vi.setSystemTime(Date.now() + 3000)
  await sendMessage("And today?")
  await screen.findByText("Still nothing.")
  expectNotice()
  expect(JSON.stringify(server.requests[1].body)).not.toContain("can't see")
  await waitFor(() => expect(getByHook("chat-window-new")).toBeEnabled())
  await userEvent.click(getByHook("chat-window-new"))
  await waitFor(() => expect(getByHook("chat-blank-state")).toBeVisible())
  await userEvent.click(getByHook("chat-window-history"))
  await userEvent.click(await screen.findByText("How many trades are there?"))
  await screen.findByText(reply)
  expectNotice()
})

it("tells the user that an agent does not get all of a long chat, also after Retry and in the reopened chat", async () => {
  // Given a chat of 11 questions with an API model, on an agent now
  await seedChat("Trades", {
    messages: Array.from({ length: 22 }, (_, i) => ({
      id: `message-${i}`,
      role: i % 2 ? ("assistant" as const) : ("user" as const),
      content: i
        ? i % 2
          ? `Answer ${i}.`
          : `Question ${i}?`
        : `Why? ${"x".repeat(MAX_HISTORY_CHARS)}`,
      timestamp: i,
      ...(i % 2 && { model: "GPT 5" }),
    })),
  })
  await openChatWithAgent(
    { model: null, effort: null },
    { ...gpt5Selected(), selectedModel: LOCAL_AGENT_MODEL },
  )
  await screen.findByText("Answer 1.")

  // When the user sends a message
  await sendMessage("Go on")
  const prompt = await completeAgentTurn("Stopping.", "cancelled")
  expect(JSON.stringify(prompt)).toContain("1 earlier message is not included.")

  // Then the agent's answer says what the prompt left out, also after Retry,
  // which does not hand the chat over again
  const expectNotice = (reply = "Going on.") => {
    expect(getByHook("chat-notice")).toHaveTextContent(
      "Claude Code can't see all of your earlier conversation" +
        "It is too long to hand over in full. Repeat what matters in your next message.",
    )
    expect(
      getByHook("chat-notice").closest('[data-hook="chat-message-assistant"]'),
    ).toHaveTextContent(reply)
  }
  expectNotice("Stopping.")
  await userEvent.click(getByHook("retry-button"))
  const retried = await completeAgentTurn("Going on.", "end_turn", 2)
  expect(JSON.stringify(retried)).not.toContain("<earlier_conversation>")
  expect(screen.queryByText("Stopping.")).not.toBeInTheDocument()
  expectNotice()
  await waitFor(() => expect(getByHook("chat-window-new")).toBeEnabled())
  await userEvent.click(getByHook("chat-window-new"))
  await waitFor(() => expect(getByHook("chat-blank-state")).toBeVisible())
  await userEvent.click(getByHook("chat-window-history"))
  await userEvent.click(await screen.findByText("Trades"))
  await screen.findByText("Going on.")
  expectNotice()
})
