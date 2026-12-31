import { describe, expect, it } from "vitest"
import type { AiAssistantSettings } from "../../../../providers/LocalStorageProvider/types"
import type { LocalAgentSnapshot } from "../../../../utils/localAgent/localAgentChannel"
import { LOCAL_AGENT_MODEL } from "../../../../utils/localAgent/localAgentModel"
import {
  buildModelGroups,
  effortControlFor,
  filterModelGroups,
  modelOptionLabel,
  selectedAgentConfigFor,
  selectedOptionKey,
} from "./modelOptions"

const settings: AiAssistantSettings = {
  modelValueFormat: 2,
  selectedModel: "openai:gpt-5",
  providers: {
    openai: {
      apiKey: "key",
      enabledModels: ["openai:gpt-5", "openai:gpt-5-mini"],
      grantSchemaAccess: true,
      reasoningEffort: "high",
    },
    anthropic: {
      apiKey: "key",
      enabledModels: ["anthropic:claude-haiku-4-5"],
      grantSchemaAccess: true,
    },
  },
}

const enabledModels = [
  "openai:gpt-5",
  "openai:gpt-5-mini",
  "anthropic:claude-haiku-4-5",
]

const agent: LocalAgentSnapshot = {
  info: { id: "pi", label: "Pi", cwd: "/work" },
  state: "ready",
  error: null,
  questions: [],
  commands: [],
  acceptsImages: false,
  config: {
    model: {
      id: "model",
      current: "anthropic/claude-opus-5-5",
      choices: [
        {
          value: "anthropic/claude-opus-5-5",
          name: "Claude Opus 5.5",
          description: "anthropic · claude-opus-5-5",
          group: null,
        },
        {
          value: "openai/gpt-6",
          name: "GPT 6",
          description: "GPT 6 · Latest OpenAI model",
          group: null,
        },
      ],
    },
    effort: {
      id: "thinking",
      current: "high",
      choices: [
        { value: "low", name: "low", description: null, group: null },
        { value: "high", name: "high", description: null, group: null },
      ],
    },
  },
}

const agentPreferences = {
  model: null,
  effort: null,
}

describe("buildModelGroups", () => {
  it("groups API models by provider and lists the agent's own models last", () => {
    // When
    const groups = buildModelGroups(settings, enabledModels, agent)

    // Then
    expect(
      groups.map((group) => [group.label, group.options.map((o) => o.label)]),
    ).toEqual([
      ["Anthropic", ["Claude Haiku 4.5"]],
      ["OpenAI", ["GPT 5", "GPT 5 Mini"]],
      ["Pi", ["Claude Opus 5.5", "GPT 6"]],
    ])
    expect(groups[2]).toMatchObject({ caption: "Agent", provider: null })
    expect(groups[2].options[1].detail).toBe("Latest OpenAI model")
  })

  it("shows Cursor's fixed reasoning effort without offering an effort control", () => {
    // Given
    const current = "grok-4.7[context=256k,reasoning_effort=high,fast=true]"
    const config = {
      effort: null,
      model: {
        id: "model",
        current,
        choices: [
          { value: current, name: "grok-4.7", description: null, group: null },
          {
            value: "other[effort=xhigh,fast=false]",
            name: "Other model",
            description: "Other model · A description",
            group: null,
          },
          { value: "auto", name: "Auto", description: null, group: null },
        ],
      },
    }
    const cursor: LocalAgentSnapshot = {
      ...agent,
      info: { ...agent.info, id: "cursor", label: "Cursor" },
      config,
    }

    // When
    const [group] = buildModelGroups(settings, [], cursor)
    const control = effortControlFor(
      LOCAL_AGENT_MODEL,
      settings,
      cursor,
      agentPreferences,
    )

    // Then
    expect(group.options.map(({ detail }) => detail)).toEqual([
      "Reasoning: High",
      "Reasoning: Extra high · A description",
      null,
    ])
    expect(group.options[0].selection).toEqual({
      kind: "agent",
      agentId: "cursor",
      model: current,
    })
    expect(control).toBeNull()

    // When the agent provides a separate setting, it takes precedence.
    const configurable = {
      ...cursor,
      config: { ...config, effort: agent.config?.effort ?? null },
    }

    // Then
    expect(
      buildModelGroups(settings, [], configurable)[0].options[0].detail,
    ).toBeNull()
  })

  it("resolves selectedAgentConfigFor from the switched model's reported config when the chat config is stale", () => {
    // Given an agent whose global config has effort for "opus", while chat c1 is still on non-reasoning "fast"
    const fastConfig = {
      model: {
        id: "model",
        current: "fast",
        choices: [
          { value: "fast", name: "Fast", description: null, group: null },
          { value: "opus", name: "Opus", description: null, group: null },
        ],
      },
      effort: null,
    }
    const opusConfig = {
      model: { ...fastConfig.model, current: "opus" },
      effort: {
        id: "thinkingLevel",
        current: "high",
        choices: [
          { value: "high", name: "High", description: null, group: null },
        ],
      },
    }
    const pi: LocalAgentSnapshot = {
      ...agent,
      config: opusConfig,
      conversationConfigs: { c1: fastConfig },
    }

    // When c1 switches preference to opus while conversationConfigs.c1 is still stale
    const resolved = selectedAgentConfigFor(
      pi,
      { model: "opus", effort: null },
      fastConfig,
    )

    // Then selectedAgentConfigFor returns opusConfig so slash commands and EffortPicker agree
    expect(resolved).toBe(opusConfig)
  })

  it.each([
    ["Recommended", "Models", ["Auto (Recommended)", "Auto (Models)"]],
    ["Models", "Models", ["Auto (auto)", "Auto (agent-auto)"]],
    ["Models", null, ["Auto (auto)", "Auto (agent-auto)"]],
  ])(
    "tells two models named Auto in groups %s and %s apart",
    (first, second, expected) => {
      // Given
      const auto = { value: "auto", name: "Auto", description: null }
      const choices = [
        { ...auto, group: first },
        { ...auto, value: "agent-auto", group: second },
        { ...auto, value: "auto-plus", name: "Auto Plus", group: null },
      ]
      const model = { id: "model", current: "auto", choices }

      // When
      const [group] = buildModelGroups(settings, [], agent, {
        model,
        effort: null,
      })

      // Then
      expect(group.options.map(modelOptionLabel)).toEqual([
        ...expected,
        "Auto Plus",
      ])
    },
  )
})

describe("filterModelGroups", () => {
  it("finds a model by its id, provider or agent name", () => {
    // Given
    const groups = buildModelGroups(settings, enabledModels, agent)

    // When
    const byId = filterModelGroups(groups, "claude-opus")
    const byAgent = filterModelGroups(groups, "pi gpt")
    const nothing = filterModelGroups(groups, "llama")

    // Then
    expect(byId.flatMap((g) => g.options.map((o) => o.label))).toEqual([
      "Claude Opus 5.5",
    ])
    expect(byAgent.flatMap((g) => g.options.map((o) => o.label))).toEqual([
      "GPT 6",
    ])
    expect(nothing).toEqual([])
  })
})

describe("an agent that lists no models", () => {
  it("can still be picked, with its own default model", () => {
    // Given
    const starting: LocalAgentSnapshot = {
      ...agent,
      state: "starting",
      config: null,
    }

    // When
    const [group] = buildModelGroups(settings, [], starting)
    const key = selectedOptionKey(LOCAL_AGENT_MODEL, starting, agentPreferences)

    // Then
    expect(group.options).toEqual([
      {
        key: "agent:pi:",
        label: "Default model",
        detail: null,
        selection: { kind: "agent", agentId: "pi", model: null },
      },
    ])
    expect(key).toBe("agent:pi:")
  })
})

describe("selectedOptionKey", () => {
  it("points at the agent's current model when the preferred one is not offered", () => {
    // When
    const key = selectedOptionKey(LOCAL_AGENT_MODEL, agent, {
      ...agentPreferences,
      model: "retired-model",
    })

    // Then
    expect(key).toBe("agent:pi:anthropic/claude-opus-5-5")
  })
})

describe("effortControlFor", () => {
  it("offers Default and High for OpenAI models and nothing for Anthropic API models", () => {
    // When
    const openai = effortControlFor(
      "openai:gpt-5",
      settings,
      null,
      agentPreferences,
    )
    const anthropic = effortControlFor(
      "anthropic:claude-haiku-4-5",
      settings,
      null,
      agentPreferences,
    )

    // Then
    expect(openai).toEqual({
      current: "high",
      choices: [
        { value: "default", label: "Default" },
        { value: "high", label: "High" },
      ],
    })
    expect(anthropic).toBeNull()
  })

  it("offers the agent's own levels with the user's choice selected", () => {
    // When
    const control = effortControlFor(LOCAL_AGENT_MODEL, settings, agent, {
      ...agentPreferences,
      effort: "low",
    })

    // Then
    expect(control).toEqual({
      current: "low",
      choices: [
        { value: "low", label: "Low" },
        { value: "high", label: "High" },
      ],
    })
  })

  it("offers no levels for a chosen model until the agent reports them", () => {
    // When the agent still reports the levels of the model before it
    const control = effortControlFor(LOCAL_AGENT_MODEL, settings, agent, {
      model: "openai/gpt-6",
      effort: "high",
    })

    // Then
    expect(control).toEqual({ current: null, choices: [] })
  })

  const levels = [
    { value: "low", label: "Low" },
    { value: "high", label: "High" },
  ]
  const withoutEffort = { ...agent.config!, effort: null }
  const unknownEffort = {
    ...withoutEffort,
    effort: {
      id: "thinking",
      current: null,
      choices: levels.map(({ value, label }) => ({
        value,
        name: label,
        description: null,
        group: null,
      })),
    },
  }

  it.each([
    ["the levels of a new chat", agent, { choices: levels, unconfirmed: true }],
    [
      "another open chat's levels when a new chat has none",
      {
        ...agent,
        config: withoutEffort,
        conversationConfigs: { other: agent.config! },
      },
      { choices: levels, unconfirmed: true },
    ],
    [
      "an effort shown only on request when no levels are reported",
      { ...agent, config: withoutEffort },
      { choices: [], onRequest: true },
    ],
    [
      "a pending effort when a ready agent has not reported config yet",
      { ...agent, config: null },
      { choices: [] },
    ],
    [
      "an on-request starting message while the agent starts",
      { ...agent, state: "starting" as const, config: null },
      {
        choices: [],
        onRequest: true,
        pendingText: "Pi is still starting. Set the effort once it is ready.",
      },
    ],
    [
      "an on-request unavailable message when the agent failed to start",
      { ...agent, state: "error" as const, config: null },
      {
        choices: [],
        onRequest: true,
        pendingText: "Pi is unavailable. Start it again, then set the effort.",
      },
    ],
    [
      "an on-request connect-restart message when the agent needs a connect restart",
      {
        ...agent,
        state: "error" as const,
        needsConnectRestart: true,
        config: null,
      },
      {
        choices: [],
        onRequest: true,
        pendingText:
          "Pi is unavailable. Restart the connect command, then set the effort.",
      },
    ],
    [
      "the levels of its own model when a new chat's effort is null",
      { ...agent, config: unknownEffort },
      { choices: levels },
      { config: unknownEffort, effort: null },
    ],
  ])(
    "gives a chat whose model or effort is not known %s, with none as current",
    (_, reported, expected, ownChat?) => {
      // When
      const control = effortControlFor(
        LOCAL_AGENT_MODEL,
        settings,
        reported,
        { ...agentPreferences, effort: ownChat ? ownChat.effort : "low" },
        ownChat?.config ?? null,
      )

      // Then
      expect(control).toEqual({ current: null, ...expected })
    },
  )
})
