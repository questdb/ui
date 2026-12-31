import type { LocalAgentSnapshot } from "../../../utils/localAgent/localAgentChannel"
import type { AgentConfig } from "../../../utils/localAgent/protocol"
import { isAgentCommand } from "./slashCommands"

// An agent reports its commands and image support once it is ready, so until
// then a missing one is "not yet" known, not a "no".
export type AgentSupport = "yes" | "no" | "not yet"

const supportOf = (
  agent: LocalAgentSnapshot | null,
  reported: boolean,
): AgentSupport => {
  if (reported) return "yes"
  return agent && agent.state !== "ready" && !agent.hasReported
    ? "not yet"
    : "no"
}

export const imageSupport = (agent: LocalAgentSnapshot | null) =>
  supportOf(agent, agent?.acceptsImages === true)

export const commandSupport = (
  agent: LocalAgentSnapshot | null,
  text: string,
  config: AgentConfig | null = agent?.config ?? null,
) => supportOf(agent, isAgentCommand(text, agent, config))

// What the user can do while the support is not known yet. An agent that is
// starting gets ready by itself; one that failed has to be started again.
export const notYetText = (
  { info, state, needsConnectRestart }: LocalAgentSnapshot,
  action: string,
): string =>
  state === "error"
    ? `${info.label} is unavailable. ${needsConnectRestart ? "Restart the connect command" : "Start it again"}, then ${action}.`
    : `${info.label} is still starting. ${action[0].toUpperCase()}${action.slice(1)} once it is ready.`

export const agentErrorText = ({ info, error }: LocalAgentSnapshot): string =>
  error?.trim() || `${info.label} is unavailable.`
