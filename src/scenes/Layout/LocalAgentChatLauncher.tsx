import { useEffect } from "react"
import { useLocalStorage } from "../../providers/LocalStorageProvider"
import { useAIConversationActions } from "../../providers/AIConversationProvider"
import { onLocalAgentPairedViaLink } from "../../utils/localAgent/localAgentPairing"
import { withLocalAgentSelected } from "../../utils/localAgent/localAgentSettings"

export const LocalAgentChatLauncher = () => {
  const { updateAiAssistantSettings } = useLocalStorage()
  const { openOrCreateBlankChatWindow } = useAIConversationActions()

  useEffect(
    () =>
      onLocalAgentPairedViaLink(() => {
        updateAiAssistantSettings(withLocalAgentSelected, {
          isTabChoice: true,
        })
        void openOrCreateBlankChatWindow()
      }),
    [updateAiAssistantSettings, openOrCreateBlankChatWindow],
  )

  return null
}
