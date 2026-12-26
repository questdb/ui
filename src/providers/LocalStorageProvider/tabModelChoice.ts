import { getAllEnabledModels } from "../../utils/ai/settings"
import { LOCAL_AGENT_MODEL } from "../../utils/localAgent/localAgentModel"
import {
  selectedApiModelOf,
  withLocalAgentSelected,
} from "../../utils/localAgent/localAgentSettings"
import { StoreKey } from "../../utils/localStorage/types"
import type { AiAssistantSettings } from "./types"

// What this tab talks to. All tabs share one AiAssistantSettings, whose
// selected model is only where a new tab starts. The choice sits in
// sessionStorage, as the tab's pairing with its agent does.
export type TabModelChoice = {
  usesAgent: boolean
  // The API model in use when the user last chose in this tab. It answers, or
  // stands in while the agent is offline. Without one, the shared model does.
  apiModel?: string
}

const parseTabModelChoice = (raw: string | null): TabModelChoice | null => {
  if (!raw) return null
  try {
    const { usesAgent, apiModel } = JSON.parse(raw) as Record<string, unknown>
    if (typeof usesAgent !== "boolean") return null
    return typeof apiModel === "string"
      ? { usesAgent, apiModel }
      : { usesAgent }
  } catch {
    return null
  }
}

export const writeTabModelChoice = (choice: TabModelChoice): void => {
  if (typeof sessionStorage === "undefined") return
  sessionStorage.setItem(StoreKey.AI_TAB_MODEL_CHOICE, JSON.stringify(choice))
}

// A new tab starts where the shared settings point, and stays there when
// another tab changes them later.
export const readTabModelChoice = (
  shared: AiAssistantSettings,
): TabModelChoice => {
  const stored =
    typeof sessionStorage === "undefined"
      ? null
      : parseTabModelChoice(
          sessionStorage.getItem(StoreKey.AI_TAB_MODEL_CHOICE),
        )
  if (stored) return stored
  const choice = { usesAgent: shared.selectedModel === LOCAL_AGENT_MODEL }
  writeTabModelChoice(choice)
  return choice
}

export const settingsInTab = (
  shared: AiAssistantSettings,
  { usesAgent, apiModel }: TabModelChoice,
): AiAssistantSettings => {
  const onApiModel = {
    ...shared,
    selectedModel:
      apiModel !== undefined && getAllEnabledModels(shared).includes(apiModel)
        ? apiModel
        : selectedApiModelOf(shared),
  }
  return usesAgent ? withLocalAgentSelected(onApiModel) : onApiModel
}
