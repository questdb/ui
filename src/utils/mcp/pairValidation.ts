// Loopback-only WS guards against reflected CSRF via attacker-controlled
// ws:// deep links. Token floor matches the bridge's token-mint length.

import type { AgentInfo } from "../localAgent/protocol"

export const LOCALHOST_WS_RE =
  /^ws:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+(\?.*)?$/

export const TOKEN_RE = /^[a-zA-Z0-9_-]{20,}$/

// Clean and cut instead of rejecting the agent: rejecting it would hide
// the warning that it runs commands. The folder limit is Linux's PATH_MAX.
// Restart commands separately validate the path and reject replacements
// and ellipses. Do not trim a path: that could name a different directory.
const MAX_AGENT_LABEL_LENGTH = 128
const MAX_AGENT_CWD_LENGTH = 4096
export const DEFAULT_AGENT_LABEL = "Agent"
// Control and bidirectional-override characters could hide or reorder the
// text the dialog shows.
export const UNSAFE_DISPLAY_RE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

const toDisplayText = (
  value: string,
  maxLength: number,
  trim = false,
): string => {
  const cleaned = value.replace(UNSAFE_DISPLAY_RE, "\uFFFD")
  const characters = Array.from(trim ? cleaned.trim() : cleaned)
  return characters.length > maxLength
    ? `${characters.slice(0, maxLength - 1).join("")}…`
    : characters.join("")
}

export const agentLabelForDisplay = (label: string): string =>
  toDisplayText(label, MAX_AGENT_LABEL_LENGTH, true) || DEFAULT_AGENT_LABEL

export const agentCwdForDisplay = (cwd: string): string =>
  toDisplayText(cwd, MAX_AGENT_CWD_LENGTH)

export const normalizeAgentInfo = (raw: unknown): AgentInfo | undefined => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined
  }
  const { id, label, cwd, isDefaultWorkspace } = raw as Record<string, unknown>
  if (
    typeof id !== "string" ||
    id.trim() === "" ||
    typeof label !== "string" ||
    typeof cwd !== "string"
  ) {
    return undefined
  }
  return {
    id,
    label: agentLabelForDisplay(label),
    cwd: agentCwdForDisplay(cwd),
    ...(isDefaultWorkspace === true && { isDefaultWorkspace: true }),
  }
}
