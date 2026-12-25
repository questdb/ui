import type { ConversationMessage } from "../../providers/AIConversationProvider/types"
import type { LocalAgentChannel, LocalAgentSnapshot } from "./localAgentChannel"
import { splitHistoryFor } from "./priorConversation"
import type { AgentConfig } from "./protocol"

export const LOCAL_AGENT_MODEL = "local-agent"

export const isLocalAgentModel = (model: string): boolean =>
  model === LOCAL_AGENT_MODEL

// The configuration a chat's next message starts from: its own session's, or
// for a chat the agent has no session for, a new session's. Null while the
// agent has not reopened the chat's session: it can use another model.
export const agentConfigFor = (
  channel: LocalAgentChannel,
  conversationId: string,
  messages: ConversationMessage[],
): AgentConfig | null => {
  const { config, conversationConfigs } = channel.getSnapshot()
  const own = conversationConfigs?.[conversationId]
  if (own) return own
  const { received } = splitHistoryFor(
    messages,
    channel.sessionId,
    channel.receivedMessages(conversationId),
  )
  return received.length > 0 ? null : config
}

// The model a chat uses: the user's choice when the agent offers it, otherwise
// the current one of the chat's configuration (agentConfigFor), if known.
export const effectiveAgentModel = (
  agent: LocalAgentSnapshot,
  preferredModel: string | null,
  config: AgentConfig | null = agent.config,
): string | null => {
  const choices = (config ?? agent.config)?.model?.choices
  return preferredModel &&
    choices?.some((choice) => choice.value === preferredModel)
    ? preferredModel
    : (config?.model?.current ?? null)
}

// "Opus 5.5 · Claude Code", or just the agent name while the model is not known.
export const localAgentDisplayName = (
  agent: LocalAgentSnapshot | null,
  preferredModel: string | null,
  config: AgentConfig | null = agent?.config ?? null,
): string => {
  if (!agent) return "Agent"
  const value = effectiveAgentModel(agent, preferredModel, config)
  const name = (config ?? agent.config)?.model?.choices.find(
    (choice) => choice.value === value,
  )?.name
  return name ? `${name} · ${agent.info.label}` : agent.info.label
}
