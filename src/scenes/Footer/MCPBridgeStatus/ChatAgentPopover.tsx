import React, { forwardRef, useEffect, useState } from "react"
import styled from "styled-components"
import { ChatsCircleIcon, WarningIcon } from "@phosphor-icons/react"
import { Button, LoadingSpinner } from "../../../components"
import { AgentLogo } from "../../../components/AgentLogo"
import { useMCPBridge } from "../../../providers/MCPBridgeProvider"
import { MAX_RECONNECT_ATTEMPTS } from "../../../utils/mcp/MCPBridgeClient"
import {
  useLocalAgent,
  useLocalAgentChannel,
} from "../../../utils/localAgent/LocalAgentContext"
import {
  normalizePermissions,
  type Permissions,
} from "../../../utils/tools/permissions"
import { trackEvent } from "../../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../modules/ConsoleEventTracker/events"
import { permissionLevelOf } from "../../../modules/ConsoleEventTracker/mcpToolEvents"
import {
  restartCommandOf,
  consoleUrlOf,
  type CommandChannel,
} from "../../../components/ConnectCodingAgent/connectCommand"
import { CommandChannelSwitch } from "../../../components/ConnectCodingAgent/parts"
import type { AgentChanges } from "./useAgentChanges"
import { deriveTone } from "./tone"
import {
  chatAgentNames,
  chatAgentStatusOf,
  REMOVE_FROM_TAB,
} from "./agentStatus"
import { AgentUpgradeNotice } from "./AgentUpgradeNotice"
import { CopyableCommand } from "./CopyableCommand"
import { PermissionsSection } from "./PermissionsSection"
import { chatAgentOf } from "../../../utils/localAgent/chatAgents"
import type { PendingPairAgent } from "../../../utils/mcp/mcpBridgeStorage"
import {
  AgentChangesNotice,
  Body,
  Field,
  FieldLabel,
  Footer,
  Header,
  HeaderText,
  IconBadge,
  Lede,
  RightActions,
  Root,
  StatusDetail,
  StatusRow,
  StatusText,
  Title,
} from "./popoverParts"
import { PathText } from "../../../components/PathText"

const permissionsEqual = (a: Permissions, b: Permissions): boolean =>
  a.grantSchemaAccess === b.grantSchemaAccess &&
  a.read === b.read &&
  a.write === b.write

type Props = {
  open: boolean
  onClose: () => void
  agentChanges: AgentChanges
  agentInfo: PendingPairAgent
}

const RetryButton = styled(Button)`
  align-self: flex-start;
  margin-top: 0.4rem;
`

export const RetryAgentButton = ({
  onBeforeRetry,
}: {
  onBeforeRetry?: () => void
} = {}) => {
  const { retry } = useMCPBridge()
  return (
    <RetryButton
      variant="secondary"
      onClick={() => {
        onBeforeRetry?.()
        retry()
      }}
    >
      Try again
    </RetryButton>
  )
}

export const AgentRestartInstructions = ({
  agentInfo,
  onCopy,
  labelAs: Label = "span",
}: {
  agentInfo: PendingPairAgent
  onCopy?: () => void
  labelAs?: React.ElementType
}) => {
  // Pairing identifies the agent and workspace, not how it was launched.
  const [channel, setChannel] = useState<CommandChannel>("npx")
  const names = chatAgentNames(agentInfo.label)
  // A label is enough for a logo, but only a confirmed id selects a launcher.
  const restart = restartCommandOf(
    consoleUrlOf(window.location),
    agentInfo.id ? chatAgentOf(agentInfo) : null,
    agentInfo.cwd,
    channel,
    agentInfo.isDefaultWorkspace,
  )
  if (!restart) {
    return (
      <span>
        To connect {names.inline} again, run the connect command you started it
        with in your terminal.
      </span>
    )
  }
  return (
    <>
      <Label>Start {names.inline} again</Label>
      <CopyableCommand key={channel} command={restart} onCopy={onCopy} />
      <StatusDetail>
        {channel === "npx"
          ? "Using the standalone file?"
          : "Run this from the folder containing the .mjs file."}{" "}
        <CommandChannelSwitch channel={channel} onChange={setChannel} />
      </StatusDetail>
    </>
  )
}

export const ChatAgentPopover = forwardRef<HTMLDivElement, Props>(
  ({ open, onClose, agentChanges, agentInfo, ...rest }, ref) => {
    const {
      status,
      retryAttempt,
      versionMismatch,
      lastError,
      url,
      token,
      retry,
      disconnect,
      permissions,
      setPermissions,
    } = useMCPBridge()
    const { label: agentLabel, cwd: workspace, id } = agentInfo
    const agent = useLocalAgent()
    const channel = useLocalAgentChannel()
    const [draftPermissions, setDraftPermissions] = useState(permissions)

    const isPaired = !!(url && token)
    const bridgeTone = deriveTone(isPaired, status, versionMismatch)
    const agentStatus = chatAgentStatusOf({
      agentLabel,
      agent,
      bridgeTone,
      versionMismatch,
      lastError,
    })
    const preset = chatAgentOf(agentInfo)
    const isConnected = status === "connected"
    const isConnecting = status === "connecting" || status === "reconnecting"
    const agentWarning = isConnected && agent?.state === "error" && agent.error
    const isDisconnected =
      agentStatus.tone === "error" && versionMismatch !== "major"
    const permissionsDirty = !permissionsEqual(draftPermissions, permissions)

    useEffect(() => {
      if (open) setDraftPermissions(permissions)
    }, [open])

    const commitPermissions = () => {
      void trackEvent(ConsoleEvent.MCP_PERMISSIONS_CHANGE, {
        level: permissionLevelOf(normalizePermissions(draftPermissions)),
      })
      setPermissions(draftPermissions)
    }

    const savePermissions = () => {
      commitPermissions()
      onClose()
    }

    const retryAgent = () => {
      if (permissionsDirty) commitPermissions()
      retry()
    }

    const disconnectAgent = () => {
      void trackEvent(ConsoleEvent.MCP_DISCONNECT_CLICK)
      disconnect()
      onClose()
    }

    return (
      <Root ref={ref} {...rest} data-hook="agent-popover">
        <Header>
          <IconBadge $tone={agentStatus.tone}>
            {preset ? (
              <AgentLogo id={preset.id} size={20} />
            ) : (
              <ChatsCircleIcon size={20} weight="duotone" />
            )}
          </IconBadge>
          <HeaderText>
            <Title>{agentStatus.label}</Title>
            {(!agentWarning || versionMismatch === "major") && (
              <Lede data-hook="agent-popover-description">
                {versionMismatch === "minor"
                  ? chatAgentStatusOf({
                      agentLabel,
                      agent,
                      bridgeTone,
                      versionMismatch: null,
                      lastError,
                    }).description
                  : agentStatus.description}
              </Lede>
            )}
          </HeaderText>
        </Header>

        <Body>
          {workspace && (
            <Field as="div">
              <FieldLabel>Workspace</FieldLabel>
              <PathText path={workspace} dataHook="agent-popover-workspace" />
            </Field>
          )}
          <PermissionsSection
            value={draftPermissions}
            onChange={setDraftPermissions}
          />
        </Body>

        {versionMismatch && (
          <StatusRow
            $tone={versionMismatch === "major" ? "danger" : "warning"}
            data-hook="agent-popover-version-mismatch"
            role="alert"
          >
            <AgentUpgradeNotice
              severity={versionMismatch}
              agentId={id ?? null}
              workspace={workspace}
              isDefaultWorkspace={Boolean(agentInfo.isDefaultWorkspace)}
            />
          </StatusRow>
        )}

        {isConnecting && (
          <StatusRow
            $tone="info"
            data-hook="agent-popover-connecting"
            role="status"
            aria-live="polite"
          >
            <LoadingSpinner size="16px" />
            <StatusText>
              <StatusDetail data-hook="agent-popover-retries">
                {status === "reconnecting" && retryAttempt > 0
                  ? `Retry ${retryAttempt} of ${MAX_RECONNECT_ATTEMPTS}`
                  : "Connecting…"}
              </StatusDetail>
            </StatusText>
          </StatusRow>
        )}

        {status !== "connecting" &&
          status !== "reconnecting" &&
          versionMismatch !== "major" &&
          !agentStatus.inAnotherTab &&
          Boolean(lastError) && (
            <StatusRow
              $tone="danger"
              role="alert"
              data-hook="agent-popover-connection-error"
            >
              <WarningIcon size={16} weight="duotone" />
              <StatusText>
                <strong>Could not connect to {agentLabel}</strong>
                <span>{lastError}</span>
              </StatusText>
            </StatusRow>
          )}

        {agentWarning && (
          <StatusRow
            $tone="warning"
            role="alert"
            data-hook="agent-popover-warning"
          >
            <WarningIcon size={16} weight="duotone" />
            <StatusText>{agentWarning}</StatusText>
          </StatusRow>
        )}

        {isDisconnected && !agentStatus.inAnotherTab && (
          <StatusRow $tone="info" data-hook="agent-popover-reconnect">
            <ChatsCircleIcon size={16} weight="duotone" />
            <StatusText>
              <AgentRestartInstructions agentInfo={agentInfo} />
            </StatusText>
          </StatusRow>
        )}

        <AgentChangesNotice agentChanges={agentChanges} onClose={onClose} />

        <Footer>
          {isPaired && (
            <Button
              variant="danger"
              onClick={disconnectAgent}
              dataHook="agent-popover-disconnect"
            >
              {agentStatus.inAnotherTab ? REMOVE_FROM_TAB : "Disconnect"}
            </Button>
          )}
          <RightActions>
            {agent?.state === "error" &&
              !agent.needsConnectRestart &&
              channel && (
                <Button
                  variant="secondary"
                  onClick={() => channel.restart()}
                  dataHook="agent-popover-restart"
                >
                  Start again
                </Button>
              )}
            <Button
              variant="secondary"
              onClick={onClose}
              dataHook="agent-popover-cancel"
            >
              Cancel
            </Button>
            {agentStatus.inAnotherTab ? (
              <Button
                variant="primary"
                onClick={retryAgent}
                dataHook="agent-popover-retry"
              >
                Try again
              </Button>
            ) : (
              <Button
                variant="primary"
                onClick={savePermissions}
                disabled={!permissionsDirty}
                dataHook="agent-popover-save"
              >
                Save
              </Button>
            )}
          </RightActions>
        </Footer>
      </Root>
    )
  },
)

ChatAgentPopover.displayName = "ChatAgentPopover"
