import { useCallback, useEffect, useRef, useState } from "react"
import type { Permissions } from "../../utils/tools/permissions"
import type { MCPBridgeClient } from "../../utils/mcp/MCPBridgeClient"
import type { HelloAckMessage } from "../../utils/mcp/types"
import { normalizeAgentInfo } from "../../utils/mcp/pairValidation"
import { createNotebookFreshness } from "../../utils/notebooks/notebookFreshness"
import {
  LocalAgentChannel,
  type HistoryPermission,
  registerLocalAgentChannel,
  unregisterLocalAgentChannel,
} from "../../utils/localAgent/localAgentChannel"
import { localAgentPreferencesOf } from "../../utils/localAgent/localAgentSettings"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"
import type { AiAssistantSettings } from "../LocalStorageProvider/types"

type LocalAgentConnectionOptions = {
  aiAssistantSettings: AiAssistantSettings
  getPermissions: () => Permissions
  hasSavedHistory: (
    conversationId: string,
    permission: HistoryPermission,
  ) => boolean
}

type LocalAgentAttachment = {
  acceptHelloAck: (ack: HelloAckMessage) => void
  clear: () => void
  detach: () => void
}

// Owns the local agent channel of the paired bridge: it exists while the
// provider accepts the agent the bridge announces, and it keeps the bridge in
// sync with the user's agent preferences.
export const useLocalAgentConnection = ({
  aiAssistantSettings,
  getPermissions,
  hasSavedHistory,
}: LocalAgentConnectionOptions) => {
  const [channel, setChannel] = useState<LocalAgentChannel | null>(null)
  // Each agent conversation reads and edits notebooks on its own, so each
  // gets its own freshness baseline, which another writer's edit voids.
  const freshnessByConversation = useRef(
    new Map<string, ReturnType<typeof createNotebookFreshness>>(),
  )

  const freshnessFor = useCallback((conversationId: string) => {
    const existing = freshnessByConversation.current.get(conversationId)
    if (existing) return existing
    const created = createNotebookFreshness(undefined, conversationId)
    freshnessByConversation.current.set(conversationId, created)
    return created
  }, [])

  // Resetting before deleting invalidates any in-flight deferUntilSent read
  // from the dead session, while removing the map entry gives the replacement
  // session a fresh baseline (resetAt = 0) so the retried turn's own bound
  // notebook snapshot is still accepted.
  const resetFreshness = useCallback((conversationId?: string) => {
    if (conversationId !== undefined) {
      freshnessByConversation.current.get(conversationId)?.reset()
      freshnessByConversation.current.delete(conversationId)
      return
    }
    for (const freshness of freshnessByConversation.current.values()) {
      freshness.reset()
    }
    freshnessByConversation.current.clear()
  }, [])

  const attachClient = useCallback(
    (client: MCPBridgeClient): LocalAgentAttachment => {
      let current: LocalAgentChannel | null = null
      let left: {
        agentId: string
        cwd: string
        turns: Map<string, string>
      } | null = null
      client.setAgentResume(() => current?.resumeState())

      const release = () => {
        resetFreshness()
        if (!current) return
        left = {
          agentId: current.info.id,
          cwd: current.info.cwd,
          turns: current.unfinishedTurns(),
        }
        unregisterLocalAgentChannel(current)
        current.dispose()
        current = null
        setChannel(null)
      }

      // A reconnect to the same bridge keeps the channel and its running
      // turns only when both the agent id and workspace match.
      const acceptHelloAck = (ack: HelloAckMessage) => {
        const agent = normalizeAgentInfo(ack.agent)
        if (
          current &&
          agent &&
          current.info.id === agent.id &&
          current.info.cwd === agent.cwd &&
          ack.resumed !== false
        ) {
          current.resume()
          return
        }
        release()
        if (!agent) return
        current = new LocalAgentChannel(client, {
          info: agent,
          canRead: () => getPermissions().read,
          canAccessSchema: () => getPermissions().grantSchemaAccess,
          hasSavedHistory,
          onNotebookRead: (
            conversationId,
            { bufferId, readSeq, generation },
          ) => {
            // A tool can deliver a newer revision before the first turn update.
            const freshness = freshnessFor(conversationId)
            const previous = freshness.getReadSeq(bufferId)
            if (previous === undefined || previous < readSeq) {
              freshness.recordRead(bufferId, readSeq, generation)
            }
          },
          onSessionReset: resetFreshness,
        })
        if (
          ack.resumed !== false &&
          left?.agentId === agent.id &&
          left.cwd === agent.cwd
        ) {
          current.stopTurnsLeftBy(left.turns)
        }
        left = null
        registerLocalAgentChannel(current)
        setChannel(current)
        void trackEvent(ConsoleEvent.LOCAL_AGENT_CONNECTED, {
          agent: agent.id,
        })
      }

      const offStatus = client.on("status", (status) => {
        if (status === "disconnected") release()
      })
      // An explicit Disconnect stops the agent's unfinished turns at once.
      // A lost connection keeps them for the bridge's reconnect grace.
      const offClosing = client.on("closing", (reason) => {
        if (reason === "user_disconnect") current?.cancelUnfinishedTurns()
      })

      const detach = () => {
        offStatus()
        offClosing()
        release()
      }

      return { acceptHelloAck, clear: release, detach }
    },
    [freshnessFor, resetFreshness, getPermissions, hasSavedHistory],
  )

  const agentId = channel?.info.id
  const { model, effort } = localAgentPreferencesOf(
    aiAssistantSettings,
    agentId,
  )

  useEffect(() => {
    channel?.sendPreferences({ model, effort })
  }, [channel, model, effort])

  return { channel, attachClient, freshnessFor }
}
