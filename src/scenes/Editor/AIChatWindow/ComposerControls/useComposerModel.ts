import { useMemo } from "react"
import { useLocalStorage } from "../../../../providers/LocalStorageProvider"
import { useAIStatus } from "../../../../providers/AIStatusProvider"
import {
  useActiveConversationMessages,
  useAIConversation,
} from "../../../../providers/AIConversationProvider"
import { getAllEnabledModels, providerForModel } from "../../../../utils/ai"
import { trackEvent } from "../../../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../../modules/ConsoleEventTracker/events"
import {
  useLocalAgent,
  useLocalAgentChannel,
} from "../../../../utils/localAgent/LocalAgentContext"
import {
  agentConfigFor,
  LOCAL_AGENT_MODEL,
} from "../../../../utils/localAgent/localAgentModel"
import {
  localAgentPreferencesOf,
  withLocalAgentPreferences,
  withLocalAgentSelected,
} from "../../../../utils/localAgent/localAgentSettings"
import {
  buildModelGroups,
  effortControlFor,
  findOption,
  modelOptionLabel,
  selectedAgentConfigFor,
  selectedOptionKey,
  type ModelSelection,
} from "./modelOptions"

// The model and effort the chat composer shows, and how picking one is saved:
// API models write the selected model and the provider's reasoning effort,
// an agent model selects the local agent and stores the agent's preferences.
// The picked model is this tab's, and where a new tab starts.
export const useComposerModel = () => {
  const { aiAssistantSettings, updateAiAssistantSettings } = useLocalStorage()
  const { models: enabledModels, currentModel } = useAIStatus()
  const agent = useLocalAgent()
  const channel = useLocalAgentChannel()
  const { activeConversationId } = useAIConversation().chatWindowState
  const messages = useActiveConversationMessages()
  const agentPreferences = localAgentPreferencesOf(
    aiAssistantSettings,
    agent?.info.id,
  )

  const agentConfig =
    channel && activeConversationId
      ? agentConfigFor(channel, activeConversationId, messages)
      : undefined

  const groups = useMemo(
    () =>
      buildModelGroups(aiAssistantSettings, enabledModels, agent, agentConfig),
    [aiAssistantSettings, enabledModels, agent, agentConfig],
  )
  const selectedKey = selectedOptionKey(
    currentModel,
    agent,
    agentPreferences,
    agentConfig,
  )
  const selected = findOption(groups, selectedKey)
  const effort = effortControlFor(
    currentModel,
    aiAssistantSettings,
    agent,
    agentPreferences,
    agentConfig,
  )

  const selectedLabel = selected?.option && modelOptionLabel(selected.option)
  const agentModelSelected =
    selected?.option?.selection.kind === "agent" &&
    selected.option.selection.model !== null
  const triggerLabel = !selected
    ? "Select model"
    : agentModelSelected
      ? `${selectedLabel} · ${selected.group.label}`
      : selected.group.provider === null
        ? selected.group.label
        : (selectedLabel ?? selected.group.label)

  const selectModel = (selection: ModelSelection) => {
    void trackEvent(ConsoleEvent.AI_MODEL_CHANGE)
    updateAiAssistantSettings(
      (settings) => {
        if (selection.kind === "api") {
          if (!getAllEnabledModels(settings).includes(selection.model))
            return settings
          return { ...settings, selectedModel: selection.model }
        }
        return withLocalAgentPreferences(
          withLocalAgentSelected(settings),
          selection.agentId,
          selection.model === null ? {} : { model: selection.model },
        )
      },
      { isTabChoice: true },
    )
  }

  const selectEffort = (value: string) => {
    if (!currentModel) return
    updateAiAssistantSettings((settings) => {
      if (currentModel === LOCAL_AGENT_MODEL && agent) {
        return withLocalAgentPreferences(settings, agent.info.id, {
          effort: value,
        })
      }
      const provider = providerForModel(currentModel, settings)
      if (!provider) return settings
      const providerSettings = settings.providers[provider]
      if (!providerSettings) return settings
      return {
        ...settings,
        providers: {
          ...settings.providers,
          [provider]: {
            ...providerSettings,
            reasoningEffort: value === "high" ? "high" : "default",
          },
        },
      }
    })
  }

  return {
    usesAgent: currentModel === LOCAL_AGENT_MODEL && agent !== null,
    groups,
    selectedKey,
    triggerLabel,
    triggerProvider: selected?.group.provider,
    effort,
    agent,
    agentConfig: selectedAgentConfigFor(
      agent,
      agentPreferences,
      agentConfig ?? agent?.config ?? null,
    ),
    selectModel,
    selectEffort,
    restartAgent: () => channel?.restart(),
  }
}
