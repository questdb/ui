import React from "react"
import { ChatsCircleIcon, PlugsIcon } from "@phosphor-icons/react"
import { AnthropicIcon } from "../../../../components/SetupAIAssistant/AnthropicIcon"
import { OpenAIIcon } from "../../../../components/SetupAIAssistant/OpenAIIcon"

import { AgentLogo } from "../../../../components/AgentLogo"
import type { ChatAgent } from "../../../../utils/localAgent/chatAgents"

export const ModelIcon = ({
  provider,
  agent,
}: {
  provider: string | null | undefined
  agent: ChatAgent | null
}) => {
  switch (provider) {
    case null:
      return agent ? (
        <AgentLogo id={agent.id} size={14} />
      ) : (
        <ChatsCircleIcon size={16} />
      )
    case undefined:
      return <ChatsCircleIcon size={16} />
    case "anthropic":
      return <AnthropicIcon width="16" height="16" color="currentColor" />
    case "openai":
      return <OpenAIIcon width="16" height="16" color="currentColor" />
    default:
      return <PlugsIcon size={16} />
  }
}
