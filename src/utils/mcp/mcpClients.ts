// MCP mode: the coding agent that runs the MCP server sends its name in MCP
// `initialize` (clientInfo.name), and the server passes it on as `mcpClient`.
// Names are ids like "codex-mcp-client", so the console shows a label for the
// ones it knows and "your coding agent" for the rest.

import { CHAT_AGENTS, type ChatAgent } from "../localAgent/chatAgents"
import { ownValue } from "../ownValue"

export type McpClient = {
  label: string
  // The agent to suggest for the AI Assistant; null when there is none.
  chatAgent: ChatAgent | null
}

const CHAT_AGENT_BY_ID = new Map<ChatAgent["id"], ChatAgent>(
  CHAT_AGENTS.map((agent) => [agent.id, agent]),
)

const preset = (id: ChatAgent["id"]): ChatAgent => {
  const agent = CHAT_AGENT_BY_ID.get(id)
  if (!agent) {
    throw new Error(`Missing chat agent preset: ${id}`)
  }
  return agent
}

const PRESETS: Record<ChatAgent["id"], ChatAgent> = {
  claude: preset("claude"),
  codex: preset("codex"),
  cursor: preset("cursor"),
  antigravity: preset("antigravity"),
  gemini: preset("gemini"),
  copilot: preset("copilot"),
  opencode: preset("opencode"),
  pi: preset("pi"),
}

const same = (agent: ChatAgent): McpClient => ({
  label: agent.label,
  chatAgent: agent,
})

// Keys are lower case. Measured with each agent's ACP adapter or CLI, except
// where noted.
const KNOWN_CLIENTS: Record<string, McpClient> = {
  "claude-code": same(PRESETS.claude),
  // Claude Desktop (from public reports). Its user may not have Claude Code,
  // so the AI Assistant way asks which agent to run.
  "claude-ai": { label: "Claude Desktop", chatAgent: null },
  "codex-mcp-client": same(PRESETS.codex),
  // The Cursor CLI sends "Cursor"; the Cursor app "cursor-vscode" (reports).
  cursor: same(PRESETS.cursor),
  "cursor-vscode": same(PRESETS.cursor),
  "antigravity-client": same(PRESETS.antigravity),
  // From the Gemini CLI source.
  "gemini-cli-mcp-client": same(PRESETS.gemini),
  "copilot-cli": same(PRESETS.copilot),
  // VS Code's agent is GitHub Copilot (from public reports).
  "visual studio code": { label: "VS Code", chatAgent: PRESETS.copilot },
  "visual-studio-code": { label: "VS Code", chatAgent: PRESETS.copilot },
  opencode: same(PRESETS.opencode),
  pi: same(PRESETS.pi),
}

// Older Gemini CLIs append the server name; VS Code Insiders adds a suffix.
const KNOWN_PREFIXES: Array<[string, McpClient]> = [
  ["gemini-cli-mcp-client-", same(PRESETS.gemini)],
  ["visual studio code - ", { label: "VS Code", chatAgent: PRESETS.copilot }],
]

export const mcpClientOf = (
  name: string | null | undefined,
): McpClient | null => {
  if (!name) return null
  const key = name.trim().toLowerCase()
  const known = ownValue(KNOWN_CLIENTS, key)
  if (known) return known
  const prefixed = KNOWN_PREFIXES.find(([prefix]) => key.startsWith(prefix))
  return prefixed ? prefixed[1] : null
}
