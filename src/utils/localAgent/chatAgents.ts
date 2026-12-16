import { DEFAULT_AGENT_LABEL } from "../mcp/pairValidation"

// The agents the `connect` command runs (`--agent <id>`) for the AI
// Assistant. Ids and labels match the MCP server's agent presets.
export const CHAT_AGENTS = [
  { id: "claude", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "cursor", label: "Cursor" },
  { id: "antigravity", label: "Antigravity" },
  { id: "opencode", label: "OpenCode" },
  { id: "pi", label: "Pi" },
  { id: "copilot", label: "GitHub Copilot" },
  { id: "gemini", label: "Gemini CLI" },
] as const

export type ChatAgent = (typeof CHAT_AGENTS)[number]

const chatAgentById = (id: string): ChatAgent | null =>
  CHAT_AGENTS.find((agent) => agent.id === id) ?? null

// The flag can differ from the id stored in existing conversations.
export const chatAgentFlagOf = (id: string | null): string | null =>
  id === "antigravity" ? "agy" : (chatAgentById(id ?? "")?.id ?? null)

// The preset behind a connected agent: by id, or by its label when only the
// label is known (a pairing link names the agent, not its id). A custom
// agent (--agent-command) has none.
export const chatAgentOf = (
  info: { id?: string; label?: string } | null | undefined,
): ChatAgent | null =>
  info?.id !== undefined
    ? chatAgentById(info.id)
    : (CHAT_AGENTS.find((agent) => agent.label === info?.label) ?? null)

// How a screen names the agent of the AI Assistant way. A pairing link
// without a name gives "Agent", which reads as "your coding agent" in a
// sentence.
export const chatAgentNames = (agentLabel: string) => {
  const known = agentLabel !== DEFAULT_AGENT_LABEL
  return {
    label: agentLabel,
    subject: known ? agentLabel : "Your agent",
    inline: known ? agentLabel : "your agent",
  }
}
