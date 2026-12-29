import React, { useEffect, useRef, useState } from "react"
import { Description } from "@radix-ui/react-alert-dialog"
import styled from "styled-components"
import { ChatsCircleIcon } from "@phosphor-icons/react"
import { AlertDialog } from "../AlertDialog"
import { Overlay } from "../Overlay"
import { Button } from "../Button"
import { LoadingSpinner } from "../LoadingSpinner"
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
import {
  DisclosureToggle,
  StatusRow,
} from "../../scenes/Footer/MCPBridgeStatus/popoverParts"
import { AgentUpgradeNotice } from "../../scenes/Footer/MCPBridgeStatus/AgentUpgradeNotice"
import {
  AgentRestartInstructions,
  RetryAgentButton,
} from "../../scenes/Footer/MCPBridgeStatus/ChatAgentPopover"
import {
  agentStatusOf,
  backToAgentLabel,
} from "../../scenes/Footer/MCPBridgeStatus/agentStatus"
import {
  connectCommandOf,
  consoleUrlOf,
  MCP_RELEASES_URL,
  restartCommandOf,
  type CommandChannel,
} from "./connectCommand"
import {
  chatAgentNames,
  chatAgentOf,
  type ChatAgent,
} from "../../utils/localAgent/chatAgents"
import { useLocalAgent } from "../../utils/localAgent/LocalAgentContext"
import { useMCPBridge } from "../../providers/MCPBridgeProvider"
import { MAX_RECONNECT_ATTEMPTS } from "../../utils/mcp/MCPBridgeClient"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"
import { AGENT_VALUE } from "./copy"
import { CommandChannelSwitch } from "./parts"

const ConnectingRow = styled.div`
  display: flex;
  align-items: center;
  gap: 0.8rem;
  font-size: 1.3rem;
  color: ${({ theme }) => theme.color.contentSecondary};
`

const UpgradeStatusRow = styled(StatusRow)`
  border-radius: 0.6rem;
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
  const [connectAnother, setConnectAnother] = useState(false)
  // A paired chat agent that went offline is started again with its agent
  // and workspace, as the footer and the settings do, whichever button
  // opened this dialog — unless the user chooses to connect a different one.
  const bridge = useMCPBridge()
  const { pairedAgent, status, retryAttempt, versionMismatch, disconnect } =
    bridge
  const localAgent = useLocalAgent()
  const { label, chatLede, chatAction, inAnotherTab } = agentStatusOf(
    bridge,
    localAgent,
  )
  const connectingStatus =
    status === "reconnecting" && retryAttempt > 0
      ? `Retry ${retryAttempt} of ${MAX_RECONNECT_ATTEMPTS}`
      : status === "connected"
        ? "Starting…"
        : "Connecting…"
  const offlineAgent =
    chatAction === "restart" || chatAction === "retry" ? pairedAgent : null
  const connectsAnother = connectAnother && offlineAgent !== null
  // What to do about the paired chat agent; otherwise a command starts one.
  const pairedAction = connectsAnother ? "connect" : chatAction
  const agentName = chatAgent?.label ?? "your agent"
  // A known agent is named in the command; otherwise `connect` asks.
  const command = connectCommandOf(
    consoleUrlOf(window.location),
    channel,
    chatAgent?.id ?? null,
  )
  const hasMajorUpgradeCommand =
    pairedAction === "restart" &&
    versionMismatch === "major" &&
    Boolean(
      offlineAgent &&
        restartCommandOf(
          consoleUrlOf(window.location),
          chatAgentOf(offlineAgent),
          offlineAgent.cwd,
          channel,
        ),
    )

  useEffect(() => {
    if (!open || !offlineAgent) setConnectAnother(false)
  }, [open, offlineAgent])

  // Close once a chat agent connects (or the bridge transitions to connected),
  // without closing when opened from an already-connected terminal-only agent.
  const prevStatusRef = useRef(status)
  useEffect(() => {
    const prevStatus = prevStatusRef.current
    prevStatusRef.current = status
    if (!open) return
    const chatAgentConnected =
      status === "connected" && Boolean(pairedAgent || localAgent)
    const transitionedToConnected =
      prevStatus !== "connected" && status === "connected"
    if (chatAgentConnected || transitionedToConnected) {
      onOpenChange(false)
    }
  }, [open, status, pairedAgent, localAgent, onOpenChange])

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
            <Title>
              {pairedAction === "connect"
                ? `Use ${agentName} in the AI Assistant`
                : pairedAction === "restart" &&
                    offlineAgent &&
                    versionMismatch !== "major"
                  ? `Start ${chatAgentNames(offlineAgent.label).inline} again`
                  : label}
            </Title>
            <Description asChild>
              <Lede>{connectsAnother ? AGENT_VALUE : chatLede}</Lede>
            </Description>
          </Hero>

          {pairedAction === null ? (
            <Body>
              <ConnectingRow data-hook="connect-agent-connecting" role="status">
                <LoadingSpinner size="16px" />
                <span>{connectingStatus}</span>
              </ConnectingRow>
              {pairedAgent && (
                <DisclosureToggle
                  type="button"
                  onClick={() => {
                    disconnect()
                    onOpenChange(false)
                  }}
                  data-hook="connect-agent-disconnect"
                >
                  Disconnect agent
                </DisclosureToggle>
              )}
            </Body>
          ) : (
            <Body>
              {pairedAction === "restart" &&
              offlineAgent &&
              versionMismatch === "major" ? (
                <UpgradeStatusRow
                  $tone="danger"
                  data-hook="connect-agent-version-mismatch"
                  role="alert"
                >
                  <AgentUpgradeNotice
                    severity="major"
                    agentLabel={offlineAgent.label}
                    agentId={offlineAgent.id ?? null}
                    workspace={offlineAgent.cwd}
                    channel={channel}
                  />
                </UpgradeStatusRow>
              ) : (
                <Field>
                  {pairedAction === "retry" ? (
                    <RetryAgentButton />
                  ) : pairedAction === "restart" && offlineAgent ? (
                    <AgentRestartInstructions
                      agentInfo={offlineAgent}
                      labelAs={FieldLabel}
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
                          void trackEvent(
                            ConsoleEvent.LOCAL_AGENT_COMMAND_COPY,
                            {
                              source: "dialog",
                              agent: chatAgent?.id ?? null,
                            },
                          )
                        }
                      />
                    </>
                  )}
                </Field>
              )}
              {offlineAgent && (
                <DisclosureToggle
                  type="button"
                  onClick={() => setConnectAnother((value) => !value)}
                  data-hook={
                    connectsAnother
                      ? "connect-agent-restart"
                      : "connect-agent-different"
                  }
                >
                  {connectsAnother
                    ? backToAgentLabel(offlineAgent.label, inAnotherTab)
                    : "Connect a different agent"}
                </DisclosureToggle>
              )}
              {pairedAction !== "retry" && (
                <DisclosureToggle
                  type="button"
                  aria-expanded={showTroubles}
                  onClick={() => setShowTroubles(!showTroubles)}
                  data-hook="connect-agent-troubles-toggle"
                >
                  Having trouble?
                </DisclosureToggle>
              )}
              {pairedAction !== "retry" && showTroubles && (
                <Troubles data-hook="connect-agent-troubles">
                  <li>
                    <strong>npx: command not found</strong>: install Node.js
                    from{" "}
                    <a
                      href="https://nodejs.org"
                      target="_blank"
                      rel="noreferrer"
                    >
                      nodejs.org
                    </a>
                    , then run the command again.
                  </li>
                  <li>
                    <strong>No new tab opens</strong>: open the link the
                    terminal shows, and accept the connection there.
                  </li>
                  <li>
                    <strong>npm cannot reach the internet</strong>: download the
                    .mjs file from the{" "}
                    <a href={MCP_RELEASES_URL} target="_blank" rel="noreferrer">
                      GitHub releases
                    </a>{" "}
                    and run it with Node.js. Claude Code, Codex and Pi still
                    need npm to install their adapters on first use.
                    {/* The restart command has its own switch. */}
                    {(pairedAction === "connect" || hasMajorUpgradeCommand) && (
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
          )}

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
