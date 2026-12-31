import {
  EXPECTED_MCP_VERSION,
  MCP_PACKAGE,
} from "../../utils/mcp/protocolVersion"
import {
  chatAgentFlagOf,
  type ChatAgent,
} from "../../utils/localAgent/chatAgents"

export const MCP_RELEASES_URL =
  "https://github.com/questdb/mcp-server-questdb/releases"

export type CommandChannel = "npx" | "standalone"

const SAFE_PATHNAME = /^[A-Za-z0-9/._-]*$/

// The console's own address: a console can be served under a path. The
// command is pasted into POSIX shells, PowerShell and Windows cmd.exe (where
// any two `%` characters expand variables even inside quotes), so only a
// strict allowlisted path is kept; any other path falls back to the origin.
export const consoleUrlOf = ({
  origin,
  pathname,
}: Pick<Location, "origin" | "pathname">): string => {
  const trimmed = pathname.replace(/\/(index\.html)?$/, "")
  return SAFE_PATHNAME.test(trimmed) ? `${origin}${trimmed}` : origin
}

// `agentId` names the agent to run, when the console knows it. Without it,
// `connect` asks in the terminal. Ids `connect` does not know (a custom
// agent has no preset) are left out too.
export const connectCommandOf = (
  consoleUrl: string,
  channel: CommandChannel,
  agentId: string | null = null,
): string => {
  const launch =
    channel === "npx"
      ? `npx ${MCP_PACKAGE}@${EXPECTED_MCP_VERSION}`
      : `node mcp-server-questdb-${EXPECTED_MCP_VERSION}.mjs`
  const flag = chatAgentFlagOf(agentId)
  const agent = flag ? ` --agent ${flag}` : ""
  // IPv6 literal origins contain brackets that zsh treats as globs (NOMATCH).
  const url =
    consoleUrl.includes("[") || consoleUrl.includes("]")
      ? `"${consoleUrl}"`
      : consoleUrl
  return `${launch} connect ${url}${agent}`
}

// A workspace can come from the pairing link. Only copy absolute paths
// that survive double quotes literally across shells. If the path is
// missing, truncated or needs shell-specific escaping, ask for the original
// command rather than silently switching to the default workspace. When the
// bridge already used the default workspace, omit --workspace altogether.
export const restartCommandOf = (
  consoleUrl: string,
  preset: ChatAgent | null,
  workspace: string | null,
  channel: CommandChannel = "npx",
  isDefaultWorkspace = false,
): string | null => {
  if (!preset) return null
  if (isDefaultWorkspace) {
    return connectCommandOf(consoleUrl, channel, preset.id)
  }
  if (
    typeof workspace !== "string" ||
    !/^(?:\/[a-zA-Z0-9/._ ()-]*|[a-zA-Z]:[\\/][a-zA-Z0-9/\\._ ()-]+)$/.test(
      workspace,
    ) ||
    workspace.endsWith("\\")
  )
    return null
  return `${connectCommandOf(consoleUrl, channel, preset.id)} --workspace "${workspace}"`
}
