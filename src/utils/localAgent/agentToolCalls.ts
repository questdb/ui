import type { AgentUpdate } from "./protocol"
import sharedDefinitions from "../../consts/shared-definitions.json"

type AgentToolCall = Extract<AgentUpdate, { kind: "tool_call" }>

// questdb: shown through the console's own status for the call.
// review / lookup: agent housekeeping, shown only while it runs.
// own: the agent's own tools, like commands and file edits.
export type AgentToolCallKind = "questdb" | "review" | "lookup" | "own"

// Commands and file changes. The exact name of a known QuestDB tool counts
// before the kind: Codex reports its QuestDB calls as "execute". The kind
// decides only for a call that names no such tool, failing closed when kind is
// absent. Keep the kinds and this order aligned with MCP `agentPermissions.ts`.
const LOCAL_ACTION_KINDS = new Set(["execute", "edit", "delete", "move"])

const KNOWN_QUESTDB_TOOLS = new Set(sharedDefinitions.map(({ name }) => name))

// Structured MCP tool names carrying an explicit `mcp` server prefix:
// mcp__questdb_console__x (Claude Code / Pi), mcp.questdb_console.x (Codex),
// and mcp_questdb_console_<8hex>_x (Antigravity).
const QUESTDB_MCP_NAME_PATTERN =
  /^(?:mcp__questdb_console__|mcp\.questdb_console\.|mcp_questdb_console_(?:[0-9a-fA-F]{8}_)?)([a-z][a-z_]*)$/
// OpenCode uses questdb_console_x and Grok Build uses questdb_console__x
// without an `mcp` prefix; require a known console tool name so unrelated
// tools starting with questdb_console_ stay own.
const DIRECT_TOOL_NAME_PATTERN = /^questdb_console__?([a-z][a-z_]*)$/
// Fallback for agents that leave `name` empty and put the qualified MCP tool
// name in `title` (Codex, OpenCode, Grok Build, Antigravity "Run …", and
// Copilot's questdb_console-x). Anchored and validated against known console
// tools so commands and file paths never match.
const QUESTDB_TOOL_TITLE_PATTERN =
  /^(?:mcp__questdb_console__|mcp\.questdb_console\.|(?:Run )?mcp_questdb_console_(?:[0-9a-fA-F]{8}_)?|questdb_console(?:__?|-))([a-z][a-z_]*)$/

// Cursor titles every MCP call "MCP: …" without the server's name. The bridge
// gives it no MCP server but QuestDB's, and the console shows the call's own
// status, so the step itself is not shown.
const CURSOR_MCP_TITLE_PATTERN = /^MCP:\s/
const TOOL_LOOKUP_NAME_PATTERN = /^(?:tool_search|search_tool)\b/
const TOOL_LOOKUP_TITLE_PATTERN = /^tool_search\b/

const GUARDIAN_REVIEW_ID_PREFIX = "guardian_assessment:"

const isLocalActionKind = (toolKind: string | null | undefined): boolean =>
  !toolKind || LOCAL_ACTION_KINDS.has(toolKind)

// The console tool a QuestDB tool call runs, like get_tables.
export const questdbToolName = (toolCall: AgentToolCall): string | null => {
  const name = toolCall.name?.trim() ?? ""
  if (name) {
    const mcpMatch = QUESTDB_MCP_NAME_PATTERN.exec(name)?.[1]
    if (
      mcpMatch &&
      (KNOWN_QUESTDB_TOOLS.has(mcpMatch) ||
        !isLocalActionKind(toolCall.toolKind))
    ) {
      return mcpMatch
    }
    const directMatch = DIRECT_TOOL_NAME_PATTERN.exec(name)?.[1]
    return directMatch && KNOWN_QUESTDB_TOOLS.has(directMatch)
      ? directMatch
      : null
  }
  const titleMatch = QUESTDB_TOOL_TITLE_PATTERN.exec(toolCall.title.trim())?.[1]
  return titleMatch && KNOWN_QUESTDB_TOOLS.has(titleMatch) ? titleMatch : null
}

export const classifyAgentToolCall = (
  toolCall: AgentToolCall,
): AgentToolCallKind => {
  if (toolCall.toolCallId.startsWith(GUARDIAN_REVIEW_ID_PREFIX)) {
    return "review"
  }
  const name = toolCall.name?.trim() ?? ""
  if (TOOL_LOOKUP_NAME_PATTERN.test(name)) {
    return "lookup"
  }
  if (
    !name &&
    !isLocalActionKind(toolCall.toolKind) &&
    TOOL_LOOKUP_TITLE_PATTERN.test(toolCall.title)
  ) {
    return "lookup"
  }
  if (questdbToolName(toolCall) !== null) {
    return "questdb"
  }
  if (isLocalActionKind(toolCall.toolKind)) {
    return "own"
  }
  return !name && CURSOR_MCP_TITLE_PATTERN.test(toolCall.title)
    ? "questdb"
    : "own"
}
