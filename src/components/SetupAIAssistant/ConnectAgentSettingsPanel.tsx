import React, { useEffect, useState } from "react"
import styled from "styled-components"
import {
  AgentRestartInstructions,
  RetryAgentButton,
} from "../../scenes/Footer/MCPBridgeStatus/ChatAgentPopover"
import { AgentUpgradeNotice } from "../../scenes/Footer/MCPBridgeStatus/AgentUpgradeNotice"
import { BridgeUpgradeNotice } from "../../scenes/Footer/MCPBridgeStatus/BridgeUpgradeNotice"
import { StatusRow } from "../../scenes/Footer/MCPBridgeStatus/popoverParts"
import {
  backToAgentLabel,
  type AgentStatus,
} from "../../scenes/Footer/MCPBridgeStatus/agentStatus"
import { CopyableCommand } from "../../scenes/Footer/MCPBridgeStatus/CopyableCommand"
import {
  connectCommandOf,
  consoleUrlOf,
  type CommandChannel,
} from "../ConnectCodingAgent/connectCommand"
import { AGENT_VALUE } from "../ConnectCodingAgent/copy"
import { CommandChannelSwitch } from "../ConnectCodingAgent/parts"
import { TextButton } from "../TextButton"
import { useMCPBridge } from "../../providers/MCPBridgeProvider"
import type { PendingPairAgent } from "../../utils/mcp/mcpBridgeStorage"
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

const UpgradeStatusRow = styled(StatusRow)`
  border-radius: 0.6rem;
`

const SwitchAgentButton = styled(TextButton)`
  align-self: flex-start;
  font-size: 1.3rem;
  margin-left: -0.4rem;
`

const ChannelNote = styled.span`
  font-size: 1.2rem;
  color: ${({ theme }) => theme.color.contentSecondary};
`

const trackCopy = () =>
  void trackEvent(ConsoleEvent.LOCAL_AGENT_COMMAND_COPY, { source: "settings" })

type ConnectAgentSettingsPanelProps = {
  pairedAgent: PendingPairAgent | null
  agentStatus: AgentStatus
  onBeforeRetry?: () => void
}

export const ConnectAgentSettingsPanel = ({
  pairedAgent,
  agentStatus,
  onBeforeRetry,
}: ConnectAgentSettingsPanelProps) => {
  const { mcpClient, versionMismatch } = useMCPBridge()
  const [connectAnother, setConnectAnother] = useState(false)
  const [channel, setChannel] = useState<CommandChannel>("npx")
  const { label, description, chatLede, chatAction, inAnotherTab } = agentStatus

  useEffect(() => {
    setConnectAnother(false)
  }, [pairedAgent?.id, pairedAgent?.cwd, label])

  if (!pairedAgent && versionMismatch === "major" && !connectAnother) {
    return (
      <Panel data-hook="ai-settings-connect-agent">
        <Intro>
          <Title>{label}</Title>
          <Lede>{description}</Lede>
        </Intro>
        <UpgradeStatusRow
          $tone="danger"
          data-hook="ai-settings-version-mismatch"
          role="alert"
        >
          <BridgeUpgradeNotice severity="major" client={mcpClient} />
        </UpgradeStatusRow>
        <SwitchAgentButton
          type="button"
          onClick={() => setConnectAnother(true)}
          data-hook="ai-settings-connect-different-agent"
        >
          Use an agent in the AI Assistant
        </SwitchAgentButton>
      </Panel>
    )
  }

  if (chatAction !== "connect" && !connectAnother) {
    return (
      <Panel data-hook="ai-settings-connect-agent">
        <Intro>
          <Title>{label}</Title>
          <Lede>{chatLede}</Lede>
        </Intro>
        {chatAction !== null && pairedAgent && (
          <>
            {versionMismatch === "major" ? (
              <UpgradeStatusRow
                $tone="danger"
                data-hook="ai-settings-version-mismatch"
                role="alert"
              >
                <AgentUpgradeNotice
                  severity="major"
                  agentId={pairedAgent.id ?? null}
                  workspace={pairedAgent.cwd}
                  isDefaultWorkspace={Boolean(pairedAgent.isDefaultWorkspace)}
                />
              </UpgradeStatusRow>
            ) : chatAction === "retry" ? (
              <RetryAgentButton onBeforeRetry={onBeforeRetry} />
            ) : (
              <Field>
                <AgentRestartInstructions
                  agentInfo={pairedAgent}
                  onCopy={trackCopy}
                  labelAs={FieldLabel}
                />
              </Field>
            )}
            <SwitchAgentButton
              type="button"
              onClick={() => setConnectAnother(true)}
              data-hook="ai-settings-connect-different-agent"
            >
              Connect a different agent
            </SwitchAgentButton>
          </>
        )}
      </Panel>
    )
  }

  // For new setups, suggest the coding agent working from the terminal.
  const command = connectCommandOf(
    consoleUrlOf(window.location),
    channel,
    mcpClient?.chatAgent?.id ?? null,
  )

  return (
    <Panel data-hook="ai-settings-connect-agent">
      <Intro>
        <Title>Use your agent in the AI Assistant</Title>
        <Lede>{connectAnother ? AGENT_VALUE : chatLede}</Lede>
      </Intro>
      <Field>
        <FieldLabel>
          Start {mcpClient?.chatAgent?.label ?? "your agent"}
        </FieldLabel>
        <CopyableCommand key={channel} command={command} onCopy={trackCopy} />
        <ChannelNote>
          {channel === "npx"
            ? "Using the standalone file?"
            : "Run this from the folder containing the .mjs file."}{" "}
          <CommandChannelSwitch channel={channel} onChange={setChannel} />
        </ChannelNote>
      </Field>
      {(pairedAgent || versionMismatch === "major") && (
        <SwitchAgentButton
          type="button"
          onClick={() => setConnectAnother(false)}
          data-hook="ai-settings-restart-agent"
        >
          {pairedAgent
            ? backToAgentLabel(pairedAgent.label, inAnotherTab)
            : "Back to update notice"}
        </SwitchAgentButton>
      )}
    </Panel>
  )
}
