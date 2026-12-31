import { DEFAULT_AGENT_LABEL } from "../mcp/pairValidation"

// The agents the `connect` command runs (`--agent <id>`) for the AI
// Assistant. Ids and labels match the MCP server's agent presets.
export const CHAT_AGENTS = [
  { id: "claude", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "grok", label: "Grok Build" },
  { id: "antigravity", label: "Antigravity" },
  { id: "opencode", label: "OpenCode" },
  { id: "pi", label: "Pi" },
  { id: "copilot", label: "GitHub Copilot" },
  { id: "gemini", label: "Gemini CLI" },
] as const

// Classic Cursor CLI sessions keep their runtime id ("cursor") without adding
// a second card to the agent gallery.
const LEGACY_CHAT_AGENTS = [{ id: "cursor", label: "Grok Build" }] as const

export type GalleryChatAgent = (typeof CHAT_AGENTS)[number]
export type ChatAgent = GalleryChatAgent | (typeof LEGACY_CHAT_AGENTS)[number]

const ALL_CHAT_AGENTS: readonly ChatAgent[] = [
  ...CHAT_AGENTS,
  ...LEGACY_CHAT_AGENTS,
]

const chatAgentById = (id: string): ChatAgent | null =>
  ALL_CHAT_AGENTS.find((agent) => agent.id === id) ?? null

// The flag can differ from the id stored in existing conversations.
export const chatAgentFlagOf = (id: string | null): string | null =>
  id === "antigravity" ? "agy" : (chatAgentById(id ?? "")?.id ?? null)

// The preset behind a connected agent: by id, or by its label when only the
// label is known (a pairing link names the agent, not its id). A custom
// agent (--agent-command) has none.
export const chatAgentOf = (
  info: { id?: string; label?: string } | null | undefined,
): ChatAgent | null => {
  if (info?.id !== undefined) return chatAgentById(info.id)
  if (info?.label === "Cursor") return chatAgentById("grok")
  return CHAT_AGENTS.find((agent) => agent.label === info?.label) ?? null
}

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
