import { describe, expect, it } from "vitest"
import type {
  AgentConfig,
  AgentConfigSetting,
} from "../../../utils/localAgent/protocol"
import type { ModelGroup } from "./ComposerControls/modelOptions"
import {
  availableCommands,
  isAgentCommand,
  matchingCommands,
  parseCommand,
  resolveEffort,
  resolveModel,
  typedCommandQuery,
} from "./slashCommands"

const agentCommands = [
  { name: "review", description: "Review changes", hint: "[focus]" },
  { name: "model", description: "Switch the model", hint: null },
  { name: "compact", description: "Summarize", hint: null },
]

const option = (
  label: string,
  model: string,
  kind: "api" | "agent" = "api",
) => ({
  key: model,
  label,
  detail: null,
  selection:
    kind === "api"
      ? { kind: "api" as const, model }
      : { kind: "agent" as const, agentId: "pi", model },
})

const groups: ModelGroup[] = [
  {
    key: "openai",
    label: "OpenAI",
    caption: null,
    provider: "openai",
    options: [
      option("GPT-5", "openai:gpt-5"),
      option("GPT-5 mini", "openai:gpt-5-mini"),
    ],
  },
  {
    key: "agent:pi",
    label: "Pi",
    caption: "Agent",
    provider: null,
    options: [
      option("Claude Opus 5.5", "anthropic/opus", "agent"),
      option("Claude Sonnet 5", "anthropic/sonnet", "agent"),
    ],
  },
]

const setting = (id: string, values: string[]): AgentConfigSetting => ({
  id,
  current: values[0],
  choices: values.map((value) => ({
    value,
    name: value,
    description: null,
    group: null,
  })),
})

describe("availableCommands", () => {
  it("puts the console's commands first, in place of the agent's of the same name", () => {
    expect(
      availableCommands(agentCommands, true, null).map((c) => c.name),
    ).toEqual(["model", "effort", "review", "compact"])
    expect(availableCommands([], false, null).map((c) => c.name)).toEqual([
      "model",
    ])
  })
})

// Commands Pi lists, its /thinking among them; its thinking level is the
// option the bridge reads as the effort.
const piCommands = [
  { name: "compact", description: "Compact the context", hint: "[focus]" },
  { name: "thinking", description: "Set the thinking level", hint: "[level]" },
  { name: "session", description: "Show session info", hint: null },
  { name: "export", description: "Export the session", hint: "[path]" },
]

describe("Pi's commands", () => {
  it("keep /thinking as Pi's own when Pi reports no effort option", () => {
    // Given
    const config: AgentConfig = { model: null, effort: null }

    // When
    const runnable = availableCommands(piCommands, true, config)

    // Then
    expect(runnable.map((c) => c.name)).toContain("thinking")
    expect(parseCommand("/thinking high", runnable)).toMatchObject({
      command: { name: "thinking", source: "agent" },
      args: "high",
    })
  })

  it("hides /thinking when per-conversation config overrides a null default effort", () => {
    // Given an agent whose global config has no effort, while this conversation has thinkingLevel
    const agent = {
      commands: piCommands,
      config: { model: null, effort: null },
    }
    const conversationConfig: AgentConfig = {
      model: null,
      effort: setting("thinkingLevel", ["low", "high"]),
    }

    // When checking /thinking with the per-conversation config
    const isListedGlobal = isAgentCommand("/thinking high", agent)
    const isListedConversation = isAgentCommand(
      "/thinking high",
      agent,
      conversationConfig,
    )

    // Then global config treats /thinking as agent command while per-conversation config hides it behind /effort
    expect(isListedGlobal).toBe(true)
    expect(isListedConversation).toBe(false)
  })
})

// For each setting of the agent the console controls (every key of
// AgentConfig), the names an agent's own command for it can have: the
// console command's, the option's id, and a known alias.
const agentSettingCommands: Record<
  keyof AgentConfig,
  { optionId: string; agentCommand: string }[]
> = {
  model: [
    { optionId: "model", agentCommand: "model" },
    { optionId: "llm", agentCommand: "llm" },
  ],
  effort: [
    { optionId: "thought_level", agentCommand: "effort" },
    { optionId: "reasoning", agentCommand: "Reasoning" },
    { optionId: "thinkingLevel", agentCommand: "thinking" },
  ],
}

describe("an agent's own command for a setting the console controls", () => {
  it.each(
    Object.entries(agentSettingCommands).flatMap(([name, cases]) =>
      cases.map((names) => ({ setting: name as keyof AgentConfig, ...names })),
    ),
  )(
    "runs the agent's $agentCommand (option $optionId) as the console's $setting",
    ({ setting: name, optionId, agentCommand }) => {
      // Given
      const config: AgentConfig = { model: null, effort: null }
      config[name] = setting(optionId, ["a", "b"])
      const commands = [
        { name: agentCommand, description: "The agent's", hint: null },
        { name: "review", description: "Review changes", hint: null },
      ]

      // When
      const runnable = availableCommands(commands, true, config)

      // Then
      expect(runnable.map((c) => `${c.source} /${c.name}`)).toEqual([
        "console /model",
        "console /effort",
        "agent /review",
      ])
      expect(parseCommand(`/${agentCommand} b`, runnable)).toMatchObject({
        command: { name, source: "console" },
        args: "b",
      })
    },
  )
})

describe("the command being typed", () => {
  it.each([
    ["  /", ""],
    ["\t\n  /ef", "ef"],
    ["\n/model ", null],
    ["a question\n/model", null],
  ])("recognizes a slash after leading whitespace in %j", (draft, query) => {
    expect(typedCommandQuery(draft)).toBe(query)
  })

  it("is read until the first space, and matches by start before anywhere", () => {
    expect(typedCommandQuery("/")).toBe("")
    expect(typedCommandQuery("/re")).toBe("re")
    expect(typedCommandQuery("/review now")).toBeNull()
    expect(typedCommandQuery("hello /re")).toBeNull()
    const commands = availableCommands(agentCommands, true, null)
    expect(matchingCommands(commands, "e").map((c) => c.name)).toEqual([
      "effort",
      "model",
      "review",
    ])
  })

  it("matches aliased setting commands like /thinking and /reasoning_effort in autocomplete", () => {
    // Given an agent whose effort option uses an alias and Pi's /thinking command
    const config: AgentConfig = {
      model: null,
      effort: setting("reasoning_effort", ["low", "high"]),
    }
    const commands = availableCommands(piCommands, true, config)

    // When the user types a prefix of /thinking or /reasoning_effort
    // Then /effort appears in autocomplete
    expect(matchingCommands(commands, "thi").map((c) => c.name)).toEqual([
      "effort",
    ])
    expect(matchingCommands(commands, "reas").map((c) => c.name)).toEqual([
      "effort",
    ])
    expect(matchingCommands(commands, "THINK").map((c) => c.name)).toEqual([
      "effort",
    ])
  })

  it("ranks direct agent command names ahead of hidden /effort aliases", () => {
    // Given an agent with /review, /theme, /think and effort option reasoning_effort
    const config: AgentConfig = {
      model: null,
      effort: setting("reasoning_effort", ["low", "high"]),
    }
    const commands = availableCommands(
      [
        { name: "review", description: "Review changes", hint: "[focus]" },
        { name: "theme", description: "Switch theme", hint: null },
        { name: "think", description: "Think aloud", hint: null },
      ],
      true,
      config,
    )

    // When the user types prefixes matching both a visible agent command and a hidden alias
    // Then the visible agent command ranks first and /effort follows
    expect(matchingCommands(commands, "re").map((c) => c.name)).toEqual([
      "review",
      "effort",
    ])
    expect(matchingCommands(commands, "th").map((c) => c.name)).toEqual([
      "theme",
      "think",
      "effort",
    ])
    expect(matchingCommands(commands, "think").map((c) => c.name)).toEqual([
      "think",
      "effort",
    ])
  })

  it("ignores non-command option IDs like session/set_model when building aliases", () => {
    // Given an agent reporting models via ACP SessionModels with synthetic option ID session/set_model
    const config: AgentConfig = {
      model: setting("session/set_model", ["gemini-2.5-pro"]),
      effort: null,
    }
    const commands = availableCommands(
      [
        { name: "status", description: "Show status", hint: null },
        { name: "settings", description: "Show settings", hint: null },
        { name: "session", description: "Show session", hint: null },
      ],
      false,
      config,
    )

    // When the user types prefixes of session/set_model
    // Then /model does not appear as a spurious match
    expect(matchingCommands(commands, "s").map((c) => c.name)).toEqual([
      "status",
      "settings",
      "session",
    ])
    expect(matchingCommands(commands, "session").map((c) => c.name)).toEqual([
      "session",
    ])
    expect(matchingCommands(commands, "set").map((c) => c.name)).toEqual([
      "settings",
    ])
  })

  it("does not match interior substrings of hidden /effort aliases", () => {
    // Given an agent with effort option reasoning_effort (hidden aliases: reasoning_effort, thinking)
    const config: AgentConfig = {
      model: null,
      effort: setting("reasoning_effort", ["low", "high"]),
    }
    const commands = availableCommands(
      [{ name: "status", description: "Show status", hint: null }],
      true,
      config,
    )

    // When the user types interior substrings of hidden aliases
    // Then /effort does not appear for those substrings
    expect(matchingCommands(commands, "s").map((c) => c.name)).toEqual([
      "status",
    ])
    for (const query of ["hi", "in", "as", "so", "ng", "k"]) {
      expect(matchingCommands(commands, query).map((c) => c.name)).toEqual([])
    }
  })

  it("runs only as a known command, so a path is still a message", () => {
    const commands = availableCommands(agentCommands, true, null)
    expect(parseCommand("/model gpt-5 mini", commands)).toMatchObject({
      command: { name: "model", source: "console" },
      args: "gpt-5 mini",
    })
    expect(parseCommand("/compact", commands)).toMatchObject({
      command: { source: "agent" },
      args: "",
    })
    expect(parseCommand("/tmp/data.csv has the rows", commands)).toBeNull()
  })
})

describe("resolveModel", () => {
  it("picks a model by its name, its id, or the one model every word matches", () => {
    expect(resolveModel(groups, "gpt-5")).toMatchObject({
      ok: true,
      value: { selection: { model: "openai:gpt-5" } },
    })
    expect(resolveModel(groups, "anthropic/sonnet")).toMatchObject({ ok: true })
    expect(resolveModel(groups, "opus")).toMatchObject({
      ok: true,
      value: { label: "Claude Opus 5.5" },
    })
  })

  it("prefers a full ID to a shared model name and lists IDs for ambiguous names", () => {
    // Given two models with the same name from one agent
    const auto = option("Auto", "auto", "agent")
    const other = option("Auto", "agent-auto", "agent")
    const choices = [{ ...groups[1], options: [other, auto] }]

    // When
    const byId = resolveModel(choices, "auto")
    const byName = resolveModel(choices, "Pi Auto")

    // Then
    expect(byId).toEqual({ ok: true, value: auto })
    expect(byName).toEqual({
      ok: false,
      error:
        "“Pi Auto” matches several models: agent-auto and auto. Be more specific.",
    })
  })

  it("keeps a shared raw ID ambiguous until the provider is named", () => {
    // Given two providers with different labels for the same ID
    const choices = [
      ...groups,
      {
        key: "other",
        label: "Other",
        caption: null,
        provider: "other",
        options: [option("GPT 5", "other:gpt-5")],
      },
    ]

    // When / Then
    expect(resolveModel(choices, "gpt-5")).toEqual({
      ok: false,
      error:
        "“gpt-5” matches several models: OpenAI GPT-5 and Other GPT 5. Be more specific.",
    })
    expect(resolveModel(choices, "openai:gpt-5")).toMatchObject({
      ok: true,
      value: { selection: { model: "openai:gpt-5" } },
    })
  })

  it("says why it cannot pick one", () => {
    expect(resolveModel(groups, "claude")).toEqual({
      ok: false,
      error:
        "“claude” matches several models: Pi Claude Opus 5.5 and Pi Claude Sonnet 5. Be more specific.",
    })
    expect(resolveModel(groups, "llama")).toEqual({
      ok: false,
      error: "No model matches “llama”. Type /model to pick one from the list.",
    })
  })
})

describe("resolveEffort", () => {
  const control = {
    current: "low",
    choices: [
      { value: "low", label: "Low" },
      { value: "high", label: "High" },
    ],
  }

  it("picks a level by its name, its value, or the start of its name", () => {
    expect(resolveEffort(control, "HIGH")).toMatchObject({
      value: { value: "high" },
    })
    expect(resolveEffort(control, "lo")).toMatchObject({
      value: { value: "low" },
    })
  })

  it("says which levels there are, or that the model has none", () => {
    expect(resolveEffort(control, "medium")).toEqual({
      ok: false,
      error: "No effort level “medium”. Choose Low or High.",
    })
    expect(resolveEffort(null, "high")).toEqual({
      ok: false,
      error: "This model has no effort setting.",
    })
    expect(
      resolveEffort(
        {
          current: null,
          choices: [],
          onRequest: true,
          pendingText: "Pi is still starting. Set the effort once it is ready.",
        },
        "high",
      ),
    ).toEqual({
      ok: false,
      error: "Pi is still starting. Set the effort once it is ready.",
    })
  })
})
