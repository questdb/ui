import type { LocalAgentSnapshot } from "../../../utils/localAgent/localAgentChannel"
import { stripModelNamespace } from "../../../utils/ai/settings"
import type {
  AgentCommand,
  AgentConfig,
} from "../../../utils/localAgent/protocol"
import {
  EFFORT_PENDING_TEXT,
  filterModelGroups,
  type EffortControl,
  type EffortChoice,
  type ModelGroup,
  type ModelOption,
} from "./ComposerControls/modelOptions"

export type SlashCommand = AgentCommand & {
  // The console's own commands run in the console; an agent's go to it as
  // the message.
  source: "console" | "agent"
  // The agent's own commands for the setting a console command changes,
  // which run as the console's.
  aliases?: string[]
}

const MODEL_COMMAND: SlashCommand = {
  name: "model",
  description: "Switch the model",
  hint: "[name]",
  source: "console",
}

const EFFORT_COMMAND: SlashCommand = {
  name: "effort",
  description: "Set the reasoning effort",
  hint: "[level]",
  source: "console",
}

// The console's command for each setting of the agent it controls.
const SETTING_COMMANDS: Record<keyof AgentConfig, SlashCommand> = {
  model: MODEL_COMMAND,
  effort: EFFORT_COMMAND,
}

// An agent's own command for a setting, where the command is not named like
// the setting's option: Pi's /thinking sets its thinking level, the option
// the bridge reads as the effort.
const SETTING_ALIASES: Record<keyof AgentConfig, string[]> = {
  model: [],
  effort: ["thinking"],
}

const SLASH_COMMAND_NAME_RE = /^[\w:.-]+$/

// The console sets the agent's model and effort before every turn, which
// undoes what the agent's own command for either did: that command runs as
// the console's, under the name of the agent's option or a known alias.
const settingCommand = (
  setting: keyof AgentConfig,
  agentConfig: AgentConfig | null,
): SlashCommand => {
  const command = SETTING_COMMANDS[setting]
  const option = agentConfig?.[setting]
  if (!option) return command
  const aliases = [
    ...new Set(
      [option.id, ...SETTING_ALIASES[setting]]
        .map((name) => name.toLowerCase())
        .filter(
          (name) => name !== command.name && SLASH_COMMAND_NAME_RE.test(name),
        ),
    ),
  ]
  return { ...command, aliases }
}

// The commands the composer offers: the console's own first, then the
// agent's, without those the console's replace or that have no use here.
export const availableCommands = (
  agentCommands: AgentCommand[],
  hasEffort: boolean,
  agentConfig: AgentConfig | null,
): SlashCommand[] => {
  const model = settingCommand("model", agentConfig)
  const effort = settingCommand("effort", agentConfig)
  const own = hasEffort ? [model, effort] : [model]
  const hidden = new Set(
    [model, effort].flatMap((command) => [
      command.name,
      ...(command.aliases ?? []),
    ]),
  )
  return [
    ...own,
    ...agentCommands
      .filter((command) => !hidden.has(command.name.toLowerCase()))
      .map((command) => ({ ...command, source: "agent" as const })),
  ]
}

// The command being typed, while the message is still just "/" and a name.
export const typedCommandQuery = (input: string): string | null =>
  /^\/([\w:.-]*)$/.exec(input.trimStart())?.[1] ?? null

const commandMatchRank = (command: SlashCommand, typed: string): number => {
  if (typed.length === 0) return 0
  const name = command.name.toLowerCase()
  if (name === typed) return 0
  if (name.startsWith(typed)) return 1
  const aliases = (command.aliases ?? []).map((alias) => alias.toLowerCase())
  if (aliases.includes(typed)) return 2
  if (name.includes(typed)) return 3
  if (aliases.some((alias) => alias.startsWith(typed))) return 4
  if (aliases.some((alias) => alias.includes(typed))) return 5
  return -1
}

export const matchingCommands = (
  commands: SlashCommand[],
  query: string,
): SlashCommand[] => {
  const typed = query.toLowerCase()
  return commands
    .map((command, index) => ({
      command,
      rank: commandMatchRank(command, typed),
      index,
    }))
    .filter((entry) => entry.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.command)
}

// A message that is a known command, with what follows its name.
export const parseCommand = (
  input: string,
  commands: SlashCommand[],
): { command: SlashCommand; args: string } | null => {
  const match = /^\/([\w:.-]+)(?:\s+([\s\S]*))?$/.exec(input.trim())
  if (!match) return null
  const typed = match[1].toLowerCase()
  const command = commands.find(
    (candidate) =>
      candidate.name.toLowerCase() === typed ||
      candidate.aliases?.includes(typed),
  )
  return command ? { command, args: (match[2] ?? "").trim() } : null
}

// Whether a message is a command the selected agent offers, and so may be sent
// as one.
export const isAgentCommand = (
  text: string,
  agent: Pick<LocalAgentSnapshot, "commands" | "config"> | null,
): boolean =>
  parseCommand(
    text,
    availableCommands(agent?.commands ?? [], true, agent?.config ?? null),
  )?.command.source === "agent"

export type Resolved<T> = { ok: true; value: T } | { ok: false; error: string }

const quoted = (text: string) => `“${text}”`

const listOf = (names: string[], limit = 3, last = "and"): string =>
  names.length > limit
    ? `${names.slice(0, limit).join(", ")} and ${names.length - limit} more`
    : names.length > 1
      ? `${names.slice(0, -1).join(", ")} ${last} ${names[names.length - 1]}`
      : names.join("")

type ModelEntry = { group: ModelGroup; option: ModelOption }

const modelOptions = (groups: ModelGroup[]): ModelEntry[] =>
  groups.flatMap((group) => group.options.map((option) => ({ group, option })))

// A full model ID takes precedence over display names, which can repeat
// even within the same agent. Try the original spelling before folding case.
const exactModelMatches = (
  options: ModelEntry[],
  input: string,
): ModelEntry[] => {
  const typed = input.toLowerCase()
  let found = options.filter(({ option }) => option.selection.model === input)
  if (!found.length) {
    found = options.filter(
      ({ option }) => option.selection.model?.toLowerCase() === typed,
    )
  }
  if (!found.length) {
    found = options.filter(
      ({ group, option }) =>
        option.label.toLowerCase() === typed ||
        (option.selection.kind === "api" &&
          group.provider !== null &&
          stripModelNamespace(
            option.selection.model,
            group.provider,
          ).toLowerCase() === typed) ||
        `${group.label} ${option.label}`.toLowerCase() === typed,
    )
  }
  return found
}

// What to type after /model to pick this option and no other: its provider
// or agent and its name, else its full ID when that name is shared. An
// option that shares both, or has no ID, has no such name.
export const modelReference = (
  groups: ModelGroup[],
  { group, option }: ModelEntry,
): string => {
  const options = modelOptions(groups)
  const picksOption = (name: string) => {
    const found = exactModelMatches(options, name.trim())
    return found.length === 1 && found[0].option === option
  }
  const name = `${group.label} ${option.label}`
  const id = option.selection.model
  return !picksOption(name) && id && picksOption(id) ? id : name
}

export const resolveModel = (
  groups: ModelGroup[],
  query: string,
): Resolved<ModelOption> => {
  const input = query.trim()
  let found = exactModelMatches(modelOptions(groups), input)
  if (!found.length) found = modelOptions(filterModelGroups(groups, input))
  if (found.length === 1) return { ok: true, value: found[0].option }
  if (found.length === 0)
    return {
      ok: false,
      error: `No model matches ${quoted(input)}. Type /model to pick one from the list.`,
    }
  const alternatives = found.map((entry) => modelReference(groups, entry))
  return {
    ok: false,
    error: `${quoted(input)} matches several models: ${listOf(alternatives)}. Be more specific.`,
  }
}

// The effort level an /effort argument names, by its name or value.
export const resolveEffort = (
  control: EffortControl | null,
  query: string,
): Resolved<EffortChoice> => {
  if (!control) return { ok: false, error: "This model has no effort setting." }
  const { choices } = control
  if (!choices.length)
    return { ok: false, error: control.pendingText ?? EFFORT_PENDING_TEXT }
  const typed = query.trim().toLowerCase()
  const found =
    choices.filter(
      (choice) =>
        choice.label.toLowerCase() === typed ||
        choice.value.toLowerCase() === typed,
    )[0] ??
    (choices.filter((choice) => choice.label.toLowerCase().startsWith(typed))
      .length === 1
      ? choices.find((choice) => choice.label.toLowerCase().startsWith(typed))
      : undefined)
  return found
    ? { ok: true, value: found }
    : {
        ok: false,
        error: `No effort level ${quoted(query.trim())}. Choose ${listOf(
          choices.map((choice) => choice.label),
          choices.length,
          "or",
        )}.`,
      }
}
