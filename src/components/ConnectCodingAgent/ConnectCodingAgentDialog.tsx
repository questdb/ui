import React, { useState } from "react"
import styled from "styled-components"
import { ChatsCircleIcon } from "@phosphor-icons/react"
import { AlertDialog } from "../AlertDialog"
import { Overlay } from "../Overlay"
import { Button } from "../Button"
import {
  Actions,
  Body,
  Hero,
  IconBadge,
  Lede,
  StyledContent,
  Title,
} from "../../providers/MCPBridgeProvider/consentDialogParts"
import { CopyableCommand } from "../../scenes/Footer/MCPBridgeStatus/CopyableCommand"
import { DisclosureToggle } from "../../scenes/Footer/MCPBridgeStatus/popoverParts"
import { AgentRestartInstructions } from "../../scenes/Footer/MCPBridgeStatus/ChatAgentPopover"
import {
  connectCommandOf,
  consoleUrlOf,
  MCP_RELEASES_URL,
  type CommandChannel,
} from "./connectCommand"
import {
  chatAgentNames,
  chatAgentOf,
  type ChatAgent,
} from "../../utils/localAgent/chatAgents"
import { useMCPBridge } from "../../providers/MCPBridgeProvider"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"
import { AGENT_VALUE } from "./copy"
import { CommandChannelSwitch } from "./parts"

const Field = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  min-width: 0;
  font-size: 1.1rem;
`

const FieldLabel = styled.span`
  color: ${({ theme }) => theme.color.contentSecondary};
  text-transform: uppercase;
  font-weight: 600;
`

const Troubles = styled.ul`
  margin: 0;
  padding: 1.2rem 1.6rem 1.2rem 3.2rem;
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
  font-size: 1.2rem;
  line-height: 1.5;
  color: ${({ theme }) => theme.color.contentSecondary};
  background: ${({ theme }) => theme.color.surfaceInset};

  strong {
    color: ${({ theme }) => theme.color.contentPrimary};
    font-weight: 600;
  }

  a {
    color: ${({ theme }) => theme.color.contentAccent};
  }
`

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  // The agent to run, when the console knows the user's coding agent.
  chatAgent: ChatAgent | null
}

export const ConnectCodingAgentDialog = ({
  open,
  onOpenChange,
  chatAgent,
}: Props) => {
  const [channel, setChannel] = useState<CommandChannel>("npx")
  const [showTroubles, setShowTroubles] = useState(false)
  // A paired chat agent that went offline is started again with its agent
  // and workspace, as the footer and the settings do, whichever button
  // opened this dialog.
  const { pairedAgent, status } = useMCPBridge()
  const offlineAgent = status === "disconnected" ? pairedAgent : null
  const agentName = offlineAgent
    ? chatAgentNames(offlineAgent.label).inline
    : (chatAgent?.label ?? "your agent")
  // A known agent is named in the command; otherwise `connect` asks.
  const command = connectCommandOf(
    consoleUrlOf(window.location),
    channel,
    chatAgent?.id ?? null,
  )

  return (
    <AlertDialog.Root open={open} onOpenChange={onOpenChange}>
      <AlertDialog.Portal>
        <Overlay
          primitive={AlertDialog.Overlay}
          onClick={() => onOpenChange(false)}
          dataHook="connect-agent-overlay"
        />
        <StyledContent data-hook="connect-agent-dialog">
          <Hero>
            <IconBadge>
              <ChatsCircleIcon size={28} weight="duotone" />
            </IconBadge>
            <Title>Use {agentName} in the AI Assistant</Title>
            <Lede>{AGENT_VALUE}</Lede>
          </Hero>

          <Body>
            <Field>
              {offlineAgent ? (
                <AgentRestartInstructions
                  agentInfo={offlineAgent}
                  onCopy={() =>
                    void trackEvent(ConsoleEvent.LOCAL_AGENT_COMMAND_COPY, {
                      source: "dialog",
                      agent: chatAgentOf(offlineAgent)?.id ?? null,
                    })
                  }
                />
              ) : (
                <>
                  <FieldLabel>Start {agentName}</FieldLabel>
                  <CopyableCommand
                    command={command}
                    onCopy={() =>
                      void trackEvent(ConsoleEvent.LOCAL_AGENT_COMMAND_COPY, {
                        source: "dialog",
                        agent: chatAgent?.id ?? null,
                      })
                    }
                  />
                </>
              )}
            </Field>
            <DisclosureToggle
              type="button"
              aria-expanded={showTroubles}
              onClick={() => setShowTroubles(!showTroubles)}
              data-hook="connect-agent-troubles-toggle"
            >
              Having trouble?
            </DisclosureToggle>
            {showTroubles && (
              <Troubles data-hook="connect-agent-troubles">
                <li>
                  <strong>npx: command not found</strong>: install Node.js from{" "}
                  <a href="https://nodejs.org" target="_blank" rel="noreferrer">
                    nodejs.org
                  </a>
                  , then run the command again.
                </li>
                <li>
                  <strong>No new tab opens</strong>: open the link the terminal
                  shows, and accept the connection there.
                </li>
                <li>
                  <strong>npm cannot reach the internet</strong>: download the
                  .mjs file from the{" "}
                  <a href={MCP_RELEASES_URL} target="_blank" rel="noreferrer">
                    GitHub releases
                  </a>{" "}
                  and run it with Node.js. Claude Code, Codex and Pi still need
                  npm to install their adapters on first use.
                  {/* The restart command has its own switch. */}
                  {!offlineAgent && (
                    <>
                      {" "}
                      <CommandChannelSwitch
                        channel={channel}
                        onChange={setChannel}
                      />
                    </>
                  )}
                </li>
              </Troubles>
            )}
          </Body>

          <Actions>
            <AlertDialog.Cancel asChild>
              <Button variant="secondary" dataHook="connect-agent-close">
                Close
              </Button>
            </AlertDialog.Cancel>
          </Actions>
        </StyledContent>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  )
}
