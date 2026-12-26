import React, { useEffect, useState } from "react"
import styled from "styled-components"
import {
  AgentRestartInstructions,
  RetryAgentButton,
} from "../../scenes/Footer/MCPBridgeStatus/ChatAgentPopover"
import type { AgentStatus } from "../../scenes/Footer/MCPBridgeStatus/agentStatus"
import { CopyableCommand } from "../../scenes/Footer/MCPBridgeStatus/CopyableCommand"
import {
  connectCommandOf,
  consoleUrlOf,
} from "../ConnectCodingAgent/connectCommand"
import { AGENT_VALUE } from "../ConnectCodingAgent/copy"
import { TextButton } from "../TextButton"
import { useMCPBridge } from "../../providers/MCPBridgeProvider"
import type { PendingPairAgent } from "../../utils/mcp/mcpBridgeStorage"
import { chatAgentNames } from "../../utils/localAgent/chatAgents"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"

const Panel = styled.div`
  display: flex;
  flex-direction: column;
  gap: 2.4rem;
  width: 100%;
  min-width: 0;
`

const Intro = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.8rem;
`

const Title = styled.h3`
  margin: 0;
  font-size: 1.6rem;
  font-weight: 600;
  color: ${({ theme }) => theme.color.contentPrimary};
`

const Lede = styled.p`
  margin: 0;
  font-size: 1.3rem;
  line-height: 1.5;
  color: ${({ theme }) => theme.color.contentSecondary};
`

const Field = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  min-width: 0;
  font-size: 1.3rem;
  line-height: 1.5;
  color: ${({ theme }) => theme.color.contentSecondary};
`

const FieldLabel = styled.span`
  font-size: 1.1rem;
  font-weight: 600;
  text-transform: uppercase;
  color: ${({ theme }) => theme.color.contentSecondary};
`

const SwitchAgentButton = styled(TextButton)`
  align-self: flex-start;
  font-size: 1.3rem;
  margin-left: -0.4rem;
`

const trackCopy = () =>
  void trackEvent(ConsoleEvent.LOCAL_AGENT_COMMAND_COPY, { source: "settings" })

type ConnectAgentSettingsPanelProps = {
  pairedAgent: PendingPairAgent | null
  agentStatus: AgentStatus
}

export const ConnectAgentSettingsPanel = ({
  pairedAgent,
  agentStatus,
}: ConnectAgentSettingsPanelProps) => {
  const { mcpClient } = useMCPBridge()
  const [connectAnother, setConnectAnother] = useState(false)
  const { label, chatLede, inAnotherTab } = agentStatus
  const isOffline = agentStatus.tone === "error"

  useEffect(() => {
    setConnectAnother(false)
  }, [pairedAgent?.id, pairedAgent?.cwd, label])

  if (inAnotherTab || (pairedAgent && !connectAnother)) {
    return (
      <Panel data-hook="ai-settings-connect-agent">
        <Intro>
          <Title>{label}</Title>
          <Lede>{chatLede}</Lede>
        </Intro>
        {inAnotherTab ? (
          <RetryAgentButton />
        ) : (
          pairedAgent &&
          isOffline && (
            <>
              <Field>
                <AgentRestartInstructions
                  agentInfo={pairedAgent}
                  onCopy={trackCopy}
                  labelAs={FieldLabel}
                />
              </Field>
              <SwitchAgentButton
                type="button"
                onClick={() => setConnectAnother(true)}
                data-hook="ai-settings-connect-different-agent"
              >
                Connect a different agent
              </SwitchAgentButton>
            </>
          )
        )}
      </Panel>
    )
  }

  // For new setups, suggest the coding agent working from the terminal.
  const command = connectCommandOf(
    consoleUrlOf(window.location),
    "npx",
    mcpClient?.chatAgent?.id ?? null,
  )

  return (
    <Panel data-hook="ai-settings-connect-agent">
      <Intro>
        <Title>Use your agent in the AI Assistant</Title>
        <Lede>{pairedAgent ? AGENT_VALUE : chatLede}</Lede>
      </Intro>
      <Field>
        <FieldLabel>
          Start {mcpClient?.chatAgent?.label ?? "your agent"}
        </FieldLabel>
        <CopyableCommand command={command} onCopy={trackCopy} />
      </Field>
      {pairedAgent && (
        <SwitchAgentButton
          type="button"
          onClick={() => setConnectAnother(false)}
          data-hook="ai-settings-restart-agent"
        >
          Start {chatAgentNames(pairedAgent.label).inline} again
        </SwitchAgentButton>
      )}
    </Panel>
  )
}
