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

const percentEscapesOf = (char: string): string =>
  Array.from(
    new TextEncoder().encode(char),
    (byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`,
  ).join("")

// The console's own address: a console can be served under a path. The
// path comes from the link the user opened, and the command is pasted
// into a shell, so the path keeps only letters, digits, `/ . _ -` and the
// `%` of the escapes the browser made; every other character (a
// surrogate pair is one) is written as the escapes of its UTF-8 bytes.
// The same page opens, and no shell reads the address as more than one
// plain word.
export const consoleUrlOf = ({
  origin,
  pathname,
}: Pick<Location, "origin" | "pathname">): string =>
  `${origin}${pathname
    .replace(/\/(index\.html)?$/, "")
    .replace(
      /[\uD800-\uDBFF][\uDC00-\uDFFF]|%(?![0-9A-Fa-f]{2})|[^A-Za-z0-9/._%-]/g,
      percentEscapesOf,
    )}`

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
// command rather than silently switching to the default workspace.
export const restartCommandOf = (
  consoleUrl: string,
  preset: ChatAgent | null,
  workspace: string | null,
  channel: CommandChannel = "npx",
): string | null => {
  if (
    !preset ||
    typeof workspace !== "string" ||
    !/^(?:\/[a-zA-Z0-9/._ ()-]*|[a-zA-Z]:[\\/][a-zA-Z0-9/\\._ ()-]+)$/.test(
      workspace,
    ) ||
    workspace.endsWith("\\")
  )
    return null
  return `${connectCommandOf(consoleUrl, channel, preset.id)} --workspace "${workspace}"`
}
