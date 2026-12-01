import { useCallback, useContext, useMemo } from "react"
import { useSelector } from "react-redux"
import { selectors } from "../../store"
import { QuestContext } from "../QuestProvider"
import { createModelToolsClient } from "../../utils/ai/aiAssistant"
import { useEditor } from "../EditorProvider"
import type { MetaToolContext } from "../../utils/mcp/metaResolvers"
import {
  buildWorkspaceInfo,
  type WorkspaceInfo,
} from "../../utils/ai/workspaceInfo"
import type { UserActionDigest } from "../AIConversationProvider/types"

export const useBridgeToolRunner = (
  getDigest: () => UserActionDigest | null,
  consumeDigest: () => UserActionDigest | null,
) => {
  const { quest } = useContext(QuestContext)
  const tables = useSelector(selectors.query.getTables)
  const { buffers, getActiveBuffer } = useEditor()

  const modelToolsClient = useMemo(
    () => createModelToolsClient(quest, tables),
    [quest, tables],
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
      consumeDigest,
    }),
    [getWorkspace, getDigest, consumeDigest],
  )

  return { modelToolsClient, metaToolContext }
}
