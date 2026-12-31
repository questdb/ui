// sessionStorage (not localStorage) for the pair: credentials must NOT
// survive tab close or browser sync. Permissions (booleans, not creds)
// live in localStorage under "mcp:permissions".

import type { AgentInfo } from "../localAgent/protocol"
import {
  agentCwdForDisplay,
  agentLabelForDisplay,
  normalizeAgentInfo,
} from "./pairValidation"
import {
  DEFAULT_GRANTED,
  normalizePermissions,
  type Permissions,
} from "../tools/permissions"

const KEY = "mcpBridgePendingPair"
const PERMISSIONS_KEY = "mcp:permissions"

export type PendingPairAgent = {
  // A link can announce a name and workspace. Only hello confirms the launcher.
  id?: string
  label: string
  cwd: string
  // True when connect chose the default workspace because --workspace was omitted.
  isDefaultWorkspace?: boolean
  // True when a deep link omitted mcp-agent (falling back to the generic label).
  labelOmitted?: true
}

export type StoredPendingPair = {
  url: string
  token: string
  receivedAt: number
  // Set when the bridge runs a local agent (agent mode).
  agent?: PendingPairAgent
  // MCP mode: the coding agent's MCP client name from the link or hello.
  mcpClient?: string
  // `true` once helloAck arrives after a user-confirmed connect.
  // Pre-consent records get re-prompted; consented records auto-restore.
  consented?: boolean
}

const normalizeStoredAgent = (raw: unknown): PendingPairAgent | undefined => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined
  }
  const { id, label, cwd, isDefaultWorkspace, labelOmitted } = raw as Record<
    string,
    unknown
  >
  if (
    (id !== undefined && (typeof id !== "string" || id.trim() === "")) ||
    typeof label !== "string" ||
    typeof cwd !== "string"
  ) {
    return undefined
  }
  return {
    ...(id !== undefined && { id }),
    label: agentLabelForDisplay(label),
    cwd: agentCwdForDisplay(cwd),
    ...(isDefaultWorkspace === true && { isDefaultWorkspace: true }),
    ...(labelOmitted === true && { labelOmitted: true }),
  }
}

const safeParsePair = (raw: string | null): StoredPendingPair | null => {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).url === "string" &&
      typeof (parsed as Record<string, unknown>).token === "string"
    ) {
      const record = parsed as StoredPendingPair
      if (record.agent === undefined) return record
      const agent = normalizeStoredAgent(record.agent)
      const { agent: _rawAgent, ...rest } = record
      return agent ? { ...rest, agent } : rest
    }
  } catch {
    // Stale / corrupt — fall through to null.
  }
  return null
}

export const readPendingPair = (): StoredPendingPair | null => {
  if (typeof sessionStorage === "undefined") return null
  return safeParsePair(sessionStorage.getItem(KEY))
}

export const writePendingPair = (pair: StoredPendingPair): void => {
  if (typeof sessionStorage === "undefined") return
  sessionStorage.setItem(KEY, JSON.stringify(pair))
}

export const clearPendingPair = (): void => {
  if (typeof sessionStorage === "undefined") return
  sessionStorage.removeItem(KEY)
}

// Keep the same identity in memory and in this tab, including on a new hello
// after reconnect. A late reply must not promote a replacement pairing.
export const markPendingPairConsented = ({
  url,
  token,
  agent,
  mcpClient,
}: {
  url: string
  token: string
  agent?: AgentInfo
  mcpClient?: string
}): PendingPairAgent | undefined => {
  const normalizedAgent = normalizeAgentInfo(agent)
  const pair = readPendingPair()
  if (!pair) return normalizedAgent
  if (pair.url !== url || pair.token !== token) return undefined
  writePendingPair({
    ...pair,
    consented: true,
    agent: normalizedAgent,
    mcpClient,
  })
  return normalizedAgent
}

// Migration cleanup: very early versions wrote pair creds to localStorage.
export const clearLegacyLocalStorage = (): void => {
  if (typeof localStorage === "undefined") return
  localStorage.removeItem("mcpBridge")
}

// No clearPermissions on purpose — disconnect is not a reason to
// forget the user's policy preference.
const safeParsePermissions = (raw: string | null): Permissions | null => {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof (parsed as Record<string, unknown>).grantSchemaAccess ===
        "boolean" &&
      typeof (parsed as Record<string, unknown>).read === "boolean" &&
      typeof (parsed as Record<string, unknown>).write === "boolean"
    ) {
      // Re-apply the cascade in case the stored value was hand-edited.
      return normalizePermissions(parsed as Permissions)
    }
  } catch {
    // Stale / corrupt — fall through to null.
  }
  return null
}

export const readPermissions = (): Permissions => {
  if (typeof localStorage === "undefined") return DEFAULT_GRANTED
  return (
    safeParsePermissions(localStorage.getItem(PERMISSIONS_KEY)) ??
    DEFAULT_GRANTED
  )
}

export const writePermissions = (perms: Permissions): void => {
  if (typeof localStorage === "undefined") return
  localStorage.setItem(PERMISSIONS_KEY, JSON.stringify(perms))
}
