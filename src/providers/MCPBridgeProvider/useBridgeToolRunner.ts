import { useCallback, useContext, useMemo } from "react"
import { useSelector } from "react-redux"
import { selectors } from "../../store"
import { QuestContext } from "../QuestProvider"
import { createModelToolsClient } from "../../utils/ai/aiAssistant"
import { useEditor } from "../EditorProvider"
import { useAIConversationActions } from "../AIConversationProvider"
import type { MetaToolContext } from "../../utils/mcp/metaResolvers"
import {
  buildWorkspaceInfo,
  type WorkspaceInfo,
} from "../../utils/ai/workspaceInfo"
import type {
  ConversationId,
  UserActionDigest,
} from "../AIConversationProvider/types"

export const useBridgeToolRunner = (
  getDigest: () => UserActionDigest | null,
) => {
  const { quest } = useContext(QuestContext)
  const tables = useSelector(selectors.query.getTables)
  const { buffers, getActiveBuffer } = useEditor()
  const { bindConversationToNotebook } = useAIConversationActions()

  // A chat agent's call names its chat, and a notebook it creates binds that
  // chat, as an API model's does. An MCP mode call names no chat.
  const modelToolsClientFor = useCallback(
    (conversationId: ConversationId | undefined) =>
      createModelToolsClient(quest, tables, {
        conversationId,
        bindNotebook: bindConversationToNotebook,
      }),
    [quest, tables, bindConversationToNotebook],
  )

  // Built when a tool asks, with the tab the latest switch left on screen: an
  // earlier tool call, or this call's own activate_tab, may have switched tabs
  // before React renders the switch into activeBuffer.
  const getWorkspace = useCallback(
    (): WorkspaceInfo | null =>
      buildWorkspaceInfo(buffers, getActiveBuffer()) ?? null,
    [buffers, getActiveBuffer],
  )

  const metaToolContext: MetaToolContext = useMemo(
    () => ({
      // The notebook on screen, as <workspace> describes it.
      getActiveBufferId: () => {
        const active = getWorkspace()?.active
        return active?.kind === "notebook" ? active.buffer_id : null
      },
      getWorkspace,
      getDigest,
    }),
    [getWorkspace, getDigest],
  )

  return { modelToolsClientFor, metaToolContext }
}
