import { readPendingPair, writePendingPair } from "./mcpBridgeStorage"
import {
  agentCwdForDisplay,
  agentLabelForDisplay,
  LOCALHOST_WS_RE,
  TOKEN_RE,
} from "./pairValidation"

// Moves deep-link pair params to sessionStorage so they survive the OIDC
// redirect (which strips the URL), then scrubs the URL so reloads don't
// re-trigger pairing.

// The MCP server sends at most 64 characters; cut anything longer.
const MAX_MCP_CLIENT_NAME = 64

const PAIRING_QUERY_PARAMS = [
  "mcp-pair",
  "mcp-ws",
  "mcp-token",
  "mcp-agent",
  "mcp-agent-cwd",
  "mcp-client",
] as const

export type PendingPairOutcome =
  | { kind: "consumed" }
  | { kind: "no_params" }
  | {
      kind: "rejected"
      reason: "invalid_ws" | "invalid_token" | "missing_field"
    }

const scrubPairingParams = (
  params: URLSearchParams,
  loc: { pathname: string; hash: string },
  history: {
    replaceState: (s: unknown, t: string, url: string) => void
  },
): void => {
  for (const key of PAIRING_QUERY_PARAMS) {
    params.delete(key)
  }
  const remaining = params.toString()
  const cleanUrl =
    loc.pathname + (remaining ? `?${remaining}` : "") + (loc.hash || "")
  try {
    history.replaceState(null, "", cleanUrl)
  } catch {
    // Some embeddings restrict history.
  }
}

// By the time the console mounts, the pairing link may already have been
// consumed, including across a sign-in redirect.
export const hasPendingPair = (): boolean =>
  readPendingPair() !== null ||
  (typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).get("mcp-pair") === "1")

export const consumePendingPairFromUrl = (
  loc: { search: string; pathname: string; hash: string } = window.location,
  history: {
    replaceState: (s: unknown, t: string, url: string) => void
  } = window.history,
): PendingPairOutcome => {
  const params = new URLSearchParams(loc.search)
  if (params.get("mcp-pair") !== "1") return { kind: "no_params" }

  try {
    const url = params.get("mcp-ws")
    const token = params.get("mcp-token")

    if (!url || !token) {
      return { kind: "rejected", reason: "missing_field" }
    }
    if (!LOCALHOST_WS_RE.test(url)) {
      return { kind: "rejected", reason: "invalid_ws" }
    }
    if (!TOKEN_RE.test(token)) {
      return { kind: "rejected", reason: "invalid_token" }
    }

    const agentLabel = params.get("mcp-agent")
    const agentCwd = params.get("mcp-agent-cwd")
    // Either parameter marks an agent bridge, so the dialog always warns that
    // the agent runs commands, even when a value has to be cleaned or cut.
    const agent =
      agentLabel !== null || agentCwd !== null
        ? {
            label: agentLabelForDisplay(agentLabel ?? ""),
            cwd: agentCwdForDisplay(agentCwd ?? ""),
            ...((agentLabel === null || agentLabel.trim() === "") && {
              labelOmitted: true as const,
            }),
          }
        : undefined

    // MCP mode names its coding agent separately; `mcp-agent` means chat mode.
    const mcpClient = agent
      ? undefined
      : params.get("mcp-client")?.trim().slice(0, MAX_MCP_CLIENT_NAME) ||
        undefined

    writePendingPair({ url, token, receivedAt: Date.now(), agent, mcpClient })
    return { kind: "consumed" }
  } finally {
    // Scrub pairing params on both consumed and rejected links so tokens and
    // local workspace paths do not remain in the address bar or telemetry.
    scrubPairingParams(params, loc, history)
  }
}
